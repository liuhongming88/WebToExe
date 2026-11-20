# L6 冲刺 · 第一批（P0）架构设计：LoopKernel + 任务级预算 + 反思升级

> 状态：**接口设计待确认**（本文档只定架构与接口，不含实现细节的讨价还价）
> 目标仓库：`D:\WebToExe 工业级多智能体工作台`
> 基线 commit：`5377446 chore: 锁定L6改造前基线`
> 设计者身份：先架构后编码，先接口后实现，禁止边写边修

---

## 一、要解决的真问题

现在的循环是"守门员"：`max_turns = 8`、同错 2 次熔断、连读 3 次熔断、失败直接回传给用户。
L6 要的是"施工队"：给一个预算，在预算内自己试错，只有预算花完或需要人拍板才上报。

**所以第一批不叫"调大轮次"，而是三件事一起做**：

1. 把"轮次/时间/Token/金额"统一成一个**可记账的预算对象**（`TaskBudget`）；
2. 把"熔断"改成**升级阶梯**（换策略 → 升模型 → 拆任务 → 上报）；
3. 把两个循环的上限来源从**硬编码常量**改成**预算推导**（Rust 与前端统一口径）。

---

## 二、模块与文件布局

只新增，不修改现有逻辑（接线单独一次 commit，可单独回退）：

```
app/src-tauri/src/kernel/
├── mod.rs        # LoopKernel：唯一权威循环（泛型，不依赖 Tauri）
├── budget.rs     # TaskBudget：任务级预算 + 记账 + 耗尽判定
├── reflect.rs    # Reflector：失败归因 + 升级阶梯
└── ledger.rs     # TaskLedger：任务账本（JSONL 追加写）

app/src-tauri/src/route/
├── mod.rs
└── complexity.rs # ComplexityScore：本地难度打分 → 三档模型路由
```

**为什么账本先不用 SQLite**：P0 只需要"追加 + 读最近 N 条 + 按难度桶算失败率"，JSONL 足够，且不新增 `rusqlite` 依赖（编译时间与链接风险）。真正的图谱查询（心智建模）在第三批再上 SQLite。

---

## 三、核心接口（这是需要你过目的部分）

### 3.1 预算对象 `budget.rs`

```rust
pub struct BudgetLimits {
    pub max_tokens: u64,      // 默认 300_000
    pub max_wall_ms: u64,     // 默认 900_000（15 分钟）
    pub max_rounds: u32,      // 默认 40（替代现在的 8 / 6）
    pub max_cost_cents: u64,  // 默认 0 = 不限额（免费池不产生费用）
}

pub struct BudgetSpent {
    pub tokens_in: u64, pub tokens_out: u64,
    pub rounds: u32, pub wall_ms: u64, pub cost_cents: u64,
}

pub enum BudgetVerdict {
    Ok,
    Warning(f32),                 // 用量 ≥ 70%，UI 提示但不打断
    Exhausted(ExhaustedDim),      // 任一维度触顶 → 循环必须停
}
pub enum ExhaustedDim { Tokens, WallClock, Rounds, Cost }

impl TaskBudget {
    pub fn new(limits: BudgetLimits) -> Self;
    pub fn tick_round(&mut self) -> BudgetVerdict;        // 每轮开始调用
    pub fn charge(&mut self, usage: Usage) -> BudgetVerdict;  // 拿到上游 usage 后记账
    pub fn charge_cost_cents(&mut self, cents: u64) -> BudgetVerdict;
    pub fn snapshot(&self) -> BudgetSnapshot;             // 给前端 HUD 用
}
```

**语义约定（关键，避免以后扯皮）**：
- 预算是**消耗型**的，只增不减；
- `Warning` 不打断，`Exhausted` 才停；
- 停的时候必须带 `BudgetSnapshot`，前端能说清"钱花在哪一维"。

### 3.2 反思与升级 `reflect.rs`

```rust
pub enum ErrorClass { Compile, Patch, Protocol, Tool, Model, Timeout }

pub enum Escalation {
    Continue,
    ChangeStrategy(String),    // 同错第 2 次：换策略，附具体动作提示
    EscalateModel(ModelTier),  // 同错第 3 次：升模型档
    SplitTask(String),         // 同错第 4 次：拆任务
    GiveUp(String),            // 同错第 5 次：上报用户，必须带诊断
}

pub struct Reflection {
    pub error_class: ErrorClass,
    pub diagnosis: String,   // 发生了什么
    pub hypothesis: String,  // 我判断原因是什么
    pub next_step: String,   // 下一步具体做什么
    pub streak: u32,         // 连续同一错误的次数
}

impl Reflector {
    pub fn on_failure(&mut self, class: ErrorClass, key: &str, feedback: &str) -> (Escalation, Reflection);
    pub fn on_success(&mut self);
}
```

**升级阶梯（默认阈值，可配）**：

| 连续同一错误 | 动作 | 具体含义 |
|---|---|---|
| 1 | `Continue` | 正常重试 |
| 2 | `ChangeStrategy` | 换策略，附该类错误的专用提示（编译类：先读全文再整体重写函数；补丁类：search 片段失效改整文件写） |
| 3 | `EscalateModel` | 升到中档/强模型（付费未授权时**只升到中档，不扣费**） |
| 4 | `SplitTask` | 把大目标拆成可验证子目标重来 |
| 5 | `GiveUp` | 停止，带着"试过 N 种方案 + 诊断"上报，不再空转 |

### 3.3 内核 `mod.rs`

