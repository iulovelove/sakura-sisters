import SwiftUI
import UIKit
import WebKit
import ObjectiveC.runtime

/// 原生壳：本地加载打包进 App 的 public/iphone/app.html，接口与 SSE 走 NativeBridge。
struct SakuraWebView: UIViewRepresentable {
    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> WKWebView {
        let controller = WKUserContentController()
        let seed = StorageBridge.shared.seedJSON()
        let userScript = WKUserScript(
            source: "window.__SAKURA_STORAGE_SEED__ = \(seed);",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        controller.addUserScript(userScript)

        let bridge = NativeBridge()
        context.coordinator.bridge = bridge
        controller.add(bridge, name: "sakura")

        let config = WKWebViewConfiguration()
        config.userContentController = controller
        config.allowsInlineMediaPlayback = true
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        let mediaHandler = MediaSchemeHandler()
        context.coordinator.mediaHandler = mediaHandler
        config.setURLSchemeHandler(mediaHandler, forURLScheme: "sakura-media")

        let webView = WKWebView(frame: .zero, configuration: config)
        _ = KeyboardAccessoryHider.install
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.keyboardDismissMode = .interactive
        // 页面内部自己滚动（home-scroll / message-list）；禁用外层 WKWebView 滚动，
        // 避免 iOS 在键盘弹出时自动滚动/偏移整页，导致输入框跑到顶部、页面错位。
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.bounces = false
        webView.scrollView.alwaysBounceVertical = false
        webView.scrollView.showsVerticalScrollIndicator = false
        webView.isOpaque = false
        let background = UIColor { trait in
            trait.userInterfaceStyle == .dark
                ? UIColor(red: 0.067, green: 0.067, blue: 0.067, alpha: 1)
                : UIColor(red: 0.969, green: 0.957, blue: 0.973, alpha: 1)
        }
        webView.backgroundColor = background
        webView.scrollView.backgroundColor = background
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = false
        bridge.attach(webView: webView)
        context.coordinator.webView = webView
        CookieBridge.shared.syncWebCookie()

        if let webDir = Bundle.main.resourceURL?.appendingPathComponent("Web"),
           let appHTML = Bundle.main.url(forResource: "app", withExtension: "html", subdirectory: "Web") {
            webView.loadFileURL(appHTML, allowingReadAccessTo: webDir)
        } else {
            let html = """
            <html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
            <body style="margin:0;background:#111;color:#fff;font-family:-apple-system;display:flex;align-items:center;justify-content:center;height:100vh;text-align:center;padding:24px;box-sizing:border-box">
            <div><h2>樱璃小筑</h2><p style="color:#b5b3bb">页面资源没有打包进 App，请重新构建安装包。</p></div>
            </body></html>
            """
            webView.loadHTMLString(html, baseURL: nil)
        }

        context.coordinator.observeKeyboard()
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        weak var webView: WKWebView?
        var bridge: NativeBridge?
        var mediaHandler: MediaSchemeHandler?
        private var keyboardObservers: [NSObjectProtocol] = []
        private var lastInset: CGFloat = -1

        func observeKeyboard() {
            let center = NotificationCenter.default
            let names: [Notification.Name] = [
                UIResponder.keyboardWillChangeFrameNotification,
                UIResponder.keyboardDidChangeFrameNotification,
                UIResponder.keyboardWillHideNotification
            ]
            for name in names {
                let token = center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                    self?.handleKeyboard(note)
                }
                keyboardObservers.append(token)
            }
        }

        /// 把键盘占住的高度告诉网页（原型用 --keyboard-inset 把输入区顶到键盘上方）。
        private func handleKeyboard(_ note: Notification) {
            guard let webView = webView, let window = webView.window else { return }
            var inset: CGFloat = 0
            if note.name != UIResponder.keyboardWillHideNotification,
               let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect {
                let keyboardFrame = window.convert(frame, from: nil)
                let webFrame = webView.convert(webView.bounds, to: window)
                let overlap = max(0, webFrame.maxY - keyboardFrame.minY)
                inset = max(0, overlap - webView.safeAreaInsets.bottom)
            }
            webView.scrollView.contentInset = .zero
            webView.scrollView.scrollIndicatorInsets = .zero
            webView.scrollView.setContentOffset(.zero, animated: false)
            if abs(inset - lastInset) < 0.5 { return }
            lastInset = inset
            let js = "if (window.__iphoneApp && window.__iphoneApp.setKeyboardInset) { window.__iphoneApp.setKeyboardInset(\(Int(inset.rounded()))); }"
            webView.evaluateJavaScript(js, completionHandler: nil)
        }

        deinit {
            for token in keyboardObservers {
                NotificationCenter.default.removeObserver(token)
            }
        }

        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                     for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let url = navigationAction.request.url {
                let target = url.scheme == "sakura-media"
                    ? URL(string: url.absoluteString.replacingOccurrences(of: "sakura-media://", with: "https://"))
                    : url
                if let target = target, let scheme = target.scheme,
                   scheme == "https" || scheme == "http" {
                    UIApplication.shared.open(target, options: [:], completionHandler: nil)
                }
            }
            return nil
        }
    }
}

/// 去掉 WKWebView 键盘上方的 ↑ ↓ ✓ 表单辅助条（仅替换 WKContentView 自身实现）。
private enum KeyboardAccessoryHider {
    static let install: Void = {
        guard let cls = NSClassFromString("WKContentView") else { return }
        let selector = NSSelectorFromString("inputAccessoryView")
        var count: UInt32 = 0
        guard let methods = class_copyMethodList(cls, &count) else { return }
        defer { free(methods) }
        let block: @convention(block) (AnyObject) -> UIView? = { _ in nil }
        let imp = imp_implementationWithBlock(block)
        for i in 0..<Int(count) {
            let method = methods[i]
            if method_getName(method) == selector {
                method_setImplementation(method, imp)
                break
            }
        }
    }()
}
