import Foundation
import CoreImage
import AppKit

/// 程序入口。带 --render 参数时不启动界面，直接跑一遍渲染管线并写出图片（用于自动化测试）。
@main
enum Main {
    static func main() {
        let a = CommandLine.arguments
        if let i = a.firstIndex(of: "--render"), a.count > i + 3 {
            exit(Headless.run(input: a[i + 1], output: a[i + 2], test: a[i + 3]))
        }
        if #available(macOS 13, *), Compat.system >= 13 { LatentApp.main() } else { LegacyLatentApp.main() }
    }
}

enum Headless {
    static func testParams(_ name: String, _ src: PhotoSource) -> (EditParameters, RenderOptions, Quality) {
        var p = src.defaultParams
        var o = RenderOptions()
        var q = Quality.proxy
        switch name {
        case "identity": break
        case "tone":
            p.light.exposure = 0.4; p.light.contrast = 0.3; p.light.highlights = -0.6; p.light.shadows = 0.6
            p.light.whites = 0.2; p.light.blacks = -0.2; p.color.vibrance = 0.5; p.color.temperature = 0.3
        case "curves":
            p.curves.master = [CurvePoint(x: 0, y: 0), CurvePoint(x: 0.25, y: 0.15), CurvePoint(x: 0.75, y: 0.85), CurvePoint(x: 1, y: 1)]
            p.curves.blue = [CurvePoint(x: 0, y: 0.15), CurvePoint(x: 1, y: 0.85)]
        case "hsl":
            p.hsl.hue[5] = 1; p.hsl.sat[5] = 0.6; p.hsl.sat[0] = -1; p.hsl.lum[3] = 0.5
        case "bw":
            p.bw.enabled = true; p.bw.mix[5] = -0.8; p.light.contrast = 0.3
        case "grade":
            p.grading.shadows = Wheel(hue: 0.5, sat: 0.8, lum: 0); p.grading.highlights = Wheel(hue: 0.08, sat: 0.8, lum: 0)
            p.effects.fade = 0.3
        case "detail":
            p.detail.clarity = 0.8; p.detail.texture = 0.6; p.detail.dehaze = 0.5; p.detail.sharpen = 0.7; p.detail.noiseReduction = 0.3
        case "effects":
            p.effects.vignette = -0.7; p.effects.grain = 0.8; p.effects.grainSize = 0.6; p.effects.glow = 0.5
        case "optics":
            p.optics.distortion = 0.8; p.optics.caRed = 1; p.optics.caBlue = -1; p.optics.lensVignette = 0.5
        case "geometry":
            p.geometry.straighten = 12; p.geometry.perspV = 0.4; p.geometry.constrainCrop(src.fullSize)
        case "rotate":
            p.geometry.rotateQuarter(clockwise: true); p.geometry.flip(horizontal: true)
            p.geometry.cropSize = CGSize(width: 0.6, height: 0.5); p.geometry.cropCenter = CGPoint(x: 0.4, y: 0.4)
        case "uncropped":
            p.geometry.straighten = 12; p.geometry.constrainCrop(src.fullSize); o.uncropped = true
        case "masks":
            var m1 = Mask(kind: .linear, name: "L"); m1.adj.exposure = -1.5; m1.adj.saturation = 0.5
            var m2 = Mask(kind: .radial, name: "R"); m2.adj.exposure = 1.2; m2.center = CGPoint(x: 0.7, y: 0.6); m2.angle = 0.5
            var m3 = Mask(kind: .brush, name: "B"); m3.adj.saturation = -1
            m3.strokes = [BrushStroke(points: [CGPoint(x: 0.1, y: 0.8), CGPoint(x: 0.3, y: 0.9), CGPoint(x: 0.5, y: 0.8)], radius: 0.06)]
            var m4 = Mask(kind: .luminance, name: "Lum"); m4.adj.temperature = 1; m4.lumLo = 0.7; m4.lumHi = 1
            p.masks = [m1, m2, m3, m4]
        case "overlay":
            var m2 = Mask(kind: .radial, name: "R"); m2.center = CGPoint(x: 0.3, y: 0.3); m2.angle = 0.5
            p.masks = [m2]; o.overlayMask = m2.id
        case "subject":
            let ok = src.detectSubject()
            print("subject detected:", ok)
            var m = Mask(kind: .subject, name: "S"); m.invert = true; m.adj.saturation = -1; m.adj.exposure = -1
            p.masks = [m]
        case "spots":
            p.spots = [Spot(center: CGPoint(x: 0.5, y: 0.5), source: CGPoint(x: 0.62, y: 0.5), radius: 0.08, heal: false),
                       Spot(center: CGPoint(x: 0.3, y: 0.3), source: CGPoint(x: 0.3, y: 0.5), radius: 0.06, heal: true)]
        case "spot_clone":
            p.spots = [Spot(center: CGPoint(x: 0.5, y: 0.5), source: CGPoint(x: 0.62, y: 0.5), radius: 0.08, heal: false)]
        case "spot_heal":
            p.spots = [Spot(center: CGPoint(x: 0.3, y: 0.3), source: CGPoint(x: 0.3, y: 0.5), radius: 0.06, heal: true)]
        case "peaking": o.preview = .peaking
        case "false": o.preview = .falseColor
        case "clip": p.light.exposure = 1.5; o.clipHi = true; o.clipLo = true
        case "full": q = .full; p.light.contrast = 0.2; p.detail.sharpen = 0.5
        case _ where name.hasPrefix("lut:"):
            p.lut.path = String(name.dropFirst(4))
            print("lut parsed:", CubeLUT.load(p.lut.path!) != nil)
        default:
            print("unknown test \(name)")
        }
        return (p, o, q)
    }

    static func run(input: String, output: String, test: String) -> Int32 {
        let url = URL(fileURLWithPath: input)
        guard let src = PhotoSource(url: url) else { print("cannot open \(input)"); return 1 }
        print("opened: raw=\(src.isRAW) size=\(Int(src.fullSize.width))x\(Int(src.fullSize.height)) proxyScale=\(src.proxyScale)")
        if test.hasPrefix("export") {
            var p = src.defaultParams
            p.light.contrast = 0.2
            var s = ExportSettings()
            s.scale = test.split(separator: ":").compactMap { Double($0) }.first ?? 0.5   // export:<比例>
            do { try Exporter.export(src, p, s, to: URL(fileURLWithPath: output)); print("exported") }
            catch { print("export failed: \(error)"); return 1 }
            return 0
        }
        let (p, o, q) = testParams(test, src)
        let t0 = Date()
        let out = Renderer.shared.render(src, p, quality: q, opt: o)
        guard let cg = Renderer.shared.cgImage(out, maxEdge: 1100) else { print("render failed"); return 1 }
        print(String(format: "rendered %@ -> %dx%d (out %dx%d) in %.0f ms", test, cg.width, cg.height,
                     Int(out.size.width), Int(out.size.height), Date().timeIntervalSince(t0) * 1000))
        if let sc = Scopes.compute(out) { print(String(format: "clipHi=%.3f clipLo=%.3f", sc.clipHi, sc.clipLo)) }
        let rep = NSBitmapImageRep(cgImage: cg)
        guard let data = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.85]) else { return 1 }
        do {
            let target = URL(fileURLWithPath: output)
            try Exporter.checkDestination(src, target)
            try data.write(to: target, options: .atomic)
        } catch { print("write failed: \(error.localizedDescription)"); return 1 }
        return 0
    }
}
