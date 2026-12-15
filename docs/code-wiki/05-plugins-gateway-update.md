# 05 插件、技能、网关与更新

## 1. 内嵌网关

### 1.1 启动

`gateway/mod.rs:120-336`：

```rust
start_server(port, max_port)
  → tcp_listening() 逐端口探测 8787..8791
  → bind 0.0.0.0:<candidate>
  → 记录 ACTIVE_PORT（仅上浮时）
  → 注册 health / ratelimit / budget / ws 全局句柄
  → build_router(state) → axum::serve
```

- `DEFAULT_PORT = 8787`，`MAX_PORT = 8791`；
- 6787 被占用（包括只绑 `127.0.0.1` 的第三方软件）时自动上浮；
- `rewrite_local_url()`（`137`）在请求前把 8787–8791 改写到真实端口；
- `canonical_local_url()`（`172`）在落盘时归一回 8787，避免跨重启连错端口；
- 环境变量：`WTE_GATEWAY=off` 关闭网关，`WTE_GATEWAY_PORT` 指定起始端口。

### 1.2 鉴权

| 凭据 | 生成 | 存储 | 使用方 |
|---|---|---|---|
| 动态 token | 启动时 UUID×2（256 bit） | 仅内存 `OnceLock` | 本机 Rust 客户端 |
| 外部固定 Key | `gateway_external_key_get` | DPAPI `secrets/gateway-key.bin` | Cursor / Cline / 任意 OpenAI SDK |

`/v1/chat/completions` 接受两者其一，不匹配 → 401。

### 1.3 路由

`gateway/router.rs:58-100`：

| 路由 | 方法 | 作用 |
|---|---|---|
| `/health`、`/v1/health` | GET | 健康检查 |
| `/v1/models` | GET | 模型列表 |
| `/v1/chat/completions` | POST | OpenAI 兼容对话（流式 / 非流式） |
| `/v1/usage` | GET | 配额用量 |
| `/v1/provider-health` | GET | 渠道健康度 / 延迟 / 成功率 / 频控 / 厂商日额度 |
| `/api/market/plugins` | GET | 插件市场索引 |
| `/api/market/download/:id` | GET | 插件下载 |
| `/v1/ws` | GET | 多端协同 WebSocket |
| `/v1/multimodal` | GET | 手机端页面 |
| `/v1/multimodal/pair` | GET | 配对码 / 二维码 |
| `/v1/mobile/*` | GET | 手机静态资源 |

中间件：
- CORS 白名单：`tauri://localhost`、`https://tauri.localhost`、`http://localhost:1420`、`http://127.0.0.1:1420`；
- `remote_guard`：非可信来源且未开启“允许公网访问” → 403。

### 1.4 多源调度

`gateway/catalog.rs`：

- 内置 **28 款免费模型** seed（`builtin_seed()`），按 `source` 决定鉴权方式与优先级：
  - `ovh` priority 1 < `kilo` 2 < `pollinations` 3 < 其它 4；
- 用户私有渠道来自 `providers.json`，`channel_id` 非空即视为私有；
- V9.0 巡航发现池（`discovered_pools.json` 中 `verified=true`）以 `source="discovered"`、`priority=6` 追加在后，不抢内置池主调度位；
- `interleave_candidates()`：跨 source 混合，避免单一 source 抖动全灭。

`gateway/upstream.rs`：

```
auto/fast 候选链
  → 私有优先（channel_id 非空）
  → 私有内部按 priority
  → 同类按 health.score 降序
  → 跳过熔断 / 降级 / 厂商日额度 / 频控
  → 第一轮健康渠道全灭 → 第二轮对降级渠道半开探测（≤2 个）
```

