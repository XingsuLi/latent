import SwiftUI

/// 整个界面的配色：近乎纯黑的底，面板只比底亮一点点，照片是唯一的亮色来源
enum Theme {
    static let accent = Color(red: 1.0, green: 0.33, blue: 0.37)
    static let bg = Color(white: 0.07)        // 画布与图库网格
    static let panel = Color(white: 0.105)    // 左右面板
    static let rail = Color(white: 0.085)     // 工具栏、胶片条
    static let line = Color.white.opacity(0.07)
}
