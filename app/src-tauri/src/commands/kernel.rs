//! L6 预算状态的 IPC 出口（`kernel_limits`）
//!
//! 为什么需要：前端工具循环过去把 `maxTurns: 6` 写死，Rust 主脑循环又把 `max_turns`
//! 写死成 8 —— 两套口径互不相干，改一处漏一处。现在两边的上限都从
//! `%APPDATA%/WebToExeLhm/budget.json` 推导，前端通过本命令拿同一份数字。
//!
//! 语义：
//!   - `enabled=false`（默认）→ `frontMaxTurns` 仍返回历史值 6，前端行为零变化；
//!   - `enabled=true` → 与主脑轮次对齐（封顶 40，避免一次任务烧太久）。

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KernelLimits {
    /// 预算总开关（budget.json 的 enabled）
    pub enabled: bool,
    /// 主脑循环轮次上限（Rust 侧实际使用值）
    pub max_rounds: u32,
    /// 前端工具循环轮次上限（关闭时为 6，开启时与主脑对齐且封顶 40）
    pub front_max_turns: u32,
    pub max_tokens: u64,
    pub max_wall_ms: u64,
    /// 配置文件真实路径（设置页可展示、可直接编辑）
    pub config_path: String,
    /// 账本路径（不存在也返回预期路径，便于引导）
    pub ledger_path: String,
}

#[tauri::command]
pub fn kernel_limits() -> KernelLimits {
    let cfg = crate::kernel::config::load();
    let normalized = cfg.normalized();
    KernelLimits {
        enabled: cfg.enabled,
        max_rounds: normalized.limits.max_rounds,
        front_max_turns: if cfg.enabled {
            normalized.limits.max_rounds.min(40)
        } else {
            6
        },
        max_tokens: normalized.limits.max_tokens,
        max_wall_ms: normalized.limits.max_wall_ms,
        config_path: crate::kernel::config::config_path()
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        ledger_path: crate::kernel::config::ledger_path()
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_keeps_legacy_front_turns() {
        let l = kernel_limits();
        if !l.enabled {
            assert_eq!(l.front_max_turns, 6, "关闭时前端必须还是 6，不能擅自改行为");
        }
    }

    #[test]
    fn paths_are_under_app_dir() {
        let l = kernel_limits();
        if !l.config_path.is_empty() {
            assert!(l.config_path.ends_with("budget.json"));
        }
        if !l.ledger_path.is_empty() {
            assert!(l.ledger_path.ends_with("tasks.jsonl"));
        }
    }
}
