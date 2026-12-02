//! commands/ccache_policy.rs — ccache 编译分派的确定性策略（ccache 能力阶段 2）。
//!
//! 共识（docs/并行任务握手-20261120.md）：**触发权在 agent 平台规则，不靠用户提示词命中**。
//! 用户（甚至 AI 在提示词里）不"命中" ccache——平台按项目特征做确定性分派，
//! 智能体只读策略结果执行，零模型调用、O(1)、可单测、可回滚（默认关）。
//!
//! ## 设计边界（为什么不需要「改动 TU 数」）
//!
//! 构建侧 `collect_sources` 每次全新收集项目源码，平台**不知道用户/AI 这次改了哪几个文件**，
//! 所以「改动占比」在构建侧不可知，不该假装能拿到。平台能确定的只有：
//! - 总 TU 数（`sources.len()`）；
//! - 是否首次构建（`CCACHE_DIR` 里有没有既有缓存 → 首次必 MISS 但写缓存）；
//! - 自检结果（`last_selftest` = hit/miss）；
//! - 目录是否 ASCII（非 ASCII/空格 → ccache 规范化易失败，命中率低）；
//! - ccache 是否可用（自举成功 + `--version` 通）。
//!
//! 分派口径（对齐 3.2 共识）：
//! - **首次构建也走 ccache**（预期 MISS，但把结果写进缓存，第二次才可能 HIT）；
//! - **自检 miss → 本轮降级全量**（实测判定，不靠路径规则猜）；
//! - **非 ASCII 目录 → 提示但保留 ccache**（同项目重复构建时哈希一致，真问题是代码页规范化，自检已兜底）；
//! - **总 TU 数 ≤ N（默认 5）或占比未知 → 作默认提示而非硬门禁**（ccache MISS 开销极小，不阻断）。

use serde::Serialize;

/// ccache 分派结果。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CcacheDecision {
    /// 是否走 ccache wrapper（false = 直连 g++，可回滚）。
    pub use_ccache: bool,
    /// 一句话依据（写构建日志 / 回传 AI，确定性文案，不含模型发挥）。
    pub reason: &'static str,
    /// 降级/提示说明（如「目录非 ASCII，建议英文目录以提升命中率」）；None 表示无需提示。
    pub note: Option<String>,
}

/// 策略输入（全部是平台可确定、构建侧拿得到的特征）。
pub struct CcachePolicyInput<'a> {
    /// 用户是否显式开启 ccache 偏好（**默认关**；false 时直接全量，不进入后续判断）。
    pub enabled: bool,
    /// ccache 是否可用（自举成功 + `--version` 通）；false 时降级全量。
    pub available: bool,
    /// 最近一次自检结果："hit" 可用；"miss" 本轮降级；None（尚未自检）视为可用，先试。
    pub last_selftest: Option<&'a str>,
    /// 项目目录是否纯 ASCII（无中文/空格）。false 时保留 ccache 但附提示。
    pub ascii_dir: bool,
    /// 项目总 TU 数（编译单元数）。用于「小项目默认提示」，不阻断。
    pub total_tu: usize,
    /// 是否首次构建（CCACHE_DIR 无既有缓存）。首次必 MISS，但仍写缓存。
    pub first_build: bool,
}

/// 小项目 TU 数阈值：≤N 的纯命令行项目，ccache 收益有限，作提示而非阻断。
pub const SMALL_PROJECT_TU: usize = 5;

