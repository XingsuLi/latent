import Foundation
import CoreImage
import ImageIO
import UniformTypeIdentifiers
import Vision

/// 渲染精度：thumb 用于图库缩略图，proxy 用于适应窗口时的实时预览，full 用于放大检视和导出。
enum Quality { case thumb, proxy, full }

struct RawSupport {
    var lens = false, lumaNR = false, colorNR = false, sharpness = false
    var contrast = false, detail = false, moire = false, localToneMap = false
}

/// 一张已打开的照片。RAW 交给系统的 CIRAWFilter 解码（曝光和白平衡在解码阶段完成，
/// 能利用传感器的全部动态范围）；JPEG/PNG 等位图直接读入，白平衡在着色器里用增益近似。
final class PhotoSource {
    struct Base {
        let image: CIImage
        let scale: CGFloat      // 这张图相对于全尺寸的缩放
        let kernelWB: Bool      // 曝光/白平衡是否还需要在着色器里做
    }

    let url: URL
    let isRAW: Bool
    let fullSize: CGSize
    let proxyScale: CGFloat
    let metadata: [String: Any]
    private(set) var rawSupport = RawSupport()
    private(set) var defaultParams = EditParameters()
    private(set) var asShotTemp = 5500.0
    private(set) var asShotTint = 0.0
    private let detectionLock = NSLock()
    private var storedSubjectMask: CIImage?
    var subjectMask: CIImage? { lock.withLock { storedSubjectMask } }

    func prepareMasks(_ params: EditParameters) -> Bool {
        !params.masks.contains { $0.enabled && $0.kind == .subject } || detectSubject()
    }

    private let rawFilter: CIRAWFilter?
    private let fullImage: CIImage?
    private let proxyImage: CIImage?
    private var thumbCache: CGImage?
    private let lock = NSLock()

    static let proxyLongEdge: CGFloat = 3072
    static let thumbLongEdge: CGFloat = 768

    static func isSupported(_ url: URL) -> Bool {
        guard let t = UTType(filenameExtension: url.pathExtension.lowercased()) else { return false }
        return t.conforms(to: .image)
    }

    init?(url: URL) {
        self.url = url
        let type = UTType(filenameExtension: url.pathExtension.lowercased())
        let cgSource = CGImageSourceCreateWithURL(url as CFURL, nil)
        metadata = cgSource.flatMap { CGImageSourceCopyPropertiesAtIndex($0, 0, nil) as? [String: Any] } ?? [:]

        if type?.conforms(to: .rawImage) == true, let f = CIRAWFilter(imageURL: url) {
            f.scaleFactor = 1
            guard let out = f.outputImage, !out.extent.isInfinite, out.extent.width > 1 else { return nil }
            isRAW = true
            rawFilter = f
            fullImage = nil
            proxyImage = nil
            fullSize = out.extent.size
            proxyScale = min(1, Self.proxyLongEdge / max(fullSize.width, fullSize.height))
            asShotTemp = Double(f.neutralTemperature)
            asShotTint = Double(f.neutralTint)
            rawSupport = RawSupport(lens: f.isLensCorrectionSupported, lumaNR: f.isLuminanceNoiseReductionSupported,
                                    colorNR: f.isColorNoiseReductionSupported, sharpness: f.isSharpnessSupported,
                                    contrast: f.isContrastSupported, detail: f.isDetailSupported,
                                    moire: f.isMoireReductionSupported, localToneMap: f.isLocalToneMapSupported)
            var r = RawParams()
            r.boost = Double(f.boostAmount); r.boostShadow = Double(f.boostShadowAmount)
            r.lumaNR = Double(f.luminanceNoiseReductionAmount); r.colorNR = Double(f.colorNoiseReductionAmount)
            r.sharpness = Double(f.sharpnessAmount); r.contrast = Double(f.contrastAmount)
            r.detail = Double(f.detailAmount); r.moire = Double(f.moireReductionAmount)
            r.localToneMap = Double(f.localToneMapAmount); r.edr = Double(f.extendedDynamicRangeAmount)
            r.gamutMapping = f.isGamutMappingEnabled; r.lensCorrection = f.isLensCorrectionEnabled
            defaultParams.raw = r
        } else {
            guard let img = CIImage(contentsOf: url, options: [.applyOrientationProperty: true]),
                  !img.extent.isInfinite, img.extent.width > 1 else { return nil }
            isRAW = false
            rawFilter = nil
            let full = img.transformed(by: CGAffineTransform(translationX: -img.extent.minX, y: -img.extent.minY))
            fullImage = full
            fullSize = full.extent.size
            let long = max(fullSize.width, fullSize.height)
            if long > Self.proxyLongEdge * 1.15, let s = cgSource,
               let cg = CGImageSourceCreateThumbnailAtIndex(s, 0, [
                   kCGImageSourceCreateThumbnailFromImageAlways: true,
                   kCGImageSourceCreateThumbnailWithTransform: true,
                   kCGImageSourceThumbnailMaxPixelSize: Self.proxyLongEdge] as CFDictionary) {
                proxyImage = CIImage(cgImage: cg)
                proxyScale = CGFloat(cg.width) / fullSize.width
            } else {
                proxyImage = nil
                proxyScale = 1
            }
        }
    }

