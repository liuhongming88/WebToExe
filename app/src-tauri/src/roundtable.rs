//! V9.0 全自动圆桌会议：编译失败时召集 @PM/@Architect/@Coder/@QA 多角色自由讨论。
//!
//! 为什么需要：`brain::review_code` 是「审查员 ↔ 主脑」一对一，`debate.rs` 只是 JSONL 落盘。
//! 本模块把「一对一审阅」升级为「一次会议 = 顺序召集 4 角色」：
//!   - 后发言者可见前序全部观点（自由讨论的合理近似）；
//!   - 每角色独立可降级（一个角色失败不拖垮会议）；
//!   - 发言逐条落盘 `debate.jsonl`（source = pm/architect/coder/qa/verdict），前端像看戏回放；
//!   - 聚合出最终报告（裁决 + 共识修改方案 + 风险验收 + 分歧）。
//! 永不抛错：网关不可用 / 材料为空时返回 `usedBrain=false`，前端降级为普通重试。

use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::brain::{chat_with_usage, load_config};
use crate::commands::debate::{debate_log_append, DebateRecord};

/// 圆桌角色（发言顺序固定：PM → Architect → Coder → QA）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoundRole {
    Pm,
    Architect,
    Coder,
    Qa,
}

impl RoundRole {
    /// 发言顺序。
    pub const ORDER: [RoundRole; 4] = [
        RoundRole::Pm,
        RoundRole::Architect,
        RoundRole::Coder,
        RoundRole::Qa,
    ];

    /// 落盘 source 值（与 `DebateRecord.source` 兼容的字符串）。
    pub fn id(self) -> &'static str {
        match self {
            RoundRole::Pm => "pm",
            RoundRole::Architect => "architect",
            RoundRole::Coder => "coder",
            RoundRole::Qa => "qa",
        }
    }

    /// 展示名（前端日志 / speaker 字段）。
    pub fn title(self) -> &'static str {
        match self {
            RoundRole::Pm => "PM 产品经理",
            RoundRole::Architect => "架构师",
            RoundRole::Coder => "编码工程师",
            RoundRole::Qa => "质检",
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
        }
    }

    /// 用户消息：组卷 + 前序观点摘要。
    fn user(self, dossier: &str, prior: &str) -> String {
        format!(
            "【会议材料】\n{dossier}\n\n【前序发言（你已看到，请回应或补充，不要重复）】\n{}",
            if prior.is_empty() { "（你是第一位发言者，没有前序观点）" } else { prior }
        )
    }
}

/// 单条发言（角色 / 观点 / 裁决 / 消耗）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundSpeech {
    /// "pm"/"architect"/"coder"/"qa"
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

/// 把过长源码压成「头 + 尾」，保留错误所在区域（与 brain 同策略，局部自包含避免跨模块改动）。
fn squeeze_code(code: &str) -> String {
    const HEAD: usize = 5_000;
    const TAIL: usize = 12_000;
    if code.chars().count() <= HEAD + TAIL {
        return code.to_string();
    }
    let head: String = code.chars().take(HEAD).collect();
    let tail: String = code
        .chars()
        .rev()
        .take(TAIL)
        .collect::<Vec<char>>()
        .into_iter()
        .rev()
        .collect();
    format!("{head}\n\n/* …（中间部分已省略）… */\n\n{tail}")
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
        squeeze_code(code),
        err
    )
}