- 首字超时：普通 `FIRST_TOKEN_TIMEOUT`，fast 更短；
- 成功记延迟 EMA + 健康缓存；失败按状态码决定是否降级 5 分钟；
- V9.0：402 / 响应体额度错误 → 30 分钟长冷却；429/408/5xx/连接失败 → 5 分钟；4xx 配置错误不冷却；
- V9.0：首帧若为 `insufficient_quota` 等额度错误，HTTP 200 也直接换下一个节点；
- 两轮全灭返回友好提示（不透出底层 402/429），并由巡航引擎记 `exhausted` 事件；
- 私有节点再多也给免费池留至少一次兜底机会（`upstream.rs:247-254`）。

### 1.5 健康 / 熔断 / 限流 / 配额 / 厂商预算

| 模块 | 作用 |
|---|---|
| `health.rs` | 成功率 + 延迟打分，`ProviderHealthPool` |
| `circuit.rs` | 渠道级熔断，失败冷却 |
| `ratelimit.rs` | 单渠道窗口频控，防 IP 被封 |
| `budget.rs` | 渠道级每日 Token 预算（FreeLLMAPI 式分散；吃干即跳过，跨天重置） |
| `quota.rs` | 设备级每日请求数 / Token 估算，跨天重置 |

厂商预算键：内置节点按 `source` 聚合（`openrouter` 与 `kilo` 共用一手额度），
私有节点按 `channel_id` 独立记账；默认 `ovh 40k / kilo 35k / pollinations 25k`
（合计 ≈ 设备日配额），私有与需自有 Key 的渠道默认不限。
可用 `WTE_BUDGET_<渠道键>` 覆盖（设 `0` = 不限）。

### 1.6 密钥安全

- 私有 Key 使用 Windows DPAPI 加密落盘到 `%APPDATA%/WebToExeLhm/secrets/`；
- 配置文件只存 `apiKeyRef`，明文不进磁盘、不进日志；
- 统一算力调度台只显示节点名称与健康度，不显示 endpoint / Key；
- 修改密钥通过节点旁齿轮跳回极客保险箱。

### 1.7 V9.0 免费算力巡航引擎

`gateway/cruise.rs` + `commands/cruise.rs` + `components/hub/CruiseConsole.vue`：

| 能力 | 实现 |
|---|---|
| 后台雷达 | `spawn_cruise()`：启动 90s 后首次，之后每 6h；GitHub/Gitee 搜 `free-api` / `llm-proxy` → README 解析 → `/v1/models` 探活 → `discovered_pools.json` → `reload_pool()` |
| 冷却复探 | 每 3min 对 `source=discovered` 的 degraded 节点探活，通则 `note_success` 恢复调度 |
| 失败分类 | `FailureKind::{Cooldown{long}, NoRetry, Transient}`；402 长冷却、429/5xx 短冷却、4xx 不惩罚 |
| 自动领取 | `cruise_claim` 向 web-chat Webview 注入点击脚本；`cruise_claim_report` 回传额度；暴露 BaseURL/Key 时 `import_claimed_pool` 探活并 DPAPI 加密入池 |
| 统计/事件 | `cruise_stats.json` 每日账本（跨天清零）+ 200 条环形事件流 |
| 控制台 | 扩展中心「🚀 巡航引擎」Tab：今日新池 / 已领额度 / 健康节点 / 事件流 / 冷却节点 / 一键复探 / 一键领取 |

完整设计、边界与测试见 [11 免费算力巡航引擎](11-free-compute-cruise-engine.md)。

## 2. 多端协同（WebSocket）

`gateway/ws.rs`：

- 协议版本 `PROTOCOL_V = 1`；
- 帧信封：`{ v, type, id, ts, payload }`；
- 帧类型：`hello | auth | auth_result | heartbeat | ping | pong | task | task_ack | stream | done | error`；
- 配对：一次性 token，TTL 120s，用后即焚 + 防重放哈希窗口 60s；
- 会话：默认 1 小时，心跳 20s，60s 无响应断连；
- 指令白名单：`task:start | task:status | artifact:list | artifact:get | screen:capture | file:push | file:pull`；
- 速率：单会话 task ≤ 5 次/分钟；
- 流式回传上限 8MB。

