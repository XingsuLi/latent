import Foundation
import CoreImage
import CoreImage.CIFilterBuiltins
import CoreGraphics
import ImageIO

/// 直方图与波形图数据。把成品缩到很小再读回 CPU 统计，所以代价很低。
struct ScopeData {
    var red = [Float](repeating: 0, count: 256)
    var green = [Float](repeating: 0, count: 256)
    var blue = [Float](repeating: 0, count: 256)
    var luma = [Float](repeating: 0, count: 256)
    var waveform: CGImage?
    var clipHi = 0.0   // 溢出像素占比
    var clipLo = 0.0
}

enum Scopes {
    static func compute(_ out: RenderOutput) -> ScopeData? {
        let r = Renderer.shared
        let e = out.image.extent
        guard e.width > 1, e.height > 1 else { return nil }
        let s = min(1, 256 / max(e.width, e.height))
        let w = max(2, Int(e.width * s)), h = max(2, Int(e.height * s))
        let img = out.image.transformed(by: CGAffineTransform(scaleX: s, y: s))
        var px = [UInt8](repeating: 0, count: w * h * 4)
        r.context.render(img, toBitmap: &px, rowBytes: w * 4, bounds: CGRect(x: 0, y: 0, width: w, height: h),
                         format: .RGBA8, colorSpace: r.sRGB)

        var d = ScopeData()
        let wh = 128
        var wave = [Float](repeating: 0, count: w * wh * 3)
        var hi = 0, lo = 0
        for y in 0..<h {
            for x in 0..<w {
                let i = (y * w + x) * 4
                let R = Int(px[i]), G = Int(px[i + 1]), B = Int(px[i + 2])
                d.red[R] += 1; d.green[G] += 1; d.blue[B] += 1
                d.luma[min(255, (R * 54 + G * 183 + B * 19) >> 8)] += 1
                if R >= 254 || G >= 254 || B >= 254 { hi += 1 }
                if R <= 1 && G <= 1 && B <= 1 { lo += 1 }
                wave[((wh - 1 - R / 2) * w + x) * 3] += 1
                wave[((wh - 1 - G / 2) * w + x) * 3 + 1] += 1
                wave[((wh - 1 - B / 2) * w + x) * 3 + 2] += 1
            }
        }
        // 归一化时忽略两端的尖峰，否则一小片纯黑/纯白会把整条曲线压扁
        let peak = max((1..<255).map { max(d.red[$0], d.green[$0], d.blue[$0]) }.max() ?? 1, 1)
        for i in 0..<256 {
            d.red[i] = min(d.red[i] / peak, 1); d.green[i] = min(d.green[i] / peak, 1)
            d.blue[i] = min(d.blue[i] / peak, 1); d.luma[i] = min(d.luma[i] / peak, 1)
        }
        d.clipHi = Double(hi) / Double(w * h)
        d.clipLo = Double(lo) / Double(w * h)

        var bytes = [UInt8](repeating: 255, count: w * wh * 4)
        let gain = 255.0 / Float(max(h / 8, 1))
        for i in 0..<(w * wh) {
            bytes[i * 4] = UInt8(min(255, 20 + wave[i * 3] * gain))
            bytes[i * 4 + 1] = UInt8(min(255, 20 + wave[i * 3 + 1] * gain))
            bytes[i * 4 + 2] = UInt8(min(255, 20 + wave[i * 3 + 2] * gain))
        }
        if let provider = CGDataProvider(data: Data(bytes) as CFData) {
            d.waveform = CGImage(width: w, height: wh, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: w * 4,
                                 space: CGColorSpaceCreateDeviceRGB(),
                                 bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
                                 provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
        }
        return d
    }
}

// MARK: 导出

enum ExportFormat: String, CaseIterable, Identifiable {
    case jpeg, png, tiff, heic
    var id: String { rawValue }
    var title: String { rawValue.uppercased() }
    var ext: String { self == .jpeg ? "jpg" : rawValue }
    var supportsQuality: Bool { self == .jpeg || self == .heic }
    var supports16Bit: Bool { self == .png || self == .tiff }
}

enum ExportColorSpace: String, CaseIterable, Identifiable {
    case sRGB, displayP3, adobeRGB
    var id: String { rawValue }
    var title: String {
        switch self {
        case .sRGB: return "sRGB"
        case .displayP3: return "Display P3"
        case .adobeRGB: return "Adobe RGB"
        }
    }
    var cg: CGColorSpace {
        switch self {
        case .sRGB: return CGColorSpace(name: CGColorSpace.sRGB)!
        case .displayP3: return CGColorSpace(name: CGColorSpace.displayP3)!
        case .adobeRGB: return CGColorSpace(name: CGColorSpace.adobeRGB1998)!
        }
    }
}

struct ExportSettings {
    var format = ExportFormat.jpeg
    /// 压缩质量不单独设置，跟着尺寸线性变化：100% → 95，25% 及以下 → 75。
    /// 大图是拿来存档和细看的，值得高质量；缩小的图是拿来分享的，压狠一点也看不出来。
    var quality: Double { 0.75 + 0.20 * min(max((scale - 0.25) / 0.75, 0), 1) }
    var scale = 1.0              // 像素尺寸相对原图（裁剪后）的比例，1 = 原始尺寸
    var colorSpace = ExportColorSpace.sRGB
    var sixteenBit = false
    var keepMetadata = true
    var suffix = "-edited"
}

enum ExportError: LocalizedError {
    case renderFailed, sourceFile, missingSubject
    var errorDescription: String? {
        switch self {
        case .renderFailed: return "渲染失败"
        case .sourceFile: return "请选择其他文件名，以保留原图"
        case .missingSubject: return "无法生成主体蒙版"
        }
    }
}

enum Exporter {
    static func checkDestination(_ src: PhotoSource, _ url: URL) throws {
        var original = stat(), target = stat()
        if stat(src.url.path, &original) == 0, stat(url.path, &target) == 0,
           original.st_dev == target.st_dev, original.st_ino == target.st_ino { throw ExportError.sourceFile }
    }

