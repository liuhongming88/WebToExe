# 01 整体架构

## 1. 项目定位

WebToExeLhm 是一个“**网页 / API 大模型 → 本地可执行程序**”的工业级流水线工作台：

```
描述需求 → 拿到源码 → 落盘 → 本地编译 → 失败自愈 → 运行探针 → 交付 exe / apk
```

它不是单纯的代码生成器，而是一个把「网页 AI（RPA）」与「本地工具链（Tauri/Rust）」桥接起来的桌面软件工厂。

## 2. 技术栈与依赖

| 层 | 技术 | 关键依赖 |
|---|---|---|
| 桌面壳 | Tauri 2（`app/src-tauri`） | `tauri 2`、`tauri-plugin-dialog/notification/process/updater` |
| 后端 | Rust 2021 | `tokio`、`reqwest(rustls)`、`axum 0.7 + ws`、`serde`、`zip`、`minisign`、`pelite`、`windows-sys`、`windows 0.62` |
| 前端 | Vue 3 + TypeScript + Pinia | `vue 3.5`、`pinia 2.3`、`vue-router 4`、`monaco-editor`、`highlight.js`、`markdown-it` |
| 构建 | Vite 6 + vue-tsc + Vitest 3 | `npm run build`、`vitest run` |
| 产物链 | NSIS + minisign/Ed25519 | `tauri.conf.json` → `createUpdaterArtifacts: true` |

Cargo 关键依赖说明见 `app/src-tauri/Cargo.toml:23-91`：
- `axum` + `tokio`：内嵌 OpenAI 兼容网关与多端协同 WebSocket；
- `minisign`：自身完整性校验与安装包签名；
- `windows-sys` / `windows`：SendInput 物理键鼠、UIA 无障碍树、WebView2 父窗口绑定；
- `pelite`：EXE 解析（导入表 / 版本资源 / 架构判定）；
- `png` / `image`：应用图标资产流水线。

## 3. 进程与运行时模型

```
┌──────────────────────────────────────────────────────────────┐
│ 主进程 web-to-exe.exe (Tauri / Rust)                         │
│                                                              │
│  ├─ 前端 WebView（main）  Vue3 + Pinia + Monaco              │
│  ├─ 内嵌子 WebView（web-chat）  网页 AI（豆包/DeepSeek…）    │
│  ├─ axum Gateway  127.0.0.1/0.0.0.0:8787…8791                │
│  │    ├─ /v1/chat/completions 多源聚合 + 降级                │
│  │    ├─ /v1/ws 多端协同 WebSocket                           │
│  │    ├─ /v1/mobile 手机静态页                               │
│  │    └─ 免费算力巡航（6h 雷达 / 3min 复探 / 402·429 冷却）  │
│  └─ 子进程：g++ / windres / PyInstaller / 插件 stdio         │
└──────────────────────────────────────────────────────────────┘
```

关键点：
- 网关与主程序**同生共死**，不再依赖 93MB 的 Node 外挂网关（`gateway/mod.rs:1-11`）。
- 网页 AI 不是 iframe，而是 Tauri 管理的**独立子 WebView**；主窗口最小化 / 恢复时必须同步显隐，否则会出现“幽灵窗口”（`lib.rs:725-777`、`commands/app.rs::sync_child_webview_visibility`）。
- 构建是 `tauri::async_runtime::spawn` 的后台任务，前端通过 `build://{id}` 事件 + `get_build_output` 增量拉取两条通道拿日志。

## 4. 分层架构

```
表现层    Vue 组件（views / components / layout）
           │  emit / props / composables
状态层    Pinia stores（orchestrator / agent / devmode / build / requirement …）
           │  api.*()（app/src/api/invoke.ts）
IPC 层    Tauri invoke + listen（事件名见 03-backend.md）
           │  #[tauri::command]
命令层    app/src-tauri/src/commands/*（64 个模块；lib.rs 注册 444 个 IPC handler）
           │
领域层    brain（模型） / builder（构建） / gateway（网关）
          gateway::cruise（免费算力巡航）
          skills / plugin_runtime / memory / security / toolchain
          agent_schedule（自动任务） / roundtable（圆桌专家） / experts（专家库）
          office_kit / pdf_kit / poster_kit（文档与图像工具箱）
          skill_brain / hindsight / model_stats / publish / evolve
           │
系统层    g++ / windres / PyInstaller / Edge WebView2 / Win32 / UIA
```

