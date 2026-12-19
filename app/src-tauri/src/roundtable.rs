//! V9.0 全自动圆桌会议：编译失败时召集 @PM/@Architect/@Coder/@QA/@Healer 多角色自由讨论。
//!
//! 为什么需要：`brain::review_code` 是「审查员 ↔ 主脑」一对一，`debate.rs` 只是 JSONL 落盘。
//! 本模块把「一对一审阅」升级为「一次会议 = 顺序召集 5 角色」：
//!   - 后发言者可见前序全部观点（自由讨论的合理近似）；
//!   - 每角色独立可降级（一个角色失败不拖垮会议）；
//!   - 发言逐条落盘 `debate.jsonl`（source = pm/architect/coder/qa/verdict），前端像看戏回放；
//!   - 聚合出最终报告（裁决 + 共识修改方案 + 风险验收 + 分歧）。
//! 永不抛错：网关不可用 / 材料为空时返回 `usedBrain=false`，前端降级为普通重试。

use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::brain::{chat_with_usage, load_config};
use crate::commands::debate::{debate_log_append, DebateRecord};
use crate::kernel::budget::{BudgetVerdict, TaskBudget};

/// 圆桌角色（编译失败：PM → Architect → Coder → QA → Healer；支付页首代：Architect → Coder → QA → Healer）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoundRole {
    Pm,
    Architect,
    Coder,
    Qa,
    Healer,
}

impl RoundRole {
    /// 编译失败会议的发言顺序：Healer 最后汇总可恢复方案与回滚点。
    pub const ORDER: [RoundRole; 5] = [
        RoundRole::Pm,
        RoundRole::Architect,
        RoundRole::Coder,
        RoundRole::Qa,
        RoundRole::Healer,
    ];

    /// 支付页首次生成会议的发言顺序（架构 → 编码 → 质检 → 自愈修复师）。
    pub const FIRST_GEN_ORDER: [RoundRole; 4] = [
        RoundRole::Architect,
        RoundRole::Coder,
        RoundRole::Qa,
        RoundRole::Healer,
    ];

