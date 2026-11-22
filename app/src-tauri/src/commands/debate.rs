//! V9.0 圆桌讨论日志落盘（`debate_log_append`）。
//!
//! 为什么需要：多智体辩论（审查员 → 主脑重写）此前只进内存 LogStore，
//! 关进程即丢，无法复盘「谁在什么时候持什么观点、结论与分歧是什么」。
//! 本命令把结构化记录追加到 `%APPDATA%/WebToExeLhm/debate/debate.jsonl`，
//! 一行一条 JSON，前端静默失败——日志落盘绝不打断辩论主流程。

use serde::{Deserialize, Serialize};
use std::fs::OpenOptions;
use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};

/// 圆桌日志目录名（放在 `%APPDATA%/WebToExeLhm/` 下）
pub const DEBATE_LOG_DIR: &str = "debate";
/// 圆桌日志文件名
pub const DEBATE_LOG_FILE: &str = "debate.jsonl";

/// 圆桌讨论单条记录（谁 / 何时 / 角色 / 观点 / 结论 / 分歧）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DebateRecord {
    /// Unix 秒；前端可不传，后端落盘时统一补真实时间。
    #[serde(default)]
    pub ts: u64,
    /// 发言方：reviewer（审查员）/ main（主脑重写）/ verdict（判负或降级）。
    pub source: String,
    /// 具体角色名：RPA 副脑 / api 审查员 / 主脑。
    pub speaker: String,
    /// 第几轮辩论（从 1 开始）。
    pub round: u32,
    /// 观点 / 意见正文。
    pub viewpoint: String,
    /// 结论：通过 / 需重写 / 重写中 / 判负 / 降级重试。
    pub conclusion: String,
    /// 分歧点（无则空串）。
    pub divergence: String,
    /// 项目根目录（无则空串）。
    pub project: String,
}

/// 读取最近 N 条圆桌记录（默认 100，封顶 500），按文件顺序返回（旧 → 新）。
/// 文件不存在 / 坏行都静默跳过，前端拿到空数组即可显示“暂无圆桌”。
#[tauri::command]
pub fn debate_log_recent(limit: Option<u32>) -> Vec<DebateRecord> {
    let Some(base) = crate::kernel::config::app_dir() else {
        return Vec::new();
    };
    let path = base.join(DEBATE_LOG_DIR).join(DEBATE_LOG_FILE);
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Vec::new();
    };
    let mut records: Vec<DebateRecord> = text
        .lines()
        .filter(|l| !l.trim().is_empty())
        .filter_map(|l| serde_json::from_str::<DebateRecord>(l).ok())
        .collect();
    let n = limit.unwrap_or(100).clamp(1, 500) as usize;
    if records.len() > n {
        records = records.split_off(records.len() - n);
    }
    records
}

fn now_ts() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 追加一条圆桌记录；失败只返回错误，不 panic。
#[tauri::command]
pub fn debate_log_append(mut record: DebateRecord) -> Result<(), String> {
    let Some(base) = crate::kernel::config::app_dir() else {
        return Err("无法定位应用数据目录（%APPDATA%）".to_string());
    };
    record.ts = now_ts();
    let dir = base.join(DEBATE_LOG_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建圆桌日志目录失败：{e}"))?;
    let path = dir.join(DEBATE_LOG_FILE);
    let line = serde_json::to_string(&record).map_err(|e| format!("序列化圆桌记录失败：{e}"))?;
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("打开圆桌日志失败：{e}"))?;
    f.write_all(line.as_bytes())
        .and_then(|_| f.write_all(b"\n"))
        .map_err(|e| format!("写入圆桌日志失败：{e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn record_serializes_with_all_fields() {
        let r = DebateRecord {
            ts: 0,
            source: "reviewer".into(),
            speaker: "RPA 副脑".into(),
            round: 1,
            viewpoint: "根因：头文件缺失".into(),
            conclusion: "需重写".into(),
            divergence: "".into(),
            project: "D:\\demo".into(),
        };
        let line = serde_json::to_string(&r).unwrap();
        assert!(line.contains("reviewer"));
        assert!(line.contains("需重写"));
        assert!(line.contains("D:\\\\demo"));
    }

    #[test]
    fn ts_defaults_to_zero_when_omitted() {
        let r: DebateRecord = serde_json::from_str(
            r#"{"source":"main","speaker":"主脑","round":2,"viewpoint":"x","conclusion":"重写中","divergence":"","project":""}"#,
        )
        .unwrap();
        assert_eq!(r.ts, 0);
    }
}
