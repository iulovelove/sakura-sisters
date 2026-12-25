# 樱璃小筑 Sakura Sisters

一个网页、一个窗口，管理三个 Muse 账号：**Takagi · 墨璃 · 小凛**。
UI 为选定的 A 版「精致浅色」（LobeHub 风毛玻璃，含深色切换）。
协议参考开源项目 [叠号 Diehao](https://github.com/ldjx7/multi-agent-account-manager)
（Apache-2.0）的 Muse 协议直连实现，移植为 Node.js 零依赖版本。

## 功能

- 左侧窄导航：三姐妹头像切换 + 群聊 + 一键群发 + 主题 + 设置
- 对话列表、历史记录、新对话（走 Muse 协议 `/api/session/list`、`/chat/history`）
- 额度条 + 重置时间（订阅 server action，与叠号同法）
- 单聊流式回复（Noise_XX_25519_AESGCM_SHA256 WebSocket，`/chat/subscribe` + `/chat/stream`）
- 三姐妹群聊 / 一键群发：一条消息并行发给三个账号，各自回复
- 访问锁：单用户密码登录（7 天 session，登录失败限流）
- Cookie 加密存储：AES-256-GCM，密钥来自环境变量，日志永不打印 Cookie
- **附件发送**：图片 / 视频 / 语音 / 文件，点击选择、拖拽、粘贴截图均可，
  带缩略图预览与上传进度；小图走协议内嵌（单图 ≤2MB、合计 ≤3MB，与叠号同限），
  其余走 daemon `/fs/write` 分片上传（256KB/片）后以 `file_ref` 发送，群聊/群发同样支持
- **媒体接收**：历史与流式回复中的图片（点击放大）、视频（内嵌播放器）、
  语音（波形播放器）、文件卡片（下载）自动渲染；daemon 文件与第一方媒体
  经后端代理拉取，Cookie 永不下发浏览器
- **语音**：浏览器录音（MediaRecorder，最长 5 分钟）作为音频附件发送；
  收到语音可播放；可开启浏览器 TTS 朗读姐姐回复（♪ 按钮），每条消息也能单独朗读
- **审批卡片**：待审批请求（sentinel `/approvals`）自动弹出，含允许一次 /
  始终允许 / 拒绝等选项，20 秒轮询 + 流式即时推送，导航头像带未读角标
- **消息体验**：安全 Markdown 渲染（代码块复制、表格、引用）、消息时间、
  复制按钮、错误 toast、断网/恢复提示
- **共享知识库**：Markdown 笔记 CRUD；发送时可勾选附带为上下文；
  一键「同步三姐妹」把笔记发给三个账号请她们各自记入长期记忆；
  群聊「沉淀结论」把本轮三姐妹回复存为笔记；支持 JSON / Markdown 导出导入
- **共享技能**：技能文本（名称 + Markdown 指令）按账号开关；开启后在每个
  新对话首次发送时以 `[共享技能：名称]…[/共享技能]` 前缀注入（同对话不重复注入）

> 关于「共享记忆/技能」的诚实说明：三姐妹各自的原生记忆与技能存在各自
> Muse 账号里，**无法直接合并或互写**。本应用的共享层是服务器上的共享
> 笔记/技能库，通过「发送时注入上下文」+「请她记住的同步消息」实现共享；
> 同步后是否真正写入她的长期记忆，取决于她当轮的处理，回复会确认。
- **群聊四模式**：并行 / 接力（依次接话）/ 评审流（两位先答、主持评审汇总）/
  指挥官（主持拆解指挥、另两位执行、主持汇总），主持人可选；@点名路由
- **全文搜索**（Ctrl+K）：跨三姐妹最近对话搜索，点结果跳转并高亮
- **导出对话**：当前单聊 / 群聊导出 Markdown 或 JSON
- **记忆同步中心**：结构化记忆卡片（偏好/事实/约定/项目）；「让 Takagi 整理记忆」
  把她记住的拉成清单导入；一键同步给姐妹请她们记入长期记忆（带每人同步状态）；
  卡片可按姐姐开关「新对话自动带上」注入
- **快捷指令库 / 收藏消息 / 引用回复 / 草稿自动保存**
- **定时消息**：到点服务器自动发送（单聊或群聊，可每天/每周），发完推送通知
- **姐妹状态页**：额度、连接状态、最近对话、近 14 天用量图
- **文档预览**：PDF 内嵌；Word/Excel/PPT/文本零依赖解析为文字预览，失败可下载
- **PWA + 通知**：添加到主屏幕；小筑自己的 Web Push 通知（Bark 备选）

## 本地运行

```bash
SISTERS_PASSWORD='你的访问密码' \
SISTERS_SECRET="$(openssl rand -hex 32)" \
node server.js
# 打开 http://127.0.0.1:8787
npm test   # Noise 握手自测 + 服务冒烟测试
```

## 部署到服务器（Docker + Caddy HTTPS）

以首尔腾讯云 2C4G 为例（与 Nightscout 同机没问题，内存占用很小）：

```bash
# 1. 把本目录拷到服务器
scp -r sisters-web user@server:~/

# 2. 配置环境变量
cd ~/sisters-web
cp .env.example .env
nano .env        # 改 SISTERS_PASSWORD 和 SISTERS_SECRET（openssl rand -hex 32）

# 3. 启动（只监听 127.0.0.1:8787）
docker compose up -d --build

# 4. DNS：Cloudflare 给 sisters.sssuper.xyz 加 A 记录指向服务器（灰色云朵/仅 DNS）
# 5. Caddy 反代 + 自动 HTTPS（见 Caddyfile.example）
sudo cp Caddyfile.example /etc/caddy/Caddyfile   # 按需合并已有配置
sudo systemctl reload caddy
```

打开 `https://sisters.sssuper.xyz`，输入访问密码即可。公司电脑不用装任何东西。

> 安全提示：这个站持有三个账号的 Cookie = 账号钥匙。务必用强访问密码、
> 只走 HTTPS、不要把端口 8787 直接暴露公网（compose 已绑定 127.0.0.1）。

## 导入 Cookie（推荐：一键导入扩展）

不用手动复制。站点设置里有「一键导入扩展」下载（`public/yingli-extension.zip`，
源码在 `extension/`，重建：`npm run build:extension`）：

- Firefox：解压 zip → `about:debugging` → 此 Firefox → 临时载入附加组件 →
  选 `manifest.json`。注意临时扩展在 Firefox 重启后消失，需重新载入；
  永久安装需要 Mozilla 签名（AMO 自签名/未列出分发）。
- Chrome：解压 zip → `chrome://extensions` → 开发者模式 → 加载已解压的扩展程序。
- 用法：浏览器里登录 muse.ai（多账号用不同容器/配置文件）→ 点扩展图标 →
  选姐姐 → 填本站密码 → 一键导入。扩展读 muse.ai 的全部 Cookie（含 HttpOnly）
  POST 到 `/api/extension/import`（密码校验+限流），服务器加密存储并验证。
- 自动刷新：导入过的姐姐，扩展在浏览器开着时每天自动重新导入；浏览器关着不运行。

手动导入仍可用：F12 → Network → 任意请求 → 复制 Request Headers 的 Cookie 整行
（Firefox 必须先打开「原始」开关，否则复制会被 … 截断，服务器会友好报错）。
Cookie 只粘贴进你自己的服务器后台，**不要发到任何聊天里**。
也支持粘贴 JSON 格式的 Cookie 导出（`[{"name":...,"value":...}]`）。

## 环境变量

| 变量 | 说明 |
|---|---|
| `SISTERS_PASSWORD` | 访问密码，至少 8 位（必填） |
| `SISTERS_SECRET` | Cookie 加密密钥，至少 16 位随机串（必填，改了旧 Cookie 失效需重导） |
| `PORT` | 监听端口，默认 8787 |
| `DATA_DIR` | 数据目录，默认 `./data`（Docker 内为 `/data`） |
| `COOKIE_SECURE` | 设为 `1` 时 session cookie 带 Secure（HTTPS 部署时开，compose 已开） |
| `MAX_UPLOAD_MB` | 单个附件上限（浏览器→服务器），默认 100 |

## 已知限制

- 群聊是「一条消息并行发三账号」，不是三姐妹互相接力的 A2A 模式
- 语音是音频附件（协议无独立语音条类型，叠号亦然）；录音格式随浏览器
  （Chrome 为 webm/opus，Safari 为 m4a）
- 媒体代理单文件上限 200MB；超大视频建议让姐姐给下载链接
- 审批卡片的「始终允许」作用域按叠号逻辑推断，个别请求可能需在 muse.ai 确认
- Muse 协议为非官方接口，muse.ai 改版可能需要跟随叠号上游更新
  （尤其是额度 server action id，代码已带自动发现逻辑）
- 机密 VM（CVM）账号无法协议直连，会明确报错

## 部署后验证清单（首尔服务器）

1. 打开站点登录，设置里导入 Takagi 的 Cookie，状态显示「正常」+ 额度
2. 发一条纯文本，确认流式回复；再发一张图片、一段录音、一个小视频
3. 让姐姐生成/发送一张图和一个文件，确认能看图（点击放大）、能下载
4. 触发一个需要审批的操作（如发邮件/改文件），确认审批卡片出现并能批准
5. 共享面板建一条笔记，勾选附带后发消息确认她引用；再「同步三姐妹」
6. 建一个技能只对 Takagi 开启，新对话发消息确认指令生效，墨璃不受影响
7. 群聊发一条带图消息，确认三姐妹都回复；点「沉淀结论」存入知识库