主脑桥：
- `OrchestratorBridge` trait（`ws.rs:416-426`）；
- `lib.rs:853-885` 的 `RealOrchestratorBridge` 在网关启动后 1.5s 安装；
- `InMemoryDispatcher` 优先级：主脑桥 → 真实 g++（`find_gpp_exe().is_some()`）→ demo 任务。

> ⚠️ 当前 `RealOrchestratorBridge::spawn_orchestrator` 只发启动 ack 并调用 `FallbackDispatcher` 编译 Hello World，没有真正把 prompt 转进本地 orchestrator/LLM。详见 [07 审计](07-v85-audit.md)。

## 3. 插件系统

### 3.1 目录与契约

插件位于 `%APPDATA%/WebToExeLhm/plugins/<id>/`，核心清单 `plugin.json`：

```json
{
  "id": "...",
  "name": "...",
  "version": "1.0.0",
  "runtime": "cli | exe | rpa | builtin",
  "entry": "...",
  "methods": ["..."],
  "interaction": "cli | gui",
  "enabled": true
}
```

契约细节见 `docs/plugin-contract.md`。

### 3.2 安装与安全

`commands/plugins.rs`：

| 命令 | 作用 |
|---|---|
| `get_plugins` | 扫描插件目录 |
| `install_plugin_zip` | 解压安装，防 Zip Slip / symlink 逃逸，必须有 `plugin.json` |
| `install_plugin_from_url` | 从 URL 下载安装 |
| `toggle_plugin` / `uninstall_plugin` | 启停 / 卸载 |
| `call_plugin_method` | 调用插件方法 |
| `web_to_plugin` | 网页 → 插件 |
| `exe_to_plugin` | 本地 EXE → 插件 |
| `api_to_plugin` | API/MCP → 插件 |
| `scavenge_skill` / `confirm_scavenge_skill` | 自动吞噬技能（两阶段确认） |
| `assemble_combo_skill` | 组合技能 |

安全红线：
- Zip 只允许解压到插件目录内，拒绝 `..`、绝对路径、盘符、符号链接；
- 键鼠动作裸暴露 → `PLUGIN_CONTRACT_UNSAFE`（`security/gate.rs:214`）；
- DPAPI 密钥保险箱：`secret_save` / `secret_load` / `secret_clear`。

### 3.3 插件运行时

`plugin_runtime.rs`：

- 每次 `call_plugin_method` 拉起新进程：`spawn → handshake(5s) → 方法调用 → kill`；
- NDJSON 单行帧，stdin 请求 / stdout 响应 / stderr 日志；
- 流式方法：`params.delta` → `plugin://stream`，`params.done` 或 `error` 结束；
- 同插件同一时刻仅一个请求，并发第二个 `PLUGIN_BUSY`；
- 增量间隔 >30s 或总时长 >600s → kill + `PLUGIN_RPC_TIMEOUT`；
- 看门狗：单次调用 30s / 内存 200MB → `PLUGIN_RESOURCE_EXCEEDED`；
- 退出前 `kill_all_pooled_processes()` 清理常驻插件。

### 3.4 DSH Market / MCP 预设

| 模块 | 作用 |
|---|---|
| `commands/dsh_market.rs` | 只读元数据列表 / 搜索 / 详情，不预安装 |
| `commands/mcp_presets.rs` | 内置 CodeGraph / Graphify 预设：precheck / install / run / analyze |
| `gateway/market.rs` | 插件市场索引轮询与下载 |

MCP 适配器采用标准 JSON-RPC stdio：`initialize → tools/list → tools/call`，按请求 ID 匹配 NDJSON 响应。

### 3.5 能力升级中心（按常用任务）

`commands/upgrade_center.rs`：

| 命令 | 作用 |
|---|---|
| `check_installed_updates(domains)` | 只读巡检已装技能/插件的上游更新；`domains` 为空 = 手动全量 |
| `upgrade_installed(kind, id)` | 用户确认后升级：技能备份→重装→失败回滚；插件原子替换+回滚 |

