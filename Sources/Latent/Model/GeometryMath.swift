import Foundation
import CoreGraphics

/// 3×3 齐次矩阵。旋转、翻转、透视、裁剪平移都能写成它，于是整条几何链可以乘成一个矩阵：
/// 渲染时只做一次重采样（画质损失最小），而它的逆矩阵正好把屏幕上的点击换算回原图坐标。
/// 所有坐标都以左上角为原点、y 轴向下。
struct Mat3 {
    var m: [Double]  // 行优先，9 个元素

    static let identity = Mat3(m: [1, 0, 0, 0, 1, 0, 0, 0, 1])
    static func translation(_ x: Double, _ y: Double) -> Mat3 { Mat3(m: [1, 0, x, 0, 1, y, 0, 0, 1]) }
    static func rotation(_ a: Double) -> Mat3 { Mat3(m: [cos(a), -sin(a), 0, sin(a), cos(a), 0, 0, 0, 1]) }

    static func * (a: Mat3, b: Mat3) -> Mat3 {
        var r = [Double](repeating: 0, count: 9)
        for i in 0..<3 { for j in 0..<3 {
            r[i * 3 + j] = a.m[i * 3] * b.m[j] + a.m[i * 3 + 1] * b.m[3 + j] + a.m[i * 3 + 2] * b.m[6 + j]
        } }
        return Mat3(m: r)
    }

    func apply(_ p: CGPoint) -> CGPoint {
        let x = Double(p.x), y = Double(p.y)
        let w = m[6] * x + m[7] * y + m[8]
        let d = abs(w) < 1e-12 ? 1e-12 : w
        return CGPoint(x: (m[0] * x + m[1] * y + m[2]) / d, y: (m[3] * x + m[4] * y + m[5]) / d)
    }

    var inverse: Mat3 {
        let a = m[0], b = m[1], c = m[2], d = m[3], e = m[4], f = m[5], g = m[6], h = m[7], i = m[8]
        let A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g
        var det = a * A + b * B + c * C
        if abs(det) < 1e-15 { det = 1e-15 }
        return Mat3(m: [A / det, (c * h - b * i) / det, (b * f - c * e) / det,
                        B / det, (a * i - c * g) / det, (c * d - a * f) / det,
                        C / det, (b * g - a * h) / det, (a * e - b * d) / det])
    }

    /// 单位正方形 (0,0)(1,0)(1,1)(0,1) → 任意四边形（Heckbert 公式）
    private static func squareToQuad(_ q: [CGPoint]) -> Mat3 {
        let x0 = Double(q[0].x), y0 = Double(q[0].y), x1 = Double(q[1].x), y1 = Double(q[1].y)
        let x2 = Double(q[2].x), y2 = Double(q[2].y), x3 = Double(q[3].x), y3 = Double(q[3].y)
        let dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2
        let sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3
        var det = dx1 * dy2 - dx2 * dy1
        if abs(det) < 1e-12 { det = 1e-12 }
        let g = (sx * dy2 - dx2 * sy) / det
        let h = (dx1 * sy - sx * dy1) / det
        return Mat3(m: [x1 - x0 + g * x1, x3 - x0 + h * x3, x0,
                        y1 - y0 + g * y1, y3 - y0 + h * y3, y0,
                        g, h, 1])
    }

    /// 把四个点映射到另外四个点的单应矩阵（顺序：左上、右上、右下、左下）
    static func homography(from a: [CGPoint], to b: [CGPoint]) -> Mat3 {
        squareToQuad(b) * squareToQuad(a).inverse
    }
}

/// 几何参数解析后的结果。坐标系一共三个：
/// - 原图 S：W0×H0
/// - 展示帧 D：做完翻转/90°旋转/透视/拉直之后、裁剪之前的外接矩形（裁剪模式下看到的就是它）
/// - 输出 O：裁剪后的最终画面
struct ResolvedGeometry {
    let srcSize: CGSize
    let preSize: CGSize      // 拉直之前的尺寸（W1×H1）
    let displaySize: CGSize
    let toDisplay: Mat3      // S → D
    let preToDisplay: Mat3   // 拉直前坐标 → D
    let cropRect: CGRect     // 在 D 中

    var toOutput: Mat3 { Mat3.translation(-Double(cropRect.minX), -Double(cropRect.minY)) * toDisplay }
    var outputSize: CGSize { cropRect.size }
    var isIdentity: Bool {
        let t = toOutput.m, i = Mat3.identity.m
        return zip(t, i).allSatisfy { abs($0 - $1) < 1e-9 } && abs(cropRect.width - srcSize.width) < 0.01
            && abs(cropRect.height - srcSize.height) < 0.01
    }
}

