# 樱璃小筑 · 原生 iOS App（SwiftUI + WKWebView）

把 `public/iphone/` 的第三代 iPhone 界面原样装进一个原生 App 壳里：网页资源打包在 App 内，登录、聊天、SSE 流式回复由原生 `URLSession` 代发（绕开本地文件跨域限制，Cookie/会话存本机），所以你不需要先把网页部署到线上就能用。

## 结构

```
ios/
  project.yml                    XcodeGen 工程描述（不用手写 .xcodeproj）
  SakuraSisters/
    SakuraSistersApp.swift       SwiftUI @main
    ContentView.swift            全屏 WKWebView 容器
    SakuraWebView.swift          加载内置 Web/app.html、键盘高度同步
    NativeBridge.swift           网页 ↔ 原生桥（http / SSE / 存储 / Cookie）
    Info.plist
    Assets.xcassets/AppIcon…     樱花图标（node ios/tools/make-icon.js 生成）
  Web/                           构建前由 CI 从 public/iphone/ 复制（不要手改）
```

## 工作方式

- 网页入口：`public/iphone/app.html`（保持 `index.html` 给原型测试/浏览器演示用）。
- 启动：`/api/state` 检查登录 → 未登录显示原生风格的密码登录页 → `POST /api/login` 拿 `sisters_session` Cookie。
- 初始化：五位成员各取 `/sessions` 与 `/history` 生成首页会话；群聊记录保存在本机（WebView localStorage + 原生 UserDefaults 双写）。
- 发消息：直接 `POST /api/accounts/{id}/chat`（SSE）。群聊按原型引擎的并行/接力/评审/指挥官编排，逐个成员发请求、各自流式回传，再汇总展示——等价于把群聊编排放在客户端，每位姐妹走自己真实的聊天账号。
- 错误：`QUEUE_FULL` / `QUEUE_TIMEOUT` / 限流 / 账号 Cookie 过期 / 登录过期都映射到原型的气泡提示；未知错误不泄露原文。
- v1 只同步文字消息（历史里的图片/附件、群聊的指令审批卡片暂不显示）。

## 构建

CI 自动构建：推送到任意分支且改动涉及 `ios/**`、`public/iphone/**` 或本工作流时，`.github/workflows/ios-unsigned.yml` 会：

1. `brew install xcodegen`
2. 把 `public/iphone/` 复制进 `ios/Web/`
3. `xcodegen generate`
4. `xcodebuild … CODE_SIGNING_ALLOWED=NO archive`
5. 打包 `Payload/SakuraSisters.app` 为 `SakuraSisters-unsigned.ipa`，上传 artifact **SakuraSisters-unsigned-ipa**

也可以在 GitHub Actions 页面手动 `workflow_dispatch`。

### 装到 iPhone（免费 Apple ID，无 Mac）

1. 电脑下载 artifact 里的 `SakuraSisters-unsigned.ipa`。
2. 传到手机「文件」App（同 Wi-Fi 起个临时 HTTP 服务用 Safari 下载，或通过网盘）。
3. iPhone 保持 **WireGuard Loopback 连接**，打开 SideInstaller → 安装 → 选择 IPA 文件 → 用你 Apple ID 的证书签名安装。
4. 免费账号第 3 个自签名额给这个 App（前两个是 SideInstaller、SideStore）。安装后在 SideInstaller「我的应用」里可以续签。

## 有 Mac 时本地构建

```bash
brew install xcodegen
rm -rf ios/Web && mkdir ios/Web && cp -R public/iphone/. ios/Web/
cd ios && xcodegen generate && open SakuraSisters.xcodeproj
```

选自己的 Team 真机运行即可（Xcode 会自动签名）。

## 接口地址

原生桥固定转发到 `https://sisters.sssuper.xyz`（见 `NativeBridge.swift` 的 `makeRequest`）。如果以后换域名，改这一处即可；网页部署版（`/iphone/app.html`）仍然用同源相对路径。

## 图标

```bash
node ios/tools/make-icon.js
```
