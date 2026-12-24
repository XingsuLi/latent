import SwiftUI
import AppKit
import UniformTypeIdentifiers

struct AdjustPanel: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                LightSection()
                ColorSection()
                CurvesSection()
                HSLSection()
                GradingSection()
                BWSection()
                DetailSection()
                EffectsSection()
                OpticsSection()
                if model.panelSource?.isRAW == true { RawSection() }
                LUTSection()
            }
        }
    }
}

// MARK: 光线

struct LightSection: View {
    @Environment(AppModel.self) private var model
    var body: some View {
        PanelSection("光线", modified: model.params.light != LightParams(), onReset: {
            model.params.light = LightParams(); model.commit("重置光线")
        }) {
            PSlider("曝光", \.light.exposure, -5...5, scale: 1, digits: 2, suffix: " EV")
            PSlider("对比度", \.light.contrast)
            PSlider("亮度", \.light.brightness)
            PSlider("高光", \.light.highlights)
            PSlider("阴影", \.light.shadows)
            PSlider("白色", \.light.whites)
            PSlider("黑色", \.light.blacks)
        }
    }
}

// MARK: 色彩

struct ColorSection: View {
    @Environment(AppModel.self) private var model
    var body: some View {
        PanelSection("色彩", modified: model.params.color != ColorParams(), onReset: {
            model.params.color = ColorParams(); model.commit("重置色彩")
        }) {
            PSlider("色温", \.color.temperature, gradient: [Color(red: 0.25, green: 0.5, blue: 1), .white, Color(red: 1, green: 0.75, blue: 0.2)])
            if let src = model.panelSource, src.isRAW {
                Hint("RAW 白平衡：\(Int(src.kelvin(for: model.params.color.temperature))) K（拍摄时 \(Int(src.asShotTemp)) K）")
            }
            PSlider("色调", \.color.tint, gradient: [Color(red: 0.3, green: 0.85, blue: 0.35), .white, Color(red: 0.95, green: 0.3, blue: 0.9)])
            PSlider("自然饱和度", \.color.vibrance)
            PSlider("饱和度", \.color.saturation)
        }
    }
}

// MARK: 曲线

struct CurvesSection: View {
    @Environment(AppModel.self) private var model
    var body: some View {
        PanelSection("曲线", modified: model.params.curves != CurveSet(), onReset: {
            model.params.curves = CurveSet(); model.commit("重置曲线")
        }) {
            CurveEditor()
            Hint("点击曲线添加控制点并拖动；把控制点拖出方框即可删除。")
        }
    }
}

struct CurveEditor: View {
    @Environment(AppModel.self) private var model
    @State private var channel = 0
    @State private var dragIndex: Int?

    private var kp: WritableKeyPath<EditParameters, [CurvePoint]> {
        [\EditParameters.curves.master, \EditParameters.curves.red, \EditParameters.curves.green, \EditParameters.curves.blue][channel]
    }
    private var tint: Color { [Color.white, .red, .green, Color(red: 0.35, green: 0.55, blue: 1)][channel] }

    var body: some View {
        VStack(spacing: 8) {
            Picker("", selection: $channel) {
                Text("RGB").tag(0); Text("红").tag(1); Text("绿").tag(2); Text("蓝").tag(3)
            }
            .pickerStyle(.segmented).labelsHidden()
            GeometryReader { geo in
                let size = geo.size
                Canvas { ctx, sz in drawCurve(&ctx, sz) }
                    .background(Color.black.opacity(0.35))
                    .clipShape(RoundedRectangle(cornerRadius: 4))
                    .contentShape(Rectangle())
                    .gesture(DragGesture(minimumDistance: 0)
                        .onChanged { g in dragChanged(g.location, size) }
                        .onEnded { g in dragEnded(g.location, size) })
            }
            .aspectRatio(1, contentMode: .fit)
        }
    }

