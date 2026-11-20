//! 任务账本（L6 P0 · kernel/ledger）
//!
//! 为什么需要：网关层只有「渠道级」的日预算，主脑侧零计量。
//! 没有账本就没有「这次到底花了多少、这类活历史上成功率多高」，
//! 也就没有难度路由的反馈特征。
//!
//! 形态：JSONL 追加写（一行一条），不引入 SQLite —— P0 只需要追加与读取最近 N 条，
//! 引入数据库会把编译依赖和链接风险一起引进来，得不偿失。心智建模阶段再上 SQLite。
#![allow(dead_code)]

use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// 一条任务记录
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRecord {
    pub task_id: String,
    /// Unix 秒
    pub ts: u64,
    /// 难度分（0~100）
    pub score: u8,
    /// 难度桶：low / mid / high
    pub bucket: String,
    /// 实际使用的模型档位：cheap / mid / strong
    pub tier: String,
    pub rounds: u32,
    pub tokens: u64,
    pub cost_cents: u64,
    /// 是否成功产出
    pub ok: bool,
    /// 停止原因：finished / budgetExhausted / giveUp / canceled / error
    pub stop_reason: String,
}

impl TaskRecord {
    pub fn now_ts() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    }
}

/// 账本（线程安全靠调用方：append 是单次 open-append，天然原子到行级别）
#[derive(Debug, Clone)]
pub struct TaskLedger {
    path: PathBuf,
}

impl TaskLedger {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 追加一条记录（父目录不存在则创建）
    pub fn append(&self, rec: &TaskRecord) -> std::io::Result<()> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let line = serde_json::to_string(rec)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        f.write_all(line.as_bytes())?;
        f.write_all(b"\n")?;
        Ok(())
    }

    /// 读取最近 n 条（按写入顺序，旧 → 新）。坏行跳过，不影响其它记录。
    pub fn recent(&self, n: usize) -> Vec<TaskRecord> {
        let Ok(f) = fs::File::open(&self.path) else {
            return Vec::new();
        };
        let mut all: Vec<TaskRecord> = Vec::new();
        for line in BufReader::new(f).lines() {
            let Ok(line) = line else { continue };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(rec) = serde_json::from_str::<TaskRecord>(trimmed) {
                all.push(rec);
            }
        }
        let start = all.len().saturating_sub(n);
        all.split_off(start)
    }

    /// 某难度桶最近 sample 条的成功率 / 失败率。无数据返回 None（路由侧据此不加分）。
    pub fn fail_rate(&self, bucket: &str, sample: usize) -> Option<f32> {
        let recs = self.recent(sample.max(1));
        let picked: Vec<&TaskRecord> = recs.iter().filter(|r| r.bucket == bucket).collect();
        if picked.is_empty() {
            return None;
        }
        let failed = picked.iter().filter(|r| !r.ok).count() as f32;
        Some(failed / picked.len() as f32)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_ledger(tag: &str) -> TaskLedger {
        let p = std::env::temp_dir().join(format!(
            "wte-ledger-test-{}-{}.jsonl",
            tag,
            std::process::id()
        ));
        let _ = fs::remove_file(&p);
        TaskLedger::new(p)
    }

    fn rec(tag: &str, bucket: &str, ok: bool) -> TaskRecord {
        TaskRecord {
            task_id: tag.to_string(),
            ts: TaskRecord::now_ts(),
            score: 50,
            bucket: bucket.to_string(),
            tier: "mid".into(),
            rounds: 3,
            tokens: 1000,
            cost_cents: 0,
            ok,
            stop_reason: if ok { "finished" } else { "giveUp" }.into(),
        }
    }

    #[test]
    fn append_and_read_recent() {
        let l = temp_ledger("basic");
        l.append(&rec("a", "low", true)).unwrap();
        l.append(&rec("b", "low", false)).unwrap();
        l.append(&rec("c", "low", true)).unwrap();
        let recent = l.recent(2);
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[1].task_id, "c");
        let _ = fs::remove_file(l.path());
    }

    #[test]
    fn fail_rate_by_bucket() {
        let l = temp_ledger("rate");
        l.append(&rec("1", "high", false)).unwrap();
        l.append(&rec("2", "high", true)).unwrap();
        l.append(&rec("3", "low", true)).unwrap();
        assert_eq!(l.fail_rate("high", 10), Some(0.5));
        assert_eq!(l.fail_rate("low", 10), Some(0.0));
        assert_eq!(l.fail_rate("mid", 10), None);
        let _ = fs::remove_file(l.path());
    }

    #[test]
    fn missing_file_is_empty_not_error() {
        let l = TaskLedger::new(std::env::temp_dir().join("wte-ledger-does-not-exist.jsonl"));
        assert!(l.recent(5).is_empty());
        assert_eq!(l.fail_rate("low", 5), None);
    }
}
