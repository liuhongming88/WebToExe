//! M3-1 yield 构建会话：增量输出拉取。
//!
//! 背景：构建日志泵（`events::batched_log_pump`）已把 stdout/stderr 流式 emit 给前端
//! 的 `build://log` 事件。但那是「事件推送」模型——前端错过事件（刷新、切页、或
//! 构建进行到一半才打开日志面板）就拿不到历史。
//!
//! 本模块提供**增量拉取**模型：构建期间把输出按行缓存到全局 store，前端用
//! `get_build_output(build_id, offset)` 按 offset 拉「新增的行 + 当前总行数」，
//! 与事件推送互补——事件负责实时流，拉取负责补齐历史与断点续传。
//!
//! 设计要点：
//! - **环形上限**：单构建最多保留 `MAX_LINES` 行（默认 4000），超限丢弃最旧，
//!   与 events.rs 的 SINK_MAX_LINES=400 不同——那只是「错误诊断」旁路，
//!   这里是「完整输出」供 UI 面板回放，容量放宽。
//! - **offset 语义**：调用方记录上次已看到的行数，传回来即得「增量」；
//!   首次调用传 0 拿全量（或当前已产出的部分）。
//! - **自动回收**：构建结束（finalize_audit）时调用 `close(build_id)` 清缓存，
//!   避免长期构建后内存滞留；也提供 TTL 兜底。
//! - **回退开关**：`build_yield_enabled` 配置为 false 时，本模块不缓存、命令直接
//!   返回空增量（事件推送模型照常工作，功能降级不阻塞）。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// 单构建的输出缓冲
struct BuildBuffer {
    /// 累积的行（stdout 与 stderr 合并到同一时间序，行内容带 stream 标记）
    lines: Vec<BufferedLine>,
    /// 已丢弃的行数（环形超限后，offset 需补偿）
    dropped: usize,
}

/// 缓存行：内容 + 来源流（stdout/stderr）
#[derive(Clone)]
struct BufferedLine {
    stream: String,
    text: String,
}

/// 全局构建输出 store：build_id → 缓冲
#[derive(Default, Clone)]
pub struct BuildOutputStore {
    inner: Arc<Mutex<HashMap<String, Arc<Mutex<BuildBuffer>>>>>,
    enabled: Arc<AtomicBool>,
}

/// 单次增量拉取结果
#[derive(serde::Serialize)]
pub struct BuildOutputSlice {
    /// 本次新增的行（每个元素 {stream, line}）
    pub lines: Vec<BuildOutputLine>,
    /// 调用方下次应传回的 offset（= 上次 offset + lines.len()）
    pub next_offset: usize,
    /// 构建是否仍存活（true=进行中/可继续拉，false=已结束/关闭）
    pub alive: bool,
}

#[derive(serde::Serialize)]
pub struct BuildOutputLine {
    pub stream: String,
    pub line: String,
}

/// 单构建最大保留行数（环形）
const MAX_LINES: usize = 4000;

impl BuildOutputStore {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(HashMap::new())),
            enabled: Arc::new(AtomicBool::new(true)),
        }
    }

    /// 设置回退开关（false = 关闭增量缓存，事件推送照常）
    pub fn set_enabled(&self, on: bool) {
        self.enabled.store(on, Ordering::Relaxed);
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Relaxed)
    }

    /// 注册一个新构建的缓冲（构建开始时调用；已存在则复用）
    pub fn open(&self, build_id: &str) {
        if !self.is_enabled() {
            return;
        }
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        map.entry(build_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(BuildBuffer {
                lines: Vec::new(),
                dropped: 0,
            })));
    }

    /// 追加一行（日志泵每 flush 一批时逐行调用）
    pub fn push_line(&self, build_id: &str, stream: &str, text: &str) {
        if !self.is_enabled() {
            return;
        }
        let map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(buf) = map.get(build_id) {
            let mut b = buf.lock().unwrap_or_else(|e| e.into_inner());
            b.lines.push(BufferedLine {
                stream: stream.to_string(),
                text: text.to_string(),
            });
            if b.lines.len() > MAX_LINES {
                let overflow = b.lines.len() - MAX_LINES;
                b.lines.drain(0..overflow);
                b.dropped += overflow;
            }
        }
    }

    /// 增量拉取：从 offset（含被丢弃部分补偿）开始返回新增行。
    /// 若构建已不存在（未 open 或已 close），alive=false 返回空。
    pub fn pull(&self, build_id: &str, offset: usize) -> BuildOutputSlice {
        let map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(buf) = map.get(build_id) else {
            return BuildOutputSlice {
                lines: Vec::new(),
                next_offset: offset,
                alive: false,
            };
        };
        let b = buf.lock().unwrap_or_else(|e| e.into_inner());
        // offset 是「调用方已看到的总行数」；实际缓存里可能因环形丢弃而缩短，
        // 用 effective = offset.saturating_sub(b.dropped) 映射到当前数组下标。
        let effective = offset.saturating_sub(b.dropped);
        if effective >= b.lines.len() {
            return BuildOutputSlice {
                lines: Vec::new(),
                next_offset: offset,
                alive: true,
            };
        }
        let new_lines: Vec<BuildOutputLine> = b.lines[effective..]
            .iter()
            .map(|l| BuildOutputLine {
                stream: l.stream.clone(),
                line: l.text.clone(),
            })
            .collect();
        BuildOutputSlice {
            // 真实总行数 = 已丢弃 + 当前缓存行数。offset < dropped（新客户端首次拉取、
            // 缓冲已环形丢弃）时 offset + new_lines.len() 会偏小，导致下轮重复返回尾段
            //（日志里最后一段刷两遍）。无论 offset 是否饱和，用真实总数都正确。
            next_offset: b.dropped + b.lines.len(),
            lines: new_lines,
            alive: true,
        }
    }

    /// 构建结束（finalize_audit）调用：释放缓存，避免内存滞留。
    pub fn close(&self, build_id: &str) {
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(build_id);
    }

    /// 是否仍有该构建的活跃缓冲（供探测 alive）
    pub fn is_alive(&self, build_id: &str) -> bool {
        let map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        map.contains_key(build_id)
    }
}

