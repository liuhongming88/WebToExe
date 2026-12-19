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
/// 轮转后的旧日志名（只保留一代，再超限直接覆盖）
pub const DEBATE_LOG_PREV: &str = "debate.1.jsonl";
/// 单文件上限 5 MB：一次会议约 10 行 × 数百字节，5 MB 足够存上万场会议。
/// 无上限时文件会随使用年限单调增长，且 `debate_log_recent` 每次全量读盘解析。
pub const DEBATE_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;

/// 是否该轮转：当前大小 + 本次待写入长度已越过上限。
///
/// 单独成函数是为了可单测——轮转逻辑写错会把历史日志一次性抹掉。
fn should_rotate(current_len: u64, incoming_len: u64, limit: u64) -> bool {
    limit > 0 && current_len.saturating_add(incoming_len) > limit
}

/// 追加前轮转：`debate.jsonl` → `debate.1.jsonl`（覆盖上一代）。
/// 轮转失败不阻断写入——宁可文件继续变大，也不能丢新记录。
fn rotate_if_needed(path: &std::path::Path, incoming_len: u64) {
    let Ok(meta) = std::fs::metadata(path) else {
        return;
    };
    if !should_rotate(meta.len(), incoming_len, DEBATE_LOG_MAX_BYTES) {
        return;
    }
    let prev = path.with_file_name(DEBATE_LOG_PREV);
    let _ = std::fs::remove_file(&prev);
    let _ = std::fs::rename(path, &prev);
}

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
///
/// 轮转后当前文件可能不足 N 条，此时向前补齐 `debate.1.jsonl`——否则刚轮转完
/// 日志面板会突然只剩几条，看起来像「历史被清空了」。
#[tauri::command]
pub fn debate_log_recent(limit: Option<u32>) -> Vec<DebateRecord> {
    let Some(base) = crate::kernel::config::app_dir() else {
        return Vec::new();
    };
    let dir = base.join(DEBATE_LOG_DIR);
    let n = limit.unwrap_or(100).clamp(1, 500) as usize;
    let mut records = parse_file(&dir.join(DEBATE_LOG_FILE));
    if records.len() < n {
        let mut older = parse_file(&dir.join(DEBATE_LOG_PREV));
        older.append(&mut records);
        records = older;
    }
    if records.len() > n {
        records = records.split_off(records.len() - n);
    }
    records
}

/// 解析单个日志文件；文件缺失 / 坏行静默跳过。
fn parse_file(path: &std::path::Path) -> Vec<DebateRecord> {
    let Ok(text) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    text.lines()
        .filter(|l| !l.trim().is_empty())
        .filter_map(|l| serde_json::from_str::<DebateRecord>(l).ok())
        .collect()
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
    // 写前轮转：越过 5 MB 就把当前文件改名成 debate.1.jsonl（只留一代）。
    rotate_if_needed(&path, line.len() as u64);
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

    /// 轮转阈值：刚好等于上限时不轮转，超过才轮转。
    #[test]
    fn rotate_threshold_is_inclusive_of_limit() {
        let limit = 1_000;
        assert!(!should_rotate(900, 100, limit), "合计正好 1000 不该轮转");
        assert!(should_rotate(900, 101, limit), "合计 1001 该轮转");
        assert!(!should_rotate(0, 0, 0), "上限为 0 视为关闭轮转");
    }

    /// 轮转必须保留旧文件：改名成 debate.1.jsonl，而不是删掉。
    #[test]
    fn rotate_renames_keeps_history() {
        let dir = std::env::temp_dir().join(format!("wte-debate-rotate-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let cur = dir.join(DEBATE_LOG_FILE);
        std::fs::write(&cur, vec![b'a'; (DEBATE_LOG_MAX_BYTES as usize) - 10]).unwrap();

        rotate_if_needed(&cur, 100);

        assert!(!cur.exists(), "超限后当前文件应被移走");
        let prev = dir.join(DEBATE_LOG_PREV);
        assert!(prev.exists(), "旧记录必须保留在 debate.1.jsonl");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 轮转后读取要能跨文件补齐，否则面板看起来像历史被清空。
    #[test]
    fn parse_file_reads_records_across_rotation() {
        let dir = std::env::temp_dir().join(format!("wte-debate-read-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let line = |n: u32| {
            format!(
                r#"{{"source":"verdict","speaker":"圆桌主席","round":{n},"viewpoint":"v{n}","conclusion":"通过","divergence":"","project":""}}"#
            )
        };
        std::fs::write(dir.join(DEBATE_LOG_PREV), format!("{}\n{}\n", line(1), line(2))).unwrap();
        std::fs::write(dir.join(DEBATE_LOG_FILE), format!("{}\n", line(3))).unwrap();

        let mut all = parse_file(&dir.join(DEBATE_LOG_FILE));
        let mut older = parse_file(&dir.join(DEBATE_LOG_PREV));
        older.append(&mut all);
        assert_eq!(older.len(), 3);
        assert_eq!(older[0].round, 1, "旧文件在前，保持时间顺序");
        assert_eq!(older[2].round, 3);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
