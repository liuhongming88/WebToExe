//! 预算配置（L6 P0 · kernel/config）
//!
//! 开关落盘：`%APPDATA%/WebToExeLhm/budget.json`。
//!
//! 语义约定（与设计文档 §四/§五 一致）：
//!   - **默认关闭**（`enabled=false`）：关闭时主脑循环逐字走旧路径，改文件即可一键回退；
//!   - 打开后由 `TaskBudget` 判停、`Reflector` 走升级阶梯；
//!   - 字段全可缺省：文件不存在 / JSON 坏掉 / 类型写错，一律回落默认值，绝不阻断启动。
//!
//! 为什么开关放文件而不是编译期常量：支持与用户要在不改代码的前提下切行为，
//! 且前端设置页直接编辑这个 JSON 即可，不需要新增 IPC 往返。

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

use super::budget::BudgetLimits;
use super::reflect::ReflectThresholds;

/// 配置文件名（放在 `%APPDATA%/WebToExeLhm/` 下）
pub const CONFIG_FILE: &str = "budget.json";
/// 账本文件名（放在 `%APPDATA%/WebToExeLhm/ledger/` 下）
pub const LEDGER_FILE: &str = "tasks.jsonl";

/// 解析后的预算配置（已归一化，可直接使用）
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct KernelConfig {
    pub enabled: bool,
    pub limits: BudgetLimits,
    pub reflect: ReflectThresholds,
}

impl Default for KernelConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            limits: BudgetLimits::default(),
            reflect: ReflectThresholds::default(),
        }
    }
}

impl KernelConfig {
    /// 归一化：轮次/墙钟为零时补默认硬底，阶梯阈值保证单调递增。
    pub fn normalized(self) -> Self {
        Self {
            enabled: self.enabled,
            limits: self.limits.normalized(),
            reflect: self.reflect.normalized(),
        }
    }
}

/// 磁盘形态：所有字段都可缺省，坏配置不阻断启动
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct ConfigFile {
    enabled: bool,
    limits: BudgetLimits,
    reflect: ReflectThresholds,
}

impl Default for ConfigFile {
    fn default() -> Self {
        Self {
            enabled: false,
            limits: BudgetLimits::default(),
            reflect: ReflectThresholds::default(),
        }
    }
}

impl From<ConfigFile> for KernelConfig {
    fn from(f: ConfigFile) -> Self {
        Self {
            enabled: f.enabled,
            limits: f.limits,
            reflect: f.reflect,
        }
        .normalized()
    }
}

/// 应用私有目录：`%APPDATA%/WebToExeLhm`
pub fn app_dir() -> Option<PathBuf> {
    dirs::data_dir().map(|d| d.join("WebToExeLhm"))
}

pub fn config_path() -> Option<PathBuf> {
    app_dir().map(|d| d.join(CONFIG_FILE))
}

pub fn ledger_path() -> Option<PathBuf> {
    app_dir().map(|d| d.join("ledger").join(LEDGER_FILE))
}

/// 启动自检：账本 / 圆桌日志目录必须落地。
///
/// 为什么在启动时做：账本 `tasks.jsonl` 只在"任务结束且预算开启"时才写，
/// 一旦写路径本身就坏（目录没建、权限没给），用户看到的是"预算开着但账本永远空"，
/// 而写失败以前被吞掉。这里在启动阶段就把目录建好、空文件占位，
/// 让「目录缺失」与「写入失败」成为两件可以被分别发现的事。
pub fn ensure_runtime_dirs() -> Result<PathBuf, String> {
    let dir = app_dir().ok_or_else(|| "无法定位 %APPDATA%/WebToExeLhm".to_string())?;
    for (sub, file) in [("ledger", LEDGER_FILE), ("debate", "debate.jsonl")] {
        let d = dir.join(sub);
        std::fs::create_dir_all(&d).map_err(|e| format!("创建目录 {} 失败：{e}", d.display()))?;
        let f = d.join(file);
        if !f.exists() {
            std::fs::write(&f, b"").map_err(|e| format!("建占位文件 {} 失败：{e}", f.display()))?;
        }
    }
    Ok(dir)
}

/// 解析配置文本。任何畸形输入都回落默认（`enabled=false`）。
pub fn parse(json: &str) -> KernelConfig {
    serde_json::from_str::<ConfigFile>(json)
        .map(KernelConfig::from)
        .unwrap_or_default()
}

/// 读磁盘配置：文件缺失 / 不可读 / 解析失败 → 默认（关闭）。
pub fn load() -> KernelConfig {
    config_path()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|s| parse(&s))
        .unwrap_or_default()
}

/// 实际生效的轮次上限：
///   - 关闭 → 原口径（调用方传入的旧常量），保证行为不变；
///   - 打开 → `limits.maxRounds`（默认 40），至少 1。
pub fn resolve_max_turns(cfg: KernelConfig, default_turns: usize) -> usize {
    if cfg.enabled {
        (cfg.limits.normalized().max_rounds as usize).max(1)
    } else {
        default_turns
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_file_falls_back_to_disabled_defaults() {
        let cfg = load_from_none();
        assert!(!cfg.enabled, "配置缺失必须默认关闭，绝不能擅自改行为");
        assert_eq!(cfg.limits.max_rounds, super::super::budget::DEFAULT_MAX_ROUNDS);
    }

    /// 不碰真实磁盘：模拟"文件不存在"的路径分支（load 的等价语义）
    fn load_from_none() -> KernelConfig {
        parse("{}")
    }

    #[test]
    fn partial_json_keeps_defaults() {
        let cfg = parse(r#"{"enabled": true}"#);
        assert!(cfg.enabled);
        assert_eq!(cfg.limits.max_rounds, super::super::budget::DEFAULT_MAX_ROUNDS);
        assert_eq!(cfg.reflect.strategy, 2);
        assert_eq!(cfg.reflect.giveup, 5);
    }

    #[test]
    fn broken_json_is_disabled_not_panic() {
        let cfg = parse("{ not json at all ");
        assert!(!cfg.enabled);
        assert_eq!(cfg, KernelConfig::default());
    }

    #[test]
    fn zero_rounds_normalized_to_default() {
        let cfg = parse(r#"{"enabled": true, "limits": {"maxRounds": 0}}"#);
        assert_eq!(cfg.limits.max_rounds, super::super::budget::DEFAULT_MAX_ROUNDS);
    }

    #[test]
    fn resolve_respects_switch() {
        let mut cfg = KernelConfig::default();
        assert_eq!(resolve_max_turns(cfg, 8), 8, "关闭时必须沿用旧上限");

        cfg.enabled = true;
        cfg.limits.max_rounds = 40;
        assert_eq!(resolve_max_turns(cfg, 8), 40, "打开后按预算推导");

        cfg.limits.max_rounds = 1;
        assert_eq!(resolve_max_turns(cfg, 8), 1, "极限值听配置，不静默兜底成 40");
    }

    #[test]
    fn reflect_thresholds_are_monotonic_after_normalize() {
        let cfg = parse(r#"{"enabled": true, "reflect": {"strategy": 5, "model": 3, "split": 2, "giveup": 0}}"#);
        let t = cfg.reflect;
        assert!(t.strategy < t.model && t.model < t.split && t.split < t.giveup,
            "阶梯必须单调递增，得到 {t:?}");
    }
}
