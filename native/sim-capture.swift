// sim-capture.swift
//
// Antigravity iOS Simulator 无头帧捕获原生助手（零尾帧丢失 + 异步编码性能优化版）
// 特性：
// 1. 独立串行编码队列 encodeQueue：CoreSimulator 屏幕回调 0.01ms 非阻塞返回，绝不拖慢模拟器渲染
// 2. 尾帧补齐合并器（Trailing-Frame Coalescer）：节流期内的最后一次画面变更自动延时补采，彻底消除转场停在半途残影帧的 Bug
// 3. 基于 IOSurfaceGetSeed() 检测脏帧：画面静止时完全跳过编码，CPU 占用趋近于 0%
// 4. GPU 侧按视口物理像素自适应降采样（maxWidth）与运行时 stdin 动态调参

import Foundation
import CoreImage
import CoreGraphics
import IOSurface
import ImageIO
import UniformTypeIdentifiers

func eprint(_ s: String) {
    FileHandle.standardError.write((s + "\n").data(using: .utf8) ?? Data())
}

func emitJSON(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict),
       let s = String(data: data, encoding: .utf8) {
        eprint("[sim-capture] " + s)
    }
}

// MARK: - 动态加载 CoreSimulator 私有框架

let CS_PATH = "/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator"
guard dlopen(CS_PATH, RTLD_NOW) != nil else {
    emitJSON(["type": "error", "code": "dlopen-failed", "message": "无法加载 CoreSimulator.framework"])
    exit(2)
}

guard let SimServiceContext = NSClassFromString("SimServiceContext") as? NSObject.Type,
      let renderableProto = NSProtocolFromString("SimDisplayIOSurfaceRenderable") else {
    emitJSON(["type": "error", "code": "symbols-missing", "message": "CoreSimulator 运行时符号缺失"])
    exit(2)
}

// 运行时配置
var targetUDID: String? = nil
var jpegQuality: Double = 0.72
var maxFps: Double = 60.0
var maxWidth: Int = 0
var lastActivityTime: CFAbsoluteTime = CFAbsoluteTimeGetCurrent()
let configLock = NSLock()

var argIdx = 1
let args = CommandLine.arguments
while argIdx < args.count {
    let a = args[argIdx]
    if a == "--udid", argIdx + 1 < args.count {
        let v = args[argIdx + 1].trimmingCharacters(in: .whitespacesAndNewlines)
        targetUDID = v.isEmpty ? nil : v
        argIdx += 2
    } else if a == "--quality", argIdx + 1 < args.count {
        if let q = Double(args[argIdx + 1]) {
            jpegQuality = min(0.95, max(0.25, q))
        }
        argIdx += 2
    } else if a == "--max-fps", argIdx + 1 < args.count {
        if let f = Double(args[argIdx + 1]) {
            maxFps = min(60.0, max(5.0, f))
        }
        argIdx += 2
    } else if a == "--max-width", argIdx + 1 < args.count {
        if let w = Int(args[argIdx + 1]) {
            maxWidth = max(0, w)
        }
        argIdx += 2
    } else {
        argIdx += 1
    }
}

func getConfig() -> (udid: String?, quality: Double, maxFps: Double, maxWidth: Int, lastActivity: CFAbsoluteTime) {
    configLock.lock(); defer { configLock.unlock() }
    return (targetUDID, jpegQuality, maxFps, maxWidth, lastActivityTime)
}

private var cachedDeveloperDir: String? = nil

func developerDir() -> String {
    if let cached = cachedDeveloperDir { return cached }
    if let envDir = ProcessInfo.processInfo.environment["DEVELOPER_DIR"], !envDir.isEmpty {
        cachedDeveloperDir = envDir
        return envDir
    }
    let p = Process()
    p.launchPath = "/usr/bin/xcode-select"
    p.arguments = ["-p"]
    let pipe = Pipe()
    p.standardOutput = pipe
    do { try p.run() } catch {
        let fallback = "/Applications/Xcode.app/Contents/Developer"
        cachedDeveloperDir = fallback
        return fallback
    }
    p.waitUntilExit()
    let s = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
    let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolved = trimmed.isEmpty ? "/Applications/Xcode.app/Contents/Developer" : trimmed
    cachedDeveloperDir = resolved
    return resolved
}

