import SwiftUI

struct ContentView: View {
    var body: some View {
        ZStack {
            // 状态栏区域垫一层夜色底，WebView 分给页面内容；底部延伸到 Home Indicator，
            // 让网页里的 env(safe-area-inset-bottom) 生效。
            Color(UIColor { trait in
                trait.userInterfaceStyle == .dark
                    ? UIColor(red: 0.067, green: 0.067, blue: 0.067, alpha: 1)
                    : UIColor(red: 0.969, green: 0.957, blue: 0.973, alpha: 1)
            })
                .ignoresSafeArea()
            SakuraWebView()
                .ignoresSafeArea(.container, edges: .bottom)
                .ignoresSafeArea(.keyboard, edges: .bottom)
        }
    }
}
