import Foundation
import WebKit
import UIKit

/// 群聊本地记录等小数据的原生持久化（网页在 WKWebView 里没有可靠的 localStorage 时使用）。
final class StorageBridge {
    static let shared = StorageBridge()
    private let defaults = UserDefaults.standard
    private let prefix = "sakura.storage."
    private let allowedKeys: Set<String> = ["sakura.iphone.group.v1", "sakura.iphone.sessions"]

    func seedJSON() -> String {
        var seed: [String: String] = [:]
        for key in allowedKeys {
            if let value = defaults.string(forKey: prefix + key) { seed[key] = value }
        }
        if let data = try? JSONSerialization.data(withJSONObject: seed, options: []),
           let text = String(data: data, encoding: .utf8) {
            return text
        }
        return "{}"
    }

    func set(_ key: String, _ value: String?) {
        guard allowedKeys.contains(key) else { return }
        if let value = value {
            defaults.set(value, forKey: prefix + key)
        } else {
            defaults.removeObject(forKey: prefix + key)
        }
    }
}

/// 会话 Cookie：只保存 sisters_session 的值（不保存登录密码）。
final class CookieBridge {
    static let shared = CookieBridge()
    private let defaults = UserDefaults.standard
    private let key = "sakura.session.cookie"

    var cookieHeader: String? {
        guard let token = defaults.string(forKey: key), !token.isEmpty else { return nil }
        return "sisters_session=\(token)"
    }

    func update(from response: HTTPURLResponse) {
        var setCookies: [String] = []
        for (rawKey, rawValue) in response.allHeaderFields {
            if String(describing: rawKey).lowercased() == "set-cookie", let value = rawValue as? String {
                setCookies.append(value)
            }
        }
        for header in setCookies {
            guard let range = header.range(of: "sisters_session=") else { continue }
            let rest = header[range.upperBound...]
            let value = String(rest.prefix { $0 != ";" }).trimmingCharacters(in: .whitespacesAndNewlines)
            let lower = header.lowercased()
            if value.isEmpty || lower.contains("max-age=0") {
                defaults.removeObject(forKey: key)
            } else {
                defaults.set(value, forKey: key)
            }
        }
        syncWebCookie()
    }

    func clear() {
        defaults.removeObject(forKey: key)
        syncWebCookie()
    }

    /// 把登录 Cookie 同步到 WKWebView 的 Cookie Store，让页面里的
    /// <img>/<audio>/<video> 直接请求同域媒体接口时也能带上登录态。
    func syncWebCookie() {
        guard let token = defaults.string(forKey: key), !token.isEmpty else {
            DispatchQueue.main.async {
                let store = WKWebsiteDataStore.default().httpCookieStore
                store.getAllCookies { cookies in
                    for cookie in cookies where cookie.name == "sisters_session" &&
                        cookie.domain.contains("sisters.sssuper.xyz") {
                        store.delete(cookie, completionHandler: nil)
                    }
                }
            }
            return
        }
        var props: [HTTPCookiePropertyKey: Any] = [
            .name: "sisters_session",
            .value: token,
            .domain: "sisters.sssuper.xyz",
            .path: "/",
            .secure: "TRUE"
        ]
        props[HTTPCookiePropertyKey(rawValue: "SameSite")] = "None"
        guard let cookie = HTTPCookie(properties: props) else { return }
        DispatchQueue.main.async {
            WKWebsiteDataStore.default().httpCookieStore.setCookie(cookie, completionHandler: nil)
        }
    }
}

/// 网页 ↔ 原生桥：网页通过 window.webkit.messageHandlers.sakura 发 {type:'http'|'sse'|'sseClose'|'storage'}，
/// 原生用 URLSession 代发（带 Cookie、不受 CORS/本地文件限制），SSE 逐帧回传给网页。
final class NativeBridge: NSObject, WKScriptMessageHandler {
    private weak var webView: WKWebView?
    private let streamsLock = NSLock()
    private var streams: [Int: SSEStream] = [:]

    func attach(webView: WKWebView) {
        self.webView = webView
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        switch type {
        case "http":
            handleHTTP(body)
        case "sse":
            handleSSE(body)
        case "sseClose":
            if let id = body["id"] as? Int { closeStream(id) }
        case "storage":
            if let key = body["key"] as? String { StorageBridge.shared.set(key, body["value"] as? String) }
        case "saveMedia":
            if let url = body["url"] as? String {
                saveMedia(url: url, name: (body["name"] as? String) ?? "image")
            }
        default:
            break
        }
    }

