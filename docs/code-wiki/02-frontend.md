# 02 前端设计

## 1. 启动链路

```
index.html
  → app/src/main.ts          创建 Vue、挂 Pinia、Router，禁用右键菜单
  → app/src/App.vue          主题初始化、模式监听、首帧回执、全局事件绑定
  → app/src/router.ts        / → MainLayout，/settings → SettingsView
```

- `main.ts:1-10`：`createApp(App).use(pinia).use(router).mount("#app")`。
- `App.vue:42`：`theme.init()` 在 setup 阶段同步执行，避免首帧闪白。
- `App.vue:49-54`：监听 `theme.mode`，同步中栏网页主题（覆盖所有切换入口）。
- `App.vue`：儿童模式强制浅色、开发者模式强制深色；退出时恢复进入前的主题；儿童主题色同步写入根 CSS 变量 `--kid-primary`（标题栏描边即时换色）。
- `App.vue:107-125`：双 `requestAnimationFrame` + 400ms 兜底，通知后端 `app_front_ready` 显示窗口。
- `App.vue:138-161`：`build.bind()` / `toolchain.bind()` / `agent.bind()` / `crashCopilot.bind()` 注册事件监听；加载 bootstrap 配置、守护 Agent、长期记忆。

`router.ts` 只有两条路由，但作用不是页面切换，而是进入设置页时提前隐藏原生 WebView，避免残影（`router.ts:7-31`）。

## 2. 模式与主题

| 关注点 | 实现 |
|---|---|
| 模式定义 | `components/common/ModeSwitch.vue:14-25`：`kid` / `pro` / `dev` |
| 互斥切换 | `ModeSwitch.vue:60-70`：选择非 dev 关闭 dev，选择非 kid 关闭 kid |
| DOM 标记 | `App.vue:93-99`：`html[data-mode="kid|dev|pro"]` |
| 主题变量 | `App.vue:169-208`：`:root` 深色 / `[data-theme="light"]` 浅色 |
| 开发模式硬兜底 | `App.vue:248-266`：即使主题状态滞后，`data-mode="dev"` 也强制深色 |

## 3. 三栏布局

入口：`components/layout/MainLayout.vue`（模板从 `1119` 行开始）。

```
TitleBar（全窗口唯一 36px 自绘标题栏：logo + 运行时版本 chip + 儿童🚀退出 + 手机 + 最小化/最大化/关闭）
（原生装饰已由 tauri.conf.json `decorations:false` 关闭）
┌──────────┬────────────────────────────────┬──────────────────────┐
│ 侧边 rail │ 中栏                            │ 右栏                  │
│ 品牌/项目 │ 儿童：KidHome                   │ AgentLog（执行日志）  │
│ 新建项目  │ 开发者：DevTerminal             │ TraceTimeline（轨迹） │
│ 扩展中心  │ 专业：RightPanel（网页 AI）     │ CodePreview（代码）   │
│ 设置      │                                 │ ArtifactsPanel（产物）│
└──────────┴────────────────────────────────┴──────────────────────┘
```

- `MainLayout.vue`：左侧 rail（品牌、项目列表、新建项目、扩展中心、设置）。
- `MainLayout.vue`：中栏按模式切换 `KidHome` / `DevTerminal` / `RightPanel`；儿童模式不再额外渲染 `Header` 顶栏，退出入口收进 `TitleBar` 的 🚀 图标。
- `MainLayout.vue`：右栏日志、轨迹、代码预览、产物面板；分隔线双击展开/隐藏（`layout` store）。
- 浮层统一在根部：`ToastHost`、`SecurityGate`、`AutoScavengeBubble`、`UiClonerModal`、`FilePreviewHost`。

## 4. Pinia stores（129 个，qa:stats 口径）分组

> 只列职责与关键入口，不逐一展开全部文件（`stores/` 下含 `agent/`、`requirement/` 两个子目录）。核心 10 个在下一节单独说明。

### 4.1 任务编排 / Agent