设计约束：
- **不随机搜索**：只检查有来源回执的已装项（技能 `.source.json` / 插件 `.contract.json` 的 `repo`）；
- **按常用任务过滤**：前端把任务画像 top 域（game/data/network/vision/audio/tool）传入，域名不匹配的已装项不巡检；
- **只读巡检**：Gitee 技能比对上游 `prompt.md` 字节，GitHub 插件比对最新 commit 时间（1 次请求/项）；
- **静默降级**：离线 / 限流 / 404 只少一条候选，不报错；
- 前端 `stores/upgradeCenter.ts` 负责 24h 节流、启动延迟触发、忽略记忆（按版本签名）、升级卡交互；
  任务画像来自 `stores/taskProfile.ts`（只记真实 `requirement.analyze` 的任务域与真实能力缺口）。

## 4. 技能系统

`skills.rs`：

- 内置技能写入 `%APPDATA%/WebToExeLhm/skills/`，首次启动 `ensure_default_skills()`；
- 内置技能版本 **`BUILTIN_SKILL_VERSION = 23`**，内置技能 **54** 个（正文在 `src-tauri/src/skills/builtin_docs.rs`，纯数据；新增/删改时同步数组长度与版本号）；
- 另有工程技能（`eng_skills.rs`）、开发专家技能（`dev_expert_skills.rs`）、游戏开发 80 技能（`gamedev_skills.rs`）按需挂载；
- 升级时旧文件备份保留，自定义内容不丢；
- 外部技能：`pick_skill_package` / `install_skill_package` / `uninstall_skill`；
- Gitee/GitHub 搜索：`search_gitee_skills` / `search_skill_repos` / `install_skill_from_gitee`；
- Gitee 安装成功后写 `skills/<id>/.source.json`（source/owner/repo/installedAt），供能力升级中心巡检；
- 技能元数据：`name` / `description` / `language` / `role` / `workflow` / `success_metrics`。

技能与语言映射：
- `cpp_console` / `cpp_gui` / `cpp_qt` → cpp；
- `python` / `python_gui` → python；
- `mobile_web` / `bigdata_dashboard` / `kid_*` / `css_*` / `svg_*` / `gsap_*` → html；
- V8.5 新增 `rust_web3` / `go_backend` / `embedded_c` **暂无语言映射与构建器**。

## 5. Token 福利雷达

`commands/welfare.rs`：

三级兜底：

| 层级 | 来源 | 说明 |
|---|---|---|
| Tier1 | `resources/default_tokens.json` | 编译期内嵌，8 家主流平台静态兜底 |
| Tier2 | 正则提取 | 命中「赠送 X 万 Token / 赠送余额 / 免费模型」等固定字眼，确定性零幻觉 |
| Tier3 | 本地免费池 LLM | SPA 页面正文少时，Scrapling 渲染后用免费池按严格 JSON Prompt 提取 |

规则：
- 正文 <400 字视为 SPA 空壳，静默跳过，避免浪费 LLM 额度；
- LLM 输出必须为严格 JSON 数组，解析失败不臆造、只记 error；
- 判重：同活动链接或「同平台 + 同额度文案」；
- ID：`radar-<平台词>-<链接哈希>`；
- 追加模式，不覆盖已有活动；
- 新活动只做信息标记，不包含翻卡、等级或连续领取状态；
- 实际领取与到账以平台官方页面和控制台为准，本地不保存领取记录、不推导可调度余额。

命令：`welfare_load` / `welfare_sync` / `welfare_verify` / `welfare_radar`。

## 6. 发布与自动更新

### 6.1 打包

`tauri.conf.json`：

- `productName: WebToExeLhm`；
- `bundle.targets: ["nsis"]`；
- `createUpdaterArtifacts: true`；
- `beforeBundleCommand: node scripts/sign-self-before-bundle.mjs`；
- NSIS `installMode: currentUser`，简体中文；
- `webviewInstallMode: embedBootstrapper`。

