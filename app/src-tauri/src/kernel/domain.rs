//! 领域适配层（L7 · 缺口 #5）
//!
//! 背景：平台过去把「任务」默认等同于「写代码 + 编译成 exe」，
//! 网文 / 视频脚本 / 文档写作这类非代码交付没有自己的验收口径，
//! 只能套用代码规则，导致「写 3000 字」被当成「没有量化验收」。
//!
//! 本层只做四件事，不接管执行：
//!   1. 领域识别（关键词）；
//!   2. 子目标模板（Plan v1 的档位）；
//!   3. 验收提示（该领域什么叫“可验证”）；
//!   4. 置信度上限 + 保存前校验（只报 warning，不阻断）。
//!
//! 领域是**角色的补充**，不是第二套调度器：执行仍然只走总控 → 员工。

use super::run_state::RunState;
#[cfg(test)]
use super::run_state::Confidence;

/// 一个领域适配器。
pub trait DomainProfile: Send + Sync {
    /// 稳定标识：code / novel / video / doc
    fn tag(&self) -> &'static str;
    /// 展示名
    fn display_name(&self) -> &'static str;
    /// 默认子目标模板（Plan v1 用）
    fn subgoal_templates(&self) -> &'static [&'static str];
    /// 验收提示：该领域「可验证」长什么样
    fn acceptance_hints(&self) -> &'static [&'static str];
    /// 该领域是否必须有外部客观证据（代码=编译/测试，网文=字数/章节文件）
    fn requires_objective_evidence(&self) -> bool;
    /// 该领域允许的置信度上限（无客观证据时）
    fn confidence_ceiling(&self) -> u8;
    /// 保存检查点前的领域级校验（只报问题，不阻断）
    fn validate(&self, state: &RunState) -> Vec<String>;
}

/// 代码 / 可执行生成（原有主航道）。
pub struct CodeDomain;

impl DomainProfile for CodeDomain {
    fn tag(&self) -> &'static str {
        "code"
    }
    fn display_name(&self) -> &'static str {
        "代码 / 可执行程序"
    }
    fn subgoal_templates(&self) -> &'static [&'static str] {
        &["确认需求与运行环境", "落盘源码", "编译通过", "运行探针通过"]
    }
    fn acceptance_hints(&self) -> &'static [&'static str] {
        &["编译成功（exit=0）", "产物可启动", "关键路径有测试或探针"]
    }
    fn requires_objective_evidence(&self) -> bool {
        true
    }
    fn confidence_ceiling(&self) -> u8 {
        super::run_state::OBJECTIVE_CONFIDENCE_CEILING
    }
    fn validate(&self, state: &RunState) -> Vec<String> {
        let mut w = Vec::new();
        if state.steps.is_empty() {
            w.push("代码任务还没有任何步骤：断点恢复后会从 Plan 起点重跑".to_string());
        }
        if !state
            .steps
            .iter()
            .any(|s| s.action == "compile" || s.action == "build")
        {
            w.push("代码任务尚无编译/构建步骤：验收时只能用生成侧证据".to_string());
        }
        w
    }
}

/// 网文 / 小说写作。
pub struct NovelDomain;

impl DomainProfile for NovelDomain {
    fn tag(&self) -> &'static str {
        "novel"
    }
    fn display_name(&self) -> &'static str {
        "网文 / 小说"
    }
    fn subgoal_templates(&self) -> &'static [&'static str] {
        &["确定题材与主线", "拆章节大纲", "逐章成稿", "字数与连续性自检"]
    }
    fn acceptance_hints(&self) -> &'static [&'static str] {
        &["总字数 / 每章字数", "章节数与顺序", "主线冲突与人物弧光可复述"]
    }
    fn requires_objective_evidence(&self) -> bool {
        false
    }
    fn confidence_ceiling(&self) -> u8 {
        super::run_state::DEFAULT_CONFIDENCE_CEILING
    }
    fn validate(&self, state: &RunState) -> Vec<String> {
        let mut w = Vec::new();
        let goal = state.current_goal();
        let has_len = goal
            .map(|g| {
                g.quant_acceptance
                    .iter()
                    .any(|a| a.contains('字') || a.contains('章'))
            })
            .unwrap_or(false);
        if !has_len {
            w.push("网文任务缺少字数/章节验收：建议补「总字数 / 每章字数 / 章节数」".to_string());
        }
        w
    }
}

/// 视频脚本 / 分镜。
pub struct VideoScriptDomain;

