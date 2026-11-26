# V9.0 自动执行闭环失败项修复计划

## 一、目标与优先级

首位目标不是让模型“说做完了”，而是让软件拿到目标后能够：

**自动拆解 → 真实调用工具执行 → 逐项验收 → 缺漏自动复修 → 重新验收 → 诚实收口。**

任何 `doing / pending / blocked / failed`、任何 `acceptance.met !== true`、任何硬验收失败，都不能被模型 `finish`、普通文本回复、本地规则回退或提醒预算耗尽伪装成成功。

优先级：
1. P0：杜绝计划与验收的假成功。
2. P1：让产物验收失败自动回到真实执行链，复修后重新验收。
3. P2：复验并补齐否定语义，避免技术栈误判导致执行方向错误。
4. P3：修复真实模型路由衔接；只把 `brain/free-pool` 计为真实模型命中。

## 二、已确认根因与现状

### P0：计划门禁会主动放行

- `app/src/stores/planEvolution.ts:356-359`：`isPlanSettled` 把 `blocked` 与 `done/skipped` 一样视为结束。
- `app/src/stores/toolLoop.ts:799-814`：无工具 final 时，只提醒 `pending/doing`，且只检查 `planNudges < 3`；预算耗尽后可落入 `ok:true` 的 final。
- `app/src/stores/toolLoop.ts:1000-1041`：`finish` 对未完成计划、未确认验收最多提醒 2 次，随后仍可 `ok:true`；`blocked` 还被排除在未完成清单之外。
- `app/tests/plan-loop.spec.ts:193-235` 的三个反例仍为 `it.fails`，正是本轮 P0 考卷。
- 已有 `stepCompletionSatisfied / markStepDone / markStepFailed / handoffToHealer` 和重复失败 `plan_failed` 逻辑，应复用，不另造状态机。

### P1：验收失败没有驱动复修

- `app/src/stores/devmode.ts:1423-1528` 已完成需求拆解、`initialPlan` 和 `runOrchestratedLoop` 接线。
- `app/src/stores/devmode.ts:1632-1648` 的 `acceptBuildWithIntent` 失败后只记录日志、记忆和 toast，然后 `return false`，没有第二次真实执行与复验。
- `app/tests/devmode-tools.spec.ts:378-402` 已用 `it.fails` 固化该缺口。
- `app/src/utils/intentContract.ts:182-195,220-249,381-405` 已有 `mustHave` 抽取及逐项失败详情；`app/src/stores/acceptance.ts` 已拒绝“只有 `let score = 0`”的假计分。以上属于现有并发修复，必须先跑测试，不重复重写。
- 当前计分检查仍只要求更新证据，没有同时要求用户可见的展示证据。

### P2：否定归一未覆盖所有入口

- `app/src/stores/requirement.ts:123-145` 已新增 `resolveNegatedLanguage`，`detectExplicitLanguage` 已使用。
- `detectRequirementLanguage`（约 193-203）和 `detectTechIntent`（约 565-567）仍只调用 `stripNegatedWebHints`，同一句话可能在不同路径得到不同技术栈。
- `app/tests/intent-v9-deep-acceptance.spec.ts` 的 9 条长尾已由并发修改转为普通 `it`，但尚未由本轮重新验证，不能凭注释认定已通过。

### P3：本地回退会阻断或抢在真实免费池之前

- `app/src-tauri/src/brain.rs:4892-4940`：副脑不可用时会返回带本地语言判断的 `source=local`。
- `app/src/stores/requirement.ts:2217-2225`：只要该本地结果带 `language`，就不会调用 `freePoolIntent`。
- `app/src/stores/requirement.ts:429-461`：`decideIntent` 会先用 `brain-local`，再考虑免费池；免费池分支还未校验其 `source`，存在把本地结果标成 `free-pool` 的风险。
- `app/src-tauri/src/brain.rs:7002-7050` 的真实矩阵已要求 `source=free-pool`，应保留此严格口径。429、超时、外网不可用要报告真实原因，不新增固定睡眠或盲目重试。

## 三、实施步骤（垂直红 → 绿，每次只处理一个切片）

### 0. 固化当前基线

先运行现有专项测试、类型检查，区分“并发修改已经修好”和“仍然失败”的项目；不根据注释改测试，不覆盖工作区其他修改。后台命令 `yxnieihhcm` 不重复启动，收到完成通知后只需核对其结果与最新验证是否一致。

公共测试 seam 保持不变：
- 意图：`decideIntent` / `resolveIntent`。
- 执行：`runModelToolLoop` / `generateWithTools`。
- 验收：`buildIntentContract` / `mechanicalCheck` / `buildAcceptance` / `checkAcceptance`。

### 1. P0：未完成计划绝不成功收口

涉及：
- `app/tests/plan-loop.spec.ts`
- `app/src/stores/planEvolution.ts`
- `app/src/stores/toolLoop.ts`

步骤：
1. 将“计划始终未完成时不得返回成功”单独转为普通 `it`，确认当前红灯；修改 final/finish 的预算耗尽分支，仍有未收口步骤时统一返回 `ok:false`、`stopReason:"plan_failed"`，内容列明剩余步骤，不再进入成功 final。
2. 将“存在 blocked 步骤”转为普通 `it`；让 `isPlanSettled` 只把 `done/skipped` 视为成功结束，final/finish 的未收口清单统一包含 `pending/doing/blocked/failed`，不能出现“判定未结束但提醒列表为空”。
3. 将“验收项明确 met:false”转为普通 `it`；提醒预算内继续回灌未满足项，预算耗尽返回 `ok:false`、`stopReason:"plan_failed"`，保留未满足项文本。
4. 保留现有构建门禁、Healer、步骤完成硬校验、取消语义；无计划的普通对话不受影响，已有“三步复合任务全部 done”正例必须继续通过。

