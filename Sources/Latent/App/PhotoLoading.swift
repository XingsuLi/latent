import AppKit
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

/// FNV-1a：跨次启动结果不变的哈希（Swift 自带的 Hasher 每次启动都换种子，不能用来起文件名）
func fnv1a<S: Sequence>(_ bytes: S, seed: UInt64 = 14695981039346656037) -> UInt64 where S.Element == UInt8 {
    var h = seed
    for b in bytes { h = (h ^ UInt64(b)) &* 1099511628211 }
    return h
}

/// 相机写在 RAW 文件里的 JPEG 预览。读它只需要几 MB，而解码 RAW 要读完整个文件（几十 MB），在 SD 卡上差一个数量级。
enum EmbeddedPreview {
    /// 没有预览、预览太小或构图与 RAW 不一致时返回 nil，由调用方改走完整解码
    static func image(_ url: URL, maxEdge: CGFloat, minEdge: CGFloat) -> CGImage? {
        guard UTType(filenameExtension: url.pathExtension.lowercased())?.conforms(to: .rawImage) == true,
              let s = CGImageSourceCreateWithURL(url as CFURL, nil),
              let cg = CGImageSourceCreateThumbnailAtIndex(s, 0, [      // 不带 FromImage… 选项：只取内嵌的，绝不解码 RAW
                  kCGImageSourceCreateThumbnailWithTransform: true,
                  kCGImageSourceThumbnailMaxPixelSize: maxEdge] as CFDictionary) else { return nil }
        let w = CGFloat(cg.width), h = CGFloat(cg.height)
        guard max(w, h) >= minEdge else { return nil }
        if let p = CGImageSourceCopyPropertiesAtIndex(s, 0, nil) as? [CFString: Any],
           let pw = p[kCGImagePropertyPixelWidth] as? CGFloat, let ph = p[kCGImagePropertyPixelHeight] as? CGFloat, pw > 0, ph > 0 {
            let turned = (p[kCGImagePropertyOrientation] as? Int ?? 1) > 4
            let expected = turned ? ph / pw : pw / ph
            guard abs(w / h / expected - 1) < 0.02 else { return nil }
        }
        return cg
    }
}

/// 图库缩略图的磁盘缓存，放在 ~/Library/Caches 里，随时可以整个删掉。
/// 每张照片一个文件：8 字节校验值 + 图片数据。照片或编辑参数变了，校验值就对不上，旧文件会被直接覆盖。
enum ThumbCache {
    private static let limit = 300 << 20