impl DomainProfile for VideoScriptDomain {
    fn tag(&self) -> &'static str {
        "video"
    }
    fn display_name(&self) -> &'static str {
        "视频脚本 / 分镜"
    }
    fn subgoal_templates(&self) -> &'static [&'static str] {
        &["确定受众与时长", "写口播/分镜脚本", "核对镜头与字幕", "节奏与合规自检"]
    }
    fn acceptance_hints(&self) -> &'static [&'static str] {
        &["总时长（秒）", "镜头数 / 分镜表", "口播字数与字幕完整"]
    }
    fn requires_objective_evidence(&self) -> bool {
        false
    }
    fn confidence_ceiling(&self) -> u8 {
        super::run_state::DEFAULT_CONFIDENCE_CEILING
    }
    fn validate(&self, state: &RunState) -> Vec<String> {
        let mut w = Vec::new();
        let has_dur = state
            .current_goal()
            .map(|g| {
                g.quant_acceptance.iter().any(|a| {
                    a.contains('秒') || a.contains("分钟") || a.contains("镜头") || a.contains("分镜")
                })
            })
            .unwrap_or(false);
        if !has_dur {
            w.push("视频脚本缺少时长/镜头验收：建议补「总时长秒数 / 镜头数」".to_string());
        }
        w
    }
}

/// 文档 / 报告写作。
pub struct DocumentDomain;

impl DomainProfile for DocumentDomain {
    fn tag(&self) -> &'static str {
        "doc"
    }
    fn display_name(&self) -> &'static str {
        "文档 / 报告"
    }
    fn subgoal_templates(&self) -> &'static [&'static str] {
        &["明确读者与结论", "搭结构大纲", "成稿", "事实与引用核对"]
    }
    fn acceptance_hints(&self) -> &'static [&'static str] {
        &["页数 / 字数", "章节结构完整", "每个结论有来源或数据"]
    }
    fn requires_objective_evidence(&self) -> bool {
        false
    }
    fn confidence_ceiling(&self) -> u8 {
        super::run_state::DEFAULT_CONFIDENCE_CEILING
    }
    fn validate(&self, state: &RunState) -> Vec<String> {
        let mut w = Vec::new();
        let has_size = state
            .current_goal()
            .map(|g| {
                g.quant_acceptance.iter().any(|a| {
                    a.contains('页') || a.contains('字') || a.contains('章') || a.contains('节')
                })
            })
            .unwrap_or(false);
        if !has_size {
            w.push("文档任务缺少篇幅验收：建议补「页数 / 字数 / 章节数」".to_string());
        }
        w
    }
}

static CODE: CodeDomain = CodeDomain;
static NOVEL: NovelDomain = NovelDomain;
static VIDEO: VideoScriptDomain = VideoScriptDomain;
static DOC: DocumentDomain = DocumentDomain;
static ALL: [&'static dyn DomainProfile; 4] = [&CODE, &NOVEL, &VIDEO, &DOC];

/// 全部领域适配器（注册表）。
pub fn all_profiles() -> &'static [&'static dyn DomainProfile] {
    &ALL
}

/// 按标识取领域，未知标识回退 code（绝不因脏数据拒绝恢复）。
pub fn profile_for(tag: &str) -> &'static dyn DomainProfile {
    let t = tag.trim().to_ascii_lowercase();
    ALL.iter()
        .find(|p| p.tag() == t)
        .copied()
        .unwrap_or(&CODE)
}

/// 领域识别：先看强关键词，命中多个时按「更专指」的顺序取。
///
/// 顺序刻意把 novel/video/doc 放在 code 之前：
/// 「写一部关于程序员的小说」不该被「程序」二字拉进代码域。
pub fn detect_domain(text: &str) -> &'static dyn DomainProfile {
    let t = text.to_ascii_lowercase();
    let novel = ["小说", "网文", "章节", "主角", "剧情", "连载", "番茄小说"]
        .iter()
        .any(|k| t.contains(k));
    if novel {
        return &NOVEL;
    }
    // 与前端 detectDomain 同口径：「脚本」单字太宽（Python/shell 脚本会被吞），
    // 仅强视频词直接命中；「脚本」需搭配视频上下文才算 video，否则回 code。
    let video_strong = ["视频", "分镜", "口播", "剪辑", "短视频", "抖音", "字幕"]
        .iter()
        .any(|k| t.contains(k));
    if video_strong {
        return &VIDEO;
    }
    let video_script_ctx = t.contains("脚本")
        && ["视频", "短片", "口播", "抖音", "分镜", "片头", "片尾", "vlog"]
            .iter()
            .any(|k| t.contains(k));
    if video_script_ctx {
        return &VIDEO;
    }
    let doc = ["文档", "报告", "白皮书", "方案", "总结", "论文", "说明书", "prd"]
        .iter()
        .any(|k| t.contains(k));
    if doc {
        return &DOC;
    }
    &CODE
}