原则：**前端只做状态与交互，不做权限判断，也不假装能拦住危险操作；真正的硬拦截在 Rust 与网关。**

## 5. 三种工作模式

| 模式 | 入口组件 | 生成通道 | 特点 |
|---|---|---|---|
| 儿童模式 `kid` | `components/kid/KidHome.vue` | 网页 AI / API | 极简 UI，强制浅色主题，独立产物 Logo；全窗口唯一标题栏（白底 + 主题色描边），🚀 图标退出 |
| 专业模式 `pro` | `components/workbench/RightPanel.vue` | 内嵌网页 AI（RPA） | 中栏是真实网页，抓码后本地编译 |
| 开发者模式 `dev` | `components/dev/DevTerminal.vue` | 本地网关 API + 工具闭环 | 强制深色，终端流式输出，工具循环落盘编译 |

模式切换逻辑：
- `components/common/ModeSwitch.vue` 负责互斥切换；
- `App.vue:56-99` 在切换时强制主题，并写 `html[data-mode]`；
- `MainLayout.vue:1231-1245` 根据模式渲染 `KidHome` / `DevTerminal` / `RightPanel`；
- 开发者模式开启时，原生网页子窗口被强制隐藏；切回专业模式必须反向恢复（`stores/devmode.ts`）。

## 6. 核心数据流

### 6.1 专业模式（网页 RPA）

```
用户输入
  → agent.onUserPrompt / routeAndSend
  → 意图判定（requirement.analyzeIntent / classifyUserIntent）
  → 自动建项目（project.ensureAuto）
  → 挂载网页（webchat.attach）
  → 注入需求到网页 AI（app::send_web_prompt）
  → 监听输出（watchtower / ingest）
  → 提取代码（apps::extract_web_dom / force_extract_web_code）
  → 代码预览（preview / CodePreview）
  → 落盘（project.write_code）
  → 编译（build.start → commands::build::start_build）
  → 失败回灌网页 AI 修复；成功跑探针与验收门禁
  → 产物列表（artifacts）+ 自动更新清单
```

### 6.2 开发者模式（工具闭环）

```
orchestrator.dispatch
  → devmode.generateWithTools
  → runModelToolLoop
      → brain.dev_chat_with_tools（模型返回 tool_calls）
      → toolRegistry.executeTool
          → write_file / apply_patch / compile / read_file / grep / finish …
      → 编译失败 → tool_error 结构化回灌 → 下一轮修复
  → 产物验证（verifyHooks / run_test_cases / run_exe_probe）
```

### 6.3 构建流水线

```
commands::build::start_build
  ├─ 校验 root / outputDir / buildId
  ├─ 按磁盘源码纠正 build_type（cpp17 / python / web_exe / html_apk）
  ├─ 注册取消标志 AppState.builds
  └─ spawn:
       Cpp17Builder::run   → g++ -std=c++17 -O2 -static … → dist/<product>.exe
       PythonBuilder::run  → PyInstaller → dist/<product>.exe
       WebExeBuilder::run  → index.html → RCDATA → windres + g++ 壳 → dist/<product>.exe
       ApkBuilder::run     → WebView 壳 APK → 签名
     → emit_build("done", BuildDone)
     → 写 <产物>.wte-meta.json（mode + title）
```

## 7. 启动流程（`lib.rs::run`）

按真实执行顺序：

1. `mark_boot_start()`：启动耗时基准。
2. `kill_orphan_webview2()`：清理上次异常退出遗留的 `msedgewebview2.exe` 孤儿进程。必须**在 Tauri 创建窗口之前**执行，否则会误杀本实例刚创建的 WebView2（`lib.rs:241-248`）。
3. 加载内置 `Manifest` / `Adapters`。
4. `tauri::Builder` 注册插件与 `AppState`：
   - `installs` / `builds` 取消标志；
   - `build_output` 构建输出环形缓存；
   - `OrchestratorState`。