    private func drawCurve(_ ctx: inout GraphicsContext, _ sz: CGSize) {
        var grid = Path()
        for i in 1...3 {
            let t = CGFloat(i) / 4
            grid.move(to: CGPoint(x: sz.width * t, y: 0)); grid.addLine(to: CGPoint(x: sz.width * t, y: sz.height))
            grid.move(to: CGPoint(x: 0, y: sz.height * t)); grid.addLine(to: CGPoint(x: sz.width, y: sz.height * t))
        }
        ctx.stroke(grid, with: .color(.white.opacity(0.1)), lineWidth: 0.5)
        if let sc = model.scopes {
            let h = [sc.luma, sc.red, sc.green, sc.blue][channel]
            var p = Path()
            p.move(to: CGPoint(x: 0, y: sz.height))
            for i in 0..<256 { p.addLine(to: CGPoint(x: CGFloat(i) / 255 * sz.width, y: sz.height * (1 - CGFloat(h[i]) * 0.9))) }
            p.addLine(to: CGPoint(x: sz.width, y: sz.height)); p.closeSubpath()
            ctx.fill(p, with: .color(tint.opacity(0.14)))
        }
        var diag = Path(); diag.move(to: CGPoint(x: 0, y: sz.height)); diag.addLine(to: CGPoint(x: sz.width, y: 0))
        ctx.stroke(diag, with: .color(.white.opacity(0.18)), style: StrokeStyle(lineWidth: 0.7, dash: [3, 3]))

        let pts = model.params[keyPath: kp]
        let samples = CurveMath.sample(pts, count: 128)
        var curve = Path()
        for (i, v) in samples.enumerated() {
            let q = CGPoint(x: CGFloat(i) / 127 * sz.width, y: sz.height * (1 - CGFloat(v)))
            if i == 0 { curve.move(to: q) } else { curve.addLine(to: q) }
        }
        ctx.stroke(curve, with: .color(tint), lineWidth: 1.6)
        for p in pts {
            let c = CGPoint(x: p.x * sz.width, y: (1 - p.y) * sz.height)
            ctx.fill(Path(ellipseIn: CGRect(x: c.x - 4.5, y: c.y - 4.5, width: 9, height: 9)), with: .color(.black))
            ctx.fill(Path(ellipseIn: CGRect(x: c.x - 3.5, y: c.y - 3.5, width: 7, height: 7)), with: .color(tint))
        }
    }

    private func dragChanged(_ loc: CGPoint, _ size: CGSize) {
        var pts = model.params[keyPath: kp]
        let x = Double(min(max(loc.x / size.width, 0), 1)), y = Double(min(max(1 - loc.y / size.height, 0), 1))
        if dragIndex == nil {
            if let hit = pts.indices.min(by: { dist(pts[$0], loc, size) < dist(pts[$1], loc, size) }), dist(pts[hit], loc, size) < 14 {
                dragIndex = hit
            } else {
                let idx = pts.firstIndex { $0.x > x } ?? pts.count
                pts.insert(CurvePoint(x: x, y: y), at: idx)
                dragIndex = idx
            }
        }
        guard let i = dragIndex, pts.indices.contains(i) else { return }
        let lo = i > 0 ? pts[i - 1].x + 0.01 : 0
        let hi = i < pts.count - 1 ? pts[i + 1].x - 0.01 : 1
        pts[i] = CurvePoint(x: min(max(x, lo), max(lo, hi)), y: y)
        model.params[keyPath: kp] = pts
    }

    private func dragEnded(_ loc: CGPoint, _ size: CGSize) {
        var pts = model.params[keyPath: kp]
        if let i = dragIndex, pts.count > 2, i > 0, i < pts.count - 1,
           loc.x < -24 || loc.y < -24 || loc.x > size.width + 24 || loc.y > size.height + 24 {
            pts.remove(at: i)
            model.params[keyPath: kp] = pts
        }
        dragIndex = nil
        model.commit("曲线")
    }

    private func dist(_ p: CurvePoint, _ loc: CGPoint, _ size: CGSize) -> CGFloat {
        hypot(p.x * size.width - loc.x, (1 - p.y) * size.height - loc.y)
    }
}

// MARK: HSL

struct HSLSection: View {
    @Environment(AppModel.self) private var model
    @State private var mode = 1

    var body: some View {
        PanelSection("HSL 分色", modified: model.params.hsl != HSLParams(), onReset: {
            model.params.hsl = HSLParams(); model.commit("重置 HSL")
        }) {
            Picker("", selection: $mode) { Text("饱和度").tag(1); Text("色相").tag(0); Text("明度").tag(2) }
                .pickerStyle(.segmented).labelsHidden()
            ForEach(0..<8, id: \.self) { i in
                AdjSlider(title: bandNames[i], value: binding(i), gradient: gradient(i), onEnd: { model.commit("HSL \(bandNames[i])") })
            }
            if model.params.bw.enabled { Hint("黑白模式已开启，HSL 暂不生效（请用下方的黑白混合器）。") }
        }
    }