/// 给新增步骤计算领域置信上限（代码域允许客观证据 100，其余 85）。
#[cfg(test)]
pub fn clamp_confidence(domain: &str, mut confidence: Confidence) -> Confidence {
    let cap = profile_for(domain).confidence_ceiling();
    if confidence.ceiling > cap {
        confidence.ceiling = cap;
        confidence.value = confidence.value.min(cap);
    }
    confidence
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn detects_non_code_domains_before_code() {
        assert_eq!(detect_domain("写一部程序员题材的网文，主角是架构师").tag(), "novel");
        assert_eq!(detect_domain("给我一条 60 秒短视频口播脚本").tag(), "video");
        assert_eq!(detect_domain("生成一份季度经营分析报告").tag(), "doc");
        assert_eq!(detect_domain("用 C++ 写个计算器并编译成 exe").tag(), "code");
    }

    // 审计回归：「脚本」是宽词，Python/shell 脚本不得误判成 video（与前端 detectDomain 同口径）
    #[test]
    fn script_word_does_not_force_video_domain() {
        assert_eq!(detect_domain("用 Python 写个脚本，把目录里的图片批量改名").tag(), "code");
        assert_eq!(detect_domain("写个 shell 脚本自动化备份").tag(), "code");
        // 搭配强视频上下文才是 video
        assert_eq!(detect_domain("写一个短视频脚本").tag(), "video");
        assert_eq!(detect_domain("给我一条 60 秒短视频口播脚本").tag(), "video");
    }

    #[test]
    fn unknown_domain_falls_back_to_code() {
        assert_eq!(profile_for("weird").tag(), "code");
        assert_eq!(profile_for("NOVEL").tag(), "novel");
        assert_eq!(all_profiles().len(), 4);
    }

    #[test]
    fn novel_requires_word_count_acceptance() {
        // 「写三章」本身已量化为章节数，不该报警；真正缺验收的是没写数量的需求
        let mut state = RunState::new_at(Uuid::from_u128(1), "写一部网文", 1);
        state.domain_tag = "novel".into();
        let warnings = profile_for("novel").validate(&state);
        assert!(warnings.iter().any(|w| w.contains("字数")));

        let diff = state.revise_goal("写一部网文，共三章，每章 3000 字", "补字数", 2);
        assert!(diff.changed);
        let warnings = profile_for("novel").validate(&state);
        assert!(warnings.is_empty(), "{warnings:?}");
    }

    #[test]
    fn video_and_doc_require_own_units() {
        let video = RunState::new_at(Uuid::from_u128(2), "写一个产品介绍视频脚本", 1);
        assert!(profile_for("video")
            .validate(&video)
            .iter()
            .any(|w| w.contains("时长")));

        let doc = RunState::new_at(Uuid::from_u128(3), "写一份项目总结", 1);
        assert!(profile_for("doc")
            .validate(&doc)
            .iter()
            .any(|w| w.contains("篇幅")));
    }

    #[test]
    fn code_domain_requires_build_step_for_objective_confidence() {
        let mut state = RunState::new_at(Uuid::from_u128(4), "写一个计算器并编译", 1);
        let warnings = profile_for("code").validate(&state);
        assert!(warnings.iter().any(|w| w.contains("编译")));
        state.push_step(
            "coder",
            "compile",
            "g++ ok",
            Confidence::objective(95, "编译通过"),
            2,
        );
        let warnings = profile_for("code").validate(&state);
        assert!(!warnings.iter().any(|w| w.contains("尚无编译")));
    }

    #[test]
    fn confidence_cap_follows_domain() {
        let c = Confidence::objective(100, "编译通过");
        let capped = clamp_confidence("novel", c);
        assert_eq!(capped.ceiling, super::super::run_state::DEFAULT_CONFIDENCE_CEILING);
        assert_eq!(capped.value, super::super::run_state::DEFAULT_CONFIDENCE_CEILING);

        let keep = clamp_confidence("code", Confidence::objective(100, "编译通过"));
        assert_eq!(keep.value, 100);
    }
}