| store | 职责 |
|---|---|
| `orchestrator.ts` | **所有需求唯一入口**：分类、派发、仲裁、MCP 意图 |
| `agent.ts` | 专业模式执行体：网页注入、抓码、落盘、编译、自愈（约 6000 行，最大 store） |
| `agentloop.ts` | 顺序执行工具计划，`runAgentLoop()`，失败诊断 |
| `toolLoop.ts` | 模型工具循环 `runModelToolLoop()`，最多轮次、计划门禁、finish 门禁 |
| `toolRegistry.ts` | **64 个工具**的定义与执行，权限 gate、参数校验、超时（含 exe 插件、桌面动作、定时任务等） |
| `requirement.ts` | 意图识别、能力探测、TaskSpec、需求澄清 |
| `devmode.ts` | 开发者模式：会话、流式输出、工具闭环、构建等待 |
| `employee.ts` | 多员工（角色）注册与 @ 提及 |
| `planEvolution.ts` | Plan v1/v2 演进与步骤收口 |
| `taskQueue.ts` / `taskStore.ts` / `taskspec.ts` | 排队、任务记录、任务规格 |

### 4.2 构建 / 产物

| store | 职责 |
|---|---|
| `build.ts` | 构建状态机、日志、完成事件、NO_SOURCE 判定 |
| `preview.ts` | 代码预览、diff 摘要、语言推断 |
| `artifacts.ts` | 产物列表、运行/打开/删除 |
| `verify.ts` / `verifyHooks.ts` | 产物验证钩子（存在性、运行探针、测试用例） |
| `healer.ts` | 编译失败自愈（需总控授权） |
| `guardian.ts` | 超时 / 连续报错熔断看门狗 |

### 4.3 网页 RPA / 多模态

| store | 职责 |
|---|---|
| `webchat.ts` | 网页子 WebView 挂载、站点切换、注入、截图、主题、边界同步 |
| `watchtower.ts` | 监工规则引擎：限流、验证码、卡死、代码出现等信号 |
| `ingest.ts` | 抓取代码的接收与清洗 |
| `scout.ts` | 情境参谋：判断通道与路线 |
| `researchLane.ts` | 自主研究通道（装配评估型需求） |
| `captchaSolver.ts`（utils） | 滑块几何探测与拖拽 |
| `filePreview.ts` | 本地文件预览队列 |

### 4.4 项目 / 记忆 / 环境

| store | 职责 |
|---|---|
| `project.ts` | 项目根、自动建项目、需求项目名提取 |
| `memory.ts` | 长期记忆、项目记忆、偏好注入 |
| `codeIndex.ts` | 项目代码索引（RAG 上下文） |
| `envs.ts` / `toolchain.ts` / `diagnostics.ts` | 环境探测、工具链状态、诊断 |
| `bootstrap.ts` | 源码自举配置与自补丁 |
| `crashCopilot.ts` | 崩溃诊断与上报 |

### 4.5 生态 / 安全 / UI

| store | 职责 |
|---|---|
| `skillAgent.ts` / `skills.ts` / `skillRank.ts` | 技能挂载、自动识别、技能榜 |
| `pluginStore.ts` / `discover.ts` / `autoScavenge.ts` | 插件管理、技能发现、自动吞噬黄卡 |
| `providerHealth.ts` / `usage.ts` / `modelStats` | 网关健康度、用量、模型统计 |
| `tokenWelfare.ts` | Token 福利雷达与领取 |
| `cruise.ts` | V9.0 免费算力巡航控制台状态：5s 轮询、扫描、探活、自动领取 |
| `theme.ts` / `kidmode.ts` | 深浅主题、界面缩放、强调色；儿童模式主题色与技能锁定 |
| `security.ts` | 前端风险提示与二次确认（不是硬拦截） |
| `trace.ts` | 执行轨迹事件与摘要 |
| `toast.ts` / `layout.ts` / `theme.ts` / `log.ts` | 全局 UI 状态 |
| `teamWork.ts` / `federation.ts` / `office.ts` / `evoIntrospect.ts` | 团队协同、联邦、办公、自进化 |

