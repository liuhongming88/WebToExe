# 多端协同协议 v1（WebToExeLhm · 全通道交互）

> 来源：《WebToExeLhm 深度优化与演进总纲（V7.0-V8.0）》第三战役 · P0
> 版本：**v1（初稿）** 生成：2026-11-14 13:0x（并行任务 A）
> 状态：**定稿** —— 本文件为 P1-P5 的单一事实来源，各包对照本文件实现，字段 camelCase 前后端一致。
> 依赖：`app/public/agent_registry.json`（员工 id 对齐基准，实测 6 个 Agent）。

---

## 0. 范围与总则

本协议定义「手机浏览器（远控端）↔ 桌面主程序（服务端）」之间经 **WebSocket** 的全部交互契约，以及桌面端对话流中 `@员工` 路由语法。

**总则**：
- 传输层：WebSocket（`ws://` 或 `wss://`），端点 `/v1/ws`，内嵌于桌面主程序的网关 axum 栈（与 8787 网关同生共死，同一 tokio runtime，不引入外部进程）。
- 数据层：所有消息为 **单个 JSON 文本帧**（text frame），UTF-8 编码，二进制帧一律拒绝。
- 字段命名：**camelCase**，前后端一致；服务端与客户端共用同一 schema，禁止两端各自发明字段名。
- 时序：请求-响应（`task` → `task_ack` → `stream*` → `done`）；控制面（`ping/pong`、`heartbeat`）为异步周期消息。
- 安全：**未鉴权连接一律拒绝**；配对 token 一次性 + 防重放；指令白名单枚举，**禁止任意命令**；速率限制。
- 版本协商：握手阶段 `hello` 携带 `minV/maxV`，双方取交集，无交集 → `error:bad_version` 并断连。

---

## 1. 帧信封（通用 JSON 信封）

所有帧必须包裹在统一信封中：

```json
{
  "v": 1,
  "type": "<帧类型>",
  "id": "<帧唯一 id，UUID v4 短码，请求-响应配对>",
  "ts": 1730000000,
  "payload": { }
}
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `v` | int | ✅ | 协议版本（本协议 = 1）。与 `minV/maxV` 不同：`v` 是帧所遵循的协议版本，`minV/maxV` 是版本协商区间。 |
| `type` | string | ✅ | 帧类型，见 §2 枚举。 |
| `id` | string | ✅ | 帧唯一 id（UUID v4 短码，如 `a1b2c3d4`）。请求帧发起方生成，响应/确认帧必须回填发起方 `id`（关联）。 |
| `ts` | int | ✅ | 发送方 unix 秒时间戳（服务器校时用，防重放窗口参考）。 |
| `payload` | object | ✅ | 帧类型专属数据；无数据时 `{}`。 |

**校验规则**：
- `type` 不在 §2 枚举内 → 服务端回 `error:bad_frame`（`code="unknown_type"`）。
- 缺少 `id` / `ts` / `payload` → 服务端回 `error:bad_frame`（`code="missing_field"`）。
- `v > maxV` 或 `v < minV`（协商后） → `error:bad_version` 并断连。

---

## 2. 帧类型枚举（type）

| type | 方向 | 用途 | 触发方 |
|---|---|---|---|
| `hello` | C→S | 握手：版本协商 + 能力声明 | 客户端连接后首帧 |
| `auth` | C→S | 配对鉴权：携带配对 token | 客户端 |
| `auth_result` | S→C | 配对结果（成功/失败） | 服务端 |
| `heartbeat` | C→S | 会话心跳（保活 + 上报状态） | 客户端（周期） |
| `ping` | S→C | 服务端探活 | 服务端（周期） |
| `pong` | C→S | 响应 `ping` | 客户端 |
| `task` | C→S | 下发指令（白名单枚举） | 客户端 |
| `task_ack` | S→C | 指令受理确认（含任务 id） | 服务端 |
| `stream` | S→C | 流式结果增量（chunk） | 服务端 |
| `done` | S→C | 流式结果结束（终帧） | 服务端 |
| `error` | 双向 | 错误（见 §6 错误码表） | 任意方 |

> 说明：`hello` 必须是客户端连接后的**第一帧**；未 `auth` 成功前，服务端对任何非 `hello/auth` 帧一律回 `error:not_authed`。`heartbeat` 与 `ping/pong` 的差异：`ping/pong` 是探活机制，`heartbeat` 是会话级保活并携带客户端可读状态（用于断线重连后状态恢复）。

---

## 3. 连接生命周期

```
客户端连接 ws://<host>:<port>/v1/ws
  │
  ├─ ① hello（minV/maxV）
  │     └─ 服务端校验：交集为空 → error:bad_version + close
  │
  ├─ ② auth { token }
  │     └─ 校验通过 → auth_result { ok:true, sessionId, expiresAt }
  │        校验失败 → auth_result { ok:false, code:"bad_token" } + close
  │
  ├─ ③ 会话建立（auth_result.ok == true）
  │     └─ 之后可收发 task / stream / done / heartbeat / ping / pong
  │
  └─ ④ 心跳维持：ping 20s / pong 20s；60s 无响应 → 服务端 close（客户端自动重连）
