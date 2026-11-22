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

/// 开关 L6 预算内核：只改 `enabled`，其余 limits/reflect 原样保留。
///
/// 写盘用「临时文件 + rename」：中途崩溃也不会留下半截 JSON 把下次配置读坏。
#[tauri::command]
pub fn kernel_set_enabled(enabled: bool) -> Result<KernelLimits, String> {
    let Some(path) = crate::kernel::config::config_path() else {
        return Err("无法定位应用数据目录（%APPDATA%），未写入配置".to_string());
    };
    let cfg = crate::kernel::config::load();
    let body = serde_json::json!({
        "enabled": enabled,
        "limits": {
            "maxTokens": cfg.limits.max_tokens,
            "maxWallMs": cfg.limits.max_wall_ms,
            "maxRounds": cfg.limits.max_rounds,
            "maxCostCents": cfg.limits.max_cost_cents,
        },
        "reflect": {
            "strategy": cfg.reflect.strategy,
            "model": cfg.reflect.model,
            "split": cfg.reflect.split,
            "giveup": cfg.reflect.giveup,
        },
    });
    let text = serde_json::to_string_pretty(&body).map_err(|e| format!("序列化配置失败：{e}"))?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败：{e}"))?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text).map_err(|e| format!("写临时配置失败：{e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("落盘配置失败：{e}"))?;
    Ok(kernel_limits())
}

/// 账本汇总：默认最近 24 小时，用于 L6 面板展示真实消耗（任务数/Token/金额）。
#[tauri::command]
pub fn kernel_ledger_summary(
    hours: Option<u32>,
) -> crate::kernel::ledger::LedgerSummary {
    let Some(path) = crate::kernel::config::ledger_path() else {
        return crate::kernel::ledger::LedgerSummary::default();
    };
    let h = hours.unwrap_or(24).clamp(1, 24 * 30) as u64;
    let now = crate::kernel::ledger::TaskRecord::now_ts();
    let since = now.saturating_sub(h * 3600);
    crate::kernel::ledger::TaskLedger::new(path).summary_since(since)
}

/// 读账本最近 N 条（默认 5，封顶 30）。文件不存在返回空数组，不报错。
#[tauri::command]
pub fn kernel_ledger_recent(limit: Option<u32>) -> Vec<crate::kernel::ledger::TaskRecord> {
    let Some(path) = crate::kernel::config::ledger_path() else {
        return Vec::new();
    };
    let n = limit.unwrap_or(5).clamp(1, 30) as usize;
    crate::kernel::ledger::TaskLedger::new(path).recent(n)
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
