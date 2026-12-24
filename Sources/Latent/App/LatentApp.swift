import SwiftUI
import AppKit

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        // 自动化测试入口：Latent --open <路径> --script "tool crop; drag 0,0,0.2,0.2; ..."
        let a = CommandLine.arguments
        if !a.contains("--script") { NSApp.activate(ignoringOtherApps: true) }   // 跑测试脚本时不抢焦点
        AppModel.shared.watchSystem()
        AppModel.shared.restoreLibrary()
        DispatchQueue.global(qos: .background).async { ThumbCache.prune() }
        // Esc 不管焦点在哪个控件上都交给画布处理（退出当前工具 / 返回图库）；输入框和弹窗除外
        NSEvent.addLocalMonitorForEvents(matching: .keyDown) { e in
            guard e.keyCode == 53, e.modifierFlags.intersection([.command, .control, .option]).isEmpty,
                  let w = e.window, w.attachedSheet == nil, let c = AppModel.shared.canvas, c.window === w,
                  w.firstResponder !== c, !(w.firstResponder is NSText) else { return e }
            c.keyDown(with: e)
            return nil
        }
        if let i = a.firstIndex(of: "--open"), a.count > i + 1 {
            AppModel.shared.open(urls: [URL(fileURLWithPath: a[i + 1])])
        }
        if let i = a.firstIndex(of: "--script"), a.count > i + 1 {
            var delay = 1.2
            for c in a[i + 1].split(separator: ";") {
                let cmd = c.trimmingCharacters(in: .whitespaces)
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) { self.exec(cmd) }
                delay += 0.35
            }
        }
    }

    private func exec(_ line: String) {
        let m = AppModel.shared
        let parts = line.split(separator: " ").map(String.init)
        guard let cmd = parts.first else { return }
        let arg = parts.count > 1 ? parts[1] : ""
        let nums = arg.split(separator: ",").compactMap { Double($0) }
        var pts: [CGPoint] = []
        for k in stride(from: 0, to: nums.count - 1, by: 2) { pts.append(CGPoint(x: nums[k], y: nums[k + 1])) }
        switch cmd {
        case "tool": m.tool = Tool(rawValue: arg) ?? .adjust
        case "mask": if let k = MaskKind(rawValue: arg) { m.addMask(k) }
        case "hold": if nums.count >= 3 { (m.canvas as? CanvasNSView)?.simulateHold(CGPoint(x: nums[0], y: nums[1]), seconds: nums[2]) }
        case "preview": m.preview = PreviewMode(rawValue: arg) ?? .normal
        case "clip": m.clipWarning = true
        case "zoom": m.setZoom(percent: nums.first.map { CGFloat($0) })
        case "grid": m.browsing = true
        case "photo": if let i = Int(arg), m.items.indices.contains(i) { m.select(m.items[i]) }
        case "pane": m.sidePane = SidePane(rawValue: arg) ?? .tools
        case "expandall": for r in m.roots { m.expanded.insert(r); for k in m.subfolders(of: r) { m.expanded.insert(k) } }
        case "folder": m.openFolder(URL(fileURLWithPath: arg))
        case "moveto": if let u = m.items.first { m.move([u], to: URL(fileURLWithPath: arg)) }
        case "newfolder": if let f = m.currentFolder { m.createSubfolder(named: arg, in: f) }
        case "drag": (m.canvas as? CanvasNSView)?.simulateDrag(pts)
        case "hover": if let i = Int(arg), m.items.indices.contains(i) { m.hover(m.items[i], true) }
        case "cropfree": m.cropFree = true
        case "maskexp": if let k = m.selectedMaskIndex, let v = nums.first { m.params.masks[k].adj.exposure = v; m.commit("蒙版：曝光") }
        case "straighten":
            if let v = nums.first, let s = m.source?.fullSize {
                m.params.geometry.straighten = v; m.params.geometry.constrainCrop(s); m.commit("拉直")
            }
        case "exposure": if let v = nums.first { m.params.light.exposure = v; m.commit("曝光") }
        case "wdrag":
            // 向窗口投递真实的鼠标事件（窗口坐标，左上角为原点），用来测试 SwiftUI 控件
            guard pts.count >= 2, let w = NSApp.windows.first(where: { $0.isVisible && $0.canBecomeMain }) else { break }
            let h = w.frame.height
            func post(_ t: NSEvent.EventType, _ p: CGPoint, _ dt: Double) {
                DispatchQueue.main.asyncAfter(deadline: .now() + dt) {
                    if let e = NSEvent.mouseEvent(with: t, location: NSPoint(x: p.x, y: h - p.y), modifierFlags: [],
                                                  timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: w.windowNumber,
                                                  context: nil, eventNumber: 0, clickCount: 1, pressure: 1) {
                        w.sendEvent(e)
                    }
                }
            }
            post(.leftMouseDown, pts[0], 0)
            for k in 1...6 {
                let t = CGFloat(k) / 6
                post(.leftMouseDragged, CGPoint(x: pts[0].x + (pts[1].x - pts[0].x) * t, y: pts[0].y + (pts[1].y - pts[0].y) * t), 0.03 * Double(k))
            }
            post(.leftMouseUp, pts[1], 0.25)
        case "sheet": m.showExport = true
        case "undo": m.undo()
        case "reset": m.resetAll()
        default: NSLog("未知测试命令: \(line)")
        }
    }

    func application(_ application: NSApplication, open urls: [URL]) { AppModel.shared.open(urls: urls) }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        AppModel.shared.persist() ? .terminateNow : .terminateCancel
    }
}

