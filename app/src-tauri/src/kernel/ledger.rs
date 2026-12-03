//! 任务账本（L6 P0 · kernel/ledger）
//!
//! 为什么需要：网关层只有「渠道级」的日预算，主脑侧零计量。
//! 没有账本就没有「这次到底花了多少、这类活历史上成功率多高」，
//! 也就没有难度路由的反馈特征。
//!
//! 形态：JSONL 追加写（一行一条），不引入 SQLite —— P0 只需要追加与读取最近 N 条，
//! 引入数据库会把编译依赖和链接风险一起引进来，得不偿失。心智建模阶段再上 SQLite。
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
#[cfg(test)]
use std::path::Path;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

/// 账本滚动阈值（L6 P1）：超过字节上限才触发一次重写，避免每条 append 都 O(n) 读全文件。
const MAX_LEDGER_BYTES: u64 = 4 * 1024 * 1024;
/// 单文件记录数上限：超过后滚动，只保留最近一半。
const MAX_LEDGER_RECORDS: usize = 2000;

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
    /// 该任务执行时 L6 预算内核是否开启。关闭时账本仍然记录（只统计不判停），
    /// 这个字段用于区分「记账模式」和「强制预算模式」，旧账本缺省为 false。
    #[serde(default)]
    pub l6_enabled: bool,
}

/// 账本汇总（用于 L6 面板的近 N 小时 / 今日消耗展示）
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerSummary {
    pub tasks: u64,
    pub ok_tasks: u64,
    pub rounds: u64,
    pub tokens: u64,
    pub cost_cents: u64,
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

    #[cfg(test)]
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 追加一条记录（父目录不存在则创建）；追加后按字节/条数阈值滚动，防止无限增长。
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
        drop(f);
        self.maybe_rotate()
    }

    /// 汇总 `since_ts`（Unix 秒）之后的记录：任务数 / 成功数 / 轮次 / Token / 金额。
    /// 用于 L6 面板展示「近 24 小时消耗」，不依赖数据库。
    pub fn summary_since(&self, since_ts: u64) -> LedgerSummary {
        let mut s = LedgerSummary::default();
        for rec in self.read_all() {
            if rec.ts < since_ts {
                continue;
            }
            s.tasks = s.tasks.saturating_add(1);
            if rec.ok {
                s.ok_tasks = s.ok_tasks.saturating_add(1);
            }
            s.rounds = s.rounds.saturating_add(rec.rounds as u64);
            s.tokens = s.tokens.saturating_add(rec.tokens);
            s.cost_cents = s.cost_cents.saturating_add(rec.cost_cents);
        }
        s
    }

    /// 读取全部记录（坏行跳过，不影响其它记录）。滚动重写也复用它。
    fn read_all(&self) -> Vec<TaskRecord> {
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
        all
    }

    /// 滚动：只在字节超限时才读全文件判断，避免高频小账本无谓重写。
    /// 触发条件：文件 > max_bytes 且记录数 > max_records。
    /// 策略：保留最近一半，先写临时文件再 rename，掉电不产生半截账本。
    fn maybe_rotate(&self) -> std::io::Result<()> {
        self.maybe_rotate_with(MAX_LEDGER_BYTES, MAX_LEDGER_RECORDS)
    }

    /// 滚动核心逻辑（阈值参数化，便于小阈值单测）。
    fn maybe_rotate_with(&self, max_bytes: u64, max_records: usize) -> std::io::Result<()> {
        let Ok(meta) = fs::metadata(&self.path) else {
            return Ok(());
        };
        if meta.len() <= max_bytes {
            return Ok(());
        }
        let all = self.read_all();
        if all.len() <= max_records {
            return Ok(());
        }
        let keep = all.len() / 2;
        let kept = &all[all.len() - keep..];
        let tmp = self.path.with_extension("jsonl.tmp");
        {
            let mut f = fs::File::create(&tmp)?;
            for rec in kept {
                let line = serde_json::to_string(rec)
                    .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
                f.write_all(line.as_bytes())?;
                f.write_all(b"\n")?;
            }
        }
        fs::rename(&tmp, &self.path)
    }

    /// 读取最近 n 条（按写入顺序，旧 → 新）。坏行跳过，不影响其它记录。
    pub fn recent(&self, n: usize) -> Vec<TaskRecord> {
        let mut all = self.read_all();
        let start = all.len().saturating_sub(n);
        all.split_off(start)
    }

    /// 某难度桶最近 sample 条的成功率 / 失败率。无数据返回 None（路由侧据此不加分）。
    #[cfg(test)]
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
            l6_enabled: false,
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
    fn summary_aggregates_since_timestamp() {
        let l = temp_ledger("summary");
        l.append(&rec("a", "low", true)).unwrap();
        l.append(&rec("b", "low", false)).unwrap();
        let s = l.summary_since(0);
        assert_eq!(s.tasks, 2);
        assert_eq!(s.ok_tasks, 1);
        assert_eq!(s.rounds, 6);
        assert_eq!(s.tokens, 2000);
        // 未来时间点：不应统计到任何旧记录
        let empty = l.summary_since(TaskRecord::now_ts() + 10);
        assert_eq!(empty.tasks, 0);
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

    #[test]
    fn rotate_keeps_recent_half_when_over_threshold() {
        let p = std::env::temp_dir().join(format!("wte-ledger-rotate-{}.jsonl", std::process::id()));
        let _ = fs::remove_file(&p);
        let l = TaskLedger::new(&p);
        // 写入 20 条（每条都很小），用极小字节阈值触发滚动
        for i in 0..20 {
            l.append(&rec(&format!("t{i}"), "low", i % 2 == 0)).unwrap();
        }
        // 小阈值：只要文件非空即超字节上限，记录数 20 > 6 也满足
        l.maybe_rotate_with(1, 6).unwrap();
        let all = l.read_all();
        assert_eq!(all.len(), 10, "滚动后应只保留最近一半");
        assert_eq!(all[0].task_id, "t10", "保留的是最近的一半（旧 t0..t9 被滚掉）");
        assert_eq!(all[9].task_id, "t19");
        // 滚动后 append 仍正常（临时文件已 rename，不残留 tmp）
        l.append(&rec("after", "low", true)).unwrap();
        assert_eq!(l.read_all().len(), 11);
        assert!(!p.with_extension("jsonl.tmp").exists(), "滚动临时文件必须被 rename 清理");
        let _ = fs::remove_file(&p);
    }
}