```

**断线重连**：客户端掉线后，自动重连（指数退避 1s→2s→4s→8s，上限 30s），重连后重新走 ① hello + ② auth（token 一次性，若已消费则用 `sessionId` 续接——见 §4 防重放）。

---

## 4. 配对与鉴权（安全核心）

### 4.1 配对 token 生成
- 桌面端用户点击「远控配对」→ 服务端生成**一次性配对 token**：`UUID v4 短码`（取前 6 位大写十六进制，如 `A1B2C3`，或完整 8 位；具体长度由实现定，≥6 字符）。
- token **仅有效一次**（`auth` 成功后立即失效），且 **TTL = 120 秒**（过期作废，需重新生成）。
- token 通过**二维码**（内容为 `webtoexe://pair?token=<T>&port=<P>`）或**手动输入**两种途径交给手机端。

### 4.2 配对流程
```jsonc
// 客户端 → 服务端：auth 帧
{
  "v": 1, "type": "auth",
  "id": "f9e8d7c6",
  "ts": 1730000000,
  "payload": { "token": "A1B2C3" }
}
```
- `token` 匹配且未过期且未使用 → 建立会话：
```jsonc
// 服务端 → 客户端：auth_result
{
  "v": 1, "type": "auth_result",
  "id": "f9e8d7c6",               // 回填 auth 帧 id
  "ts": 1730000001,
  "payload": { "ok": true, "sessionId": "s-<uuid12>", "expiresAt": 1730003600 }
}
```
- `token` 不匹配 / 过期 / 已使用 →：
```jsonc
{
  "v": 1, "type": "auth_result",
  "id": "f9e8d7c6",
  "ts": 1730000001,
  "payload": { "ok": false, "code": "bad_token", "message": "配对码错误或已过期" }
}
```

### 4.3 防重放（token + 会话）
- **token 一次性**：`auth` 成功后立即标记已用，同一 token 二次 `auth` → `bad_token`。
- **sessionId 续接**：断线重连后，若原会话仍存活（`expiresAt` 未到），客户端可携带 `sessionId` 重新 `auth`（替代新 token），服务端校验 sessionId 在活跃会话表中且未过期 → 复用会话，**不产生新会话**。
- **会话过期**：`expiresAt`（默认 `now + 1h`）到期 → 服务端强制 close，sessionId 失效。
- **时钟防重放**：服务端记录最近 N 个已消费 token 的哈希 + 消费时间，窗口内（如 60s）重复 → 拒绝。`ts` 与服务器时钟偏差 > 300s 的帧 → `error:bad_frame`（`code="stale_ts"`）。

---

## 5. 指令白名单（task.payload.cmd 枚举）

客户端通过 `task` 帧下发指令。`payload.cmd` 必须是以下**枚举之一**，否则服务端回 `error:not_allowed`（**绝不透传任意命令/任意字符串**）：

| cmd | 方向 | payload 必需字段 | 语义 / 返回 |
|---|---|---|---|
| `task:start` | C→S | `{ prompt, employee? }` | 发起一个任务。`employee` 可选，为 `@员工` 目标（见 §7）；缺省走总控调度。返回 `task_ack { taskId }` + 后续 `stream`/`done`。 |
| `task:status` | C→S | `{ taskId }` | 查询任务状态。返回 `done { status, progress }`（或 `stream` 末段）。 |
| `artifact:list` | C→S | `{}` | 列出产物。返回 `done { artifacts: [{ id, name, kind, size, updatedAt }] }`。 |
| `artifact:get` | C→S | `{ artifactId }` | 获取产物（元数据 + 下载引用）。返回 `done { artifact }`。 |
| `screen:capture` | C→S | `{}` | 请求桌面截图。返回 `done { imageBase64, width, height }`（PNG，base64）。 |
| `file:push` | C→S | `{ path, dataBase64 }` | 推送文件到桌面（限白名单目录）。返回 `task_ack` + `done { saved, path }`。 |
| `file:pull` | C→S | `{ path }` | 从桌面拉取文件（限白名单目录）。返回 `done { dataBase64, name }`。 |

