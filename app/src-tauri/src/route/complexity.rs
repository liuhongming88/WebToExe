//! 任务难度打分与三档路由（L6 P0 · route/complexity）
//!
//! 目的：让「该省钱时省钱、该上强模型时上强模型」这个判断有据可依。
//! 现在平台的网关调度只按「渠道健康度」选，没有「任务难度」这一维；
//! 本模块补上这一维，输出 0~100 分并映射到 Cheap / Mid / Strong 三档。
//!
//! 全部本地特征，零额外模型调用（不花一分钱就能先省下钱）。
#![allow(dead_code)]

use serde::{Deserialize, Serialize};

/// 模型档位
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ModelTier {
    /// 免费池小模型（flash / OVH 之类）
    Cheap,
    /// 中档（免费池里质量较好的一批）
    Mid,
    /// 强模型（私有 key，默认需要显式授权付费）
    Strong,
}

impl ModelTier {
    pub fn as_str(&self) -> &'static str {
        match self {
            ModelTier::Cheap => "cheap",
            ModelTier::Mid => "mid",
            ModelTier::Strong => "strong",
        }
    }
}

/// 各维度分值（便于诊断「为什么判成难」）
#[derive(Debug, Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Dims {
    /// 需求文本长度 0~20
    pub length: u8,
    /// 涉及范围（文件数 / 跨模块词）0~25
    pub scope: u8,
    /// 是否要产出可运行物（编译闭环）0~25
    pub build: u8,
    /// 高难关键词 0~15
    pub keyword: u8,
    /// 历史同类失败率 0~15
    pub history: u8,
}

/// 难度评分
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComplexityScore {
    pub total: u8,
    pub dims: Dims,
}

/// 打分上下文（由调用方提供，缺省用默认值）
#[derive(Debug, Clone, Default)]
pub struct RouteContext {
    /// 是否需要产出可运行物（编译 / exe / 部署）
    pub needs_build: bool,
    /// 预估涉及文件数（0 = 未知）
    pub file_count: usize,
    /// 历史同难度桶失败率（0.0~1.0，None = 无数据）
    pub history_fail_rate: Option<f32>,
    /// 用户是否授权付费渠道
    pub paid_allowed: bool,
}

/// 高难关键词：出现即说明这活儿不是「随手写个正则」。
///
/// 前半是「重构/架构」类，后半是**实测补进来的**——经济性实测里
/// 「写个计算器：Win32 画界面、打包 exe」只算 25 分被判成 cheap，
/// 拿小模型去干要交可运行物的活，失败率必然高。带界面的、要打包的、
/// 有算法/网络/数据库的，都不该落进最便宜的档。
const HARD_KEYWORDS: [&str; 22] = [
    "重构", "架构", "迁移", "微服务", "多模块", "全栈", "并发", "性能", "兼容", "跨平台",
    "协议", "加密", // 交付物重：要界面 / 要打包 / 要算
    "界面", "窗口", "图形", "动画", "游戏", "算法", "多线程", "网络", "数据库", "打包",
];

/// 范围关键词：说明要动多处
const SCOPE_KEYWORDS: [&str; 6] = ["项目", "整个", "全部", "多个", "批量", "全量"];

/// 计算难度分（0~100）
pub fn score(req: &str, ctx: &RouteContext) -> ComplexityScore {
    let chars = req.chars().count();

    // 1. 长度：短需求多半是单点活；长需求信息多、约束多
    let length = if chars < 200 {
        0
    } else if chars < 800 {
        8
    } else if chars < 2000 {
        14
    } else {
        20
    };

    // 2. 范围：文件数为主，关键词为辅
    let mut scope = match ctx.file_count {
        0 | 1 => 0,
        2..=5 => 10,
        _ => 20,
    };
    if SCOPE_KEYWORDS.iter().any(|k| req.contains(k)) {
        scope = (scope + 5).min(25);
    }

    // 3. 构建闭环：要编译就要多轮反馈，天然更难
    let mut build = if ctx.needs_build { 20 } else { 0 };
    if req.contains("编译") || req.contains("exe") || req.contains("可运行") {
        build = (build + 5).min(25);
    }

    // 4. 高难词：每个 5 分，封顶 15
    let hit = HARD_KEYWORDS
        .iter()
        .filter(|k| req.contains(*k))
        .count() as u8;
    let keyword = (hit * 5).min(15);

    // 5. 历史失败率：同一难度桶老失败，说明这类活对小模型就是难
    let history = match ctx.history_fail_rate {
        Some(r) => ((r.clamp(0.0, 1.0)) * 15.0).round() as u8,
        None => 0,
    };

    let total = (length as u16 + scope as u16 + build as u16 + keyword as u16 + history as u16)
        .min(100) as u8;

    ComplexityScore {
        total,
        dims: Dims {
            length,
            scope,
            build,
            keyword,
            history,
        },
    }
}

