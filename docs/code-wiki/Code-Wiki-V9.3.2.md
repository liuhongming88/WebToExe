# WebToExeLhm Code Wiki（V9.3.2 · 单文件总览）

> 本文件是**单文件版完整 Code Wiki**，覆盖项目整体架构、主要模块职责、关键类与函数、依赖关系、运行/构建方式。
> 与 `docs/code-wiki/README.md`（分章索引）互补：本文件给「一张图看全貌」，分章文件给「深入某一块」。
>
> - 代码基线：`9.3.2`（产品版本 `V9.3`）
> - 技术栈：**Tauri 2 + Rust + Vue 3 + Pinia + TypeScript**，内嵌 **axum** 网关
> - 核对方式：直接阅读源码 + 目录统计（2026-12-17 当日）；规模口径以 `app/src/data/qa-stats.json`（`npm run qa:stats` 生成）为权威
> - 仓库当前分支：`fix/ui-tooltips-dialogs-batch`（工作区另有 3 个未提交改动，见 §13）

---

## 1. 一句话定位

把「一句中文需求」变成「可运行的 Windows EXE / 安卓 APK」的**工业级多智能体工作台**：

```
需求（自然语言）
  → 意图理解 → 技能挂载 → 代码生成（网页 RPA 或 API 直连）
  → 落盘 → 本地编译（C++17 / Python / H5→EXE / H5→APK）
  → 编译自愈 → 运行验证 → 产物交付（dist/*.exe 或 *.apk）
```

产物覆盖：Windows 控制台 EXE（MinGW g++ 17）、Win32 GUI EXE、Qt 桌面、大屏/网页 EXE（HTML 套壳）、Python EXE（PyInstaller）、安卓 APK（预置 WebView 壳重打包）。

---

## 2. 技术栈与依赖

### 2.1 前端（`app/`，TypeScript + Vue 3）

| 依赖 | 版本 | 用途 |
|---|---|---|
| vue / vue-router | ^3.5 / ^4.5 | UI 框架与路由 |
| pinia | ^2.3 | 全局状态（129 个 store） |
| @tauri-apps/api | ^2.2 | IPC 调用 |
| @tauri-apps/plugin-{dialog,notification,process,updater} | ^2.x | 对话框/通知/进程/自更新 |
| monaco-editor | ^0.57 | 代码编辑器 |
| highlight.js / markdown-it | ^11 / ^15 | 代码高亮 / Markdown 渲染 |
| @xterm/xterm | ^6 | 内嵌终端（开发者模式） |
| three / qrcode | ^0.169 / ^1.5 | 3D 预览 / 手机配对二维码 |
| vitest / vue-tsc / vite | ^3.2 / ^2.2 / ^6 | 测试 / 类型检查 / 构建 |

### 2.2 后端（`app/src-tauri/`，Rust）

核心依赖（`Cargo.toml` 节选）：

| 依赖 | 用途 |
|---|---|
| tauri 2（features: unstable, tray-icon, protocol-asset…） | 桌面壳 + 托盘 + 自定义协议 |
| axum 0.7（+ ws） / tower-http | 内嵌 OpenAI 兼容网关 + WebSocket 多端 |
| tokio（full）/ reqwest（rustls, stream, multipart） | 异步运行时 / HTTP 客户端 |
| serde / serde_json | 序列化 |
| minisign 0.10 / rsa / sha2 | Ed25519 签名验签 / 加密 |
| pelite / image / png | EXE 解析 / 图标资产 |
| portable-pty | 内嵌 PTY 终端 |
| lopdf（default-features=false） | 原生 PDF 读取 |
| windows-sys 0.59 / windows 0.62 | Win32 FFI（注册表/进程/UI Automation/OCR） |
| zip / sevenz-rust / walkdir / dirs / uuid / regex / thiserror | 打包 / 文件 / 通用 |

- 发布 profile：`opt-level=2, lto=true, strip=true, codegen-units=1`。
- 多 binary：主程序 `web-to-exe` + `wte-evolve-launcher-*`（自进化启动器）+ `wte-evolve-cli`（无 UI 进化 CLI）。

### 2.3 打包/发布

- NSIS 安装包（`currentUser` 安装，内嵌 WebView2 bootstrapper）。
- 发版只走 `app/scripts/build-release.ps1`（强制签名私钥、清旧 `.sig`、构建后验签）。
- 更新：`latest.json`（Gitee）+ minisign Ed25519 签名；运行时校验自身签名（fail-open）。

