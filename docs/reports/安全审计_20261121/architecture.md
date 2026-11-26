# 侦察笔记（run-1，quick + scoped）

目标仓库：`D:\WebToExe 工业级多智能体工作台`（Tauri 2 + Rust 后端 + Vue 3 前端）
范围声明：本次为**定向静态审计**，只覆盖网关入站面、渲染层、插件安装链三处，其余大面积代码**未覆盖**，不得据此报告推断全仓安全性。

## 1. 攻击面清单（本范围内）

| 面 | 入口 | 信任边界 |
|---|---|---|
| 内嵌 HTTP 网关 | `gateway/mod.rs` 绑 `0.0.0.0`，端口 8787→8791 上浮 | 网络（同网段）→ 应用 |
| 网关鉴权 | 动态 token（OnceLock，不落盘）+ `secrets/gateway-key.bin` 外部 Key | 仅 `POST /v1/chat/completions` 校验 |
| 配对与 WS | `/v1/multimodal`、`/v1/multimodal/pair`、`/v1/ws` | 配对码即控制面凭据 |
| 市场 | `/api/market/plugins`、`/api/market/download/:id` | 未鉴权读 + 未鉴权装 |
| 远程策略 | `remote_access.rs` 私网=可信、CF/XFF 头=公网 | 只覆盖公网，不覆盖同网段设备身份 |
| 渲染层 | DevTerminal / FilePreviewHost / FloatingDock 的 `v-html` | 模型输出 → DOM |
| 插件安装 | `install_zip_to` / `extract_zip_safe` / `plugin_runtime` | ZIP → 磁盘 → 子进程 |

## 2. 关键结构事实

1. `router.rs:120` `remote_guard`：无 `ConnectInfo` 视为本机放行；否则 `from_public = !is_trusted_ip(ip) || via_public_proxy(headers)`；公网且未开 `allow_remote()` 才 403。
2. `remote_access.rs:80` `is_trusted_ip` 覆盖 RFC1918、169.254、100.64/10、IPv6 ULA —— **同网段设备默认不需要任何开关**。
3. `router.rs:252` `multimodal_pair`：无 headers 参数，直接发配对码；`multimodal_page`（333 起）还会把码渲染进 HTML。
4. `ws.rs`：配对码 = UUID 前 8 位十六进制（32 bit），TTL 120s，一次性 + 60s 哈希防重放；帧类型 `hello|auth|auth_result|heartbeat|ping|pong|task|task_ack|stream|done|error`。
5. `ws.rs:457` `InMemoryDispatcher`：`task:start` 优先 `ORCH_BRIDGE`（真实 orchestrator），否则 `spawn_coder_build`（本机 g++ 编译），最后才 demo；`prompt` 直接取自帧 payload。
6. `market.rs`：SHA256 与清单绑定，安装前 `install_zip_to` 做 Zip Slip 与 plugin.json 校验 —— 内容不可换，但**触发无鉴权**。
7. 三个渲染器均 `new MarkdownIt({ html: false })`，自定义链接渲染器用 `escapeHtml`。

## 3. 覆盖单元

共 7 个单元，全部 wave 1，状态：5 candidate、2 covered；详见 `coverage-ledger.json`（已过 `validate-coverage-ledger.cjs`）。

## 4. 明确未覆盖

- 231 个 `#[tauri::command]` 中除插件/网关相关外均未逐条审计（路径拼接、任意读写、`sendWebImage`/`analyzeUiStyle`）。
- `gateway/integrity.rs` 自签与验签、`tauri.conf.json` 的 `beforeBundleCommand`/`createUpdaterArtifacts`、发布脚本 `sign-self-before-bundle.mjs`。
- `plugin_runtime` 的握手协议与子进程权限边界（决定市场安装能否升级为代码执行）。
- 前端 `stores/*` 的状态机与 IPC 调用点。
- 任何动态验证（无沙箱，见 `NEEDS-VALIDATION.md`）。
