// sim-vision.swift
//
// Antigravity iOS Simulator 原生视觉理解助手（纯无头 Vision + CoreGraphics + CoreText，无 AppKit/WindowServer 依赖）
// 1. ocr <imagePath>：识别屏幕上所有中英文文字及其精确归一化坐标 (0..1) 与包围框，分配短引用 @t1, @t2...
// 2. som <imagePath> <outPath> [--grid] [--no-som]：叠加 Set-of-Mark (@t1/@t2) 编号框及可选 10x20 坐标网格

import Foundation
import Vision
import CoreGraphics
import CoreText
import ImageIO
import UniformTypeIdentifiers

struct OcrItem: Codable {
    let ref: String
    let role: String
    let text: String
    let confidence: Double
    let x: Double
    let y: Double
    let boxX: Double
    let boxY: Double
    let boxW: Double
    let boxH: Double
}

func loadCGImage(path: String) -> CGImage? {
    let url = URL(fileURLWithPath: path)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
    return CGImageSourceCreateImageAtIndex(src, 0, nil)
}

// 将超大图缩放到合适宽度（约 720px）再送入 Vision OCR，速度提升 4~6 倍且不影响中英文精度
func resizeForOCR(_ image: CGImage, maxWidth: Int = 720) -> CGImage {
    let w = image.width
    let h = image.height
    if w <= maxWidth { return image }
    let ratio = Double(maxWidth) / Double(w)
    let nw = maxWidth
    let nh = max(1, Int(Double(h) * ratio))
    guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(
            data: nil, width: nw, height: nh, bitsPerComponent: 8, bytesPerRow: 0,
            space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          ) else { return image }
    ctx.interpolationQuality = .medium
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: nw, height: nh))
    return ctx.makeImage() ?? image
}

func performTextRequest(_ image: CGImage, accurate: Bool) -> [OcrItem] {
    var rawItems: [(text: String, conf: Double, bx: Double, by: Double, bw: Double, bh: Double)] = []
    let request = VNRecognizeTextRequest { req, _ in
        guard let obs = req.results as? [VNRecognizedTextObservation] else { return }
        for o in obs {
            guard let top = o.topCandidates(1).first else { continue }
            let text = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
            if text.isEmpty { continue }
            let bb = o.boundingBox
            let bx = Double(bb.origin.x)
            let by = Double(1.0 - bb.origin.y - bb.size.height)
            let bw = Double(bb.size.width)
            let bh = Double(bb.size.height)
            rawItems.append((text, Double(top.confidence), bx, by, bw, bh))
        }
    }
    request.recognitionLevel = accurate ? .accurate : .fast
    request.usesLanguageCorrection = accurate
    if accurate {
        request.recognitionLanguages = ["zh-Hans", "en-US"]
    }
    request.minimumTextHeight = 0.012

    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    try? handler.perform([request])

    rawItems.sort { a, b in
        if abs(a.by - b.by) > 0.015 { return a.by < b.by }
        return a.bx < b.bx
    }

    return rawItems.enumerated().map { idx, it in
        OcrItem(
            ref: "@t\(idx + 1)",
            role: "Text",
            text: it.text,
            confidence: (it.conf * 100).rounded() / 100,
            x: ((it.bx + it.bw / 2.0) * 10000).rounded() / 10000,
            y: ((it.by + it.bh / 2.0) * 10000).rounded() / 10000,
            boxX: (it.bx * 10000).rounded() / 10000,
            boxY: (it.by * 10000).rounded() / 10000,
            boxW: (it.bw * 10000).rounded() / 10000,
            boxH: (it.bh * 10000).rounded() / 10000
        )
    }
}

var usedOcrMode = "fast"

let useAccurate = CommandLine.arguments.contains("--accurate")

func runOCR(image: CGImage) -> [OcrItem] {
    let ocrImg = resizeForOCR(image, maxWidth: 720)
    usedOcrMode = useAccurate ? "accurate" : "fast"
    return performTextRequest(ocrImg, accurate: useAccurate)
}

// 计算两个归一化矩形框的 IoU（交并比），用于剔除同一按钮的内外双层重复框
func boxIoU(_ ax: Double, _ ay: Double, _ aw: Double, _ ah: Double,
            _ bx: Double, _ by: Double, _ bw: Double, _ bh: Double) -> Double {
    let ix1 = max(ax, bx)
    let iy1 = max(ay, by)
    let ix2 = min(ax + aw, bx + bw)
    let iy2 = min(ay + ah, by + bh)
    let iw = max(0.0, ix2 - ix1)
    let ih = max(0.0, iy2 - iy1)
    let inter = iw * ih
    if inter <= 0 { return 0.0 }
    let unionArea = aw * ah + bw * bh - inter
    return unionArea > 0 ? inter / unionArea : 0.0
}