5. `setup`：
   - 1.5s 后安装多端协同主脑桥（`gateway::ws::install_orchestrator_bridge`）；
   - `verify_self_integrity()` release 版自身验签；
   - 3s 后启动运行时自动检测（node/python/git/mingw）；
   - `brain::heal_persisted_local_endpoints()` 归一历史顺延端口；
   - 启动内嵌网关（`WTE_GATEWAY=off` 可关闭）+ 插件市场轮询；
   - 网关启动后调用 `gateway::cruise::spawn_cruise()`：90s 后首次雷达，之后每 6h；每 3min 复探冷却节点；
   - 自动任务调度器（`agent_schedule`）：按持久化任务表定时/间隔触发无人值守任务；
   - 联邦自愈下拉：拉取 `reports-index.json` → minisign 验签 → 白名单热重载；
   - 写入内置技能 / 内置插件；
   - 清洗失效环境缓存（`envs.json` / `env_memory.json` / `env-index.json`）；
   - 3s 兜底显示主窗口；
   - 创建系统托盘。
6. 窗口显示策略：`visible:false` 启动，前端首帧渲染后调 `app_front_ready` 才显示；`on_page_load` 1200ms 与 `setup` 3000ms 两级兜底（`lib.rs:76-85`）。
7. 关闭策略：有构建/安装任务在跑时拦截关闭并隐藏到托盘；空闲时正常退出（`lib.rs:740-776`）。
8. 退出前 kill 全部常驻插件进程（`plugin_runtime::kill_all_pooled_processes`）。

## 8. 目录结构

```
WebToExe 工业级多智能体工作台/
├─ app/                         前端 + Tauri 工程
│  ├─ src/
│  │  ├─ main.ts                入口（Pinia / Router / 禁用右键菜单）
│  │  ├─ App.vue                根组件：主题、模式、首帧回执、事件绑定
│  │  ├─ router.ts              /（工作台）/settings
│  │  ├─ api/                   invoke.ts / events.ts / govern.ts
│  │  ├─ stores/                129 个 Pinia store（qa:stats 口径，见 02-frontend.md）
│  │  ├─ components/            布局 / 工作台 / 代码 / 技能 / 生态组件
│  │  ├─ utils/                 意图契约 / 接缝门禁 / 独立验证等纯函数
│  │  └─ data/                  内置技能排名等静态数据
│  ├─ tests/                    285 个 Vitest spec / 3175 个 it()
│  └─ src-tauri/
│     ├─ src/
│     │  ├─ lib.rs              模块声明 / AppState / 命令注册 / 启动
│     │  ├─ brain.rs            模型调用（chat / stream / tool_calls）
│     │  ├─ orchestrator.rs     主脑协议循环（纯核心，可测）
│     │  ├─ builder/            cpp17 / python / web_exe / apk / dep_fetch
│     │  ├─ commands/           64 个子模块（lib.rs 注册 444 个 IPC handler）
│     │  ├─ gateway/            内嵌 axum 网关 + WS + 调度 + cruise 巡航引擎
│     │  ├─ security/           项目根校验 + 审批门
│     │  ├─ skills.rs           内置技能 + 外部技能安装
│     │  ├─ plugin_runtime.rs   插件 JSON-RPC over stdio
│     │  ├─ memory.rs           长期记忆
│     │  ├─ toolchain/          工具链检测与安装
│     │  ├─ reports.rs          联邦自进化上报
│     │  └─ bin/                wte_input / wte_shot / wte_sign / wte_ws_serve
│     ├─ resources/             mobile / bin 运行时资源
│     ├─ plugins/               内置插件种子
│     └─ tauri.conf.json        打包 / 更新 / 窗口配置
├─ docs/code-wiki/              本 Wiki
├─ docs/                        历史报告、功能总结、契约文档
├─ updater/latest.json          自动更新清单
└─ scripts/                     构建 / 签名 / QA 统计脚本
```

## 9. 架构上的关键取舍

| 取舍 | 现状 | 影响 |
|---|---|---|
| 一条命令一个文件 vs 合并 | 命令按领域拆成 64 个模块，`project.rs`、`plugins.rs`、`brain.rs` 等单文件仍偏大（`brain.rs` 已先行拆出 `brain/free_pool.rs`、`brain/routing.rs`） | 可维护性下降，后续应按子域继续拆 |
| 前端意图 vs 后端意图 | 主入口统一在 `requirement.analyzeIntent`，后端 `brain::route_intent` 仅辅助 | 避免多套规则打架，但前后端仍有两套提示词需同步 |
| 网页 RPA vs API | 专业模式白嫖网页，开发者模式走网关 | 网页侧不稳定因素多（限流/验证码/截断），需要多重兜底 |
| 演示态 vs 真实链路 | 多端协同已有主脑桥，但桥内实现仍是兜底编译 | 功能“接通”但未真正执行用户 prompt，见 07 审计 |

