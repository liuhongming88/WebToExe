//! 原生频控账本 —— 每个免费渠道的请求窗口计数（防单渠道打爆 / IP 封禁）。
//!
//! 刘总拍板：**内置网关自带频控**，超阈值直接跳过，不再无脑向免费 API 发请求，
//! 防止本机 IP 被上游彻底封禁。纯内存滑动窗口（与网关同生共死，重启清零），
//! 零新增依赖（不引入 redis / 计时库，仅 std）。
//!
//! 与 `quota.rs` 的分工：
//! - `quota`：**设备级**每日总额（防脚本白嫖，用户维度）；
//! - `ratelimit`（本模块）：**渠道级**单位时间频次（防单渠道打爆，保护 IP）。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;

/// 默认每渠道每窗口请求上限（env `WTE_RATE_LIMIT_PER_WINDOW` 可覆盖）。
const DEFAULT_LIMIT: u32 = 20;
/// 默认窗口时长（秒）。
const DEFAULT_WINDOW_SECS: u64 = 60;

/// 读取默认每窗口上限（运行时读一次 env，便于测试/部署调参）。
pub fn default_limit() -> u32 {
    std::env::var("WTE_RATE_LIMIT_PER_WINDOW")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(DEFAULT_LIMIT)
}

/// 默认窗口时长。
pub fn default_window() -> Duration {
    let secs = std::env::var("WTE_RATE_LIMIT_WINDOW_SECS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(DEFAULT_WINDOW_SECS);
    Duration::from_secs(secs)
}

/// 单渠道窗口计数。
#[derive(Debug, Clone)]
struct WindowCounter {
    window_start: Instant,
    count: u32,
}

/// 供前端「算力健康度」页展示的频控快照。
#[derive(Debug, Clone, Serialize)]
pub struct RateSnapshot {
    pub id: String,
    /// 本窗口已用次数。
    pub used: u32,
    /// 上限。
    pub limit: u32,
    pub window_secs: u64,
    /// 距离窗口重置的剩余秒数。
    pub reset_in_secs: u64,
    /// 是否已超限（本窗口内将跳过该渠道）。
    pub exhausted: bool,
}

/// 渠道频控账本（共享到每个请求；内部 Mutex 保护状态表）。
#[derive(Debug, Default)]
pub struct RateLedger {
    states: Mutex<HashMap<String, WindowCounter>>,
}

impl RateLedger {
    /// 新建空账本。
    pub fn new() -> Self {
        RateLedger {
            states: Mutex::new(HashMap::new()),
        }
    }

    /// 默认策略下判断是否允许本次请求（允许则自增计数）。
    pub fn allow(&self, key: &str) -> bool {
        self.allow_with(key, default_limit(), default_window())
    }

    /// 显式策略判断：窗口内计数 < limit 则放行并 +1，否则拒绝（不 +1）。
    pub fn allow_with(&self, key: &str, limit: u32, window: Duration) -> bool {
        let now = Instant::now();
        let mut states = self.states.lock().unwrap_or_else(|e| e.into_inner());
        let c = states
            .entry(key.to_string())
            .or_insert_with(|| WindowCounter {
                window_start: now,
                count: 0,
            });
        // 窗口过期 → 重置
        if now.saturating_duration_since(c.window_start) >= window {
            c.window_start = now;
            c.count = 0;
        }
        if c.count < limit {
            c.count = c.count.saturating_add(1);
            true
        } else {
            false
        }
    }

    /// 该渠道本窗口已用次数（未记录 = 0）。
    pub fn used(&self, key: &str) -> u32 {
        let states = self.states.lock().unwrap_or_else(|e| e.into_inner());
        states.get(key).map(|c| c.count).unwrap_or(0)
    }

    /// 该渠道本窗口是否已耗尽（不会再被选中）。
    pub fn is_exhausted(&self, key: &str) -> bool {
        let limit = default_limit();
        self.used(key) >= limit
    }

    /// 全量快照（供前端展示渠道频控用量）。
    pub fn snapshot(&self, ids: &[String]) -> Vec<RateSnapshot> {
        let now = Instant::now();
        let window = default_window();
        let limit = default_limit();
        let states = self.states.lock().unwrap_or_else(|e| e.into_inner());
        ids.iter()
            .map(|id| {
                let (used, reset_in) = match states.get(id) {
                    Some(c) => {
                        let elapsed = now.saturating_duration_since(c.window_start);
                        let left = window.saturating_sub(elapsed).as_secs();
                        (c.count, left)
                    }
                    None => (0, window.as_secs()),
                };
                RateSnapshot {
                    id: id.clone(),
                    used,
                    limit,
                    window_secs: window.as_secs(),
                    reset_in_secs: reset_in,
                    exhausted: used >= limit,
                }
            })
            .collect()
    }

    /// 清空某渠道计数（测试/调试用）。
    pub fn reset(&self, key: &str) {
        self.states.lock().unwrap_or_else(|e| e.into_inner()).remove(key);
    }
}

// ---------------------------------------------------------------------------
// 全局注册（供 Tauri IPC 读后端频控；与 health::register_global 同模式）。
// ---------------------------------------------------------------------------
static GLOBAL: OnceLock<Arc<RateLedger>> = OnceLock::new();

/// 网关启动时注册全局句柄（多次调用幂等，仅首次生效）。
pub fn register_global(ledger: Arc<RateLedger>) {
    let _ = GLOBAL.set(ledger);
}

/// 读取全局频控账本（未注册返回 None）。
pub fn global() -> Option<&'static Arc<RateLedger>> {
    GLOBAL.get()
}

