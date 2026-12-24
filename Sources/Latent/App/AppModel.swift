import SwiftUI
import Observation
import AppKit
import ImageIO

enum Tool: String, CaseIterable, Identifiable {
    case adjust, crop, mask, heal
    var id: String { rawValue }
    var title: String {
        switch self {
        case .adjust: return "调整"
        case .crop: return "裁剪"
        case .mask: return "蒙版"
        case .heal: return "修复"
        }
    }
    var symbol: String {
        switch self {
        case .adjust: return "slider.horizontal.3"
        case .crop: return "crop.rotate"
        case .mask: return "circle.lefthalf.filled"
        case .heal: return "bandage"
        }
    }
}

struct HistoryEntry: Identifiable, Codable {
    var id = UUID()
    let label: String
    var params: EditParameters
}

/// 画面坐标换算：归一化输出坐标 ↔ 视图坐标（点，左上角为原点）
struct Viewport {
    var pane: CGRect
    var outSize: CGSize
    var zoom: CGFloat      // 一个图像像素占多少个点
    var center: CGPoint    // 视图中心对准的归一化输出坐标

    func toView(_ n: CGPoint) -> CGPoint {
        CGPoint(x: pane.midX + (n.x - center.x) * outSize.width * zoom,
                y: pane.midY + (n.y - center.y) * outSize.height * zoom)
    }
    func toNorm(_ v: CGPoint) -> CGPoint {
        CGPoint(x: center.x + (v.x - pane.midX) / (outSize.width * zoom),
                y: center.y + (v.y - pane.midY) / (outSize.height * zoom))
    }
    var imageRect: CGRect {
        let a = toView(.zero), b = toView(CGPoint(x: 1, y: 1))
        return CGRect(x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y)
    }
}

/// 视图坐标 ↔ 原图归一化坐标（经过几何变换矩阵及其逆矩阵）
struct CanvasMap {
    let vp: Viewport
    let m: Mat3
    let inv: Mat3
    let srcSize: CGSize

    func sourceToView(_ s: CGPoint) -> CGPoint {
        let o = m.apply(CGPoint(x: s.x * srcSize.width, y: s.y * srcSize.height))
        return vp.toView(CGPoint(x: o.x / vp.outSize.width, y: o.y / vp.outSize.height))
    }
    func viewToSource(_ v: CGPoint) -> CGPoint {
        let n = vp.toNorm(v)
        let s = inv.apply(CGPoint(x: n.x * vp.outSize.width, y: n.y * vp.outSize.height))
        return CGPoint(x: s.x / srcSize.width, y: s.y / srcSize.height)
    }
    /// 原图中"以图宽为单位"的长度在屏幕上大约是多少点
    func viewLength(_ widthUnits: Double) -> CGFloat { CGFloat(widthUnits) * srcSize.width * vp.zoom }
}

struct Pane {
    var rect: CGRect      // 用于居中与缩放
    var clip: CGRect      // 实际可见范围
    var original: Bool
}

@Observable
final class AppModel {
    static let shared = AppModel()
    /// 设了 LATENT_TEST 环境变量时改用一套独立的偏好设置和编辑记录，自动化测试不会碰到真实图库
    static let testing = ProcessInfo.processInfo.environment["LATENT_TEST"] != nil
    static let defaults: UserDefaults = testing ? (UserDefaults(suiteName: "local.latent.photoeditor.test") ?? .standard) : .standard

    // MARK: 图库（文件夹）
    var roots: [URL] = AppModel.savedRoots() {
        didSet { AppModel.defaults.set(roots.map(\.path), forKey: "library.roots") }
    }
    var currentFolder: URL?
    var expanded: Set<URL> = []
    var libraryVersion = 0
    var browsing = true
    var sidePane = SidePane.tools
    var thumbSize: Double = AppModel.savedThumbSize() {
        didSet { AppModel.defaults.set(thumbSize, forKey: "library.thumbSize") }
    }
    var newFolderParent: URL?

    // MARK: 当前文件夹里的照片
    var items: [URL] = []
    var thumbnails: [URL: NSImage] = [:]
    var currentURL: URL?