    private func saveMedia(url: String, name: String) {
        let remote = url.hasPrefix("sakura-media://")
            ? url.replacingOccurrences(of: "sakura-media://", with: "https://")
            : url
        guard let target = URL(string: remote), let scheme = target.scheme,
              scheme == "https" || scheme == "http" else { return }
        var request = URLRequest(url: target)
        request.timeoutInterval = 120
        if let cookie = CookieBridge.shared.cookieHeader {
            request.setValue(cookie, forHTTPHeaderField: "Cookie")
        }
        request.setValue("SakuraSisters-iOS/1.0", forHTTPHeaderField: "User-Agent")
        let safeName = name.replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: ":", with: "_")
        URLSession.shared.dataTask(with: request) { data, response, error in
            guard error == nil, let data = data, !data.isEmpty else { return }
            let ext: String
            let mime = (response as? HTTPURLResponse)?.mimeType ?? ""
            if mime.contains("png") { ext = "png" }
            else if mime.contains("gif") { ext = "gif" }
            else if mime.contains("webp") { ext = "webp" }
            else { ext = "jpg" }
            let base = safeName.isEmpty ? "sakura-\(UUID().uuidString)" : safeName
            let dir = FileManager.default.temporaryDirectory
            let file = base.contains(".") ? dir.appendingPathComponent(base)
                : dir.appendingPathComponent(base).appendingPathExtension(ext)
            do { try data.write(to: file, options: .atomic) } catch { return }
            DispatchQueue.main.async {
                guard let host = Self.topViewController() else { return }
                let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
                if let pop = sheet.popoverPresentationController {
                    pop.sourceView = host.view
                    pop.sourceRect = CGRect(x: host.view.bounds.midX, y: host.view.bounds.maxY, width: 1, height: 1)
                }
                host.present(sheet, animated: true)
            }
        }.resume()
    }

    private static func topViewController() -> UIViewController? {
        let window = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap { $0.windows }
            .first { $0.isKeyWindow }
        var top = window?.rootViewController
        while let presented = top?.presentedViewController { top = presented }
        return top
    }

    private func makeRequest(path: String, method: String, body: String?, accept: String, timeout: TimeInterval) -> URLRequest? {
        guard let url = URL(string: "https://sisters.sssuper.xyz" + path) else { return nil }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = timeout
        request.cachePolicy = .reloadIgnoringLocalCacheData
        if let body = body {
            request.httpBody = body.data(using: .utf8)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        request.setValue(accept, forHTTPHeaderField: "Accept")
        request.setValue("SakuraSisters-iOS/1.0", forHTTPHeaderField: "User-Agent")
        if let cookie = CookieBridge.shared.cookieHeader {
            request.setValue(cookie, forHTTPHeaderField: "Cookie")
        }
        return request
    }

    private func handleHTTP(_ body: [String: Any]) {
        guard let id = body["id"] as? Int,
              let method = body["method"] as? String,
              let path = body["path"] as? String,
              let request = makeRequest(path: path, method: method, body: body["body"] as? String, accept: "application/json", timeout: 60) else {
            if let id = body["id"] as? Int { evaluate(jsCall("__sakuraNativeResolve", [id, 0, "", "bad request"])) }
            return
        }
        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            guard let self = self else { return }
            var status = 0
            if let http = response as? HTTPURLResponse {
                status = http.statusCode
                CookieBridge.shared.update(from: http)
            }
            let text = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            var err = ""
            if let error = error {
                err = error.localizedDescription
            } else if status == 0 {
                err = "no response"
            }
            self.evaluate(self.jsCall("__sakuraNativeResolve", [id, status, text, err]))
        }.resume()
    }

    private func handleSSE(_ body: [String: Any]) {
        guard let id = body["id"] as? Int,
              let path = body["path"] as? String,
              let request = makeRequest(path: path, method: "POST", body: (body["body"] as? String) ?? "{}", accept: "text/event-stream", timeout: 900) else {
            if let id = body["id"] as? Int { evaluate(jsCall("__sakuraNativeSSEEnd", [id, "bad request"])) }
            return
        }
        let stream = SSEStream(id: id, bridge: self)
        streamsLock.lock()
        streams[id] = stream
        streamsLock.unlock()
        stream.start(request)
    }

    private func closeStream(_ id: Int) {
        streamsLock.lock()
        let stream = streams[id]
        streams[id] = nil
        streamsLock.unlock()
        stream?.cancel()
    }

    fileprivate func removeStream(_ id: Int) {
        streamsLock.lock()
        streams[id] = nil
        streamsLock.unlock()
    }

    fileprivate func emitSSE(id: Int, event: String, data: String) {
        evaluate(jsCall("__sakuraNativeSSE", [id, event, data]))
    }

    fileprivate func emitSSEHttpError(id: Int, status: Int, body: String) {
        evaluate(jsCall("__sakuraNativeSSEHttpError", [id, status, body]))
    }

    fileprivate func streamEnded(id: Int, error: String) {
        removeStream(id)
        evaluate(jsCall("__sakuraNativeSSEEnd", [id, error]))
    }

    private func evaluate(_ javascript: String) {
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(javascript, completionHandler: nil)
        }
    }

    private func jsCall(_ function: String, _ args: [Any]) -> String {
        guard JSONSerialization.isValidJSONObject(args),
              let data = try? JSONSerialization.data(withJSONObject: args, options: []),
              let array = String(data: data, encoding: .utf8) else {
            return ""
        }
        let inner = String(array.dropFirst().dropLast())
        return "if (typeof window.\(function) === 'function') { window.\(function)(\(inner)); }"
    }
}

