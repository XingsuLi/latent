import Foundation
import CoreImage
import CoreGraphics

/// 画笔蒙版的位图缓存。笔触以"一串圆形软印章"的方式画进一张灰度位图。
/// 拖动时参数里只是多了几个点，所以只补画新增的部分；撤销等情况下前缀对不上，才整张重画。
final class BrushCache {
    static let shared = BrushCache()
    private static let longEdge: CGFloat = 2048

    private final class Entry {
        let ctx: CGContext
        var drawn: [BrushStroke] = []
        var image: CIImage?
        init(ctx: CGContext) { self.ctx = ctx }
    }

    private var entries: [UUID: Entry] = [:]
    private let lock = NSLock()

    func image(for mask: Mask, sourceSize: CGSize) -> CIImage? {
        lock.lock(); defer { lock.unlock() }
        let s = Self.longEdge / max(sourceSize.width, sourceSize.height)
        let w = max(1, Int(sourceSize.width * s)), h = max(1, Int(sourceSize.height * s))
        var e = entries[mask.id]
        if e == nil || e!.ctx.width != w || e!.ctx.height != h {
            guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
            else { return nil }
            e = Entry(ctx: ctx)
            entries[mask.id] = e
            clear(e!)
        }
        let entry = e!
        let new = mask.strokes
        let old = entry.drawn
        if new == old, let img = entry.image { return img }

        // 已画内容是否是新内容的前缀？
        var incremental = new.count >= old.count
        if incremental, !old.isEmpty {
            let last = old.count - 1
            if last > 0 && Array(new[0..<last]) != Array(old[0..<last]) { incremental = false }
            let a = old[last], b = new[last]
            if b.radius != a.radius || b.erase != a.erase || b.feather != a.feather || b.flow != a.flow
                || !b.points.starts(with: a.points) {
                incremental = false
            }
        }
        if incremental {
            if let lastOld = old.last {
                stamp(entry.ctx, new[old.count - 1], after: lastOld.points.count)
            }
            for i in old.count..<new.count { stamp(entry.ctx, new[i], after: 0) }
        } else {
            clear(entry)
            for st in new { stamp(entry.ctx, st, after: 0) }
        }
        entry.drawn = new
        entry.image = entry.ctx.makeImage().map { CIImage(cgImage: $0, options: [.colorSpace: NSNull()]) }
        return entry.image
    }

    private func clear(_ e: Entry) {
        e.ctx.setFillColor(gray: 0, alpha: 1)
        e.ctx.fill(CGRect(x: 0, y: 0, width: e.ctx.width, height: e.ctx.height))
    }

    private func stamp(_ ctx: CGContext, _ st: BrushStroke, after drawn: Int) {
        guard drawn < st.points.count else { return }
        let w = CGFloat(ctx.width), h = CGFloat(ctx.height)
        let r = max(1, CGFloat(st.radius) * w)
        let v: CGFloat = st.erase ? 0 : 1
        let a = CGFloat(min(max(st.flow, 0.02), 1))
        let inner = CGFloat(min(max(1 - st.feather, 0), 0.98))
        guard let grad = CGGradient(colorSpace: CGColorSpaceCreateDeviceGray(), colorComponents: [v, a, v, 0],
                                    locations: [inner, 1], count: 2) else { return }
        func px(_ p: CGPoint) -> CGPoint { CGPoint(x: p.x * w, y: (1 - p.y) * h) }
        func dab(_ c: CGPoint) {
            ctx.drawRadialGradient(grad, startCenter: c, startRadius: 0, endCenter: c, endRadius: r, options: [])
        }
        let spacing = max(1, r * 0.25)
        if drawn == 0 { dab(px(st.points[0])) }
        guard st.points.count > 1 else { return }
        for i in max(drawn - 1, 0)..<(st.points.count - 1) {
            let p0 = px(st.points[i]), p1 = px(st.points[i + 1])
            let d = hypot(p1.x - p0.x, p1.y - p0.y)
            let n = max(1, Int(d / spacing))
            for k in 1...n {
                let t = CGFloat(k) / CGFloat(n)
                dab(CGPoint(x: p0.x + (p1.x - p0.x) * t, y: p0.y + (p1.y - p0.y) * t))
            }
        }
    }
}

/// .cube 3D LUT 解析
enum CubeLUT {
    struct Cube { let data: Data; let dimension: Int }
    private static var cache: [String: Cube] = [:]
    private static let lock = NSLock()

    static func load(_ path: String) -> Cube? {
        lock.lock(); defer { lock.unlock() }
        if let c = cache[path] { return c }
        guard let data = FileManager.default.contents(atPath: path),
              let text = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1)
        else { return nil }
        var n = 0
        var vals: [Float] = []
        for raw in text.split(whereSeparator: \.isNewline) {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.isEmpty || line.hasPrefix("#") { continue }
            if line.hasPrefix("LUT_3D_SIZE") {
                let fields = line.split(whereSeparator: \.isWhitespace)
                guard fields.count >= 2, let size = Int(fields[1]), size >= 2 else { return nil }
                n = size
                continue
            }
            guard let f = line.first, f.isNumber || f == "-" || f == "." else { continue }
            let parts = line.split(whereSeparator: { $0 == " " || $0 == "\t" })
            guard parts.count >= 3, let r = Float(parts[0]), let g = Float(parts[1]), let b = Float(parts[2]) else { continue }
            vals.append(contentsOf: [r, g, b, 1])
        }
        guard n >= 2, vals.count / 4 / n / n == n, vals.count == n * n * n * 4 else { return nil }
        if n > 64 { (vals, n) = resample(vals, from: n, to: 64) }
        let cube = Cube(data: vals.withUnsafeBufferPointer { Data(buffer: $0) }, dimension: n)
        cache[path] = cube
        return cube
    }

    /// Core Image 的色彩立方体最大 64 阶，更大的 LUT 用三线性插值降采样
    private static func resample(_ v: [Float], from n: Int, to m: Int) -> ([Float], Int) {
        var out = [Float](repeating: 1, count: m * m * m * 4)
        func at(_ r: Int, _ g: Int, _ b: Int, _ c: Int) -> Float { v[((b * n + g) * n + r) * 4 + c] }
        let s = Float(n - 1) / Float(m - 1)
        for b in 0..<m { for g in 0..<m { for r in 0..<m {
            let fr = Float(r) * s, fg = Float(g) * s, fb = Float(b) * s
            let r0 = min(Int(fr), n - 2), g0 = min(Int(fg), n - 2), b0 = min(Int(fb), n - 2)
            let tr = fr - Float(r0), tg = fg - Float(g0), tb = fb - Float(b0)
            for c in 0..<3 {
                let c00 = at(r0, g0, b0, c) * (1 - tr) + at(r0 + 1, g0, b0, c) * tr
                let c10 = at(r0, g0 + 1, b0, c) * (1 - tr) + at(r0 + 1, g0 + 1, b0, c) * tr
                let c01 = at(r0, g0, b0 + 1, c) * (1 - tr) + at(r0 + 1, g0, b0 + 1, c) * tr
                let c11 = at(r0, g0 + 1, b0 + 1, c) * (1 - tr) + at(r0 + 1, g0 + 1, b0 + 1, c) * tr
                out[((b * m + g) * m + r) * 4 + c] = (c00 * (1 - tg) + c10 * tg) * (1 - tb) + (c01 * (1 - tg) + c11 * tg) * tb
            }
        } } }
        return (out, m)
    }
}