    // MARK: 当前照片
    /// 解码完成、可以编辑的照片。刚点开、RAW 还在后台解码时为 nil，此时 opening 为 true、画布先显示 placeholder。
    var source: PhotoSource?
    var opening = false
    @ObservationIgnored var placeholder: CGImage? { didSet { redraw() } }
    @ObservationIgnored var lastSource: PhotoSource?
    var isOpen: Bool { source != nil || opening }
    /// 参数面板用来决定显示哪些控件：解码期间沿用上一张的，免得面板来回跳
    var panelSource: PhotoSource? { source ?? (opening ? lastSource : nil) }
    var params = EditParameters() { didSet { activity.touch(); redraw(); if !deferScopes { scheduleScopes() } } }
    /// 拖动裁剪框期间为 true：直方图等示波器先不算，松手后再算一次。
    @ObservationIgnored var deferScopes = false {
        didSet { if oldValue && !deferScopes { scheduleScopes() } }
    }
    var history: [HistoryEntry] = []
    var historyIndex = 0
    @ObservationIgnored private var historyDirty = false

    // MARK: 视图状态
    var tool = Tool.adjust {
        didSet {
            cropFree = false
            if (tool == .crop) != (oldValue == .crop) { zoom = nil; center = CGPoint(x: 0.5, y: 0.5) }
            if sidePane != .tools { sidePane = .tools }
            redraw()
        }
    }
    var showOriginal = false { didSet { redraw() } }   // 按住照片（或按住 \ 键）时为 true
    var preview = PreviewMode.normal { didSet { redraw() } }
    var clipWarning = false { didSet { redraw() } }
    var zoom: CGFloat? = nil { didSet { redraw() } }
    var center = CGPoint(x: 0.5, y: 0.5) { didSet { redraw() } }
    var viewSize = CGSize(width: 900, height: 600)
    var backingScale: CGFloat = 2
    var cursor: CGPoint?

    // MARK: 工具状态
    /// 用户这次裁剪时点了"自由"。换照片或离开裁剪工具后恢复默认（锁定原始比例）
    var cropFree = false
    var selectedMask: UUID? { didSet { redraw() } }
    var showMaskOverlay = true { didSet { redraw() } }
    var brushSize = 0.05
    var brushFeather = 0.6
    var brushFlow = 0.6
    var brushErase = false
    var spotRadius = 0.015
    var spotHeal = true
    var selectedSpot: UUID?
    var subjectBusy = false

    // MARK: 面板数据
    var scopes: ScopeData?
    var clipboard: EditParameters?
    var status: String?
    var showExport = false
    var exportProgress: Double?

    @ObservationIgnored weak var canvas: NSView?
    @ObservationIgnored private var scopeBusy = false
    @ObservationIgnored private var scopePending = false
    @ObservationIgnored var docToken = 0
    @ObservationIgnored var kidsCache: [URL: [URL]] = [:]
    @ObservationIgnored var countCache: [URL: Int] = [:]
    @ObservationIgnored var thumbPending: Set<URL> = []
    @ObservationIgnored let thumbWaiting = LatestFirst<URL>()
    @ObservationIgnored var thumbDirty = false
    /// 用户正等着看，优先级和打开照片一样：.utility 会被系统限制读盘速度，在 SD 卡上会被大文件挤得几乎不动
    @ObservationIgnored let thumbQueue: OperationQueue = {
        let q = OperationQueue(); q.maxConcurrentOperationCount = 4; q.qualityOfService = .userInitiated; return q
    }()
    @ObservationIgnored let renderQueue: OperationQueue = {
        let q = OperationQueue(); q.maxConcurrentOperationCount = 1; q.qualityOfService = .utility; return q
    }()

    /// 打开照片用。上一张若正停在无法中断的解码里，不会挡住下一张的预览
    @ObservationIgnored let openQueue: OperationQueue = {
        let q = OperationQueue(); q.maxConcurrentOperationCount = 4; q.qualityOfService = .userInitiated; return q
    }()
    @ObservationIgnored let prefetchQueue: OperationQueue = {
        let q = OperationQueue(); q.maxConcurrentOperationCount = 1; q.qualityOfService = .utility; return q
    }()
    @ObservationIgnored let ready = ReadyPhotos()
    @ObservationIgnored let activity = Activity()
    @ObservationIgnored var snapshot: Snapshot?
    @ObservationIgnored var visibleCells: Set<URL> = []
    @ObservationIgnored var hovered: URL?
    @ObservationIgnored var movingForward = true
    @ObservationIgnored var preloadWork: DispatchWorkItem?
    @ObservationIgnored var memoryWatch: DispatchSourceMemoryPressure?

    static let debug = ProcessInfo.processInfo.environment["LATENT_DEBUG"] != nil