    private func binding(_ i: Int) -> Binding<Double> {
        switch mode {
        case 0: return Binding(get: { model.params.hsl.hue[i] }, set: { model.params.hsl.hue[i] = $0 })
        case 1: return Binding(get: { model.params.hsl.sat[i] }, set: { model.params.hsl.sat[i] = $0 })
        default: return Binding(get: { model.params.hsl.lum[i] }, set: { model.params.hsl.lum[i] = $0 })
        }
    }

    private func gradient(_ i: Int) -> [Color] {
        let c = bandColors[i]
        switch mode {
        case 0: return [bandColors[(i + 7) % 8], c, bandColors[(i + 1) % 8]]
        case 1: return [.gray, c]
        default: return [.black, c, .white]
        }
    }
}

// MARK: 色彩分级

struct GradingSection: View {
    @Environment(AppModel.self) private var model
    var body: some View {
        @Bindable var model = model
        PanelSection("色彩分级", modified: model.params.grading != GradingParams(), onReset: {
            model.params.grading = GradingParams(); model.commit("重置色彩分级")
        }) {
            HStack(alignment: .top, spacing: 8) {
                WheelControl(title: "阴影", wheel: $model.params.grading.shadows) { model.commit("分级：阴影") }
                WheelControl(title: "中间调", wheel: $model.params.grading.midtones) { model.commit("分级：中间调") }
                WheelControl(title: "高光", wheel: $model.params.grading.highlights) { model.commit("分级：高光") }
            }
            PSlider("平衡", \.grading.balance)
            PSlider("混合", \.grading.blending, 0...1, def: 0.5)
        }
    }
}

struct WheelControl: View {
    let title: String
    @Binding var wheel: Wheel
    var onEnd: () -> Void

    private static let hues: [Color] = (0...12).map { Color(hue: Double($0) / 12, saturation: 1, brightness: 1) }

    var body: some View {
        VStack(spacing: 5) {
            GeometryReader { geo in
                let d = min(geo.size.width, geo.size.height), r = d / 2
                let a = wheel.hue * 2 * .pi
                ZStack {
                    Circle().fill(AngularGradient(colors: Self.hues, center: .center))
                    Circle().fill(RadialGradient(colors: [Color(white: 0.45), Color(white: 0.45).opacity(0)], center: .center, startRadius: 0, endRadius: r))
                    Circle().fill(Color.black.opacity(0.25))
                    Circle().strokeBorder(Color.white.opacity(0.15), lineWidth: 1)
                    Circle().fill(Color.white).frame(width: 9, height: 9)
                        .overlay(Circle().stroke(Color.black.opacity(0.6), lineWidth: 1))
                        .offset(x: cos(a) * wheel.sat * (r - 5), y: sin(a) * wheel.sat * (r - 5))
                }
                .frame(width: d, height: d)
                .contentShape(Circle())
                .gesture(DragGesture(minimumDistance: 0)
                    .onChanged { g in
                        let dx = g.location.x - r, dy = g.location.y - r
                        var h = atan2(dy, dx) / (2 * .pi)
                        if h < 0 { h += 1 }
                        wheel.hue = h
                        wheel.sat = Double(min(hypot(dx, dy) / (r - 5), 1))
                    }
                    .onEnded { _ in onEnd() })
                .simultaneousGesture(TapGesture(count: 2).onEnded { wheel.sat = 0; wheel.hue = 0; onEnd() })
            }
            .aspectRatio(1, contentMode: .fit)
            Text(title).font(.system(size: 10)).foregroundStyle(.secondary)
            Slider(value: $wheel.lum, in: -1...1) { editing in if !editing { onEnd() } }
                .controlSize(.mini)
        }
    }
}

// MARK: 黑白

struct BWSection: View {
    @Environment(AppModel.self) private var model
    var body: some View {
        @Bindable var model = model
        PanelSection("黑白", modified: model.params.bw != BWParams(), onReset: {
            model.params.bw = BWParams(); model.commit("重置黑白")
        }) {
            Toggle("转为黑白", isOn: Binding(get: { model.params.bw.enabled },
                                           set: { model.params.bw.enabled = $0; model.commit($0 ? "转为黑白" : "恢复彩色") }))
                .font(.system(size: 11)).toggleStyle(.switch).controlSize(.mini)
            if model.params.bw.enabled {
                ForEach(0..<8, id: \.self) { i in
                    AdjSlider(title: bandNames[i],
                              value: Binding(get: { model.params.bw.mix[i] }, set: { model.params.bw.mix[i] = $0 }),
                              gradient: [.black, bandColors[i], .white], onEnd: { model.commit("黑白混合 \(bandNames[i])") })
                }
                Hint("各滑块控制原本这种颜色的区域在黑白画面里有多亮。")
            }
        }
    }
}

