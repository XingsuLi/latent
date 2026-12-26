import SwiftUI
import AppKit
import ImageIO

// MARK: 右侧面板里的"历史"与"信息"

struct PaneHeader: View {
    let title: String
    init(_ title: String) { self.title = title }
    var body: some View {
        HStack { Text(title).font(.system(size: 12, weight: .semibold)); Spacer() }
            .padding(.horizontal, 14).padding(.vertical, 10)
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
    }
}

struct HistoryPanel: View {
    @EnvironmentObject private var model: AppModel

    var body: some View {
        VStack(spacing: 0) {
            PaneHeader("历史记录")
            list
        }
    }

    private var list: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 1) {
                    ForEach(Array(model.history.enumerated()), id: \.element.id) { i, h in
                        HStack {
                            Text(h.label).font(.system(size: 11)).lineLimit(1)
                                .foregroundStyle(i <= model.historyIndex ? Color.primary : Color.secondary.opacity(0.6))
                            Spacer()
                            Text("\(i)").font(.system(size: 9).monospacedDigit()).foregroundStyle(.tertiary)
                        }
                        .padding(.horizontal, 10).padding(.vertical, 5)
                        .background(RoundedRectangle(cornerRadius: 5).fill(i == model.historyIndex ? Theme.accent.opacity(0.25) : .clear))
                        .contentShape(Rectangle())
                        .onTapGesture { model.jump(to: i) }
                        .id(h.id)
                    }
                }
                .padding(8)
            }
            .onChange(of: model.history.count) { _ in
                if let last = model.history.last { proxy.scrollTo(last.id, anchor: .bottom) }
            }
        }
        .overlay { if model.history.isEmpty { Hint("打开照片后，每一步操作都会记录在这里。") } }
    }
}

struct InfoPanel: View {
    @EnvironmentObject private var model: AppModel

    var body: some View {
        VStack(spacing: 0) {
            PaneHeader("照片信息")
            rowsView
        }
    }

    private var rowsView: some View {
        ScrollView {
            if let src = model.source {
                VStack(alignment: .leading, spacing: 7) {
                    ForEach(rows(src), id: \.0) { k, v in
                        HStack(alignment: .top) {
                            Text(k).font(.system(size: 10)).foregroundStyle(.secondary).frame(width: 56, alignment: .leading)
                            Text(v).font(.system(size: 11)).textSelection(.enabled)
                            Spacer(minLength: 0)
                        }
                    }
                }
                .padding(12)
            } else {
                Hint("还没有打开照片。").padding(12)
            }
        }
    }