    func redraw() { canvas?.needsDisplay = true }

    // MARK: - 打开与切换

    func openPanel() {
        let p = NSOpenPanel()
        p.allowsMultipleSelection = true
        p.canChooseDirectories = true
        p.canChooseFiles = true
        p.allowedContentTypes = [.image]
        p.message = "选择照片或文件夹（支持 JPEG、PNG、TIFF、HEIC 与各家相机 RAW）"
        if p.runModal() == .OK { open(urls: p.urls) }
    }

    /// 打开文件夹会把它加入图库；打开单张照片会把它所在的文件夹加入图库并直接进入编辑
    func open(urls: [URL]) {
        var firstFile: URL?, lastDir: URL?
        for raw in urls {
            if AppModel.isDirectory(raw) { addRoot(raw); lastDir = AppModel.dir(raw) }
            else if PhotoSource.isSupported(raw), firstFile == nil { firstFile = AppModel.file(raw) }
        }
        if let f = firstFile {
            let d = AppModel.dir(f.deletingLastPathComponent())
            addRoot(d)
            if currentFolder != d { openFolder(d) }
            select(f)
        } else if let d = lastDir {
            openFolder(d)
        } else if !urls.isEmpty {
            flash("没有找到可以打开的图片")
        }
    }

    func select(_ url: URL) {
        if url == currentURL, isOpen { browsing = false; focusCanvas(); return }
        guard persist() else { return }
        if let src = source {
            let p = params
            renderQueue.addOperation { self.ready.refreshSnapshot(src, p) }
        }
        let from = currentURL.flatMap { items.firstIndex(of: $0) }, to = items.firstIndex(of: url)
        cancelLoading()
        subjectBusy = false
        cropFree = false
        source = nil
        opening = true
        currentURL = url
        placeholder = thumbnails[url]?.cgImage(forProposedRect: nil, context: nil, hints: nil)
        selectedMask = nil
        selectedSpot = nil
        zoom = nil
        center = CGPoint(x: 0.5, y: 0.5)
        scopes = nil
        history = []
        historyIndex = 0
        params = EditStore.load(url) ?? lastSource?.defaultParams ?? EditParameters()   // 面板先显示这张的数值
        browsing = false
        focusCanvas()
        movingForward = (to ?? 0) >= (from ?? 0)
        // 已经提前解码好的直接换上，画面不会先糊一下
        if let src = ready.get(url), let doc = try? EditStore.open(url, source: src) {
            finishOpening(src, doc)
            if AppModel.debug { NSLog("open \(url.lastPathComponent) ready: instant") }
        } else {
            load(url, token: docToken)
        }
    }

    /// 作废正在进行的载入和预读，它们之后送回来的结果会因为 docToken 对不上而被丢弃
    func cancelLoading() {
        docToken += 1
        openQueue.cancelAllOperations()
        prefetchQueue.cancelAllOperations()
    }

    /// 后台：一边送出一张能马上看的预览，一边读文件、解码 RAW，解码好了再换成可编辑的照片
    private func load(_ url: URL, token: Int) {
        let onMain: (@escaping () -> Void) -> Void = { work in
            DispatchQueue.main.async { if self.docToken == token { work() } }
        }
        let t0 = Date()
        let log: (String) -> Void = { what in
            if AppModel.debug { NSLog("open \(url.lastPathComponent) \(what): \(Int(Date().timeIntervalSince(t0) * 1000)) ms") }
        }
        openQueue.addOperation {
            // 编辑过的照片不能用相机预览（那是没改过的样子），用缓存的缩略图顶一下
            let edits = EditStore.load(url)
            let preview = edits == nil
                ? EmbeddedPreview.image(url, maxEdge: PhotoSource.proxyLongEdge, minEdge: 1000)
                : ThumbCache.stamp(url, edits).flatMap { ThumbCache.load(url, $0) }
            guard let preview else { return }
            onMain {
                guard self.source == nil else { return }        // RAW 先解码好了
                self.placeholder = preview
                log("preview \(preview.width)x\(preview.height)")
            }
        }
        let op = BlockOperation()
        op.addExecutionBlock { [unowned op] in
            guard let src = self.ready.prepare(url, cancelled: { op.isCancelled }) else {
                if op.isCancelled { log("cancelled") } else { onMain { self.failOpening("无法打开 \(url.lastPathComponent)") } }
                return
            }
            do {
                let doc = try EditStore.open(url, source: src)
                onMain { self.finishOpening(src, doc); log("ready") }
            } catch {
                onMain { self.failOpening("无法读取编辑记录：\(error.localizedDescription)") }
            }
        }
        openQueue.addOperation(op)
    }