// 结合矩形控件检测（卡片/按钮/输入框）与文字框，用于 DevTools 风格悬停元素审查
func detectUIElements(image: CGImage) -> [OcrItem] {
    let ocrImg = resizeForOCR(image, maxWidth: 720)
    usedOcrMode = useAccurate ? "accurate" : "fast"
    var results = performTextRequest(ocrImg, accurate: useAccurate)

    let rectReq = VNDetectRectanglesRequest()
    rectReq.maximumObservations = 40
    rectReq.minimumAspectRatio = 0.08
    rectReq.maximumAspectRatio = 1.0
    rectReq.minimumSize = 0.035
    rectReq.minimumConfidence = 0.35
    rectReq.quadratureTolerance = 25.0

    let handler = VNImageRequestHandler(cgImage: ocrImg, options: [:])
    try? handler.perform([rectReq])

    var acceptedRects: [(x: Double, y: Double, w: Double, h: Double)] = []
    var rectIdx = 1
    if let obs = rectReq.results {
        for r in obs {
            let bb = r.boundingBox
            let bx = Double(bb.origin.x)
            let by = Double(1.0 - bb.origin.y - bb.size.height)
            let bw = Double(bb.size.width)
            let bh = Double(bb.size.height)
            // 过滤掉几乎占满全屏的背景容器
            if bw > 0.95 && bh > 0.90 { continue }
            // IoU 非极大值去重：剔除内外边框高度重合的冗余框
            if acceptedRects.contains(where: { boxIoU(bx, by, bw, bh, $0.x, $0.y, $0.w, $0.h) > 0.78 }) {
                continue
            }
            acceptedRects.append((bx, by, bw, bh))
            let innerTexts = results
                .filter { $0.x >= bx && $0.x <= bx + bw && $0.y >= by && $0.y <= by + bh }
                .map { $0.text }
            let role = (bw > 0.5 && bh > 0.08) ? "Card" : (bh < 0.08 ? "Button" : "Container")
            let label = innerTexts.isEmpty ? "\(role) #\(rectIdx)" : innerTexts.prefix(2).joined(separator: " ")
            results.append(OcrItem(
                ref: "@u\(rectIdx)",
                role: role,
                text: label,
                confidence: (Double(r.confidence) * 100).rounded() / 100,
                x: ((bx + bw / 2.0) * 10000).rounded() / 10000,
                y: ((by + bh / 2.0) * 10000).rounded() / 10000,
                boxX: (bx * 10000).rounded() / 10000,
                boxY: (by * 10000).rounded() / 10000,
                boxW: (bw * 10000).rounded() / 10000,
                boxH: (bh * 10000).rounded() / 10000
            ))
            rectIdx += 1
        }
    }
    return results
}

// 使用纯 CoreText 在未翻转的 CGContext（原点左下角）中绘制清晰等宽标签
func drawTag(ctx: CGContext, text: String, x: CGFloat, topY: CGFloat, imgH: CGFloat,
             fontSize: CGFloat, bg: (CGFloat, CGFloat, CGFloat, CGFloat), fg: (CGFloat, CGFloat, CGFloat, CGFloat)) {
    let font = CTFontCreateWithName("Menlo-Bold" as CFString, fontSize, nil)
    let fgColor = CGColor(srgbRed: fg.0, green: fg.1, blue: fg.2, alpha: fg.3)
    let attrs: [CFString: Any] = [
        kCTFontAttributeName: font,
        kCTForegroundColorAttributeName: fgColor,
    ]
    let attrStr = CFAttributedStringCreate(nil, text as CFString, attrs as CFDictionary)!
    let line = CTLineCreateWithAttributedString(attrStr)
    var ascent: CGFloat = 0
    var descent: CGFloat = 0
    var leading: CGFloat = 0
    let textW = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, &leading))
    let padX = fontSize * 0.35
    let padY = fontSize * 0.2
    let boxW = textW + padX * 2
    let boxH = ascent + descent + padY * 2

    // 转换到左下角原点坐标系
    let cgY = max(2, min(imgH - boxH - 2, imgH - topY - boxH))
    let cgX = max(2, min(CGFloat(ctx.width) - boxW - 2, x))

    ctx.saveGState()
    ctx.setFillColor(red: bg.0, green: bg.1, blue: bg.2, alpha: bg.3)
    ctx.fill(CGRect(x: cgX, y: cgY, width: boxW, height: boxH))
    ctx.textMatrix = .identity
    ctx.textPosition = CGPoint(x: cgX + padX, y: cgY + padY + descent)
    CTLineDraw(line, ctx)
    ctx.restoreGState()
}