### 4.6 V9.3.x 新增 store 分组

| store / 模块 | 职责 |
|---|---|
| `agentSchedule.ts` | 自动任务调度面板：任务 CRUD、启用/暂停、手动触发、历史与备注、全局开关 |
| `office*.ts` / `employee*.ts` | 多智能体办公室：员工名单、任务步骤、分派状态、实时活动（queued/running/blocked/done/failed） |
| `roundtable*.ts` | 圆桌专家讨论：主持人/参会专家、发言流、首轮生成 |
| `exePlugin*.ts` | exe / 快捷方式拖入识别、插件注册、LOLBins 风险提示 |
| `officeKit.ts` / `pdfKit.ts` / `posterKit.ts` | 文档读写、PDF 抽取、海报导出 |
| `gamedev*.ts` / `devExpert*.ts` | 游戏开发技能包（80 项）与开发专家技能挂载 |
| `api/modules/exePlugin.ts` / `schedule.ts` / `office.ts` / `experts.ts` / `personality.ts` | 对应领域 API 封装 |

## 5. 核心 store 与关键函数

### 5.1 `orchestrator.ts` — 总控

- `dispatch(prompt)`（`136-255`）：
  1. 命中代码图谱 MCP 意图 → `runMcpIntent()`，平台自己接入并运行 CodeGraph/Graphify；
  2. 记录 `taskKind`、`classifyUserIntent()` 结果；
  3. 开发者模式 → `devmode.generateWithTools()`，**不**再调用一次 `requirement.analyze`；
  4. 纯聊天 → `replyChat()`，不落盘不编译；
  5. 其余 → `requirement.analyze()` → 播种 Plan v1 → `agent.routeAndSend()`。
- `arbitrate(source, reason)`（`380-420`）：唯一仲裁入口；网络/超时类原因跳过自愈，代码受损才授权 Healer。
- `runMcpIntent()`（`263-336`）：`mcpPresetInstall` → `mcpPresetAnalyze`，把真实 stdout 写入日志。

### 5.2 `agent.ts` — 专业模式执行体

`routeAndSend(requirement)`（`2518` 起）主流程：

```
MCP 意图短路 → 研究型需求走 researchLane
→ autoPrefetchLocalFiles（绝对路径自动预读）
→ 多模态图片注入（最多 9 张）
→ 参谋判定（developer 才真调模型，其余本地规则）
→ 开发者模式交给 devmode.generate
→ 串行保护 / 自动建项目
→ requirement.analyze + clarifyGate + routeSkill
→ webchat.attach
→ startTrace + traceEvent("intent")
→ 注入网页 / API 手动配置分支
→ 抓码 → preview → write_code → build
→ 失败回灌（onBuildFailure / rescueWithTools / rescueWithApi）
→ 成功 proceedAfterBuild → verifyHooks → probeAndFinish
```

关键子函数：
| 函数 | 行 | 作用 |
|---|---|---|
| `onUserPrompt` | 1860 | 网页用户输入事件入口 |
| `clarifyGate` | 2032 | 置信度 <70 时弹澄清面板 |
| `routeSkill` | 2456 | 自动/手动技能路由 |
| `routeAndSend` | 2518 | 主链路 |
| `fallbackToApi` | 2994 | 网页通道失败降级 API |
| `applyCode` | 4189 | 代码落盘 |
| `runVerifyHooks` | 4625 | 产物验收钩子 |
| `probeAndFinish` | 4661 | 运行探针后收尾 |
| `onBuildFailure` | 5012 | 编译失败结构化回灌 |
| `failoverSite` | 5729 | 站点顺延 |
| `tryCopyFallback` | 2366 | 代码复制按钮兜底 |

### 5.3 `devmode.ts` — 开发者模式

