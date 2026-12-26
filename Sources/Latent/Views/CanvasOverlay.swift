import SwiftUI

/// 画在画布上方的矢量覆盖层：裁剪框、蒙版手柄、画笔光标、污点圆圈、"原图"提示。
/// 它不接收鼠标事件——所有交互都由下面的 CanvasNSView 统一处理。
struct CanvasOverlay: View {
    @EnvironmentObject private var model: AppModel
    @ObservedObject private var cursor = AppModel.shared.cursor

    var body: some View {
        // 显式读取这些状态，让 SwiftUI 知道它们变化时要重画覆盖层
        let _ = (model.params.geometry, model.params.masks, model.params.spots, model.tool, model.zoom, model.center,
                 model.viewSize, model.selectedMask, model.selectedSpot, cursor.point,
                 model.brushSize, model.brushFeather, model.spotRadius, model.showOriginal, model.source != nil)
        Canvas { ctx, size in draw(&ctx, size) }
            .allowsHitTesting(false)
    }

    private func tag(_ ctx: inout GraphicsContext, _ text: String, at p: CGPoint) {
        let t = ctx.resolve(Text(text).font(.system(size: 11, weight: .medium)).foregroundColor(.white))
        let s = t.measure(in: CGSize(width: 300, height: 40))
        let r = CGRect(x: p.x - s.width / 2 - 8, y: p.y - s.height / 2 - 4, width: s.width + 16, height: s.height + 8)
        ctx.fill(Path(roundedRect: r, cornerRadius: 6), with: .color(.black.opacity(0.55)))
        ctx.draw(t, at: p)
    }

    private func handle(_ ctx: inout GraphicsContext, _ p: CGPoint, filled: Bool = true) {
        let r = CGRect(x: p.x - 6, y: p.y - 6, width: 12, height: 12)
        ctx.fill(Path(ellipseIn: r.insetBy(dx: -1.5, dy: -1.5)), with: .color(.black.opacity(0.5)))
        ctx.fill(Path(ellipseIn: r), with: .color(filled ? .white : Theme.accent))
    }

    private func outline(_ ctx: inout GraphicsContext, _ path: Path, dash: [CGFloat] = [], color: Color = .white) {
        ctx.stroke(path, with: .color(.black.opacity(0.55)), style: StrokeStyle(lineWidth: 3, dash: dash))
        ctx.stroke(path, with: .color(color), style: StrokeStyle(lineWidth: 1.2, dash: dash))
    }

    private func draw(_ ctx: inout GraphicsContext, _ size: CGSize) {
        guard model.source != nil, let map = model.canvasMap() else { return }
        if model.tool != .crop, model.showOriginal { tag(&ctx, "原图", at: CGPoint(x: size.width / 2, y: 22)) }
        switch model.tool {
        case .crop: drawCrop(&ctx, size, map)
        case .mask: drawMask(&ctx, map)
        case .heal: drawSpots(&ctx, map)
        case .adjust: break
        }
    }

    // MARK: 裁剪

    private func drawCrop(_ ctx: inout GraphicsContext, _ size: CGSize, _ map: CanvasMap) {
        guard let g = model.geo else { return }
        func v(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            map.vp.toView(CGPoint(x: x / g.displaySize.width, y: y / g.displaySize.height))
        }
        let a = v(g.cropRect.minX, g.cropRect.minY), b = v(g.cropRect.maxX, g.cropRect.maxY)
        let r = CGRect(x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y)
        var dim = Path(CGRect(origin: .zero, size: size))
        dim.addRect(r)
        ctx.fill(dim, with: .color(.black.opacity(0.6)), style: FillStyle(eoFill: true))
        var grid = Path()
        for i in 1...2 {
            let t = CGFloat(i) / 3
            grid.move(to: CGPoint(x: r.minX + r.width * t, y: r.minY)); grid.addLine(to: CGPoint(x: r.minX + r.width * t, y: r.maxY))
            grid.move(to: CGPoint(x: r.minX, y: r.minY + r.height * t)); grid.addLine(to: CGPoint(x: r.maxX, y: r.minY + r.height * t))
        }
        ctx.stroke(grid, with: .color(.white.opacity(0.35)), lineWidth: 0.7)
        ctx.stroke(Path(r), with: .color(.white), lineWidth: 1.2)
        var corners = Path()
        let L: CGFloat = 18
        for (c, dx, dy) in [(CGPoint(x: r.minX, y: r.minY), 1.0, 1.0), (CGPoint(x: r.maxX, y: r.minY), -1.0, 1.0),
                            (CGPoint(x: r.maxX, y: r.maxY), -1.0, -1.0), (CGPoint(x: r.minX, y: r.maxY), 1.0, -1.0)] {
            corners.move(to: CGPoint(x: c.x + L * dx, y: c.y)); corners.addLine(to: c); corners.addLine(to: CGPoint(x: c.x, y: c.y + L * dy))
        }
        ctx.stroke(corners, with: .color(.white), style: StrokeStyle(lineWidth: 3.5, lineCap: .square))
        let w = Int(g.cropRect.width.rounded()), h = Int(g.cropRect.height.rounded())
        tag(&ctx, "\(w) × \(h)", at: CGPoint(x: r.midX, y: max(r.minY - 18, 14)))
    }

