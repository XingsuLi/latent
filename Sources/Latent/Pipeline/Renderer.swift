import Foundation
import CoreImage
import CoreImage.CIFilterBuiltins
import Metal

enum PreviewMode: String, CaseIterable, Identifiable {
    case normal, peaking, falseColor, red, green, blue, luma
    var id: String { rawValue }
    var title: String {
        switch self {
        case .normal: return "正常"
        case .peaking: return "峰值对焦"
        case .falseColor: return "伪色曝光"
        case .red: return "红色通道"
        case .green: return "绿色通道"
        case .blue: return "蓝色通道"
        case .luma: return "亮度"
        }
    }
}

struct RenderOptions {
    var uncropped = false        // 裁剪模式：显示拉直后但未裁剪的整幅画面
    var original = false         // 只保留几何变换，其余恢复默认（用于前后对比）
    var overlayMask: UUID? = nil // 把这个蒙版用红色叠加显示出来
    var preview = PreviewMode.normal
    var clipHi = false
    var clipLo = false
}

struct RenderOutput {
    let image: CIImage   // 范围为 (0,0)-(size × scale)
    let size: CGSize     // 输出的全分辨率像素尺寸
    let scale: CGFloat
}

func hueRGB(_ h: Double) -> (Double, Double, Double) {
    let f = { (n: Double) -> Double in
        let k = (n + h * 6).truncatingRemainder(dividingBy: 6)
        return 1 - max(0, min(k, 4 - k, 1))
    }
    return (f(5), f(3), f(1))
}

/// 渲染管线。render() 本身不计算任何像素，只是把参数翻译成一张 Core Image 滤镜图；
/// 真正的计算在显示或导出时由 GPU 按需完成，而且只算实际需要的那块区域。
final class Renderer {
    static let shared = Renderer()

    let device: MTLDevice
    let context: CIContext
    let sRGB = CGColorSpace(name: CGColorSpace.sRGB)!
    let displayP3 = CGColorSpace(name: CGColorSpace.displayP3)!

    private let lock = NSLock()
    private var curveCache: (CurveSet, CIImage)?
    static let curveSamples = 1024

    private init() {
        device = MTLCreateSystemDefaultDevice()!
        context = CIContext(mtlDevice: device, options: [
            .workingColorSpace: CGColorSpace(name: CGColorSpace.extendedLinearSRGB)!,
            .workingFormat: CIFormat.RGBAh,
            .cacheIntermediates: true,
            .name: "Latent",
        ])
    }

    private func blur(_ i: CIImage, _ sigma: Double) -> CIImage {
        i.clampedToExtent().applyingGaussianBlur(sigma: max(sigma, 0.3)).cropped(to: i.extent)
    }

    private func curveImage(_ c: CurveSet) -> CIImage {
        lock.lock(); defer { lock.unlock() }
        if let cc = curveCache, cc.0 == c { return cc.1 }
        let n = Self.curveSamples
        let lut = CurveMath.lut(c, count: n)
        let data = lut.withUnsafeBufferPointer { Data(buffer: $0) }
        let img = CIImage(bitmapData: data, bytesPerRow: n * 16, size: CGSize(width: n, height: 1),
                          format: .RGBAf, colorSpace: nil)
        curveCache = (c, img)
        return img
    }

    private func wbGain(temperature t: Double, tint: Double, exposure: Double) -> CIVector {
        var r = exp(t * 0.30), g = exp(-tint * 0.22), b = exp(-t * 0.30)
        let n = 0.2126 * r + 0.7152 * g + 0.0722 * b
        let e = pow(2, exposure) / n
        r *= e; g *= e; b *= e
        return V(r, g, b, 1)
    }

    private func wheelVec(_ w: Wheel) -> CIVector {
        let (r, g, b) = hueRGB(w.hue)
        let l = 0.2126 * r + 0.7152 * g + 0.0722 * b
        let k = w.sat * 0.3
        return V((r - l) * k, (g - l) * k, (b - l) * k, w.lum * 0.6)
    }