/// 确定性分派：给定平台可得的特征，返回「走 ccache / 全量 + 依据 + 提示」。
///
/// 纯函数、零 I/O、零模型调用。优先级（高→低）：
/// 1. 未开启（默认关）→ 全量（可回滚红线，最高优先）；
/// 2. ccache 不可用 → 全量（没工具，别浪费）；
/// 3. 自检 miss → 全量（实测判定，不猜）；
/// 4. 其余 → 走 ccache，按目录 ASCII / 首次构建 / 小项目附不同提示。
pub fn decide(input: &CcachePolicyInput<'_>) -> CcacheDecision {
    // 1. 默认关：用户没开就全量，零变化（可回滚红线）。
    if !input.enabled {
        return CcacheDecision {
            use_ccache: false,
            reason: "ccache 未启用（默认全量编译）",
            note: None,
        };
    }

    // 2. ccache 不可用（自举失败 / 缺失）：降级全量，不阻断构建。
    if !input.available {
        return CcacheDecision {
            use_ccache: false,
            reason: "ccache 不可用，降级全量编译",
            note: Some("ccache 自举失败或缺失，已直连 g++；如需缓存请检查网络后重试".to_string()),
        };
    }

    // 3. 自检 miss（实测判定规范化失败）：本轮全量，后续策略仍可见此 miss。
    if input.last_selftest == Some("miss") {
        return CcacheDecision {
            use_ccache: false,
            reason: "ccache 自检未命中，本轮降级全量",
            note: Some(
                "ccache 自检 MISS（可能 MinGW/代码页导致规范化失败）；本轮直连 g++，可改用英文目录后重试".to_string(),
            ),
        };
    }

    // 4. 走 ccache（自检 hit 或未自检先试）。附确定性提示：
    let mut note: Option<String> = None;
    if !input.ascii_dir {
        note = Some(
            "项目目录含非 ASCII 字符（中文/空格），ccache 命中率可能偏低；建议将项目放在纯英文目录"
                .to_string(),
        );
    }
    // 首次构建必 MISS（写缓存），提示一句避免用户误以为「没生效」。
    if input.first_build {
        let base = note.clone().unwrap_or_default();
        note = Some(format!(
            "{base}首次构建无缓存可命中（本次将写入缓存，二次构建起才可能加速）。"
        ));
    }
    // 小项目（≤N TU）：ccache 收益有限，作默认提示（不阻断，共识 3.2 第 6 条）。
    if input.total_tu <= SMALL_PROJECT_TU {
        let base = note.clone().unwrap_or_default();
        note = Some(format!(
            "{base}本项目共 {total} 个编译单元（≤{SMALL_PROJECT_TU}），ccache 收益有限。",
            total = input.total_tu
        ));
    }

    CcacheDecision {
        use_ccache: true,
        reason: "走 ccache 编译缓存",
        note,
    }
}

/// 目录是否纯 ASCII（无中文/空格/其它非 ASCII）。供策略输入用，纯函数可单测。
pub fn is_ascii_dir(path: &str) -> bool {
    path.chars().all(|c| c.is_ascii())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn on() -> CcachePolicyInput<'static> {
        CcachePolicyInput {
            enabled: true,
            available: true,
            last_selftest: Some("hit"),
            ascii_dir: true,
            total_tu: 20,
            first_build: false,
        }
    }

    #[test]
    fn default_off_goes_full_build() {
        let mut i = on();
        i.enabled = false;
        let d = decide(&i);
        assert!(!d.use_ccache, "默认关必须全量（可回滚红线）");
        assert!(d.note.is_none(), "默认关无需提示");
    }

    #[test]
    fn unavailable_goes_full() {
        let mut i = on();
        i.available = false;
        let d = decide(&i);
        assert!(!d.use_ccache, "ccache 不可用必须全量，不阻断");
        assert!(d.note.is_some(), "应提示不可用");
    }

    #[test]
    fn selftest_miss_degrades_to_full() {
        let mut i = on();
        i.last_selftest = Some("miss");
        let d = decide(&i);
        assert!(!d.use_ccache, "自检 miss 本轮必须全量（实测判定不猜）");
        assert!(
            d.note.unwrap().contains("英文目录"),
            "miss 提示建议英文目录"
        );
    }

    #[test]
    fn hit_uses_ccache() {
        let d = decide(&on());
        assert!(d.use_ccache, "自检 hit 应走 ccache");
    }

    #[test]
    fn first_build_still_ccache_but_notes_miss_expected() {
        let mut i = on();
        i.first_build = true;
        let d = decide(&i);
        assert!(d.use_ccache, "首次也走 ccache（写缓存），不 skip");
        assert!(d.note.unwrap().contains("首次"), "首次应提示无缓存可命中");
    }

    #[test]
    fn non_ascii_dir_keeps_ccache_with_hint() {
        let mut i = on();
        i.ascii_dir = false;
        let d = decide(&i);
        assert!(d.use_ccache, "非 ASCII 目录不静默放弃（自检已兜底）");
        assert!(d.note.unwrap().contains("英文"), "非 ASCII 附目录提示");
    }

    #[test]
    fn small_project_hints_not_blocks() {
        let mut i = on();
        i.total_tu = 3;
        let d = decide(&i);
        assert!(d.use_ccache, "小项目不阻断（共识：作提示非硬门禁）");
        assert!(d.note.unwrap().contains("收益有限"), "小项目附收益提示");
    }

    #[test]
    fn no_selftest_yet_tries_ccache() {
        let mut i = on();
        i.last_selftest = None;
        let d = decide(&i);
        assert!(d.use_ccache, "未自检先试 ccache（首次自检会判 hit/miss）");
    }

    #[test]
    fn ascii_dir_detection() {
        assert!(is_ascii_dir("D:\\proj\\src"));
        assert!(is_ascii_dir("C:/a b"));
        assert!(!is_ascii_dir("D:/WebToExe 工业级"), "中文路径判非 ASCII");
        assert!(!is_ascii_dir("D:/proj 目录"), "空格路径判非 ASCII");
    }
}