// MARK: 细节

struct DetailSection: View {
    @Environment(AppModel.self) private var model
    var body: some View {
        PanelSection("细节", modified: model.params.detail != DetailParams(), onReset: {
            model.params.detail = DetailParams(); model.commit("重置细节")
        }) {
            PSlider("纹理", \.detail.texture)
            PSlider("清晰度", \.detail.clarity)
            PSlider("去雾", \.detail.dehaze)
            PSlider("锐化", \.detail.sharpen, 0...1)
            PSlider("锐化半径", \.detail.sharpenRadius, 0.5...3, def: 1, scale: 1, digits: 1, suffix: " px")
            PSlider("降噪", \.detail.noiseReduction, 0...1)
            Hint("锐化和降噪请放大到 100% 查看（双击画面）。")
        }
    }
}

// MARK: 效果

struct EffectsSection: View {
    @Environment(AppModel.self) private var model
    var body: some View {
        PanelSection("效果", modified: model.params.effects != EffectParams(), onReset: {
            model.params.effects = EffectParams(); model.commit("重置效果")
        }) {
            PSlider("暗角", \.effects.vignette)
            if model.params.effects.vignette != 0 {
                PSlider("暗角中点", \.effects.vignetteMidpoint, 0...1, def: 0.5)
                PSlider("暗角羽化", \.effects.vignetteFeather, 0...1, def: 0.7)
                PSlider("暗角圆度", \.effects.vignetteRoundness, 0...1)
            }
            PSlider("颗粒", \.effects.grain, 0...1)
            if model.params.effects.grain > 0 { PSlider("颗粒大小", \.effects.grainSize, 0...1, def: 0.3) }
            PSlider("褪色", \.effects.fade, 0...1)
            PSlider("柔光", \.effects.glow, 0...1)
        }
    }
}

// MARK: 镜头

struct OpticsSection: View {
    @Environment(AppModel.self) private var model
    var body: some View {
        PanelSection("镜头校正", modified: model.params.optics != OpticsParams(), onReset: {
            model.params.optics = OpticsParams(); model.commit("重置镜头校正")
        }) {
            PSlider("畸变", \.optics.distortion)
            PSlider("暗角补偿", \.optics.lensVignette)
            PSlider("色差 红/青", \.optics.caRed, gradient: [.cyan, .white, .red])
            PSlider("色差 蓝/黄", \.optics.caBlue, gradient: [.yellow, .white, .blue])
        }
    }
}

// MARK: RAW

struct RawSection: View {
    @Environment(AppModel.self) private var model
    var body: some View {
        let sup = model.panelSource?.rawSupport ?? RawSupport()
        let def = model.panelSource?.defaultParams.raw ?? RawParams()
        PanelSection("RAW 解码", modified: model.params.raw != def, onReset: {
            model.params.raw = def; model.commit("重置 RAW 解码")
        }) {
            PSlider("影调增强", \.raw.boost, 0...1, def: def.boost)
            PSlider("阴影增强", \.raw.boostShadow, 0...2, def: def.boostShadow)
            PSlider("扩展动态范围", \.raw.edr, 0...2, def: def.edr)
            if sup.localToneMap { PSlider("局部影调映射", \.raw.localToneMap, 0...1, def: def.localToneMap) }
            if sup.lumaNR { PSlider("亮度降噪", \.raw.lumaNR, 0...1, def: def.lumaNR) }
            if sup.colorNR { PSlider("色彩降噪", \.raw.colorNR, 0...1, def: def.colorNR) }
            if sup.sharpness { PSlider("解码锐化", \.raw.sharpness, 0...1, def: def.sharpness) }
            if sup.detail { PSlider("细节", \.raw.detail, 0...3, def: def.detail) }
            if sup.contrast { PSlider("细节对比", \.raw.contrast, 0...1, def: def.contrast) }
            if sup.moire { PSlider("摩尔纹抑制", \.raw.moire, 0...1, def: def.moire) }
            Toggle("色域映射", isOn: Binding(get: { model.params.raw.gamutMapping },
                                           set: { model.params.raw.gamutMapping = $0; model.commit("色域映射") }))
                .font(.system(size: 11)).toggleStyle(.switch).controlSize(.mini)
            if sup.lens {
                Toggle("厂商镜头校正", isOn: Binding(get: { model.params.raw.lensCorrection },
                                                   set: { model.params.raw.lensCorrection = $0; model.commit("厂商镜头校正") }))
                    .font(.system(size: 11)).toggleStyle(.switch).controlSize(.mini)
            }
        }
    }
}