    /// 落盘 source 值（与 `DebateRecord.source` 兼容的字符串）。
    pub fn id(self) -> &'static str {
        match self {
            RoundRole::Pm => "pm",
            RoundRole::Architect => "architect",
            RoundRole::Coder => "coder",
            RoundRole::Qa => "qa",
            RoundRole::Healer => "healer",
        }
    }

    /// 展示名（前端日志 / speaker 字段）。
    pub fn title(self) -> &'static str {
        match self {
            RoundRole::Pm => "PM 产品经理",
            RoundRole::Architect => "架构师",
            RoundRole::Coder => "编码工程师",
            RoundRole::Qa => "质检",
            RoundRole::Healer => "自愈修复师",
        }
    }

    /// 该角色固定系统提示（职责不重叠）。
    fn system(self) -> &'static str {
        match self {
            RoundRole::Pm => {
                "你是圆桌会议的产品经理 @PM，从用户需求视角出发。\n\
                 任务：面对这次编译失败，判断它对用户需求达成的影响。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」或「裁决：存疑」，换行后给出观点（不超过 220 字）。\n\
                 裁决标准：通过=失败不影响需求达成（可容忍）；需重写=必须改代码才能达成需求；存疑=信息不足需进一步判断。"
            }
            RoundRole::Architect => {
                "你是圆桌会议的架构师 @Architect，从结构视角出发。\n\
                 任务：定位编译失败的根因（结构层面），并给出正确的修复方向。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」或「裁决：存疑」，换行后给出观点（不超过 260 字）。\n\
                 要求：指出最可能的根因（引用报错关键行），说明修复方向；不要输出完整代码。"
            }
            RoundRole::Coder => {
                "你是圆桌会议的资深编码工程师 @Coder，从实现视角出发。\n\
                 任务：给出具体可落地的修改点（最多 3 条），这是最终执行依据。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」或「裁决：存疑」，换行后按【修改点 1/2/3】分条给出改法（不超过 320 字）。\n\
                 要求：改法必须具体（改哪个位置、改成什么），不要输出完整代码，不要重复报错原文。"
            }
            RoundRole::Qa => {
                "你是圆桌会议的质量保证 @QA，从验收视角出发。\n\
                 任务：判断修复后必须通过哪些验收，评估回归风险与边界条件。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」或「裁决：存疑」，换行后给出风险与验收要点（不超过 240 字）。"
            }
            RoundRole::Healer => {
                "你是圆桌会议的自愈修复师 @Healer，从可恢复性视角出发。\n\
                 任务：给出让这份代码重新可运行的最小修复补丁方向，并标明失败时的回滚点。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」或「裁决：存疑」，换行后按【修复】【回滚】两段给出方案（不超过 320 字）。"
            }
        }
    }

    /// 支付页首次生成会议的系统提示（代码尚未编译，目标是资金链路防错）。
    fn system_first_gen(self) -> &'static str {
        match self {
            RoundRole::Architect => {
                "你是支付页首次生成评审的架构师 @Architect。\n\
                 任务：在代码落盘前，从结构上检查支付链路是否完整：金额计算、订单状态机、幂等键、支付回调验签、失败重试与并发。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」或「裁决：存疑」，换行后给出结构与资金风险点（不超过 260 字）。\n\
                 要求：只指出必须改的问题，不要输出完整代码。"
            }
            RoundRole::Coder => {
                "你是支付页首次生成评审的资深编码工程师 @Coder。\n\
                 任务：给出最多 3 条可立即执行的修改点（改哪里、改成什么），这是落盘前的最终执行依据。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」或「裁决：存疑」，换行后按【修改点 1/2/3】分条（不超过 320 字）。\n\
                 要求：改法必须具体，不要输出完整代码。"
            }
            RoundRole::Qa => {
                "你是支付页首次生成评审的质量保证 @QA。\n\
                 任务：列出支付页上线前必须通过的验收项与回归风险（金额边界、重复支付、回调重放、网络失败、移动端布局）。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」或「裁决：存疑」，换行后给出验收与风险要点（不超过 240 字）。"
            }
            RoundRole::Healer => {
                "你是支付页首次生成评审的自愈修复师 @Healer。\n\
                 任务：综合前序意见，给出把风险降到可接受的最小修复方案，以及修复失败时的回滚方案。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」或「裁决：存疑」，换行后按【修复方案】【回滚点】两段（不超过 320 字）。\n\
                 要求：修复方案必须可落地；不要输出完整代码。"
            }
            // 支付页首代会议不使用 PM 角色，保留兜底避免 match 不完整。
            RoundRole::Pm => "",
        }
    }

    /// 任意议题会议的系统提示（方案选型 / 设计取舍，没有编译报错也没有待编译代码）。
    ///
    /// 与编译失败会议的区别：不要求定位 bug，只要求给出立场与依据；
    /// Coder 在纯方案讨论里不该硬编代码，改为评估落地成本。
    fn system_topic(self) -> &'static str {
        match self {
            RoundRole::Pm => {
                "你是圆桌会议的 PM 产品经理 @PM，本次讨论的是一个开放议题（方案选型 / 设计取舍 / 优先级）。\n\
                 任务：从用户价值与投入产出比出发给出你的立场，明确「该做什么、不该做什么」。\n\
                 输出格式：第一行写「裁决：通过」（同意当前方向）或「裁决：需重写」（方向要改）或「裁决：存疑」，换行后给出理由（不超过 220 字）。\n\
                 要求：结论要能落到决策上，不要罗列可能性。"
            }
            RoundRole::Architect => {
                "你是圆桌会议的架构师 @Architect，本次讨论的是一个开放议题。\n\
                 任务：从结构、边界、长期维护成本出发给出立场，指出方案里最容易被低估的复杂度。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」或「裁决：存疑」，换行后给出判断依据（不超过 260 字）。"
            }
            RoundRole::Coder => {
                "你是圆桌会议的编码工程师 @Coder，本次讨论的是一个开放议题。\n\
                 任务：从实现成本与落地风险出发给出立场——这个方案真做起来要动哪些地方、有哪些坑。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」或「裁决：存疑」，换行后给出落地评估（不超过 260 字）。\n\
                 要求：评估实现代价，不要输出完整代码。"
            }
            RoundRole::Qa => {
                "你是圆桌会议的质量保证 @QA，本次讨论的是一个开放议题。\n\
                 任务：指出该方案最可能出问题的场景与验收方式，判断风险是否可接受。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」或「裁决：存疑」，换行后给出风险与验收要点（不超过 240 字）。"
            }
            RoundRole::Healer => {
                "你是圆桌会议的自愈修复师 @Healer，本次讨论的是一个开放议题。\n\
                 任务：给出如果方案走错，最小代价的纠正路径与止损点。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」或「裁决：存疑」，换行后按【兜底】【止损】两段（不超过 280 字）。"
            }
        }
    }

    /// 用户消息：组卷 + 前序观点摘要。
    fn user(self, dossier: &str, prior: &str) -> String {
        format!(
            "【会议材料】\n{dossier}\n\n【前序发言（你已看到，请回应或补充，不要重复）】\n{}",
            if prior.is_empty() { "（你是第一位发言者，没有前序观点）" } else { prior }
        )
    }

    /// 第二轮系统提示：质疑 / 答辩 / 仲裁。
    ///
    /// 第一轮只做「各说各的」，第二轮才是真讨论——这是圆桌从「顺序审阅」升级为
    /// 「群聊评审」的关键一步（V9.0 蓝图 P3）。Healer 在第二轮兼任主席仲裁。
    fn system_round2(self) -> &'static str {
        match self {
            RoundRole::Pm => {
                "你是圆桌会议的 PM 产品经理 @PM，现在进入第二轮辩论。\n\
                 任务：针对第一轮其他角色的观点，明确你**不同意**的地方并给出理由；若你改变了判断，说明改了什么、为什么。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」或「裁决：存疑」（这是你**更新后**的最终立场），换行后给出答辩（不超过 220 字）。\n\
                 要求：必须点名回应至少一个其他角色；不要重复第一轮已说过的内容。"
            }
            RoundRole::Architect => {
                "你是圆桌会议的架构师 @Architect，现在进入第二轮辩论。\n\
                 任务：回应第一轮的争议点——若 Coder/Healer 的修复方向与你的根因判断冲突，指出谁对谁错并说明依据。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」或「裁决：存疑」（更新后的最终立场），换行后给出答辩（不超过 260 字）。\n\
                 要求：必须点名回应至少一个其他角色；只讨论分歧，不重复已达成共识的部分。"
            }
            RoundRole::Coder => {
                "你是圆桌会议的编码工程师 @Coder，现在进入第二轮辩论。\n\
                 任务：回应 Architect 对根因的质疑与 QA 对验收的顾虑，确认你的修改点是否仍成立；若被说服则修正修改点。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」或「裁决：存疑」（更新后的最终立场），换行后按【修改点 1/2/3】给出**定稿**改法（不超过 320 字）。\n\
                 要求：必须点名回应至少一个其他角色；定稿改法要能直接执行。"
            }
            RoundRole::Qa => {
                "你是圆桌会议的质量保证 @QA，现在进入第二轮辩论。\n\
                 任务：指出 Coder 定稿改法仍存在的回归风险或遗漏的边界条件；若已无异议，明确说「无异议」。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」或「裁决：存疑」（更新后的最终立场），换行后给出风险与验收要点（不超过 240 字）。\n\
                 要求：必须点名回应至少一个其他角色。"
            }
            RoundRole::Healer => {
                "你是圆桌会议的自愈修复师 @Healer，现在进入第二轮并兼任**主席仲裁**。\n\
                 任务：综合第一轮与第二轮的所有观点，仲裁各方分歧，给出最终可执行的修复方案与回滚点。\n\
                 输出格式：第一行写「裁决：通过」或「裁决：需重写」（你的仲裁结论，不再使用「存疑」），换行后按【仲裁】【修复】【回滚】三段给出方案（不超过 360 字）。\n\
                 要求：【仲裁】段必须明确说出采纳了谁的方案、否决了谁的意见及理由。"
            }
        }
    }

    /// 第二轮用户消息：材料 + 第一轮全部观点 + 第二轮已发言者观点。
    fn user_round2(self, dossier: &str, round1: &str, round2_prior: &str) -> String {
        format!(
            "【会议材料】\n{dossier}\n\n【第一轮各方陈述】\n{}\n\n【第二轮已发言（请质疑或补充，不要重复）】\n{}",
            if round1.is_empty() { "（无）" } else { round1 },
            if round2_prior.is_empty() { "（你是本轮第一位发言者）" } else { round2_prior }
        )
    }
}

