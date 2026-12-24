import SwiftUI
import UniformTypeIdentifiers

/// 整体布局：左边文件夹树｜中间图库网格或编辑画布｜右边工具面板 + 竖排工具栏
struct ContentView: View {
    @Environment(AppModel.self) private var model
    @AppStorage("sidebar.visible") private var showSidebar = true

    private var editing: Bool { !model.browsing && model.isOpen }

    var body: some View {
        @Bindable var model = model
        HStack(spacing: 0) {
            if showSidebar {
                LibrarySidebar().frame(width: 232)
                Rectangle().fill(Theme.line).frame(width: 1)
            }
            ZStack {
                // 画布始终留在视图树里（不随切换销毁 Metal 视图），图库网格盖在它上面
                VStack(spacing: 0) {
                    CanvasBar()
                    ZStack {
                        CanvasView(model: model)
                        CanvasOverlay()
                    }
                    if !model.items.isEmpty { Filmstrip() }
                }
                .accessibilityHidden(!editing)
                if !editing { LibraryGrid() }
                hud
            }
            if editing {
                Rectangle().fill(Theme.line).frame(width: 1)
                RightSidebar().allowsHitTesting(model.source != nil)     // 解码完成前不能调整
            }
        }
        .frame(minWidth: 1080, minHeight: 640)
        .background(Theme.bg)
        .navigationTitle(editing ? (model.currentURL?.lastPathComponent ?? "Latent") : "Latent")
        .toolbar { toolbar }
        .toolbarBackground(Theme.panel, for: .windowToolbar)
        .sheet(isPresented: $model.showExport) { ExportSheet().environment(model) }
        .onDrop(of: [.fileURL], isTargeted: nil) { providers in
            for p in providers {
                _ = p.loadObject(ofClass: URL.self) { url, _ in
                    if let url { DispatchQueue.main.async { model.open(urls: [url]) } }
                }
            }
            return true
        }
    }

    private var hud: some View {
        VStack(spacing: 6) {
            Spacer()
            if let p = model.exportProgress {
                HStack(spacing: 8) {
                    ProgressView(value: p).frame(width: 140)
                    Text("正在导出…").font(.system(size: 11))
                }
                .padding(.horizontal, 12).padding(.vertical, 7)
                .background(Capsule().fill(.black.opacity(0.75)))
            }
            if let s = model.status {
                Text(s).font(.system(size: 12, weight: .medium))
                    .padding(.horizontal, 14).padding(.vertical, 7)
                    .background(Capsule().fill(.black.opacity(0.75)))
            }
        }
        .padding(.bottom, model.items.isEmpty || !editing ? 14 : 86)
        .frame(maxWidth: .infinity)
        .allowsHitTesting(false)
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItemGroup(placement: .navigation) {
            Button { showSidebar.toggle() } label: { Label("文件夹", systemImage: "sidebar.left") }
                .help("显示或隐藏文件夹栏")
            if model.isOpen {     // 没有打开照片时不显示，免得出现一个点不了的按钮
                Button { model.toggleLibrary() } label: {
                    Label(editing ? "图库" : "继续编辑", systemImage: editing ? "square.grid.2x2" : "slider.horizontal.3")
                }
                .labelStyle(.titleAndIcon)
                .help(editing ? "回到图库网格  G 或 Esc" : "回到正在编辑的照片  G")
            }
        }
        ToolbarItemGroup(placement: .primaryAction) {
            Button { model.undo() } label: { Label("撤销", systemImage: "arrow.uturn.backward") }
                .disabled(!editing || !model.canUndo).help("撤销  ⌘Z")
            Button { model.redo() } label: { Label("重做", systemImage: "arrow.uturn.forward") }
                .disabled(!editing || !model.canRedo).help("重做  ⇧⌘Z")
            Button { model.resetAll() } label: { Label("重置", systemImage: "arrow.counterclockwise") }
                .disabled(!editing || model.source == nil).help("全部重置  ⇧⌘R")
            Button { model.showExport = true } label: { Label("导出", systemImage: "square.and.arrow.up") }
                .disabled(model.source == nil).help("导出  ⌘E")
        }
    }
}

// MARK: 右侧：参数面板 + 竖排工具栏

struct RightSidebar: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 0) {
            VStack(spacing: 0) {
                ScopesView()
                Rectangle().fill(Theme.line).frame(height: 1)
                Group {
                    switch model.sidePane {
                    case .history: HistoryPanel()
                    case .info: InfoPanel()
                    case .tools:
                        switch model.tool {
                        case .adjust: AdjustPanel()
                        case .crop: CropPanel()
                        case .mask: MaskPanel()
                        case .heal: HealPanel()
                        }
                    }
                }
                .frame(maxHeight: .infinity, alignment: .top)
            }
            .frame(width: 292)
            .background(Theme.panel)
            Rectangle().fill(Theme.line).frame(width: 1)
            ToolRail().frame(width: 46)
        }
    }
}

