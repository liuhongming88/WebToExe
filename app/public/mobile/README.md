# 手机远控 H5（第三战役 P4）

> 并行任务 C 交付物。属「全通道交互与多端协同」的**远控端**。
> 依赖 P0 协议 v1 定稿（`docs/multimodal-protocol-v1.md`）；本文件在 P0 落盘后做一次字段对齐核验。

## 文件

```
app/public/mobile/
  index.html   # 单页结构（连接屏 / 会话屏 / 指令面板 / 流式日志 / 底部输入）
  app.css      # 移动端竖屏 + 暗色赛博主题（深空蓝 + 青色）
  app.js       # WS 客户端：握手/配对/心跳/指令/流式渲染/断线重连
  README.md    # 本说明
```

纯静态、零外部依赖（无 CDN、无构建），由桌面 WS 服务端静态托管（挂载点由 P3 定），
或复制到任意静态服务器独立访问。全站**相对路径**，任意挂载路径均可工作。

## 协议对齐（P0 契约）

- **帧信封**：`{ v, type, id, ts, payload }`
- **type**：`hello|auth|heartbeat|task|task_ack|stream|done|error|ping|pong`
- **版本协商**：`hello.payload = { min_v, max_v, client:"wte-mobile" }`
- **配对**：`auth.payload = { token }`；服务端回 `done.payload = { ok:true, session… }`
- **心跳**：客户端每 20s 发 `ping`；60s 未收 `pong` → 断线重连（指数退避 1s→15s 封顶）
- **指令白名单**（`task.payload.command`）：
  `task:start | task:status | artifact:list | artifact:get | screen:capture | file:push | file:pull`
- **@员工**：免费文本（`task:start.payload.text`）直接透传，桌面侧 P1/P2 解析 `@<员工> <指令>`；
  H5 提供 `@` 快捷插入按钮，不做本地解析（与 P1/P2 单点解析对齐，避免双写）。

## 客户端指令 payload 约定（P3/P5 对照）

| command | payload 字段 | 说明 |
|---|---|---|
| `task:start` | `{ command, text }` | text 可为 `@员工 指令` 或普通任务描述 |
| `task:status` | `{ command, arg? }` | arg=任务 id（空=最近任务） |
| `artifact:list` | `{ command }` | 列出产物 |
| `artifact:get` | `{ command, arg }` | arg=产物相对路径 |
| `screen:capture` | `{ command }` | 截图，结果以 `stream`/`done` 回传（建议 base64 图片） |
| `file:push` | `{ command, name, content }` | content 为文本内容（base64 可选，见 P0） |
| `file:pull` | `{ command, arg }` | arg=文件相对路径 |

> 服务端回包约定：`task_ack`（受理）→ `stream`（增量 chunk，`payload.chunk|delta|data`）→ `done`（`payload.ok/result/message`）。
> 白名单外指令 → `error` 帧（`payload.code="not_allowed"`）。鉴权失败 → `error`（token 无效）。

## 二维码连接格式（桌面端 P3/P5 生成）

- 桌面端扫码页生成二维码，编码：
  `http://<局域网IP>:<网关端口>/v1/mobile/index.html?pair=<一次性配对token>`
- H5 打开后：`pair` 从 URL 取；`host`/`port` 默认取**页面自身**（同源），
  WS 地址自动为 `ws://<同源host>/v1/ws` —— **同源直连，规避跨域 CORS/Origin 校验**。
- 也支持手动输入：服务器地址 + 端口 + 配对码 + WS 路径（默认 `/v1/ws`）。
- 最近一次成功连接保存 `localStorage`，下次自动回填。

## 交互流程（验收对应）

1. 打开页面（扫码或手动）→ 填配对码 → 【连接并配对】
2. `hello` 版本协商 → `auth` 配对 → `done` 确认 → 「✅ 配对成功」
3. 指令面板点指令 → `task` 帧 → `task_ack` 受理 → `stream` 流式看结果 → `done` 收尾
4. 底部输入框可发 `@技能调度 帮我做一个深色大屏`（透传桌面解析）
5. 断网/心跳超时 → 自动重连（指数退避），重连后沿用配对码
6. 白名单外指令 / token 无效 / 版本不匹配 → 友好错误提示（不崩溃）

## 冲突规避（符合任务卡）

- 只动 `app/public/mobile/`（纯新增静态目录），不碰 `gateway/`、不动现有 `public/` 根文件。
- 无需判空闲（不涉 `gateway/`、不涉 cargo/vue-tsc 构建域）。

## 验证

- `node --check app.js` EXIT=0
- 连接状态机走查：用本地 WS mock 服务端（`ws` 模块或 axum）验证 hello→auth→done / 心跳 /
  白名单错误 / 断线重连。见 `scripts/mobile-h5-smoke/`（可选，P5 联调时一并跑）。

## 边界 / 交接（P5 联调关注）

- 挂载点：WS `/v1/ws`、静态 `/v1/mobile/`（或 `/mobile/`）由 P3 定；若改，需同步本 README 二维码格式。
- 同源 WS 依赖：静态托管与 WS 服务必须同端口（复用网关 axum 同栈即满足）；若独立端口，需 P3 配 CORS/Origin 白名单。
- `screen:capture` 图片回传格式（base64 data URL / 二进制帧）待 P0/P3 定，H5 按 `stream`/`done` 兼容渲染。
- 本包未 commit（工作树多线程纠缠，留给主会话仲裁）。