---

## 3. 整体架构

### 3.1 分层

```
┌───────────────────────────────────────────────────────────────┐
│  Vue 3 前端（app/src）                                         │
│   views（2）· components（98）· stores（129）· api（28）· utils（85）│
│   ├─ 专业模式 MainLayout（三栏：左控制台/中 AI 网页/右代码产物日志） │
│   ├─ 开发者模式 DevTerminal（纯 API 直连 + 工具闭环）            │
│   └─ 儿童模式 / 心流模式                                        │
└───────────────┬───────────────────────────────────────────────┘
                │ Tauri IPC（generate_handler! 注册 444 个 command）
┌───────────────▼───────────────────────────────────────────────┐
│  Rust 后端（app/src-tauri/src，178 个 .rs，约 12.8 万行）        │
│  ├─ commands/（64 文件）—— IPC 命令层（构建/网关/插件/环境/文件…）│
│  ├─ builder/（11 文件）—— cpp17 / python / web_exe / apk 流水线 │
│  ├─ gateway/（17 文件）—— 内嵌 axum 网关 + 免费池巡航 + WS 多端   │
│  ├─ brain/ + brain.rs —— 主脑协议 + 副大脑（报错清洗）+ 意图       │
│  ├─ kernel/（7 文件）—— L6 任务预算 + 反思 + Driver 判停           │
│  ├─ evolve/（7 文件）—— 自进化沙箱 / 构建链 / 补丁应用             │
│  ├─ security/（4 文件）—— 安全门 / 红线 / 预算帽                  │
│  └─ orchestrator.rs / skills.rs / plugin_runtime.rs …          │
└───────────────┬───────────────────────────────────────────────┘
                │ 本地工具链（MinGW g++ / Python / Qt / Node / APK 壳）
                ▼
        dist/<产物>.exe · app.apk · 构建日志 / 探针 / 签名
```

### 3.2 进程模型

- **单 Tauri 进程**：`app/src-tauri/src/main.rs` → `lib.rs::run()`。
- 启动顺序（`main.rs`）：
  1. `kill_leftover_instances()`：杀同名残留 `web-to-exe.exe`（防 WebView2 用户数据目录锁冲突）。
  2. `enable_per_monitor_dpi()`：PerMonitorV2 DPI 感知，避免三处坐标口径不一致。
  3. `web_to_exe_lib::run()`：进入 Tauri runtime。
- `run()` 内装配 `AppState`（工具链 Manifest、多站点网页适配器、安装/构建取消标志、yield 输出缓存）、托盘、通知插件、内嵌网关、各类后台任务。
- 窗口 `visible:false` + `decorations:false`（自绘标题栏）；前端首帧回执 `app_front_ready` 或 1200ms 兜底定时器谁先到都只 `show()` 一次（`reveal_main_window`），消除启动黑屏。
- 开机自启（`--autostart`）默认**静默驻托盘**，不弹前台窗口；用户主动唤出走 `reveal_main_window_by_user`。

### 3.3 三种工作模式（+ 心流）

| 模式 | 面向人群 | 生成通道 | 关键入口 |
|---|---|---|---|
| 🛠 专业模式（默认） | 普通用户 | 内嵌 AI 网页（DeepSeek/豆包/通义 RPA 抓码） | `components/layout/MainLayout.vue` + `stores/agent.ts` |
| 🚀 开发者模式 | 技术人员 | OpenAI 兼容网关 + 工具闭环（纯 API） | `components/DevTerminal.vue` + `stores/devmode.ts` |
| 👦 儿童模式 | 孩子 | 极简 UI + 游戏模板 + 同一条构建流水线 | `KidHome.vue` |
| 🌊 心流模式 | 小白 | 隐藏代码/日志，只留「提需求→运行」 | 专业模式的 UI 降级态 |

---

## 4. 目录结构与规模

### 4.1 仓库根目录（关键项）

