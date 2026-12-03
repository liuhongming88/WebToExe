//! 长任务运行时状态与检查点（L7 · 缺口 #1/#2）
//!
//! 目标：任意时刻都能拿到一份**完整、确定性、可跨会话恢复**的任务状态，
//! 并保留目标变更历史，让「用户中途改需求」有据可查。
//!
//! 三条硬约束（评审结论，全部落实在代码里）：
//!   1. **确定性序列化**：只用整数 + `BTreeMap` + 固定字段顺序，禁止 `f64` 与 `HashMap`；
//!      同一状态序列化两次必须逐字节相同，digest 才能跨进程、跨机器复现。
//!   2. **不做假成功**：`load` 必须真的从磁盘读回状态；索引坏了就扫描目录重建，
//!      快照坏了就回退到最近一个能通过 digest 校验的锚点，并标记 `degraded`。
//!   3. **不新增第二本账**：这里的 `BudgetMirror` 只是内核 `TaskBudget` 的**只读镜像**，
//!      用于断点恢复后把「已花多少」带到主界面；权威账本仍是 `kernel::budget` / `quota_core`。
//!   4. **快照只有一个生产者**：前端 `stores/runState` 负责创建与变更 RunState，总控和工具循环
//!      都经它提交完整 camelCase 快照；本模块及 `brain` 不另建任务状态，只负责校验、原子落盘与恢复。
//!
//! 本模块不依赖 Tauri，纯文件 + 逻辑，可直接单测。

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

/// 当前状态 schema 版本。字段语义不兼容变更时 +1。
pub const SCHEMA_VERSION: u32 = 1;
/// 每 N 个检查点落一个全量锚点；锚点之前、且早于最新锚点的增量快照会被清理。
pub const ANCHOR_EVERY: u64 = 5;
/// 无外部客观证据时的置信度上限（推理 / 模型自述）。
pub const DEFAULT_CONFIDENCE_CEILING: u8 = 85;
/// 有客观证据（编译通过 / 测试通过 / 文件真实存在）时的置信度上限。
pub const OBJECTIVE_CONFIDENCE_CEILING: u8 = 100;

/// 目标版本默认 UUID（Default 状态下保持自洽，不随机，保证 digest 可复现）。
const DEFAULT_GOAL_ID: u128 = 1;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 置信度：整数分值 + 封顶规则，避免 `f64` 带来的序列化抖动。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Confidence {
    /// 0~100
    pub value: u8,
    /// 依据：模型自述 / 工具返回 / 编译通过 / 测试通过 …
    pub basis: String,
    /// 当前依据允许的上限：推理最高 85，客观证据可到 100。
    pub ceiling: u8,
    /// 尚未评估（value 必为 0）
    pub unknown: bool,
}

impl Default for Confidence {
    fn default() -> Self {
        Self {
            value: 0,
            basis: "unevaluated".to_string(),
            ceiling: DEFAULT_CONFIDENCE_CEILING,
            unknown: true,
        }
    }
}

impl Confidence {
    /// 推理 / 模型自述：最高 85。
    #[cfg(test)]
    pub fn inferred(value: u8, basis: impl Into<String>) -> Self {
        let mut c = Self {
            value: value.min(DEFAULT_CONFIDENCE_CEILING),
            basis: basis.into(),
            ceiling: DEFAULT_CONFIDENCE_CEILING,
            unknown: false,
        };
        c.unknown = c.value == 0;
        c
    }

    /// 客观证据（编译 / 测试 / 探针）：允许到 100。
    #[cfg(test)]
    pub fn objective(value: u8, basis: impl Into<String>) -> Self {
        let mut c = Self {
            value: value.min(OBJECTIVE_CONFIDENCE_CEILING),
            basis: basis.into(),
            ceiling: OBJECTIVE_CONFIDENCE_CEILING,
            unknown: false,
        };
        c.unknown = c.value == 0;
        c
    }

    /// 重新赋值时按 ceiling 硬封顶（任何调用方都不能绕过）。
    #[cfg(test)]
    pub fn with_value(mut self, value: u8) -> Self {
        self.value = value.min(self.ceiling);
        self.unknown = self.value == 0;
        self
    }
}

/// 单步记录：Trace / 快照 / 置信采集共用一份结构。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskStep {
    pub step_id: Uuid,
    /// 单调递增序号（同一任务内唯一）
    pub seq: u64,
    /// 角色：orchestrator / coder / fixer / qa / healer …
    pub agent_role: String,
    /// 动作：write_file / compile / apply_patch / diagnose …
    pub action: String,
    /// 结构化摘要（不放整份源码，避免快照膨胀）
    pub payload: String,
    pub confidence: Confidence,
    pub timestamp: u64,
    /// 目标变更后旧步骤只标记失效，不删除（保留可追溯性）。
    pub is_stale: bool,
}

impl TaskStep {
    #[cfg(test)]
    pub fn new(
        seq: u64,
        agent_role: impl Into<String>,
        action: impl Into<String>,
        payload: impl Into<String>,
        confidence: Confidence,
        timestamp: u64,
    ) -> Self {
        Self {
            step_id: Uuid::new_v4(),
            seq,
            agent_role: agent_role.into(),
            action: action.into(),
            payload: payload.into(),
            confidence,
            timestamp,
            is_stale: false,
        }
    }
}

/// 目标版本：原话 + 可量化验收 + 歧义标记 + 变更说明。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoalVersion {
    pub version_id: Uuid,
    /// 上一版 id（首版为 None），形成可回溯的变更链。
    pub parent_id: Option<Uuid>,
    pub raw_goal: String,
    pub parsed_subgoals: Vec<String>,
    /// 量化验收标准（含数量 / 时长 / 字数 / 通过条件）
    pub quant_acceptance: Vec<String>,
    /// 歧义标记（“好看”“流畅”“尽量”等未量化表述）
    pub ambiguity_marks: Vec<String>,
    /// 本版相对上一版的变更说明
    pub change_note: String,
    pub timestamp: u64,
}

/// 目标派生结果（由原始需求文本解析，确定性）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoalSpec {
    pub raw_goal: String,
    pub parsed_subgoals: Vec<String>,
    pub quant_acceptance: Vec<String>,
    pub ambiguity_marks: Vec<String>,
}