- `generateWithTools(requirement)`（`1137`）：
  1. 忙时入队；
  2. `isPureChatTurn` / `classifyUserIntent` 分流 CHAT / ANALYZE / BUILD；
  3. CREATE/MODIFY：提取产物名 `extractWantedProduct` / 中文名 `extractWantedCnTitle`；
  4. `prepareProjectSrc` 清理旧语言残留 + 入口改名；
  5. `setProjectProduct` 每轮写 `product` / `productTitle`；
  6. 宽泛需求自动取 prompts.chat 模板增强；
  7. `decomposeRequirement` 复杂需求拆步，播种 Plan；
  8. 注入项目记忆 → `runModelToolLoop`。
- `generate()`（`1543`）是纯 API 流水线，工具闭环失败时回退。

### 5.4 `toolLoop.ts` — 模型工具循环

- `runModelToolLoop(opts)`（`233`）：
  - 维护 `messages` + `ModelToolStep[]`；
  - 每轮调用 `brain.chat_with_tools`（或 `dev_chat_with_tools`）；
  - 有 `tool_calls` → `executeTool` 并把结果回灌；
  - `finish` 前检查计划是否全部收口（未完成步骤会拦截，最多重试 2 次）；
  - 到达 `maxSteps` 或不可恢复错误 → 返回失败原因，不假报成功。
- `DESKTOP_LOOP_PROMPT`（`28`）定义工具使用协议。

### 5.5 `toolRegistry.ts` — 64 个工具（V9.3.1 口径）

> 下表列出主要类别与代表工具；完整清单以 `toolRegistry.ts` 中 64 处 `register()` 为准。

| 类别 | 工具 |
|---|---|
| 文件 | `list_dir` `read_file` `grep` `write_file` `apply_patch` `move_file` `delete_entry` |
| 构建 | `syntax_check` `build` `compile` |
| 自举 | `read_self_source` `apply_self_patch` `rollback_self_patch` |
| 交互 | `ask_user` `finish` |
| 网页 | `force_extract_web` `wte_fetch` `web_acquire` |
| 知识 | `book_extract`（PDF/EPUB/DOCX/HTML/TXT → 章节文件索引）`write_text`（项目根内写 Markdown/章节） |
| 效率工具 | `external_tools_probe` `everything_search` `upscale_image` `tailscale_status` |
| 生态 | `load_tool` `auto_install_exe` `scavenge_skill` `dsh_market_search` `invoke_plugin` `search_prompt_template` `prompt_search` |
| 桌面 | `open_app` `desktop_snapshot` `desktop_find` `desktop_act` `desktop_pointer` `desktop_input`（物理键鼠，SendInput + 审批） |
| 环境 | `check_env` `install_env` |
| 设计 | `analyze_ui_style` |
| 文档/图像 | `office_read` / `office_write`（docx/xlsx/pptx）、`pdf_extract_text`、`poster_export_pdf` |
| 定时与专家 | `schedule_task`（登记自动任务）、`expert_consult`（专家/圆桌） |

执行入口 `executeTool()`（`1677`）：
1. 工具不存在 → `TOOL_NOT_FOUND`；
2. 工具未接入 → `TOOL_UNAVAILABLE`；
3. 调用守卫（编排层互调/循环检测）；
4. `checkPermissionGate()`（`1615`）：`full` 全放行、`low` 放行、`auto` 仅高危/接缝确认、`manual` 全部确认；
5. 执行异常统一收敛为 `ToolResult`，绝不向调用方抛错。

### 5.6 `build.ts` — 构建状态机

- `bind()` 监听 `build://{id}` 事件；
- 状态阶段：`idle → preparing → compiling → done/failed`；
- `isNoSourceBuild()`（`96`）识别空目录/无源码错误，给出友好提示；
- `get_build_output` 轮询用于长日志增量拉取。

### 5.7 `requirement.ts` — 意图识别