```
E:\WebToExe 工业级多智能体工作台\
├─ app/                 # 前端 + Tauri 后端（核心工程）
├─ docs/                # 大量文档（FEATURE_SUMMARY、code-wiki/、验收报告…）
├─ agents/              # Agent 相关（另有根级零散脚本/日志/安装包）
├─ scripts/             # 被 .gitignore 忽略（发版脚本应在 app/scripts/）
├─ updater/             # latest.json 等更新产物
├─ dist/                # 产物
├─ README.md / AGENTS.md / LICENSE
└─ *.log / tmp_*.txt / *.json / 安装包  # 大量临时/构建产物（见评审文档 §3）
```

### 4.2 前端 `app/src`（当日实计数）

| 目录 | 文件数 | 职责 |
|---|---|---|
| stores/ | 129 | Pinia 状态（编排/构建/工具/技能/插件/记忆…） |
| components/ | 98 | 布局 + 各功能面板组件 |
| utils/ | 85 | 纯函数与领域逻辑（意图分类、技能脑、安全扫描、网页搜索…） |
| api/ | 28 | IPC invoke 封装（按领域分 modules/） |
| views/ | 2 | 路由页（SettingsView、VideoView 懒加载） |
| composables/ | 1 | 组合式函数 |
| data/ | 1 | 静态数据（qa-stats.json、skillRoute.json 等） |

### 4.3 后端 `app/src-tauri/src`（178 个 .rs，规模 Top 12）

| 文件 | 约行数 | 职责 |
|---|---|---|
| brain.rs | ~6035 | 副大脑（报错清洗）+ 主脑协议 `brain_protocol_build` + 代码生成/审查/辩论；免费池与通道路由已拆到 `brain/free_pool.rs`、`brain/routing.rs` |
| skills.rs | ~4460 | 内置技能库 + 路由（正文常量拆至 skills/builtin_docs.rs） |
| orchestrator.rs | ~4260 | 主脑调度协议（`BRAIN_PROTOCOL_SYSTEM`、动作解析、护栏原语） |
| plugin_runtime.rs | ~3670 | 插件进程池（LRU）/ JSON-RPC / 看门狗 |
| lib.rs | ~2400 | 模块声明 + `AppState` + 启动/托盘/窗口/双实例护栏 |
| agent_schedule.rs | ~2210 | 用户级定时任务 / webhook / 自启 / 补跑 |
| reports.rs | ~1680 | 联邦问题报告（脱敏/去重/上行） |
| office_kit.rs | ~1420 | OOXML 纯库读写 docx/xlsx/pptx（摆脱 WPS COM） |
| clipboard_watch.rs | ~1150 | 剪贴板监听（图片/文本自动采集） |
| roundtable.rs | ~1050 | 全自动圆桌会议（编译失败多角色讨论） |
| anthropic.rs | ~870 | Anthropic 兼容协议客户端 |
| hindsight.rs | ~810 | 四层记忆内核（事实/经历/观测/心智模型） |

子目录：`commands/`（64）、`gateway/`（17）、`builder/`（11）、`kernel/`（7）、`evolve/`（7）、`bin/`（7）、`brain/`（7）、`security/`（4）、`capability/`（4）、`toolchain/`（3）、`lsp/`（2）、`route/`（2）、`skills/`（1）、`quota_core/`（1）。

---

## 5. 后端模块职责（Rust）

### 5.1 核心调度与智能体