    /// Stage on the destination volume, then publish without replacing an existing file.
    static func exportUnique(_ src: PhotoSource, _ params: EditParameters, _ s: ExportSettings, in dir: URL) throws {
        let data = try encode(src, params, s)
        let temp = dir.appendingPathComponent(".latent-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: temp) }
        try data.write(to: temp, options: .withoutOverwriting)
        let stem = src.url.deletingPathExtension().lastPathComponent + s.suffix
        var number = 1
        while true {
            let name = stem + (number == 1 ? "" : "-\(number)") + "." + s.format.ext
            let target = dir.appendingPathComponent(name)
            if renamex_np(temp.path, target.path, UInt32(RENAME_EXCL)) == 0 { return }
            let code = errno
            guard code == EEXIST else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(code)) }
            number += 1
        }
    }

    static func export(_ src: PhotoSource, _ params: EditParameters, _ s: ExportSettings, to url: URL) throws {
        try checkDestination(src, url)
        try encode(src, params, s).write(to: url, options: .atomic)
    }

    /// 渲染并编码成文件数据。导出和"预计文件大小"共用这一条路径，所以预估值就是真实值。
    static func encode(_ src: PhotoSource, _ params: EditParameters, _ s: ExportSettings) throws -> Data {
        guard src.prepareMasks(params) else { throw ExportError.missingSubject }
        let r = Renderer.shared
        let out = r.render(src, params, quality: .full)
        var img = out.image
        var ext = img.extent
        if s.scale < 0.999 {
            let f = CIFilter.lanczosScaleTransform()
            f.inputImage = img.clampedToExtent()
            f.scale = Float(max(s.scale, 0.05))
            f.aspectRatio = 1
            ext = CGRect(x: 0, y: 0, width: (ext.width * CGFloat(f.scale)).rounded(), height: (ext.height * CGFloat(f.scale)).rounded())
            img = (f.outputImage ?? img).cropped(to: ext)
        }
        // 透视/旋转留下的空白用黑色填充
        img = img.composited(over: CIImage(color: .black).cropped(to: ext)).cropped(to: ext)

        if s.keepMetadata {
            var props: [String: Any] = [:]
            for key in [kCGImagePropertyExifDictionary, kCGImagePropertyTIFFDictionary, kCGImagePropertyGPSDictionary,
                        kCGImagePropertyIPTCDictionary, kCGImagePropertyExifAuxDictionary] {
                if let v = src.metadata[key as String] { props[key as String] = v }
            }
            if var tiff = props[kCGImagePropertyTIFFDictionary as String] as? [String: Any] {
                tiff[kCGImagePropertyTIFFOrientation as String] = 1
                tiff[kCGImagePropertyTIFFSoftware as String] = "Latent"
                props[kCGImagePropertyTIFFDictionary as String] = tiff
            }
            if var exif = props[kCGImagePropertyExifDictionary as String] as? [String: Any] {
                exif[kCGImagePropertyExifPixelXDimension as String] = Int(ext.width)
                exif[kCGImagePropertyExifPixelYDimension as String] = Int(ext.height)
                props[kCGImagePropertyExifDictionary as String] = exif
            }
            props[kCGImagePropertyOrientation as String] = 1
            img = img.settingProperties(props)
        }

        let cs = s.colorSpace.cg
        let q: [CIImageRepresentationOption: Any] = [
            CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): s.quality
        ]
        let deep: CIFormat = s.sixteenBit ? .RGBA16 : .RGBA8
        let data: Data?
        switch s.format {
        case .jpeg: data = r.context.jpegRepresentation(of: img, colorSpace: cs, options: q)
        case .png: data = r.context.pngRepresentation(of: img, format: deep, colorSpace: cs, options: [:])
        case .tiff: data = r.context.tiffRepresentation(of: img, format: deep, colorSpace: cs, options: [:])
        case .heic: data = r.context.heifRepresentation(of: img, format: .RGBA8, colorSpace: cs, options: q)
        }
        guard let data else { throw ExportError.renderFailed }
        return data
    }
}

