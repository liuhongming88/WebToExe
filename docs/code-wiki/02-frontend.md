# 02 · 前端设计

> 代码根目录：`app/src`。技术栈：Vue 3 `<script setup>` + Pinia + Vue Router + TypeScript + Vite。

## 1. 启动链路

```
index.html
 → src/main.ts        createApp(App) + createPinia() + router + 阻止默认右键菜单
 → src/App.vue        theme.init() → 绑定 build / toolchain / agent 事件
                      → app_front_ready()（首帧回执，触发主窗口显示）
                      → 监听主题变化，同步内嵌网页 webchat.applyWebTheme()
 → src/router.ts      "/" → MainLayout.vue；"/settings" → SettingsView.vue
                     离开工作台前 webchat.detach()（隐藏原生子 Webview）
```

主窗口 `visible: false`，由前端首帧回执或 1200ms 兜底显示，避免启动黑屏（Rust 侧 `reveal_main_window`）。

## 2. 状态层（Pinia）

### 2.1 编排与任务

| Store | 职责 | 关键 action |
|---|---|---|
| `orchestrator.ts` | 总控：分类 → 派发 → 仲裁 → 状态广播 | `dispatch()`、`note()`、`arbitrate()`、`classifyTask()` |
| `agent.ts` | 专业模式执行器：RPA 发送、抓码、编译、自愈、队列 | `routeAndSend()`、`enqueue()`、`hardAbort()` |
| `devmode.ts` | 开发者模式：API 终端、工具闭环、纯聊天、源码自举开关 | `generateWithTools()`、`generate()`、`chatOnly()`、`saveGateway()` |
| `requirement.ts` | 需求结构化、语言 / 依赖 / 能力探测、意图路由 | `analyze()`、`isAnalyzeIntent()`、`isChatOnlyIntent()` |
| `taskStore.ts` | 多任务 Tab：每任务独立日志 / 状态 / 代码 | Tab 生命周期 |
| `taskspec.ts` | 可验收任务规格（目标 / 约束 / 验收标准 / 置信度） | TaskSpec 构建 |
| `planEvolution.ts` | Plan v1 → vN 演进、diff、摘要 | `initialPlan()`、`diffPlans()` |
| `brainProtocol.ts` | 主脑确定性动作序列 `write_file → compile → apply_patch → compile → finish` | 状态机推进 |

### 2.2 工具闭环

| Store | 职责 | 关键函数 |
|---|---|---|
| `toolLoop.ts` | 模型 `tool_calls` ↔ 本地工具循环；结构化结果回灌 | `runModelToolLoop()` |
| `toolRegistry.ts` | 工具注册表 + schema + 统一执行 + 编译前置校验 | `executeTool()`、`toolSchemasForModel()`、`assertBuildable()` |
| `toolSalvage.ts` | 免费池小模型工具调用救援（围栏 JSON / 半截 JSON） | `salvageToolCalls()`、`rescueArguments()` |
| `patchProtocol.ts` | SEARCH/REPLACE 补丁解析与三级匹配 | `applyPatchText()` |
| `verifyHooks.ts` / `verify.ts` | 产物验证钩子 | verify 系列 |
| `autoScavenge.ts` | 能力缺口 → GitHub 搜索 → 黄卡确认安装 | `requestGithubInstall()` |

> 详细机制见 [04 多智能体与工具循环](04-agent-tool-loop.md)。

### 2.3 构建 / 预览 / 项目

| Store | 职责 | 关键点 |
|---|---|---|
| `build.ts` | 构建状态机 + 日志缓冲 + 事件路由 | per-tab 分桶、`start()`、`isNoSourceBuild()` |
| `preview.ts` | 中栏代码、历史版本、补丁高亮 | `set()` |
| `project.ts` | 目录选择 / 校验 / 自动建项目 / 体检 | `pick()`、`ensureAuto()`、`probe()` |
| `ingest.ts` | 网页抓码后的落盘收敛点 | `apply()` |
| `runtime.ts` | 产物运行探针状态 | run/probe |
| `artifacts.ts` | 产物中心列表 | 刷新 / 删除 |
| `codeIndex.ts` | 代码索引（函数 / 类签名） | 构建索引 |

### 2.4 技能 / 插件 / 网关

| Store | 职责 |
|---|---|
| `skills.ts` | 技能列表、当前技能、语言归一化 |
| `skillRank.ts` / `skillAgent.ts` | Skill 天梯与自动装配 |
| `pluginStore.ts` | 插件列表、开关、调用方法 |
| `discover.ts` | 插件 / 技能发现 |
| `providerHealth.ts` | 网关 Provider 健康状态（统一算力调度台数据源） |
| `usage.ts` | 调用量 / 字符数统计（本地网关请求走 Rust 代理） |
| `model_stats`（后端） | 模型战绩排序 |

### 2.5 UI / 主题 / 诊断

| Store | 职责 |
|---|---|
| `layout.ts` | 三栏布局、右栏显隐、引导遮罩互斥 |
| `theme.ts` | 明暗主题、内嵌网页主题同步 |
| `designTokens.ts` | UI Cloner 提取的设计令牌 + 强制注入块 |
| `log.ts` | 左侧日志环形缓冲 |
| `toast.ts` | 全局轻提示 |
| `trace.ts` | 结构化 trace 事件 |
| `diagnostics.ts` | 运行诊断 |
| `guardian.ts` / `healer.ts` | 风控熔断 / 自愈 |
| `memory.ts` | 长期记忆读写 |
| `employee.ts` | 员工（子 Agent）状态 |

## 3. 组件

### 3.1 布局