    static let dir: URL = {
        let d = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent(AppModel.testing ? "Latent-Test/Thumbs" : "Latent/Thumbs", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }()

    private static func file(for url: URL) -> URL {
        dir.appendingPathComponent(String(fnv1a(url.standardizedFileURL.path.utf8), radix: 16) + ".thumb")
    }

    /// 由文件大小、修改时间和编辑参数算出的校验值
    static func stamp(_ url: URL, _ params: EditParameters?) -> UInt64? {
        guard let a = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = a[.size] as? Int, let date = a[.modificationDate] as? Date else { return nil }
        var h = fnv1a("v1|\(size)|\(date.timeIntervalSince1970)".utf8)
        if let params {
            let e = JSONEncoder()
            e.outputFormatting = .sortedKeys
            guard let d = try? e.encode(params) else { return nil }
            h = fnv1a(d, seed: h)
        }
        return h
    }

    static func load(_ url: URL, _ stamp: UInt64) -> CGImage? {
        guard let d = try? Data(contentsOf: file(for: url)), d.count > 8,
              d.prefix(8).elementsEqual(withUnsafeBytes(of: stamp.littleEndian, Array.init)),
              let s = CGImageSourceCreateWithData(d.subdata(in: 8..<d.count) as CFData, nil) else { return nil }
        return CGImageSourceCreateImageAtIndex(s, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
    }

    static func save(_ url: URL, _ stamp: UInt64, _ cg: CGImage) {
        let opaque = [.none, .noneSkipFirst, .noneSkipLast].contains(cg.alphaInfo)
        let out = NSMutableData()
        guard let dst = CGImageDestinationCreateWithData(out, (opaque ? UTType.jpeg : UTType.png).identifier as CFString, 1, nil) else { return }
        CGImageDestinationAddImage(dst, cg, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
        guard CGImageDestinationFinalize(dst) else { return }
        try? (withUnsafeBytes(of: stamp.littleEndian) { Data($0) } + (out as Data)).write(to: file(for: url), options: .atomic)
    }

    /// 超过上限时从最旧的开始删
    static func prune() {
        let keys: Set<URLResourceKey> = [.fileSizeKey, .contentModificationDateKey]
        let files = ((try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: Array(keys))) ?? [])
            .compactMap { u in (try? u.resourceValues(forKeys: keys)).map { (u, $0.fileSize ?? 0, $0.contentModificationDate ?? .distantPast) } }
        var total = files.reduce(0) { $0 + $1.1 }
        for (u, size, _) in files.sorted(by: { $0.2 < $1.2 }) {
            guard total > limit else { return }
            if (try? FileManager.default.removeItem(at: u)) != nil { total -= size }
        }
    }
}

/// 后进先出的待办清单。快速滚动时，眼前刚出现的格子先加载，已经滚过去的排在后面。
final class LatestFirst<T> {
    private var items: [T] = []
    private let lock = NSLock()
    func push(_ x: T) { lock.withLock { items.append(x) } }
    func pop() -> T? { lock.withLock { items.popLast() } }
}

enum FileWarmer {
    /// 把整个文件读进系统的文件缓存，之后解码就不用再等磁盘。分块读，随时可以取消；被取消时返回 false。
    static func read(_ url: URL, cancelled: () -> Bool) -> Bool {
        let fd = open(url.path, O_RDONLY)
        guard fd >= 0 else { return !cancelled() }      // 打不开就交给后面的解码去报错
        defer { close(fd) }
        let chunk = 4 << 20
        let buf = UnsafeMutableRawPointer.allocate(byteCount: chunk, alignment: 16384)
        defer { buf.deallocate() }
        while !cancelled() {
            if Darwin.read(fd, buf, chunk) <= 0 { return true }
        }
        return false
    }
}

/// 一张照片在某组编辑参数下、适应窗口时的成品画面。参数没变就直接画它，不用等 GPU 重算。
struct Snapshot {
    let source: PhotoSource, params: EditParameters, image: CGImage

    init?(_ src: PhotoSource, _ p: EditParameters) {
        // 主体识别还没跑完的画面不完整，不能当成品
        if src.subjectMask == nil, p.masks.contains(where: { $0.enabled && $0.kind == .subject }) { return nil }
        let out = Renderer.shared.render(src, p, quality: .proxy)
        guard let cg = Renderer.shared.context.createCGImage(out.image, from: out.image.extent, format: .RGBA8,
                                                             colorSpace: Renderer.shared.displayP3) else { return nil }
        (source, params, image) = (src, p, cg)
    }
}

/// 后台线程也要读的"用户最近一次操作的时间"
final class Activity {
    private var last = Date.distantPast
    private let lock = NSLock()
    func touch() { lock.withLock { last = Date() } }
    func reset() { lock.withLock { last = .distantPast } }
    func within(_ s: Double) -> Bool { lock.withLock { Date().timeIntervalSince(last) < s } }
}

/// 已经读完并解码好的照片，打开时可以直接用。只留最近的几张。
final class ReadyPhotos {
    private struct Entry { let url: URL, stamp: UInt64, source: PhotoSource; var snapshot: Snapshot? }
    private let capacity = 6
    private var entries: [Entry] = []       // 最近用过的在最后
    private var busy: Set<URL> = []
    private let cond = NSCondition()

    private func find(_ url: URL, _ stamp: UInt64) -> PhotoSource? {
        guard let i = entries.firstIndex(where: { $0.url == url }) else { return nil }
        let e = entries.remove(at: i)
        guard e.stamp == stamp else { return nil }      // 文件被换过了
        entries.append(e)
        return e.source
    }

    func get(_ url: URL) -> PhotoSource? {
        guard let stamp = ThumbCache.stamp(url, nil) else { return nil }
        return cond.withLock { find(url, stamp) }
    }

    /// 读文件、解码，并按这张照片的编辑参数渲染一遍。在后台线程调用；被取消或打不开时返回 nil。
    /// 同一张照片若正由别的线程准备，就等它的结果，不重复解码。
    func prepare(_ url: URL, cancelled: () -> Bool) -> PhotoSource? {
        let stamp = ThumbCache.stamp(url, nil)
        cond.lock()
        while busy.contains(url) { cond.wait() }
        if let stamp, let s = find(url, stamp) { cond.unlock(); return s }
        busy.insert(url)
        cond.unlock()
        defer { cond.withLock { busy.remove(url); cond.broadcast() } }

        guard FileWarmer.read(url, cancelled: cancelled), !cancelled(), let src = PhotoSource(url: url) else { return nil }
        let snapshot = Snapshot(src, (try? EditStore.open(url, source: src).current) ?? src.defaultParams)
        if let stamp {
            cond.withLock {
                entries.append(Entry(url: url, stamp: stamp, source: src, snapshot: snapshot))
                if entries.count > capacity { entries.removeFirst(entries.count - capacity) }
            }
        }
        return src
    }

    func snapshot(of src: PhotoSource) -> Snapshot? {
        cond.withLock { entries.first { $0.source === src }?.snapshot }
    }

    /// 离开一张改过的照片时重做它的成品画面，翻回来就能马上显示。在后台线程调用。
    func refreshSnapshot(_ src: PhotoSource, _ p: EditParameters) {
        guard let old = cond.withLock({ entries.first { $0.source === src } }), old.snapshot?.params != p else { return }
        let new = Snapshot(src, p)
        cond.withLock { if let i = entries.firstIndex(where: { $0.source === src }) { entries[i].snapshot = new } }
    }

    func clear() { cond.withLock { entries = [] } }
}

// MARK: - 提前准备

/// SD 卡的带宽只有一份，先后次序：正在打开的照片 > 眼前的缩略图 > 提前准备。排在后面的主动让路。
extension AppModel {
    var isLoadingPhoto: Bool { openQueue.operationCount > 0 }

    /// 在后台线程调用：等正在打开的照片先读完，最多等 limit 秒
    func yieldToOpening(limit: Double) {
        let end = Date().addingTimeInterval(limit)
        while isLoadingPhoto, Date() < end { usleep(20_000) }
    }

    func cellVisible(_ url: URL, _ on: Bool) {
        if on { visibleCells.insert(url) } else { visibleCells.remove(url) }
        schedulePreload(after: 0.5)
    }

    /// 鼠标停在一张照片上，多半接着就要点它
    func hover(_ url: URL, _ on: Bool) {
        if on { hovered = url; schedulePreload(after: 0.08) } else if hovered == url { hovered = nil }
    }

    func schedulePreload(after delay: Double) {
        preloadWork?.cancel()
        let w = DispatchWorkItem { [weak self] in self?.preload() }
        preloadWork = w
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: w)
    }

    /// 猜用户接下来会打开哪些照片：最可能的几张直接解码好，其余的先读进系统文件缓存
    private func preload() {
        var list: [URL] = [], decode = 0
        if let h = hovered, h != currentURL || source == nil { list.append(h); decode = 1 }
        if browsing {
            list += items.filter(visibleCells.contains)
        } else if let u = currentURL, let i = items.firstIndex(of: u) {
            let d = movingForward ? 1 : -1
            list += [i + d, i + 2 * d, i - d, i + 3 * d, i + 4 * d, i + 5 * d].filter(items.indices.contains).map { items[$0] }
            decode += 3
        }
        prefetchQueue.cancelAllOperations()
        guard !list.isEmpty else { return }
        let current = browsing ? nil : source, currentParams = params
        let op = BlockOperation()
        op.addExecutionBlock { [unowned op] in
            let stop: () -> Bool = {
                while !op.isCancelled, self.isLoadingPhoto || self.thumbQueue.operationCount > 0 || self.renderQueue.operationCount > 0
                    || self.activity.within(1) { usleep(20_000) }       // 用户正在拖滑块时也别抢 GPU
                return op.isCancelled
            }
            var budget = Int(ProcessInfo.processInfo.physicalMemory / 8)       // 文件缓存占得太多会挤掉别的程序的
            for (k, u) in list.enumerated() {
                let size = (try? FileManager.default.attributesOfItem(atPath: u.path)[.size] as? Int) ?? 0
                budget -= size
                if stop() || budget < 0 { return }
                if k < decode { _ = self.ready.prepare(u, cancelled: stop) } else { _ = FileWarmer.read(u, cancelled: stop) }
                // 解码别的照片会把当前这张的中间缓存挤掉，重新渲染一遍，免得用户第一次拖滑块时卡一下
                if k == min(decode, list.count) - 1, !stop(), let current { _ = Snapshot(current, currentParams) }
            }
        }
        prefetchQueue.addOperation(op)
    }

    /// 内存吃紧时放掉备用的照片；要推出磁盘时停止读取，免得系统提示"磁盘正在使用"
    func watchSystem() {
        let m = DispatchSource.makeMemoryPressureSource(eventMask: [.warning, .critical], queue: .main)
        m.setEventHandler { [weak self] in self?.prefetchQueue.cancelAllOperations(); self?.ready.clear() }
        m.resume()
        memoryWatch = m
        NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.willUnmountNotification, object: nil, queue: .main) { [weak self] note in
            guard let self else { return }
            // 正在编辑的照片就在这块盘上：先保存并关掉，否则文件一直占着，推不出去
            if let v = note.userInfo?[NSWorkspace.volumeURLUserInfoKey] as? URL, let u = self.currentURL,
               u.path.hasPrefix(v.standardizedFileURL.path + "/"), self.closePhoto() { self.browsing = true }
            self.openQueue.waitUntilAllOperationsAreFinished()
            self.preloadWork?.cancel()
            self.prefetchQueue.cancelAllOperations()
            self.prefetchQueue.waitUntilAllOperationsAreFinished()
            self.ready.clear()
        }
    }
}
