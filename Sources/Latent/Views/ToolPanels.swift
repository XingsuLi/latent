import SwiftUI

// MARK: 裁剪

struct CropPanel: View {
    @EnvironmentObject private var model: AppModel

    private static let swapSymbol: String = {
        if #available(macOS 14, *), Compat.system >= 14 { return "rectangle.portrait.rotate" }
        return "arrow.triangle.swap"
    }()
    private static let ratios: [(String, Double?)] = [
        ("自由", nil), ("原始", -1), ("1:1", 1), ("5:4", 1.25), ("4:3", 4.0 / 3), ("3:2", 1.5),
        ("16:10", 1.6), ("16:9", 16.0 / 9), ("2:1", 2), ("21:9", 21.0 / 9),
    ]

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                PanelSection("宽高比") {
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: 5), spacing: 6) {
                        ForEach(Self.ratios, id: \.0) { item in
                            Button(item.0) { setAspect(item.1) }
                                .buttonStyle(.bordered).controlSize(.small)
                                .tint(isCurrent(item.1) ? Theme.accent : nil)
                        }
                    }
                    Button { swapOrientation() } label: { Label("横竖互换", systemImage: Self.swapSymbol) }
                        .controlSize(.small).disabled(model.cropAspect == nil)
                }
                PanelSection("旋转与翻转") {
                    AdjSlider(title: "拉直", value: Binding(get: { model.params.geometry.straighten }, set: { setStraighten($0) }),
                              range: -45...45, scale: 1, digits: 1, suffix: "°", snap: 0, onEnd: { model.commit("拉直") })
                    HStack(spacing: 6) {
                        iconButton("rotate.left", "逆时针 90°") { g in g.rotateQuarter(clockwise: false) }
                        iconButton("rotate.right", "顺时针 90°") { g in g.rotateQuarter(clockwise: true) }
                        iconButton("arrow.left.and.right.righttriangle.left.righttriangle.right", "水平翻转") { g in g.flip(horizontal: true) }
                        iconButton("arrow.up.and.down.righttriangle.up.righttriangle.down", "垂直翻转") { g in g.flip(horizontal: false) }
                    }
                }
                PanelSection("透视") {
                    AdjSlider(title: "垂直", value: Binding(get: { model.params.geometry.perspV }, set: { model.params.geometry.perspV = $0 }),
                              onEnd: { model.commit("垂直透视") })
                    AdjSlider(title: "水平", value: Binding(get: { model.params.geometry.perspH }, set: { model.params.geometry.perspH = $0 }),
                              onEnd: { model.commit("水平透视") })
                    Hint("透视校正后四角会出现空白，请把裁剪框收进画面内。")
                }
                VStack(spacing: 8) {
                    Button { model.tool = .adjust } label: { Text("完成").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
                    Button { reset() } label: { Text("重置裁剪").frame(maxWidth: .infinity) }
                }
                .padding(14)
            }
        }
    }

    private func iconButton(_ symbol: String, _ help: String, _ action: @escaping (inout GeometryParams) -> Void) -> some View {
        Button {
            guard let s = model.source?.fullSize else { return }
            var g = model.params.geometry
            action(&g)
            g.constrainCrop(s)
            model.params.geometry = g
            model.commit(help)
        } label: { Image(systemName: symbol).frame(maxWidth: .infinity) }
        .help(help)
    }

    private func pixelAspect(_ a: Double?) -> Double? {
        guard let a else { return nil }
        guard let g = model.geo else { return a }
        return a < 0 ? Double(g.preSize.width / g.preSize.height) : a
    }

    private func isCurrent(_ a: Double?) -> Bool {
        let cur = model.cropAspect
        guard let want = pixelAspect(a) else { return cur == nil }
        guard let cur else { return false }
        // 容差要小：不少相机的"原始"是 1.4986 这样的值，不能和 3:2 同时亮起
        return abs(cur - want) < 0.001 || abs(cur - 1 / want) < 0.001
    }

    private func setAspect(_ a: Double?) {
        guard let s = model.source?.fullSize, let g0 = model.geo else { return }
        var g = model.params.geometry
        var r = pixelAspect(a)
        // 竖构图的照片默认给竖向比例
        if let v = r, let raw = a, raw > 0, g0.cropRect.height > g0.cropRect.width { r = 1 / v }
        g.aspect = r
        model.cropFree = r == nil
        if let r { g.maximizeCrop(s, aspect: r) }
        model.params.geometry = g
        model.commit("宽高比")
    }

    private func swapOrientation() {
        guard let s = model.source?.fullSize, let a = model.cropAspect else { return }
        var g = model.params.geometry
        g.aspect = 1 / a
        g.maximizeCrop(s, aspect: 1 / a)
        model.params.geometry = g
        model.commit("横竖互换")
    }

    private func setStraighten(_ v: Double) {
        guard let s = model.source?.fullSize else { return }
        var g = model.params.geometry
        g.straighten = v
        g.constrainCrop(s)
        model.params.geometry = g
    }

    private func reset() {
        model.cropFree = false
        model.params.geometry = GeometryParams()
        model.commit("重置裁剪")
    }
}