/// 目标差异：用于日志与断点恢复时告诉用户「这次改了什么」。
#[cfg(test)]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoalDiff {
    pub from_version: Option<Uuid>,
    pub to_version: Uuid,
    pub changed: bool,
    pub raw_changed: bool,
    pub added_subgoals: Vec<String>,
    pub removed_subgoals: Vec<String>,
    pub added_acceptance: Vec<String>,
    pub removed_acceptance: Vec<String>,
    pub ambiguity_added: Vec<String>,
    pub ambiguity_resolved: Vec<String>,
    pub note: String,
}

/// 预算只读镜像（**不是账本**：账本唯一权威在 kernel::budget / quota_core）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetMirror {
    pub token_used: u64,
    pub token_quota: u64,
    /// 金额用「微元」整数，禁止 f64（避免 0.1+0.2 的序列化抖动）。
    pub cost_micros: u64,
    pub wall_ms_used: u64,
    pub step_count: u64,
}

/// 环境漂移：检查点里记录了文件 sha256，恢复前对比当前磁盘。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvDrift {
    pub path: String,
    pub expected: String,
    /// None = 文件已不存在
    pub actual: Option<String>,
}

/// 完整运行时状态（检查点主结构）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunState {
    pub schema_version: u32,
    pub task_id: Uuid,
    /// 当前需求原话（与当前目标版本一致）
    pub requirement: String,
    pub current_goal_version: Uuid,
    pub goal_history: Vec<GoalVersion>,
    pub steps: Vec<TaskStep>,
    /// 黑板共享状态（BTreeMap：digest 稳定）
    pub blackboard: BTreeMap<String, String>,
    pub budget: BudgetMirror,
    /// 领域适配器标识：code / novel / video / doc
    pub domain_tag: String,
    pub checkpoint_seq: u64,
    pub is_paused: bool,
    pub pending_approval: bool,
    /// 外部文件 sha256（相对项目根），用于恢复前漂移校验
    pub env_checksums: BTreeMap<String, String>,
    /// 断点说明（例如「暂停在 代码生成中」）
    pub resume_note: String,
    pub updated_at: u64,
}

impl Default for RunState {
    fn default() -> Self {
        let goal = GoalVersion {
            version_id: Uuid::from_u128(DEFAULT_GOAL_ID),
            parent_id: None,
            raw_goal: String::new(),
            parsed_subgoals: Vec::new(),
            quant_acceptance: Vec::new(),
            ambiguity_marks: vec!["验收标准未量化：至少给出一个可验证指标".to_string()],
            change_note: "默认初始目标（未设置需求）".to_string(),
            timestamp: 0,
        };
        Self {
            schema_version: SCHEMA_VERSION,
            task_id: Uuid::nil(),
            requirement: String::new(),
            current_goal_version: goal.version_id,
            goal_history: vec![goal],
            steps: Vec::new(),
            blackboard: BTreeMap::new(),
            budget: BudgetMirror::default(),
            domain_tag: "code".to_string(),
            checkpoint_seq: 0,
            is_paused: false,
            pending_approval: false,
            env_checksums: BTreeMap::new(),
            resume_note: String::new(),
            updated_at: 0,
        }
    }
}

impl RunState {
    /// 新建任务状态（时间戳显式传入，测试可复现）。
    #[cfg(test)]
    pub fn new_at(task_id: Uuid, raw_goal: impl Into<String>, timestamp: u64) -> Self {
        let raw = raw_goal.into();
        let spec = derive_goal(&raw);
        let goal = GoalVersion {
            version_id: Uuid::from_u128(DEFAULT_GOAL_ID),
            parent_id: None,
            raw_goal: raw.clone(),
            parsed_subgoals: spec.parsed_subgoals,
            quant_acceptance: spec.quant_acceptance,
            ambiguity_marks: spec.ambiguity_marks,
            change_note: "初始目标".to_string(),
            timestamp,
        };
        Self {
            schema_version: SCHEMA_VERSION,
            task_id,
            requirement: raw,
            current_goal_version: goal.version_id,
            goal_history: vec![goal],
            ..Self::default()
        }
    }

    pub fn current_goal(&self) -> Option<&GoalVersion> {
        self.goal_history
            .iter()
            .find(|g| g.version_id == self.current_goal_version)
            .or_else(|| self.goal_history.last())
    }

    /// 规范化 + 不变量校验。返回 warnings（不阻断保存，但会写进检查点元信息）。
    pub fn normalize(&mut self) -> Vec<String> {
        let mut warnings = Vec::new();
        self.schema_version = SCHEMA_VERSION;
        if self.goal_history.is_empty() {
            let spec = derive_goal(&self.requirement);
            let goal = GoalVersion {
                version_id: Uuid::from_u128(DEFAULT_GOAL_ID),
                parent_id: None,
                raw_goal: self.requirement.clone(),
                parsed_subgoals: spec.parsed_subgoals,
                quant_acceptance: spec.quant_acceptance,
                ambiguity_marks: spec.ambiguity_marks,
                change_note: "补建初始目标".to_string(),
                timestamp: self.updated_at,
            };
            self.current_goal_version = goal.version_id;
            self.goal_history.push(goal);
        }
        if !self
            .goal_history
            .iter()
            .any(|g| g.version_id == self.current_goal_version)
        {
            let fallback = self.goal_history.last().map(|g| g.version_id).unwrap_or_default();
            warnings.push(format!(
                "current_goal_version 不在 history 中，已回退到最近版本 {fallback}"
            ));
            self.current_goal_version = fallback;
        }
        if self.requirement.trim().is_empty()
            && self
                .current_goal()
                .map(|g| g.raw_goal.trim().is_empty())
                .unwrap_or(true)
        {
            warnings.push("需求原话为空：恢复后无法继续执行，需用户补充目标".to_string());
        }
        let mut seen = BTreeSet::new();
        for s in &self.steps {
            if !seen.insert(s.seq) {
                warnings.push(format!("步骤序号重复：{}", s.seq));
            }
            if s.confidence.value > s.confidence.ceiling {
                warnings.push(format!(
                    "步骤 {} 置信分 {} 超过上限 {}",
                    s.seq, s.confidence.value, s.confidence.ceiling
                ));
            }
        }
        if crate::kernel::domain::profile_for(&self.domain_tag).tag() != self.domain_tag.as_str() {
            warnings.push(format!("未知领域 {}，已回退 code", self.domain_tag));
            self.domain_tag = "code".to_string();
        }
        if self.updated_at == 0 {
            self.updated_at = now_ms();
        }
        self.budget.step_count = self.budget.step_count.max(self.steps.len() as u64);
        warnings
    }

