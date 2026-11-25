# 13 自然语言理解升级方案

> 面向问题：**V9.0 平台智能体「有点傻」——用户说人话，它经常听不懂、答非所问、或者直接猜错技术栈。**
>
> 本章先给结论，再用源码定位「傻」在哪，最后给一套不改技术栈、不加依赖、不污染网页 AI 提示词的分阶段改造方案。
>
> 关联章节：[04 多智能体与工具循环](04-agent-tool-loop.md)、[12 L6 意图理解评估与 V9.0 差距](12-l6-intent-v9-gap.md)。

---

## 1. 结论速览

平台现在不是「不会理解」，而是**只做了「关键词分类」，没做「语义结构化」**：

| 现象 | 真正原因 | 代码位置 |
|---|---|---|
| 「做个能计分的打地鼠」能识别，但「整个像微信那样的聊天界面」就懵 | 动作/对象全靠词表碰撞，同义改写、长句、比喻没有入口 | [intentClassifier.ts](file:///e:/WebToExe%20工业级多智能体工作台/app/src/utils/intentClassifier.ts#L130-L180) |
| 用户只打一个名词（「贪吃蛇」）时好时坏 | 规则层判 chat(55)，靠 `isPureChatTurn` 特判放行；没有「省略动词」的统一恢复 | [requirement.ts](file:///e:/WebToExe%20工业级多智能体工作台/app/src/stores/requirement.ts#L910-L928) |
| 明明说了「不是网页，要能双击运行的 exe」还是被判网页 | 否定/对比只覆盖固定词形，作用域没有解析 | [requirement.ts](file:///e:/WebToExe%20工业级多智能体工作台/app/src/stores/requirement.ts#L120-L151) |
| 追问永远问「控制台 / 桌面窗口 / 网页大屏 / 安卓 APK」 | 澄清卡是固定 4 选项，**问的是交付形态，不是「你要做什么内容」** | [agent.ts](file:///e:/WebToExe%20工业级多智能体工作台/app/src/stores/agent.ts#L1257-L1318) |
| 副脑已经接入了，但还是靠关键词 | 副脑只返回 `intent_type/language/ui_type/domain/confidence`，**不判 create/modify/build，不抽功能点/约束/缺失槽位** | [brain.rs](file:///e:/WebToExe%20工业级多智能体工作台/app/src-tauri/src/brain.rs#L5092-L5117) |
| 多轮对话里「刚才那个改成深色」接不住 | 只把最近 5 条需求拼给副脑做消歧义，没有把项目/文件/上一轮产物当事实 | [requirement.ts](file:///e:/WebToExe%20工业级多智能体工作台/app/src/stores/requirement.ts#L2275-L2312) |
| 用户纠正一次，下次还犯 | 只有「澄清交付形态」会沉淀；用户说「不是这个意思」不进入任何学习闭环 | [clarifyMemory.ts](file:///e:/WebToExe%20工业级多智能体工作台/app/src/utils/clarifyMemory.ts#L54-L80) |

**一句话**：现有链路是「**规则分类 → 置信度不够就弹固定澄清 → 把原话丢给网页 AI**」。它缺的是中间那层「**把自然语言整理成结构化任务书**」的能力。

改造的核心不是换模型，而是补一个 **Intent IR（意图中间表示）**：规则先抽、模型按需补、槽位驱动追问、契约驱动验收、纠正结果回收成 few-shot。

### 1.1 落地状态（P0 三件套，2026-11-25）

| P0 项 | 状态 | 代码落点 |
|---|---|---|
| 归一化 / 否定对比 / 指代消解 | ✅ 已落地 | [intentUnderstanding.ts](file:///e:/WebToExe%20工业级多智能体工作台/app/src/utils/intentUnderstanding.ts) |
| 缺什么问什么（内容优先） | ✅ 已落地 | [requirement.ts](file:///e:/WebToExe%20工业级多智能体工作台/app/src/stores/requirement.ts) `intentSlots` + [agent.ts](file:///e:/WebToExe%20工业级多智能体工作台/app/src/stores/agent.ts) `clarifyGate` |
| 理解回显 + 一键确认 | ✅ 已落地 | [ClarifyModal.vue](file:///e:/WebToExe%20工业级多智能体工作台/app/src/components/workbench/ClarifyModal.vue) + 日志回显 |
| 意图 Agent 固化到平台 | ✅ 已落地 | `INTENT_AGENT_SYSTEM` 接管网页 AI 兜底；名册新增「意图理解专家」[agent_registry.json](file:///e:/WebToExe%20工业级多智能体工作台/app/public/agent_registry.json) |
| 槽位驱动澄清 / 纠正学习 | 🟡 部分 | 槽位已接；反馈样本库（P0-6）待接 |

回归口径：前端 `186 spec / 1900 it` 全绿，`vue-tsc --noEmit` 通过。

---

## 2. 现状拆解：一条需求到底怎么被理解

### 2.1 主链路

```
用户输入
  │
  ├─ orchestrator.dispatch()                 总控唯一入口
  │    ├─ isResumeCommand / MCP_INTENT_RE    特殊口令短路
  │    ├─ classifyUserIntent()               规则动作分类（CHAT/ANALYZE/CREATE/MODIFY/BUILD）
  │    ├─ isPureChatTurn()                   闲聊硬闸门
  │    └─ requirement.analyze()
  │          └─ resolveIntent()              三层叠加
  │               ① 副脑 route_intent（API/网关，失败回退本地）
  │               ② 免费池 free_pool_intent（副脑没命中时）
  │               ③ 网页 AI brainAsk（前两者全灭时）
  │               → decideIntent() 合并：显式点名 > 上下文锚定 > 副脑 > 免费池 > 网页 AI > 记忆 > 本地 cpp
  │
  ├─ clarifyGate()                           置信度 < 阈值 → ClarifyModal（4 个交付形态）
  ├─ routeSkill()                            技能挂载 + 可选模型仲裁
  └─ agent.routeAndSend()                    liteProtocol → 网页 AI / API → 抓码 → 编译
```

关键事实：

1. **动作判定与语言判定是两套规则**。`classifyUserIntent` 用 P0 词表判动作；`decideIntent` 判语言/形态/领域。两边通过 `mergeBrainAction` 做了弱合并，但副脑的 `code/chat/analyze/research` 并不等于 `create/modify/build`。
2. **副脑输出维度太窄**。`INTENT_SYSTEM` 只要求 5 个字段，最多 320 token；没有「功能点、约束、禁止项、缺失信息、子任务」。
3. **澄清触发条件太粗**。`shouldClarifyIntent` 只看 `intent_type === "code" && (confidence < 70 || !language)`，不检查「内容槽位、目标目录、是否要 exe、验收标准」。
4. **网页 AI 侧刻意保持极简**。`liteProtocol` 只发编译约束 + 需求本体（这是对的，避免污染与拖慢），所以**理解责任必须留在本地**，不能指望网页 AI 猜。
5. **没有反馈学习**。`clarifyMemory` 只记录 4 种交付形态；用户否定、改口、补充约束都不入库。

### 2.2 现有能力不是零，问题在「不闭环」

已经有的好底子（不要重写）：

- 7 类动作 + 置信度 + 可解释信号：`classifyIntent` / `intentLogLine`；
- 三层叠加 + 来源标注：`decideIntent` 的 `source`（explicit/context/brain/free-pool/web-ai/brain-local/memory/local）；
- 澄清阈值可校准：`recommendedClarifyThreshold`；
- 意图契约与机械验收：`buildIntentContract` / `mechanicalCheck`；
- 多意图拆解基础：`decomposeRequirement`（枚举 / 分号 / 先-再-最后）；
- 复杂度分档与付费红线：`route::complexity::score` / `tier_for`。

缺的是：**把这些点串成一条「解析 → 补全 → 执行 → 验收 → 学习」的闭环**。

---

## 3. 目标：I-L6「理解闭环」的可观察标准

不要用「感觉更聪明」验收，用 6 条可测行为：

| 维度 | 达标行为 | 当前 |
|---|---|---|
| 结构化解析 | 一句话能拆出：动作、目标物、交付形态、技术栈、功能点、约束、禁止项 | 🟡 只有动作 + 语言/形态 |
| 槽位补全 | 只问真正缺的槽位；内容缺失先问内容，不问交付形态 | ❌ 固定 4 选项 |
| 上下文消解 | 「刚才那个」「它」「改成深色」能绑定到上一轮任务/文件/产物 | 🟡 只传 5 条原文 |
| 多意图编排 | 「先修编译错误，再把界面改深色，最后打包」能拆成有序子任务 | 🟡 能拆，但计划链不按依赖执行 |
| 假设显式化 | 不追问时，明确写出「我假设你要 X」，用户可一键否决 | ❌ 无 |
| 纠正学习 | 用户说「不是这个意思」后，同类表达下次优先正确解释 | ❌ 无 |

---

## 4. 方案总览：Intent IR 五层

```
L0 归一化     全角/引号/换行/粘贴噪声/代码块剥离/中英混写
   ↓
L1 规则抽取   动作词、对象词、语言词、否定/对比、显式槽位（纯函数，0 token）
   ↓
L2 语义补全   仅当 L1 置信度不足或句子复杂 → 本地网关副脑返回 JSON（按需、缓存、超时）
   ↓
L3 槽位决策   必填槽位缺失 → 只问缺的那一个；可假设的 → 写进“假设清单”
   ↓
L4 任务成型   Intent IR → 计划 DAG + 验收契约 + 执行通道（web / dev / kid）
   ↓
L5 反馈学习   用户纠正/澄清/验收失败 → 本地样本库 → 下次作为 few-shot 检索
```

设计原则（与仓库现有约束一致）：

- **不新增依赖**：全部 TS 纯函数 + 现有 Rust 命令扩展。
- **不污染网页 AI**：`liteProtocol` 保持极简；上下文与结构化结果只在本地编排层和本地副脑使用。
- **按需烧 token**：L2 只在「规则置信度 < 阈值 / 复合句 / 指代句」时调用；结果按「归一化文本哈希」缓存；单次超时 6–8s，失败立即回 L1。
- **不静默降级**：每个槽位都带 `source` 和 `confidence`，日志可解释「为什么这么理解」。

---

## 5. 数据模型：Intent IR

新增纯类型模块 `app/src/utils/intentIR.ts`（不调用任何 API）：

```ts
export type IntentAction = "create" | "modify" | "build" | "analyze" | "chat" | "question" | "lookup";

export type SlotSource = "user" | "context" | "project" | "brain" | "memory" | "assumption";

export interface Slot<T> {
  value: T;
  confidence: number;   // 0-100
  source: SlotSource;
  /** 用户原话中的证据片段，日志/回显用 */
  evidence?: string;
}

export interface SubTask {
  id: string;
  action: IntentAction;
  goal: string;
  dependsOn: string[];  // 依赖的子任务 id，形成 DAG
}

export interface IntentIR {
  raw: string;
  action: Slot<IntentAction>;
  /** 用户到底要做什么（一句话，不带技术栈） */
  goal: Slot<string>;
  /** 交付物：exe / console / web / dashboard / game / script / plugin / doc */
  deliverable: Slot<string>;
  language: Slot<"cpp" | "html" | "python" | "">;
  uiType: Slot<"console" | "gui" | "web" | "mobile" | "dashboard" | "">;
  domain: Slot<"" | "game" | "tool" | "data" | "network" | "vision" | "audio">;
  /** 必须实现的功能点（可机械验收） */
  features: string[];
  /** 用户明确约束：离线、单文件、双击运行、深色、Qt、不联网… */
  constraints: string[];
  /** 用户明确不要的东西 */
  nonGoals: string[];
  /** 需要操作的本地目标：目录/文件/产物 */
  targets: string[];
  /** 未消除的歧义；空数组 = 可直接开工 */
  ambiguities: string[];
  /** 不追问时采用的假设，必须回显给用户 */
  assumptions: string[];
  /** 多意图拆解；单任务时为空数组 */
  subtasks: SubTask[];
  /** 最终判定依据：rules / brain / web-ai / memory */
  source: string;
  confidence: number;
}
```

`IntentIR` 是**唯一事实源**：`decideIntent`、`buildIntentContract`、`decomposeRequirement`、`clarifyGate` 都从它取值，避免现在「动作一套、语言一套、契约又一套」的漂移。

---

## 6. 分阶段落地

### P0 · 六条「立刻变聪明」的最小改动（不改架构、不加依赖）

#### P0-1 理解回显 + 一键纠正（收益最大）

在真正执行前，用 IR 生成一行回显：

> 我理解你要：**做一个能计分的打地鼠 H5 小游戏**（离线单文件，验收 4 条）—— [对] [改一下]

- 不改网页 AI 提示词，纯前端；
- 「改一下」打开槽位面板，用户只改错的那一项；
- 用户点「对」= 正样本，点「改」= 负样本，直接喂给 L5。

落点：`agent.ts` 的 `clarifyGate` 之前；复用 [ClarifyModal.vue](file:///e:/WebToExe%20工业级多智能体工作台/app/src/components/workbench/ClarifyModal.vue)，在主布局增加一行理解回显。

#### P0-2 澄清改为「缺什么问什么」

现在 `shouldClarifyIntent` 只按整体置信度；改为槽位检查：

| 缺失槽位 | 问法 | 不再问 |
|---|---|---|
| `goal` 空（只有「做个网页」） | 做什么内容？给谁用？（举例：记账 / 看板 / 小游戏） | 不问控制台还是网页 |
| `deliverable` 空但 goal 明确 | 要双击运行的 exe，还是浏览器打开的网页？ | 不问内容 |
| `targets` 空且动作是 modify/build | 改哪个项目/文件？（可自动带出最近项目） | 不问技术栈 |
| `features` 空且是 create | 必须有哪 2–3 个功能？ | 不问配色 |

保留原 4 选项作为「交付形态兜底」，但**内容槽位优先**。

#### P0-3 否定 / 对比 / 指代规则包

在 `requirement.ts` 现有 `NEGATED_ACTION` 基础上补三类别名（纯正则，零成本）：

- 对比：`不是A，是B` / `不要A要B` / `我说的是B不是A`；
- 否定作用域：`别用 C++`、`不用联网`、`不需要登录`；
- 指代：`刚才那个` / `上面说的` / `它` / `这个项目` → 绑定 `runState.current`、最近产物、当前项目根。

产出：`utils/intentNormalize.ts`（归一化 + 否定作用域标记），供 L1 使用。

#### P0-4 上下文事实包（只给本地副脑，不给网页 AI）

`resolveIntent` 目前传 `recentDialogue` 5 条。扩展为结构化事实包：

```ts
interface IntentContextPack {
  recentRequirements: string[];   // 最近 5 条用户原话
  lastIntent?: IntentIR;          // 上一轮结构化结果
  project?: { root: string; languages: string[]; files: string[] };
  lastArtifact?: { path: string; kind: string };
  activeSkill?: string;
}
```

序列化后作为 `route_intent` 的 `context` 参数（Rust 端已支持 `context: Option<&str>`），**不进入网页 AI 提示词**。

#### P0-5 副脑 Schema v2

把 `INTENT_SYSTEM` 从 5 字段扩到 10 字段（仍是单 JSON、仍 320 token 级）：

```json
{
  "action": "create|modify|build|analyze|chat|question|lookup",
  "goal": "一句话说清要做什么",
  "deliverable": "exe|console|web|dashboard|game|script|plugin|doc",
  "language": "cpp|html|python|",
  "ui_type": "console|gui|web|mobile|dashboard|",
  "domain": "game|tool|data|network|vision|audio|",
  "features": ["计分", "倒计时", "重开"],
  "constraints": ["离线", "单文件"],
  "non_goals": ["不要登录"],
  "missing_slots": ["content"],
  "confidence": 0-100
}
```

规则：

- 明确点名技术栈时**不调用**副脑（省 token）；
- 返回缺字段/非法值时，降级为 L1 结果，不做猜测；
- `confidence < 70` 才进入 L3 追问，否则直接成型。

#### P0-6 纠正学习（few-shot，不训练）

新增本地样本库 `%APPDATA%/WebToExeLhm/intent_feedback.jsonl`，每行：

```json
{"text":"不是网页，要能双击运行的exe","wrong":"html","right":"cpp/console","note":"否定对比","ts":1730000000}
```

下次 L2 调用时，按文本相似度（复用 `memoryGate.tokenize`）检索 top-3 注入副脑提示词作为 few-shot。**这是「越用越懂你」的最低成本实现，不需要微调模型。**

### P1 · 架构升级（仍不加依赖）

1. **多意图 DAG**：`decomposeRequirement` 的结果升级为 `SubTask[]`，写入 `runState` / `taskGraph`，按依赖执行；失败的子任务只回滚自己，不再整轮重来。
2. **契约前置**：`buildIntentContract` 直接消费 `IntentIR.features/constraints/nonGoals`，把「必须有的词」和「禁止项」在执行前就固定，验收时逐条判死。
3. **通道决策显式化**：`classifyExecutionMode` 的 `web/desktop/hybrid` 与 `IntentIR.deliverable` 合并，避免「OS 操作被当网页任务白跑一轮」。
4. **置信度校准**：每个槽位独立置信度，用 P0-6 的反馈数据统计「问/不问」的收益，动态调阈值（现有 `recommendedClarifyThreshold` 的自然延伸）。
5. **金标考卷**：把 `utils/intentTaskset.ts` 从 15 条扩到 100 条**真实用户表达**（含错别字、口语、指代、复合句、否定），加离线指标：动作准确率、槽位 F1、无效追问率。

### P2 · 可选增强（不影响主链）

- 本地小模型做离线槽位抽取（只在用户断网时启用，模型文件可选下载）；
- 技能/插件描述向量化检索（复用现有 tokens 统计，避免引入向量库依赖）；
- 从真实会话自动挖掘「规则没覆盖的表达」，生成候选词表补丁，人工确认后合入。

---

## 7. 与「极简网页提示词」的边界

用户明确要求专业/儿童模式只发极简内容。本方案严格遵守：

| 内容 | 去向 |
|---|---|
| 结构化 Intent IR、槽位、假设、验收契约 | **本地**（Pinia + Rust），不进网页 AI |
| 编译约束、儿童风格 | 网页 AI（现有 `liteProtocol` / `kidStyleRule`） |
| 用户原始需求 | 网页 AI（原样） |
| 上下文事实包 | **只给本地副脑** `route_intent` |
| 纠正样本 | 本地 `intent_feedback.jsonl` |

因此「变聪明」不会以「网页 AI 提示词膨胀」为代价。

---

## 8. 验收方式

### 8.1 离线指标（不依赖真实用户）

| 指标 | 目标 | 说明 |
|---|---|---|
| 动作分类准确率 | ≥ 90% | 100 条金标语料，含 30% 长尾表达 |
| 必填槽位召回 | ≥ 85% | goal / deliverable / language / targets |
| 无效追问率 | ≤ 15% | 用户点「没必要问」的比例 |
| 纠正复用率 | ≥ 60% | 同类表达第二次不再犯 |
| 单次意图延迟 | P95 ≤ 800ms | 规则命中时不调副脑 |

### 8.2 五个必须跑通的人工场景

| 输入 | 期望 |
|---|---|
| 做个能计分的打地鼠 | create / game / html / features=[计分,倒计时,重开]，不问交付形态 |
| 不是网页，要能双击运行的 exe | 正确识别否定 + 对比，deliverable=exe，language=cpp |
| 刚才那个改成深色 | modify + 绑定上一轮目标文件，不问「改哪个」 |
| 先修编译错误，再把界面改深色，最后打包 | 3 个子任务 + 依赖顺序 |
| 分析下这个项目的依赖 | analyze，不写盘、不编译，注入项目上下文 |

### 8.3 落点与测试

- 新增纯函数测试：`app/tests/intentIR.spec.ts`、`intentNormalize.spec.ts`、`slotPolicy.spec.ts`；
- Rust 侧：`brain.rs` 增加 `parse_intent_v2` 的 JSON 容错单测（缺字段、类型错、带前后缀）；
- 回归：现有 `intent-matrix.spec.ts` / `intentTaskset.spec.ts` 必须全绿。

---

## 9. 落地顺序与依赖

```
P0-3 归一化/否定规则 ─┐
P0-5 副脑 Schema v2 ──┼─→ Intent IR ─→ P0-2 槽位追问 ─→ P0-1 回显确认
P0-4 上下文事实包 ────┘        │
                               ├─→ P1-2 契约前置 ─→ P1-1 多意图 DAG
P0-6 纠正学习 ────────────────┘
                               └─→ P1-4 阈值校准 ─→ P1-5 金标考卷
```

建议先做 **P0-1 + P0-2 + P0-3**：不改后端、不改网页提示词，只改前端意图层，用户感知提升最明显；P0-5 + P0-6 再接副脑与学习闭环。

---

## 10. 风险与回退

| 风险 | 控制 |
|---|---|
| 副脑超时拖慢首字 | 6–8s 硬超时 + 规则结果先返回；副脑只做「补充」不做「阻塞」 |
| 副脑返回幻觉字段 | 严格枚举校验，非法值丢弃并记日志，不覆盖用户显式表达 |
| 追问过多惹烦用户 | 槽位分级（必填/可假设/可后补）+ 阈值校准 + 「别再问」记忆 |
| 回显确认增加一步点击 | 仅在置信度不足或存在假设时出现；明确需求直接执行 |
| 学习样本污染 | 只收「用户主动纠正」与「澄清结果」，按项目隔离，可一键清空 |

---

## 11. 一句话总结

**不要再往关键词表里加词。** 把「理解」从 `if/else 词表` 升级成 **Intent IR + 槽位驱动 + 按需语义补全 + 纠正学习**：规则负责快和可解释，模型负责长尾和同义改写，契约负责「做完到底算不算对」。这样既能让 V9.0 智能体听懂人话，又不会破坏现有的极简提示词、零依赖和离线可用原则。
