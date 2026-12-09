// sim-capture.swift
//
// Antigravity iOS Simulator 无头帧捕获原生助手（性能优化版）
// 特性：
// 1. 基于 IOSurfaceGetSeed() 检测脏帧：画面静止时完全跳过编码，CPU 占用趋近于 0%
// 2. GPU 侧按视口真实物理像素自适应降采样（maxWidth）：只裁掉屏幕显示不出的冗余像素，画质零损失、编码提速 2~3 倍
// 3. 交互自适应帧率：收到活动信号时自动全速（默认 60fps），静止 2 秒后平滑降频节能
// 4. 运行时通过 stdin JSON 动态调整 udid / quality / fps / maxWidth / activity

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
var maxWidth: Int = 0 // 0 表示不限制，使用原生分辨率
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

func developerDir() -> String {
    let p = Process()
    p.launchPath = "/usr/bin/xcode-select"
    p.arguments = ["-p"]
    let pipe = Pipe()
    p.standardOutput = pipe
    do { try p.run() } catch { return "/Applications/Xcode.app/Contents/Developer" }
    p.waitUntilExit()
    let s = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
    let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? "/Applications/Xcode.app/Contents/Developer" : trimmed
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
    }
    if let pref = preferredUDID, !pref.isEmpty {
        return nil
    }
    return firstBooted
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

// MARK: - 帧流管理器

final class Stream {
    let descriptor: NSObject
    let device: NSObject
    let ciContext = CIContext(options: [
        .useSoftwareRenderer: false,
        .cacheIntermediates: false,
    ])
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let stdout = FileHandle.standardOutput
    let writeLock = NSLock()
    let callbackUUID = NSUUID()
    let damageCallbackUUID = NSUUID()
    var registered = false
    var damageRegistered = false
    var frameCount = 0
    var lastReportTime = Date()
    var lastFrameTime: CFAbsoluteTime = 0
    var lastSeed: UInt32 = 0
    var hasSentInitial = false
    var width: Int = 0
    var height: Int = 0
    var scale: Double = 3.0
    var encoding = false

    init(descriptor: NSObject, device: NSObject) {
        self.descriptor = descriptor
        self.device = device
        self.scale = deviceScreenScale(device)
    }

    func start() {
        let initial: AnyObject? = descriptor.perform(NSSelectorFromString("framebufferSurface"))?.takeUnretainedValue()
        if let s = initial, CFGetTypeID(s) == IOSurfaceGetTypeID() {
            let surf = unsafeBitCast(s, to: IOSurfaceRef.self) as IOSurface
            width = IOSurfaceGetWidth(surf)
            height = IOSurfaceGetHeight(surf)
            emitStreamStarted()
            handle(surface: surf, force: true)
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
                self.handle(surface: surf, force: true)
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
                guard let self = self else { return }
                guard let s = self.descriptor.perform(NSSelectorFromString("framebufferSurface"))?.takeUnretainedValue(),
                      CFGetTypeID(s) == IOSurfaceGetTypeID() else { return }
                let surf = unsafeBitCast(s, to: IOSurfaceRef.self) as IOSurface
                self.handle(surface: surf, force: false)
            }
            fn(descriptor, damageSel, damageCallbackUUID, block)
            damageRegistered = true
        }
    }

    func stop() {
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

    func handle(surface: IOSurface, force: Bool) {
        let cfg = getConfig()
        let nowAbs = CFAbsoluteTimeGetCurrent()
        let seed = IOSurfaceGetSeed(surface)

        // 交互自适应帧率：近期有交互时满速，完全静止超过 2.5s 时柔和降至 15fps 节能（仍保持动画流畅）
        let isActive = (nowAbs - cfg.lastActivity) < 2.5
        let effectiveFps = isActive ? cfg.maxFps : min(cfg.maxFps, 15.0)
        let minInterval = 1.0 / effectiveFps

        objc_sync_enter(self)
        if encoding {
            objc_sync_exit(self)
            return
        }
        // 画面版本号未变且已发过首帧时直接跳过编码，静止零 CPU
        if !force && hasSentInitial && seed == lastSeed {
            objc_sync_exit(self)
            return
        }
        if !force && (nowAbs - lastFrameTime) < minInterval {
            objc_sync_exit(self)
            return
        }
        encoding = true
        lastFrameTime = nowAbs
        lastSeed = seed
        hasSentInitial = true
        objc_sync_exit(self)

        defer {
            objc_sync_enter(self)
            encoding = false
            objc_sync_exit(self)
        }

        let w = IOSurfaceGetWidth(surface)
        let h = IOSurfaceGetHeight(surface)
        if w != width || h != height {
            width = w
            height = h
            emitStreamStarted()
        }

        var ci = CIImage(ioSurface: surface)
        // GPU 侧按实际视口物理宽度无损感降采样（只在面板显示宽度小于原生像素时生效）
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
        writeLock.lock(); defer { writeLock.unlock() }
        do {
            try stdout.write(contentsOf: header)
            try stdout.write(contentsOf: jpeg)
        } catch {
            exit(0)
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
            configLock.lock()
            if cmd == "quality", let q = obj["value"] as? Double {
                jpegQuality = min(0.95, max(0.25, q))
            } else if cmd == "fps", let f = obj["value"] as? Double {
                maxFps = min(60.0, max(5.0, f))
            } else if cmd == "maxWidth", let mw = obj["value"] as? Int {
                // 限制下限 480px 确保清晰度不受损
                maxWidth = mw <= 0 ? 0 : max(480, mw)
            } else if cmd == "activity" {
                lastActivityTime = CFAbsoluteTimeGetCurrent()
            } else if cmd == "udid" {
                let v = (obj["value"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                targetUDID = (v?.isEmpty ?? true) ? nil : v
            }
            configLock.unlock()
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