// MARK: - 初始化 SimServiceContext 与默认设备集

func bootstrap() -> AnyObject? {
    let sel = NSSelectorFromString("sharedServiceContextForDeveloperDir:error:")
    typealias Sig = @convention(c) (AnyObject, Selector, NSString,
        AutoreleasingUnsafeMutablePointer<NSError?>) -> AnyObject?
    guard let imp = SimServiceContext.method(for: sel) else { return nil }
    let fn = unsafeBitCast(imp, to: Sig.self)
    var err: NSError? = nil
    let ctx = withUnsafeMutablePointer(to: &err) { ep -> AnyObject? in
        fn(SimServiceContext, sel, developerDir() as NSString, AutoreleasingUnsafeMutablePointer(ep))
    }
    if ctx == nil {
        emitJSON(["type": "error", "code": "context-failed", "message": String(describing: err)])
    }
    return ctx
}

func defaultDeviceSet(_ ctx: AnyObject) -> AnyObject? {
    let sel = NSSelectorFromString("defaultDeviceSetWithError:")
    typealias Sig = @convention(c) (AnyObject, Selector,
        AutoreleasingUnsafeMutablePointer<NSError?>) -> AnyObject?
    guard let imp = (ctx as! NSObject).method(for: sel) else { return nil }
    let fn = unsafeBitCast(imp, to: Sig.self)
    var err: NSError? = nil
    let ds = withUnsafeMutablePointer(to: &err) { ep -> AnyObject? in
        fn(ctx, sel, AutoreleasingUnsafeMutablePointer(ep))
    }
    if ds == nil {
        emitJSON(["type": "error", "code": "deviceset-failed", "message": String(describing: err)])
    }
    return ds
}

func selectBootedDevice(_ deviceSet: AnyObject, preferredUDID: String?) -> NSObject? {
    guard let devices = (deviceSet as AnyObject).value(forKey: "devices") as? NSArray else { return nil }
    var firstBooted: NSObject? = nil
    var firstWithDisplay: NSObject? = nil
    for d in devices {
        guard let dev = d as? NSObject else { continue }
        let state = (dev.value(forKey: "state") as? NSNumber)?.intValue ?? -1
        if state != 3 { continue }
        let udid = (dev.value(forKey: "UDID") as? NSUUID)?.uuidString ?? ""
        if let pref = preferredUDID, !pref.isEmpty {
            if udid.caseInsensitiveCompare(pref) == .orderedSame {
                return dev
            }
        }
        if firstBooted == nil {
            firstBooted = dev
        }
        if firstWithDisplay == nil && findDisplayDescriptor(dev) != nil {
            firstWithDisplay = dev
        }
    }
    if let pref = preferredUDID, !pref.isEmpty {
        return nil
    }
    // 未指定 UDID 时优先选择拥有就绪 IOSurface 屏幕的健康设备，避免误连半启动/无屏设备导致黑屏
    return firstWithDisplay ?? firstBooted
}

func deviceScreenScale(_ device: NSObject) -> Double {
    if let devType = device.value(forKey: "deviceType") as? NSObject {
        if let scaleNum = devType.value(forKey: "mainScreenScale") as? NSNumber {
            let s = scaleNum.doubleValue
            if s >= 1.0 && s <= 4.0 { return s }
        }
    }
    return 3.0
}

func findDisplayDescriptor(_ device: NSObject) -> NSObject? {
    guard let io = device.value(forKey: "io") as? NSObject,
          let ports = io.value(forKey: "ioPorts") as? NSArray else { return nil }
    let descSel = NSSelectorFromString("descriptor")
    let surfSel = NSSelectorFromString("framebufferSurface")
    typealias DescFn = @convention(c) (AnyObject, Selector) -> AnyObject?
    var best: NSObject? = nil
    var bestArea = 0
    for p in ports {
        let port = p as! NSObject
        guard let imp = port.method(for: descSel) else { continue }
        let fn = unsafeBitCast(imp, to: DescFn.self)
        guard let desc = fn(port, descSel) as? NSObject else { continue }
        if !desc.conforms(to: renderableProto) { continue }
        guard let s = desc.perform(surfSel)?.takeUnretainedValue(),
              CFGetTypeID(s) == IOSurfaceGetTypeID() else { continue }
        let surf = unsafeBitCast(s, to: IOSurfaceRef.self) as IOSurface
        let area = IOSurfaceGetWidth(surf) * IOSurfaceGetHeight(surf)
        if area > bestArea {
            bestArea = area
            best = desc
        }
    }
    return best
}

