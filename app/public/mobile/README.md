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
- **type**：`hello|auth|auth_result|heartbeat|task|task_ack|stream|done|error|ping|pong`
- **版本协商**：`hello.payload = { minV, maxV, client:"wte-mobile", capabilities:["task","artifact","screen"] }`
- **配对**：`auth.payload = { token }`；服务端回 `auth_result.payload = { ok:true, sessionId, expiresAt }`（失败 `{ ok:false, code:"bad_token" }` + close）
- **心跳（§8）**：客户端每 20s 发 `heartbeat { status, lastTaskId }`；服务端 `ping`→客户端回 `pong`；60s 无服务端活动 → 断线重连（指数退避 1s→2s→4s→8s，上限 30s）
- **指令白名单**（`task.payload.cmd` 枚举，**禁任意命令**）：
  `task:start | task:status | artifact:list | artifact:get | screen:capture | file:push | file:pull`
- **@员工（§5/§7）**：`task:start.payload = { prompt, employee? }`；输入 `@员工 指令` → 客户端拆出 `employee` + `prompt`，桌面直接路由（避免双解析）。

## 客户端指令 payload 约定（P0 §5 权威字段，P3/P5 对照）

| cmd | payload 字段 | 说明 |
|---|---|---|
| `task:start` | `{ prompt, employee? }` | prompt=任务描述；`@员工 指令` 时拆出 employee |
| `task:status` | `{ taskId }` | 查询任务状态 → `done { status, progress }` |
| `artifact:list` | `{}` | 列出产物 → `done { artifacts:[{id,name,kind,size,updatedAt}] }` |
| `artifact:get` | `{ artifactId }` | 获取产物 → `done { artifact }` |
| `screen:capture` | `{}` | 截图 → `done { imageBase64, width, height }`（PNG base64） |
| `file:push` | `{ path, dataBase64 }` | 推送文件（UTF-8 base64），限白名单目录 |
| `file:pull` | `{ path }` | 拉取文件 → `done { dataBase64, name }` |

> 服务端回包约定：`task_ack { taskId }`（受理）→ `stream { chunk }`（增量）→ `done { ok, … }`（收尾）。
> 白名单外 cmd / 越界 path → `error` 帧（`payload.code="not_allowed"|"path_denied"`）。
> 鉴权失败 → `error { code:"bad_token"|"not_authed" }`。版本不兼容 → `error { code:"bad_version" }`。

## 二维码连接格式（桌面端 P3/P5 生成）

- 桌面端扫码页生成二维码，编码：
  `http://<局域网IP>:<网关端口>/v1/mobile/index.html?pair=<一次性配对token>`
- H5 打开后：`pair` 从 URL 取；`host`/`port` 默认取**页面自身**（同源），
  WS 地址自动为 `ws://<同源host>/v1/ws` —— **同源直连，规避跨域 CORS/Origin 校验**。
- 也支持手动输入：服务器地址 + 端口 + 配对码 + WS 路径（默认 `/v1/ws`）。
- 最近一次成功连接保存 `localStorage`，下次自动回填。

## 交互流程（验收对应）

1. 打开页面（扫码或手动）→ 填配对码 → 【连接并配对】
2. `hello` 版本协商 → `auth` 配对 → `auth_result { ok:true }` 确认 → 「✅ 配对成功」
3. 指令面板点指令 → `task { cmd }` 帧 → `task_ack { taskId }` 受理 → `stream { chunk }` 流式看结果 → `done` 收尾
4. 底部输入框可发 `@技能调度 帮我做一个深色大屏`（客户端拆出 employee+prompt，桌面直接路由）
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