    private func rows(_ src: PhotoSource) -> [(String, String)] {
        let m = src.metadata
        let exif = m[kCGImagePropertyExifDictionary as String] as? [String: Any] ?? [:]
        let tiff = m[kCGImagePropertyTIFFDictionary as String] as? [String: Any] ?? [:]
        var r: [(String, String)] = [("文件", src.url.lastPathComponent), ("类型", src.isRAW ? "RAW" : src.url.pathExtension.uppercased())]
        let w = Int(src.fullSize.width), h = Int(src.fullSize.height)
        r.append(("尺寸", "\(w) × \(h)（\(String(format: "%.1f", Double(w * h) / 1e6)) MP）"))
        if let n = (try? src.url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize {
            r.append(("大小", ByteCountFormatter.string(fromByteCount: Int64(n), countStyle: .file)))
        }
        let cam = [tiff[kCGImagePropertyTIFFMake as String] as? String, tiff[kCGImagePropertyTIFFModel as String] as? String].compactMap { $0 }
        if !cam.isEmpty { r.append(("相机", cam.joined(separator: " "))) }
        if let l = exif[kCGImagePropertyExifLensModel as String] as? String { r.append(("镜头", l)) }
        if let f = exif[kCGImagePropertyExifFocalLength as String] as? Double { r.append(("焦距", String(format: "%.0f mm", f))) }
        if let a = exif[kCGImagePropertyExifFNumber as String] as? Double { r.append(("光圈", String(format: "f/%.1f", a))) }
        if let t = exif[kCGImagePropertyExifExposureTime as String] as? Double, t > 0 {
            r.append(("快门", t >= 0.4 ? String(format: "%.1f s", t) : "1/\(Int((1 / t).rounded())) s"))
        }
        if let iso = (exif[kCGImagePropertyExifISOSpeedRatings as String] as? [Any])?.first { r.append(("ISO", "\(iso)")) }
        if let d = exif[kCGImagePropertyExifDateTimeOriginal as String] as? String { r.append(("拍摄", d)) }
        if let p = m[kCGImagePropertyProfileName as String] as? String { r.append(("色彩", p)) }
        if let d = m[kCGImagePropertyDepth as String] as? Int { r.append(("位深", "\(d) 位")) }
        return r
    }
}

// MARK: 底部胶片条

struct Filmstrip: View {
    @EnvironmentObject private var model: AppModel
    private let h: CGFloat = 54

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal) {
                LazyHStack(spacing: 5) {
                    ForEach(model.items, id: \.self) { url in
                        let selected = url == model.currentURL
                        let thumb = model.thumbnails[url]
                        // 宽度跟着照片比例走；特别宽或特别窄的限制一下，避免一张全景图占掉半条
                        let aspect = thumb.map { min(max($0.size.width / max($0.size.height, 1), 0.55), 2.4) } ?? 1.5
                        ZStack {
                            Color.white.opacity(0.06)
                            if let thumb { Image(nsImage: thumb).resizable().aspectRatio(contentMode: .fill) }
                        }
                        .frame(width: h * aspect, height: h)
                        .clipShape(RoundedRectangle(cornerRadius: 3))
                        .overlay(RoundedRectangle(cornerRadius: 3).strokeBorder(selected ? Theme.accent : .clear, lineWidth: 2))
                        .opacity(selected ? 1 : 0.62)
                        .contentShape(Rectangle())
                        .onTapGesture { model.select(url) }
                        .onAppear { model.loadThumbnail(url) }
                        .onHover { model.hover(url, $0) }
                        .help(url.lastPathComponent)
                        .contextMenu { PhotoMenu(url: url) }
                        .id(url)
                    }
                }
                .padding(.horizontal, 10)
            }
            .onChange(of: model.currentURL) { u in
                if let u { withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo(u, anchor: .center) } }
            }
            .onChange(of: model.browsing) { b in
                if !b, let u = model.currentURL { proxy.scrollTo(u, anchor: .center) }
            }
        }
        .frame(height: 70)
        .background(Theme.rail)
    }
}

// MARK: 导出

struct ExportSheet: View {
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var s = ExportSettings()
    @State private var estimate: Int?
    @State private var estimateFailed = false

    /// 会影响文件大小的设置拼成一个键：它一变就重新预估
    private var estimateKey: String {
        "\(s.format.rawValue)|\(s.scale)|\(s.colorSpace.rawValue)|\(s.sixteenBit)|\(s.keepMetadata)"
    }