### 6.2 签名

- 安装包与更新包使用 minisign / Ed25519；
- `src/bin/wte_sign.rs` 签名工具；
- release 版启动最早期 `gateway::integrity::verify_self_integrity()` 验签自身，被篡改拒绝启动；
- 签名必须按最终二进制字节原样签，禁止先改 MIME 表再签。

### 6.3 更新清单

- `updater/latest.json` / 根目录 `latest.json`；
- 更新端点：
  - `https://gitee.com/WebToExe/WebToExeLhm/raw/main/updater/latest.json`
  - `https://gitee.com/WebToExe/WebToExeLhm/raw/master/updater/latest.json`
- `commands/publish.rs` / `publish_release`：Gitee 发布；
- `updater_manifest.rs`：生成并写入 Gitee Contents。

### 6.4 联邦自愈

`reports.rs`：

- 本地采集崩溃/报错 → 隐私黑名单剔除（邮箱/IP/盘符/MAC/token）→ pending；
- 手动/自动上报到 `liuhongming88/WebToExeLhm-reports`；
- 启动后拉取 `reports-index.json` → minisign 验签 → 白名单热重载；
- 验签不过或网络失败一律静默跳过，绝不应用未验签内容。

## 7. 手机遥控 / APK

| 能力 | 实现 |
|---|---|
| 局域网直连 | `remote_probe` 用 UDP connect 探测真实网卡出口 IP |
| 跨网 | Tailscale 虚拟 IP / Cloudflare Quick Tunnel（`commands/tunnel.rs`） |
| 手机页面 | `/v1/mobile` 静态资源 + `/v1/multimodal/pair` 配对 |
| APK 生成 | `build_mobile_apk` + `ApkBuilder` + `apk_sign.rs` |
| 扫码连接 | 手机端 `html5-qrcode`，支持 URL / JSON / 纯参数串 |
| ADB | `adb_check` / `adb_install` |

APK 模板位于 `app/src-tauri/resources/mobile/` 与 `plugins/`，WebView 壳需声明 CAMERA 权限并重写 `WebChromeClient.onPermissionRequest`，否则扫码会失败。

## 8. 已知问题（详见 07）

1. 主脑桥未真正转发 prompt，跨端任务只编译 Hello World。
2. `gateway/ws.rs` 仍保留 demo 任务分支（无桥无 g++ 时）。
3. `rust_web3` / `go_backend` / `embedded_c` 技能无构建器。

## 9. V9.1–V9.3.1 生态增量

- **exe 插件**：拖入 exe / 快捷方式自动识别路径并注册为插件；LOLBins 黑名单命中时导入即拒（`commands/exe_plugin.rs`、`exe_analysis.rs`）。插件运行时补强权限声明与沙箱隔离，安装侧增加签名校验入口。
- **Office / PDF / 海报**：`office_kit.rs`（docx/xlsx/pptx）、`pdf_kit.rs`（文本抽取）、`poster_kit.rs`（海报导出 PDF）。
- **自动任务**：`agent_schedule.rs` 提供持久化任务表与调度循环；与工具 `schedule_task` 打通，可无人值守执行。
- **多智能体办公室 / 圆桌**：`experts.rs`（16 专家 / 3 团队）、`roundtable.rs`；办公室实时展示员工状态，阶段验收通过后交棒。
- **模型统计**：`model_stats.rs` + `kernel::TaskLedger` 汇总调用数、耗时、Token、金额；设置页展示。
- **发布与报告**：`publish.rs` / `gitee_tokens.rs`（Release 附件上传 token 走 URL 查询参数）、`reports.rs`（问题上报）。
- **网关**：路由保持 11 条；免费池、402/429 冷却与发现池机制沿用 V9.0 设计。
4. 编译参数 TOML 档位仍是 TODO（`orchestrator.rs:1469-1489`）。
5. 网关绑定 `0.0.0.0`，依赖 `remote_guard` 兜底；公网开关误开时暴露面需注意。