**安全约束（实现强制）**：
- `file:push` / `file:pull` 的 `path` 必须落在**白名单目录**（如 `%USERPROFILE%\Downloads\wte-remote\`、`.wte-tasks\` 内），越界 → `error:not_allowed`（`code="path_denied"`）。
- `screen:capture` 不设路径，仅回传 base64，不落盘（避免任意路径写）。
- 速率限制：单会话 `task` 帧 ≤ 5 次/分钟（超出 → `error:rate_limited`）；`stream` 回传字节 ≤ 8MB/任务（超出 → `error:payload_too_large`）。

---

## 6. 错误码表

所有错误统一走 `error` 帧，`payload` 结构：
```jsonc
{ "code": "<错误码>", "message": "<人类可读信息>", "retryable": <bool> }
```

| code | HTTP 类比 | 触发场景 | retryable |
|---|---|---|---|
| `bad_version` | 426 | 版本协商无交集 | false |
| `bad_frame` | 400 | 信封缺字段 / 未知 type / 坏 JSON | false |
| `not_authed` | 401 | 未 `auth` 成功即发业务帧 | false |
| `bad_token` | 401 | 配对 token 错 / 过期 / 已用 | false |
| `not_allowed` | 403 | 白名单外 cmd / 越界 path | false |
| `rate_limited` | 429 | 超速率限制 | true |
| `not_found` | 404 | 任务/产物/员工不存在 | false |
| `@not_found` | 404 | `@员工` 语法未命中任何员工 | false |
| `timeout` | 504 | 任务执行超时（默认 240s） | true |
| `upstream_failed` | 502 | 上游执行失败 | true |
| `payload_too_large` | 413 | 回传字节超限 | false |
| `internal` | 500 | 未分类内部错误 | true |

---

## 7. `@员工` 路由语法（全通道交互 · 桌面端对话流）

桌面端用户在聊天输入框输入 `@<员工> <剩余指令>`，触发**员工路由**：

### 7.1 语法
```
@<员工id 或 中文名> <剩余指令>
```
- **员工 id 基准**：`app/public/agent_registry.json` 的 `agents.<id>` 键，与前端员工注册表严格对齐（P1 负责合并 Expert 中心 / PluginAgent 插件）。实测 6 个 Agent id：`orchestrator_agent`、`skill_agent`、`guardian_agent`、`healer_agent`、`memory_agent`、`web_ai_manager_agent`。
- **中文名别名**：`agents.<id>.name` 的精确匹配（如 `@技能调度`），P1 实现模糊匹配候选。

### 7.2 解析结果
`parseEmployeeMention(text)` → 两种结果：
- **命中**：`{ employeeId: "skill_agent", rest: "帮我做一个深色大屏" }`（`rest` = 去掉 `@<员工>` 前缀后的剩余指令，trim 后可为空串）。
- **未命中**：`{ employeeId: null, rest: null }` → 前端提示 `@not_found` 友好错误（建议候选清单），**不静默吞掉**，回退原样发给总控调度。

### 7.3 路由规则（P2 执行器）
| 员工类型 | 来源 | 路由目标 |
|---|---|---|
| Expert | Expert 中心（已装专家） | 专家会话 |
| Agent | `agent_registry.json` | 对应 agent 流水线 |
| Plugin | PluginAgent（已装插件） | 插件方法 |

- 路由失败（员工离线 / 超时）→ **降级总控调度**，明确提示「@员工 不可用，已降级总控」，不静默。
- **防死循环**：`@` 嵌套 `@` 上限 **1 层**（`@员工` 指令内再出现 `@` → 不再二次路由，按普通文本处理）。

### 7.4 示例
```
@技能调度 帮我做一个深色大屏
  → employeeId=skill_agent, rest=帮我做一个深色大屏

@unknown_employee 任意指令
  → employeeId=null → @not_found 友好提示 + 候选

@orchestrator_agent
  → employeeId=orchestrator_agent, rest="" （仅路由，无附加指令）
```

---

## 8. 心跳与保活

| 机制 | 周期 | 超时 | 动作 |
|---|---|---|---|
| `ping`（S→C） | 每 20s | — | 等待 `pong` |
| `pong`（C→S） | 收到 `ping` 即回 | — | — |
| `heartbeat`（C→S） | 每 20s | — | 携带 `{ status, lastTaskId? }` 供断线恢复 |
| 服务端判定断连 | — | **60s** 无 `pong`/`heartbeat` | `close` + 会话标记可回收 |

```jsonc
// 客户端心跳（可携带可读状态）
{
  "v": 1, "type": "heartbeat", "id": "c5d6e7f8", "ts": 1730000060,
  "payload": { "status": "idle", "lastTaskId": null }
}
// 服务端探活
{ "v": 1, "type": "ping", "id": "a9b8c7d6", "ts": 1730000080, "payload": {} }
// 客户端回 pong
{ "v": 1, "type": "pong", "id": "a9b8c7d6", "ts": 1730000081, "payload": {} }
```

---

## 9. 完整示例帧（验收必需 · 一组端到端）

以下为「手机下发任务 → 桌面流式执行 → 手机收结果」的完整帧序列（**camelCase 字段，可直接对照实现**）。

### 9.1 连接 + 配对
```jsonc
// ① 客户端连接后第一帧：hello（版本协商）
{ "v":1, "type":"hello", "id":"h0000001", "ts":1730000000,
  "payload": { "minV":1, "maxV":1, "client":"wte-mobile-h5", "capabilities":["task","artifact","screen"] } }

