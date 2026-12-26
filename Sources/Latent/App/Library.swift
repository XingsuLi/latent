import SwiftUI
import AppKit
import ImageIO

/// 右侧面板显示什么：当前工具的参数、历史记录、还是照片信息
enum SidePane: String { case tools, history, info }

/// 图库 = 用户添加的若干个磁盘文件夹。应用不导入、不复制照片，只是浏览这些文件夹。
extension AppModel {
    // 文件夹 URL 统一带结尾斜杠、照片 URL 统一不带，这样 URL 才能直接当字典键和做相等比较
    static func dir(_ u: URL) -> URL { URL(fileURLWithPath: u.standardizedFileURL.path, isDirectory: true) }
    static func file(_ u: URL) -> URL { URL(fileURLWithPath: u.standardizedFileURL.path, isDirectory: false) }

    static func isDirectory(_ u: URL) -> Bool {
        var d: ObjCBool = false
        return FileManager.default.fileExists(atPath: u.path, isDirectory: &d) && d.boolValue
    }

    static func savedRoots() -> [URL] {
        (AppModel.defaults.stringArray(forKey: "library.roots") ?? [])
            .map { dir(URL(fileURLWithPath: $0)) }
    }

    static func savedThumbSize() -> Double {
        let v = defaults.double(forKey: "library.thumbSize")
        return v >= 110 ? min(v, 320) : 180
    }

    private static func byName(_ a: URL, _ b: URL) -> Bool {
        a.lastPathComponent.localizedStandardCompare(b.lastPathComponent) == .orderedAscending
    }

    // MARK: - 文件夹

    func restoreLibrary() {
        guard currentFolder == nil else { return }
        if let p = AppModel.defaults.string(forKey: "library.current") {
            let u = AppModel.dir(URL(fileURLWithPath: p))
            if AppModel.isDirectory(u), root(of: u) != nil { openFolder(u) }
        }
        if currentFolder == nil, let r = roots.first(where: AppModel.isDirectory) { openFolder(r) }
    }

    /// 这个文件夹属于图库里的哪个根文件夹
    func root(of folder: URL) -> URL? {
        roots.first { folder.path == $0.path || folder.path.hasPrefix($0.path + "/") }
    }

    func addFolderPanel() {
        let p = NSOpenPanel()
        p.canChooseDirectories = true; p.canChooseFiles = false; p.allowsMultipleSelection = true
        p.message = "选择要加入图库的文件夹"; p.prompt = "添加"
        guard p.runModal() == .OK else { return }
        for u in p.urls { addRoot(u) }
        if let u = p.urls.last { openFolder(u) }
    }

    func addRoot(_ url: URL) {
        let u = AppModel.dir(url)
        guard AppModel.isDirectory(u) else { return }
        if root(of: u) != nil { reveal(u); return }
        var r = roots.filter { !$0.path.hasPrefix(u.path + "/") }   // 新根若包含旧根，旧根并入
        r.append(u)
        roots = r.sorted(by: AppModel.byName)
        expanded.insert(u)
    }

    func removeRoot(_ url: URL) {
        if let f = currentFolder, f.path == url.path || f.path.hasPrefix(url.path + "/") {
            guard closePhoto() else { return }
            currentFolder = nil
            items = []
            thumbnails = [:]
            AppModel.defaults.removeObject(forKey: "library.current")
        }
        roots.removeAll { $0 == url }
    }

    /// 展开到某个文件夹的所有上级，让它在树里可见
    func reveal(_ folder: URL) {
        guard let r = root(of: folder) else { return }
        var u = folder
        while u.path != r.path, u.path.count > 1 {
            u = AppModel.dir(u.deletingLastPathComponent())
            expanded.insert(u)
        }
    }

    func openFolder(_ url: URL) {
        let u = AppModel.dir(url)
        if let c = currentURL, AppModel.dir(c.deletingLastPathComponent()) != u {
            guard closePhoto() else { return }
        } else if !persist() { return }
        currentFolder = u
        AppModel.defaults.set(u.path, forKey: "library.current")
        items = photos(in: u)
        let keep = Set(items)
        thumbnails = thumbnails.filter { keep.contains($0.key) }
        countCache[u] = items.count
        reveal(u)
        browsing = true
    }

    @discardableResult
    func closePhoto() -> Bool {
        guard persist() else { return false }
        cancelLoading()
        subjectBusy = false
        source = nil
        lastSource = nil
        placeholder = nil
        snapshot = nil
        opening = false
        currentURL = nil
        scopes = nil
        history = []
        historyIndex = 0
        selectedMask = nil
        selectedSpot = nil
        redraw()
        return true
    }

