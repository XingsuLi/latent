import Foundation
import CoreImage

/// 从应用包里加载编译好的 Core Image Metal 库，并按函数名取出各个滤镜内核。
enum K {
    static let data: Data = {
        var candidates: [URL] = []
        if let u = Bundle.main.url(forResource: "Kernels.ci", withExtension: "metallib") { candidates.append(u) }
        let exe = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
        candidates.append(exe.appendingPathComponent("Kernels.ci.metallib"))
        candidates.append(exe.appendingPathComponent("../Resources/Kernels.ci.metallib"))
        for u in candidates { if let d = try? Data(contentsOf: u) { return d } }
        fatalError("找不到 Kernels.ci.metallib —— 请用 build.sh 构建并从 Latent.app 内运行")
    }()

    private static func color(_ n: String) -> CIColorKernel { try! CIColorKernel(functionName: n, fromMetalLibraryData: data) }
    private static func general(_ n: String) -> CIKernel { try! CIKernel(functionName: n, fromMetalLibraryData: data) }

    static let tone = color("toneKernel")
    static let curves = general("curvesKernel")
    static let hsl = color("hslKernel")
    static let grade = color("gradeKernel")
    static let detail = color("detailKernel")
    static let minChannel = color("minChannelKernel")
    static let dehaze = color("dehazeKernel")
    static let vignette = color("vignetteKernel")
    static let grain = color("grainKernel")
    static let local = color("localKernel")
    static let lumaRange = color("lumaRangeKernel")
    static let colorRange = color("colorRangeKernel")
    static let preview = color("previewKernel")
    static let overlay = color("overlayKernel")
    static let edge = general("edgeKernel")
    static let mix = color("mixKernel")
    static let distort = try! CIWarpKernel(functionName: "distortKernel", fromMetalLibraryData: data)
    static let ca = general("caKernel")
    static let spot = general("spotKernel")
}

func V(_ v: Double...) -> CIVector {
    let a = v.map { CGFloat($0) }
    return a.withUnsafeBufferPointer { CIVector(values: $0.baseAddress!, count: a.count) }
}