    private func bytes(_ n: Int) -> String { ByteCountFormatter.string(fromByteCount: Int64(n), countStyle: .file) }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("导出").font(.title3.weight(.semibold))
            VStack(alignment: .leading, spacing: 10) {
                row("格式") {
                    Picker("格式", selection: $s.format) { ForEach(ExportFormat.allCases) { Text($0.title).tag($0) } }.labelsHidden()
                }
                if s.format.supports16Bit { row("") { Toggle("16 位色深", isOn: $s.sixteenBit) } }
                row("色彩空间") {
                    Picker("色彩空间", selection: $s.colorSpace) { ForEach(ExportColorSpace.allCases) { Text($0.title).tag($0) } }.labelsHidden()
                }
                row("尺寸") {
                    Slider(value: $s.scale, in: 0.1...1, step: 0.05) { Text("尺寸") }.labelsHidden()
                    Text("\(Int((s.scale * 100).rounded()))%").monospacedDigit().frame(width: 38, alignment: .trailing)
                }
                row("") {
                    ForEach([1.0, 0.75, 0.5, 0.25], id: \.self) { v in
                        Button("\(Int(v * 100))%") { s.scale = v }
                            .controlSize(.small).tint(abs(s.scale - v) < 0.001 ? Theme.accent : nil)
                    }
                }
                .padding(.bottom, 6)
                row("") { Toggle("保留拍摄信息（EXIF / GPS）", isOn: $s.keepMetadata) }
                row("批量导出后缀") { TextField("批量导出后缀", text: $s.suffix).labelsHidden().textFieldStyle(.roundedBorder) }
            }
            if let g = model.geo {
                let w = Int((Double(g.outputSize.width) * s.scale).rounded()), h = Int((Double(g.outputSize.height) * s.scale).rounded())
                VStack(alignment: .leading, spacing: 4) {
                    Text("\(w) × \(h) 像素" + (s.format.supportsQuality ? " · 压缩质量 \(Int((s.quality * 100).rounded()))" : ""))
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                    HStack(spacing: 6) {
                        if let n = estimate {
                            Text("预计 \(bytes(n))").font(.system(size: 13, weight: .semibold))
                            if let o = originalBytes, o > 0 {
                                Text("原文件 \(bytes(o)) 的 \(Int((Double(n) / Double(o) * 100).rounded()))%")
                                    .font(.system(size: 11)).foregroundStyle(.secondary)
                            }
                        } else if estimateFailed {
                            Text("无法估算文件大小")
                        } else {
                            ProgressView().controlSize(.small)
                            Text("正在计算文件大小…").font(.system(size: 11)).foregroundStyle(.secondary)
                        }
                    }
                    .frame(height: 18)
                }
            }
            HStack {
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Spacer()
                Button("导出全部 \(model.items.count) 张…") { exportAll() }.disabled(model.items.count < 2)
                Button("导出当前照片…") { exportOne() }.buttonStyle(.borderedProminent).keyboardShortcut(.defaultAction)
            }
        }
        .padding(20).frame(width: 420)
        .task(id: estimateKey) {
            // 拖滑块时不停地变，等停下来 0.3 秒再真的编码一次，得到的就是实际文件大小
            estimate = nil
            estimateFailed = false
            try? await Task.sleep(nanoseconds: 300_000_000)
            guard !Task.isCancelled, let src = model.source else { return }
            let p = model.params, cfg = s
            let n = await Task.detached(priority: .userInitiated) { (try? Exporter.encode(src, p, cfg))?.count }.value
            if !Task.isCancelled { estimate = n; estimateFailed = n == nil }
        }
    }

    /// 左边一列右对齐的标签，右边是控件。控件自己的标题隐藏起来，但仍要写上，旁白靠它朗读
    private func row<C: View>(_ label: String, @ViewBuilder _ content: () -> C) -> some View {
        HStack(spacing: 6) {
            Text(label).frame(width: 84, alignment: .trailing)
            content()
            Spacer(minLength: 0)
        }
    }

    private var originalBytes: Int? {
        guard let u = model.currentURL else { return nil }
        return (try? u.resourceValues(forKeys: [.fileSizeKey]))?.fileSize
    }

    private func exportOne() {
        guard let u = model.currentURL else { return }
        let p = NSSavePanel()
        p.nameFieldStringValue = u.deletingPathExtension().lastPathComponent + s.suffix + "." + s.format.ext
        p.canCreateDirectories = true
        guard p.runModal() == .OK, let out = p.url else { return }
        model.export(s, to: out)
        dismiss()
    }

    private func exportAll() {
        let p = NSOpenPanel()
        p.canChooseDirectories = true; p.canChooseFiles = false; p.canCreateDirectories = true
        p.message = "选择导出文件夹"; p.prompt = "导出到这里"
        guard p.runModal() == .OK, let dir = p.url else { return }
        model.exportAll(s, toFolder: dir)
        dismiss()
    }
}