func renderOverlay(image: CGImage, items: [OcrItem], drawSom: Bool, drawGrid: Bool, outPath: String) -> Bool {
    let w = image.width
    let h = image.height
    let fw = CGFloat(w)
    let fh = CGFloat(h)
    guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(
            data: nil,
            width: w,
            height: h,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: cs,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          ) else { return false }

    ctx.draw(image, in: CGRect(x: 0, y: 0, width: fw, height: fh))
    let scale = max(1.0, fw / 390.0)

    if drawGrid {
        ctx.saveGState()
        ctx.setStrokeColor(red: 0.22, green: 0.74, blue: 0.97, alpha: 0.30)
        ctx.setLineWidth(1.0 * scale)
        for i in 1..<10 {
            let x = CGFloat(i) / 10.0 * fw
            ctx.move(to: CGPoint(x: x, y: 0))
            ctx.addLine(to: CGPoint(x: x, y: fh))
            ctx.strokePath()
            drawTag(ctx: ctx, text: String(format: ".%d", i), x: x + 2 * scale, topY: 4 * scale, imgH: fh,
                    fontSize: 9.0 * scale, bg: (0.05, 0.08, 0.14, 0.72), fg: (0.22, 0.74, 0.97, 1.0))
        }
        for j in 1..<20 {
            let topY = CGFloat(j) / 20.0 * fh
            let cgY = fh - topY
            ctx.move(to: CGPoint(x: 0, y: cgY))
            ctx.addLine(to: CGPoint(x: fw, y: cgY))
            ctx.strokePath()
            if j % 2 == 0 {
                drawTag(ctx: ctx, text: String(format: ".%d", j / 2), x: 3 * scale, topY: topY + 2 * scale, imgH: fh,
                        fontSize: 9.0 * scale, bg: (0.05, 0.08, 0.14, 0.72), fg: (0.22, 0.74, 0.97, 1.0))
            }
        }
        ctx.restoreGState()
    }

    if drawSom {
        let palette: [(CGFloat, CGFloat, CGFloat)] = [
            (0.22, 0.74, 0.97),
            (0.98, 0.57, 0.24),
            (0.13, 0.77, 0.37),
            (0.93, 0.28, 0.60),
            (0.65, 0.55, 0.98),
        ]
        for (idx, it) in items.enumerated() {
            let col = palette[idx % palette.count]
            let rx = CGFloat(it.boxX) * fw
            let topY = CGFloat(it.boxY) * fh
            let rw = max(16 * scale, CGFloat(it.boxW) * fw)
            let rh = max(14 * scale, CGFloat(it.boxH) * fh)
            let cgY = fh - topY - rh

            ctx.saveGState()
            ctx.setStrokeColor(red: col.0, green: col.1, blue: col.2, alpha: 0.92)
            ctx.setFillColor(red: col.0, green: col.1, blue: col.2, alpha: 0.12)
            ctx.setLineWidth(1.6 * scale)
            let rect = CGRect(x: rx, y: cgY, width: rw, height: rh)
            ctx.fill(rect)
            ctx.stroke(rect)
            ctx.restoreGState()

            drawTag(ctx: ctx, text: it.ref, x: rx, topY: max(2 * scale, topY - 13 * scale), imgH: fh,
                    fontSize: 9.0 * scale, bg: (col.0, col.1, col.2, 0.95), fg: (1, 1, 1, 1))
        }
    }

    guard let outImg = ctx.makeImage() else { return false }
    let outUrl = URL(fileURLWithPath: outPath)
    guard let dest = CGImageDestinationCreateWithURL(outUrl as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
        return false
    }
    let opts: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: 0.82]
    CGImageDestinationAddImage(dest, outImg, opts as CFDictionary)
    return CGImageDestinationFinalize(dest)
}

let args = CommandLine.arguments
guard args.count >= 3 else {
    fputs("Usage: sim-vision <ocr|som> <imagePath> [outPath] [--grid] [--no-som]\n", stderr)
    exit(1)
}

let mode = args[1]
let imagePath = args[2]
guard let img = loadCGImage(path: imagePath) else {
    fputs("Failed to load image: \(imagePath)\n", stderr)
    exit(2)
}

let items = (mode == "elements") ? detectUIElements(image: img) : runOCR(image: img)
var outPath = ""
let drawGrid = args.contains("--grid")
let drawSom = !args.contains("--no-som")

if mode == "som", args.count >= 4, !args[3].hasPrefix("--") {
    outPath = args[3]
    _ = renderOverlay(image: img, items: items, drawSom: drawSom, drawGrid: drawGrid, outPath: outPath)
}

struct Output: Codable {
    let width: Int
    let height: Int
    let ocrMode: String
    let items: [OcrItem]
    let outPath: String
}

let enc = JSONEncoder()
if let data = try? enc.encode(Output(width: img.width, height: img.height, ocrMode: usedOcrMode, items: items, outPath: outPath)) {
    FileHandle.standardOutput.write(data)
}
fflush(stdout)
_exit(0)