/// 最右侧的竖排图标栏：上面四个是会改变画布交互的工具，下面两个只切换面板内容
struct ToolRail: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 4) {
            ForEach(Tool.allCases) { t in
                item(t.symbol, t.title + "  " + String(t.rawValue.prefix(1)).uppercased(),
                     active: model.sidePane == .tools && model.tool == t) { model.tool = t }
            }
            Rectangle().fill(Theme.line).frame(width: 22, height: 1).padding(.vertical, 6)
            item("clock.arrow.circlepath", "历史记录", active: model.sidePane == .history) { model.sidePane = .history }
            item("info.circle", "照片信息", active: model.sidePane == .info) { model.sidePane = .info }
            Spacer()
        }
        .padding(.top, 10)
        .frame(maxWidth: .infinity)
        .background(Theme.rail)
    }

    private func item(_ symbol: String, _ help: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 15, weight: .regular))
                .foregroundStyle(active ? Theme.accent : Color.secondary)
                .frame(width: 34, height: 34)
                .background(RoundedRectangle(cornerRadius: 8).fill(active ? Color.white.opacity(0.09) : .clear))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain).help(help).accessibilityLabel(help)
    }
}

struct EmptyState: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 14) {
            Image(systemName: "photo.on.rectangle.angled").font(.system(size: 46, weight: .light)).foregroundStyle(.tertiary)
            Text("添加一个照片文件夹开始").font(.title3)
            Text("也可以把照片或文件夹直接拖进窗口。支持 JPEG、PNG、TIFF、HEIC 以及各家相机的 RAW")
                .font(.callout).foregroundStyle(.secondary)
            HStack {
                Button("添加文件夹…") { model.addFolderPanel() }.controlSize(.large).buttonStyle(.borderedProminent)
                Button("打开照片…") { model.openPanel() }.controlSize(.large)
            }
        }
    }
}

/// 画布上方的一条：左边是"返回图库"和当前文件，右边是预览模式、溢出警告、缩放
struct CanvasBar: View {
    @Environment(AppModel.self) private var model
    @State private var hoverBack = false

    var body: some View {
        @Bindable var model = model
        HStack(spacing: 10) {
            Button { model.toggleLibrary() } label: {
                HStack(spacing: 4) {
                    Image(systemName: "chevron.left").font(.system(size: 11, weight: .semibold))
                    Text(model.currentFolder?.lastPathComponent ?? "图库").font(.system(size: 12, weight: .medium)).lineLimit(1)
                }
                .padding(.horizontal, 9).padding(.vertical, 4)
                .background(RoundedRectangle(cornerRadius: 6).fill(Color.white.opacity(hoverBack ? 0.16 : 0.08)))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain).onHover { hoverBack = $0 }.fixedSize()
            .help("返回图库  Esc 或 G")
            if let u = model.currentURL, let i = model.items.firstIndex(of: u) {
                Text(u.lastPathComponent).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                Text("\(i + 1) / \(model.items.count)").font(.system(size: 10).monospacedDigit()).foregroundStyle(.tertiary).fixedSize()
                if model.opening { ProgressView().controlSize(.mini).help("正在解码，完成后即可编辑") }
            }
            Spacer(minLength: 12)
            Group {
                if model.tool == .adjust {
                    Text("按住照片看原图").font(.system(size: 10)).foregroundStyle(.tertiary).fixedSize()
                }
                Picker("", selection: $model.preview) {
                    ForEach(PreviewMode.allCases) { p in Text("预览：" + p.title).tag(p) }
                }
                .pickerStyle(.menu).labelsHidden().fixedSize()
                .help("预览模式：峰值对焦、伪色曝光、单通道等")
                Toggle(isOn: $model.clipWarning) { Label("溢出警告", systemImage: "exclamationmark.triangle") }
                    .toggleStyle(.button).help("标出溢出的高光（红）和死黑（蓝）  J")
                Text(model.source == nil ? "" : "\(model.zoomPercent)%").font(.system(size: 11).monospacedDigit()).foregroundStyle(.secondary)
                    .frame(width: 40, alignment: .trailing)
                Button("适应") { model.setZoom(percent: nil) }.help("⌘0")
                Button("100%") { model.setZoom(percent: 100) }.help("⌘1，或双击画面")
                Button("200%") { model.setZoom(percent: 200) }.help("⌘2")
            }
            .disabled(model.source == nil || model.tool == .crop)
        }
        .controlSize(.small)
        .padding(.horizontal, 10).padding(.vertical, 6)
        .background(Theme.rail)
    }
}