// MARK: 蒙版

struct MSlider: View {
    @EnvironmentObject private var model: AppModel
    let title: String
    let kp: WritableKeyPath<Mask, Double>
    var range: ClosedRange<Double> = -1...1
    var def: Double = 0
    var scale: Double = 100
    var digits = 0
    var gradient: [Color]? = nil
    var suffix = ""

    init(_ title: String, _ kp: WritableKeyPath<Mask, Double>, _ range: ClosedRange<Double> = -1...1, def: Double = 0,
         scale: Double = 100, digits: Int = 0, gradient: [Color]? = nil, suffix: String = "") {
        self.title = title; self.kp = kp; self.range = range; self.def = def
        self.scale = scale; self.digits = digits; self.gradient = gradient; self.suffix = suffix
    }

    var body: some View {
        AdjSlider(title: title, value: Binding(
            get: { model.selectedMaskIndex.map { model.params.masks[$0][keyPath: kp] } ?? def },
            set: { v in if let i = model.selectedMaskIndex { model.params.masks[i][keyPath: kp] = v } }),
            range: range, def: def, scale: scale, digits: digits, gradient: gradient, suffix: suffix,
            onEnd: { model.commit("蒙版：\(title)") })
    }
}

struct MaskPanel: View {
    @EnvironmentObject private var model: AppModel

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                PanelSection("蒙版列表") {
                    Menu {
                        ForEach(MaskKind.allCases, id: \.self) { k in
                            Button { model.addMask(k) } label: { Label(k.title, systemImage: k.symbol) }
                        }
                    } label: { Label("添加蒙版", systemImage: "plus") }
                    .controlSize(.small)
                    if model.params.masks.isEmpty {
                        Hint("蒙版让调整只作用于画面的一部分：比如只压暗天空、只提亮人脸。")
                    }
                    ForEach(model.params.masks) { m in maskRow(m) }
                    if !model.params.masks.isEmpty {
                        Toggle("显示红色覆盖层", isOn: $model.showMaskOverlay)
                            .font(.system(size: 11)).toggleStyle(.switch).controlSize(.mini)
                            .help("O")
                    }
                }
                if let i = model.selectedMaskIndex {
                    let m = model.params.masks[i]
                    PanelSection("范围") { shapeControls(m) }
                    PanelSection("局部调整", modified: m.adj != LocalAdjust(), onReset: {
                        guard let current = model.params.masks.firstIndex(where: { $0.id == m.id }) else { return }
                        model.params.masks[current].adj = LocalAdjust(); model.commit("重置局部调整")
                    }) {
                        MSlider("曝光", \.adj.exposure, -4...4, scale: 1, digits: 2, suffix: " EV")
                        MSlider("对比度", \.adj.contrast)
                        MSlider("高光", \.adj.highlights)
                        MSlider("阴影", \.adj.shadows)
                        MSlider("饱和度", \.adj.saturation)
                        MSlider("色温", \.adj.temperature, gradient: [Color(red: 0.25, green: 0.5, blue: 1), .white, Color(red: 1, green: 0.75, blue: 0.2)])
                        MSlider("色调", \.adj.tint, gradient: [Color(red: 0.3, green: 0.85, blue: 0.35), .white, Color(red: 0.95, green: 0.3, blue: 0.9)])
                        MSlider("清晰度", \.adj.clarity)
                    }
                }
            }
        }
    }

    private func maskRow(_ m: Mask) -> some View {
        let selected = m.id == model.selectedMask
        return HStack(spacing: 8) {
            Image(systemName: m.kind.symbol).frame(width: 16).foregroundStyle(selected ? Theme.accent : .secondary)
            Text(m.name).font(.system(size: 11)).lineLimit(1)
            Spacer()
            Button {
                if let i = model.params.masks.firstIndex(where: { $0.id == m.id }) {
                    model.params.masks[i].enabled.toggle(); model.commit(m.enabled ? "停用蒙版" : "启用蒙版")
                }
            } label: { Image(systemName: m.enabled ? "eye" : "eye.slash") }
            .buttonStyle(.plain).foregroundStyle(.secondary)
            Button { model.deleteMask(m.id) } label: { Image(systemName: "trash") }
                .buttonStyle(.plain).foregroundStyle(.secondary)
        }
        .padding(.horizontal, 8).padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: 6).fill(selected ? Theme.accent.opacity(0.18) : Color.white.opacity(0.05)))
        .contentShape(Rectangle())
        .onTapGesture { model.selectedMask = m.id }
    }

    @ViewBuilder
    private func shapeControls(_ m: Mask) -> some View {
        switch m.kind {
        case .linear:
            Hint("拖动画面上的两个圆点：实心点处效果最强，空心点处渐变为零。")
        case .radial:
            MSlider("羽化", \.feather, 0...1, def: 0.5)
            Hint("拖动中心移动；拖动两个空心点改变大小，横轴端点还能旋转。")
        case .brush:
            AdjSlider(title: "画笔大小", value: $model.brushSize, range: 0.004...0.4, def: 0.05, scale: 1000, digits: 0)
            AdjSlider(title: "羽化", value: $model.brushFeather, range: 0...1, def: 0.6)
            AdjSlider(title: "流量", value: $model.brushFlow, range: 0.05...1, def: 0.6)
            Picker("", selection: $model.brushErase) { Text("涂抹").tag(false); Text("擦除").tag(true) }
                .pickerStyle(.segmented).labelsHidden().controlSize(.small)
            Button("清空笔触") {
                if let i = model.selectedMaskIndex { model.params.masks[i].strokes = []; model.commit("清空笔触") }
            }
            .controlSize(.small).disabled(m.strokes.isEmpty)
            Hint("在画面上拖动涂抹。[ ] 调大小，X 切换擦除；双指滑动平移画面。")
        case .luminance:
            MSlider("下限", \.lumLo, 0...1)
            MSlider("上限", \.lumHi, 0...1, def: 0.4)
            MSlider("过渡", \.rangeFeather, 0...0.5, def: 0.15)
        case .color:
            HStack {
                RoundedRectangle(cornerRadius: 4)
                    .fill(Color(red: m.targetR, green: m.targetG, blue: m.targetB))
                    .frame(width: 28, height: 18)
                    .overlay(RoundedRectangle(cornerRadius: 4).stroke(Color.white.opacity(0.3)))
                Hint("在画面上点击，选取要调整的颜色。")
            }
            MSlider("容差", \.tolerance, 0.01...0.6, def: 0.12)
            MSlider("过渡", \.rangeFeather, 0...0.5, def: 0.15)
        case .subject:
            if model.subjectBusy {
                HStack { ProgressView().controlSize(.small); Hint("正在识别主体…") }
            } else if model.source?.subjectMask == nil {
                Hint("没有识别到主体。可以改用画笔或渐变蒙版。")
            } else {
                Hint("已用系统的视觉模型自动选中前景主体。打开「反相」即可改为选中背景。")
            }
        }
        Toggle("反相", isOn: Binding(
            get: { model.selectedMaskIndex.map { model.params.masks[$0].invert } ?? false },
            set: { v in if let i = model.selectedMaskIndex { model.params.masks[i].invert = v; model.commit("蒙版反相") } }))
            .font(.system(size: 11)).toggleStyle(.switch).controlSize(.mini)
        MSlider("强度", \.opacity, 0...1, def: 1)
    }
}