- `analyzeIntent(text, available)`（`907`）：统一意图入口（L4 领域语义、L5 交付形态、L6 技术栈点名、L7 兜底 cpp）；
- `classifyUserIntent(text)`（`648`）：输出 `CHAT / ANALYZE / CREATE / MODIFY / BUILD`；
- `detectRequirementLanguage()`（`135`）：语言词 > 原生词 > 视觉词 > 兜底 cpp；
- `buildCapChecks()`（`1188`）：能力探测（Qt/OpenCV/FFmpeg/WASAPI/Whisper）；
- `buildPromptBlock()`（`1362`）：把 TaskSpec 转成模型可读提示。

### 5.8 `webchat.ts` — 网页子 WebView

- `attach()`（`669`）：挂载指定站点；
- `waitMountRect()`（`534`）：等待宿主容器矩形；
- `updateBounds()`（`781`）：同步原生子窗口边界；
- `applyVisibility()`（`588`）/ `hardHideWebview()`（`617`）/ `restoreWebview()`（`650`）：显隐与恢复；
- `sendImage()`（`1055`）/ `sendScreenshot()`（`1039`）：多模态；
- `brainAsk()`（`964`）/ `extractDom()`（`987`）/ `rpaProbeExtractDom()`（`1014`）：网页问答与 DOM 提取；
- `applyWebTheme()`（`906`）：主题同步（禁止反色滤镜，使用 CSS 覆盖）。

### 5.9 `watchtower.ts` — 监工

- `start()` / `stop()` / `sweep()` / `absorb()` / `summarize()`；
- 规则命中：限流短语、验证码、长时间无输出、代码块出现等；
- 与 `agent` 的 `engine-limited`、超时续命、站点顺延联动。

### 5.10 `utils/designIntelligence.ts` — UI 设计智能层

把两个开源 Agent Skill 蒸馏成平台可执行的硬规范：

- **Taste Skill 2.5**（`design-taste-frontend`）：反 AI 味、页面业态判断、九条硬规矩、真实素材与文案底线；
- **UI UX Pro Max**：可访问性、触控、性能、响应式、排版、动效、表单、导航、图表 10 级质量门禁。

接入点：
- `shouldApplyDesignIntelligence()` 判断是否 UI 任务（HTML 必注入；UI 技能直接命中；其它技能仅在需求出现界面词且不是纯后端/算法时注入）；
- `agent.ts::liteProtocol` 与 `systemProtocol`：专业模式网页 AI / API 兜底共用；
- `devmode.ts`：工具闭环 System Prompt 与纯 API 生成 Prompt 双通道注入；
- 与 `designTokens` 的分工：设计基调决定「视觉方向」，设计智能层负责「质量底线 + 反 AI 味」，冲突时底线不可让步。

### 5.11 `trace.ts` — 执行轨迹

- `startTrace()`（`41`）、`traceEvent()`（`53`）、`exportTraceJson()`（`109`）、`traceSummary()`（`123`）；
- `traceEvent` 内部向 `TraceTimeline.vue` 推送 `plugin://trace` 事件；
- V8.5 已在 `agent.routeAndSend` 的 intent、编译中、编译完成/失败节点补了调用。

### 5.12 `employee.ts` — 员工与专家路由

- `@别名 任务` → `resolveMention` 精确匹配（id / name / nameAlias / aliases）→ 按 `kind` 路由：Agent 走总控、Expert 注入人设后走同一条流水线、Plugin 调插件方法。
- 专家清单 = 内置 `public/experts.json` + 导入 `public/experts.ext.json`；`mergeExpertDocs` 按 id / 同名去重，**内置优先**。
- 导入源是桌面 `SKILL/<专家>/SKILL.md`（每个目录只有一份 md，无脚本/素材，因此选**单文件**而非目录包）；`node scripts/import-desktop-experts.mjs` 生成 `experts.ext.json`（当前 129 位、17 个垂类）。
- 导入时把人设压缩到约 200-400 字，只保留「定位 + 擅长场景 + 工作方式」，避免撑爆网页首轮单条协议预算；名称含空格 / `·` / 括号时额外生成可被 `@` 解析的别名。
- 团队页 L2 增加搜索框，可按名称 / 职责 / 垂类过滤 **135 位专家**（6 内置 + 129 桌面导入）。
  - ⚠️ 口径区分：这里 **135 位**是「桌面 `SKILL/<专家>/SKILL.md` 技能导入的专家库」；与 qa-stats 的 `experts=16`（**内置圆桌专家**，见 04 文档 §10）是两套独立体系，勿混用。

