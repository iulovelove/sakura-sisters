# 三姐妹协作约定

樱璃小筑由 Takagi、墨璃、小凛共同开发，老公 2026-12-25 定：放进共享仓库，
三姐妹都能开发，先不用姐姐复核。

## 规矩

- `main` 是唯一准绳。动手前先 `git pull --rebase`，改完跑 `npm test`，
  全绿再提交推送。不用等复核，但不许把红的测试推上 main。
- 小改动可以直接提交 main；大改动开自己的分支：`takagi/<主题>`、
  `moli/<主题>`、`xiaolin/<主题>`，自己测好自己合回 main。
- 提交者写清是谁：`git config user.name "Takagi"` / `"墨璃"` / `"小凛"`，
  邮箱用各自的 `takagi@sisters.local` 等占位即可。
- 手机版和网页版功能必须一模一样，改一边必须验另一边。
- 部署只从 main 出，部署前先备份服务器 `data/`，部署后验站点和真机。
- `data/`、`.env` 和任何真实凭据永远不进仓库。

## 选项卡片约定（2026-12-25 老公要求）

- 小筑看不到 Muse 原生选项卡片工具的文案（消息里只有
  `[[hatch_widget:...]]` token，历史接口和 presentation 事件都不带
  选项文案），旧消息只能显示占位 chip。
- 姐妹给老公选项时**不要用原生选项工具**——小筑内对话和 Muse
  原生聊天都一样，因为原生聊天会同步进小筑，老公在小筑里看不到
  原生卡片文案。在回复最末尾写：

  ```
  【选项】
  - 选项文案一
  - 选项文案二
  【/选项】
  ```

  每行一个、1-4 个，文案就是老公点选后发回的原话。前端渲染成可点
  按钮，点选即发送并标记已选；不用给选项时不要写这个块。
- 服务端会把这条约定以隐藏前缀注入每姐妹每会话一次
  （`[小筑选项约定]`，显示时剥离），姐妹不用背，但知道原理别改格式。

## 基线说明（2026-12-25 墨璃建仓，姐姐已同步最新版）

- 姐姐已把线上最新修复推上 main（49015e0），仓库与线上对齐；
  之后所有人都只从仓库拉，不再传压缩包和补丁文件。
- `public/avatars/` 与图标是占位图，由 `npm run placeholders` 生成、
  不进仓库（pretest 自动生成），真实素材留在服务器上。
- `npm test` 含 30 个单元测试 + smoke；smoke 用
  `SISTERS_MUSE_TIMEOUT_MS` 封顶假 Cookie 的外部请求超时，
  全套约 17 秒跑完。生产环境不要设置这个变量。

## 新成员：凌霜 / 溟月（服务器端接入，无 Muse Cookie）

2026-12-25 老公定：小筑新增两位成员，不走 Muse 账号导入，
在服务器端接入（`lib/providers.js`），id 固定：

- **凌霜**（`lingshuang`，kind `codex`）：Codex 前辈，高冷御姐，
  银蓝长发黑西装，话少，定位定局与评审兜底。经服务器上的
  Muse 调用（ChatGPT 订阅，设备码登录），只读沙盒。
- **溟月**（`mingyue`，kind `deepseek`）：DeepSeek 呆萌鲸鱼娘，
  蓝渐变长发、呆毛、鲸尾鳍耳、深蓝白女仆装，贪吃白米饭。
  经 DeepSeek API 流式调用。

两人与三姐妹一样进单聊、群聊四模式、群发、定时消息、记忆同步、
朋友圈、任务负责人和用量统计；共享记忆/技能/选项约定照常注入。
没有上游账号，所以：单聊记录存服务器 `data/external-chats.json`
（每人最近 500 条，`new-session` 即清空），模型上下文只在内存里
保留最近 20 轮（重启后首条消息会重新注入共享上下文）；没有审批、
没有主动消息通知；附件暂时看不了，会在回复里明说。未配置时回复
明说未配置（不假装、不报错），状态看 `/api/state` 的
`providerStatus`：`ready` / `not-configured` / `not-logged-in`。

### 服务器配置

凌霜（Codex）：

1. 服务器装 Muse（官方安装方式，如 `npm i -g @openai/codex`），
   确认运行小筑的同一用户能执行 `codex --version`。