// MARK: 修复

struct HealPanel: View {
    @EnvironmentObject private var model: AppModel

    private var index: Int? { model.selectedSpot.flatMap { id in model.params.spots.firstIndex { $0.id == id } } }

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                PanelSection("新污点") {
                    AdjSlider(title: "大小", value: $model.spotRadius, range: 0.003...0.15, def: 0.015, scale: 1000, digits: 0)
                    Picker("", selection: $model.spotHeal) { Text("修复").tag(true); Text("仿制").tag(false) }
                        .pickerStyle(.segmented).labelsHidden().controlSize(.small)
                    Hint("在瑕疵上单击即可放置。修复 = 取样处的纹理 + 目标处的明暗色彩，边缘更自然；仿制 = 原样复制。")
                }
                if let i = index {
                    PanelSection("选中的污点") {
                        spotSlider("大小", \.radius, 0.003...0.15, def: 0.015, scale: 1000, i)
                        spotSlider("羽化", \.feather, 0.05...1, def: 0.4, scale: 100, i)
                        spotSlider("不透明度", \.opacity, 0...1, def: 1, scale: 100, i)
                        Picker("", selection: Binding(get: { model.params.spots.indices.contains(i) ? model.params.spots[i].heal : true },
                                                     set: { v in
                                                         guard model.params.spots.indices.contains(i) else { return }
                                                         model.params.spots[i].heal = v; model.commit("修复模式")
                                                     })) {
                            Text("修复").tag(true); Text("仿制").tag(false)
                        }
                        .pickerStyle(.segmented).labelsHidden().controlSize(.small)
                        Button("删除这个污点") {
                            model.selectedSpot = nil
                            if model.params.spots.indices.contains(i) { model.params.spots.remove(at: i) }
                            model.commit("删除污点")
                        }
                        .controlSize(.small)
                        Hint("拖动实线圆移动位置；拖动虚线圆选择取样来源。")
                    }
                }
                PanelSection("全部") {
                    Text("共 \(model.params.spots.count) 处").font(.system(size: 11)).foregroundStyle(.secondary)
                    Button("清除全部") { model.selectedSpot = nil; model.params.spots = []; model.commit("清除全部污点") }
                        .controlSize(.small).disabled(model.params.spots.isEmpty)
                }
            }
        }
    }

    private func spotSlider(_ title: String, _ kp: WritableKeyPath<Spot, Double>, _ range: ClosedRange<Double>,
                            def: Double, scale: Double, _ i: Int) -> some View {
        AdjSlider(title: title, value: Binding(
            get: { model.params.spots.indices.contains(i) ? model.params.spots[i][keyPath: kp] : def },
            set: { v in if model.params.spots.indices.contains(i) { model.params.spots[i][keyPath: kp] = v } }),
            range: range, def: def, scale: scale, onEnd: { model.commit("污点：\(title)") })
    }
}
