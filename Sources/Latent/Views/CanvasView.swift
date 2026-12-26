import SwiftUI
import AppKit
import CoreImage

/// 主画布。只在需要时重绘（参数变化 → needsDisplay），每次重绘都重新搭一遍滤镜图交给 GPU。
struct CanvasView: NSViewRepresentable {
    let model: AppModel

    func makeNSView(context: Context) -> CanvasNSView {
        let v = CanvasNSView(model: model)
        model.canvas = v
        return v
    }
    func updateNSView(_ v: CanvasNSView, context: Context) {}      // 重绘由 AppModel.redraw() 触发，不跟着视图求值走
}

enum CropHandle { case move, tl, tr, br, bl, top, right, bottom, left }

final class CanvasNSView: NSView {
    let model: AppModel

    private enum Drag {
        case none
        case pan(last: CGPoint)
        case crop(CropHandle, startRect: CGRect, startGeo: GeometryParams, startPt: CGPoint)
        case maskPoint(Int, part: Int)
        case brush(Int)
        case spot(Int, source: Bool, grab: CGPoint)
    }
    private var drag = Drag.none {
        didSet { if case .crop = drag { model.deferScopes = true } else { model.deferScopes = false } }
    }
    private var holdWork: DispatchWorkItem?
    private var pressPt = CGPoint.zero
    init(model: AppModel) {
        self.model = model
        super.init(frame: .zero)
        wantsLayer = true
    }

    required init(coder: NSCoder) { fatalError() }