/// 防御式解析：第一行「裁决：通过|需重写|存疑」拆出裁决，其余为观点。
/// 缺裁决行 → 按角色默认：Coder/Architect 默认「需重写」，PM/QA 默认「存疑」。
fn split_viewpoint(text: &str, role: RoundRole) -> (String, String) {
    let default_verdict = match role {
        RoundRole::Coder | RoundRole::Architect => "需重写",
        RoundRole::Pm | RoundRole::Qa => "存疑",
    };
    let mut verdict = default_verdict.to_string();
    let mut body = text.to_string();
    if let Some(pos) = text.find("裁决：") {
        let rest = &text[pos + "裁决：".len()..];
        let line_end = rest.find('\n').unwrap_or(rest.len());
        let token = rest[..line_end].trim();
        if token.contains("通过") {
            verdict = "通过".into();
        } else if token.contains("存疑") {
            verdict = "存疑".into();
        } else {
            verdict = "需重写".into();
        }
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

/// 会议主流程：顺序召集 4 角色，观点落盘，聚合最终报告。永不抛错。
pub async fn convene_roundtable(code: &str, error: &str, requirement: &str) -> RoundtableReport {
    let cfg = load_config();
    if !cfg.enabled {
        return fail("副大脑未启用");
    }
    if code.trim().is_empty() || error.trim().is_empty() {
        return fail("代码或报错为空");
    }

    let dossier = build_dossier(requirement, code, error);
    let mut speeches: Vec<RoundSpeech> = Vec::new();
    let mut tokens_total: u64 = 0;

    for role in RoundRole::ORDER {
        let mut cfg_i = cfg.clone();
        // 审查需要读完整代码，单次留 20 秒以上（普通清洗只有 5~15 秒）
        cfg_i.timeout_ms = cfg_i.timeout_ms.max(20_000);
        // 审查员模型复用：debate.reviewer_model 非空则全会议统一用它（同一网关）
        if !cfg_i.debate.reviewer_model.trim().is_empty() {
            cfg_i.model = cfg_i.debate.reviewer_model.clone();
        }

        let prior = prior_block(&speeches);
        let system = role.system();
        let user = role.user(&dossier, &prior);

        let speech = match chat_with_usage(&cfg_i, system, &user, 1_200).await {
            Ok((text, usage)) => {
                let tokens = usage.map(|u| u.total()).unwrap_or(0);
                tokens_total += tokens;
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
            },
        };

        // 逐条落盘 debate.jsonl：source = role.id，前端可回放
        let _ = debate_log_append(DebateRecord {
            ts: speech.ts,
            source: speech.role.clone(),
            speaker: speech.title.clone(),
            round: 1,
            viewpoint: speech.viewpoint.clone(),
            conclusion: speech.verdict.clone(),
            divergence: String::new(),
            project: String::new(),
        });

        speeches.push(speech);
    }

    let mut report = aggregate(&speeches, tokens_total);
    // 会议级落盘（source=verdict，speaker=圆桌主席）
    let _ = debate_log_append(DebateRecord {
        ts: now_ts(),
        source: "verdict".into(),
        speaker: "圆桌主席".into(),
        round: 1,
        viewpoint: report.agreed_fix.clone(),
        conclusion: report.verdict.clone(),
        divergence: report.divergence.clone(),
        project: String::new(),
    });
    report.used_brain = true;
    report.note = None;
    report
}

/// 聚合各角色观点 → 最终报告。
fn aggregate(speeches: &[RoundSpeech], tokens: u64) -> RoundtableReport {
    let by_role = |id: &str| speeches.iter().find(|s| s.role == id && s.note.is_none());

    // 裁决优先级：任一明确「通过」且无「需重写」→ 通过；有「需重写」→ 需重写；否则降级重试
    let mut any_pass = false;
    let mut any_rewrite = false;
    let mut any_ok = false;
    for s in speeches {
        if s.note.is_some() {
            continue;
        }
        any_ok = true;
        if s.verdict.contains("通过") {
            any_pass = true;
        } else if s.verdict.contains("需重写") {
            any_rewrite = true;
        }
    }
    let verdict = if !any_ok {
        "降级重试".to_string()
    } else if any_rewrite {
        "需重写".to_string()
    } else if any_pass {
        "通过".to_string()
    } else {
        "存疑".to_string()
    };

    // 共识修改方案：Coder > Architect > PM 的第一个有实质内容观点。
    // 裁决「通过」= 无需改写 → 不产出修改方案（主脑不重写，直接重试编译）。
    let agreed_fix = if verdict == "通过" {
        String::new()
    } else {
        ["coder", "architect", "pm"]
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

    // 分歧：各角色裁决不一致时收集
    let divergence = {
        let verdicts: Vec<(&str, &str)> = speeches
            .iter()
            .filter(|s| s.note.is_none())
            .map(|s| (s.title.as_str(), s.verdict.as_str()))
            .collect();
        let uniq: std::collections::HashSet<&str> = verdicts.iter().map(|(_, v)| *v).collect();
        if uniq.len() <= 1 {
            String::new()
        } else {
            let parts: Vec<String> = verdicts
                .iter()
                .map(|(t, v)| format!("{t}：{v}"))
                .collect();
            parts.join("；")
        }
    };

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
        assert_eq!(RoundRole::ORDER.len(), 4);
    }

    #[test]
    fn split_viewpoint_parses_pass() {
        let (body, verdict) = split_viewpoint("裁决：通过\n代码无明显问题", RoundRole::Qa);
        assert_eq!(verdict, "通过");
        assert_eq!(body, "代码无明显问题");
    }

    #[test]
    fn split_viewpoint_parses_rewrite() {
        let (body, verdict) = split_viewpoint("裁决：需重写\n【修改点 1】删掉 L", RoundRole::Coder);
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
        }
    }
}