    // MARK: 蒙版

    func maskImage(_ m: Mask, src: PhotoSource, pristine: CIImage, ext: CGRect) -> CIImage? {
        let W = Double(ext.width), H = Double(ext.height)
        func ci(_ p: CGPoint) -> CGPoint { CGPoint(x: Double(p.x) * W, y: (1 - Double(p.y)) * H) }
        let white = CIColor(red: 1, green: 1, blue: 1), black = CIColor(red: 0, green: 0, blue: 0)
        switch m.kind {
        case .linear:
            let f = CIFilter.smoothLinearGradient()
            f.point0 = ci(m.p0); f.point1 = ci(m.p1); f.color0 = white; f.color1 = black
            return f.outputImage?.cropped(to: ext)
        case .radial:
            let f = CIFilter.radialGradient()
            f.center = .zero
            f.radius0 = Float(1000 * (1 - min(max(m.feather, 0.01), 1)))
            f.radius1 = 1000
            f.color0 = white; f.color1 = black
            let c = ci(m.center)
            let t = CGAffineTransform(translationX: c.x, y: c.y)
                .rotated(by: -m.angle)
                .scaledBy(x: max(m.rx * W, 1) / 1000, y: max(m.ry * W, 1) / 1000)
            return f.outputImage?.transformed(by: t).cropped(to: ext)
        case .brush:
            guard let b = BrushCache.shared.image(for: m, sourceSize: src.fullSize) else { return nil }
            return b.transformed(by: CGAffineTransform(scaleX: ext.width / b.extent.width, y: ext.height / b.extent.height))
                .cropped(to: ext)
        case .luminance:
            return K.lumaRange.apply(extent: ext, arguments: [pristine, V(m.lumLo, m.lumHi, m.rangeFeather, 0)])
        case .color:
            return K.colorRange.apply(extent: ext, arguments: [pristine, V(m.targetR, m.targetG, m.targetB, 1),
                                                                V(m.tolerance, m.rangeFeather)])
        case .subject:
            guard let s = src.subjectMask else { return nil }
            return s.transformed(by: CGAffineTransform(scaleX: ext.width / s.extent.width, y: ext.height / s.extent.height))
                .cropped(to: ext)
        }
    }

    // MARK: 主管线