// MARK: - 异步无阻塞帧流管理器（带尾帧自动补采）

final class Stream {
    let descriptor: NSObject
    let device: NSObject
    let encodeQueue = DispatchQueue(label: "com.antigravity.sim-capture.encode", qos: .userInteractive)
    let ciContext = CIContext(options: [
        .useSoftwareRenderer: false,
        .cacheIntermediates: false,
    ])
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let stdout = FileHandle.standardOutput
    let stateLock = NSLock()
    let callbackUUID = NSUUID()
    let damageCallbackUUID = NSUUID()
    let surfSel = NSSelectorFromString("framebufferSurface")

    var registered = false
    var damageRegistered = false
    var stopped = false
    var frameCount = 0
    var lastReportTime = Date()
    var lastFrameTime: CFAbsoluteTime = 0
    var lastSeed: UInt32 = 0
    var hasSentInitial = false
    var width: Int = 0
    var height: Int = 0
    var scale: Double = 3.0
    var encoding = false
    var trailingScheduled = false

    init(descriptor: NSObject, device: NSObject) {
        self.descriptor = descriptor
        self.device = device
        self.scale = deviceScreenScale(device)
    }

    func currentSurface() -> IOSurface? {
        guard let s = descriptor.perform(surfSel)?.takeUnretainedValue(),
              CFGetTypeID(s) == IOSurfaceGetTypeID() else { return nil }
        return unsafeBitCast(s, to: IOSurfaceRef.self) as IOSurface
    }

    func start() {
        if let surf = currentSurface() {
            width = IOSurfaceGetWidth(surf)
            height = IOSurfaceGetHeight(surf)
            emitStreamStarted()
            scheduleCapture(force: true)
        }

        let regSel = NSSelectorFromString("registerCallbackWithUUID:ioSurfacesChangeCallback:")
        typealias RegSig = @convention(c) (AnyObject, Selector, NSUUID,
            @convention(block) (AnyObject?, AnyObject?) -> Void) -> Void
        if let imp = descriptor.method(for: regSel) {
            let fn = unsafeBitCast(imp, to: RegSig.self)
            let block: @convention(block) (AnyObject?, AnyObject?) -> Void = { [weak self] _, new in
                guard let self = self, let n = new,
                      CFGetTypeID(n) == IOSurfaceGetTypeID() else { return }
                let surf = unsafeBitCast(n, to: IOSurfaceRef.self) as IOSurface
                let w = IOSurfaceGetWidth(surf)
                let h = IOSurfaceGetHeight(surf)
                if w != self.width || h != self.height {
                    self.width = w
                    self.height = h
                    self.emitStreamStarted()
                }
                self.scheduleCapture(force: true)
            }
            fn(descriptor, regSel, callbackUUID, block)
            registered = true
        }

        let damageSel = NSSelectorFromString("registerCallbackWithUUID:damageRectanglesCallback:")
        typealias DamSig = @convention(c) (AnyObject, Selector, NSUUID,
            @convention(block) (AnyObject?) -> Void) -> Void
        if let imp = descriptor.method(for: damageSel) {
            let fn = unsafeBitCast(imp, to: DamSig.self)
            let block: @convention(block) (AnyObject?) -> Void = { [weak self] _ in
                self?.scheduleCapture(force: false)
            }
            fn(descriptor, damageSel, damageCallbackUUID, block)
            damageRegistered = true
        }
    }