## 9.1 V9.3.1 新增系统（增量架构）

| 系统 | 前端入口 | 后端模块 | 作用 |
|---|---|---|---|
| 自动任务调度 | `stores/agentSchedule.ts` + `api/modules/schedule.ts` | `agent_schedule.rs` | 定时/周期/手动触发无人值守任务，历史与备注持久化 |
| 多智能体办公室 | `components/hub/*`、`stores/office*.ts` | `experts.rs`、`orchestrator.rs`、`brain.rs` | 意图探员 → 主脑 → 总经理 → 员工分派与实时看板（15 员工 / 16 专家 / 3 团队 / 5 层） |
| 圆桌专家 | 圆桌日志并入专家分页 | `roundtable.rs` | 主持人 + 多专家讨论、发言队列与首轮生成 |
| 文档/图像工具箱 | 工艺/海报/表格面板 | `office_kit.rs`、`pdf_kit.rs`、`poster_kit.rs` | docx/xlsx/pptx 读写、PDF 文本抽取、海报导出 PDF |
| exe 插件接入 | 拖入 exe/快捷方式 | `commands/exe_plugin.rs`、`exe_analysis.rs` | 自动识别路径并注册为插件；LOLBins 黑名单导入即拒 |
| 模型与成本统计 | 设置页统计卡片 | `model_stats.rs`、`kernel::TaskLedger` | 模型调用次数/耗时/Token/金额汇总 |
| 技能大脑与三套技能包 | 技能库 | `skill_brain.rs`、`eng_skills.rs`、`dev_expert_skills.rs`、`gamedev_skills.rs` | 内置 54 技能 v23 + 游戏开发 80 技能 + 工程/开发专家技能 |
| 发布与报告 | 发布面板 | `publish.rs`、`reports.rs`、`gitee_tokens.rs` | Gitee Release 发布、问题上报、令牌管理 |

## 10. 模块依赖关系（编译期与运行期）

**Rust 编译期依赖方向（上层可依赖下层，反向不允许）**：

```
lib.rs（装配层：模块声明 / AppState / 命令注册 / 启动编排）
  ├─ commands/* ─────────┬─→ builder/*        （构建器：cpp17 / python / web_exe / apk）
  │                      ├─→ brain.rs          （模型调用 / 路由 / 提示词）
  │                      ├─→ gateway/*        （网关 / 调度 / 巡航 / WS）
  │                      ├─→ plugin_runtime   （插件 stdio）
  │                      ├─→ skills / memory / reports / publish
  │                      └─→ security / toolchain / workspace / web_sites
  ├─ gateway/* ──────────┴─→ brain.rs（上游对话）/ kernel（预算与账本）
  ├─ brain.rs ─────────────→ kernel/*（Driver / TaskBudget / Reflector / Ledger）
  ├─ brain.rs ─────────────→ route/complexity（难度打分 → 模型档位）
  └─ builder/* ────────────→ toolchain（g++ / windres / PyInstaller 路径）
```

**运行期数据依赖**（谁调谁）：

| 调用方 | 被调用方 | 契约 |
|---|---|---|
| Vue 组件 | Pinia store | props / emit / `store.action()` |
| Pinia store | `api/invoke.ts` | 强类型 `invoke<T>(cmd, args)`，错误统一 `{code,message,detail}` |
| `commands/*` | 领域模块 | 函数调用；重活 `tauri::async_runtime::spawn` |
| `gateway/router` | `gateway/upstream` → 远端 | OpenAI 兼容 HTTP；失败走 `circuit` / `health` / `cruise` |
| `gateway/ws` | `OrchestratorBridge` | trait 注入；当前实现是兜底编译（`lib.rs:978`） |
| `builder/*` | 本机工具链 | 子进程 + 取消标志 `AppState.builds` |
| 前端事件层 | Rust `emit` | `build://{id}`、`plugin://trace`、`kernel://error`、`clipboard-watch` |

> 依赖风险：`brain.rs` 同时承担「模型调用 / 提示词 / 路由 / 预算记账」，是当前耦合中心；拆分时应先抽 `prompt` 与 `ledger` 两个稳定接口，再动循环体。
> 进展（2026-12-17）：已拆出 `brain/free_pool.rs`（免费池）与 `brain/routing.rs`（通道路由与熔断），剩余待拆：请求体构造 + SSE 解析、代码生成/审查、账本记账。