/// 分数 → 档位。**付费未授权时 Strong 强制降为 Mid**（绝不在后台静默扣费）。
pub fn tier_for(s: &ComplexityScore, paid_allowed: bool) -> ModelTier {
    if s.total < 30 {
        ModelTier::Cheap
    } else if s.total < 70 {
        ModelTier::Mid
    } else if paid_allowed {
        ModelTier::Strong
    } else {
        ModelTier::Mid
    }
}

/// 反射阶梯想升档时的付费红线：`EscalateModel(Strong)` 在未授权付费时也必须压回 Mid。
/// 与 [`tier_for`] 用同一套语义，避免升级阶梯「静默切到私有 key」。
pub fn clamp_tier(tier: ModelTier, paid_allowed: bool) -> ModelTier {
    match tier {
        ModelTier::Strong if !paid_allowed => ModelTier::Mid,
        other => other,
    }
}

/// 难度桶：账本按桶统计失败率
pub fn bucket_of(total: u8) -> &'static str {
    if total < 30 {
        "low"
    } else if total < 70 {
        "mid"
    } else {
        "high"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trivial_regex_is_cheap() {
        let s = score("帮我写个匹配手机号的正则", &RouteContext::default());
        assert!(s.total < 30, "实际 {}", s.total);
        assert_eq!(tier_for(&s, false), ModelTier::Cheap);
    }

    #[test]
    fn big_refactor_with_build_is_strong() {
        let req = format!(
            "{}请对整个项目做架构重构和模块迁移，涉及多个微服务并发与性能兼容",
            "需求细节。".repeat(200)
        );
        let ctx = RouteContext {
            needs_build: true,
            file_count: 12,
            history_fail_rate: Some(0.8),
            paid_allowed: true,
        };
        let s = score(&req, &ctx);
        assert!(s.total >= 70, "实际 {} / {:?}", s.total, s.dims);
        assert_eq!(tier_for(&s, true), ModelTier::Strong);
    }

    #[test]
    fn gui_and_packaging_tasks_are_not_cheap() {
        // 实测回归：经济性报告里这条只算 25 分被判 cheap，小模型干不了"交可运行物"的活
        let req = "帮我写一个计算器：支持加减乘除和括号，用 Win32 GDI 画出界面，能打包成 exe";
        let ctx = RouteContext {
            needs_build: true,
            ..Default::default()
        };
        let s = score(req, &ctx);
        assert!(s.total >= 30, "带界面的构建任务不该落 cheap，实际 {} / {:?}", s.total, s.dims);
        assert_eq!(tier_for(&s, false), ModelTier::Mid);
    }

    #[test]
    fn paid_gate_downgrades_strong_to_mid() {
        let s = ComplexityScore {
            total: 90,
            dims: Dims::default(),
        };
        assert_eq!(tier_for(&s, false), ModelTier::Mid);
        assert_eq!(tier_for(&s, true), ModelTier::Strong);
    }

    /// 升级阶梯的红线也要守：反射器给出 Strong，未授权付费时必须压回 Mid。
    #[test]
    fn clamp_tier_enforces_paid_redline() {
        assert_eq!(clamp_tier(ModelTier::Strong, false), ModelTier::Mid);
        assert_eq!(clamp_tier(ModelTier::Strong, true), ModelTier::Strong);
        assert_eq!(clamp_tier(ModelTier::Cheap, false), ModelTier::Cheap);
        assert_eq!(clamp_tier(ModelTier::Mid, false), ModelTier::Mid);
    }

    #[test]
    fn mid_band_never_upgrades_by_paid_flag() {
        let s = ComplexityScore {
            total: 55,
            dims: Dims::default(),
        };
        assert_eq!(tier_for(&s, true), ModelTier::Mid);
    }

    #[test]
    fn bucket_mapping_is_stable() {
        assert_eq!(bucket_of(10), "low");
        assert_eq!(bucket_of(30), "mid");
        assert_eq!(bucket_of(70), "high");
    }
}