    /// 追加一步（自动分配 seq），并回写 budget.step_count。
    #[cfg(test)]
    pub fn push_step(
        &mut self,
        role: impl Into<String>,
        action: impl Into<String>,
        payload: impl Into<String>,
        confidence: Confidence,
        timestamp: u64,
    ) -> u64 {
        let seq = self.steps.last().map(|s| s.seq + 1).unwrap_or(1);
        self.steps.push(TaskStep::new(seq, role, action, payload, confidence, timestamp));
        self.budget.step_count = self.budget.step_count.max(self.steps.len() as u64);
        self.updated_at = timestamp;
        seq
    }

    /// 目标变更：旧步骤全部标记失效（不删除），追加新版本并返回 diff。
    #[cfg(test)]
    pub fn revise_goal(&mut self, raw: &str, change_note: &str, timestamp: u64) -> GoalDiff {
        let spec = derive_goal(raw);
        let prev = self.current_goal().cloned();
        let next = GoalVersion {
            version_id: Uuid::new_v4(),
            parent_id: prev.as_ref().map(|g| g.version_id),
            raw_goal: raw.to_string(),
            parsed_subgoals: spec.parsed_subgoals,
            quant_acceptance: spec.quant_acceptance,
            ambiguity_marks: spec.ambiguity_marks,
            change_note: change_note.to_string(),
            timestamp,
        };
        for step in &mut self.steps {
            step.is_stale = true;
        }
        // 目标变更可能跨域（code → novel / video）：重算 domain_tag，恢复 / 续跑不会用旧域模板
        self.requirement = raw.to_string();
        self.current_goal_version = next.version_id;
        self.goal_history.push(next.clone());
        self.domain_tag = crate::kernel::domain::detect_domain(raw).tag().to_string();
        self.updated_at = timestamp;
        diff_goals(prev.as_ref(), &next)
    }

    /// 确定性 JSON：BTreeMap 有序、无 f64、字段顺序固定。
    pub fn canonical_json(&self) -> String {
        // serde_json 对同名结构体字段按声明顺序输出；BTreeMap 按键排序。
        serde_json::to_string(self).expect("RunState 序列化不应失败")
    }

    /// SHA-256 digest（小写 hex），跨进程可复现。
    #[cfg(test)]
    pub fn digest(&self) -> String {
        sha256_hex(self.canonical_json().as_bytes())
    }

}

/// 从原始需求派生：子目标 / 量化验收 / 歧义标记。
///
/// 规则保持简单可解释（宁少勿滥）：
///   - 子目标：按换行、分号、句号、中文顿号切分，去空去重；
///   - 量化验收：含阿拉伯数字 + 单位（个/条/章/字/秒/分钟/页/%/fps…）的子句；
///   - 歧义标记：命中模糊词，或整份需求没有任何量化验收。
pub fn derive_goal(raw: &str) -> GoalSpec {
    let text = raw.trim();
    let mut subgoals: Vec<String> = Vec::new();
    for part in text.split(['\n', '\r', '；', ';', '。', '、']) {
        let s = part.trim();
        if s.is_empty() {
            continue;
        }
        // 太短的连接词不算子目标
        if s.chars().count() < 2 {
            continue;
        }
        if !subgoals.iter().any(|x| x == s) {
            subgoals.push(s.to_string());
        }
    }

    let quant_re = regex::Regex::new(
        r"(?i)(\d+(?:\.\d+)?|[一二两三四五六七八九十百千]+)\s*(个|条|章|节|页|字|行|项|次|秒|分钟|小时|天|帧|fps|%|％|倍|万|kb|mb|gb|px|像素)",
    )
    .expect("量化验收正则应固定合法");
    let mut quant: Vec<String> = Vec::new();
    for part in text.split(['\n', '\r', '；', ';', '。', '，', ',']) {
        let s = part.trim();
        if s.is_empty() {
            continue;
        }
        if quant_re.is_match(s) && !quant.iter().any(|x| x == s) {
            quant.push(s.to_string());
        }
    }

    const VAGUE: [&str; 14] = [
        "好看", "美观", "大气", "高级", "流畅", "稳定", "快速", "好用", "简单", "差不多",
        "等等", "一些", "若干", "尽量",
    ];
    let mut ambiguity: Vec<String> = Vec::new();
    for w in VAGUE {
        if text.contains(w) {
            ambiguity.push(format!("「{w}」未量化（建议给出具体标准）"));
        }
    }
    if quant.is_empty() {
        ambiguity.push("验收标准未量化：至少给出一个可验证指标（数量/尺寸/时长/通过条件）".to_string());
    }

    GoalSpec {
        raw_goal: text.to_string(),
        parsed_subgoals: subgoals,
        quant_acceptance: quant,
        ambiguity_marks: ambiguity,
    }
}