- **orchestrator.rs**：主脑协议。定义 17 种 JSON 动作（`write_file / apply_patch / edit_files / finish / list_dir / read_file / search_code / run_test / ask_user / install_mcp / mcp_run / mcp_tool / update_plan / summon_expert / summon_expert_team / set_minimal_mode / summon_experts`），内置 29 条「铁律」System Prompt（`BRAIN_PROTOCOL_SYSTEM`），以及 `DEFAULT_MAX_TURNS=8`、动作解析与 stderr 清洗。
- **brain/ + brain.rs**（`brain.rs` 已被拆成 1 个主文件 + 4 个功能子模块，2026-12-17 起）：
  - `brain_protocol_build`：生产主循环（由 `kernel::Driver` 统一判停/记账/反思）。
  - 副大脑：编译报错清洗（60s 超时 + 2 重试 + 免费池/正则兜底），失败不影响主流程。
  - `brain/free_pool.rs`：内置免费池。`FREE_POOL_MARKER`、`FREE_POLL_URL`/`FREE_OVH_URL` 两级降级、`chat_free_pool*`（非流式/流式）、`free_pool_once`/`free_pool_stream_once`、`free_pool_cfg`、`is_free_pool`；每级都先过 `quota_core::reserve_for` 预留，拿不到就不发请求。**通道级冷却**：429/402/4xx/5xx 后该通道冷却 10 分钟直接跳过（`free_provider_cooling`），连接超时与解析失败不冷却。**失败原因如实化**：两条循环各自收集 `reasons`，由 `free_pool_failure_message` 输出真实状态码与通道名（历史坑是统一谎报「响应超时」，把付费墙误诊成网络问题）。**免费算力来源开关**：`FreePoolRoute { Direct, Gateway }` + `free_pool_route(cfg)` 读 `BrainConfig.free_pool_mode`（2026-12-18 起**默认 `gateway`**：无 Key 场景落本地 8787 网关，由 `brain.rs::gateway_free_cfg` 构造配置，预算/熔断/记账生效且不再二次外跳；显式 `direct` 保留旧行为——直连境外匿名池）。
  - `brain/routing.rs`：通道路由与熔断。`auto_channel_ring`（轮询环，自有 Key 优先、本地免费网关压尾）、`auto_route_cfg`、`record_api_provider`/`provider_score`（健康度评分）、`block_provider`/`is_provider_blocked`（402 冻结，TTL 600s，落 `provider_block.json` 重启仍生效）、`is_multimodal_request`/`model_supports_vision`。
  - `brain/intent.rs`、`brain/tools.rs`：意图与工具白名单。
  - 全局仍留在主文件：单并发闸门 `CHAT_GATE`、`BRAIN_FAIL_STREAK` 快速降级、`MAX_TOKENS_GENERATION=16384`。
