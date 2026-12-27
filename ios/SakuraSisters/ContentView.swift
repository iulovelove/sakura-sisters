import SwiftUI

struct ContentView: View {
    var body: some View {
        ZStack {
            // 状态栏区域垫一层夜色底，WebView 分给页面内容；底部延伸到 Home Indicator，
            // 让网页里的 env(safe-area-inset-bottom) 生效。
            Color(red: 0.067, green: 0.067, blue: 0.067)
                .ignoresSafeArea()
            SakuraWebView()
                .ignoresSafeArea(.container, edges: .bottom)
                .ignoresSafeArea(.keyboard, edges: .bottom)
        }
        .preferredColorScheme(.dark)
    }
}