/// 对比两版目标。集合类字段排序后输出，保证同一输入 diff 稳定。
#[cfg(test)]
pub fn diff_goals(prev: Option<&GoalVersion>, next: &GoalVersion) -> GoalDiff {
    let empty: Vec<String> = Vec::new();
    let prev_sub = prev.map(|g| &g.parsed_subgoals).unwrap_or(&empty);
    let prev_acc = prev.map(|g| &g.quant_acceptance).unwrap_or(&empty);
    let prev_amb = prev.map(|g| &g.ambiguity_marks).unwrap_or(&empty);

    let (added_subgoals, removed_subgoals) = set_diff(prev_sub, &next.parsed_subgoals);
    let (added_acceptance, removed_acceptance) = set_diff(prev_acc, &next.quant_acceptance);
    let (ambiguity_added, ambiguity_resolved) = set_diff(prev_amb, &next.ambiguity_marks);
    let raw_changed = prev.map(|g| g.raw_goal != next.raw_goal).unwrap_or(true);
    let changed = raw_changed
        || !added_subgoals.is_empty()
        || !removed_subgoals.is_empty()
        || !added_acceptance.is_empty()
        || !removed_acceptance.is_empty()
        || !ambiguity_added.is_empty()
        || !ambiguity_resolved.is_empty();

    let mut bits: Vec<String> = Vec::new();
    if raw_changed {
        bits.push("需求原话变更".to_string());
    }
    if !added_subgoals.is_empty() {
        bits.push(format!("新增子目标 {} 条", added_subgoals.len()));
    }
    if !removed_subgoals.is_empty() {
        bits.push(format!("移除子目标 {} 条", removed_subgoals.len()));
    }
    if !added_acceptance.is_empty() {
        bits.push(format!("新增量化验收 {} 条", added_acceptance.len()));
    }
    if !removed_acceptance.is_empty() {
        bits.push(format!("移除量化验收 {} 条", removed_acceptance.len()));
    }
    if !ambiguity_added.is_empty() {
        bits.push(format!("新增歧义 {} 条", ambiguity_added.len()));
    }
    if !ambiguity_resolved.is_empty() {
        bits.push(format!("消除歧义 {} 条", ambiguity_resolved.len()));
    }
    let note = if bits.is_empty() {
        "目标无实质变化".to_string()
    } else {
        bits.join("；")
    };

    GoalDiff {
        from_version: prev.map(|g| g.version_id),
        to_version: next.version_id,
        changed,
        raw_changed,
        added_subgoals,
        removed_subgoals,
        added_acceptance,
        removed_acceptance,
        ambiguity_added,
        ambiguity_resolved,
        note,
    }
}

#[cfg(test)]
fn set_diff(prev: &[String], next: &[String]) -> (Vec<String>, Vec<String>) {
    let prev_set: BTreeSet<&String> = prev.iter().collect();
    let next_set: BTreeSet<&String> = next.iter().collect();
    let mut added: Vec<String> = next_set
        .iter()
        .filter(|s| !prev_set.contains(*s))
        .map(|s| (**s).clone())
        .collect();
    let mut removed: Vec<String> = prev_set
        .iter()
        .filter(|s| !next_set.contains(*s))
        .map(|s| (**s).clone())
        .collect();
    added.sort();
    removed.sort();
    (added, removed)
}

// ---------------------------------------------------------------------------
// 检查点：索引 / 全量锚点 / 损坏降级 / 环境漂移
// ---------------------------------------------------------------------------

/// 索引条目。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointEntry {
    pub seq: u64,
    pub file: String,
    pub digest: String,
    /// 是否为全量锚点（seq % ANCHOR_EVERY == 0）
    pub anchor: bool,
    pub created_at: u64,
    pub bytes: u64,
}

/// 单任务检查点索引。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointIndex {
    pub task_id: Uuid,
    pub latest_seq: u64,
    pub entries: Vec<CheckpointEntry>,
    pub updated_at: u64,
}

/// 保存结果（IPC 返回给前端）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveOutcome {
    pub task_id: Uuid,
    pub seq: u64,
    pub digest: String,
    pub anchor: bool,
    pub path: String,
    pub warnings: Vec<String>,
}

/// 恢复结果：`degraded` 表示索引或较高序号快照损坏，已回退到最近有效版本。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedCheckpoint {
    pub state: RunState,
    pub seq: u64,
    pub degraded: bool,
    pub index_recovered: bool,
    pub skipped_corrupt: Vec<u64>,
    pub warnings: Vec<String>,
}

/// 列表项（给「检测到未完成任务」用）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointSummary {
    pub task_id: Uuid,
    pub latest_seq: u64,
    pub updated_at: u64,
    pub requirement: String,
    pub domain_tag: String,
    pub goal_versions: u32,
    pub steps: u32,
    pub is_paused: bool,
    pub resume_note: String,
    /// 最近一版目标的 diff 说明（无历史为空）
    pub last_change_note: String,
}

/// 检查点管理器：一个任务一个目录，快照只追加 + 锚点清理。
#[derive(Debug, Clone)]
pub struct CheckpointManager {
    base_dir: PathBuf,
}

impl CheckpointManager {
    pub fn new(base_dir: impl Into<PathBuf>) -> Self {
        Self {
            base_dir: base_dir.into(),
        }
    }

    /// 默认目录：`%APPDATA%/WebToExeLhm/checkpoints`。
    pub fn default_manager() -> Option<Self> {
        super::config::app_dir().map(|d| Self::new(d.join("checkpoints")))
    }

    fn task_dir(&self, task_id: Uuid) -> PathBuf {
        self.base_dir.join(task_id.to_string())
    }

    /// 保存一份全状态快照（原子写 + 更新索引 + 锚点清理）。
    pub fn save(&self, state: &mut RunState) -> Result<SaveOutcome, String> {
        let dir = self.task_dir(state.task_id);
        fs::create_dir_all(&dir).map_err(|e| format!("创建检查点目录失败：{e}"))?;
        let mut index = match self.read_index(&dir) {
            Ok(Some(i)) if i.task_id == state.task_id => i,
            _ => rebuild_index(&dir, state.task_id),
        };

        let seq = index.latest_seq.saturating_add(1);
        state.checkpoint_seq = seq;
        if state.updated_at == 0 {
            state.updated_at = now_ms();
        }
        let mut warnings = state.normalize();
        // 领域级校验真正参与保存（不是装饰）：网文缺字数、视频缺时长等会带回前端
        warnings.extend(
            crate::kernel::domain::profile_for(&state.domain_tag).validate(state),
        );
        let bytes = state.canonical_json().into_bytes();
        let digest = sha256_hex(&bytes);
        let anchor = seq % ANCHOR_EVERY == 0;
        let file = format!("checkpoint-{seq:06}.json");
        let path = dir.join(&file);
        atomic_write(&path, &bytes)?;

        index.entries.push(CheckpointEntry {
            seq,
            file,
            digest: digest.clone(),
            anchor,
            created_at: now_ms(),
            bytes: bytes.len() as u64,
        });
        index.entries.sort_by_key(|e| e.seq);
        index.latest_seq = seq;
        index.updated_at = now_ms();
        prune_before_latest_anchor(&dir, &mut index);
        self.write_index(&dir, &index)?;

        Ok(SaveOutcome {
            task_id: state.task_id,
            seq,
            digest,
            anchor,
            path: path.display().to_string(),
            warnings,
        })
    }