    func render(_ src: PhotoSource, _ params: EditParameters, quality: Quality, opt: RenderOptions = RenderOptions()) -> RenderOutput {
        var p = params
        if opt.original {
            p = src.defaultParams
            p.geometry = params.geometry
        }
        let base = src.base(p, quality: quality)
        var img = base.image
        let ws = base.scale
        let ext = img.extent
        let W = Double(ext.width), H = Double(ext.height)
        let unit = max(W, H) / 3000.0   // 半径类参数以"长边 3000 像素"为基准，保证预览与导出一致
        let pristine = img

        // 1. 镜头校正
        let o = p.optics
        if o.distortion != 0 {
            img = K.distort.apply(extent: ext, roiCallback: { _, _ in ext }, image: img,
                                  arguments: [V(W / 2, H / 2, hypot(W, H) / 2, 0), o.distortion * 0.3]) ?? img
        }
        if o.caRed != 0 || o.caBlue != 0 {
            let pad = CGFloat(max(W, H) * 0.004 + 2)
            img = K.ca.apply(extent: ext, roiCallback: { _, r in r.insetBy(dx: -pad, dy: -pad) },
                             arguments: [img.clampedToExtent(), V(W / 2, H / 2, 0, 0), V(o.caRed * 0.004, o.caBlue * 0.004)])?
                .cropped(to: ext) ?? img
        }
        if o.lensVignette != 0 {
            img = K.vignette.apply(extent: ext, arguments: [img, V(W / 2, H / 2, W / 2, H / 2),
                                                            V(o.lensVignette * 0.6, 0.45, 1.0, 1.0)]) ?? img
        }

        // 2. 污点修复：每个污点只在自己的小矩形内运算，再贴回整幅画面
        for s in p.spots {
            let r = s.radius * W
            guard r > 0.5 else { continue }
            let cx = Double(s.center.x) * W, cy = (1 - Double(s.center.y)) * H
            let dx = Double(s.source.x - s.center.x) * W, dy = -Double(s.source.y - s.center.y) * H
            let rect = CGRect(x: cx - r - 1, y: cy - r - 1, width: 2 * r + 2, height: 2 * r + 2).intersection(ext)
            guard !rect.isEmpty else { continue }
            let clamped = img.clampedToExtent()
            let bl = s.heal ? clamped.applyingGaussianBlur(sigma: max(1.5, r * 0.4)) : clamped
            let pad = CGFloat(2)
            if let patch = K.spot.apply(extent: rect, roiCallback: { _, q in
                q.union(q.offsetBy(dx: dx, dy: dy)).insetBy(dx: -pad, dy: -pad)
            }, arguments: [clamped, bl, V(cx, cy, r, max(s.feather, 0.05)), V(dx, dy, s.heal ? 1 : 0, s.opacity)]) {
                img = patch.cropped(to: rect).composited(over: img)
            }
        }

        // 3. 降噪
        let d = p.detail
        if d.noiseReduction > 0 {
            let f = CIFilter.noiseReduction()
            f.inputImage = img.clampedToExtent()
            f.noiseLevel = Float(d.noiseReduction * 0.08)
            f.sharpness = 0.4
            img = f.outputImage?.cropped(to: ext) ?? img
        }

        // 4. 影调与基础色彩
        let l = p.light, c = p.color
        let gain = base.kernelWB ? wbGain(temperature: c.temperature, tint: c.tint, exposure: l.exposure) : V(1, 1, 1, 1)
        let toneNeeded = (base.kernelWB && (c.temperature != 0 || c.tint != 0 || l.exposure != 0))
            || l.contrast != 0 || l.highlights != 0 || l.shadows != 0 || l.whites != 0 || l.blacks != 0
            || l.brightness != 0 || c.vibrance != 0 || c.saturation != 0
        if toneNeeded {
            let b = (l.highlights != 0 || l.shadows != 0) ? blur(img, 22 * unit) : img
            img = K.tone.apply(extent: ext, arguments: [img, b, gain,
                                                        V(l.contrast, l.highlights, l.shadows, l.whites),
                                                        V(l.blacks, l.brightness, c.vibrance, c.saturation)]) ?? img
        }

        // 5. 曲线 → HSL/黑白 → 色彩分级 → LUT
        if p.curves != CurveSet() {
            let lut = curveImage(p.curves)
            let le = lut.extent
            img = K.curves.apply(extent: ext, roiCallback: { i, r in i == 0 ? r : le },
                                 arguments: [img, lut, Double(Self.curveSamples)]) ?? img
        }
        if p.bw.enabled {
            let z = V(0, 0, 0, 0), m = p.bw.mix
            img = K.hsl.apply(extent: ext, arguments: [img, z, z, z, z, V(m[0], m[1], m[2], m[3]), V(m[4], m[5], m[6], m[7]), 1.0]) ?? img
        } else if p.hsl != HSLParams() {
            let h = p.hsl.hue, s = p.hsl.sat, lm = p.hsl.lum
            img = K.hsl.apply(extent: ext, arguments: [img, V(h[0], h[1], h[2], h[3]), V(h[4], h[5], h[6], h[7]),
                                                       V(s[0], s[1], s[2], s[3]), V(s[4], s[5], s[6], s[7]),
                                                       V(lm[0], lm[1], lm[2], lm[3]), V(lm[4], lm[5], lm[6], lm[7]), 0.0]) ?? img
        }
        let g = p.grading
        if g != GradingParams() || p.effects.fade != 0 {
            img = K.grade.apply(extent: ext, arguments: [img, wheelVec(g.shadows), wheelVec(g.midtones), wheelVec(g.highlights),
                                                         V(g.balance, g.blending, p.effects.fade, 0)]) ?? img
        }
        if let path = p.lut.path, p.lut.intensity > 0, let cube = CubeLUT.load(path) {
            let f = CIFilter.colorCubeWithColorSpace()
            f.inputImage = img
            f.cubeDimension = Float(cube.dimension)
            f.cubeData = cube.data
            f.colorSpace = sRGB
            if let out = f.outputImage {
                img = p.lut.intensity >= 1 ? out : (K.mix.apply(extent: ext, arguments: [img, out, p.lut.intensity]) ?? img)
            }
        }

        // 6. 去雾、纹理、清晰度、锐化、柔光
        if d.dehaze != 0 {
            var dark = img
            if d.dehaze > 0, let mc = K.minChannel.apply(extent: ext, arguments: [img]) {
                let f = CIFilter.morphologyRectangleMinimum()
                f.inputImage = mc.clampedToExtent()
                let sz = Float(Int(max(1, 6 * unit)) * 2 + 1)
                f.width = sz; f.height = sz
                if let mo = f.outputImage { dark = blur(mo.cropped(to: ext), 10 * unit) }
            }
            img = K.dehaze.apply(extent: ext, arguments: [img, dark, d.dehaze]) ?? img
        }
        if d.texture != 0 || d.clarity != 0 {
            let bs = d.texture != 0 ? blur(img, 2.5 * unit) : img
            let bl = d.clarity != 0 ? blur(img, 28 * unit) : img
            img = K.detail.apply(extent: ext, arguments: [img, bs, bl, V(d.texture, d.clarity)]) ?? img
        }
        if d.sharpen > 0 {
            let f = CIFilter.sharpenLuminance()
            f.inputImage = img.clampedToExtent()
            f.sharpness = Float(d.sharpen * 1.6)
            f.radius = Float(max(0.3, d.sharpenRadius * 1.7 * Double(ws)))
            img = f.outputImage?.cropped(to: ext) ?? img
        }
        if p.effects.glow > 0 {
            let f = CIFilter.bloom()
            f.inputImage = img.clampedToExtent()
            f.radius = Float(18 * unit)
            f.intensity = Float(p.effects.glow * 0.8)
            img = f.outputImage?.cropped(to: ext) ?? img
        }

        // 7. 局部调整
        var overlay: CIImage?
        for m in p.masks where m.enabled {
            guard let mi = maskImage(m, src: src, pristine: pristine, ext: ext) else { continue }
            if opt.overlayMask == m.id { overlay = m.invert ? mi.applyingFilter("CIColorInvert") : mi }
            let a = m.adj
            guard a != LocalAdjust(), m.opacity > 0 else { continue }
            let bl = a.clarity != 0 ? blur(img, 28 * unit) : img
            img = K.local.apply(extent: ext, arguments: [
                img, mi, bl, wbGain(temperature: a.temperature, tint: a.tint, exposure: a.exposure),
                V(a.contrast, a.highlights, a.shadows, a.saturation),
                V(a.clarity, m.opacity, m.invert ? 1 : 0, 0)]) ?? img
        }
        if let ov = overlay {
            img = K.overlay.apply(extent: ext, arguments: [img, ov, V(1, 0.12, 0.08, 0.55), V(0, 0)]) ?? img
        }

        // 8. 几何：整条变换链合成一个矩阵，只重采样一次
        let geo = p.geometry.resolve(src.fullSize)
        let M = opt.uncropped ? geo.toDisplay : geo.toOutput
        let outSize = opt.uncropped ? geo.displaySize : geo.outputSize
        var oext = ext
        if !geo.isIdentity {
            oext = CGRect(x: 0, y: 0, width: (outSize.width * ws).rounded(), height: (outSize.height * ws).rounded())
            let W0 = src.fullSize.width, H0 = src.fullSize.height
            func map(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
                let q = M.apply(CGPoint(x: x, y: y))
                return CGPoint(x: q.x * ws, y: (outSize.height - q.y) * ws)
            }
            let f = CIFilter.perspectiveTransform()
            f.inputImage = img
            f.topLeft = map(0, 0); f.topRight = map(W0, 0)
            f.bottomRight = map(W0, H0); f.bottomLeft = map(0, H0)
            img = (f.outputImage ?? img).cropped(to: oext)
        }

        // 9. 暗角与颗粒（作用在裁剪后的画面上）
        if !opt.uncropped {
            let e = p.effects
            let ow = Double(oext.width), oh = Double(oext.height)
            if e.vignette != 0 {
                img = K.vignette.apply(extent: oext, arguments: [img, V(ow / 2, oh / 2, ow / 2, oh / 2),
                                                                 V(e.vignette, e.vignetteMidpoint, e.vignetteFeather, e.vignetteRoundness)]) ?? img
            }
            if e.grain > 0, let noise = CIFilter.randomGenerator().outputImage {
                let gs = CGFloat(max(0.5, (0.7 + e.grainSize * 3.0) * Double(ws) * max(Double(src.fullSize.width), Double(src.fullSize.height)) / 3000))
                let n = noise.transformed(by: CGAffineTransform(scaleX: gs, y: gs)).cropped(to: oext)
                img = K.grain.apply(extent: oext, arguments: [img, n, e.grain]) ?? img
            }
        }

        // 10. 预览模式
        switch opt.preview {
        case .normal:
            if opt.clipHi || opt.clipLo {
                img = K.preview.apply(extent: oext, arguments: [img, 1.0, V(opt.clipHi ? 1 : 0, opt.clipLo ? 1 : 0)]) ?? img
            }
        case .peaking:
            if let edges = K.edge.apply(extent: oext, roiCallback: { _, r in r.insetBy(dx: -1, dy: -1) },
                                        arguments: [img.clampedToExtent()]) {
                img = K.overlay.apply(extent: oext, arguments: [img, edges, V(0.1, 1.0, 0.25, 1), V(0.14, 0.7)]) ?? img
            }
        case .falseColor, .red, .green, .blue, .luma:
            let mode: Double = [.falseColor: 2, .red: 3, .green: 4, .blue: 5, .luma: 6][opt.preview] ?? 2
            img = K.preview.apply(extent: oext, arguments: [img, mode, V(0, 0)]) ?? img
        }
        return RenderOutput(image: img, size: outSize, scale: ws)
    }