- **kernel/**：`Driver`（生产循环判停）、`TaskBudget`（任务预算）、`Reflector`（反思）、`Ledger`（账本）、`Domain`/`Config`/`run_state`（L6 经济性与运行态）。
- **route/**：任务难度打分 → 模型档位路由（已接线：`brain.rs` 把档位写进请求体 `wte_tier`，`gateway/router.rs` 读取并剥离后据此调整候选顺序）。
- **capability/**：能力注册/裁决、任务计划与执行器。
- **experts.rs / roundtable.rs**：领域专家召唤、圆桌会议（编译失败时召集 @PM/@Architect/@Coder/@QA/@Healer 讨论）。

### 5.2 网关与算力

- **gateway/**：内嵌 axum HTTP 服务器，`127.0.0.1:8787`（占用自增至 8791），OpenAI 兼容（`/health /v1/models /v1/chat/completions /v1/usage /v1/provider-health /v1/ws`）。
  - `gateway_token()`：启动自签发动态 token（同进程内存，不落盘），防白嫖。
  - `cruise.rs`：免费算力巡航引擎（全网雷达 / 自动领取 / 402/429 冷却 / 健康切换）。
  - `upstream.rs` / `circuit.rs` / `quota.rs` / `ratelimit.rs`：多源调度、熔断、配额、限流。候选链顺序为 `interleave_candidates`（跨源混合防单源全灭）→ `selectable_candidates`（付费红线）→ 健康度排序 → `tier_preferred`（难度档位）→ `deprioritize_reasoning`（推理模型后移）。
  - `ws.rs`：WebSocket 多端协同（手机遥控，指令白名单）。
  - `router.rs`：`build_router` + `GatewayState`。

### 5.3 构建与工具链

- **builder/**：`Cpp17Builder` / `PythonBuilder` / `WebExeBuilder`；`apk.rs`+`apk_sign.rs`（APK 重打包+签名）；`dep_fetch.rs`（依赖拉取）；`local_patch.rs`（增量补丁）；`smoke.rs`（冒烟）；`yield_io.rs`（增量输出缓存）；`audit.rs`。
  - `product_name()`：产物命名（读 `.wte/meta.json` 的 `product`/`productTitle`/`title`，物理名与展示名解耦）。
- **toolchain/**：MinGW / Qt / Node / Python 检测、版本管理、镜像源、`get_env_health / ensure_runtime / fix_all_env`。
- **commands/build.rs**：`start_build()` 构建分派；`guard_web_carrier()`（交付契约守卫：声明 Web 但只有 C++ 源码 → fail-closed `DELIVERY_CONTRACT_VIOLATION`）；`ProbeResult`（运行探针：交互检测/秒退检测/GUI 像素抓取）。

### 5.4 插件、技能、生态

- **plugin_runtime.rs**：插件进程池（LRU 3 个）、JSON-RPC / NDJSON、看门狗（超时/内存超限强杀）。
- **commands/plugins.rs / exe_plugin.rs / mcp_hub.rs / mcp_presets.rs / connectors.rs**：四种插件形态（本地 EXE / 网页插件 / Skill 包 / API·MCP）+ exe 插件导入黑名单 + MCP Hub。
- **skills.rs + skills/builtin_docs.rs**：内置技能（54 + gamedev 80）与路由（`skillRoute.json`）。
- **skill_brain.rs**：三仓库技能搜索 + frontmatter 解析。

### 5.5 安全、自愈、自进化

- **security/**：`gate.rs`（一次性 Token 审批门，键鼠/剪贴板/窗口前置动作）、`redline.rs`（红线：禁删文件/格式化/改系统配置）、`budget_cap.rs`。
- **evolve/**：`sandbox.rs`（三档沙箱：只读/工作区/全权）、`build_chain.rs`（通用构建链识别 cargo/dotnet/go/npm/tsc/cmake/make/py）、`apply.rs`（补丁应用+回滚）、`agent.rs`（受限动作循环）、`compile.rs`、`manifest.rs`。
- **clipboard_watch.rs / reports.rs / memory.rs / hindsight.rs**：剪贴板采集、联邦报告、三类长期记忆、四层记忆内核。

### 5.6 其它

- **office_kit.rs / pdf_kit.rs / poster_kit.rs**：OOXML 纯库 Office、原生 PDF、海报导出。
- **agent_schedule.rs**：定时任务（简化 cron）+ webhook（8797）+ HKCU 自启 + 离线补跑。
- **lsp/**：内建 LSP Server 会话（JSON-RPC over stdio），documentSymbol/workspaceSymbols。
- **web_sites.rs / qt.rs / workspace.rs / window_state.rs / crash_diag.rs / model_stats.rs / publish.rs / updater_manifest.rs** 等。

---

## 6. 前端模块职责（Vue / Pinia）

### 6.1 路由与布局

- `router.ts`：3 条路由 `/`（MainLayout）、`/settings`（SettingsView）、`/video`（懒加载，仅 OpenMotion 显式接入后开放）。`beforeEach` 在切离工作台时提前隐藏原生子 Webview（1.5s 超时兜底）。
- `App.vue`（根组件）→ `components/layout/MainLayout.vue`（三栏主布局）。

### 6.2 关键 Store（编排链）

| Store | 职责 |
|---|---|
| `orchestrator.ts` | **需求唯一入口** `dispatch()`：分类 → 派发 → 熔断/自愈仲裁 → 状态广播 |
| `requirement.ts` / `requirement/*` | 需求分析师：`analyzeIntent()`、`classifyUserIntent()`、能力探测、三态决策、反问契约 |
| `skills.ts` | 技术栈主管：技能语义加权挂载 / 手动锁定 |
| `agent.ts` | 项目经理：拼 Prompt、RPA 抓码、编译、回传报错；`routeAndSend()` |
| `devmode.ts` | 开发者模式：`generateWithTools()` 工具闭环 |
| `toolLoop.ts` | 模型工具循环 `runModelToolLoop()` |
| `toolRegistry.ts` | 工具注册表：`executeTool()` + `ToolContext`（root/allowedTools/rootLocked/requirement…） |
| `build.ts` | 构建状态机 |
| `guardian.ts` / `healer.ts` | 风控（超时/连续报错熔断）、自举修复 |
| `memory.ts` | 长期记忆沉淀与唤醒 |
| `taskQueue.ts` / `taskGraph.ts` / `scheduler.ts` / `runState.ts` | 多任务排队、任务图、串行调度、断点续跑 |

### 6.3 工具系统（64 个工具）

核心工具：`list_dir / read_file / grep / write_file / apply_patch / syntax_check / build / compile / run_test / ask_user / finish / load_tool / force_extract_web / wte_fetch / auto_install_exe / scavenge_skill / prompt_search / open_app / move_file / delete_entry / check_env / install_env / analyze_ui_style / read_self_source / apply_self_patch / rollback_self_patch / git 只读三件套 + stage/unstage/commit / web_search / batch_tool / probe_command / video_tool_run / exe_plugin_list` 等。

配套机制：渐进式披露（core/on-demand 两层 + `load_tool`）、结构化错误（模型可修正 vs 基础设施）、计划演进（每轮 diff 推流）、护栏（同错 2 次熔断 / 同目标连读 3 次熔断 / 默认 8 轮 / 只读沙箱越界拦截）、单一 owner 能力裁决（`capabilityConcern.ts`）。

---

## 7. 关键类与函数（速查）

> 以「模块位置 + 职责」为主，`path:line` 为定位参考（行号为读取时快照，随提交漂移）。

### 7.1 启动与生命周期

| 符号 | 位置 | 职责 |
|---|---|---|
| `main()` | `src-tauri/src/main.rs:147` | 进程入口：清残留实例 → DPI → `run()` |
| `kill_leftover_instances()` | `main.rs:38` | 杀同名残留实例，防 WebView2 锁冲突 |
| `enable_per_monitor_dpi()` | `main.rs:10` | PerMonitorV2 DPI 感知 |
| `run()` | `lib.rs` | 装配 AppState/托盘/网关/插件，进事件循环 |
| `AppState` | `lib.rs:86` | 全局状态：manifest/adapters/installs/builds/build_output |
| `reveal_main_window()` | `lib.rs:131` | 幂等首次显示窗口（自启静默逻辑） |
| `reveal_main_window_by_user()` | `lib.rs:161` | 用户主动唤出窗口 |

### 7.2 网关

| 符号 | 位置 | 职责 |
|---|---|---|
| `gateway_token()` | `gateway/mod.rs:71` | 自签发动态 token（同进程内存） |
| `build_router()` / `GatewayState` | `gateway/router.rs` | 路由装配与网关状态 |
| `spawn_cruise()` | `gateway/cruise.rs` | 免费算力巡航引擎 |
| `DEFAULT_PORT=8787 / MAX_PORT=8791` | `gateway/mod.rs:51` | 端口与自增上限 |
| `is_reasoning_model` / `capability_tier` | `gateway/catalog.rs` | 推理模型判定（含 `openai-fast`＝GPT-OSS Reasoning 这类名字骗人的）/ 能力档位 |
| `tier_preferred` / `deprioritize_reasoning` | `gateway/upstream.rs` | 档位偏好重排 / 推理模型后移（配额保护，strong+非fast 除外） |

### 7.3 主脑与模型

| 符号 | 位置 | 职责 |
|---|---|---|
| `BRAIN_PROTOCOL_SYSTEM` | `orchestrator.rs:56` | 主脑协议 System Prompt（17 动作 + 29 铁律）；运行时优先读 `%APPDATA%/WebToExeLhm/prompts/brain_protocol_system.md`，文件缺失、<128 字节、或缺 `PROMPT_REQUIRED_RULES` 登记的必需短语，整份回退源码内置默认 |
| `PROMPT_FILES` / `PROMPT_VERSION` / `PROMPT_REQUIRED_RULES` | `orchestrator.rs` | 可外置提示词清单（文件名 + 内置默认）、资产版本戳（改正文同步加一，仅供对账）、每个文件不可删的必需短语 |
| `missing_prompt_rules` / `choose_prompt` | `orchestrator.rs` | 纯函数：前者查缺失铁律，后者决定「用文件还是回退默认」——删了红线短语的文件不能生效 |
| `DEFAULT_MAX_TURNS=8` | `orchestrator.rs:40` | 默认最大轮次熔断 |
| `brain_protocol_build` | `brain.rs` | 生产主循环 |
| `ApiFallback` | `brain.rs:73` | API 兜底生成配置 |
| `FREE_POOL_MARKER` / `MAX_TOKENS_GENERATION` | `brain.rs` | 免费池标记 / 输出保底 |
| `chat_free_pool_with_timeout` / `is_free_pool` | `brain/free_pool.rs` | 免费池补全（额度预留后发请求）/ 免费池判定 |
| `free_pool_route` / `FreePoolRoute` | `brain/free_pool.rs` | 读 `free_pool_mode`，决定无 Key 时走境外直连还是本地网关 |
| `free_provider_cooling` / `cool_free_provider` | `brain/free_pool.rs` | 通道级冷却（429/402/4xx/5xx → 10 分钟不发请求；超时不冷却） |
| `free_pool_failure_message` | `brain/free_pool.rs` | 纯函数：把各级失败原因拼成「通道名 + 真实状态码 + 后续动作」，零原因时明说没有可用通道（不再统一谎报超时） |
| `gateway_free_cfg` | `brain.rs` | gateway 模式下的免费算力配置（本地 8787 + auto + 60s + 禁二次外跳） |
| `auto_route_cfg` / `auto_channel_ring` / `block_provider` | `brain/routing.rs` | 自动择优选路 / 轮询环 / 402 冻结（TTL 600s） |

### 7.4 构建

| 符号 | 位置 | 职责 |
|---|---|---|
| `start_build()` | `commands/build.rs` | 构建分派入口 |
| `guard_web_carrier()` | `commands/build.rs:14` | 交付契约守卫（fail-closed） |
| `ProbeResult` | `commands/build.rs:50` | 运行探针结果 |
| `Cpp17Builder` / `PythonBuilder` / `WebExeBuilder` | `builder/` | 三类构建器 |
| `product_name()` | `builder/mod.rs:24` | 产物命名（读 .wte/meta.json） |

### 7.5 前端

| 符号 | 位置 | 职责 |
|---|---|---|
| `dispatch()` | `stores/orchestrator.ts` | 需求唯一入口（分类→派发→仲裁） |
| `analyzeIntent()` / `classifyUserIntent()` | `stores/requirement*` | 意图识别与分类 |
| `generateWithTools()` | `stores/devmode.ts` | 开发者工具闭环 |
| `runModelToolLoop()` | `stores/toolLoop.ts` | 模型工具循环 |
| `executeTool()` / `ToolContext` | `stores/toolRegistry.ts` | 工具执行与上下文 |
| `routeAndSend()` | `stores/agent.ts` | 专业模式执行体 |

---

## 8. 核心流程：需求 → 交付

1. **需求理解**（`orchestrator.dispatch` → `requirement.analyzeIntent`）：意图分类（闲聊/普通代码/带 UI/超纲/视觉设计）、交付形态判定（控制台 C++/窗口 GUI/Qt/大屏 Web/Python/APK）、低置信度弹澄清面板。
2. **技能挂载**（`skills` store）：54 内置技能 + gamedev 80 按语义加权匹配；`skill_brain` 拿不准时搜三仓库。
3. **生成**：专业模式走网页 RPA 抓码（看门狗 + 断点续写 + 大括号/HTML 完整性安检）；开发者模式走 `devmode.generateWithTools` → `runModelToolLoop` → `toolRegistry.executeTool`。
4. **落盘**：整文件写入 + `apply_patch`（SEARCH/REPLACE，容忍空格缩进差异）+ `edit_files`（多文件原子编辑）。
5. **编译**：`start_build` 按 `src/` 实际扩展名纠正构建类型 → MinGW g++ / PyInstaller / Web→EXE / H5→APK。
6. **验证**：编译报错结构化（missing_header/link_symbol/syntax/encoding…）→ 定点修复指令 → 最多 2 轮自修；运行测试用例（stdin + 期望输出 + 超时）；编译失败触发 `roundtable` 圆桌讨论。
7. **交付**：产物落 `dist/`，命名取中文需求名；产物面板可打开/运行/发布。

---

## 9. 数据流与 IPC

- **IPC 契约**：前端 `api/` 层 `invoke()` → Rust `lib.rs` 的 `generate_handler!` 注册的 444 个 command（`npm run qa:stats` 统计口径）。
- **事件推送**：Rust `Emitter` → 前端订阅（构建进度、日志、远程任务回执、网关巡航事件等）。
- **持久化位置**：`%APPDATA%/WebToExeLhm/`（brain.json、tray_queue.json、plugin.json、personality/、secrets/<id>.bin（DPAPI）、agent_schedule_*.json 等）。
- **端口规划**（避免冲突的既定约定）：
  - `8787–8791`：内嵌网关（占用自增）
  - `8792–8796`：视频接口 / OpenMotion 本地交接
  - `8797–8801`：用户级 webhook 触发（`POST /hook/:taskId`，仅回环）
- **文件总线 / 多端**：WS `/v1/ws` 指令白名单（`task:start/status`、`artifact:list/get`、`screen:capture`、`file:push/pull`），手机扫码配对（6 位码 + 120s TTL + 局域网）。

---

## 10. 运行与构建方式

### 10.1 环境要求

- Windows 10/11 x64；Node.js ≥ 20；Rust stable（MSVC 工具链）；Tauri 2 依赖（WebView2）。
- 本地编译产物依赖：MinGW g++ 13.2（内置管理/自动部署）、Python + PyInstaller（可选）、Qt（可选）、Android 打包无需 SDK（预置壳）。

### 10.2 常用命令（在 `app/` 下）

```bash
npm install                 # 安装前端依赖
npm run dev                 # Vite 开发服务器（devUrl 1420）+ tauri dev
npm run build               # gen-qa-stats + vue-tsc --noEmit + vite build
npm run test                # vitest 全量（前端）
npm run qa:stats            # 重新生成 qa-stats.json（统计口径权威来源）

# Rust（在 app/src-tauri/ 下）
cargo test --all-targets -j 1   # 全量测试（务必 -j 1，串行防 rustc OOM）
cargo check                       # 快速编译检查
```

### 10.3 出包（硬规则）

- **只走** `app/scripts/build-release.ps1`（强制签名私钥、清旧 `.sig`、`CARGO_BUILD_JOBS=1`、构建后验签），禁止手搓 `tauri build`。
- 产物：`app/src-tauri/target/release/bundle/nsis/*.exe` + `.sig`。
- 更新：`npm run update:latest` / `verify:latest`（`scripts/sync-latest.mjs`）；`verify:release` / `verify:self`（`scripts/verify-self-signature.mjs`）。

### 10.4 质量门（提交前三关）

1. `npx vue-tsc --noEmit` 零错误
2. `npm run test`（vitest）全绿
3. `cargo test --all-targets -j 1` 全绿

---

## 11. 关键设计原则（贯穿全仓库）

1. **磁盘源码是唯一真相**：`start_build` 按 `src/` 实际扩展名纠正构建类型；声明 `cpp17` 但没有 `.cpp` 直接拒绝。
2. **重操作分级**：`compile` 必须本会话已落盘源码；空目录不编译「秒退假程序」。
3. **语言物理绝缘**：`prepare_project_src` 写前把其它语言残留源码备份到 `.wte-backup/`。
4. **产物命名解耦**：物理名走 `.wte/meta.json` 的 `product`，展示名走 `productTitle`/`title`。
5. **安全底线不可绕过**：键鼠/剪贴板/窗口前置必须经 `security::gate` 一次性 Token；LOLBins 黑名单覆盖插件导入与 `open_app`。
6. **端口永不写死**：网关 8787 占用自动上浮；运行期自动改写、落盘归一。
7. **验证先行**：提交前三关全绿。
8. **本地提交不发远端**；发版只走 `build-release.ps1`；版本号统一 `9.3.2 / V9.3`。

---

## 12. 与既有文档的关系

| 文档 | 状态 |
|---|---|
| `docs/code-wiki/README.md` | 分章索引（01–14），权威统计口径，2026-12-15 核对 |
| `docs/code-wiki/01…14-*.md` | 各专题深入（架构/前端/后端/工具循环/插件网关/运行排障…） |
| `docs/CODE_WIKI.md` | **已过时**（停留在 9.0.1 / 2026-11-27），建议改指向本文件或 code-wiki/README |
| `docs/FEATURE_SUMMARY.md` | 产品功能底账（V9.3.2，2026-12-17），含「已知缺口/半截功能」诚实清单 |
| `AGENTS.md` | 协作约定（红线、验证、FFI 边界、异步 IO 约定） |

---

## 13. 本文件核对时的仓库状态（重要）

- 分支：`fix/ui-tooltips-dialogs-batch`（分支名与近期 release 提交主题不符，见评审）。
- 工作区有 **3 个未提交改动**：`AGENTS.md`、`app/scripts/build-release.ps1`、`app/src/data/qa-stats.json`（疑似另一会话在途改动，本 Wiki 未改动、未提交它们）。
- 规模数字曾出现两个时间快照（旧 code-wiki README 的「106 store/96 组件/23 api/IPC 439」 vs FEATURE_SUMMARY 的「129 store/98 组件/28 api/IPC 444」）；**当日实计为 129/98/28、IPC 444**，且 2026-12-17 已把 code-wiki 全章（README / 01 / 03 / 06）的 439 统一为 444，口径唯一来源 = `npm run qa:stats`。