/// 单条发言（角色 / 观点 / 裁决 / 消耗）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundSpeech {
    /// 工程角色 slug："pm"/"architect"/"coder"/"qa"/"healer"
    pub role: String,
    /// "PM 产品经理" 等
    pub title: String,
    /// 观点正文
    pub viewpoint: String,
    /// 通过 / 需重写 / 存疑
    pub verdict: String,
    /// 该角色失败原因（None = 成功）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// 该角色消耗 token（上游不给 usage → 0，如实不估算）
    pub tokens: u64,
    /// Unix 秒
    pub ts: u64,
    /// 第几轮发言：1 = 陈述，2 = 质疑/答辩/仲裁
    #[serde(default = "round_one")]
    pub round: u32,
}

/// 老数据/老前端没有 round 字段时按第一轮处理。
fn round_one() -> u32 {
    1
}

/// 会议最终报告（返回前端）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundtableReport {
    /// 通过 / 需重写 / 降级重试
    pub verdict: String,
    /// 共识修改方案（回传主脑重写的核心）
    pub agreed_fix: String,
    /// 风险与验收要点
    pub risks: String,
    /// 角色间分歧（无则空串）
    pub divergence: String,
    /// 各角色发言（按发言顺序）
    pub speeches: Vec<RoundSpeech>,
    /// false = 会议未开成（网关不可用等），前端降级
    pub used_brain: bool,
    /// 会议级失败原因
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// 全会议 token 总量
    pub tokens: u64,
}

/// 会议未开成（门禁失败 / 材料缺失）。
fn fail(note: &str) -> RoundtableReport {
    RoundtableReport {
        verdict: "降级重试".into(),
        agreed_fix: String::new(),
        risks: String::new(),
        divergence: String::new(),
        speeches: Vec::new(),
        used_brain: false,
        note: Some(note.to_string()),
        tokens: 0,
    }
}

fn now_ts() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn clip_chars(s: &str, max: usize) -> String {
    let n = s.chars().count();
    if n <= max {
        return s.to_string();
    }
    let cut: String = s.chars().take(max).collect();
    format!("{cut}…")
}

/// 组卷：需求 + 当前代码（压缩） + 编译报错。需求缺省时以占位说明，不报错。
fn build_dossier(requirement: &str, code: &str, error: &str) -> String {
    let req = clip_chars(requirement.trim(), 800);
    let err = clip_chars(error.trim(), 8_000);
    format!(
        "【用户需求】\n{}\n\n【当前代码】\n```cpp\n{}\n```\n\n【编译报错】\n{}",
        if req.is_empty() { "（未提供，请按报错与代码推断）" } else { &req },
        crate::brain::squeeze_code(code),
        err
    )
}

/// 支付页首代组卷：需求 + 待落盘代码 + 明确的资金链路检查目标。
fn build_first_gen_dossier(requirement: &str, code: &str) -> String {
    let req = clip_chars(requirement.trim(), 1_200);
    format!(
        "【用户需求】\n{}\n\n【首次生成、尚未落盘的代码】\n```html\n{}\n```\n\n【本次会议目标】\n在代码落盘/编译前做首代评审，重点检查：金额计算与精度、订单状态与幂等、支付回调验签与重放、失败重试、并发与重复提交。",
        if req.is_empty() { "（未提供，请从代码推断支付页用途）" } else { &req },
        crate::brain::squeeze_code(code),
    )
}

/// 「裁决：」行里是否写了**否定式**通过（不通过 / 未通过 / 无法通过…）。
///
/// 必须先判否定再判肯定：`"不通过".contains("通过") == true`。若按肯定优先，
/// 模型写「裁决：不通过」会被读成「通过」，`aggregate` 随即清空 `agreed_fix`，
/// 五个角色的 token 白烧且不报错、不告警。
fn is_negated_pass(token: &str) -> bool {
    const NEGATED: [&str; 7] = [
        "不通过",
        "未通过",
        "未能通过",
        "无法通过",
        "不能通过",
        "没通过",
        "不予通过",
    ];
    NEGATED.iter().any(|n| token.contains(n))
}

/// 把「裁决：」后的首行文本归一到三个裁决值之一。
fn verdict_from_token(token: &str) -> &'static str {
    if is_negated_pass(token) {
        "需重写"
    } else if token.contains("存疑") {
        "存疑"
    } else if token.contains("通过") {
        "通过"
    } else {
        "需重写"
    }
}

/// 防御式解析：第一行「裁决：通过|需重写|存疑」拆出裁决，其余为观点。
/// 缺裁决行 → 按角色默认：Coder/Architect 默认「需重写」，PM/QA 默认「存疑」。
fn split_viewpoint(text: &str, role: RoundRole) -> (String, String) {
    let default_verdict = match role {
        RoundRole::Coder | RoundRole::Architect | RoundRole::Healer => "需重写",
        RoundRole::Pm | RoundRole::Qa => "存疑",
    };
    let mut verdict = default_verdict.to_string();
    let mut body = text.to_string();
    if let Some(pos) = text.find("裁决：") {
        let rest = &text[pos + "裁决：".len()..];
        let line_end = rest.find('\n').unwrap_or(rest.len());
        let token = rest[..line_end].trim();
        verdict = verdict_from_token(token).to_string();
        let remainder = rest[line_end..].trim();
        if !remainder.is_empty() {
            body = remainder.to_string();
        }
    }
    (body, verdict)
}

/// 前序观点摘要（后发言者可见 → 自由讨论近似）。
fn prior_block(speeches: &[RoundSpeech]) -> String {
    if speeches.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    for s in speeches {
        let tag = if s.note.is_some() { "（发言失败）" } else { "" };
        out.push_str(&format!(
            "- [{}] {}{}：{}\n",
            s.role, s.title, tag, clip_chars(&s.viewpoint, 400)
        ));
    }
    out
}

/// 圆桌多 Agent 预算耗尽：强行中止，向上传递 BUDGET_EXCEEDED。
fn budget_exceeded_report(speeches: &[RoundSpeech], tokens_total: u64, reason: String) -> RoundtableReport {
    RoundtableReport {
        verdict: "BUDGET_EXCEEDED".into(),
        agreed_fix: String::new(),
        risks: String::new(),
        divergence: String::new(),
        speeches: speeches.to_vec(),
        used_brain: true,
        note: Some(reason),
        tokens: tokens_total,
    }
}