    /// 渲染成一张 sRGB 的 CGImage，最长边不超过 maxEdge
    func cgImage(_ out: RenderOutput, maxEdge: CGFloat) -> CGImage? {
        let e = out.image.extent
        let s = min(1, maxEdge / max(e.width, e.height))
        let img = s < 1 ? out.image.transformed(by: CGAffineTransform(scaleX: s, y: s)) : out.image
        let r = CGRect(x: 0, y: 0, width: (e.width * s).rounded(.down), height: (e.height * s).rounded(.down))
        return context.createCGImage(img, from: r, format: .RGBA8, colorSpace: sRGB)
    }

    /// 读取原图某一点的颜色（gamma 编码 RGB），供颜色范围蒙版的吸管使用
    func sampleColor(_ src: PhotoSource, _ params: EditParameters, at n: CGPoint) -> (Double, Double, Double)? {
        let base = src.base(params, quality: .proxy)
        let e = base.image.extent
        let x = min(max(n.x, 0), 1) * (e.width - 3), y = (1 - min(max(n.y, 0), 1)) * (e.height - 3)
        var px = [Float](repeating: 0, count: 4 * 9)
        context.render(base.image, toBitmap: &px, rowBytes: 48, bounds: CGRect(x: x.rounded(.down), y: y.rounded(.down), width: 3, height: 3),
                       format: .RGBAf, colorSpace: CGColorSpace(name: CGColorSpace.linearSRGB))
        var r = 0.0, g = 0.0, b = 0.0
        for i in 0..<9 { r += Double(px[i * 4]); g += Double(px[i * 4 + 1]); b += Double(px[i * 4 + 2]) }
        let enc = { (v: Double) in pow(max(v / 9, 0), 1 / 2.2) }
        return (enc(r), enc(g), enc(b))
    }
}