#[cfg(test)]
mod tests {
    use super::*;

    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn allows_under_limit() {
        let l = RateLedger::new();
        let w = Duration::from_secs(60);
        for i in 0..5 {
            assert!(l.allow_with("k", 5, w), "第 {} 次应放行", i + 1);
        }
    }

    #[test]
    fn blocks_at_limit() {
        let l = RateLedger::new();
        let w = Duration::from_secs(60);
        for _ in 0..3 {
            assert!(l.allow_with("k", 3, w));
        }
        assert!(!l.allow_with("k", 3, w), "超过阈值 3 应拒绝");
        assert!(!l.allow_with("k", 3, w), "拒绝后继续拒绝");
        assert_eq!(l.used("k"), 3, "拒绝不应增加计数");
    }

    #[test]
    fn per_channel_independent() {
        let l = RateLedger::new();
        let w = Duration::from_secs(60);
        assert!(l.allow_with("a", 1, w));
        assert!(!l.allow_with("a", 1, w), "a 已耗尽");
        assert!(l.allow_with("b", 1, w), "b 独立计数，应放行");
    }

    #[test]
    fn window_resets_after_expiry() {
        let l = RateLedger::new();
        // 用 0 秒窗口：任何时刻 duration_since >= 0 恒真 → 每次都重置放行
        let w = Duration::from_secs(0);
        for _ in 0..10 {
            assert!(l.allow_with("k", 1, w), "0 秒窗口每次都重置");
        }
    }

    #[test]
    fn exhausted_flag_uses_default_limit() {
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        std::env::set_var("WTE_RATE_LIMIT_PER_WINDOW", "2");
        let l = RateLedger::new();
        // 用默认策略判断（读 env=2）
        assert!(l.allow("k"));
        assert!(l.allow("k"));
        assert!(!l.allow("k"), "超默认上限 2 应拒绝");
        assert!(l.is_exhausted("k"));
        std::env::remove_var("WTE_RATE_LIMIT_PER_WINDOW");
    }

    #[test]
    fn snapshot_reflects_usage() {
        let l = RateLedger::new();
        let w = Duration::from_secs(60);
        l.allow_with("x", 5, w);
        l.allow_with("x", 5, w);
        let snap = l.snapshot(&["x".into(), "y".into()]);
        let x = snap.iter().find(|s| s.id == "x").unwrap();
        assert_eq!(x.used, 2);
        let y = snap.iter().find(|s| s.id == "y").unwrap();
        assert_eq!(y.used, 0);
    }
}