### 2. P1：逐项验收并自动复修一次

涉及：
- `app/tests/intent-v9-deep-acceptance.spec.ts`
- `app/src/utils/intentContract.ts`
- `app/src/stores/acceptance.ts`
- `app/tests/devmode-tools.spec.ts`
- `app/src/stores/devmode.ts`

步骤：
1. 先运行现有三条 I-L6 普通测试。若仍红，只修对应抽取/逐项核对缺陷：三个点名需求都进入契约，缺少任一 `mustHave` 都产生对应失败项；不为通过测试硬编码“CSV/深色”等答案，不扩大为无法机械判定的语义猜测。
2. 新增“只有 `score++`、没有任何用户可见输出仍失败”的反例，再补“更新 + 可见展示”的正常正例；`score` 验收必须同时具有分数变化证据和输出/渲染证据，只有初始化、只有更新、只有静态文字都不能通过。
3. 将 devmode 的 `it.fails` 转正，先用连续脚本证明“第一次验收失败后会再次进入编排”。第二次调用的用户上下文必须包含首次 `acceptance.failures` 的具体缺漏，而不是只重复原需求。
4. 在 `generateWithTools` 内把“编排 → 读取本轮真实产物/构建终态 → `acceptBuildWithIntent`”组织为最多两轮的小循环：首次验收失败则携带失败详情再次调用同一个 `runOrchestratedLoop`；第二轮重新读取新产物并完整复验，通过后才进入现有成功收尾。
5. 增加“第二次仍失败则 `false`”边界测试，断言最多两次编排、不递归调用 `generateWithTools`、不触发无关纯 API 降级、不宣称成功。用户取消时立即退出，不进入复修。

### 3. P2：统一否定语义输入

涉及：
- `app/src/stores/requirement.ts`
- 现有意图长尾/技术栈测试文件（只在缺少对应公共 seam 覆盖时补测试）

步骤：
1. 先跑 9 条长尾，保留已通过的并发修复。
2. 对仍会因入口不同而误判的路径，将 `detectRequirementLanguage`、`detectTechIntent` 与 `detectExplicitLanguage` 统一为消费 `stripNegatedWebHints(resolveNegatedLanguage(...))` 的结果。
3. 覆盖“不要用 C++，改用 Python”、英文 `Don't use C++; use Python instead`、双重否定网页和“说反了，就要 H5”；同时保留普通“用 C++ 写桌面程序”“用 Python 写 CLI”正例，防止误伤。

### 4. P3：真实模型路由与诚实降级

涉及：
- `app/src/stores/requirement.ts`
- 对应 `decideIntent` / `resolveIntent` 公共 seam 测试
- `app/src-tauri/src/brain.rs` 仅复用现有离线/真实测试，除非实测证明 Rust 侧另有缺陷，否则不做无关修改

步骤：
1. 添加回归：`routeIntent` 返回 `source=local` 且带语言时，`resolveIntent` 仍应调用一次 `freePoolIntent`。
2. `decideIntent` 只在 `ctx.brain.source === "brain"` 时进入真实副脑分支；本地回退不能抢在真实免费池之前。
3. 只有 `ctx.freePool.source === "free-pool"` 才能返回 `source:"free-pool"`；免费池自身降级为 `local` 时不得换标冒充真实命中。
4. 免费池不可用时才使用 `brain-local/memory/local` 等明确降级的结果，保留原 `source` 和 `note`；不承诺通过重试消除 429，不增加固定等待。

## 四、约束与决策

- 最小增量修改，保留当前工作区既有及并发变更，不顺手重构无关模块。
- 不重新打包安装版，不提交、不推送。
- 不用“会澄清”替代“已理解”，不用“编译成功”替代“需求逐项完成”，不用“本地规则命中”替代“真实模型命中”。
- 复修只有一次，避免无限递归；两次都失败必须诚实失败，并保留具体未通过项。
- 真实外网矩阵单独报告真实命中数与限流/超时，不因离线测试全绿就声称真实模型链路通过。

## 五、验证与交付结论

在 `app` 目录依次执行：

```powershell
npx vitest run tests/plan-state-machine.spec.ts tests/plan-loop.spec.ts tests/intent-v9-deep-acceptance.spec.ts tests/devmode-tools.spec.ts tests/intent-v9-acceptance.spec.ts
npx vue-tsc --noEmit
npx vitest run
```

在 `app\src-tauri` 目录执行：

```powershell
cargo check --lib
cargo test --lib brain::tests::free_pool_intent_uses_discovered_gateway_port -- --nocapture
cargo test --lib brain::tests::free_pool_intent_live_v9_matrix -- --ignored --nocapture
```

最终按以下口径汇报：
1. P0 三类假成功是否全部变为诚实失败，正常三步任务是否仍成功。
2. 验收失败是否真实发生第二次执行、是否重新验收，二次失败是否诚实退出。
3. 需求反推、缺项判失败、计分展示与变化是否逐项通过。
4. 长尾语义通过数及剩余错误样本。
5. 全量前端、类型、Rust 检查结果。
6. 真实矩阵分别列出 `brain/free-pool/local` 数量；只有前两者计为真实模型命中，外网失败单列，不计为产品通过。