    override var acceptsFirstResponder: Bool { true }
    private let debugDraw = AppModel.debug
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        window?.makeFirstResponder(self)
        syncSize()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
                                       owner: self, userInfo: nil))
    }

    private func syncSize() {
        let s = bounds.size
        let bs = window?.backingScaleFactor ?? 2
        if s.width > 1, s != model.viewSize || bs != model.backingScale {
            DispatchQueue.main.async { [model] in
                model.viewSize = s
                model.backingScale = bs
                model.redraw()
            }
        }
    }

    override func layout() {
        super.layout()
        syncSize()
        needsDisplay = true
    }

    // MARK: 绘制

    override func draw(_ dirtyRect: NSRect) {
        guard let context = NSGraphicsContext.current?.cgContext, bounds.width > 1, bounds.height > 1 else { return }
        if debugDraw { NSLog("draw tool=\(model.tool.rawValue) zoom=\(String(describing: model.zoom)) exp=\(model.params.light.exposure) orig=\(model.showOriginal)") }
        let t0 = Date()
        defer { if debugDraw { NSLog("draw took \(Int(Date().timeIntervalSince(t0) * 1000)) ms source=\(model.source != nil)") } }
        let px = convertToBacking(bounds).integral.size
        let full = CGRect(origin: .zero, size: px)
        let bs = px.width / max(bounds.width, 1)
        let r = Renderer.shared
        var frame = CIImage(color: CIColor(red: 0.09, green: 0.09, blue: 0.095)).cropped(to: full)

        // 能直接画的现成画面：RAW 还在解码时是预览；解码好、但参数没动过时是提前渲染的成品
        if let p = model.source == nil ? model.placeholder : readyFrame() {
            // 位置与"适应窗口"时正常渲染的画面一致
            let w = CGFloat(p.width), h = CGFloat(p.height)
            let k = min(bounds.width / w, bounds.height / h) * model.fitPadding
            context.setFillColor(red: 0.09, green: 0.09, blue: 0.095, alpha: 1)
            context.fill(bounds)
            context.interpolationQuality = .high
            context.draw(p, in: CGRect(x: bounds.midX - w * k / 2, y: bounds.midY - h * k / 2, width: w * k, height: h * k))
            return
        }

        if let src = model.source, bounds.width > 1 {
            for pane in model.panes() where pane.clip.width > 0.5 {
                let vp = model.viewport(pane.rect)
                let zpx = vp.zoom * bs                       // 屏幕像素 / 图像像素
                let quality: Quality = zpx > src.proxyScale * 1.05 ? .full : .proxy
                let out = r.render(src, model.params, quality: quality, opt: model.renderOptions(original: pane.original))
                let k = zpx / out.scale
                var img = out.image
                if k >= 2 { img = img.samplingNearest() }    // 放大到 200% 以上时显示真实像素格
                // Core Image 的原点在左下角，这里把"左上原点的视图坐标"翻过来
                let tx = pane.rect.midX * bs - vp.center.x * out.size.width * zpx
                let ty = (bounds.height - pane.rect.midY) * bs - (1 - vp.center.y) * out.size.height * zpx
                img = img.transformed(by: CGAffineTransform(scaleX: k, y: k))
                    .transformed(by: CGAffineTransform(translationX: tx, y: ty))
                let clip = CGRect(x: pane.clip.minX * bs, y: (bounds.height - pane.clip.maxY) * bs,
                                  width: pane.clip.width * bs, height: pane.clip.height * bs)
                frame = img.cropped(to: clip).composited(over: frame)
            }
        }

        if let image = r.context.createCGImage(frame, from: full, format: .RGBA8, colorSpace: r.displayP3) {
            context.draw(image, in: bounds)
        }
    }

    private func readyFrame() -> CGImage? {
        guard let s = model.snapshot, s.source === model.source, model.tool != .crop, model.zoom == nil, !model.showOriginal,
              model.preview == .normal, !model.clipWarning, model.renderOptions(original: false).overlayMask == nil,
              s.params == model.params else { return nil }
        // 窗口很大、预览分辨率不够时仍按全尺寸渲染
        let need = model.viewport(model.panes()[0].rect).zoom * (bounds.width > 0 ? convertToBacking(bounds).width / bounds.width : 1)
        return need > s.source.proxyScale * 1.05 ? nil : s.image
    }

    // MARK: 事件

    private func loc(_ e: NSEvent) -> CGPoint {
        let p = convert(e.locationInWindow, from: nil)
        return CGPoint(x: p.x, y: bounds.height - p.y)
    }

    private func near(_ a: CGPoint, _ b: CGPoint, _ d: CGFloat = 11) -> Bool { hypot(a.x - b.x, a.y - b.y) <= d }

    override func mouseMoved(with e: NSEvent) { model.cursor.point = loc(e) }
    override func mouseExited(with e: NSEvent) { model.cursor.point = nil }

    override func scrollWheel(with e: NSEvent) {
        guard model.source != nil else { return }
        if e.modifierFlags.contains(.command) || !e.hasPreciseScrollingDeltas {
            model.zoom(by: exp(e.scrollingDeltaY * (e.hasPreciseScrollingDeltas ? 0.01 : 0.08)), at: loc(e))
        } else {
            model.pan(by: CGPoint(x: e.scrollingDeltaX, y: e.scrollingDeltaY))
        }
    }

    override func magnify(with e: NSEvent) {
        guard model.source != nil else { return }
        model.zoom(by: 1 + e.magnification, at: loc(e))
    }

    override func mouseDown(with e: NSEvent) {
        window?.makeFirstResponder(self)
        guard model.source != nil else { return }
        let pt = loc(e)
        model.cursor.point = pt
        if e.clickCount == 2, model.tool == .adjust {
            if model.zoom == nil { model.zoomTo(percent: 100, at: pt) } else { model.setZoom(percent: nil) }
            return
        }
        drag = beginDrag(pt)
        if case .pan = drag, model.tool != .crop { armHold(pt) }
    }

    /// 按住照片不动约 0.2 秒 → 显示原图，松开恢复。短按、双击、以及放大后的拖动平移都不会触发。
    private func armHold(_ pt: CGPoint) {
        pressPt = pt
        let w = DispatchWorkItem { [weak self] in
            guard let self, self.holdWork != nil else { return }
            self.model.showOriginal = true
        }
        holdWork = w
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2, execute: w)
    }

    private func endHold() {
        holdWork?.cancel()
        holdWork = nil
        if model.showOriginal { model.showOriginal = false }
    }

    private func beginDrag(_ pt: CGPoint) -> Drag {
        guard let map = model.canvasMap(at: pt), let src = model.source else { return .none }

        switch model.tool {
        case .crop:
            if let g = model.geo, let h = cropHandle(pt, map.vp, g) {
                var start = model.params.geometry
                if h != .move { start.aspect = model.cropAspect }     // 真的开始拉框了，才把默认比例记到这张照片上
                return .crop(h, startRect: g.cropRect, startGeo: start, startPt: pt)
            }
        case .mask:
            guard let i = model.selectedMaskIndex else { break }
            let m = model.params.masks[i]
            switch m.kind {
            case .linear, .radial:
                let hs = model.maskHandles(m).map(map.sourceToView)
                // 径向蒙版的轴端点优先于中心，避免半径很小时抓不到
                for part in hs.indices.reversed() where near(hs[part], pt) { return .maskPoint(i, part: part) }
            case .brush:
                var st = BrushStroke()
                st.radius = model.brushSize; st.feather = model.brushFeather
                st.flow = model.brushFlow; st.erase = model.brushErase
                st.points = [map.viewToSource(pt)]
                model.params.masks[i].strokes.append(st)
                return .brush(i)
            case .color:
                if let c = Renderer.shared.sampleColor(src, model.params, at: map.viewToSource(pt)) {
                    model.params.masks[i].targetR = c.0
                    model.params.masks[i].targetG = c.1
                    model.params.masks[i].targetB = c.2
                    model.commit("取色")
                }
                return .none
            default: break
            }
        case .heal:
            let s = map.viewToSource(pt)
            for (i, sp) in model.params.spots.enumerated().reversed() {
                let rv = max(map.viewLength(sp.radius), 8)
                if near(map.sourceToView(sp.source), pt, rv), model.selectedSpot == sp.id {
                    return .spot(i, source: true, grab: CGPoint(x: s.x - sp.source.x, y: s.y - sp.source.y))
                }
                if near(map.sourceToView(sp.center), pt, rv) {
                    model.selectedSpot = sp.id
                    return .spot(i, source: false, grab: CGPoint(x: s.x - sp.center.x, y: s.y - sp.center.y))
                }
            }
            guard (0...1).contains(s.x), (0...1).contains(s.y) else { break }
            let r = model.spotRadius
            let aspect = src.fullSize.width / src.fullSize.height
            var srcPt = CGPoint(x: s.x + r * 2.6, y: s.y)
            if srcPt.x + r > 1 { srcPt.x = s.x - r * 2.6 }
            if srcPt.x - r < 0 { srcPt = CGPoint(x: s.x, y: min(max(s.y + r * 2.6 * aspect, 0), 1)) }
            let sp = Spot(center: s, source: srcPt, radius: r, heal: model.spotHeal)
            model.params.spots.append(sp)
            model.selectedSpot = sp.id
            return .spot(model.params.spots.count - 1, source: false, grab: .zero)
        case .adjust:
            break
        }
        return .pan(last: pt)
    }

    override func mouseDragged(with e: NSEvent) {
        let pt = loc(e)
        model.cursor.point = pt
        switch drag {
        case .none: break
        case .pan(let last):
            // 放大状态下，在原图出现之前就拖动了 → 这是平移，不是长按
            if holdWork != nil, !model.showOriginal, model.zoom != nil, hypot(pt.x - pressPt.x, pt.y - pressPt.y) > 4 {
                holdWork?.cancel(); holdWork = nil
            }
            model.pan(by: CGPoint(x: pt.x - last.x, y: pt.y - last.y))
            drag = .pan(last: pt)
        case .crop(let h, let startRect, let startGeo, let startPt):
            guard let map = model.canvasMap(), let src = model.source else { break }
            let d = CGPoint(x: (pt.x - startPt.x) / map.vp.zoom, y: (pt.y - startPt.y) / map.vp.zoom)
            updateCrop(h, startRect, startGeo, d, src.fullSize)
        case .maskPoint(let i, let part):
            guard let map = model.canvasMap(), model.params.masks.indices.contains(i), let size = model.source?.fullSize else { break }
            let s = map.viewToSource(pt)
            var m = model.params.masks[i]
            if m.kind == .linear {
                if part == 0 { m.p0 = s } else { m.p1 = s }
            } else if part == 0 {
                m.center = s
            } else {
                let v = CGPoint(x: (s.x - m.center.x) * size.width, y: (s.y - m.center.y) * size.height)
                let len = Double(hypot(v.x, v.y)) / Double(size.width)
                if part == 1 { m.rx = max(len, 0.005); m.angle = Double(atan2(v.y, v.x)) } else { m.ry = max(len, 0.005) }
            }
            model.params.masks[i] = m
        case .brush(let i):
            guard let map = model.canvasMap(), model.params.masks.indices.contains(i),
                  let last = model.params.masks[i].strokes.indices.last else { break }
            let s = map.viewToSource(pt)
            let st = model.params.masks[i].strokes[last]
            if let lp = st.points.last, hypot(s.x - lp.x, s.y - lp.y) < st.radius * 0.12 { break }
            model.params.masks[i].strokes[last].points.append(s)
        case .spot(let i, let source, let grab):
            guard let map = model.canvasMap(), model.params.spots.indices.contains(i) else { break }
            let s = map.viewToSource(pt)
            let p = CGPoint(x: s.x - grab.x, y: s.y - grab.y)
            if source {
                model.params.spots[i].source = p
            } else {
                let sp = model.params.spots[i]
                model.params.spots[i].source = CGPoint(x: sp.source.x + p.x - sp.center.x, y: sp.source.y + p.y - sp.center.y)
                model.params.spots[i].center = p
            }
        }
    }

    override func mouseUp(with e: NSEvent) {
        endHold()
        switch drag {
        case .crop: model.commit("裁剪")
        case .maskPoint: model.commit("调整蒙版")
        case .brush: model.commit(model.brushErase ? "擦除蒙版" : "画笔")
        case .spot: model.commit("污点修复")
        default: break
        }
        drag = .none
    }

    // MARK: 裁剪框

    private func cropHandle(_ pt: CGPoint, _ vp: Viewport, _ g: ResolvedGeometry) -> CropHandle? {
        func v(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            vp.toView(CGPoint(x: x / g.displaySize.width, y: y / g.displaySize.height))
        }
        let r = g.cropRect
        let tl = v(r.minX, r.minY), br = v(r.maxX, r.maxY)
        let tr = CGPoint(x: br.x, y: tl.y), bl = CGPoint(x: tl.x, y: br.y)
        if near(pt, tl, 14) { return .tl }
        if near(pt, tr, 14) { return .tr }
        if near(pt, br, 14) { return .br }
        if near(pt, bl, 14) { return .bl }
        let inX = pt.x > tl.x && pt.x < br.x, inY = pt.y > tl.y && pt.y < br.y
        if inX && abs(pt.y - tl.y) < 9 { return .top }
        if inX && abs(pt.y - br.y) < 9 { return .bottom }
        if inY && abs(pt.x - tl.x) < 9 { return .left }
        if inY && abs(pt.x - br.x) < 9 { return .right }
        if inX && inY { return .move }
        return nil
    }

    /// 鼠标拖到了画面外时，不是整步作废（那样裁剪框会原地不动，手感像卡住），
    /// 而是走到还放得下的最远处；移动整个框时再沿着边继续滑。
    private func updateCrop(_ h: CropHandle, _ s: CGRect, _ g0: GeometryParams, _ d: CGPoint, _ size: CGSize) {
        func fit(_ v: CGPoint) -> GeometryParams? {
            let g = cropGeometry(h, s, g0, v, size)
            return g.cropFits(size) ? g : nil
        }
        /// 从 a（放得下）朝 b 走，返回放得下的最远点
        func reach(_ a: CGPoint, _ b: CGPoint) -> CGPoint {
            if fit(b) != nil { return b }
            var lo: CGFloat = 0, hi: CGFloat = 1
            for _ in 0..<14 {
                let m = (lo + hi) / 2
                if fit(CGPoint(x: a.x + (b.x - a.x) * m, y: a.y + (b.y - a.y) * m)) != nil { lo = m } else { hi = m }
            }
            return CGPoint(x: a.x + (b.x - a.x) * lo, y: a.y + (b.y - a.y) * lo)
        }
        var v = reach(.zero, d)
        if h == .move {
            v = reach(v, CGPoint(x: d.x, y: v.y))
            v = reach(v, CGPoint(x: v.x, y: d.y))
        }
        guard let g = fit(v) else { return }
        // 框没有动（例如从满画面继续往外拉）就什么都不改，免得平白多一条编辑记录
        let c = model.params.geometry
        let moved = max(abs(g.cropSize.width - c.cropSize.width), abs(g.cropSize.height - c.cropSize.height),
                        abs(g.cropCenter.x - c.cropCenter.x), abs(g.cropCenter.y - c.cropCenter.y))
        if moved * max(size.width, size.height) >= 1 { model.params.geometry = g }     // 不足 1 像素：cropFits 有半像素容差
    }

    private func cropGeometry(_ h: CropHandle, _ s: CGRect, _ g0: GeometryParams, _ d: CGPoint, _ size: CGSize) -> GeometryParams {
        let minSide: CGFloat = 32
        var x0 = s.minX, y0 = s.minY, x1 = s.maxX, y1 = s.maxY
        switch h {
        case .move: x0 += d.x; x1 += d.x; y0 += d.y; y1 += d.y
        case .tl: x0 += d.x; y0 += d.y
        case .tr: x1 += d.x; y0 += d.y
        case .br: x1 += d.x; y1 += d.y
        case .bl: x0 += d.x; y1 += d.y
        case .top: y0 += d.y
        case .bottom: y1 += d.y
        case .left: x0 += d.x
        case .right: x1 += d.x
        }
        var w = max(x1 - x0, minSide), hgt = max(y1 - y0, minSide)
        if let a = g0.aspect, h != .move {
            let ratio = CGFloat(a)
            switch h {
            case .top, .bottom:
                w = hgt * ratio
                x0 = s.midX - w / 2
            case .left, .right:
                hgt = w / ratio
                y0 = s.midY - hgt / 2
            default:
                if abs(d.x) * (s.height / s.width) > abs(d.y) { hgt = w / ratio } else { w = hgt * ratio }
            }
        }
        // 以被拖动手柄的对侧为锚点重建矩形
        switch h {
        case .tl: x0 = s.maxX - w; y0 = s.maxY - hgt
        case .tr: x0 = s.minX; y0 = s.maxY - hgt
        case .br: x0 = s.minX; y0 = s.minY
        case .bl: x0 = s.maxX - w; y0 = s.minY
        case .top: y0 = s.maxY - hgt
        case .left: x0 = s.maxX - w
        case .bottom: y0 = s.minY
        case .right: x0 = s.minX
        case .move: break
        }
        let rect = CGRect(x: x0, y: y0, width: w, height: hgt)
        var g = g0
        let res = g0.resolve(size)
        let c = res.preToDisplay.inverse.apply(CGPoint(x: rect.midX, y: rect.midY))
        g.cropCenter = CGPoint(x: c.x / res.preSize.width, y: c.y / res.preSize.height)
        g.cropSize = CGSize(width: rect.width / res.preSize.width, height: rect.height / res.preSize.height)
        return g
    }

    // MARK: 自动化测试

    /// 沿着给定的点（归一化画面坐标）合成一次真实的按下-拖动-抬起，走的是和用户操作完全相同的代码路径
    func simulateHold(_ norm: CGPoint, seconds: Double) {
        guard let w = window, let map = model.canvasMap() else { return }
        let v = map.vp.toView(norm)
        let p = convert(NSPoint(x: v.x, y: bounds.height - v.y), to: nil)
        func ev(_ t: NSEvent.EventType) -> NSEvent? {
            NSEvent.mouseEvent(with: t, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                               windowNumber: w.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)
        }
        if let e = ev(.leftMouseDown) { mouseDown(with: e) }
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { if let e = ev(.leftMouseUp) { self.mouseUp(with: e) } }
    }

    func simulateDrag(_ norm: [CGPoint]) {
        guard let w = window, let map = model.canvasMap(), let first = norm.first else { return }
        func ev(_ t: NSEvent.EventType, _ n: CGPoint) -> NSEvent? {
            let v = map.vp.toView(n)
            let local = NSPoint(x: v.x, y: bounds.height - v.y)
            return NSEvent.mouseEvent(with: t, location: convert(local, to: nil), modifierFlags: [],
                                      timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: w.windowNumber,
                                      context: nil, eventNumber: 0, clickCount: 1, pressure: 1)
        }
        if let e = ev(.leftMouseDown, first) { mouseDown(with: e) }
        for i in 1..<max(norm.count, 1) {
            for k in 1...12 {
                let t = CGFloat(k) / 12
                let p = CGPoint(x: norm[i - 1].x + (norm[i].x - norm[i - 1].x) * t, y: norm[i - 1].y + (norm[i].y - norm[i - 1].y) * t)
                if let e = ev(.leftMouseDragged, p) { mouseDragged(with: e) }
            }
        }
        if let e = ev(.leftMouseUp, norm.last ?? first) { mouseUp(with: e) }
    }

    // MARK: 键盘

    override func keyDown(with e: NSEvent) {
        if e.modifierFlags.intersection([.command, .control, .option]).isEmpty == false { super.keyDown(with: e); return }
        if model.browsing || !model.isOpen {           // 图库网格盖在上面时，只响应“回到编辑”
            if [36, 53].contains(e.keyCode) || e.charactersIgnoringModifiers?.lowercased() == "g" { model.toggleLibrary() }
            return
        }
        switch e.keyCode {
        case 123: model.selectNeighbor(-1); return   // ←
        case 124: model.selectNeighbor(1); return    // →
        case 51, 117:                                 // 删除
            if model.tool == .heal, let id = model.selectedSpot {
                model.params.spots.removeAll { $0.id == id }
                model.selectedSpot = nil
                model.commit("删除污点")
            } else if model.tool == .mask, let id = model.selectedMask {
                model.deleteMask(id)
            }
            return
        case 36, 53:                                  // 回车 / Esc：离开当前工具
            if model.tool != .adjust { model.tool = .adjust }
            else if e.keyCode == 53 { model.toggleLibrary() }
            return
        default: break
        }
        switch e.charactersIgnoringModifiers?.lowercased() ?? "" {
        case "\\": if !e.isARepeat { model.showOriginal = true }
        case "g": model.toggleLibrary()
        case "a": model.tool = .adjust
        case "c": model.tool = .crop
        case "m": model.tool = .mask
        case "h": model.tool = .heal
        case "j": model.clipWarning.toggle()
        case "o": model.showMaskOverlay.toggle()
        case "x": model.brushErase.toggle()
        case "[": model.brushSize = max(0.004, model.brushSize * 0.85); model.spotRadius = max(0.003, model.spotRadius * 0.85)
        case "]": model.brushSize = min(0.4, model.brushSize / 0.85); model.spotRadius = min(0.15, model.spotRadius / 0.85)
        default: super.keyDown(with: e)
        }
    }

    override func keyUp(with e: NSEvent) {
        if e.charactersIgnoringModifiers == "\\" { model.showOriginal = false } else { super.keyUp(with: e) }
    }
}