    func stop() {
        stateLock.lock()
        stopped = true
        stateLock.unlock()

        if registered {
            let sel = NSSelectorFromString("unregisterIOSurfacesChangeCallbackWithUUID:")
            typealias S = @convention(c) (AnyObject, Selector, NSUUID) -> Void
            if let imp = descriptor.method(for: sel) {
                unsafeBitCast(imp, to: S.self)(descriptor, sel, callbackUUID)
            }
            registered = false
        }
        if damageRegistered {
            let sel = NSSelectorFromString("unregisterDamageRectanglesCallbackWithUUID:")
            typealias S = @convention(c) (AnyObject, Selector, NSUUID) -> Void
            if let imp = descriptor.method(for: sel) {
                unsafeBitCast(imp, to: S.self)(descriptor, sel, damageCallbackUUID)
            }
            damageRegistered = false
        }
    }

    func emitStreamStarted() {
        let udid = (device.value(forKey: "UDID") as? NSUUID)?.uuidString ?? ""
        let name = (device.value(forKey: "name") as? String) ?? "iOS Simulator"
        emitJSON([
            "type": "stream-started",
            "pixelWidth": width,
            "pixelHeight": height,
            "pointWidth": Int(round(Double(width) / scale)),
            "pointHeight": Int(round(Double(height) / scale)),
            "scale": scale,
            "deviceUDID": udid,
            "deviceName": name,
        ])
    }

    // 非阻塞调度帧捕获：若正在编码或处于帧率节流窗口内，自动预约一次尾帧补采，绝不丢失动画停稳后的最后一帧
    func scheduleCapture(force: Bool) {
        let cfg = getConfig()
        let nowAbs = CFAbsoluteTimeGetCurrent()
        let isActive = (nowAbs - cfg.lastActivity) < 2.5
        let effectiveFps = isActive ? cfg.maxFps : min(cfg.maxFps, 15.0)
        let minInterval = 1.0 / effectiveFps

        stateLock.lock()
        if stopped {
            stateLock.unlock()
            return
        }
        let elapsed = nowAbs - lastFrameTime
        if !force && (encoding || elapsed < minInterval) {
            if !trailingScheduled {
                trailingScheduled = true
                let waitSec = max(0.014, minInterval - max(0, elapsed))
                stateLock.unlock()
                encodeQueue.asyncAfter(deadline: .now() + waitSec) { [weak self] in
                    guard let self = self else { return }
                    self.stateLock.lock()
                    self.trailingScheduled = false
                    let canRun = !self.stopped && !self.encoding
                    if canRun { self.encoding = true }
                    self.stateLock.unlock()
                    if canRun { self.encodeLatestSurface(force: false) }
                }
            } else {
                stateLock.unlock()
            }
            return
        }
        encoding = true
        stateLock.unlock()

        encodeQueue.async { [weak self] in
            self?.encodeLatestSurface(force: force)
        }
    }

    private func encodeLatestSurface(force: Bool) {
        var didCaptureDirtyWhileEncoding = false
        var startSeed: UInt32 = 0
        defer {
            stateLock.lock()
            encoding = false
            let shouldFollowUp = !stopped && didCaptureDirtyWhileEncoding && !trailingScheduled
            stateLock.unlock()
            if shouldFollowUp {
                scheduleCapture(force: false)
            }
        }

        guard let surface = currentSurface() else { return }
        let seed = IOSurfaceGetSeed(surface)
        startSeed = seed

        stateLock.lock()
        if !force && hasSentInitial && seed == lastSeed {
            stateLock.unlock()
            return
        }
        lastFrameTime = CFAbsoluteTimeGetCurrent()
        lastSeed = seed
        hasSentInitial = true
        stateLock.unlock()

        let cfg = getConfig()
        let w = IOSurfaceGetWidth(surface)
        let h = IOSurfaceGetHeight(surface)
        if w != width || h != height {
            width = w
            height = h
            emitStreamStarted()
        }

        var ci = CIImage(ioSurface: surface)
        if cfg.maxWidth > 0 && w > cfg.maxWidth {
            let ratio = CGFloat(cfg.maxWidth) / CGFloat(w)
            ci = ci.transformed(by: CGAffineTransform(scaleX: ratio, y: ratio))
        }

        let opts: [CIImageRepresentationOption: Any] = [
            CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): cfg.quality
        ]
        guard let jpeg = ciContext.jpegRepresentation(
            of: ci,
            colorSpace: colorSpace,
            options: opts
        ) else { return }

