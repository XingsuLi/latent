import Foundation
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