    private func configureRaw(_ f: CIRAWFilter, _ p: EditParameters, scale: CGFloat) -> CIImage? {
        let r = p.raw
        f.scaleFactor = Float(scale)
        f.exposure = Float(p.light.exposure)
        f.neutralTemperature = Float(min(max(asShotTemp * exp(p.color.temperature * 0.7), 2000), 25000))
        f.neutralTint = Float(min(max(asShotTint + p.color.tint * 60, -150), 150))
        f.boostAmount = Float(r.boost)
        f.boostShadowAmount = Float(r.boostShadow)
        f.isGamutMappingEnabled = r.gamutMapping
        f.extendedDynamicRangeAmount = Float(r.edr)
        if rawSupport.lens { f.isLensCorrectionEnabled = r.lensCorrection }
        if rawSupport.lumaNR { f.luminanceNoiseReductionAmount = Float(r.lumaNR) }
        if rawSupport.colorNR { f.colorNoiseReductionAmount = Float(r.colorNR) }
        if rawSupport.sharpness { f.sharpnessAmount = Float(r.sharpness) }
        if rawSupport.contrast { f.contrastAmount = Float(r.contrast) }
        if rawSupport.detail { f.detailAmount = Float(r.detail) }
        if rawSupport.moire { f.moireReductionAmount = Float(r.moire) }
        if rawSupport.localToneMap { f.localToneMapAmount = Float(r.localToneMap) }
        guard let out = f.outputImage else { return nil }
        return out.transformed(by: CGAffineTransform(translationX: -out.extent.minX, y: -out.extent.minY))
    }

    /// 当前 RAW 白平衡对应的色温（K），仅用于界面显示
    func kelvin(for temperature: Double) -> Double { min(max(asShotTemp * exp(temperature * 0.7), 2000), 25000) }

    func base(_ p: EditParameters, quality: Quality) -> Base {
        if quality == .thumb, let cg = thumbCG() {
            return Base(image: CIImage(cgImage: cg), scale: CGFloat(cg.width) / fullSize.width, kernelWB: true)
        }
        if let f = rawFilter {
            lock.lock(); defer { lock.unlock() }
            let s = quality == .full ? 1 : proxyScale
            if let img = configureRaw(f, p, scale: s) {
                return Base(image: img, scale: img.extent.width / fullSize.width, kernelWB: false)
            }
        }
        if quality != .full, let pr = proxyImage { return Base(image: pr, scale: proxyScale, kernelWB: true) }
        return Base(image: fullImage ?? CIImage.empty(), scale: 1, kernelWB: true)
    }

    /// 一张小尺寸的默认渲染（sRGB、8 位），供图库缩略图和主体识别使用
    func thumbCG() -> CGImage? {
        lock.lock(); defer { lock.unlock() }
        if let c = thumbCache { return c }
        let long = max(fullSize.width, fullSize.height)
        if let f = rawFilter {
            guard let img = configureRaw(f, defaultParams, scale: min(1, Self.thumbLongEdge / long)) else { return nil }
            thumbCache = Renderer.shared.context.createCGImage(img, from: img.extent, format: .RGBA8, colorSpace: Renderer.shared.sRGB)
        } else if let s = CGImageSourceCreateWithURL(url as CFURL, nil) {
            thumbCache = CGImageSourceCreateThumbnailAtIndex(s, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: Self.thumbLongEdge] as CFDictionary)
        }
        return thumbCache
    }

    /// 用系统的 Vision 模型抠出前景主体，结果缓存为一张灰度蒙版
    @discardableResult
    func detectSubject() -> Bool {
        detectionLock.lock(); defer { detectionLock.unlock() }
        if subjectMask != nil { return true }
        guard let cg = thumbCG() else { return false }
        let req = VNGenerateForegroundInstanceMaskRequest()
        let handler = VNImageRequestHandler(cgImage: cg, options: [:])
        do {
            try handler.perform([req])
            guard let obs = req.results?.first else { return false }
            let buf = try obs.generateScaledMaskForImage(forInstances: obs.allInstances, from: handler)
            lock.withLock { storedSubjectMask = CIImage(cvPixelBuffer: buf, options: [.colorSpace: NSNull()]) }
            return true
        } catch {
            NSLog("主体识别失败: \(error.localizedDescription)")
            return false
        }
    }
}
