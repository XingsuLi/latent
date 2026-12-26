import SwiftUI
import Observation

/// 旧系统兼容。最低支持 macOS 12；新系统才有的能力在这里集中分流，其余代码不用关心系统版本。
enum Compat {
    /// 当前系统的大版本。设了 LATENT_COMPAT=12 或 13 时假装运行在那个版本上，这样在新系统上也能走一遍旧系统的代码路径。
    static let system: Int = {
        let real = ProcessInfo.processInfo.operatingSystemVersion.majorVersion
        return min(real, ProcessInfo.processInfo.environment["LATENT_COMPAT"].flatMap(Int.init) ?? real)
    }()
}

// MARK: - 状态观察

/// AppModel 里会影响界面的属性都标上它（作用相当于 @Observable 宏，但那个宏要 macOS 14）。
/// macOS 14 起交给系统的 Observation：哪个视图读了哪个属性，就只在那个属性变化时刷新。
/// 更早的系统没有这套机制，改为任何属性变化都通知所有视图重新求值，慢一些但不会漏。
@propertyWrapper
struct Tracked<Value> {
    private var value: Value
    init(wrappedValue: Value) { value = wrappedValue }

    @available(*, unavailable, message: "只能用在 AppModel 的属性上")
    var wrappedValue: Value { get { fatalError() } set { fatalError() } }

    static subscript(_enclosingInstance model: AppModel, wrapped property: ReferenceWritableKeyPath<AppModel, Value>,
                     storage storage: ReferenceWritableKeyPath<AppModel, Self>) -> Value {
        get {
            model.changes.access(model, property)
            return model[keyPath: storage].value
        }
        set { model.changes.mutate(model, property) { model[keyPath: storage].value = newValue } }
    }
}

/// macOS 12、13 的实现
class ChangeTracker {
    func access<V>(_ model: AppModel, _ property: KeyPath<AppModel, V>) {}
    func mutate<V>(_ model: AppModel, _ property: KeyPath<AppModel, V>, _ change: () -> Void) {
        model.objectWillChange.send()
        change()
    }

    static func make() -> ChangeTracker {
        if #available(macOS 14, *), Compat.system >= 14 { return ObservationTracker() }
        return ChangeTracker()
    }
}

@available(macOS 14, *)
private final class ObservationTracker: ChangeTracker {
    private let registrar = ObservationRegistrar()
    override func access<V>(_ model: AppModel, _ property: KeyPath<AppModel, V>) { registrar.access(model, keyPath: property) }
    override func mutate<V>(_ model: AppModel, _ property: KeyPath<AppModel, V>, _ change: () -> Void) {
        registrar.withMutation(of: model, keyPath: property, change)
    }
}

@available(macOS 14, *)
extension AppModel: Observable {}

/// 鼠标在画布上的位置。每次移动都会变，单独放一个对象，免得在旧系统上带着整个界面一起刷新。
final class CursorPosition: ObservableObject {
    @Published var point: CGPoint?
}

// MARK: - 界面

extension View {
    @ViewBuilder
    func windowToolbarBackground(_ color: Color) -> some View {
        if #available(macOS 13, *), Compat.system >= 13 { toolbarBackground(color, for: .windowToolbar) } else { self }
    }

    /// 接收拖进来的文件，全部读到之后在主线程一次性回调
    func onFileDrop(isTargeted: Binding<Bool>? = nil, _ action: @escaping ([URL]) -> Void) -> some View {
        onDrop(of: [.fileURL], isTargeted: isTargeted) { providers in
            var urls = [URL?](repeating: nil, count: providers.count)
            let group = DispatchGroup()
            for (i, p) in providers.enumerated() {
                group.enter()
                _ = p.loadObject(ofClass: URL.self) { url, _ in
                    DispatchQueue.main.async { urls[i] = url; group.leave() }
                }
            }
            group.notify(queue: .main) { action(urls.compactMap { $0 }) }
            return true
        }
    }
}