| 组件 | 职责 |
|---|---|
| `layout/MainLayout.vue` | 三栏工作台：左日志 / 中终端或预览 / 右网页；挂载各 Modal |
| `layout/Header.vue` | 项目 / 技能 / 站点 / 模式切换 |
| `layout/TitleBar.vue` | 自绘原生标题栏（窗口控制） |
| `layout/NewProjectPopover.vue` | 新建项目 |
| `digits/TabBar.vue` | 多任务 Tab |
| `workbench/FloatingDock.vue` | 底部悬浮坞：语音 / 截屏 / 模式 / 自动编译 |
| `common/ToastHost.vue` | Toast 容器 |
| `common/OnboardingOverlay.vue` | 首启引导（开发者模式互斥隐藏） |

### 3.2 核心工作区

| 组件 | 职责 |
|---|---|
| `dev/DevTerminal.vue` | 开发者终端：流式 Markdown + 代码高亮、发送、项目 / 技能胶囊 |
| `chat/ConsolePanel.vue` | 专业模式执行日志（儿童模式隐藏） |
| `code/CodePreview.vue` | Monaco 代码预览、产物中心、历史版本 |
| `code/ArtifactsPanel.vue` | 产物列表与操作 |
| `kid/KidHome.vue` | 儿童模式首页 |
| `brain/BrainCard.vue` | 主脑状态卡 / 计划 / 提问 |
| `workbench/RightPanel.vue` | 内嵌 AI 网页容器（最小化时隐藏，开发者模式强制隐藏） |
| `workbench/ClarifyModal.vue` | 需求澄清 |
| `ExtensionHub.vue` | 扩展中心：插件 / 技能 / 手机遥控 / **统一算力调度台** / Skill 天梯 |
| `GatewaySourcesPanel.vue` | 极客保险箱 · 我的模型源（私有源 + DPAPI Key + 外部 Agent 直连） |
| `SystemMatrix.vue` | 数据大屏（全局设置 → 关于唤起，KPI 版本取运行时 IPC） |
| `common/FilePreviewHost.vue` | 全屏 Lightbox / 文本只读面板（聊天流与产物预览共用，v8.2） |

### 3.3 弹窗与提示

`EnvDeployModal`、`EnvGuideModal`、`QtEnvModal`、`AndroidEnvModal`、`SiteSwitcherModal`、`UiClonerModal`、`SkillDiscoverModal`、`RiskGuard`、`SecurityGate`、`AutoScavengeBubble` 等。

## 4. IPC 封装

### 4.1 `api/invoke.ts`

- 统一 `invoke<T>(cmd, args)`，检测 `__TAURI_INTERNALS__`，首帧 / HMR 期间安全降级。
- 按域分组：project / build / brain / plugins / gateway / toolchain / env / **fs（本地文件预览与打开）** / os / security ...
- 类型与 Rust 命令结构一一对应（`SourceBundle`、`BuildStart`、`ToolChatResult`、`ApiGenerateResult` 等）。

### 4.2 `api/events.ts`

| 通道 | 方向 | 用途 |
|---|---|---|
| `build://log` | Rust → 前端 | 构建日志（批量合并） |
| `build://progress` | Rust → 前端 | 构建阶段 |
| `build://done` | Rust → 前端 | 构建终态 |
| `toolchain://progress` / `done` | Rust → 前端 | 工具链安装 |
| `dev-stream` / `dev-fallback` / `dev-warn` | Rust → 前端 | 开发者网关 SSE 增量 |
| `web-ai-code` / `web-ai-status` / `web-ai-reply` | 桥接脚本 → 前端 | 网页 AI 抓码 / 状态 |
| `plugin://stream` | Rust → 前端 | 插件流式输出 |
| `env://install-progress` | Rust → 前端 | 环境静默安装进度 |
| `security://approval` | Rust → 前端 | 键鼠动作审批 |

## 5. 关键调用链

### 5.1 开发者模式（工具闭环）

```
DevTerminal.send()
 → orchestrator.dispatch()
 → devmode.generateWithTools()
   → runModelToolLoop()
     → api.devChatWithTools()        // 模型 function calling
     → executeTool()                 // 本地工具
       → api.writeCode / applySearchReplace / syntaxCheck / startBuild
   → build.start()                   // 会话内确有落盘时才执行
```

### 5.2 专业模式（网页 RPA）

```
agent.routeAndSend()
 → webchat.sendPrompt()
 → 桥接脚本填 Prompt → 网页生成
 → web-ai-code → ingest.apply()
 → api.writeCode → api.syntaxCheck → build.start()
 → build done → runtime 探针 → 失败回传网页
```

### 5.3 构建发起

```
build.start(root)
 → api.readProjectSources() 判定真实技术栈
 → 选择 cpp17 / python / web_exe / html_apk
 → api.startBuild(root, type, outputDir, buildId, mode)
 → 按 buildId 路由事件到对应 Tab
```

## 6. 测试

- 运行：`cd app && npm test`（vitest，jsdom）。
- 组织：`app/tests/*.spec.ts`，共 66 个文件、731 项。
- 与本次改动直接相关：
  - `toolLoop.spec.ts`：工具闭环、编译门禁、`NO_SOURCE_CODE`。
  - `devmode-tools.spec.ts`：开发者终端工具链、CHAT_ONLY、无落盘跳过编译。
  - `intent-router.spec.ts`：意图路由。
  - `file-preview.spec.ts`：全链路预览契约（路径胶囊 / Lightbox / 只读面板，v8.2）。
  - `system-matrix.spec.ts`：数据大屏口径锁（防止发版后显示旧测试数）。
  - `settings-vault.spec.ts`：极客保险箱 Key 脱敏 / 齿轮跳转。
  - `build` / `tab-isolation` / `log-store`：构建状态与事件隔离。