    private func finishOpening(_ src: PhotoSource, _ document: EditDocument) {
        snapshot = ready.snapshot(of: src)
        source = src
        lastSource = src
        opening = false
        placeholder = nil
        history = document.history
        historyIndex = document.historyIndex
        params = history[historyIndex].params
        historyDirty = false
        if params.masks.contains(where: { $0.kind == .subject }) { detectSubject() }
        activity.reset()        // 上面这次赋值不是用户在调整
        schedulePreload(after: 0.05)
    }

    private func failOpening(_ message: String) {
        closePhoto()
        browsing = true
        flash(message)
    }

    func selectNeighbor(_ delta: Int) {
        guard let u = currentURL, let i = items.firstIndex(of: u) else { return }
        let j = i + delta
        if items.indices.contains(j) { select(items[j]) }
    }

    @discardableResult
    func persist() -> Bool {
        guard let u = currentURL, let src = source, history.indices.contains(historyIndex) else { return true }
        if history[historyIndex].params != params { recordStep("调整") }
        if historyDirty {
            do {
                try EditStore.save(u, EditDocument(history: history, historyIndex: historyIndex))
                historyDirty = false
            } catch {
                flash("编辑记录保存失败：\(error.localizedDescription)")
                return false
            }
        }
        if thumbDirty { thumbDirty = false; refreshThumb(u, src, params) }
        return true
    }

