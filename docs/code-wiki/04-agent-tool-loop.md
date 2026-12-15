# 04 多智能体、意图路由与工具循环

## 1. 角色分工

`stores/orchestrator.ts:1-13` 定义了组织架构：

| 角色 | store | 职责 |
|---|---|---|
| 总控（CEO） | `orchestrator.ts` | 分类、派发、仲裁、状态广播 |
| 需求分析师 | `requirement.ts` | 能力探测、三态决策、反问契约 |
| 技术栈主管 | `skills.ts` + `skillAgent.ts` | 自动识别 / 手动锁定技能 |
| 后勤部 | `brain.rs::dep_fetch` / `envs.ts` | 第三方库部署与环境检查 |
| 项目经理 | `agent.ts` / `devmode.ts` | 拼 Prompt、抓代码、编译、回传报错 |
| 风控 | `guardian.ts` / `watchtower.ts` | 超时、连续报错、限流熔断 |
| 运维 | `healer.ts` | 自举修复（总控授权后才动工） |
| 档案管理员 | `memory.ts` | 长期记忆沉淀与唤醒 |
| 参谋 | `scout.ts` | 判断通道与路线（开发者模式才真调模型） |
| 总经理 / 员工（V9.2+） | `office*.ts` + `experts.rs` | 按职责/inputs/outputs/skills 分派 TaskStep，阶段验收后交棒下一员工 |
| 圆桌专家（V9.3） | `roundtable*.ts` + `roundtable.rs` | 主持人 + 多专家发言、首轮生成、结论汇总 |
| 调度员（V9.3） | `agentSchedule.ts` + `agent_schedule.rs` | 按定时/周期/手动事件触发无人值守任务 |

组织口径（qa:stats）：**15 个 AI 员工 / 16 位领域专家 / 3 个专家团队 / 5 层组织架构**。用户用 `@员工` 点名时走独立直连通道，跳过办公室自动选人；未经授权不得静默改派。

## 2. 唯一需求入口

所有模式最终都走 `orchestrator.dispatch()`（`136-255`）：

```
dispatch(prompt)
  ├─ MCP_INTENT_RE 命中 → runMcpIntent()（平台自己装/跑 CodeGraph/Graphify）
  ├─ classifyTask() → code / ui / heavy
  ├─ classifyUserIntent() → CHAT / ANALYZE / CREATE / MODIFY / BUILD
  ├─ 开发者模式 → devmode.generateWithTools()
  ├─ isPureChatTurn() → replyChat()（不落盘、不编译）
  └─ 其余 → requirement.analyze() → agent.routeAndSend()
```

设计约束：**开发者模式不在总控里再调一次 `requirement.analyze()`**，因为 `devmode.generate` 内部会用终端硬指定语言再分析一次，避免双份 LLM 路由与双份环境探测（`orchestrator.ts:165-179`）。

## 3. 意图识别

### 3.1 三模式统一入口

`requirement.analyzeIntent(text, available)`（`907-1126`）是纯函数，儿童 / 专业 / 开发者三种模式共享：

| 层 | 规则 | 结果 |
|---|---|---|
| L1 OS 硬拦 | `classifyExecutionMode() === "desktop"` | `mode=developer`，提示网页 AI 无法执行 |
| L2 网页 AI 硬拦 | `WEB_AI_HARD_RE` | `mode=web` |
| L3 技术栈硬锁 | Qt / C++ / Python 点名 | Qt→网页生成 HTML；C++/Python→`developer` |
| L4 领域语义 | 运维部署 / 数据分析 / 游戏服务端 / 区块链 / Go 后端 / 嵌入式 | 映射到具体技能 |
| L5 交付形态 | `resolveWebTarget()`：移动端 / 大屏 / 看板 | `mobile_web` 或 `bigdata_dashboard` |
| L6 前端技术栈 | HTML/CSS/JS/React/Vue 点名 | `mobile_web` / `web_exe` |
| L7 兜底 | 未命中 | `cpp_console`（原生最保守兜底） |