// MARK: LUT

struct LUTSection: View {
    @Environment(AppModel.self) private var model
    var body: some View {
        PanelSection("LUT", modified: model.params.lut != LUTParams(), onReset: {
            model.params.lut = LUTParams(); model.commit("移除 LUT")
        }) {
            HStack {
                Text(model.params.lut.path.map { URL(fileURLWithPath: $0).lastPathComponent } ?? "未载入")
                    .font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                Spacer()
                Button("载入 .cube…") { load() }.controlSize(.small)
            }
            if model.params.lut.path != nil { PSlider("强度", \.lut.intensity, 0...1, def: 1) }
        }
    }

    private func load() {
        let p = NSOpenPanel()
        p.allowedContentTypes = [UTType(filenameExtension: "cube") ?? .data]
        p.message = "选择一个 .cube 格式的 3D LUT 文件"
        guard p.runModal() == .OK, let u = p.url else { return }
        if CubeLUT.load(u.path) == nil { model.flash("无法解析这个 LUT 文件"); return }
        model.params.lut.path = u.path
        model.commit("载入 LUT")
    }
}

// MARK: 示波器

struct ScopesView: View {
    @Environment(AppModel.self) private var model
    @AppStorage("scope.waveform") private var waveform = false

    var body: some View {
        @Bindable var model = model
        VStack(spacing: 6) {
            ZStack {
                RoundedRectangle(cornerRadius: 5).fill(Color.black.opacity(0.4))
                if let sc = model.scopes {
                    if waveform, let cg = sc.waveform {
                        Image(decorative: cg, scale: 1).resizable().interpolation(.medium)
                            .clipShape(RoundedRectangle(cornerRadius: 5))
                    } else {
                        Canvas { ctx, size in drawHistogram(&ctx, size, sc) }.padding(.horizontal, 2)
                    }
                    HStack {
                        clipDot(sc.clipLo > 0.0005, .blue)
                        Spacer()
                        clipDot(sc.clipHi > 0.0005, .red)
                    }
                    .padding(5).frame(maxHeight: .infinity, alignment: .top)
                }
            }
            .frame(height: 104)
            HStack(spacing: 8) {
                Picker("", selection: $waveform) { Text("直方图").tag(false); Text("波形图").tag(true) }
                    .pickerStyle(.segmented).labelsHidden().controlSize(.small)
                Toggle(isOn: $model.clipWarning) { Image(systemName: "exclamationmark.triangle") }
                    .toggleStyle(.button).controlSize(.small).help("在画面上标出溢出的高光（红）和死黑（蓝）  J")
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
    }

    private func clipDot(_ on: Bool, _ c: Color) -> some View {
        Image(systemName: "triangle.fill").font(.system(size: 7))
            .foregroundStyle(on ? c : Color.white.opacity(0.15))
    }

    private func drawHistogram(_ ctx: inout GraphicsContext, _ size: CGSize, _ sc: ScopeData) {
        ctx.blendMode = .plusLighter
        for (h, c) in [(sc.red, Color(red: 0.9, green: 0.15, blue: 0.15)), (sc.green, Color(red: 0.1, green: 0.75, blue: 0.2)),
                       (sc.blue, Color(red: 0.2, green: 0.35, blue: 1))] {
            var p = Path()
            p.move(to: CGPoint(x: 0, y: size.height))
            for i in 0..<256 {
                p.addLine(to: CGPoint(x: CGFloat(i) / 255 * size.width, y: size.height * (1 - CGFloat(sqrt(h[i])) * 0.96)))
            }
            p.addLine(to: CGPoint(x: size.width, y: size.height)); p.closeSubpath()
            ctx.fill(p, with: .color(c.opacity(0.75)))
        }
    }
}