    // MARK: 蒙版

    private func drawMask(_ ctx: inout GraphicsContext, _ map: CanvasMap) {
        guard let i = model.selectedMaskIndex, let s = model.source?.fullSize else { return }
        let m = model.params.masks[i]
        switch m.kind {
        case .linear:
            let p0 = CGPoint(x: m.p0.x * s.width, y: m.p0.y * s.height), p1 = CGPoint(x: m.p1.x * s.width, y: m.p1.y * s.height)
            let d = CGPoint(x: p1.x - p0.x, y: p1.y - p0.y)
            let len = max(hypot(d.x, d.y), 1e-3)
            let n = CGPoint(x: -d.y / len, y: d.x / len)
            let ext = hypot(s.width, s.height)
            func line(_ c: CGPoint) -> Path {
                var p = Path()
                p.move(to: map.sourceToView(CGPoint(x: (c.x - n.x * ext) / s.width, y: (c.y - n.y * ext) / s.height)))
                p.addLine(to: map.sourceToView(CGPoint(x: (c.x + n.x * ext) / s.width, y: (c.y + n.y * ext) / s.height)))
                return p
            }
            outline(&ctx, line(p0))
            outline(&ctx, line(p1), dash: [5, 4])
            var mid = Path(); mid.move(to: map.sourceToView(m.p0)); mid.addLine(to: map.sourceToView(m.p1))
            outline(&ctx, mid, dash: [2, 3])
            handle(&ctx, map.sourceToView(m.p0))
            handle(&ctx, map.sourceToView(m.p1), filled: false)
        case .radial:
            let c = CGPoint(x: m.center.x * s.width, y: m.center.y * s.height)
            let ca = cos(m.angle), sa = sin(m.angle)
            func ellipse(_ k: Double) -> Path {
                var p = Path()
                for j in 0...72 {
                    let t = Double(j) / 72 * 2 * .pi
                    let ex = cos(t) * m.rx * k * s.width, ey = sin(t) * m.ry * k * s.width
                    let q = map.sourceToView(CGPoint(x: (c.x + ca * ex - sa * ey) / s.width, y: (c.y + sa * ex + ca * ey) / s.height))
                    if j == 0 { p.move(to: q) } else { p.addLine(to: q) }
                }
                return p
            }
            outline(&ctx, ellipse(1))
            outline(&ctx, ellipse(max(1 - m.feather, 0.02)), dash: [4, 4])
            let hs = model.maskHandles(m).map(map.sourceToView)
            if hs.count == 3 { handle(&ctx, hs[0]); handle(&ctx, hs[1], filled: false); handle(&ctx, hs[2], filled: false) }
        case .brush:
            guard let c = cursor.point else { return }
            let r = max(map.viewLength(model.brushSize), 2)
            outline(&ctx, Path(ellipseIn: CGRect(x: c.x - r, y: c.y - r, width: 2 * r, height: 2 * r)),
                    color: model.brushErase ? .red : .white)
            let ri = r * CGFloat(max(1 - model.brushFeather, 0.05))
            ctx.stroke(Path(ellipseIn: CGRect(x: c.x - ri, y: c.y - ri, width: 2 * ri, height: 2 * ri)),
                       with: .color(.white.opacity(0.6)), style: StrokeStyle(lineWidth: 1, dash: [3, 3]))
        case .color:
            guard let c = cursor.point else { return }
            var p = Path()
            p.move(to: CGPoint(x: c.x - 9, y: c.y)); p.addLine(to: CGPoint(x: c.x + 9, y: c.y))
            p.move(to: CGPoint(x: c.x, y: c.y - 9)); p.addLine(to: CGPoint(x: c.x, y: c.y + 9))
            outline(&ctx, p)
        default: break
        }
    }

    // MARK: 污点修复

    private func drawSpots(_ ctx: inout GraphicsContext, _ map: CanvasMap) {
        for sp in model.params.spots {
            let sel = sp.id == model.selectedSpot
            let r = max(map.viewLength(sp.radius), 3)
            let c = map.sourceToView(sp.center), q = map.sourceToView(sp.source)
            let color: Color = sel ? .yellow : .white
            outline(&ctx, Path(ellipseIn: CGRect(x: c.x - r, y: c.y - r, width: 2 * r, height: 2 * r)), color: color)
            if sel {
                var l = Path(); l.move(to: c); l.addLine(to: q)
                ctx.stroke(l, with: .color(.white.opacity(0.7)), style: StrokeStyle(lineWidth: 1, dash: [3, 3]))
                outline(&ctx, Path(ellipseIn: CGRect(x: q.x - r, y: q.y - r, width: 2 * r, height: 2 * r)), dash: [4, 3], color: color)
            }
        }
        if let c = cursor.point {
            let r = max(map.viewLength(model.spotRadius), 3)
            ctx.stroke(Path(ellipseIn: CGRect(x: c.x - r, y: c.y - r, width: 2 * r, height: 2 * r)),
                       with: .color(.white.opacity(0.7)), lineWidth: 1)
        }
    }
}
