import AppKit
import CoreGraphics
import Foundation

let args = CommandLine.arguments
guard args.count >= 2 else {
    fputs("Usage: swift render-dmg-bg-mac.swift <output-png-path>\n", stderr)
    exit(1)
}
let outPath = args[1]

let ptW: CGFloat = 540
let ptH: CGFloat = 420
let scale: CGFloat = 2.0
let pxW = Int(ptW * scale)
let pxH = Int(ptH * scale)

guard let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: pxW,
    pixelsHigh: pxH,
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: 0,
    bitsPerPixel: 0
) else {
    fputs("Failed to create bitmap\n", stderr)
    exit(1)
}
rep.size = NSSize(width: ptW, height: ptH)

NSGraphicsContext.saveGraphicsState()
guard let nsCtx = NSGraphicsContext(bitmapImageRep: rep) else {
    fputs("Failed to create graphics context\n", stderr)
    exit(1)
}
NSGraphicsContext.current = nsCtx
let ctx = nsCtx.cgContext
ctx.setAllowsAntialiasing(true)
ctx.setShouldAntialias(true)
ctx.setAllowsFontSmoothing(true)
ctx.setShouldSmoothFonts(true)

// Flip coordinate system so y=0 is at the top (matches Finder DMG icon coordinates)
ctx.translateBy(x: 0, y: ptH)
ctx.scaleBy(x: 1, y: -1)

func color(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1.0) -> NSColor {
    return NSColor(srgbRed: r / 255.0, green: g / 255.0, blue: b / 255.0, alpha: a)
}

// 1. Warm paper background
color(246, 245, 241).setFill()
ctx.fill(CGRect(x: 0, y: 0, width: ptW, height: ptH))

// 2. Subtle architectural grid (24pt)
ctx.saveGState()
ctx.setStrokeColor(color(22, 21, 19, 0.035).cgColor)
ctx.setLineWidth(1.0)
var gx: CGFloat = 24
while gx < ptW {
    ctx.move(to: CGPoint(x: gx + 0.5, y: 0))
    ctx.addLine(to: CGPoint(x: gx + 0.5, y: ptH))
    gx += 24
}
var gy: CGFloat = 24
while gy < ptH {
    ctx.move(to: CGPoint(x: 0, y: gy + 0.5))
    ctx.addLine(to: CGPoint(x: ptW, y: gy + 0.5))
    gy += 24
}
ctx.strokePath()
ctx.restoreGState()

// 3. Top gold accent bar
color(223, 176, 83).setFill()
ctx.fill(CGRect(x: 0, y: 0, width: ptW, height: 3))

// 4. Drag arrow (centered at y=118 between x=145 and x=395)
let arrowY: CGFloat = 118
ctx.saveGState()
// Gold leading tick
let tickPath = NSBezierPath(roundedRect: CGRect(x: 200, y: arrowY - 2, width: 8, height: 4), xRadius: 2, yRadius: 2)
color(223, 176, 83, 0.95).setFill()
tickPath.fill()

// Charcoal shaft
let shaftPath = NSBezierPath(roundedRect: CGRect(x: 214, y: arrowY - 2.2, width: 92, height: 4.4), xRadius: 2.2, yRadius: 2.2)
color(42, 40, 36).setFill()
shaftPath.fill()

// Gold arrowhead
let head = NSBezierPath()
head.move(to: CGPoint(x: 332, y: arrowY))
head.line(to: CGPoint(x: 302, y: arrowY - 13))
head.line(to: CGPoint(x: 302, y: arrowY + 13))
head.close()
color(212, 155, 53).setFill()
head.fill()
ctx.restoreGState()

// 5. Subtle dashed divider between drag zone and helper card
ctx.saveGState()
ctx.setStrokeColor(color(22, 21, 19, 0.12).cgColor)
ctx.setLineWidth(1.0)
ctx.setLineDash(phase: 0, lengths: [4, 4])
ctx.move(to: CGPoint(x: 32, y: 214.5))
ctx.addLine(to: CGPoint(x: 508, y: 214.5))
ctx.strokePath()
ctx.restoreGState()

// 6. Bottom helper card (y: 234..394, height: 160)
let cardRect = CGRect(x: 32, y: 234, width: 476, height: 160)
let cardPath = NSBezierPath(roundedRect: cardRect, xRadius: 10, yRadius: 10)
color(255, 255, 255, 0.94).setFill()
cardPath.fill()
color(22, 21, 19, 0.11).setStroke()
cardPath.lineWidth = 1.0
cardPath.stroke()

// Card top-left gold accent bar
color(223, 176, 83, 0.95).setFill()
ctx.fill(CGRect(x: 46, y: 234, width: 44, height: 3))

// Vertical hairline separating text (left) and Install Helper icon slot (right)
ctx.saveGState()
ctx.setStrokeColor(color(22, 21, 19, 0.08).cgColor)
ctx.setLineWidth(1.0)
ctx.move(to: CGPoint(x: 372.5, y: 252))
ctx.addLine(to: CGPoint(x: 372.5, y: 376))
ctx.strokePath()
ctx.restoreGState()

// Helper to draw right-side-up text at top-left (x, y) inside flipped coordinates
func drawText(_ text: String, x: CGFloat, y: CGFloat, font: NSFont, textColor: NSColor) {
    let attrs: [NSAttributedString.Key: Any] = [
        .font: font,
        .foregroundColor: textColor
    ]
    let str = NSAttributedString(string: text, attributes: attrs)
    let size = str.size()
    ctx.saveGState()
    ctx.translateBy(x: x, y: y + size.height)
    ctx.scaleBy(x: 1, y: -1)
    str.draw(at: NSPoint(x: 0, y: 0))
    ctx.restoreGState()
}

let fontTitle = NSFont.systemFont(ofSize: 12.5, weight: .semibold)
let fontSubEn = NSFont.systemFont(ofSize: 10.5, weight: .medium)
let fontBodyZh = NSFont.systemFont(ofSize: 11.5, weight: .medium)
let fontBodyEn = NSFont.systemFont(ofSize: 10, weight: .regular)
let fontMono = NSFont(name: "SFMono-Medium", size: 11) ?? NSFont.monospacedSystemFont(ofSize: 11, weight: .medium)

drawText("提示「已损坏」？ / Damaged? / 開けない？", x: 50, y: 250, font: fontTitle, textColor: color(22, 21, 19))
drawText("未签名开源软件属正常现象 · Unsigned open-source build", x: 50, y: 271, font: fontSubEn, textColor: color(122, 117, 107))

drawText("截图发给 Codex / Claude / Antigravity 自动解锁", x: 50, y: 295, font: fontBodyZh, textColor: color(42, 40, 36))
drawText("Screenshot to AI assistant · AI助手にスクショで解除", x: 50, y: 314, font: fontBodyEn, textColor: color(122, 117, 107))

// Command strip
let cmdRect = CGRect(x: 50, y: 340, width: 306, height: 34)
let cmdPath = NSBezierPath(roundedRect: cmdRect, xRadius: 6, yRadius: 6)
color(244, 242, 236).setFill()
cmdPath.fill()
color(22, 21, 19, 0.10).setStroke()
cmdPath.lineWidth = 1.0
cmdPath.stroke()

drawText("xattr -cr /Applications/LocalMCP.app", x: 60, y: 350, font: fontMono, textColor: color(22, 21, 19))

NSGraphicsContext.restoreGraphicsState()

guard let pngData = rep.representation(using: .png, properties: [:]) else {
    fputs("Failed to encode PNG\n", stderr)
    exit(1)
}
try pngData.write(to: URL(fileURLWithPath: outPath))