        var lenBE = UInt32(jpeg.count).bigEndian
        let header = withUnsafeBytes(of: &lenBE) { Data($0) }
        do {
            try stdout.write(contentsOf: header)
            try stdout.write(contentsOf: jpeg)
        } catch {
            exit(0)
        }

        // 编码期间如果画面又更新了版本号，标记尾帧追补
        if IOSurfaceGetSeed(surface) != startSeed {
            didCaptureDirtyWhileEncoding = true
        }

        frameCount += 1
        let now = Date()
        let dt = now.timeIntervalSince(lastReportTime)
        if dt >= 2.5 {
            emitJSON([
                "type": "stats",
                "fps": Int(round(Double(frameCount) / dt)),
                "frameBytes": jpeg.count,
                "encodedWidth": Int(ci.extent.width)
            ])
            frameCount = 0
            lastReportTime = now
        }
    }
}

// MARK: - stdin 控制通道

DispatchQueue.global(qos: .utility).async {
    let stdinHandle = FileHandle.standardInput
    var buffer = Data()
    while true {
        let chunk = stdinHandle.availableData
        if chunk.isEmpty { break }
        buffer.append(chunk)
        while let nlRange = buffer.range(of: Data([0x0a])) {
            let lineData = buffer.subdata(in: 0..<nlRange.lowerBound)
            buffer.removeSubrange(0..<nlRange.upperBound)
            guard !lineData.isEmpty,
                  let obj = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any],
                  let cmd = obj["cmd"] as? String else { continue }
            var triggerImmediateFrame = false
            configLock.lock()
            if cmd == "quality", let q = obj["value"] as? Double {
                jpegQuality = min(0.95, max(0.25, q))
                triggerImmediateFrame = true
            } else if cmd == "fps", let f = obj["value"] as? Double {
                maxFps = min(60.0, max(5.0, f))
            } else if cmd == "maxWidth", let mw = obj["value"] as? Int {
                let nextW = mw <= 0 ? 0 : max(480, mw)
                if nextW != maxWidth {
                    maxWidth = nextW
                    triggerImmediateFrame = true
                }
            } else if cmd == "activity" {
                lastActivityTime = CFAbsoluteTimeGetCurrent()
            } else if cmd == "udid" {
                let v = (obj["value"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                targetUDID = (v?.isEmpty ?? true) ? nil : v
            }
            configLock.unlock()
            // 当视口放大或画质调高时，立即重编一帧高清画面，即使当前画面静止也无需等下次触控才变清晰！
            if triggerImmediateFrame {
                currentStream?.scheduleCapture(force: true)
            }
        }
    }
}

// MARK: - 主循环

guard let ctx = bootstrap() else { exit(2) }
guard let ds = defaultDeviceSet(ctx) else { exit(2) }

var currentStream: Stream? = nil
var currentDeviceUDID: String = ""

let sigTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
sigTerm.setEventHandler { currentStream?.stop(); exit(0) }
sigTerm.resume()
signal(SIGTERM, SIG_IGN)

let sigInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
sigInt.setEventHandler { currentStream?.stop(); exit(0) }
sigInt.resume()
signal(SIGINT, SIG_IGN)

DispatchQueue.global(qos: .userInitiated).async {
    var notifiedNoBoot = false
    while true {
        let cfg = getConfig()
        if let dev = selectBootedDevice(ds, preferredUDID: cfg.udid) {
            let udid = (dev.value(forKey: "UDID") as? NSUUID)?.uuidString ?? ""
            if udid != currentDeviceUDID {
                currentStream?.stop()
                currentStream = nil
                if let disp = findDisplayDescriptor(dev) {
                    let s = Stream(descriptor: disp, device: dev)
                    s.start()
                    currentStream = s
                    currentDeviceUDID = udid
                    notifiedNoBoot = false
                } else {
                    emitJSON(["type": "waiting-display", "deviceUDID": udid])
                }
            }
        } else {
            if currentStream != nil {
                currentStream?.stop()
                currentStream = nil
                currentDeviceUDID = ""
            }
            if !notifiedNoBoot {
                emitJSON(["type": "no-booted-device", "preferredUDID": cfg.udid ?? ""])
                notifiedNoBoot = true
            }
        }
        Thread.sleep(forTimeInterval: 0.8)
    }
}

RunLoop.main.run()