extension GeometryParams {
    func resolve(_ s: CGSize) -> ResolvedGeometry {
        let W0 = Double(s.width), H0 = Double(s.height)
        let k = ((quarterTurns % 4) + 4) % 4
        let W1 = k % 2 == 0 ? W0 : H0, H1 = k % 2 == 0 ? H0 : W0

        // 透视：把矩形的一条边向内收，形成梯形
        var q = [CGPoint(x: 0, y: 0), CGPoint(x: W1, y: 0), CGPoint(x: W1, y: H1), CGPoint(x: 0, y: H1)]
        let kx = 0.25 * W1, ky = 0.25 * H1
        if perspV > 0 { q[0].x += perspV * kx; q[1].x -= perspV * kx }
        else { q[3].x += -perspV * kx; q[2].x -= -perspV * kx }
        if perspH > 0 { q[0].y += perspH * ky; q[3].y -= perspH * ky }
        else { q[1].y += -perspH * ky; q[2].y -= -perspH * ky }

        // 翻转与 90° 旋转只是"原图的哪个角落到哪个角"的置换
        let src = [CGPoint(x: 0, y: 0), CGPoint(x: W0, y: 0), CGPoint(x: W0, y: H0), CGPoint(x: 0, y: H0)]
        var dst = [CGPoint](repeating: .zero, count: 4)
        for i in 0..<4 {
            var j = i
            if flipH { j = [1, 0, 3, 2][j] }
            if flipV { j = [3, 2, 1, 0][j] }
            dst[i] = q[(j + k) % 4]
        }
        let H = Mat3.homography(from: src, to: dst)

        let a = straighten * .pi / 180
        let c = abs(cos(a)), sn = abs(sin(a))
        let W2 = W1 * c + H1 * sn, H2 = W1 * sn + H1 * c
        let R = Mat3.translation(W2 / 2, H2 / 2) * Mat3.rotation(a) * Mat3.translation(-W1 / 2, -H1 / 2)

        let cD = R.apply(CGPoint(x: Double(cropCenter.x) * W1, y: Double(cropCenter.y) * H1))
        let cw = Double(cropSize.width) * W1, ch = Double(cropSize.height) * H1
        let rect = CGRect(x: Double(cD.x) - cw / 2, y: Double(cD.y) - ch / 2, width: cw, height: ch)
        return ResolvedGeometry(srcSize: s, preSize: CGSize(width: W1, height: H1),
                                displaySize: CGSize(width: W2, height: H2),
                                toDisplay: R * H, preToDisplay: R, cropRect: rect)
    }

    /// 裁剪框的四个角是否都落在（拉直前的）画面内
    func cropFits(_ s: CGSize) -> Bool {
        let g = resolve(s)
        let inv = g.preToDisplay.inverse
        let r = g.cropRect
        let eps = 0.5
        for p in [CGPoint(x: r.minX, y: r.minY), CGPoint(x: r.maxX, y: r.minY),
                  CGPoint(x: r.maxX, y: r.maxY), CGPoint(x: r.minX, y: r.maxY)] {
            let q = inv.apply(p)
            if q.x < -eps || q.y < -eps || q.x > g.preSize.width + eps || q.y > g.preSize.height + eps { return false }
        }
        return true
    }

    /// 拉直角度变化后，若裁剪框露出了画面外的空白，就以中心为基准等比缩小到刚好放得下
    mutating func constrainCrop(_ s: CGSize) {
        cropCenter.x = min(max(cropCenter.x, 0.02), 0.98)
        cropCenter.y = min(max(cropCenter.y, 0.02), 0.98)
        if cropFits(s) { return }
        let full = cropSize
        var lo = 0.0, hi = 1.0
        for _ in 0..<24 {
            let mid = (lo + hi) / 2
            cropSize = CGSize(width: full.width * mid, height: full.height * mid)
            if cropFits(s) { lo = mid } else { hi = mid }
        }
        cropSize = CGSize(width: full.width * lo, height: full.height * lo)
    }

    /// 在当前角度下把裁剪框放到最大（可选锁定宽高比 = 宽/高，单位为像素比）
    mutating func maximizeCrop(_ s: CGSize, aspect: Double?) {
        let g = resolve(s)
        cropCenter = CGPoint(x: 0.5, y: 0.5)
        var w = 1.0, h = 1.0
        if let r = aspect {
            let pr = Double(g.preSize.width / g.preSize.height)
            if r > pr { h = pr / r } else { w = r / pr }
        }
        cropSize = CGSize(width: w, height: h)
        constrainCrop(s)
    }

    mutating func rotateQuarter(clockwise: Bool) {
        let c = cropCenter, sz = cropSize
        if clockwise {
            quarterTurns = (quarterTurns + 1) % 4
            cropCenter = CGPoint(x: 1 - c.y, y: c.x)
            (perspV, perspH) = (perspH, -perspV)
        } else {
            quarterTurns = (quarterTurns + 3) % 4
            cropCenter = CGPoint(x: c.y, y: 1 - c.x)
            (perspV, perspH) = (-perspH, perspV)
        }
        cropSize = CGSize(width: sz.height, height: sz.width)
        if let a = aspect { aspect = 1 / a }
    }

    /// 以当前看到的画面为准做水平/垂直翻转
    mutating func flip(horizontal: Bool) {
        let odd = quarterTurns % 2 != 0
        if horizontal != odd { flipH.toggle() } else { flipV.toggle() }
        straighten = -straighten
        if horizontal { cropCenter.x = 1 - cropCenter.x; perspH = -perspH }
        else { cropCenter.y = 1 - cropCenter.y; perspV = -perspV }
    }
}
