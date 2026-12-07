import SwiftUI
import AppKit

/// 调整滑块。支持：拖动、单击跳转、靠近默认值时吸附、双击复位、按住 ⌥ 拖动为精细模式（灵敏度约 1/7）、
/// 点击右上角的数值直接键入。
struct AdjSlider: View {
    let title: String
    @Binding var value: Double
    var range: ClosedRange<Double> = -1...1
    var def: Double = 0
    var scale: Double = 100
    var digits: Int = 0
    var gradient: [Color]? = nil
    var suffix = ""
    /// 吸附到默认值的范围，占整个量程的比例；0 = 不吸附
    var snap: Double = 0.012
    var onEnd: () -> Void = {}

    @State private var startValue: Double?
    @State private var draft: String?          // 非 nil 时正在键入数值
    @FocusState private var typing: Bool

    private var span: Double { range.upperBound - range.lowerBound }

    private var text: String {
        let v = value * scale
        var s = String(format: "%.\(digits)f", v)
        if s.hasPrefix("-") && Double(s) == 0 { s.removeFirst() }
        if range.lowerBound < 0 && v > 0 && Double(s) != 0 { s = "+" + s }
        return s + suffix
    }

    var body: some View {
        VStack(spacing: 3) {
            HStack {
                Text(title).font(.system(size: 11)).foregroundStyle(.secondary)
                Spacer()
                if draft != nil {
                    TextField("", text: Binding(get: { draft ?? "" }, set: { draft = $0 }))
                        .textFieldStyle(.plain).font(.system(size: 11).monospacedDigit())
                        .multilineTextAlignment(.trailing)
                        .padding(.horizontal, 4).padding(.vertical, 1)
                        .background(RoundedRectangle(cornerRadius: 3).fill(Color.white.opacity(0.12)))
                        .frame(width: 58)
                        .focused($typing)
                        .onSubmit { commitDraft() }
                        .onExitCommand { draft = nil; AppModel.shared.focusCanvas() }
                        .onChange(of: typing) { was, on in if was && !on { commitDraft() } }
                        .onDisappear { commitDraft() }             // 没按回车就切走了，也算数
                } else {
                    Text(text).font(.system(size: 11).monospacedDigit())
                        .foregroundStyle(value == def ? Color.secondary : Color.primary)
                        .contentShape(Rectangle())
                        .onTapGesture {
                            draft = String(format: "%.\(digits)f", value * scale)
                            DispatchQueue.main.async { typing = true }   // 输入框出现之后才能拿到焦点
                        }
                        .help("点击输入数值")
                }
            }
            GeometryReader { geo in track(geo.size.width) }.frame(height: 14)
        }
    }

    /// 键入的内容可以带正负号、单位或 %；解析不了就当作取消。
    private func commitDraft() {
        guard let d = draft else { return }
        draft = nil
        defer { AppModel.shared.focusCanvas() }      // 把键盘焦点还给画布，单键快捷键才继续有效
        let cleaned = d.replacingOccurrences(of: "，", with: ".").replacingOccurrences(of: ",", with: ".")
            .replacingOccurrences(of: "−", with: "-").filter { "0123456789.-".contains($0) }
        guard let n = Double(cleaned) else { return }
        let v = min(max(n / scale, range.lowerBound), range.upperBound)
        if v != value { value = v; onEnd() }
    }