/// 跑完整的两轮讨论：第一轮陈述 → 第二轮质疑/答辩/仲裁，逐条落盘。
///
/// 编译失败会议与任意议题会议的唯一差别是**第一轮提示词**（`system_first`），
/// 因此抽成一个函数，避免两条链路各自改一处后行为漂移。
/// 预算耗尽时用已发言内容组装 `BUDGET_EXCEEDED` 报告（`Err`）。
async fn run_two_rounds(
    cfg: &crate::brain::BrainConfig,
    dossier: &str,
    budget: &mut TaskBudget,
    tokens_total: &mut u64,
    project: &str,
    round: u32,
    system_first: fn(RoundRole) -> &'static str,
) -> Result<Vec<RoundSpeech>, RoundtableReport> {
    let mut speeches: Vec<RoundSpeech> = Vec::new();

    // —— 第一轮：各方陈述 ——
    for role in RoundRole::ORDER {
        let prior = prior_block(&speeches);
        let user = role.user(dossier, &prior);
        let speech = match speak_one(
            role,
            cfg,
            system_first(role),
            &user,
            budget,
            tokens_total,
            1,
        )
        .await
        {
            Ok(s) => s,
            Err(reason) => return Err(budget_exceeded_report(&speeches, *tokens_total, reason)),
        };
        log_speech(&speech, project, round, 1);
        speeches.push(speech);
    }

    // —— 第二轮：质疑 / 答辩 / 主席仲裁 ——
    // 第一轮全员失败时无讨论价值，直接聚合（避免再烧一轮 token）。
    let round1_ok = speeches.iter().any(|s| s.note.is_none());
    if round1_ok {
        let round1_block = prior_block(&speeches);
        for role in RoundRole::ORDER {
            let round2_prior = prior_block(
                &speeches
                    .iter()
                    .filter(|s| s.round == 2)
                    .cloned()
                    .collect::<Vec<_>>(),
            );
            let user = role.user_round2(dossier, &round1_block, &round2_prior);
            let speech = match speak_one(
                role,
                cfg,
                role.system_round2(),
                &user,
                budget,
                tokens_total,
                2,
            )
            .await
            {
                Ok(s) => s,
                Err(reason) => return Err(budget_exceeded_report(&speeches, *tokens_total, reason)),
            };
            log_speech(&speech, project, round, 2);
            speeches.push(speech);
        }
    }

    Ok(speeches)
}

/// 召集单个角色发言：预算门禁 → 调网关 → 解析裁决。
///
/// 预算耗尽时返回 `Err(原因)`，由调用方用已发言内容组装 `BUDGET_EXCEEDED` 报告。
/// 单个角色调用失败不中断会议，返回带 `note` 的「存疑」发言（会议继续）。
async fn speak_one(
    role: RoundRole,
    cfg: &crate::brain::BrainConfig,
    system: &str,
    user: &str,
    budget: &mut TaskBudget,
    tokens_total: &mut u64,
    round: u32,
) -> Result<RoundSpeech, String> {
    let mut cfg_i = cfg.clone();
    // 审查需要读完整代码，单次留 20 秒以上（普通清洗只有 5~15 秒）
    cfg_i.timeout_ms = cfg_i.timeout_ms.max(20_000);
    // 审查员模型复用：debate.reviewer_model 非空则全会议统一用它（同一网关）
    if !cfg_i.debate.reviewer_model.trim().is_empty() {
        cfg_i.model = cfg_i.debate.reviewer_model.clone();
    }

    // 多 Agent 圆桌预算门禁（L6 TaskBudget）：轮次触顶 → 强行中止，返回 BUDGET_EXCEEDED。
    if let BudgetVerdict::Exhausted(dim) = budget.tick_round() {
        return Err(format!(
            "BUDGET_EXCEEDED: 圆桌多 Agent 发言轮次触顶（{:?}）",
            dim
        ));
    }

    let speech = match chat_with_usage(&cfg_i, system, user, 1_200).await {
        Ok((text, usage)) => {
            let tokens = usage.map(|u| u.total()).unwrap_or(0);
            *tokens_total += tokens;
            // token 触顶 → 强行中止，返回 BUDGET_EXCEEDED（不继续后续角色发言）。
            if let Some(u) = usage {
                if let BudgetVerdict::Exhausted(dim) = budget.charge(u) {
                    return Err(format!(
                        "BUDGET_EXCEEDED: 圆桌多 Agent token 触顶（{:?}）",
                        dim
                    ));
                }
            }
            let raw = text.trim().trim_matches('`').trim().to_string();
            if raw.is_empty() {
                RoundSpeech {
                    role: role.id().into(),
                    title: role.title().into(),
                    viewpoint: "（发言为空）".into(),
                    verdict: "存疑".into(),
                    note: Some("返回为空".into()),
                    tokens: 0,
                    ts: now_ts(),
                    round,
                }
            } else {
                let (viewpoint, verdict) = split_viewpoint(&raw, role);
                RoundSpeech {
                    role: role.id().into(),
                    title: role.title().into(),
                    viewpoint: clip_chars(&viewpoint, 1_600),
                    verdict,
                    note: None,
                    tokens,
                    ts: now_ts(),
                    round,
                }
            }
        }
        Err(e) => RoundSpeech {
            role: role.id().into(),
            title: role.title().into(),
            viewpoint: "（发言失败）".into(),
            verdict: "存疑".into(),
            note: Some(e.message),
            tokens: 0,
            ts: now_ts(),
            round,
        },
    };
    Ok(speech)
}

/// 会议主流程：第一轮各方陈述 → 第二轮质疑/答辩/主席仲裁 → 聚合最终报告。永不抛错。
///
/// `project` / `round` 由前端传入：落盘记录必须带项目根与真实辩论轮次，
/// 否则 `debate.jsonl` 里同一场会议的项目筛选失效、多轮辩论全显示「第 1 轮」。
/// 本函数是 `debate.jsonl` 的**唯一写入方**（前端不再重复落盘）。
///
/// 第二轮的意义：第一轮只是「各说各的」，后发言者看到前序观点但不会反驳。
/// 第二轮强制每个角色点名回应至少一个其他角色，Healer 兼任主席仲裁——这才是「群聊」。
pub async fn convene_roundtable(
    code: &str,
    error: &str,
    requirement: &str,
    project: &str,
    round: u32,
) -> RoundtableReport {
    let cfg = load_config();
    if !cfg.enabled {
        return fail("副大脑未启用");
    }
    if code.trim().is_empty() || error.trim().is_empty() {
        return fail("代码或报错为空");
    }

    let dossier = build_dossier(requirement, code, error);
    let mut tokens_total: u64 = 0;
    // 圆桌预算参数与主脑统一：读 kernel::config（budget.json），不再硬编码 default()。
    // roundtable 作为独立子流程始终有预算门禁（不像主脑循环可关闭 L6 回退旧路径），
    // 用 normalized() 把用户可能设的全 0 补回硬底。
    let mut budget = TaskBudget::new(crate::kernel::config::load().normalized().limits);

    let speeches = match run_two_rounds(
        &cfg,
        &dossier,
        &mut budget,
        &mut tokens_total,
        project,
        round,
        RoundRole::system,
    )
    .await
    {
        Ok(s) => s,
        Err(report) => return report,
    };

    let mut report = aggregate(&speeches, tokens_total);
    log_verdict(&report, project, round);
    report.used_brain = true;
    report.note = None;
    report
}