// ② 服务端确认版本
{ "v":1, "type":"hello", "id":"h0000001", "ts":1730000000,
  "payload": { "minV":1, "maxV":1, "server":"wte-desktop", "pairRequired":true } }

// ③ 客户端 auth
{ "v":1, "type":"auth", "id":"a0000002", "ts":1730000002,
  "payload": { "token":"A1B2C3" } }

// ④ 服务端 auth_result（成功）
{ "v":1, "type":"auth_result", "id":"a0000002", "ts":1730000003,
  "payload": { "ok":true, "sessionId":"s-3f2a9b1c7d", "expiresAt":1730003600 } }
```

### 9.2 下发任务 + 流式结果
```jsonc
// ⑤ 客户端 task:start（不带 employee → 总控）
{ "v":1, "type":"task", "id":"t0000003", "ts":1730000010,
  "payload": { "cmd":"task:start", "prompt":"帮我做一个深色大屏" } }

// ⑥ 服务端 task_ack（受理）
{ "v":1, "type":"task_ack", "id":"t0000003", "ts":1730000011,
  "payload": { "taskId":"task-<uuid12>", "status":"running" } }

// ⑦ 服务端 stream（流式增量）
{ "v":1, "type":"stream", "id":"t0000003", "ts":1730000012,
  "payload": { "taskId":"task-<uuid12>", "chunk":"正在分析需求…" } }
{ "v":1, "type":"stream", "id":"t0000003", "ts":1730000013,
  "payload": { "taskId":"task-<uuid12>", "chunk":"匹配技能：bigdata_dashboard" } }

// ⑧ 服务端 done（终帧）
{ "v":1, "type":"done", "id":"t0000003", "ts":1730000100,
  "payload": { "taskId":"task-<uuid12>", "status":"completed",
               "result": { "summary":"完成", "artifacts":[{"id":"art-1","name":"dashboard.exe","kind":"exe"}] } } }
```

### 9.3 `@员工` 下发（桌面端路由）
```jsonc
// 桌面端输入框文本 → 解析
"@技能调度 帮我做一个深色大屏"
  → parseEmployeeMention → { employeeId:"skill_agent", rest:"帮我做一个深色大屏" }
```

### 9.4 错误示例
```jsonc
// 白名单外指令
{ "v":1, "type":"task", "id":"t0000009", "ts":1730000020,
  "payload": { "cmd":"shell:exec", "command":"rm -rf /" } }
// 服务端
{ "v":1, "type":"error", "id":"t0000009", "ts":1730000021,
  "payload": { "code":"not_allowed", "message":"指令不在白名单内：shell:exec", "retryable":false } }

// 未知员工
"@nobody 测试" → { "code":"@not_found", "message":"未找到员工 nobody，可用：@技能调度 @总控调度…", "retryable":false }
```

---

## 10. 实现责任边界（供 P1-P5 对照）

| 包 | 对照本协议 |
|---|---|
| P1（@解析器 + 员工注册表） | §7 语法 + §7.1 id 基准（agent_registry.json）；`parseEmployeeMention` 契约 |
| P2（@路由执行器 + 回灌） | §7.2 解析结果、§7.3 路由规则 + 1 层嵌套上限 |
| P3（桌面 WS 服务端） | §1 信封、§2 枚举、§3 生命周期、§4 鉴权/防重放、§5 白名单、§6 错误码、§8 心跳 |
| P4（手机 H5 端） | §3 生命周期（重连）、§4 配对、§5 指令、§8 心跳、§9 示例帧 |
| P5（联调 + 安全） | §4.3 防重放、§5 安全约束、§6 全错误码逐条验证 |

**版本协商实现要点**：`hello.payload.minV/maxV` 均为 int；服务端 `minV=1, maxV=1`（当前）；若客户端 `maxV < 服务端 minV` 或 `客户端 minV > 服务端 maxV` → `error:bad_version` + close。

---

*本文件为第三战役 P0 唯一事实来源；改动需主会话仲裁，P1-P5 不得擅自偏离。*
