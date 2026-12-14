// Draws the app icon: a terminal prompt standing in a fenced paddock.
//   swift Tools/make-icon.swift build/icon.png && (cd app && npx tauri icon ../build/icon.png)
import AppKit

let size = 1024.0
let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "icon.png"
let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: Int(size), pixelsHigh: Int(size), bitsPerSample: 8,
    samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
    bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)

func color(_ hex: UInt32, _ alpha: CGFloat = 1) -> NSColor {
    NSColor(
        srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255,
        blue: CGFloat(hex & 0xff) / 255, alpha: alpha)
}
func pill(_ rect: NSRect) -> NSBezierPath {
    let r = min(rect.width, rect.height) / 2
    return NSBezierPath(roundedRect: rect, xRadius: r, yRadius: r)
}

// macOS icon grid: the shape sits inside a margin.
let body = NSRect(x: 100, y: 100, width: 824, height: 824)
let shape = NSBezierPath(roundedRect: body, xRadius: 185, yRadius: 185)
NSGradient(starting: color(0x2b3140), ending: color(0x13151a))!.draw(in: shape, angle: -90)
NSGraphicsContext.saveGraphicsState()
shape.addClip()

// Ground: a low green rise the fence stands on.
let ground = NSBezierPath(ovalIn: NSRect(x: -80, y: -120, width: 1184, height: 470))
NSGradient(starting: color(0x3f8f63), ending: color(0x24573d))!.draw(in: ground, angle: -90)

// The prompt, above the fence.
let chevron = NSBezierPath()
chevron.move(to: NSPoint(x: 300, y: 800))
chevron.line(to: NSPoint(x: 440, y: 690))
chevron.line(to: NSPoint(x: 300, y: 580))
chevron.lineWidth = 62
chevron.lineCapStyle = .round
chevron.lineJoinStyle = .round
color(0x6db3ff).setStroke()
chevron.stroke()
color(0xe6eaf2).setFill()
pill(NSRect(x: 510, y: 560, width: 230, height: 60)).fill()

// The fence: two rails behind four posts.
let wood = NSGradient(starting: color(0xf2e3c4), ending: color(0xcdb489))!
for y in [330.0, 220.0] {
    wood.draw(in: pill(NSRect(x: 70, y: y, width: 884, height: 50)), angle: -90)
}
for x in [215.0, 395.0, 575.0, 755.0] {
    let post = NSBezierPath()
    // A post with a pointed top.
    post.move(to: NSPoint(x: x, y: 150))
    post.line(to: NSPoint(x: x, y: 420))
    post.line(to: NSPoint(x: x + 30, y: 455))
    post.line(to: NSPoint(x: x + 60, y: 420))
    post.line(to: NSPoint(x: x + 60, y: 150))
    post.close()
    wood.draw(in: post, angle: -90)
    color(0x000000, 0.18).setStroke()
    post.lineWidth = 3
    post.stroke()
}
NSGraphicsContext.restoreGraphicsState()

NSGraphicsContext.current?.flushGraphics()
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