    private func track(_ w: CGFloat) -> some View {
        let knob: CGFloat = 12
        let usable = max(w - knob, 1)
        let frac = CGFloat((value - range.lowerBound) / span)
        let dfrac = CGFloat((def - range.lowerBound) / span)
        return ZStack(alignment: .leading) {
            Group {
                if let g = gradient {
                    Capsule().fill(LinearGradient(colors: g, startPoint: .leading, endPoint: .trailing)).opacity(0.8)
                } else {
                    Capsule().fill(Color.white.opacity(0.13))
                }
            }
            .frame(height: 3).padding(.horizontal, knob / 2)
            if gradient == nil {
                Capsule().fill(Theme.accent)
                    .frame(width: abs(frac - dfrac) * usable, height: 3)
                    .offset(x: knob / 2 + min(frac, dfrac) * usable)
            }
            Circle().fill(Color.white)
                .shadow(color: .black.opacity(0.45), radius: 1, y: 0.5)
                .frame(width: knob, height: knob)
                .offset(x: frac * usable)
        }
        .frame(height: 14)
        .contentShape(Rectangle())
        .gesture(DragGesture(minimumDistance: 0)
            .onChanged { g in
                let fine = NSEvent.modifierFlags.contains(.option)
                if startValue == nil { startValue = value }
                var v: Double
                if fine {
                    v = (startValue ?? value) + Double(g.translation.width / usable) * span * 0.15
                } else {
                    v = range.lowerBound + Double(min(max((g.location.x - knob / 2) / usable, 0), 1)) * span
                    if abs(v - def) < span * snap { v = def }
                }
                value = min(max(v, range.lowerBound), range.upperBound)
            }
            .onEnded { _ in startValue = nil; onEnd() })
        .simultaneousGesture(TapGesture(count: 2).onEnded { value = def; onEnd() })
    }
}

/// 绑定到 EditParameters 某个字段的滑块，松手时自动记入历史
struct PSlider: View {
    @Environment(AppModel.self) private var model
    let title: String
    let kp: WritableKeyPath<EditParameters, Double>
    var range: ClosedRange<Double> = -1...1
    var def: Double = 0
    var scale: Double = 100
    var digits: Int = 0
    var gradient: [Color]? = nil
    var suffix = ""

    init(_ title: String, _ kp: WritableKeyPath<EditParameters, Double>, _ range: ClosedRange<Double> = -1...1,
         def: Double = 0, scale: Double = 100, digits: Int = 0, gradient: [Color]? = nil, suffix: String = "") {
        self.title = title; self.kp = kp; self.range = range; self.def = def
        self.scale = scale; self.digits = digits; self.gradient = gradient; self.suffix = suffix
    }

    var body: some View {
        AdjSlider(title: title,
                  value: Binding(get: { model.params[keyPath: kp] }, set: { model.params[keyPath: kp] = $0 }),
                  range: range, def: def, scale: scale, digits: digits, gradient: gradient, suffix: suffix,
                  onEnd: { model.commit(title) })
    }
}

/// 可折叠的面板分区。被修改过时标题旁出现小圆点和"重置"。
struct PanelSection<Content: View>: View {
    let title: String
    var modified: Bool
    var onReset: (() -> Void)?
    let content: Content
    @AppStorage private var open: Bool

    init(_ title: String, modified: Bool = false, onReset: (() -> Void)? = nil, @ViewBuilder content: () -> Content) {
        self.title = title; self.modified = modified; self.onReset = onReset
        self.content = content()
        _open = AppStorage(wrappedValue: true, "section.open.\(title)")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Button { open.toggle() } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "chevron.right").font(.system(size: 9, weight: .bold))
                            .rotationEffect(.degrees(open ? 90 : 0)).foregroundStyle(.secondary)
                        Text(title).font(.system(size: 12, weight: .semibold))
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if modified { Circle().fill(Theme.accent).frame(width: 5, height: 5) }
                Spacer()
                if modified, let r = onReset {
                    Button("重置", action: r).buttonStyle(.plain).font(.system(size: 10)).foregroundStyle(.secondary)
                }
            }
            .padding(.vertical, 10)
            if open {
                VStack(alignment: .leading, spacing: 9) { content }.padding(.bottom, 12)
            }
        }
        .padding(.horizontal, 14)
        .overlay(alignment: .bottom) { Rectangle().fill(Color.white.opacity(0.07)).frame(height: 1) }
    }
}

struct Hint: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View {
        Text(text).font(.system(size: 10)).foregroundStyle(.tertiary).fixedSize(horizontal: false, vertical: true)
    }
}

let bandColors: [Color] = [.red, .orange, .yellow, .green, .cyan, .blue, .purple, .pink]
let bandNames = ["红", "橙", "黄", "绿", "青", "蓝", "紫", "洋红"]