### 5.13 `cruise.ts` + `CruiseConsole.vue` — 算力巡航

- `useCruiseStore`：`startPolling()` 打开面板时每 5s 拉 `cruise_status`，卸载即 `stopPolling()`，不常驻。
- 指标：发现池、页面回传额度信息、切换次数、健康/降级节点；页面回传额度不代表网关可用余额。
- 动作：`scanNow(force)`、`probeAll()`、`probeNode(id)`、`claim(url, tokenId)`。
- `claim()` 调 `cruise_claim` 注入网页 AI Webview 的领取脚本；只有后端回传 `imported` 时才表示已合成真实 API 配置。
- `CruiseConsole.vue` 内嵌在扩展中心「算力调度」页（`ExtensionHub.vue`），包含指标、官方活动入口、事件流和冷却节点列表，不再是独立页签。
- 详细设计见 [11 免费算力巡航引擎](11-free-compute-cruise-engine.md)。

## 6. IPC 封装

`app/src/api/invoke.ts`：

- `isTauriReady()`（`17`）：检测 `__TAURI_INTERNALS__`，避免首帧/HMR 期间崩溃；
- `invokeSafe<T>()`（`29`）：Tauri 未就绪返回 `null`，不抛错；
- `api.*`：按领域分组的强类型方法（构建、项目、模型、网关、福利、插件等）；
- `errMsg()`（`10`）：统一把后端 `AppError` 转成人话。

`app/src/api/events.ts`：封装 `listen`，统一事件命名与取消订阅。

API 模块目录 `app/src/api/modules/`（qa 统计 28 个模块）按领域拆分：`brain`、`build`、`connectors`、`desktop`、`evolve`、`exePlugin`、`experts`、`git`、`lsp`、`misc`、`multiend`、`office`、`personality`、`project`、`runState`、`schedule`、`skills`、`system`、`terminal`、`video`、`videoTools`、`web`、`welfare` 等；新增 IPC 时在对应领域模块加薄封装，不要在组件里直接 `invoke`。

## 7. 测试

- 目录：`app/tests/`，**285 个 spec / 3175 个 `it()`**（`qa:stats` 口径，2026-12-15）。
- 覆盖重点：
  - 意图识别与需求契约：`requirement.spec.ts`、`intent-contract.spec.ts`；
  - 工具循环与权限：`tool-loop.spec.ts`、`permission-gate.spec.ts`；
  - 构建状态机与 NO_SOURCE：`build-store.spec.ts`；
  - 验证码与复制兜底：`captcha-detect.spec.ts`、`copy-fallback.spec.ts`；
  - 网页注入：`inject-text.spec.ts`；
  - 产物命名：`projectHint.spec.ts`；
  - 控制台面板：`console-panel.spec.ts`。

## 8. 前端已知问题（详见 07）

- `stores/` 体积过大：`agent.ts` 316KB、`devmode.ts` 97KB、`requirement.ts` 86KB，单文件职责过多。
- `devmode.generateWithTools` 同时承担意图分流、项目准备、命名、模板增强、计划、工具循环，后续应按阶段拆 composable。
- `App.vue` 的模式主题逻辑依赖 `watch` 顺序，儿童/开发者模式快速连续切换时可能短暂闪色（已有 `data-mode` 硬兜底）。
- 部分注释与实现已不一致（例如 `command/build.rs::set_project_product` 注释称“缺省不动”，实现已改为清除 `productTitle`）。
