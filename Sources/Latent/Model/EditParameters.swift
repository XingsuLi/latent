import Foundation
import CoreGraphics

// 一张照片的全部编辑 = 这一个值类型。原图永远不被修改，
// 撤销、复制粘贴、存盘都只是在复制/替换这个结构体。
// 约定：除特别说明外，滑块值范围 -1...1（界面上显示为 -100...100）。

struct RawParams: Codable, Equatable {
    var boost = 1.0
    var boostShadow = 1.0
    var lumaNR = 0.0
    var colorNR = 0.0
    var sharpness = 0.0
    var contrast = 0.0
    var detail = 0.0
    var moire = 0.0
    var localToneMap = 0.0
    var edr = 0.0
    var gamutMapping = true
    var lensCorrection = true
}

struct LightParams: Codable, Equatable {
    var exposure = 0.0      // EV，-5...5
    var contrast = 0.0
    var brightness = 0.0
    var highlights = 0.0
    var shadows = 0.0
    var whites = 0.0
    var blacks = 0.0
}

struct ColorParams: Codable, Equatable {
    var temperature = 0.0
    var tint = 0.0
    var vibrance = 0.0
    var saturation = 0.0
}

struct CurvePoint: Codable, Equatable {
    var x: Double
    var y: Double
}

struct CurveSet: Codable, Equatable {
    static let identity = [CurvePoint(x: 0, y: 0), CurvePoint(x: 1, y: 1)]
    var master = CurveSet.identity
    var red = CurveSet.identity
    var green = CurveSet.identity
    var blue = CurveSet.identity
}

struct HSLParams: Codable, Equatable {
    // 8 个色带：红 橙 黄 绿 青 蓝 紫 洋红
    var hue = [Double](repeating: 0, count: 8)
    var sat = [Double](repeating: 0, count: 8)
    var lum = [Double](repeating: 0, count: 8)
}

struct Wheel: Codable, Equatable {
    var hue = 0.0   // 0...1
    var sat = 0.0   // 0...1
    var lum = 0.0   // -1...1
}

struct GradingParams: Codable, Equatable {
    var shadows = Wheel()
    var midtones = Wheel()
    var highlights = Wheel()
    var balance = 0.0
    var blending = 0.5
}

struct BWParams: Codable, Equatable {
    var enabled = false
    var mix = [Double](repeating: 0, count: 8)
}

struct DetailParams: Codable, Equatable {
    var sharpen = 0.0        // 0...1
    var sharpenRadius = 1.0  // 0.5...3
    var noiseReduction = 0.0 // 0...1
    var texture = 0.0
    var clarity = 0.0
    var dehaze = 0.0
}

struct EffectParams: Codable, Equatable {
    var vignette = 0.0
    var vignetteMidpoint = 0.5
    var vignetteFeather = 0.7
    var vignetteRoundness = 0.0
    var grain = 0.0          // 0...1
    var grainSize = 0.3      // 0...1
    var fade = 0.0           // 0...1
    var glow = 0.0           // 0...1
}

struct OpticsParams: Codable, Equatable {
    var distortion = 0.0
    var caRed = 0.0
    var caBlue = 0.0
    var lensVignette = 0.0
}

struct GeometryParams: Codable, Equatable {
    var quarterTurns = 0     // 顺时针 90° 的次数
    var flipH = false
    var flipV = false
    var straighten = 0.0     // 度，-45...45
    var perspV = 0.0
    var perspH = 0.0
    var cropCenter = CGPoint(x: 0.5, y: 0.5)
    var cropSize = CGSize(width: 1, height: 1)
    var aspect: Double? = nil  // 锁定的宽高比；nil = 自由
}

struct LUTParams: Codable, Equatable {
    var path: String? = nil
    var intensity = 1.0
}

struct LocalAdjust: Codable, Equatable {
    var exposure = 0.0
    var contrast = 0.0
    var highlights = 0.0
    var shadows = 0.0
    var saturation = 0.0
    var temperature = 0.0
    var tint = 0.0
    var clarity = 0.0
}

struct BrushStroke: Codable, Equatable {
    var points: [CGPoint] = []   // 原图归一化坐标，左上角为原点
    var radius = 0.05            // 以原图宽度为单位
    var feather = 0.6
    var flow = 0.6
    var erase = false
}

enum MaskKind: String, Codable, CaseIterable {
    case linear, radial, brush, luminance, color, subject
    var title: String {
        switch self {
        case .linear: return "线性渐变"
        case .radial: return "径向渐变"
        case .brush: return "画笔"
        case .luminance: return "亮度范围"
        case .color: return "颜色范围"
        case .subject: return "主体识别"
        }
    }
    var symbol: String {
        switch self {
        case .linear: return "rectangle.bottomhalf.inset.filled"
        case .radial: return "circle.dashed"
        case .brush: return "paintbrush.pointed"
        case .luminance: return "sun.max"
        case .color: return "eyedropper"
        case .subject: return "person.crop.rectangle"
        }
    }
}

