import Foundation
import CoreImage
import CoreImage.CIFilterBuiltins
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
        do {
            let mask: CIImage?
            if #available(macOS 14, *), Compat.system >= 14 { mask = try SubjectDetector.foreground(cg) }
            else { mask = try SubjectDetector.personOrSalient(cg) }
            guard let mask else { return false }
            lock.withLock { storedSubjectMask = mask }
            return true
        } catch {
            NSLog("主体识别失败: \(error.localizedDescription)")
            return false
        }
    }
}

private enum SubjectDetector {
    private static func image(_ b: CVPixelBuffer) -> CIImage { CIImage(cvPixelBuffer: b, options: [.colorSpace: NSNull()]) }

    @available(macOS 14, *)
    static func foreground(_ cg: CGImage) throws -> CIImage? {
        let req = VNGenerateForegroundInstanceMaskRequest()
        let handler = VNImageRequestHandler(cgImage: cg, options: [:])
        try handler.perform([req])
        guard let obs = req.results?.first else { return nil }
        return image(try obs.generateScaledMaskForImage(forInstances: obs.allInstances, from: handler))
    }

    /// macOS 12、13 没有通用的前景抠图模型。画面里有人就抠人像；没有人时用显著性热图找最抢眼的物体，再贴合到画面里的边缘上。
    static func personOrSalient(_ cg: CGImage) throws -> CIImage? {
        let handler = VNImageRequestHandler(cgImage: cg, options: [:])
        // 人像模型在没有人的照片上也会输出一些碎片，所以先确认真的有人
        let body = VNDetectHumanRectanglesRequest(), face = VNDetectFaceRectanglesRequest()
        try handler.perform([body, face])
        if body.results?.isEmpty == false || face.results?.isEmpty == false {
            let person = VNGeneratePersonSegmentationRequest()
            person.qualityLevel = .accurate
            person.outputPixelFormat = kCVPixelFormatType_OneComponent8
            try handler.perform([person])
            if let b = person.results?.first?.pixelBuffer { return image(b) }
        }
        let salient = VNGenerateObjectnessBasedSaliencyImageRequest()
        try handler.perform([salient])
        guard let heat = salient.results?.first, heat.salientObjects?.contains(where: { $0.confidence >= 0.5 }) == true else { return nil }

        let guide = CIImage(cgImage: cg, options: [.colorSpace: NSNull()])
        let gain = CIVector(x: 1 / 0.3, y: 0, z: 0, w: 0), bias = -0.25 / 0.3      // 热图边缘很软：0.25 以下算背景，0.55 以上算主体
        let f = CIFilter.edgePreserveUpsample()
        f.inputImage = guide
        f.smallImage = image(heat.pixelBuffer).applyingFilter("CIColorMatrix", parameters: [
            "inputRVector": gain, "inputGVector": gain, "inputBVector": gain, "inputBiasVector": CIVector(x: bias, y: bias, z: bias, w: 0),
        ]).applyingFilter("CIColorClamp")
        f.spatialSigma = 3; f.lumaSigma = 0.12
        // 先画成位图：蒙版在拖动滑块时每帧都要用，不能每次重算
        guard let out = f.outputImage,
              let flat = Renderer.shared.context.createCGImage(out, from: guide.extent, format: .RGBA8, colorSpace: nil) else { return nil }
        return CIImage(cgImage: flat, options: [.colorSpace: NSNull()])
    }
}