    func flash(_ text: String) {
        status = text
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
            if self?.status == text { self?.status = nil }
        }
    }

    // MARK: - 历史记录

    /// 一次交互（拖完一个滑块、画完一笔）结束时调用，把当前参数记入历史
    func commit(_ label: String) {
        guard source != nil, !history.isEmpty else { return }
        if history[historyIndex].params == params { return }
        recordStep(label)
        persist()
    }

    private func recordStep(_ label: String) {
        history.removeSubrange((historyIndex + 1)...)
        history.append(HistoryEntry(label: label, params: params))
        if history.count > 200 { history.removeFirst(history.count - 200) }
        historyIndex = history.count - 1
        thumbDirty = true
        historyDirty = true
    }

    var canUndo: Bool { historyIndex > 0 }
    var canRedo: Bool { historyIndex < history.count - 1 }

    func jump(to index: Int) {
        guard history.indices.contains(index) else { return }
        historyIndex = index
        params = history[index].params
        fixSelection()
        if params.masks.contains(where: { $0.kind == .subject }) { detectSubject() }
        historyDirty = true
        thumbDirty = true
        persist()
    }
    func undo() { if canUndo { jump(to: historyIndex - 1) } }
    func redo() { if canRedo { jump(to: historyIndex + 1) } }

    private func fixSelection() {
        if let id = selectedMask, !params.masks.contains(where: { $0.id == id }) { selectedMask = nil }
        if let id = selectedSpot, !params.spots.contains(where: { $0.id == id }) { selectedSpot = nil }
    }

    func resetAll() {
        guard let src = source else { return }
        params = src.defaultParams
        fixSelection()
        commit("全部重置")
    }

    func copyEdits() {
        guard source != nil else { return }
        clipboard = params
        flash("已复制调整")
    }

    func pasteEdits() {
        guard source != nil, let c = clipboard else { return }
        params.adoptLook(from: c)
        commit("粘贴调整")
    }

    func pasteEdits(to url: URL) {
        guard let c = clipboard else { return }
        if url == currentURL {
            if source == nil { flash("照片还在载入，请稍候再粘贴") } else { pasteEdits() }
            return
        }
        guard let src = PhotoSource(url: url) else { flash("无法打开 \(url.lastPathComponent)"); return }
        do {
            var doc = try EditStore.open(url, source: src)
            var p = doc.history[doc.historyIndex].params
            p.adoptLook(from: c)
            if p != doc.history[doc.historyIndex].params {
                doc.history.removeSubrange((doc.historyIndex + 1)...)
                doc.history.append(HistoryEntry(label: "粘贴调整", params: p))
                doc.history = Array(doc.history.suffix(200))
                doc.historyIndex = doc.history.count - 1
                try EditStore.save(url, doc)
                refreshThumb(url, src, p)
            }
            flash("已粘贴到 \(url.lastPathComponent)")
        } catch { flash("无法粘贴调整：\(error.localizedDescription)") }
    }

    // MARK: - 示波器

    func scheduleScopes() {
        guard let src = source else { return }
        if scopeBusy { scopePending = true; return }
        scopeBusy = true
        let p = params
        DispatchQueue.global(qos: .userInitiated).async {
            let out = Renderer.shared.render(src, p, quality: .proxy)
            let data = Scopes.compute(out)
            DispatchQueue.main.async {
                if self.source === src { self.scopes = data }
                self.scopeBusy = false
                if self.scopePending { self.scopePending = false; self.scheduleScopes() }
            }
        }
    }

    // MARK: - 几何与视口

    var geo: ResolvedGeometry? { source.map { params.geometry.resolve($0.fullSize) } }

    /// 裁剪时实际锁定的宽高比，nil = 自由。没指定过比例、裁剪框也还是原始形状的照片，默认锁定原始比例；
    /// 已经自由裁剪过的照片保持自由。
    var cropAspect: Double? {
        let g = params.geometry
        if let a = g.aspect { return a }
        guard !cropFree, abs(g.cropSize.width - g.cropSize.height) < 1e-6, let pre = geo?.preSize else { return nil }
        return Double(pre.width / pre.height)
    }

    var outSize: CGSize {
        guard let g = geo else { return CGSize(width: 1, height: 1) }
        return tool == .crop ? g.displaySize : g.outputSize
    }

    func panes() -> [Pane] {
        let full = CGRect(origin: .zero, size: viewSize)
        if tool == .crop { return [Pane(rect: full, clip: full, original: false)] }
        return [Pane(rect: full, clip: full, original: showOriginal)]
    }

    var fitPadding: CGFloat { tool == .crop ? 0.84 : 0.95 }

    func fitZoom(_ pane: CGRect) -> CGFloat {
        let o = outSize
        return max(min(pane.width / o.width, pane.height / o.height) * fitPadding, 1e-4)
    }

    func viewport(_ pane: CGRect) -> Viewport {
        Viewport(pane: pane, outSize: outSize, zoom: zoom ?? fitZoom(pane), center: center)
    }

    /// 当前起作用的那个窗格（并排对比时取鼠标所在的一侧，否则取"修改后"一侧）
    func canvasMap(at pt: CGPoint? = nil) -> CanvasMap? {
        guard let src = source, let g = geo else { return nil }
        let ps = panes()
        let pane = ps.last!
        let m = tool == .crop ? g.toDisplay : g.toOutput
        return CanvasMap(vp: viewport(pane.rect), m: m, inv: m.inverse, srcSize: src.fullSize)
    }

    var zoomPercent: Int {
        let z = zoom ?? fitZoom(panes().last!.rect)
        return Int((z * backingScale * 100).rounded())
    }

    func setZoom(percent: CGFloat?) {
        if let p = percent { zoom = p / 100 / backingScale } else { zoom = nil; center = CGPoint(x: 0.5, y: 0.5) }
    }

    func zoom(by factor: CGFloat, at pt: CGPoint) {
        guard let map = canvasMap(at: pt) else { return }
        let vp = map.vp
        let fit = fitZoom(vp.pane)
        let z = min(max(vp.zoom * factor, fit * 0.5), 16 / backingScale)
        if z <= fit * 1.02 && factor < 1 && zoom != nil && vp.zoom >= fit {
            zoom = nil; center = CGPoint(x: 0.5, y: 0.5); return
        }
        let n = vp.toNorm(pt)
        zoom = z
        center = clampCenter(CGPoint(x: n.x - (pt.x - vp.pane.midX) / (vp.outSize.width * z),
                                     y: n.y - (pt.y - vp.pane.midY) / (vp.outSize.height * z)))
    }

    /// 缩放到指定百分比，并让鼠标下的那个像素保持在鼠标下
    func zoomTo(percent: CGFloat, at pt: CGPoint) {
        guard let map = canvasMap(at: pt) else { return }
        let vp = map.vp
        let n = vp.toNorm(pt)
        let z = percent / 100 / backingScale
        zoom = z
        center = clampCenter(CGPoint(x: n.x - (pt.x - vp.pane.midX) / (vp.outSize.width * z),
                                     y: n.y - (pt.y - vp.pane.midY) / (vp.outSize.height * z)))
    }

    func pan(by d: CGPoint) {
        guard let map = canvasMap() else { return }
        let vp = map.vp
        center = clampCenter(CGPoint(x: center.x - d.x / (vp.outSize.width * vp.zoom),
                                     y: center.y - d.y / (vp.outSize.height * vp.zoom)))
    }

    private func clampCenter(_ c: CGPoint) -> CGPoint {
        CGPoint(x: min(max(c.x, 0), 1), y: min(max(c.y, 0), 1))
    }

    func renderOptions(original: Bool) -> RenderOptions {
        var o = RenderOptions()
        o.uncropped = tool == .crop
        o.original = original
        if !original && tool != .crop {
            if tool == .mask, showMaskOverlay, let id = selectedMask { o.overlayMask = id }
            o.preview = preview
            o.clipHi = clipWarning
            o.clipLo = clipWarning
        }
        return o
    }

    // MARK: - 蒙版

    var selectedMaskIndex: Int? { selectedMask.flatMap { id in params.masks.firstIndex { $0.id == id } } }

    func addMask(_ kind: MaskKind) {
        let n = params.masks.filter { $0.kind == kind }.count + 1
        let m = Mask(kind: kind, name: "\(kind.title) \(n)")
        params.masks.append(m)
        selectedMask = m.id
        showMaskOverlay = true
        commit("添加蒙版：\(kind.title)")
        if kind == .subject { detectSubject() }
    }

    func deleteMask(_ id: UUID) {
        params.masks.removeAll { $0.id == id }
        if selectedMask == id { selectedMask = params.masks.last?.id }
        commit("删除蒙版")
    }

    func detectSubject() {
        guard let src = source, src.subjectMask == nil, !subjectBusy else { return }
        subjectBusy = true
        DispatchQueue.global(qos: .userInitiated).async {
            let ok = src.detectSubject()
            DispatchQueue.main.async {
                guard self.source === src else { return }
                self.subjectBusy = false
                if !ok { self.flash("这张照片里没有识别到明显的主体") }
                self.redraw(); self.scheduleScopes()
            }
        }
    }

    /// 蒙版的控制点（原图归一化坐标）。线性：[p0, p1]；径向：[中心, 横轴端点, 纵轴端点]
    func maskHandles(_ m: Mask) -> [CGPoint] {
        guard let s = source?.fullSize else { return [] }
        switch m.kind {
        case .linear: return [m.p0, m.p1]
        case .radial:
            let c = CGPoint(x: m.center.x * s.width, y: m.center.y * s.height)
            let ca = cos(m.angle), sa = sin(m.angle)
            let ax = m.rx * s.width, ay = m.ry * s.width
            return [m.center,
                    CGPoint(x: (c.x + ca * ax) / s.width, y: (c.y + sa * ax) / s.height),
                    CGPoint(x: (c.x + sa * ay) / s.width, y: (c.y - ca * ay) / s.height)]
        default: return []
        }
    }

    // MARK: - 导出

    func export(_ settings: ExportSettings, to url: URL) {
        guard let src = source else { return }
        let p = params
        exportProgress = 0
        DispatchQueue.global(qos: .userInitiated).async {
            var msg = "已导出 \(url.lastPathComponent)"
            do { try Exporter.export(src, p, settings, to: url) } catch { msg = "导出失败：\(error.localizedDescription)" }
            DispatchQueue.main.async { self.exportProgress = nil; self.flash(msg) }
        }
    }

    func exportAll(_ settings: ExportSettings, toFolder dir: URL) {
        guard persist() else { return }
        guard !settings.suffix.contains("/") else { flash("文件名后缀不能包含 /"); return }
        let list = items
        let current = source == nil ? nil : currentURL     // 还在载入的照片，参数以存盘的为准
        let currentParams = params
        exportProgress = 0
        DispatchQueue.global(qos: .userInitiated).async {
            var done = 0, failed = 0
            for (i, u) in list.enumerated() {
                autoreleasepool {
                    if let src = PhotoSource(url: u) {
                        do {
                            let p = try u == current ? currentParams : EditStore.open(u, source: src).current
                            try Exporter.exportUnique(src, p, settings, in: dir)
                            done += 1
                        } catch { failed += 1 }
                    } else { failed += 1 }
                }
                DispatchQueue.main.async { self.exportProgress = Double(i + 1) / Double(list.count) }
            }
            DispatchQueue.main.async {
                self.exportProgress = nil
                self.flash(failed == 0 ? "已导出 \(done) 张照片" : "导出 \(done) 张，失败 \(failed) 张")
            }
        }
    }
}