struct Mask: Codable, Equatable, Identifiable {
    var id = UUID()
    var kind: MaskKind
    var name: String
    var enabled = true
    var invert = false
    var opacity = 1.0
    // 线性渐变：p0 处效果最强，p1 处为零
    var p0 = CGPoint(x: 0.5, y: 0.25)
    var p1 = CGPoint(x: 0.5, y: 0.6)
    // 径向渐变：半径以原图宽度为单位
    var center = CGPoint(x: 0.5, y: 0.5)
    var rx = 0.25
    var ry = 0.18
    var angle = 0.0
    var feather = 0.5
    // 画笔
    var strokes: [BrushStroke] = []
    // 亮度范围
    var lumLo = 0.0
    var lumHi = 0.4
    var rangeFeather = 0.15
    // 颜色范围（gamma 编码的 RGB）
    var targetR = 0.3
    var targetG = 0.5
    var targetB = 0.8
    var tolerance = 0.12
    var adj = LocalAdjust()
}

struct Spot: Codable, Equatable, Identifiable {
    var id = UUID()
    var center: CGPoint
    var source: CGPoint
    var radius = 0.02     // 以原图宽度为单位
    var feather = 0.4
    var heal = true
    var opacity = 1.0
}

struct EditParameters: Codable, Equatable {
    var raw = RawParams()
    var light = LightParams()
    var color = ColorParams()
    var curves = CurveSet()
    var hsl = HSLParams()
    var grading = GradingParams()
    var bw = BWParams()
    var detail = DetailParams()
    var effects = EffectParams()
    var optics = OpticsParams()
    var geometry = GeometryParams()
    var lut = LUTParams()
    var masks: [Mask] = []
    var spots: [Spot] = []

    /// 把另一份参数里的"风格"部分（影调、色彩、效果）拷过来，保留自己的几何、蒙版、修复和 RAW 解码设置。
    mutating func adoptLook(from o: EditParameters) {
        light = o.light; color = o.color; curves = o.curves; hsl = o.hsl
        grading = o.grading; bw = o.bw; detail = o.detail; effects = o.effects; lut = o.lut
    }
}

/// 三次 Hermite 样条（Fritsch–Carlson 单调版）：保证曲线不会在控制点之间来回过冲。
enum CurveMath {
    static func sample(_ pts: [CurvePoint], count: Int) -> [Float] {
        let p = pts.sorted { $0.x < $1.x }
        let n = p.count
        guard n >= 2 else { return (0..<count).map { Float($0) / Float(count - 1) } }
        var d = [Double](repeating: 0, count: n - 1)
        for i in 0..<(n - 1) { d[i] = (p[i + 1].y - p[i].y) / max(p[i + 1].x - p[i].x, 1e-6) }
        var m = [Double](repeating: 0, count: n)
        m[0] = d[0]; m[n - 1] = d[n - 2]
        if n > 2 { for i in 1..<(n - 1) { m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2 } }
        for i in 0..<(n - 1) {
            if d[i] == 0 { m[i] = 0; m[i + 1] = 0; continue }
            let a = m[i] / d[i], b = m[i + 1] / d[i]
            let s = a * a + b * b
            if s > 9 { let t = 3 / s.squareRoot(); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i] }
        }
        var out = [Float](repeating: 0, count: count)
        var seg = 0
        for k in 0..<count {
            let x = Double(k) / Double(count - 1)
            var y: Double
            if x <= p[0].x { y = p[0].y }
            else if x >= p[n - 1].x { y = p[n - 1].y }
            else {
                while seg < n - 2 && x > p[seg + 1].x { seg += 1 }
                let h = p[seg + 1].x - p[seg].x
                let t = (x - p[seg].x) / max(h, 1e-6)
                let t2 = t * t, t3 = t2 * t
                y = (2 * t3 - 3 * t2 + 1) * p[seg].y + (t3 - 2 * t2 + t) * h * m[seg]
                    + (-2 * t3 + 3 * t2) * p[seg + 1].y + (t3 - t2) * h * m[seg + 1]
            }
            out[k] = Float(min(max(y, 0), 1))
        }
        return out
    }

    /// 把主曲线与分通道曲线合成为一张 RGBA 浮点查找表：out = master(channel(x))
    static func lut(_ c: CurveSet, count: Int) -> [Float] {
        let m = sample(c.master, count: count)
        let ch = [sample(c.red, count: count), sample(c.green, count: count), sample(c.blue, count: count)]
        var out = [Float](repeating: 1, count: count * 4)
        for i in 0..<count {
            for k in 0..<3 {
                let f = ch[k][i] * Float(count - 1)
                let i0 = min(Int(f), count - 1), i1 = min(i0 + 1, count - 1)
                out[i * 4 + k] = m[i0] + (m[i1] - m[i0]) * (f - Float(i0))
            }
        }
        return out
    }
}