/// 单条 SSE 请求：累计字节流，按空行切帧，把 event/data 原样交回网页。
final class SSEStream: NSObject, URLSessionDataDelegate {
    private static let separator = Data([0x0A, 0x0A])

    private let id: Int
    private weak var bridge: NativeBridge?
    private var session: URLSession?
    private var task: URLSessionDataTask?
    private var buffer = Data()
    private var errorBody = Data()
    private var httpStatus = 0
    private var isEventStream = false
    private var finished = false
    private let stateLock = NSLock()

    init(id: Int, bridge: NativeBridge) {
        self.id = id
        self.bridge = bridge
        super.init()
    }

    func start(_ request: URLRequest) {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 900
        config.timeoutIntervalForResource = 3600
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        let newSession = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        session = newSession
        let newTask = newSession.dataTask(with: request)
        task = newTask
        newTask.resume()
    }

    func cancel() {
        stateLock.lock()
        let alreadyFinished = finished
        finished = true
        stateLock.unlock()
        if alreadyFinished { return }
        task?.cancel()
        session?.invalidateAndCancel()
        session = nil
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        if let http = response as? HTTPURLResponse {
            httpStatus = http.statusCode
            CookieBridge.shared.update(from: http)
            let contentType = (http.value(forHTTPHeaderField: "Content-Type") ?? http.mimeType ?? "").lowercased()
            isEventStream = (200..<300).contains(http.statusCode) && contentType.contains("text/event-stream")
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        if !isEventStream {
            if httpStatus > 0 { errorBody.append(data) }
            return
        }
        buffer.append(data)
        drainFrames()
    }

    private func drainFrames() {
        var start = buffer.startIndex
        while let range = buffer.range(of: SSEStream.separator, options: [], in: start..<buffer.endIndex) {
            let frameData = buffer.subdata(in: start..<range.lowerBound)
            start = range.upperBound
            guard !frameData.isEmpty, let frame = String(data: frameData, encoding: .utf8) else { continue }
            var event = "message"
            var dataLines: [String] = []
            for rawLine in frame.components(separatedBy: "\n") {
                var line = rawLine
                if line.hasSuffix("\r") { line.removeLast() }
                if line.hasPrefix("event:") {
                    event = String(line.dropFirst(6)).trimmingCharacters(in: .whitespaces)
                } else if line.hasPrefix("data:") {
                    dataLines.append(String(line.dropFirst(5)).trimmingCharacters(in: .whitespaces))
                }
            }
            if dataLines.isEmpty {
                if frame.hasPrefix(":") {
                    // 服务端每 15 秒发 : ping；转成心跳让网页重置“无进度”计时，
                    // 避免长工具任务超过 60 秒被误判为“尚未确认送达”。
                    bridge?.emitSSE(id: id, event: "heartbeat", data: "{}")
                }
                continue
            }
            bridge?.emitSSE(id: id, event: event, data: dataLines.joined(separator: "\n"))
        }
        if start > buffer.startIndex {
            buffer.removeSubrange(buffer.startIndex..<start)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        stateLock.lock()
        let alreadyFinished = finished
        stateLock.unlock()
        if alreadyFinished { return }

        let nsError = error as NSError?
        let cancelled = nsError?.code == NSURLErrorCancelled

        if httpStatus == 0 {
            if let error = error, !cancelled {
                finishSSEEnd(error: error.localizedDescription)
            } else {
                finishSSEEnd(error: "")
            }
            return
        }
        if !isEventStream {
            finishHTTPError()
            return
        }
        if let error = error, !cancelled {
            finishSSEEnd(error: error.localizedDescription)
        } else {
            finishSSEEnd(error: "")
        }
    }

    private func finishSSEEnd(error: String) {
        stateLock.lock()
        if finished { stateLock.unlock(); return }
        finished = true
        stateLock.unlock()
        task?.cancel()
        session?.finishTasksAndInvalidate()
        session = nil
        bridge?.streamEnded(id: id, error: error)
    }

    private func finishHTTPError() {
        stateLock.lock()
        if finished { stateLock.unlock(); return }
        finished = true
        stateLock.unlock()
        task?.cancel()
        session?.finishTasksAndInvalidate()
        session = nil
        let body = String(data: errorBody, encoding: .utf8) ?? ""
        bridge?.emitSSEHttpError(id: id, status: httpStatus, body: body)
        bridge?.removeStream(id)
    }
}

/// 自定义 sakura-media:// 协议：由原生 URLSession 带 Cookie 拉取图片/语音/视频，
/// 避开 file:// 页面直接请求 HTTPS 媒体时的跨站 Cookie 限制，并支持 Range 请求。
final class MediaSchemeHandler: NSObject, WKURLSchemeHandler {
    private let lock = NSLock()
    private var tasks: [ObjectIdentifier: URLSessionDataTask] = [:]
    private var cancelled = Set<ObjectIdentifier>()

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        let key = ObjectIdentifier(urlSchemeTask as AnyObject)
        guard let original = urlSchemeTask.request.url,
              var components = URLComponents(url: original, resolvingAgainstBaseURL: false) else {
            DispatchQueue.main.async { urlSchemeTask.didFailWithError(URLError(.badURL)) }
            return
        }
        components.scheme = "https"
        if components.host == nil { components.host = "sisters.sssuper.xyz" }
        guard let remote = components.url else {
            DispatchQueue.main.async { urlSchemeTask.didFailWithError(URLError(.badURL)) }
            return
        }
        var request = URLRequest(url: remote)
        request.httpMethod = urlSchemeTask.request.httpMethod ?? "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        if let range = urlSchemeTask.request.value(forHTTPHeaderField: "Range") {
            request.setValue(range, forHTTPHeaderField: "Range")
        }
        if let cookie = CookieBridge.shared.cookieHeader {
            request.setValue(cookie, forHTTPHeaderField: "Cookie")
        }
        request.setValue("SakuraSisters-iOS/1.0", forHTTPHeaderField: "User-Agent")
        let dataTask = URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            let wasCancelled: Bool = {
                guard let self = self else { return true }
                self.lock.lock()
                defer { self.lock.unlock() }
                self.tasks.removeValue(forKey: key)
                return self.cancelled.remove(key) != nil
            }()
            if wasCancelled { return }
            DispatchQueue.main.async {
                if let error = error {
                    urlSchemeTask.didFailWithError(error)
                    return
                }
                guard let http = response as? HTTPURLResponse else {
                    urlSchemeTask.didFailWithError(URLError(.badServerResponse))
                    return
                }
                var headers: [String: String] = [:]
                for (name, value) in http.allHeaderFields {
                    headers[String(describing: name)] = String(describing: value)
                }
                guard let mapped = HTTPURLResponse(url: original, statusCode: http.statusCode,
                                                   httpVersion: "HTTP/1.1", headerFields: headers) else {
                    urlSchemeTask.didFailWithError(URLError(.badServerResponse))
                    return
                }
                urlSchemeTask.didReceive(mapped)
                if let data = data, !data.isEmpty { urlSchemeTask.didReceive(data) }
                urlSchemeTask.didFinish()
            }
        }
        lock.lock()
        tasks[key] = dataTask
        lock.unlock()
        dataTask.resume()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        let key = ObjectIdentifier(urlSchemeTask as AnyObject)
        lock.lock()
        let task = tasks.removeValue(forKey: key)
        if task != nil { cancelled.insert(key) }
        lock.unlock()
        task?.cancel()
    }
}