    /// 从磁盘恢复：索引坏 → 重建；快照坏 → 回退到最近一个 digest 通过的版本。
    pub fn load(&self, task_id: Uuid) -> Result<LoadedCheckpoint, String> {
        let dir = self.task_dir(task_id);
        if !dir.is_dir() {
            return Err(format!("任务 {task_id} 没有检查点目录"));
        }
        let mut index_recovered = false;
        let mut index = match self.read_index(&dir) {
            Ok(Some(i)) if i.task_id == task_id && !i.entries.is_empty() => i,
            _ => {
                index_recovered = true;
                rebuild_index(&dir, task_id)
            }
        };
        if index.entries.is_empty() {
            // 索引坏了且扫描不出条目：最后再尝试一次目录扫描（可能文件名被手工改过）
            index = rebuild_index(&dir, task_id);
            index_recovered = true;
        }
        if index.entries.is_empty() {
            return Err(format!("任务 {task_id} 没有可用检查点"));
        }
        // 索引是重建出来的：立刻写回，避免每次恢复都全目录扫描
        if index_recovered {
            let _ = self.write_index(&dir, &index);
        }

        let mut skipped = Vec::new();
        for entry in index.entries.iter().rev() {
            match load_entry(&dir, entry) {
                Ok(mut state) => {
                    let mut warnings = state.normalize();
                    warnings.extend(
                        crate::kernel::domain::profile_for(&state.domain_tag).validate(&state),
                    );
                    return Ok(LoadedCheckpoint {
                        state,
                        seq: entry.seq,
                        degraded: index_recovered || !skipped.is_empty(),
                        index_recovered,
                        skipped_corrupt: skipped,
                        warnings,
                    });
                }
                Err(_) => skipped.push(entry.seq),
            }
        }
        Err(format!(
            "任务 {task_id} 的检查点全部损坏（已跳过 {} 个）",
            skipped.len()
        ))
    }

    /// 列出所有未删除任务的最新摘要，按更新时间倒序。
    pub fn list(&self) -> Vec<CheckpointSummary> {
        let Ok(read) = fs::read_dir(&self.base_dir) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for entry in read.flatten() {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let Ok(task_id) = Uuid::parse_str(&name) else {
                continue;
            };
            let dir = entry.path();
            let index = match self.read_index(&dir) {
                Ok(Some(i)) => i,
                _ => rebuild_index(&dir, task_id),
            };
            if index.entries.is_empty() {
                continue;
            }
            // 最新快照可能损坏：从后往前找第一个能通过 digest 校验的
            let Some(state) = index
                .entries
                .iter()
                .rev()
                .find_map(|e| load_entry(&dir, e).ok())
            else {
                continue;
            };
            let last_change_note = state
                .goal_history
                .last()
                .map(|g| g.change_note.clone())
                .unwrap_or_default();
            out.push(CheckpointSummary {
                task_id,
                latest_seq: index.latest_seq,
                updated_at: state.updated_at,
                requirement: state.requirement,
                domain_tag: state.domain_tag,
                goal_versions: state.goal_history.len() as u32,
                steps: state.steps.len() as u32,
                is_paused: state.is_paused,
                resume_note: state.resume_note,
                last_change_note,
            });
        }
        out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        out
    }

    /// 删除任务全部检查点（用户主动放弃时调用）。
    pub fn delete(&self, task_id: Uuid) -> Result<(), String> {
        let dir = self.task_dir(task_id);
        if dir.exists() {
            fs::remove_dir_all(&dir).map_err(|e| format!("删除检查点失败：{e}"))?;
        }
        Ok(())
    }

    fn read_index(&self, dir: &Path) -> Result<Option<CheckpointIndex>, String> {
        let path = dir.join("index.json");
        let Ok(text) = fs::read_to_string(&path) else {
            return Ok(None);
        };
        serde_json::from_str::<CheckpointIndex>(&text)
            .map(Some)
            .map_err(|e| format!("索引解析失败：{e}"))
    }

    fn write_index(&self, dir: &Path, index: &CheckpointIndex) -> Result<(), String> {
        let path = dir.join("index.json");
        let json = serde_json::to_string_pretty(index).map_err(|e| format!("索引序列化失败：{e}"))?;
        atomic_write(&path, json.as_bytes())
    }
}

/// 重建索引：扫描目录里所有 `checkpoint-*.json`，按文件字节算 digest。
pub fn rebuild_index(dir: &Path, task_id: Uuid) -> CheckpointIndex {
    let mut entries = Vec::new();
    if let Ok(read) = fs::read_dir(dir) {
        for entry in read.flatten() {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let Some(seq) = parse_seq(&name) else {
                continue;
            };
            let path = entry.path();
            let Ok(bytes) = fs::read(&path) else {
                continue;
            };
            // 只收能反序列化成 RunState 的文件，半截写坏的文件直接跳过
            if serde_json::from_slice::<RunState>(&bytes).is_err() {
                continue;
            }
            entries.push(CheckpointEntry {
                seq,
                file: name,
                digest: sha256_hex(&bytes),
                anchor: seq % ANCHOR_EVERY == 0,
                created_at: path
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0),
                bytes: bytes.len() as u64,
            });
        }
    }
    entries.sort_by_key(|e| e.seq);
    CheckpointIndex {
        task_id,
        latest_seq: entries.last().map(|e| e.seq).unwrap_or(0),
        entries,
        updated_at: now_ms(),
    }
}

fn parse_seq(name: &str) -> Option<u64> {
    let rest = name.strip_prefix("checkpoint-")?.strip_suffix(".json")?;
    rest.parse::<u64>().ok()
}

fn load_entry(dir: &Path, entry: &CheckpointEntry) -> Result<RunState, String> {
    let bytes = fs::read(dir.join(&entry.file)).map_err(|e| format!("读取快照失败：{e}"))?;
    let actual = sha256_hex(&bytes);
    if !entry.digest.is_empty() && actual != entry.digest {
        return Err(format!("快照 {} digest 不匹配", entry.seq));
    }
    serde_json::from_slice::<RunState>(&bytes).map_err(|e| format!("快照解析失败：{e}"))
}