/// 会议级落盘：主席裁决（source=verdict），一条会议只写一条。
fn log_verdict(report: &RoundtableReport, project: &str, round: u32) {
    let _ = debate_log_append(DebateRecord {
        ts: now_ts(),
        source: "verdict".into(),
        speaker: "圆桌主席".into(),
        round,
        viewpoint: report.agreed_fix.clone(),
        conclusion: report.verdict.clone(),
        divergence: report.divergence.clone(),
        project: project.to_string(),
    });
}

/// 单条发言落盘 `debate.jsonl`。第二轮在角色名后加「（第 2 轮）」，回放时一眼可辨。
fn log_speech(speech: &RoundSpeech, project: &str, round: u32, speech_round: u32) {
    let _ = debate_log_append(DebateRecord {
        ts: speech.ts,
        source: speech.role.clone(),
        speaker: if speech_round > 1 {
            format!("{}（第 {} 轮）", speech.title, speech_round)
        } else {
            speech.title.clone()
        },
        round,
        viewpoint: speech.viewpoint.clone(),
        conclusion: speech.verdict.clone(),
        divergence: String::new(),
        project: project.to_string(),
    });
}

/// 任意议题组卷：不绑编译链路，只把「议题 + 可选背景材料」摆给各角色。
fn build_topic_dossier(question: &str, context: &str) -> String {
    let q = clip_chars(question.trim(), 1_200);
    let ctx = clip_chars(context.trim(), 8_000);
    if ctx.is_empty() {
        format!("【议题】\n{q}")
    } else {
        format!("【议题】\n{q}\n\n【背景材料】\n{ctx}")
    }
}

/// 任意议题圆桌：让用户/模型主动召集 5 角色讨论一个开放问题（方案选型、设计评审、取舍权衡）。
///
/// 与编译失败会议的区别：没有报错、没有待编译代码，议题完全由调用方给出。
/// 两轮讨论流程与 `convene_roundtable` 一致（陈述 → 质疑/答辩/仲裁），
/// 但角色提示词换成通用评审版，避免「编码工程师」在纯方案讨论里硬编代码。
pub async fn convene_topic(
    question: &str,
    context: &str,
    project: &str,
    round: u32,
) -> RoundtableReport {
    let cfg = load_config();
    if !cfg.enabled {
        return fail("副大脑未启用");
    }
    if question.trim().is_empty() {
        return fail("议题为空");
    }

    let dossier = build_topic_dossier(question, context);
    let mut tokens_total: u64 = 0;
    let mut budget = TaskBudget::new(crate::kernel::config::load().normalized().limits);

    let speeches = match run_two_rounds(
        &cfg,
        &dossier,
        &mut budget,
        &mut tokens_total,
        project,
        round,
        RoundRole::system_topic,
    )
    .await
    {
        Ok(s) => s,
        Err(report) => return report,
    };

    let mut report = aggregate(&speeches, tokens_total);
    log_verdict(&report, project, round);
    report.used_brain = true;
    report.note = None;
    report
}

/// 支付页首次生成圆桌：Architect → Coder → QA → Healer，在代码落盘前做资金链路评审。
///
/// 与编译失败会议的区别：
/// - 没有编译报错，组卷是「需求 + 待落盘代码 + 首代检查目标」；
/// - 角色用首代专用提示词，Healer 必须给出最小修复方案与回滚点；
/// - 逐条落盘 `debate.jsonl`，前端可见记录；会议失败返回 `usedBrain=false` 由前端降级。
pub async fn convene_first_generation(
    code: &str,
    requirement: &str,
    project: &str,
) -> RoundtableReport {
    let cfg = load_config();
    if !cfg.enabled {
        return fail("副大脑未启用");
    }
    if code.trim().is_empty() {
        return fail("待评审代码为空");
    }

    let dossier = build_first_gen_dossier(requirement, code);
    let mut speeches: Vec<RoundSpeech> = Vec::new();
    let mut tokens_total: u64 = 0;
    let mut budget = TaskBudget::new(crate::kernel::config::load().normalized().limits);

    for role in RoundRole::FIRST_GEN_ORDER {
        let system = role.system_first_gen();
        if system.is_empty() {
            continue;
        }
        let prior = prior_block(&speeches);
        let user = role.user(&dossier, &prior);
        let speech = match speak_one(
            role,
            &cfg,
            system,
            &user,
            &mut budget,
            &mut tokens_total,
            1,
        )
        .await
        {
            Ok(s) => s,
            Err(reason) => return budget_exceeded_report(&speeches, tokens_total, reason),
        };

        // 首代会议是「落盘前单轮评审」，round 恒为 1（每任务只开一次）。
        log_speech(&speech, project, 1, 1);

        speeches.push(speech);
    }

    let mut report = aggregate_first_generation(&speeches, tokens_total);
    let _ = debate_log_append(DebateRecord {
        ts: now_ts(),
        source: "verdict".into(),
        speaker: "圆桌主席（支付页首代）".into(),
        round: 1,
        viewpoint: report.agreed_fix.clone(),
        conclusion: report.verdict.clone(),
        divergence: report.divergence.clone(),
        project: project.to_string(),
    });
    report.used_brain = true;
    report.note = None;
    report
}

/// 首代聚合：修复方案优先 Healer（自愈），其次 Coder / Architect；风险取 QA。
fn aggregate_first_generation(speeches: &[RoundSpeech], tokens: u64) -> RoundtableReport {
    let by_role = |id: &str| speeches.iter().find(|s| s.role == id && s.note.is_none());
    let verdict = verdict_of(speeches);
    let agreed_fix = if verdict == "通过" {
        String::new()
    } else {
        ["healer", "coder", "architect"]
            .iter()
            .find_map(|id| {
                by_role(id).and_then(|s| {
                    let t = s.viewpoint.trim();
                    if t.is_empty() || t.starts_with("（") {
                        None
                    } else {
                        Some(clip_chars(t, 1_200))
                    }
                })
            })
            .unwrap_or_default()
    };
    let risks = by_role("qa")
        .map(|s| clip_chars(s.viewpoint.trim(), 1_200))
        .filter(|t| !t.is_empty())
        .unwrap_or_default();
    RoundtableReport {
        verdict,
        agreed_fix,
        risks,
        divergence: divergence_of(speeches),
        speeches: speeches.to_vec(),
        used_brain: false,
        note: None,
        tokens,
    }
}