V8.5 新增 L4 领域：
- 运维部署代码 → `cpp_console`；
- 数据分析 → `python` / `python_gui`；
- 游戏服务端 → `cpp_console`；
- 区块链/Web3 → `rust_web3`（缺失时兜底 `cpp_console`）；
- Go 微服务 → `go_backend`（缺失时兜底 `cpp_console`）；
- 嵌入式/物联网 → `embedded_c`（缺失时兜底 `cpp_console`）。

> ⚠️ 注意：后三个领域目前只有技能模板，没有对应构建器（见 [07 审计](07-v85-audit.md)）。

### 3.2 五类用户意图

`classifyUserIntent(text)`（`648`）输出：

| 意图 | 行为 |
|---|---|
| `CHAT` | 只回复，不写盘、不编译 |
| `ANALYZE` | 注入项目上下文，纯文本答复 |
| `CREATE` | 生成完整源码并构建 |
| `MODIFY` | 保留现有源码，最小补丁 |
| `BUILD` | 已有项目直接编译 |

纯聊天判定 `isPureChatTurn()`（`677`）优先于 `classifyUserIntent`，避免长段技术说明里出现“实现 XX 工具”被误判为 CREATE。

### 3.3 置信度与澄清

- `decideIntent()`（`323`）输出分维置信度：语言 / 领域 / 交付形态；
- `shouldClarifyIntent()`（`442`）：置信度 <70 或技术栈无法判定 → 弹澄清面板；
- `clarifyGate()`（`agent.ts:2032`）：把用户选择回写成显式点名短语，再重跑分析。

## 4. 工具循环 `runModelToolLoop`

入口 `toolLoop.ts:233`。

### 4.1 循环参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `maxTurns` | 6 | 1–16，模型轮次上限 |
| `maxToolChars` | 6000 | 单个工具结果回灌上限 |
| `expectBuild` | 视调用方 | 是否要求最终产出可构建物 |
| `maxTokens` | 调用方 | 单轮模型输出上限 |

### 4.2 每轮流程

```
1. shouldStop? → canceled
2. chat(messages, toolSchemasForModel({ disclosed }), maxTokens)
3. tracker.ingest(content)  ← 解析 Plan 协议
4. 无 tool_calls → salvageToolCalls() 救援围栏 JSON / 半截 JSON
5. 仍无 tool_calls：
   ├─ expectBuild && wroteSource && !compiled → 推 2 次“继续构建”
   ├─ expectBuild && 0 steps && 有代码块 → no_tool_calling（上交代码块流水线）
   └─ 否则 final
6. 有 tool_calls → executeTool() → 结果回灌
7. finish 前检查 Plan 是否全部收口（未完成最多推 2 次）
8. 能力缺口自动补位（auto_install_exe → check_env → install_env → scavenge_skill → dsh_market_search）
```

### 4.3 关键护栏

- **渐进式披露**：on-demand 工具只给一行摘要，模型需先 `load_tool` 展开 schema，减少 token。
- **结构化错误铁律**：工具 `ok:false` 时优先读 `error.context.suggestion`；同一工具连续失败 2 次必须换策略。
- **诚实失败**：`honestFailureContent()` 明确“无法构造有效结果 + 尝试次数”，不返回半成品。
- **Plan 门禁**：`createPlanTracker()` 维护 Plan v1/v2/v3；未完成步骤阻止 `finish`。
- **构建推进**：写源码后模型若不再调工具，平台替它推 `compile`，避免“写了一半就收尾”。

### 4.4 结果结构

`ModelToolLoopResult`：

```ts
{ ok, stopReason, content, model, steps, messages, plan, planHistory }
```

`stopReason` 包含 `finish` / `max_steps` / `tool_error` / `chat_failed` / `canceled` / `no_tool_calling` 等。

## 5. 工具注册表

