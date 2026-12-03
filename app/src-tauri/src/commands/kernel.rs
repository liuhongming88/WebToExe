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
use std::collections::BTreeMap;
use std::path::Path;

use crate::kernel::run_state::{
    derive_goal, detect_env_drift, CheckpointManager, CheckpointSummary, EnvDrift, GoalSpec,
    LoadedCheckpoint, RunState, SaveOutcome,
};

fn checkpoint_manager() -> Result<CheckpointManager, String> {
    CheckpointManager::default_manager()
        .ok_or_else(|| "无法定位 %APPDATA%/WebToExeLhm（检查点目录不可用）".to_string())
}

fn parse_task_id(task_id: &str) -> Result<uuid::Uuid, String> {
    uuid::Uuid::parse_str(task_id.trim()).map_err(|e| format!("非法 taskId：{e}"))
}

/// 接收前端 `stores/runState` 提交的全状态快照（原子落盘 + 索引 + 锚点清理）。
/// 后端不在这里或 brain 中创建第二份任务状态；只承担 camelCase DTO 校验与磁盘持久化。
#[tauri::command]
pub fn run_state_save(mut state: RunState) -> Result<SaveOutcome, String> {
    checkpoint_manager()?.save(&mut state)
}

/// 读取最近一个有效检查点；索引/快照损坏时自动降级并在返回值里说明。
#[tauri::command]
pub fn run_state_load(task_id: String) -> Result<LoadedCheckpoint, String> {
    let id = parse_task_id(&task_id)?;
    checkpoint_manager()?.load(id)
}

/// 列出所有未删除任务的最新检查点摘要（按更新时间倒序）。
#[tauri::command]
pub fn run_state_list() -> Vec<CheckpointSummary> {
    checkpoint_manager().map(|m| m.list()).unwrap_or_default()
}

/// 删除任务检查点（用户主动放弃任务）。
#[tauri::command]
pub fn run_state_delete(task_id: String) -> Result<(), String> {
    let id = parse_task_id(&task_id)?;
    checkpoint_manager()?.delete(id)
}

/// 目标派生：子目标 / 量化验收 / 歧义标记（纯规则，零网络）。
#[tauri::command]
pub fn run_state_derive_goal(raw: String) -> GoalSpec {
    derive_goal(&raw)
}

/// 领域识别：code / novel / video / doc。
#[tauri::command]
pub fn run_state_detect_domain(text: String) -> String {
    crate::kernel::domain::detect_domain(&text)
        .tag()
        .to_string()
}

/// 领域适配器清单（前端计划面板展示模板与验收提示）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainInfo {
    pub tag: String,
    pub display_name: String,
    pub subgoal_templates: Vec<String>,
    pub acceptance_hints: Vec<String>,
    pub requires_objective_evidence: bool,
    pub confidence_ceiling: u8,
}

#[tauri::command]
pub fn run_state_domain_profiles() -> Vec<DomainInfo> {
    crate::kernel::domain::all_profiles()
        .iter()
        .map(|p| DomainInfo {
            tag: p.tag().to_string(),
            display_name: p.display_name().to_string(),
            subgoal_templates: p
                .subgoal_templates()
                .iter()
                .map(|s| s.to_string())
                .collect(),
            acceptance_hints: p.acceptance_hints().iter().map(|s| s.to_string()).collect(),
            requires_objective_evidence: p.requires_objective_evidence(),
            confidence_ceiling: p.confidence_ceiling(),
        })
        .collect()
}

/// 采集一组文件的 sha256（保存检查点前记录环境基线）。
#[tauri::command]
pub fn run_state_checksums(root: String, files: Vec<String>) -> BTreeMap<String, String> {
    crate::kernel::run_state::checksum_files(Path::new(&root), &files)
}

/// 恢复前环境漂移校验：返回变更 / 缺失文件。
#[tauri::command]
pub fn run_state_env_drift(task_id: String, root: String) -> Result<Vec<EnvDrift>, String> {
    let id = parse_task_id(&task_id)?;
    let loaded = checkpoint_manager()?.load(id)?;
    Ok(detect_env_drift(Path::new(&root), &loaded.state))
}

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
pub fn kernel_ledger_summary(hours: Option<u32>) -> crate::kernel::ledger::LedgerSummary {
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
