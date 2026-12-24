import SwiftUI
import AppKit

// MARK: 左侧栏：文件夹树

struct LibrarySidebar: View {
    @Environment(AppModel.self) private var model
    @State private var newName = ""

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Text("图库").font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary)
                Spacer()
                Button { model.refreshLibrary() } label: { Image(systemName: "arrow.clockwise") }
                    .help("重新读取文件夹内容")
                Button { model.addFolderPanel() } label: { Image(systemName: "plus") }
                    .help("添加文件夹到图库  ⇧⌘O")
            }
            .buttonStyle(.plain).font(.system(size: 12, weight: .medium)).foregroundStyle(.secondary)
            .padding(.horizontal, 14).padding(.top, 12).padding(.bottom, 8)

            if model.roots.isEmpty {
                VStack(spacing: 10) {
                    Hint("图库是空的。添加一个放照片的文件夹，它和里面的子文件夹就会出现在这里。")
                    Button("添加文件夹…") { model.addFolderPanel() }.controlSize(.small)
                }
                .padding(14)
                Spacer()
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 1) {
                        ForEach(model.roots, id: \.self) { FolderRow(url: $0, depth: 0) }
                    }
                    .padding(.horizontal, 8).padding(.bottom, 10)
                }
            }
        }
        .background(Theme.panel)
        .alert("新建文件夹", isPresented: Binding(get: { model.newFolderParent != nil },
                                                 set: { if !$0 { model.newFolderParent = nil } })) {
            TextField("名称", text: $newName)
            Button("创建") {
                if let p = model.newFolderParent { model.createSubfolder(named: newName, in: p) }
                newName = ""
            }
            Button("取消", role: .cancel) { newName = "" }
        } message: {
            Text("会在「\(model.newFolderParent?.lastPathComponent ?? "")」里新建一个子文件夹。")
        }
    }
}

/// 树里的一行，展开时递归画出子文件夹。子文件夹只在这一行可见时才去读磁盘。
struct FolderRow: View {
    @Environment(AppModel.self) private var model
    let url: URL
    let depth: Int
    @State private var dropTarget = false

    var body: some View {
        let kids = model.subfolders(of: url)
        let open = model.expanded.contains(url)
        let selected = model.currentFolder == url
        let count = model.photoCount(of: url)
        VStack(alignment: .leading, spacing: 1) {
            HStack(spacing: 5) {
                Button {
                    if open { model.expanded.remove(url) } else { model.expanded.insert(url) }
                } label: {
                    Image(systemName: "chevron.right").font(.system(size: 8, weight: .bold))
                        .rotationEffect(.degrees(open ? 90 : 0))
                        .frame(width: 14, height: 18).contentShape(Rectangle())
                }
                .buttonStyle(.plain).foregroundStyle(.tertiary).opacity(kids.isEmpty ? 0 : 1).disabled(kids.isEmpty)
                Image(systemName: selected ? "folder.fill" : "folder").font(.system(size: 12))
                    .foregroundStyle(selected ? Theme.accent : Color.secondary).frame(width: 17)
                Text(url.lastPathComponent).font(.system(size: 12, weight: depth == 0 ? .medium : .regular)).lineLimit(1)
                Spacer(minLength: 4)
                if count > 0 {
                    Text("\(count)").font(.system(size: 10).monospacedDigit()).foregroundStyle(.tertiary)
                }
            }
            .padding(.leading, CGFloat(depth) * 14 + 2).padding(.trailing, 8).padding(.vertical, 4)
            .background(RoundedRectangle(cornerRadius: 6)
                .fill(dropTarget ? Theme.accent.opacity(0.35) : (selected ? Color.white.opacity(0.09) : .clear)))
            .contentShape(Rectangle())
            .onTapGesture { model.openFolder(url) }
            .help(url.path)
            .dropDestination(for: URL.self) { urls, _ in
                model.move(urls, to: url); return true
            } isTargeted: { dropTarget = $0 }
            .contextMenu {
                Button("新建子文件夹…") { model.newFolderParent = url }
                Button("在访达中显示") { NSWorkspace.shared.activateFileViewerSelecting([url]) }
                if depth == 0 {
                    Divider()
                    Button("从图库移除（不删除文件）") { model.removeRoot(url) }
                }
            }
            if open {
                ForEach(kids, id: \.self) { FolderRow(url: $0, depth: depth + 1) }
            }
        }
    }
}

// MARK: 中间：当前文件夹的照片网格