/// 清理：保留所有锚点 + 最新锚点之后的快照；早于最新锚点的非锚点文件删除。
fn prune_before_latest_anchor(dir: &Path, index: &mut CheckpointIndex) {
    let Some(latest_anchor) = index
        .entries
        .iter()
        .filter(|e| e.anchor)
        .map(|e| e.seq)
        .max()
    else {
        return;
    };
    let mut kept = Vec::new();
    for e in index.entries.drain(..) {
        let drop = !e.anchor && e.seq < latest_anchor;
        if drop {
            let _ = fs::remove_file(dir.join(&e.file));
        } else {
            kept.push(e);
        }
    }
    kept.sort_by_key(|e| e.seq);
    index.entries = kept;
    index.latest_seq = index.entries.last().map(|e| e.seq).unwrap_or(0);
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, bytes).map_err(|e| format!("写临时文件失败：{e}"))?;
    fs::rename(&tmp, path).map_err(|e| format!("落盘失败：{e}"))
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// 单文件 sha256（不存在 / 不可读返回 None）。
pub fn checksum_file(path: &Path) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    Some(sha256_hex(&bytes))
}

/// 采集一组相对路径的 sha256（用于保存检查点前记录环境基线）。
pub fn checksum_files(root: &Path, rels: &[String]) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for rel in rels {
        if let Some(sum) = checksum_file(&root.join(rel)) {
            out.insert(rel.clone(), sum);
        }
    }
    out
}

/// 恢复前环境漂移校验：返回变更 / 缺失的文件。
pub fn detect_env_drift(root: &Path, state: &RunState) -> Vec<EnvDrift> {
    let mut out = Vec::new();
    for (rel, expected) in &state.env_checksums {
        let actual = checksum_file(&root.join(rel));
        let drift = match &actual {
            Some(a) => a != expected,
            None => true,
        };
        if drift {
            out.push(EnvDrift {
                path: rel.clone(),
                expected: expected.clone(),
                actual,
            });
        }
    }
    out
}

// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "wte-cp-{}-{}-{}",
            tag,
            std::process::id(),
            now_ms()
        ));
        let _ = fs::remove_dir_all(&p);
        p
    }

    fn sample_state(tag: &str) -> RunState {
        let mut s = RunState::new_at(
            Uuid::from_u128(42),
            format!("写一个计算器：支持四则运算，除零要有提示；{tag}"),
            1_700_000_000_000,
        );
        s.domain_tag = "code".into();
        s.blackboard.insert("lang".into(), "cpp".into());
        s.blackboard.insert("ui".into(), "console".into());
        s
    }

    #[test]
    fn default_state_is_internally_consistent() {
        let s = RunState::default();
        assert_eq!(s.schema_version, SCHEMA_VERSION);
        assert_eq!(s.goal_history.len(), 1);
        assert_eq!(s.current_goal_version, s.goal_history[0].version_id);
        assert_eq!(s.current_goal().unwrap().raw_goal, "");
        assert_eq!(s.domain_tag, "code");
        assert_eq!(s.checkpoint_seq, 0);
        assert!(s.steps.is_empty());
        // 默认没有量化验收 → 必须有歧义标记，提醒用户补验收标准
        assert!(!s.goal_history[0].ambiguity_marks.is_empty());
    }

    #[test]
    fn confidence_is_hard_capped_by_basis() {
        let inferred = Confidence::inferred(100, "模型自述");
        assert_eq!(inferred.value, DEFAULT_CONFIDENCE_CEILING);
        assert_eq!(inferred.ceiling, DEFAULT_CONFIDENCE_CEILING);

        let objective = Confidence::objective(100, "编译通过");
        assert_eq!(objective.value, 100);
        assert_eq!(objective.ceiling, OBJECTIVE_CONFIDENCE_CEILING);

        // 已构造的置信度再次改值也不能越过 ceiling
        let bumped = Confidence::inferred(50, "推理").with_value(200);
        assert_eq!(bumped.value, DEFAULT_CONFIDENCE_CEILING);
        assert!(!bumped.unknown);

        let unknown = Confidence::default();
        assert!(unknown.unknown);
        assert_eq!(unknown.value, 0);
    }

    #[test]
    fn canonical_digest_is_stable_across_map_order_and_serialization() {
        let mut a = sample_state("a");
        let mut b = sample_state("a");
        // 反向插入 BTreeMap（最终仍按键排序）
        b.blackboard = BTreeMap::new();
        b.blackboard.insert("ui".into(), "console".into());
        b.blackboard.insert("lang".into(), "cpp".into());

        assert_eq!(a.canonical_json(), b.canonical_json());
        assert_eq!(a.digest(), b.digest());

        // 序列化 → 反序列化 → 再序列化：必须逐字节一致
        let round: RunState = serde_json::from_str(&a.canonical_json()).unwrap();
        assert_eq!(round.canonical_json(), a.canonical_json());
        assert_eq!(round.digest(), a.digest());

        // 任何实质变更都必须改变 digest
        a.push_step(
            "coder",
            "write_file",
            "src/main.cpp",
            Confidence::inferred(70, "模型自述"),
            1,
        );
        assert_ne!(a.digest(), b.digest());
    }

    #[test]
    fn save_load_roundtrip_and_anchor_prune() {
        let dir = temp_dir("roundtrip");
        let mgr = CheckpointManager::new(&dir);
        let mut state = sample_state("roundtrip");
        let mut last = None;
        for i in 0..6 {
            state.blackboard.insert("turn".into(), i.to_string());
            last = Some(mgr.save(&mut state).unwrap());
        }
        let last = last.unwrap();
        assert_eq!(last.seq, 6);
        // 第 5 个是锚点：1~4 应被清理，5/6 保留
        let loaded = mgr.load(state.task_id).unwrap();
        assert_eq!(loaded.seq, 6);
        assert!(!loaded.degraded);
        assert_eq!(loaded.state.blackboard.get("turn").unwrap(), "5");
        // 模拟跨会话：换一个 manager 实例（等价新进程）仍能读回同一状态
        let mgr2 = CheckpointManager::new(&dir);
        let reopened = mgr2.load(state.task_id).unwrap();
        assert_eq!(reopened.state.digest(), loaded.state.digest());
        assert_eq!(reopened.seq, 6);
        let index = mgr.read_index(&dir.join(state.task_id.to_string())).unwrap().unwrap();
        assert_eq!(index.entries.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![5, 6]);
        assert!(index.entries[0].anchor);
        assert!(!index.entries[1].anchor);

        let summaries = mgr.list();
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].task_id, state.task_id);
        assert_eq!(summaries[0].latest_seq, 6);

        mgr.delete(state.task_id).unwrap();
        assert!(mgr.list().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_index_recovers_latest_valid_snapshot() {
        let dir = temp_dir("index");
        let mgr = CheckpointManager::new(&dir);
        let mut state = sample_state("index");
        for _ in 0..3 {
            mgr.save(&mut state).unwrap();
        }
        let task_dir = dir.join(state.task_id.to_string());
        fs::write(task_dir.join("index.json"), b"{ not json ").unwrap();

        let loaded = mgr.load(state.task_id).unwrap();
        assert_eq!(loaded.seq, 3);
        assert!(loaded.index_recovered);
        assert!(loaded.degraded);
        assert!(loaded.skipped_corrupt.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_latest_snapshot_falls_back_to_anchor() {
        let dir = temp_dir("corrupt");
        let mgr = CheckpointManager::new(&dir);
        let mut state = sample_state("corrupt");
        for _ in 0..6 {
            mgr.save(&mut state).unwrap();
        }
        let task_dir = dir.join(state.task_id.to_string());
        // 6 号不是锚点；写坏后必须回退到 5 号锚点
        fs::write(task_dir.join("checkpoint-000006.json"), b"{\"schemaVersion\":1}").unwrap();

        let loaded = mgr.load(state.task_id).unwrap();
        assert_eq!(loaded.seq, 5);
        assert!(loaded.degraded);
        assert_eq!(loaded.skipped_corrupt, vec![6]);
        assert_eq!(loaded.state.task_id, state.task_id);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn env_drift_detects_changed_and_missing_files() {
        let dir = temp_dir("drift");
        fs::create_dir_all(&dir).unwrap();
        let a = dir.join("a.cpp");
        let b = dir.join("b.h");
        fs::write(&a, b"int main() { return 0; }").unwrap();
        fs::write(&b, b"#pragma once").unwrap();

        let mut state = sample_state("drift");
        state.env_checksums = checksum_files(
            &dir,
            &["a.cpp".to_string(), "b.h".to_string(), "missing.txt".to_string()],
        );
        assert_eq!(state.env_checksums.len(), 2);
        assert!(detect_env_drift(&dir, &state).is_empty());

        fs::write(&a, b"int main() { return 1; }").unwrap();
        fs::remove_file(&b).unwrap();
        let drift = detect_env_drift(&dir, &state);
        assert_eq!(drift.len(), 2);
        let paths: Vec<&str> = drift.iter().map(|d| d.path.as_str()).collect();
        assert!(paths.contains(&"a.cpp"));
        assert!(paths.contains(&"b.h"));
        assert!(drift.iter().find(|d| d.path == "b.h").unwrap().actual.is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn goal_revise_marks_steps_stale_and_reports_diff() {
        let mut state = sample_state("goal");
        state.push_step(
            "coder",
            "write_file",
            "src/main.cpp",
            Confidence::inferred(70, "模型自述"),
            10,
        );
        let diff = state.revise_goal(
            "写一个计算器：支持四则运算和括号，除零要有提示；并输出每章 2000 字",
            "用户追加章节字数要求",
            20,
        );
        assert!(diff.changed);
        assert!(diff.raw_changed);
        assert_eq!(state.goal_history.len(), 2);
        assert_eq!(state.current_goal_version, state.goal_history[1].version_id);
        assert_eq!(
            state.goal_history[1].parent_id,
            Some(state.goal_history[0].version_id)
        );
        assert!(state.steps.iter().all(|s| s.is_stale), "旧步骤必须标记失效而非删除");
        assert_eq!(state.steps.len(), 1);
        assert!(!diff.added_subgoals.is_empty() || !diff.removed_subgoals.is_empty());
        assert!(state
            .current_goal()
            .unwrap()
            .quant_acceptance
            .iter()
            .any(|x| x.contains("2000")));
    }

    #[test]
    fn derive_goal_extracts_quantified_acceptance_and_ambiguity() {
        let spec = derive_goal("写一部网文，前三章每章 3000 字\n主角要好看，剧情尽量流畅");
        assert!(spec.parsed_subgoals.len() >= 2);
        assert!(spec.quant_acceptance.iter().any(|x| x.contains("3000")));
        assert!(spec.ambiguity_marks.iter().any(|x| x.contains("好看")));
        assert!(spec.ambiguity_marks.iter().any(|x| x.contains("流畅")));

        // 完全没量化的需求：必须显式报「验收标准未量化」
        let vague = derive_goal("帮我随便写点东西");
        assert!(vague
            .ambiguity_marks
            .iter()
            .any(|x| x.contains("验收标准未量化")));
    }

    #[test]
    fn accepts_frontend_camel_case_payload() {
        // 与前端 RunStateDTO 完全同形：camelCase + blackboard 对象 + 整数置信分
        let json = r#"{
          "schemaVersion": 1,
          "taskId": "00000000-0000-0000-0000-000000000042",
          "requirement": "写一部网文，共三章，每章 3000 字",
          "currentGoalVersion": "00000000-0000-0000-0000-000000000001",
          "goalHistory": [{
            "versionId": "00000000-0000-0000-0000-000000000001",
            "parentId": null,
            "rawGoal": "写一部网文，共三章，每章 3000 字",
            "parsedSubgoals": ["写一部网文", "共三章", "每章 3000 字"],
            "quantAcceptance": ["共三章", "每章 3000 字"],
            "ambiguityMarks": [],
            "changeNote": "初始目标",
            "timestamp": 1
          }],
          "steps": [],
          "blackboard": {"lang": "zh"},
          "budget": {"tokenUsed": 0, "tokenQuota": 0, "costMicros": 0, "wallMsUsed": 0, "stepCount": 0},
          "domainTag": "novel",
          "checkpointSeq": 0,
          "isPaused": false,
          "pendingApproval": false,
          "envChecksums": {},
          "resumeNote": "",
          "updatedAt": 1
        }"#;
        let mut state: RunState = serde_json::from_str(json).expect("前端 DTO 必须可直接反序列化");
        assert_eq!(state.domain_tag, "novel");
        assert_eq!(state.goal_history.len(), 1);
        let warnings = state.normalize();
        assert!(!warnings.iter().any(|w| w.contains("未知领域")));
        // 再序列化回前端：字段名仍是 camelCase
        let back = serde_json::to_value(&state).unwrap();
        assert!(back.get("schemaVersion").is_some());
        assert!(back.get("domainTag").is_some());

        // 同一份前端快照必须能跨 manager（等价跨进程）保存并恢复；Rust 不改产目标或步骤。
        let dir = temp_dir("frontend-contract");
        let mgr = CheckpointManager::new(&dir);
        let saved = mgr.save(&mut state).expect("前端快照必须可保存");
        assert_eq!(saved.seq, 1);
        let loaded = CheckpointManager::new(&dir)
            .load(state.task_id)
            .expect("前端快照必须可跨会话恢复");
        assert_eq!(loaded.seq, saved.seq);
        assert!(!loaded.degraded);
        assert_eq!(loaded.state.requirement, "写一部网文，共三章，每章 3000 字");
        assert!(loaded.state.steps.is_empty());
        assert_eq!(loaded.state.canonical_json(), state.canonical_json());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn normalize_repairs_missing_goal_and_unknown_domain() {
        let mut s = RunState::default();
        s.goal_history.clear();
        s.domain_tag = "unknown-domain".into();
        s.requirement = "做一个网页计算器".into();
        let warnings = s.normalize();
        assert!(!s.goal_history.is_empty(), "空历史必须补建初始目标");
        assert_eq!(s.domain_tag, "code");
        assert!(warnings.iter().any(|w| w.contains("未知领域")));
        assert_eq!(s.current_goal_version, s.goal_history[0].version_id);
    }

    #[test]
    fn multi_task_checkpoints_are_isolated() {
        let dir = temp_dir("multi");
        let mgr = CheckpointManager::new(&dir);
        let mut a = sample_state("task-a");
        a.task_id = Uuid::from_u128(1001);
        let mut b = sample_state("task-b");
        b.task_id = Uuid::from_u128(1002);
        b.requirement = "写一部网文，共三章，每章 2000 字".into();
        b.domain_tag = "novel".into();

        for _ in 0..2 {
            mgr.save(&mut a).unwrap();
            mgr.save(&mut b).unwrap();
        }
        let list = mgr.list();
        assert_eq!(list.len(), 2);
        assert!(list.iter().any(|x| x.task_id == a.task_id));
        assert!(list.iter().any(|x| x.task_id == b.task_id));

        mgr.delete(a.task_id).unwrap();
        mgr.delete(a.task_id).unwrap(); // 重复删除必须幂等
        assert_eq!(mgr.list().len(), 1);
        assert!(mgr.load(a.task_id).is_err());
        assert_eq!(mgr.load(b.task_id).unwrap().seq, 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rebuild_index_after_index_file_deleted() {
        let dir = temp_dir("rebuild");
        let mgr = CheckpointManager::new(&dir);
        let mut state = sample_state("rebuild");
        mgr.save(&mut state).unwrap();
        mgr.save(&mut state).unwrap();
        let task_dir = dir.join(state.task_id.to_string());
        fs::remove_file(task_dir.join("index.json")).unwrap();

        let loaded = mgr.load(state.task_id).unwrap();
        assert_eq!(loaded.seq, 2);
        assert!(loaded.index_recovered);
        assert!(loaded.degraded);
        // 重建后应把索引写回，下一次加载不再算“恢复”
        let again = mgr.load(state.task_id).unwrap();
        assert_eq!(again.seq, 2);
        assert!(!again.index_recovered);
        assert!(!again.degraded);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn goal_diff_reports_resolved_ambiguity_and_new_acceptance() {
        let mut state = RunState::new_at(Uuid::from_u128(7), "写点东西，要好看", 1);
        assert!(!state.goal_history[0].ambiguity_marks.is_empty());
        let diff = state.revise_goal("写三章，每章 2000 字，主角要好看", "补验收", 2);
        assert!(diff.changed);
        assert!(diff.added_acceptance.iter().any(|x| x.contains("2000")));
        // 「好看」两版都有 → 不应重复算新增；仍有量化后的字数验收
        assert!(diff.ambiguity_added.is_empty());
        assert!(state
            .current_goal()
            .unwrap()
            .ambiguity_marks
            .iter()
            .any(|x| x.contains("好看")));
        // 旧版的「验收标准未量化」应被消除
        assert!(diff
            .ambiguity_resolved
            .iter()
            .any(|x| x.contains("验收标准未量化")));
    }

    #[test]
    fn save_warnings_surface_domain_validation() {
        let dir = temp_dir("domain-warn");
        let mgr = CheckpointManager::new(&dir);
        let mut state = RunState::new_at(Uuid::from_u128(8), "写一部网文", 1);
        state.domain_tag = "novel".into();
        let outcome = mgr.save(&mut state).unwrap();
        assert!(
            outcome.warnings.iter().any(|w| w.contains("字数")),
            "保存时应把网文缺字数验收的告警带回前端：{:?}",
            outcome.warnings
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn confidence_unknown_tracks_zero_value() {
        let mut c = Confidence::inferred(0, "未评估");
        assert!(c.unknown);
        c = c.with_value(60);
        assert!(!c.unknown);
        assert_eq!(c.value, 60);
        // 自定义 ceiling 仍生效
        let low = Confidence {
            value: 0,
            basis: "领域上限".into(),
            ceiling: 60,
            unknown: true,
        }
        .with_value(99);
        assert_eq!(low.value, 60);
    }

    #[test]
    fn normalize_flags_duplicate_step_seq() {
        let mut s = sample_state("dup");
        let c = Confidence::inferred(50, "模型自述");
        s.push_step("coder", "read_file", "a.cpp", c.clone(), 1);
        s.push_step("coder", "read_file", "b.cpp", c, 2);
        s.steps[1].seq = s.steps[0].seq; // 人为制造重复
        let warnings = s.normalize();
        assert!(warnings.iter().any(|w| w.contains("步骤序号重复")));
    }

    #[test]
    fn digest_changes_when_step_becomes_stale() {
        let mut s = sample_state("stale");
        s.push_step(
            "coder",
            "write_file",
            "main.cpp",
            Confidence::inferred(70, "模型自述"),
            10,
        );
        let before = s.digest();
        s.steps[0].is_stale = true;
        assert_ne!(before, s.digest());
    }
}