struct LatentApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    private let m = AppModel.shared

    var body: some Scene {
        Window("Latent", id: "main") {
            ContentView()
                .environment(m)
                .tint(Theme.accent)
                .preferredColorScheme(.dark)
        }
        .defaultSize(width: 1440, height: 900)
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("打开…") { m.openPanel() }.keyboardShortcut("o")
                Button("添加文件夹到图库…") { m.addFolderPanel() }.keyboardShortcut("o", modifiers: [.command, .shift])
                Button("导出…") { if m.source != nil { m.showExport = true } }.keyboardShortcut("e")
            }
            CommandGroup(replacing: .undoRedo) {
                Button("撤销") { m.undo() }.keyboardShortcut("z")
                Button("重做") { m.redo() }.keyboardShortcut("z", modifiers: [.command, .shift])
            }
            CommandGroup(after: .pasteboard) {
                Divider()
                Button("复制调整") { m.copyEdits() }.keyboardShortcut("c", modifiers: [.command, .shift])
                Button("粘贴调整") { m.pasteEdits() }.keyboardShortcut("v", modifiers: [.command, .shift])
                Button("全部重置") { m.resetAll() }.keyboardShortcut("r", modifiers: [.command, .shift])
            }
            CommandMenu("画面") {
                Button("图库 / 编辑") { m.toggleLibrary() }.keyboardShortcut("l")
                Divider()
                Button("适应窗口") { m.setZoom(percent: nil) }.keyboardShortcut("0")
                Button("100%") { m.setZoom(percent: 100) }.keyboardShortcut("1")
                Button("200%") { m.setZoom(percent: 200) }.keyboardShortcut("2")
                Button("放大") { m.zoom(by: 1.3, at: mid) }.keyboardShortcut("=")
                Button("缩小") { m.zoom(by: 1 / 1.3, at: mid) }.keyboardShortcut("-")
                Divider()
                Button("溢出警告") { m.clipWarning.toggle() }.keyboardShortcut("j")
                Menu("预览模式") {
                    ForEach(PreviewMode.allCases) { mode in Button(mode.title) { m.preview = mode } }
                }
                Divider()
                Button("上一张") { m.selectNeighbor(-1) }.keyboardShortcut("[")
                Button("下一张") { m.selectNeighbor(1) }.keyboardShortcut("]")
            }
            CommandMenu("工具") {
                ForEach(Array(Tool.allCases.enumerated()), id: \.element) { i, t in
                    Button(t.title) { m.tool = t }
                        .keyboardShortcut(KeyEquivalent(Character("\(i + 1)")), modifiers: [.command, .option])
                }
            }
        }
    }

    private var mid: CGPoint { CGPoint(x: m.viewSize.width / 2, y: m.viewSize.height / 2) }
}