/// Tauri IPC：支付页首次生成圆桌（前端在首份代码落盘前调用）。
#[tauri::command]
pub async fn roundtable_first_generation(
    code: String,
    requirement: String,
    project: Option<String>,
) -> RoundtableReport {
    convene_first_generation(&code, &requirement, project.as_deref().unwrap_or("")).await
}

/// 会议裁决聚合：任一角色明确「需重写」→ 需重写；否则有「通过」→ 通过；全失败 → 降级重试。
///
/// 判定用**精确相等**而非 `contains`：裁决值只可能来自 `verdict_from_token` 的三个字面量，
/// `contains` 只会引入误判空间（例如未来新增「需重写·仅注释」之类带后缀的取值）。
fn verdict_of(speeches: &[RoundSpeech]) -> String {
    let mut any_pass = false;
    let mut any_rewrite = false;
    let mut any_ok = false;
    for s in speeches {
        if s.note.is_some() {
            continue;
        }
        any_ok = true;
        if s.verdict == "通过" {
            any_pass = true;
        } else if s.verdict == "需重写" {
            any_rewrite = true;
        }
    }
    if !any_ok {
        "降级重试".to_string()
    } else if any_rewrite {
        "需重写".to_string()
    } else if any_pass {
        "通过".to_string()
    } else {
        "存疑".to_string()
    }
}

/// 角色间分歧：裁决不一致时逐条列出，供主席纪要展示。
fn divergence_of(speeches: &[RoundSpeech]) -> String {
    let verdicts: Vec<(&str, &str)> = speeches
        .iter()
        .filter(|s| s.note.is_none())
        .map(|s| (s.title.as_str(), s.verdict.as_str()))
        .collect();
    let uniq: std::collections::HashSet<&str> = verdicts.iter().map(|(_, v)| *v).collect();
    if uniq.len() <= 1 {
        return String::new();
    }
    verdicts
        .iter()
        .map(|(t, v)| format!("{t}：{v}"))
        .collect::<Vec<String>>()
        .join("；")
}

/// 取每个角色的**最终立场**：同一角色多轮发言时以最后一轮**成功**的为准。
///
/// 第二轮是答辩后的更新立场，用它聚合才能反映「讨论的结果」而不是「开场白」。
/// 若第二轮该角色调用失败，则保留第一轮的成功发言——否则一场偶发超时会让
/// 一个本来有意见的角色在报告里凭空消失。
/// 角色顺序按首次出现位置保留，避免报告里角色顺序随轮次打乱。
fn final_positions(speeches: &[RoundSpeech]) -> Vec<RoundSpeech> {
    let mut out: Vec<RoundSpeech> = Vec::new();
    for s in speeches {
        match out.iter_mut().find(|o| o.role == s.role) {
            Some(slot) => {
                // 失败发言不覆盖已有的成功发言；成功发言总是覆盖（取最新立场）。
                if slot.note.is_some() || s.note.is_none() {
                    *slot = s.clone();
                }
            }
            None => out.push(s.clone()),
        }
    }
    out
}