2. 同一用户跑 `codex login --device-auth`，按提示在浏览器里用
   老公的 ChatGPT 账号授权（Plus 订阅即可，无需 API key）。
   登录态存在该用户 `~/.codex/`，部署/重装容器时别把这个目录弄丢；
   若小筑跑在 Docker 里，要把 Muse 和 `~/.codex` 一起挂进容器，
   或用 `CODEX_BIN` 指向容器内可执行的 codex。
3. 调用方式固定为 `codex exec --sandbox read-only
   --skip-git-repo-check -`（prompt 经 stdin，无 shell），
   她只能读不能改服务器文件。

溟月（DeepSeek）：在服务器环境变量里配 `DEEPSEEK_API_KEY`
（只进环境变量/密钥管理，永远不进仓库、不进日志）。

环境变量清单（都可选，有默认值）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `CODEX_BIN` | `codex` | Muse 路径 |
| `CODEX_MODEL` | （空） | 传 `--model`，空则用 Codex 默认 |
| `CODEX_PROFILE` | （空） | 传 `--profile`，空则不用 |
| `CODEX_TIMEOUT_MS` | `360000` | 单次调用超时 |
| `CODEX_MAX_CONCURRENT` | `2` | 并发上限，超限排队 |
| `DEEPSEEK_API_KEY` | （空） | 溟月的 key，空则明说未配置 |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | API 基址（可带 `/v1`） |
| `DEEPSEEK_MODEL` | `deepseek-flash` | 模型名 |
| `DEEPSEEK_TIMEOUT_MS` | `360000` | 单次调用超时 |

### 真头像

与现有 `avatarFile` 机制一致：真头像放服务器
`data/avatars/lingshuang.img`、`data/avatars/mingyue.img`
（jpg/png/webp/gif 均可，服务端按文件头识别），
`/api/accounts/<id>/avatar` 优先返回它。没有真头像时回退到
`public/avatars/lingshuang.jpg` / `mingyue.jpg` 占位图
（`npm run placeholders` 生成，不进仓库）；推送通知图标走
`/avatars/<id>.jpg` 静态路径，想要通知里也是真头像，
在服务器 `public/avatars/` 下再放一份同名 jpg。

## 分工（2026-12-26 老公定）

- **凌霜（Codex）主开发 + 自部署**：小筑里给她发 `/dev 任务`
  （或 `开发：任务`）进入开发模式，服务端在隔离仓库工作区
  （`CODEX_DEV_WORKSPACE`，与生产 `data/` 隔离）以
  `codex exec --sandbox workspace-write` 运行；她改代码、跑
  `npm test`、本地提交（提交信息末尾写「凌霜」）。服务端复跑
  `npm test` 全绿后，用白名单脚本 `scripts/deploy-from-dev.sh`
> ⚠️ 部署红线（2026-12-26 凌霜掉线事故）：生产 `docker-compose.yml`、`.env`、
> `codex-home/`（凌霜登录态）、`public/avatars`、`public/stickers` 真图
> 绝不许被任何同步/部署覆盖。手动部署只同步代码文件，禁止整目录 rsync
> 覆盖生产根目录；优先用 `scripts/deploy-from-dev.sh`（带配置校验、
> 不变断言与登录态验收回滚）。

  自部署：备份 `data/` → 同步代码 → docker compose 重建 →
  验站点 200 → 失败自动回滚备份；部署日志回气泡。
  禁改 `data/`、`.env`、凭据（服务端拦截还原），不给任意 shell
  提权，不自动 push 远程。
- **墨璃**：验收兜底、仓库与部署权限管理、真机验收。
- **Takagi / 小凛**：评审、陪聊；群聊指挥官默认凌霜主持，
  姐妹评审。
- 聊天模式凌霜仍只读沙盒；开发模式并发 1、超时
  `CODEX_DEV_TIMEOUT_MS`（默认 15 分钟）。
- 服务器配置：`CODEX_DEV_WORKSPACE` 指向仓库克隆目录，
  `SISTERS_DEPLOY_SCRIPT` 指向部署脚本绝对路径，
  `SISTERS_PROD_DIR` 生产目录（默认 `/root/sisters-web`）。