    /// 在图库网格和编辑界面之间切换
    func toggleLibrary() {
        if browsing {
            if isOpen { browsing = false; focusCanvas() }
        } else {
            persist()
            browsing = true
        }
    }

    func focusCanvas() {
        DispatchQueue.main.async { [weak self] in
            guard let c = self?.canvas else { return }
            c.window?.makeFirstResponder(c)
        }
    }

    func photos(in folder: URL) -> [URL] {
        let kids = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])) ?? []
        return kids.filter { PhotoSource.isSupported($0) }.map(AppModel.file).sorted(by: AppModel.byName)
    }

    /// 子文件夹列表（带缓存）。读取 libraryVersion 是为了让界面在"刷新"后重新求值。
    func subfolders(of folder: URL) -> [URL] {
        _ = libraryVersion
        if let c = kidsCache[folder] { return c }
        let keys: [URLResourceKey] = [.isDirectoryKey, .isPackageKey]
        let kids = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles])) ?? []
        let dirs = kids.filter {
            let v = try? $0.resourceValues(forKeys: Set(keys))
            return v?.isDirectory == true && v?.isPackage != true      // 跳过 .app、.photoslibrary 这类"包"
        }.map(AppModel.dir).sorted(by: AppModel.byName)
        kidsCache[folder] = dirs
        return dirs
    }

    func photoCount(of folder: URL) -> Int {
        _ = libraryVersion
        if let c = countCache[folder] { return c }
        let n = photos(in: folder).count
        countCache[folder] = n
        return n
    }

    func refreshLibrary() {
        kidsCache = [:]
        countCache = [:]
        libraryVersion += 1
        if let f = currentFolder {
            if AppModel.isDirectory(f) { items = photos(in: f) } else { removeMissingFolder(f) }
        }
    }

    private func removeMissingFolder(_ f: URL) {
        guard closePhoto() else { return }
        currentFolder = nil; items = []
    }

    /// SwiftUI 的弹窗到 macOS 13 才能放输入框，这里用 AppKit 的
    func newFolderPanel(in parent: URL) {
        let a = NSAlert()
        a.messageText = "新建文件夹"
        a.informativeText = "会在「\(parent.lastPathComponent)」里新建一个子文件夹。"
        a.addButton(withTitle: "创建"); a.addButton(withTitle: "取消")
        let name = NSTextField(frame: NSRect(x: 0, y: 0, width: 230, height: 24))
        name.placeholderString = "名称"
        a.accessoryView = name
        a.window.initialFirstResponder = name
        if a.runModal() == .alertFirstButtonReturn { createSubfolder(named: name.stringValue, in: parent) }
    }

    func createSubfolder(named name: String, in parent: URL) {
        let n = name.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "/", with: "-")
        guard !n.isEmpty else { return }
        do {
            try FileManager.default.createDirectory(at: parent.appendingPathComponent(n, isDirectory: true), withIntermediateDirectories: false)
            expanded.insert(parent)
            refreshLibrary()
        } catch {
            flash("无法新建文件夹：\(error.localizedDescription)")
        }
    }

    // MARK: - 照片文件操作

    /// 把当前文件夹里的照片移到另一个文件夹，编辑记录跟着照片走
    func move(_ urls: [URL], to folder: URL) {
        let dest = AppModel.dir(folder)
        var moved = 0
        var problem: String?
        for raw in urls {
            let u = AppModel.file(raw)
            guard items.contains(u), AppModel.dir(u.deletingLastPathComponent()) != dest else { continue }
            let target = AppModel.file(dest.appendingPathComponent(u.lastPathComponent))
            if FileManager.default.fileExists(atPath: target.path) {
                problem = "「\(dest.lastPathComponent)」里已有同名文件 \(u.lastPathComponent)"
                continue
            }
            if u == currentURL, !closePhoto() { return }
            do {
                try EditStore.movePhoto(u, to: target)
                items.removeAll { $0 == u }
                thumbnails[u] = nil
                moved += 1
            } catch {
                problem = "移动失败：\(error.localizedDescription)"
            }
        }
        if moved > 0 { countCache = [:]; libraryVersion += 1 }
        if let problem { flash(problem) } else if moved > 0 { flash("已把 \(moved) 张照片移到「\(dest.lastPathComponent)」") }
    }

    func movePanel(_ url: URL) {
        let p = NSOpenPanel()
        p.canChooseDirectories = true; p.canChooseFiles = false; p.canCreateDirectories = true
        p.directoryURL = currentFolder
        p.message = "把 \(url.lastPathComponent) 移动到…"; p.prompt = "移动"
        if p.runModal() == .OK, let d = p.url { move([url], to: d) }
    }

    func trash(_ url: URL) {
        let wasCurrent = url == currentURL
        let index = items.firstIndex(of: url)
        if wasCurrent, !persist() { return }
        do { try FileManager.default.trashItem(at: url, resultingItemURL: nil) } catch {
            flash("无法移到废纸篓：\(error.localizedDescription)")
            return
        }
        items.removeAll { $0 == url }
        thumbnails[url] = nil
        countCache = [:]
        libraryVersion += 1
        if wasCurrent {
            let stay = !browsing
            currentURL = nil
            closePhoto()
            if stay, let i = index, !items.isEmpty { select(items[min(i, items.count - 1)]) } else { browsing = true }
        }
        flash("已移到废纸篓")
    }

    // MARK: - 缩略图

    /// 按需加载缩略图：格子滚动到屏幕上才调用。改过的照片显示改后的样子。
    func loadThumbnail(_ url: URL) {
        guard thumbnails[url] == nil, !thumbPending.contains(url) else { return }
        thumbPending.insert(url)
        thumbWaiting.push(url)
        thumbQueue.addOperation {       // 每个任务取当时最新的一张，不一定是提交它的那张
            if let next = self.thumbWaiting.pop() { self.makeThumbnail(next) }
        }
    }

    /// 在后台线程调用
    private func makeThumbnail(_ url: URL) {
        let finish: (CGImage?) -> Void = { cg in
            DispatchQueue.main.async {
                self.thumbPending.remove(url)
                if let cg, self.items.contains(url) { self.thumbnails[url] = AppModel.nsImage(cg) }
            }
        }
        let p = EditStore.load(url)
        let stamp = ThumbCache.stamp(url, p)
        if let stamp, let cg = ThumbCache.load(url, stamp) { finish(cg); return }
        yieldToOpening(limit: 1.5)
        let keep: (CGImage?) -> Void = { cg in
            finish(cg)
            if let stamp, let cg { ThumbCache.save(url, stamp, cg) }
        }
        guard let p else { keep(AppModel.plainThumb(url)); return }
        renderQueue.addOperation {
            // 编辑过的照片要读完整个 RAW 才能出缩略图，读的过程中随时给正在打开的照片让路
            _ = FileWarmer.read(url) { self.yieldToOpening(limit: 5); return false }
            if let cg = PhotoSource(url: url).flatMap({ AppModel.renderThumb($0, p) }) { keep(cg) }
            else { finish(AppModel.plainThumb(url)) }       // 没渲染成功的替代品不存盘，下次再试
        }
    }

    func refreshThumb(_ url: URL, _ src: PhotoSource, _ p: EditParameters) {
        renderQueue.addOperation {
            guard let cg = AppModel.renderThumb(src, p) else { return }
            DispatchQueue.main.async { if self.items.contains(url) { self.thumbnails[url] = AppModel.nsImage(cg) } }
            if let stamp = ThumbCache.stamp(url, p) { ThumbCache.save(url, stamp, cg) }
        }
    }

    static func nsImage(_ cg: CGImage) -> NSImage { NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height)) }

    /// 没编辑过的照片：RAW 优先用相机内嵌的预览，其余格式（以及没有合适预览的 RAW）解码原图
    static func plainThumb(_ url: URL) -> CGImage? {
        if let cg = EmbeddedPreview.image(url, maxEdge: 480, minEdge: 320) { return cg }
        guard let s = CGImageSourceCreateWithURL(url as CFURL, nil),
              let cg = CGImageSourceCreateThumbnailAtIndex(s, 0, [
                  kCGImageSourceCreateThumbnailFromImageAlways: true,
                  kCGImageSourceCreateThumbnailWithTransform: true,
                  kCGImageSourceThumbnailMaxPixelSize: 480] as CFDictionary) else { return nil }
        return cg
    }

    static func renderThumb(_ src: PhotoSource, _ params: EditParameters) -> CGImage? {
        var p = params
        if !src.isRAW { p.raw = src.defaultParams.raw }
        guard src.prepareMasks(p) else { return nil }
        let out = Renderer.shared.render(src, p, quality: .thumb)
        return Renderer.shared.cgImage(out, maxEdge: 480)
    }
}