```rust
pub trait LoopHost {
    /// 调一次模型（内部保存返回文本）；budget 用于按档位选模型
    fn call_model(&mut self, feedback: Option<&str>, esc: &Escalation, budget: &TaskBudget) -> Result<(), KernelError>;
    /// 解析上一轮文本 → 执行动作 → 必要时编译；返回本步结果
    fn step(&mut self) -> Result<StepOutcome, KernelError>;
}

pub enum StepOutcome {
    Done(String),          // finish 或编译通过
    Working,               // 正常推进（写码/读文件/换环境）
    Failed(Failure),       // 失败：带错误分类 + 归一化 key + 反馈文本
}

pub struct LoopKernel<H: LoopHost> { host: H, budget: TaskBudget, reflector: Reflector, ... }
impl<H: LoopHost> LoopKernel<H> {
    pub fn run(&mut self) -> Result<KernelOutcome, KernelError>;
}

pub struct KernelOutcome {
    pub ok: bool,
    pub rounds: u32,
    pub message: String,
    pub stop_reason: StopReason,   // Finished / BudgetExhausted / GiveUp / Canceled
    pub reflections: Vec<Reflection>,
    pub snapshot: BudgetSnapshot,
}
```

**设计取舍（要你确认的点）**：
- 内核**不碰** `BrainAction` 的解析与执行——那部分留在 `brain.rs`，通过 `LoopHost` 注入。好处是内核是纯逻辑，能单测、能复用给未来的 PM/Coder/QA 每个角色。
- 内核**只管三件事**：记账、判停、给升级指令。它不评判模型好坏。

### 3.4 难度路由 `complexity.rs`

```rust
pub struct ComplexityScore { pub total: u8, pub dims: Dims }
pub struct Dims { pub length: u8, pub scope: u8, pub build: u8, pub keyword: u8, pub history: u8 }

pub struct RouteContext {
    pub needs_build: bool,          // 是否要产出可运行物
    pub file_count: usize,          // 涉及文件数的估算（0 = 未知）
    pub history_fail_rate: Option<f32>, // 同难度桶历史失败率（来自 ledger）
    pub paid_allowed: bool,         // 用户是否授权付费渠道
}

pub fn score(req: &str, ctx: &RouteContext) -> ComplexityScore;
pub fn tier_for(s: &ComplexityScore, paid_allowed: bool) -> ModelTier;  // Cheap(<30) / Mid(30-69) / Strong(≥70)
```

打分权重（本地零成本，不调模型）：长度 20 / 范围 25 / 是否要编译 25 / 高难词 15 / 历史失败率 15。

**付费红线**：`paid_allowed == false` 时 `Strong` **强制降为 `Mid`**，绝不在后台静默扣费——这条和现成的 `ALLOW_PAID_CHANNELS` 语义保持一致。

---

## 四、接线方式（第二批动作，等你确认后做）

1. `brain.rs::brain_protocol_build` 内部改成：`LoopKernel::new(brain_host, TaskBudget::from_config())`，把现有的 `parse_action` / `execute_action` / `gpp_build` 包进 `LoopHost`。
2. `Guardian` 不删除，**降级为 `Reflector` 的输入之一**（它的"同一错误键"逻辑直接复用 `guardian_compile_key`）。
3. `ReadGuard` 保留原样（只看不改确实是病，但要改成"提醒"而非"熔断"，阈值 3 → 5）。
4. 前端 `agent.ts:3690 maxTurns: 6` 改成从预算推导（`min(limits.max_rounds, 40)`），不再写死。
5. 开关：`budget.json` 里 `enabled`（默认 **false**）。关闭时走原路径，一键回退。

---

## 五、配置与落盘

`%APPDATA%/WebToExeLhm/budget.json`：

```json
{
  "enabled": false,
  "limits": { "maxTokens": 300000, "maxWallMs": 900000, "maxRounds": 40, "maxCostCents": 0 },
  "reflect": { "strategy": 2, "model": 3, "split": 4, "giveup": 5 }
}
```

账本：`%APPDATA%/WebToExeLhm/ledger/tasks.jsonl`，单条记录：

```json
{ "taskId":"...", "ts":0, "score":57, "tier":"mid", "rounds":12,
  "tokens":84200, "costCents":0, "ok":true, "stopReason":"finished" }
```

---

## 六、验收口径（第一批过不过，看这四条）

| # | 验收项 | 判据 |
|---|---|---|
| 1 | 预算耗尽必须停 | 单测：Token/轮次/时间/金额 四维各自触顶都能独立停下，且返回正确的 `ExhaustedDim` |
| 2 | 升级阶梯必须递进 | 单测：同错 1→5 次依次产出 `Continue → ChangeStrategy → EscalateModel → SplitTask → GiveUp`；换错误立即重置 |
| 3 | 付费红线不可破 | 单测：`paid_allowed=false` 时 `Strong` 必降 `Mid` |
| 4 | 真机行为 | 给一个故意编译不过的 C++ 工程：40 轮内自愈出 exe；修不好时报告必须含"试过 N 种方案"，全程不弹"超过最大轮次" |

---

## 七、本批不做的事（防止范围蔓延）

- 不做双脑彻底合并（legacy `run_loop` / `brain_build` 先标记 deprecated，等 P0 真机验收通过再删）。
- 不做多智能体、不做心智图谱、不做环境感知——那是第二、三、四批。
- 不改任何现有提示词；反思文本只作为"下一轮反馈前缀"注入，不重写 system prompt。

---

## 八、回滚方案

- 本批全部新增文件，`lib.rs` 只加两行 `mod` 声明；
- 接线单独 commit，`budget.enabled=false` 即回到现行为；
- 每个 commit 独立可 revert，不产生"改一半"的中间态。