`toolRegistry.ts` 共 40 个工具，详见 [02 前端设计 §5.5](02-frontend.md#55-toolregistryts--40-个工具)。

### 5.1 权限分级

| 级别 | 工具 | 行为 |
|---|---|---|
| `low` | 只读 / 查询 / `ask_user` / `finish` | 永不弹黄卡 |
| `medium` | `write_file` / `apply_patch` / `move_file` / `delete_entry` / `open_app` | `manual` 弹卡，`auto`/`full` 放行 |
| `high` | `shell_exec` / `apply_self_patch` / `force_extract_web` / `dsh_market_search` / `scavenge_skill` / `desktop_act` | `manual`/`auto` 弹卡，`full` 放行 |

`runPermission` 三档：
- `manual`：所有非 low 工具黄卡确认；
- `auto`：仅 high 风险 + 带接缝的写类工具确认；
- `full`：全部放行。

### 5.2 接缝确认（Seam Gate）

`utils/seamGate.ts`：写类工具在 `auto` 模式下若属于“改动接缝”（如修改入口文件、删除文件），提升为需确认。黄卡会展示“将在哪动手”。

## 6. 专业模式执行链路

### 6.1 入口

`agent.routeAndSend()`（`2518`）：

1. MCP 意图短路；
2. 研究型需求（“某项目能不能接、要改哪几行”）→ `researchLane.run()`；
3. `autoPrefetchLocalFiles()`：输入带绝对路径时自动读文件内容拼进 Prompt；
4. 多模态：拖拽图片最多 9 张，先 `sendWebImage` 再发文字；
5. `rememberDialogue()` 记入对话上下文；
6. `scout` 情境参谋（开发者模式真调模型，其余本地规则）；
7. 开发者模式 → `devmode.generate()`；
8. 串行保护 / 自动建项目；
9. `requirement.analyze()` + `clarifyGate()` + `routeSkill()`；
10. `webchat.attach()` → `startTrace()` → 注入网页。

**双入口激活（V8.5）**：专业模式挂载网页后，Rust `set_web_takeover(true)` 让桥接进入接管态。

- 平台输入框：`orchestrator.dispatch()` → … → `begin()` 下发「协议 + 需求」；
- 网页 AI 输入框：桥接捕获 Enter / 发送点击 → `preventDefault + stopImmediatePropagation` 拦下网页自己的发送 → `emit("web-ai-user-submit")` → `agent.onWebSubmitIntent()` → **同一个 `orchestrator.dispatch()`**；
- 最终仍由 `begin()` 统一发送，保证两个入口都带平台协议、技能与落盘校验；
- 总控忙 / 派发失败时按原样 `send_web_prompt` 兜底，用户这句话不会丢；
- 开发者模式或网页未挂载时 `set_web_takeover(false)`，保持「网页直接发送、平台被动接管」的旧行为。

**首轮单条预算（V8.5）**：首轮协议目标 ≤ **1900 字**（`utils/webProtocolBudget.ts`）。超出时 `buildProtocol` 丢弃 RAG / 设计增强 / 自举 / 续写锚点，退回「身份 + 铁律 + 需求」最小内核；任务规格能塞下才保留。长期记忆最多 500 字，且「协议 + 记忆」必须守住 1900 字，否则宁可不注记忆。Rust `send_web_prompt` 仍在 >3000 字时尝试附件；附件入口不可用时，桥接 **≤8000 字整条发送**，只有真正超长才退回分段，避免网页 AI 在 Part 1/4 就开始作答。

### 6.2 抓码与落盘

- `watchtower` 监听网页输出，命中代码块/完成信号；
- `ingest` 接收代码；
- `preview` 展示与 diff；
- `applyCode()`（`4189`）落盘；
- `write_code` 按 `meta.product` 决定入口名（如 `src/snake.cpp`）。

### 6.3 编译与自愈

```
build.start
  → 监听 build://done
  ├─ 成功 → probeAndFinish（run_exe_probe / run_test_cases）
  └─ 失败 → onBuildFailure
        ├─ squashErrors（错误压缩）
        ├─ rescueWithTools（工具兜底修复）
        ├─ rescueWithApi（API 兜底修复）
        ├─ failoverSite（网页站点顺延）
        └─ 回灌网页 AI 重写
```

其他兜底：
- `tryCopyFallback()`：自动模式下全页无代码时，逐个点网页 AI 代码块的复制按钮，剪贴板吻合校验后拼装；
- `tryForceCapture()`：强制抓取，跳过完整性校验；
- `scraplingTakeover()`：Scrapling 服务接管抓取；
- `retryNoCode()`：无代码重试；
- `retryWith()`：按错误类型重试。

### 6.3.1 L6 循环内核与账本（V9.0 优化）

L6 分两层：
- **编排层**：`managerAgent.ts` 判角色 → 计划链 → 按角色注入规范/工具 → 失败换角色 → 聚合；
- **循环内核层**：`kernel/`（`Driver`、`TaskBudget` 轮次/墙钟/Token/金额 + `Reflector` 阶梯 + `TaskLedger` JSONL）。
- **主循环现状（V9.2/9.3）**：生产侧仅保留 `brain` 异步循环与 `kernel::Driver`；旧的 `LoopKernel` / `run_loop` / `brain_build` 死代码已删除，不再有双实现。

V9.0 关键修复：**账本与 L6 开关解耦**。
- 以前 `budget.json enabled=false`（默认）时，`record_kernel_ledger_at` 直接 return，账本永远是空的；
- 现在 `enabled` 只控制“是否强制预算/反思判停”，**不控制记账**；
- L6 关闭时用独立 `TaskBudget` 计量器统计每轮 Token/金额/轮次，任务结束仍写一条账本；
- L6 开启时首轮也补 `begin_round()`，修掉“首轮在 loop 外导致轮次少 1”；
- `TaskRecord` 新增 `l6Enabled` 字段，区分「强制预算」与「仅记账」；
- 新增 `kernel_ledger_summary`（默认近 24h）返回任务数/成功数/轮次/Token/金额，供设置页 L6 面板展示；
- `L6KernelCard.vue` 增加近 24h 汇总与每行 Tokens/金额/“仅记账”标记。

边界：Token 维度仍取决于上游是否回传 `usage`；网页 AI / 免费池不返回 usage 时按 0 记，绝不用字符数估算。

## 6.4 UI 设计智能层

所有 UI 类任务（HTML / Win32 / Qt / 大屏 / 儿童界面）在进入模型前自动追加：

- **Taste Skill 2.5**：业态判断、九条页面硬规矩、反 AI 味清单、文案与素材底线；
- **UI UX Pro Max**：可访问性 4.5:1、44×44 触控、CLS、响应式、排版、动效、表单、导航、图表 10 级门禁；
- **Impeccable**：交付前逐项打磨——排版层级、4/8px 间距节奏、加载/空/错/成功四态、交互反馈、对齐裁切、动效克制、文案一致；
- **桌面适配**：DPI、8px 栅格、Tab 顺序、进度反馈、字体与配色。

注入位置：`agent.ts` 的 `liteProtocol` / `systemProtocol`，`devmode.ts` 的工具闭环与纯 API 生成两条通道。纯控制台/算法任务不注入。

### 6.5 工程智能层

`utils/engineeringIntelligence.ts` 把两个通用工程 Skill 蒸馏成常驻纪律，并接上两个按需能力：

| 模块 | 注入策略 | 作用 |
|---|---|---|
| **Karpathy Guidelines** | 代码任务常驻 | 先复述需求与验收标准、写明假设、最小实现、交付前逐条自查 |
| **Ponytail** | 代码任务常驻 | 复用现有函数/组件/样式，保持接口与风格，diff 只含必要改动 |
| **Graphify** | 命中项目结构/依赖/调用关系时追加 | 强制走 CodeGraph / Graphify MCP 查真实关系，MCP 不可用才标注推断 |
| **Archify** | HTML + 图解意图时追加 | 输出单文件交互图解页（节点/连线/详情面板/缩放/图例，离线可用） |

图解类需求（架构图/流程图/时序图/关系图/依赖图/调用图/原理图/交互式图）在 `requirement.ts` 的 `WEB_HARD_RE` 中默认路由到 HTML；用户点名 C++/Python 时语言词仍优先。

注入位置：`agent.ts` 三个语言分支（HTML / Python / C++）的 `systemProtocol` 与 `devmode.ts` 两条生成通道。

## 7. 验收门禁

| 门禁 | 文件 | 作用 |
|---|---|---|
| 意图契约 | `utils/intentContract.ts` | 检查产出是否满足需求点名的对象/语言 |
| 新鲜度 | `utils/freshnessGate.ts` | 检查本轮是否真的落盘了新源码 |
| 独立验证 | `utils/independentVerifier.ts` | 不信任模型自述，独立核对产物 |
| 接缝 | `utils/seamGate.ts` | 写操作前确认改动范围 |
| 研究 | `utils/researchGate.ts` | 研究型需求先取证再下结论 |
| 分类/分诊 | `utils/triageGate.ts` | 失败类型分诊 |
| 技能调用守卫 | `utils/skillInvocationGuard.ts` | 防编排层互相调用/循环 |
| 诚实失败 | `utils/honestFailure.ts` | 失败时明确原因与尝试次数 |

## 8. 执行轨迹

`stores/trace.ts`：

- `startTrace(requirement)` 开一轮；
- `traceEvent(phase, ok, label, detail)` 记录 `intent` / `plan` / `tool` / `build` / `finish` 等阶段；
- 内部 emit `plugin://trace`，`TraceTimeline.vue` 实时展示；
- `exportTraceJson()` 导出完整轨迹，便于复盘。

V8.5 修复：`agent.routeAndSend` 在意图接收、编译中、编译完成/失败节点补了 `traceEvent`，面板不再长期为空。

## 9. 已知限制

1. **新领域技能未接入构建器**：`rust_web3` / `go_backend` / `embedded_c` 只有技能模板，`start_build` 仍只支持四种类型。
2. **专业模式依赖网页 DOM**：网页改版、限流、验证码都会影响抓码，现有兜底多但仍是最大不稳定源。
3. **工具循环依赖模型 function calling**：小模型不吐 tool_calls 时依赖 `salvageToolCalls` 与代码块降级。
4. **`agent.ts` 过大**：约 6000 行，抓码/编译/修复/站点切换全在一个 store，后续应按阶段拆分。
5. **多端协同主脑桥**：桥内实现仍是兜底编译（见 07），并未真正把手机任务转进本地 orchestrator。
6. **意图理解上限**：规则 + 可选副脑/免费池兜底；复合需求在 V9.2+ 由办公室/TaskStep 拆分，但单轮自然语言歧义仍需澄清。逐级判定与修复清单见 [12 L6 意图理解评估与 V9.0 差距](12-l6-intent-v9-gap.md)。

## 10. V9.3 工具与技能挂载增量

- **工具数**：`toolRegistry.ts` 注册 **64** 个工具（新增文档/PDF/海报、定时任务、专家咨询、exe 插件相关工具）；完整清单以注册表为准。
- **技能数**：内置 **54** 个技能（`BUILTIN_SKILL_VERSION = 23`），另有工程技能、开发专家技能与 **80** 个游戏开发技能按需挂载。
- **挂载规则**：重复能力不重复接入；技能正文按需读取，不整份塞入上下文；主脑 tier 固定 `on-demand`，平时不占基础 Token。
- **并行约束**：多任务并行在 `orchestrator.ts` 做 fail-closed 阻断；隔离项目根、上下文、产物路径、预算与执行状态，无冲突才并行分派。
- **自愈/验收**：阶段验收通过才交棒；工具参数缺失等内部错误由前端拦截为友好文案或折叠到执行日志，主面板不展示底层报错刷屏。