struct EditDocument: Codable {
    var current: EditParameters { history[historyIndex].params }
    var history: [HistoryEntry]
    var historyIndex: Int
}

/// 每张照片的编辑参数存成一个 JSON 旁注文件，放在 Application Support 里，不碰用户的照片文件夹
enum EditStore {
    static let dir: URL = {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent(AppModel.testing ? "Latent-Test" : "Latent", isDirectory: true)
        try? FileManager.default.createDirectory(at: base.appendingPathComponent("Edits"), withIntermediateDirectories: true)
        return base
    }()

    private static func file(for url: URL) -> URL {
        var h: UInt64 = 14695981039346656037   // FNV-1a
        for b in url.standardizedFileURL.path.utf8 { h = (h ^ UInt64(b)) &* 1099511628211 }
        return dir.appendingPathComponent("Edits/\(String(h, radix: 16)).json")
    }

    private static func read(_ url: URL) throws -> EditDocument? {
        let data: Data
        do { data = try Data(contentsOf: file(for: url)) }
        catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError { return nil }
        let decoder = JSONDecoder()
        let doc: EditDocument
        do { doc = try decoder.decode(EditDocument.self, from: data) }
        catch DecodingError.keyNotFound(let key, _) where key.stringValue == "history" {
            let p = try decoder.decode(EditParameters.self, from: data)
            return EditDocument(history: [HistoryEntry(label: "已保存的调整", params: p)], historyIndex: 0)
        }
        guard doc.history.indices.contains(doc.historyIndex) else { throw CocoaError(.fileReadCorruptFile) }
        return doc
    }

    static func open(_ url: URL, source: PhotoSource) throws -> EditDocument {
        var doc = try read(url) ?? EditDocument(history: [HistoryEntry(label: "打开", params: source.defaultParams)], historyIndex: 0)
        if !source.isRAW {
            for i in doc.history.indices { doc.history[i].params.raw = source.defaultParams.raw }
        }
        return doc
    }

    static func load(_ url: URL) -> EditParameters? {
        guard let doc = try? read(url) else { return nil }
        return doc.history[doc.historyIndex].params
    }

    static func save(_ url: URL, _ doc: EditDocument) throws {
        let target = file(for: url)
        try FileManager.default.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(doc).write(to: target, options: .atomic)
    }

    static func movePhoto(_ url: URL, to target: URL) throws {
        let fm = FileManager.default
        let from = file(for: url), to = file(for: target)
        guard !fm.fileExists(atPath: to.path) else { throw CocoaError(.fileWriteFileExists) }
        if fm.fileExists(atPath: from.path) {
            try fm.copyItem(at: from, to: to)
            do { try fm.moveItem(at: url, to: target) }
            catch { try fm.removeItem(at: to); throw error }
            try fm.removeItem(at: from)
        } else { try fm.moveItem(at: url, to: target) }
    }

    static func has(_ url: URL) -> Bool { FileManager.default.fileExists(atPath: file(for: url).path) }
}