// ---- 单测：环形丢弃与 offset 补偿 ----
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pull_incremental() {
        let store = BuildOutputStore::new();
        store.open("b1");
        store.push_line("b1", "stdout", "line1");
        store.push_line("b1", "stderr", "line2");
        store.push_line("b1", "stdout", "line3");

        let s1 = store.pull("b1", 0);
        assert_eq!(s1.lines.len(), 3);
        assert_eq!(s1.next_offset, 3);
        assert_eq!(s1.lines[0].stream, "stdout");
        assert_eq!(s1.lines[2].line, "line3");

        // 增量：从 3 继续，此时无新增
        let s2 = store.pull("b1", 3);
        assert_eq!(s2.lines.len(), 0);
        assert_eq!(s2.next_offset, 3);
        assert!(s2.alive);

        // 追加两行，从 3 拉出
        store.push_line("b1", "stdout", "line4");
        store.push_line("b1", "stderr", "line5");
        let s3 = store.pull("b1", 3);
        assert_eq!(s3.lines.len(), 2);
        assert_eq!(s3.next_offset, 5);
    }

    #[test]
    fn ring_drop_offset_compensate() {
        let store = BuildOutputStore::new();
        store.open("b1");
        // 灌入 MAX_LINES + 10 行，触发环形丢弃
        for i in 0..(MAX_LINES + 10) {
            store.push_line("b1", "stdout", &format!("L{i}"));
        }
        // 缓冲里只剩 MAX_LINES 行，dropped = 10
        let s = store.pull("b1", 0);
        // effective = 0 - 10 饱和为 0——offset=0 拿不到被丢的，
        // 返回的是「当前缓存全部」。
        assert_eq!(s.lines.len(), MAX_LINES);
        // 回归（Rust #13）：next_offset 必须是真实总行数（dropped + 缓存行数），
        // 旧实现 offset + new_lines.len() 在 offset < dropped 时偏小 → 下轮重复尾段。
        assert_eq!(s.next_offset, MAX_LINES + 10, "首拉后 next_offset 必须覆盖被丢弃的行");
        // 用返回的 next_offset 继续拉：不应再返回任何行（无重复尾段）
        let s3 = store.pull("b1", s.next_offset);
        assert_eq!(s3.lines.len(), 0, "继续拉取不得重复返回已给过的行");
        assert_eq!(s3.next_offset, MAX_LINES + 10);
        // 调用方若传 offset=MAX_LINES+10（模拟它以为全在），effective = offset - dropped = MAX_LINES，
        // 已到缓存尾部 → 无新增
        let s2 = store.pull("b1", MAX_LINES + 10);
        assert_eq!(s2.lines.len(), 0);
    }

    #[test]
    fn close_removes_and_alive_false() {
        let store = BuildOutputStore::new();
        store.open("b1");
        store.push_line("b1", "stdout", "x");
        assert!(store.is_alive("b1"));
        store.close("b1");
        assert!(!store.is_alive("b1"));
        let s = store.pull("b1", 0);
        assert!(!s.alive);
        assert_eq!(s.lines.len(), 0);
    }

    #[test]
    fn disabled_returns_empty() {
        let store = BuildOutputStore::new();
        store.set_enabled(false);
        store.open("b1");
        store.push_line("b1", "stdout", "x");
        let s = store.pull("b1", 0);
        assert_eq!(s.lines.len(), 0);
        assert!(!s.alive);
    }
}