struct LibraryGrid: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        VStack(spacing: 0) {
            if let f = model.currentFolder {
                HStack(spacing: 6) {
                    let path = crumbs(f)
                    ForEach(Array(path.enumerated()), id: \.element) { i, u in
                        if i > 0 { Image(systemName: "chevron.right").font(.system(size: 8, weight: .bold)).foregroundStyle(.tertiary) }
                        if i == path.count - 1 {
                            Text(u.lastPathComponent).font(.system(size: 14, weight: .semibold)).lineLimit(1)
                        } else {
                            Button(u.lastPathComponent) { model.openFolder(u) }
                                .buttonStyle(.plain).font(.system(size: 13)).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    Text("\(model.items.count) 张照片").font(.system(size: 11)).foregroundStyle(.tertiary).padding(.leading, 6)
                    Spacer()
                    Image(systemName: "square.grid.3x3").font(.system(size: 10)).foregroundStyle(.tertiary)
                    Slider(value: $model.thumbSize, in: 110...320).frame(width: 110).controlSize(.mini)
                    Image(systemName: "square.grid.2x2").font(.system(size: 12)).foregroundStyle(.tertiary)
                }
                .padding(.horizontal, 16).frame(height: 40)
                Rectangle().fill(Theme.line).frame(height: 1)
                if model.items.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "photo.on.rectangle").font(.system(size: 34, weight: .light)).foregroundStyle(.tertiary)
                        Text("这个文件夹里没有照片").foregroundStyle(.secondary)
                        Hint("在左边选一个子文件夹，或者把照片拖进窗口。")
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollViewReader { proxy in
                        ScrollView {
                            LazyVGrid(columns: [GridItem(.adaptive(minimum: model.thumbSize, maximum: model.thumbSize * 1.35), spacing: 6)], spacing: 10) {
                                ForEach(model.items, id: \.self) { PhotoCell(url: $0).id($0) }
                            }
                            .padding(12)
                        }
                        .onAppear { if let c = model.currentURL { proxy.scrollTo(c, anchor: .center) } }   // 回到图库时停在刚才那张
                    }
                }
            } else {
                EmptyState().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Theme.bg)
    }

    /// 从图库根文件夹到当前文件夹的路径，用作可点击的面包屑
    private func crumbs(_ f: URL) -> [URL] {
        guard let r = model.root(of: f) else { return [f] }
        var out = [f], u = f
        while u.path != r.path, u.path.count > 1 {
            u = AppModel.dir(u.deletingLastPathComponent())
            out.insert(u, at: 0)
        }
        return out
    }
}

/// 一个格子：方形的位置里按照片的真实比例完整显示，横图上下留白、竖图左右留白，不裁切
struct PhotoCell: View {
    @Environment(AppModel.self) private var model
    let url: URL
    @State private var hover = false

    var body: some View {
        let selected = url == model.currentURL
        VStack(spacing: 4) {
            ZStack {
                RoundedRectangle(cornerRadius: 6).fill(Color.white.opacity(selected ? 0.09 : (hover ? 0.06 : 0)))
                if let t = model.thumbnails[url] {
                    Image(nsImage: t).resizable().aspectRatio(contentMode: .fit)
                        .overlay(alignment: .bottomTrailing) {
                            if EditStore.has(url) {
                                Image(systemName: "slider.horizontal.3").font(.system(size: 9, weight: .bold))
                                    .padding(5).background(Circle().fill(.black.opacity(0.62))).padding(5)
                                    .help("这张照片有编辑记录")
                            }
                        }
                        .overlay { if selected { Rectangle().strokeBorder(Theme.accent, lineWidth: 2) } }
                        .shadow(color: .black.opacity(0.5), radius: 3, y: 1)
                        .padding(8)
                } else {
                    RoundedRectangle(cornerRadius: 3).fill(Color.white.opacity(0.05)).aspectRatio(1.5, contentMode: .fit).padding(8)
                }
            }
            .aspectRatio(1, contentMode: .fit)
            Text(url.lastPathComponent).font(.system(size: 10))
                .foregroundStyle(selected ? Color.primary : Color.secondary).lineLimit(1).truncationMode(.middle)
                .padding(.horizontal, 6)
        }
        .contentShape(Rectangle())
        .onTapGesture { model.select(url) }
        .onHover { hover = $0; model.hover(url, $0) }
        .onAppear { model.loadThumbnail(url); model.cellVisible(url, true) }
        .onDisappear { model.cellVisible(url, false) }
        .draggable(url)
        .contextMenu { PhotoMenu(url: url) }
    }
}

/// 网格和胶片条共用的右键菜单
struct PhotoMenu: View {
    @Environment(AppModel.self) private var model
    let url: URL

    var body: some View {
        Button("编辑") { model.select(url) }
        Button("粘贴调整") { model.pasteEdits(to: url) }.disabled(model.clipboard == nil)
        Divider()
        Button("在访达中显示") { NSWorkspace.shared.activateFileViewerSelecting([url]) }
        Button("移动到…") { model.movePanel(url) }
        Button("移到废纸篓") { model.trash(url) }
    }
}