/// 聚合各角色观点 → 最终报告。
///
/// 两轮讨论下同一角色有两条发言：**以最后一轮为准**（第二轮是答辩后的更新立场）。
/// `verdict_of` / `divergence_of` 接收的也是「每人一条」的最终立场列表。
fn aggregate(speeches: &[RoundSpeech], tokens: u64) -> RoundtableReport {
    let finals = final_positions(speeches);
    let by_role = |id: &str| finals.iter().find(|s| s.role == id && s.note.is_none());

    let verdict = verdict_of(&finals);

    // 共识修改方案：Healer 最后汇总修复/回滚，优先于 Coder > Architect > PM。
    // 裁决「通过」= 无需改写 → 不产出修改方案（主脑不重写，直接重试编译）。
    let agreed_fix = if verdict == "通过" {
        String::new()
    } else {
        ["healer", "coder", "architect", "pm"]
            .iter()
            .find_map(|id| {
                by_role(id).and_then(|s| {
                    let t = s.viewpoint.trim();
                    if t.is_empty() || t.starts_with("（") {
                        None
                    } else {
                        Some(clip_chars(t, 1_200))
                    }
                })
            })
            .unwrap_or_default()
    };

    // 风险验收：QA 的观点（QA 成功才填）
    let risks = by_role("qa")
        .map(|s| clip_chars(s.viewpoint.trim(), 1_200))
        .filter(|t| !t.is_empty())
        .unwrap_or_default();

    let divergence = divergence_of(&finals);

    RoundtableReport {
        verdict,
        agreed_fix,
        risks,
        divergence,
        speeches: speeches.to_vec(),
        used_brain: false,
        note: None,
        tokens,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn role_metadata() {
        assert_eq!(RoundRole::Pm.id(), "pm");
        assert_eq!(RoundRole::Coder.id(), "coder");
        assert_eq!(RoundRole::Qa.title(), "质检");
        assert_eq!(RoundRole::Healer.id(), "healer");
        assert_eq!(RoundRole::Healer.title(), "自愈修复师");
        let ids: Vec<&str> = RoundRole::ORDER.iter().map(|r| r.id()).collect();
        assert_eq!(ids, vec!["pm", "architect", "coder", "qa", "healer"]);
        for role in RoundRole::ORDER {
            assert!(!role.system().is_empty(), "{:?} 缺编译失败提示词", role.id());
        }
    }

    /// 编译失败聚合必须采用末位 Healer 的最小修复与回滚方案，不能发言后丢弃。
    #[test]
    fn compile_failure_aggregate_prefers_healer_fix() {
        let speeches = vec![
            speech("pm", "PM 产品经理", "影响核心需求", "需重写"),
            speech("architect", "架构师", "结构根因", "需重写"),
            speech("coder", "编码工程师", "【修改点 1】补分号", "需重写"),
            speech("qa", "质检", "回归编译与运行", "需重写"),
            speech("healer", "自愈修复师", "【修复】补分号\n【回滚】撤销本轮补丁", "需重写"),
        ];
        let r = aggregate(&speeches, 50);
        assert_eq!(r.verdict, "需重写");
        assert!(r.agreed_fix.contains("回滚"));
        assert!(r.risks.contains("回归编译"));
    }

    /// 支付页首代顺序必须是 架构 → 编码 → 质检 → 自愈，且不含 PM。
    #[test]
    fn first_generation_order_is_architect_to_healer() {
        let ids: Vec<&str> = RoundRole::FIRST_GEN_ORDER.iter().map(|r| r.id()).collect();
        assert_eq!(ids, vec!["architect", "coder", "qa", "healer"]);
        for role in RoundRole::FIRST_GEN_ORDER {
            assert!(!role.system_first_gen().is_empty(), "{:?} 缺首代提示词", role.id());
        }
    }

    #[test]
    fn first_generation_dossier_targets_money_path() {
        let d = build_first_gen_dossier("做一个在线支付收银台", "<html>pay</html>");
        assert!(d.contains("在线支付收银台"));
        assert!(d.contains("尚未落盘"));
        assert!(d.contains("金额计算"));
        assert!(d.contains("幂等"));
    }

    /// 首代聚合：意见冲突时，修复方案优先采用 Healer 的自愈方案。
    #[test]
    fn first_generation_aggregate_prefers_healer_fix() {
        let speeches = vec![
            speech("architect", "架构师", "结构：回调缺验签", "需重写"),
            speech("coder", "编码工程师", "【修改点 1】补验签函数", "需重写"),
            speech("qa", "质检", "验收：重复回调只入账一次", "需重写"),
            speech("healer", "自愈修复师", "【修复方案】金额改整数分 + 幂等键\n【回滚点】支付初始化", "需重写"),
        ];
        let r = aggregate_first_generation(&speeches, 88);
        assert_eq!(r.verdict, "需重写");
        assert!(r.agreed_fix.contains("幂等键"));
        assert!(r.risks.contains("重复回调"));
        assert_eq!(r.tokens, 88);
    }

    /// 首代全票通过时不产出修改方案（不打扰首轮落盘）。
    #[test]
    fn first_generation_pass_has_no_fix() {
        let speeches = vec![
            speech("architect", "架构师", "结构完整", "通过"),
            speech("coder", "编码工程师", "实现没问题", "通过"),
            speech("qa", "质检", "验收可过", "通过"),
            speech("healer", "自愈修复师", "无需修复", "通过"),
        ];
        let r = aggregate_first_generation(&speeches, 10);
        assert_eq!(r.verdict, "通过");
        assert!(r.agreed_fix.is_empty());
        assert!(r.divergence.is_empty());
    }

    #[test]
    fn split_viewpoint_parses_pass() {
        let (body, verdict) = split_viewpoint("裁决：通过\n代码无明显问题", RoundRole::Qa);
        assert_eq!(verdict, "通过");
        assert_eq!(body, "代码无明显问题");
    }

    /// 否定式「不通过」必须落「需重写」——这是曾经最危险的静默 bug：
    /// `"不通过".contains("通过")` 为真，会把失败读成通过并清空修复方案。
    #[test]
    fn split_viewpoint_negated_pass_is_rewrite() {
        for token in [
            "不通过",
            "未通过",
            "无法通过",
            "不能通过",
            "没通过",
            "不予通过",
            "未能通过",
        ] {
            let text = format!("裁决：{token}\n金额精度丢失");
            let (body, verdict) = split_viewpoint(&text, RoundRole::Qa);
            assert_eq!(verdict, "需重写", "「{token}」被误判成 {verdict}");
            assert_eq!(body, "金额精度丢失");
        }
    }

    /// 否定式不能被误伤：正常「通过」仍要通过。
    #[test]
    fn split_viewpoint_plain_pass_still_passes() {
        let (_, v) = split_viewpoint("裁决：通过\n没问题", RoundRole::Coder);
        assert_eq!(v, "通过");
        let (_, v2) = split_viewpoint("裁决：可以认为通过\n没问题", RoundRole::Coder);
        assert_eq!(v2, "通过");
    }

    /// 聚合层用精确匹配：否定式经解析后不得被 `contains` 二次抬成「通过」。
    #[test]
    fn aggregate_negated_speeches_never_yield_pass() {
        let speeches = vec![
            speech("pm", "PM 产品经理", "需求没达成", "需重写"),
            speech("architect", "架构师", "回调缺验签", "需重写"),
            speech("coder", "编码工程师", "【修改点 1】补验签", "需重写"),
            speech("qa", "质检", "验收不通过", "需重写"),
            speech("healer", "自愈修复师", "【修复】补验签\n【回滚】支付初始化", "需重写"),
        ];
        let r = aggregate(&speeches, 42);
        assert_eq!(r.verdict, "需重写");
        assert!(!r.agreed_fix.is_empty(), "需重写时必须产出修复方案");
    }

    #[test]
    fn split_viewpoint_parses_rewrite() {        let (body, verdict) = split_viewpoint("裁决：需重写\n【修改点 1】删掉 L", RoundRole::Coder);
        assert_eq!(verdict, "需重写");
        assert!(body.contains("修改点 1"));
    }

    #[test]
    fn split_viewpoint_defaults_when_missing_token() {
        // 缺裁决行：Coder 默认需重写，PM 默认存疑
        let (_, v_coder) = split_viewpoint("只是普通建议", RoundRole::Coder);
        assert_eq!(v_coder, "需重写");
        let (_, v_pm) = split_viewpoint("信息不足", RoundRole::Pm);
        assert_eq!(v_pm, "存疑");
    }

    #[test]
    fn dossier_includes_requirement_and_error() {
        let d = build_dossier("做一个猜数字游戏", "int main(){}", "error: 'x' was not declared");
        assert!(d.contains("猜数字游戏"));
        assert!(d.contains("was not declared"));
        assert!(d.contains("当前代码"));
    }

    #[test]
    fn dossier_defaults_when_requirement_empty() {
        let d = build_dossier("", "int main(){}", "boom");
        assert!(d.contains("未提供"));
    }

    #[test]
    fn aggregate_picks_coder_fix_first() {
        let speeches = vec![
            speech("pm", "PM 产品经理", "需求要求窗口应用", "存疑"),
            speech("architect", "架构师", "根因：缺头文件，加 include", "需重写"),
            speech("coder", "编码工程师", "【修改点 1】在 main.cpp 加 #include <windows.h>", "需重写"),
            speech("qa", "质检", "验收：能弹出窗口；风险：无", "需重写"),
        ];
        let r = aggregate(&speeches, 100);
        assert_eq!(r.verdict, "需重写");
        assert!(r.agreed_fix.contains("#include <windows.h>"));
        assert!(r.risks.contains("验收"));
        assert_eq!(r.tokens, 100);
    }

    #[test]
    fn aggregate_falls_back_to_architect_when_coder_failed() {
        let speeches = vec![
            speech("pm", "PM 产品经理", "需求要能运行", "需重写"),
            speech("architect", "架构师", "根因：用了 MSVC 语法，改标准 C++", "需重写"),
            RoundSpeech {
                role: "coder".into(),
                title: "编码工程师".into(),
                viewpoint: "（发言失败）".into(),
                verdict: "存疑".into(),
                note: Some("网关超时".into()),
                tokens: 0,
                ts: 0,
                round: 1,
            },
        ];
        let r = aggregate(&speeches, 0);
        assert!(r.agreed_fix.contains("MSVC"));
        assert!(r.risks.is_empty()); // QA 缺失 → 空
    }

    #[test]
    fn aggregate_detects_divergence() {
        let speeches = vec![
            speech("pm", "PM 产品经理", "可容忍", "通过"),
            speech("coder", "编码工程师", "必须改", "需重写"),
        ];
        let r = aggregate(&speeches, 0);
        assert_eq!(r.verdict, "需重写"); // 有需重写 → 需重写（即使 PM 说通过）
        assert!(r.divergence.contains("PM 产品经理：通过"));
        assert!(r.divergence.contains("编码工程师：需重写"));
    }

    #[test]
    fn aggregate_all_pass_yields_pass() {
        let speeches = vec![
            speech("pm", "PM 产品经理", "不影响需求", "通过"),
            speech("qa", "质检", "无需改", "通过"),
        ];
        let r = aggregate(&speeches, 0);
        assert_eq!(r.verdict, "通过");
        assert!(r.agreed_fix.is_empty()); // 无修改点
    }

    #[test]
    fn fail_reports_not_used() {
        let r = fail("副大脑未启用");
        assert!(!r.used_brain);
        assert_eq!(r.verdict, "降级重试");
        assert!(r.note.is_some());
    }

    #[test]
    fn report_serializes_camel_case() {
        let r = RoundtableReport {
            verdict: "需重写".into(),
            agreed_fix: "改法".into(),
            risks: "验收".into(),
            divergence: "".into(),
            speeches: vec![speech("coder", "编码工程师", "改法", "需重写")],
            used_brain: true,
            note: None,
            tokens: 42,
        };
        let s = serde_json::to_string(&r).unwrap();
        assert!(s.contains("\"agreedFix\""));
        assert!(s.contains("\"usedBrain\""));
        assert!(s.contains("\"speeches\""));
    }

    fn speech(role: &str, title: &str, viewpoint: &str, verdict: &str) -> RoundSpeech {
        RoundSpeech {
            role: role.into(),
            title: title.into(),
            viewpoint: viewpoint.into(),
            verdict: verdict.into(),
            note: None,
            tokens: 0,
            ts: 0,
            round: 1,
        }
    }

    fn speech2(role: &str, title: &str, viewpoint: &str, verdict: &str) -> RoundSpeech {
        RoundSpeech {
            round: 2,
            ..speech(role, title, viewpoint, verdict)
        }
    }

    /// 第二轮必须覆盖第一轮：聚合用「答辩后的更新立场」而非开场白。
    #[test]
    fn aggregate_uses_final_round_position() {
        let speeches = vec![
            speech("pm", "PM", "开场：不影响需求", "通过"),
            speech("qa", "质检", "开场：验收可能有问题", "存疑"),
            speech2("pm", "PM", "答辩后改判：确实影响需求", "需重写"),
        ];
        let finals = final_positions(&speeches);
        assert_eq!(finals.len(), 2, "每个角色只保留一条最终立场");
        let pm = finals.iter().find(|s| s.role == "pm").unwrap();
        assert_eq!(pm.round, 2, "PM 的最终立场应取第二轮");
        assert_eq!(pm.verdict, "需重写");
        assert_eq!(aggregate(&speeches, 0).verdict, "需重写");
    }

    /// 第二轮失败不能把第一轮的成功发言顶掉，否则角色会凭空消失。
    #[test]
    fn failed_round2_keeps_round1_success() {
        let mut failed = speech2("coder", "编码工程师", "（发言失败）", "存疑");
        failed.note = Some("超时".into());
        let speeches = vec![
            speech("coder", "编码工程师", "【修改点 1】补验签", "需重写"),
            failed,
        ];
        let finals = final_positions(&speeches);
        assert_eq!(finals.len(), 1);
        assert_eq!(finals[0].round, 1, "第二轮失败时保留第一轮");
        assert!(finals[0].viewpoint.contains("补验签"));
        assert_eq!(aggregate(&speeches, 0).agreed_fix.contains("补验签"), true);
    }

    /// 全失败的第一轮不该再开第二轮（无讨论价值，避免白烧 token）。
    #[test]
    fn round1_all_failed_detection() {
        let mut a = speech("pm", "PM", "（发言失败）", "存疑");
        a.note = Some("网关 502".into());
        let mut b = speech("qa", "质检", "（发言失败）", "存疑");
        b.note = Some("网关 502".into());
        assert!(![a, b].iter().any(|s| s.note.is_none()));
        let ok = speech("pm", "PM", "有观点", "通过");
        assert!([ok].iter().any(|s| s.note.is_none()));
    }

    /// 任意议题会议：五个角色都必须有可用提示词，否则会议会静默少一个视角。
    #[test]
    fn every_role_has_topic_prompt() {
        for role in RoundRole::ORDER {
            assert!(!role.system_topic().is_empty(), "{} 缺少议题提示词", role.id());
        }
    }

    /// 议题组卷：没有背景材料时不应出现空的「背景材料」段。
    #[test]
    fn topic_dossier_omits_empty_context() {
        let only_q = build_topic_dossier("选 Stripe 还是微信支付", "");
        assert!(only_q.contains("选 Stripe 还是微信支付"));
        assert!(!only_q.contains("背景材料"));

        let with_ctx = build_topic_dossier("选 Stripe 还是微信支付", "当前只做国内市场");
        assert!(with_ctx.contains("背景材料"));
        assert!(with_ctx.contains("当前只做国内市场"));
    }
}
