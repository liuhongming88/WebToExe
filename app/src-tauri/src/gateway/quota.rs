//! 每日配额熔断（防脚本爆破 / 防白嫖）——网关侧硬防线。
//!
//! 背景：V6.2.0 网关内嵌 Rust、免 Key 直连上游免费池。开源后脚本可直连
//! 127.0.0.1:8787 白嫖，单设备/上游配额会被刷爆。本模块在网关层写死
//! **单设备（本机）每日限额**，超额直接 429，提示「今日额度用完，请绑定自己的 Key」。
//!
//! 限额（默认，用户可经 `WTE_QUOTA_REQUESTS` / `WTE_QUOTA_TOKENS` 覆盖便于测试）：
//! - `DAILY_REQUEST_MAX`：每日请求次数（默认 200 次）
//! - `DAILY_TOKEN_MAX`：每日 Token 估算（默认 200,000；按上游响应字节 /4 估算）
//!
//! 跨天（本地日期变化）自动重置计数。计数仅存内存（网关与主程序同生共死，
//! 重启即清零——本地场景可接受；云端版需 Redis/持久化，见 docs）。

use std::sync::{Arc, Mutex, OnceLock};

/// 全局配额句柄：网关启动时注册，供只读 IPC `gateway_quota_usage` 查当日用量。
static GLOBAL: OnceLock<Arc<Mutex<QuotaState>>> = OnceLock::new();

/// 注册全局配额状态（重复注册忽略，以首次为准）。
pub fn register_global(state: Arc<Mutex<QuotaState>>) {
    let _ = GLOBAL.set(state);
}

/// 读取全局配额状态；网关未启动时返回 None。
pub fn global() -> Option<&'static Arc<Mutex<QuotaState>>> {
    GLOBAL.get()
}

/// 每日请求次数上限（单设备）。
pub fn daily_request_max() -> u64 {
    std::env::var("WTE_QUOTA_REQUESTS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(DAILY_REQUEST_MAX)
}

/// 每日 Token 估算上限（单设备）。
pub fn daily_token_max() -> u64 {
    std::env::var("WTE_QUOTA_TOKENS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(DAILY_TOKEN_MAX)
}

const DAILY_REQUEST_MAX: u64 = 200;
const DAILY_TOKEN_MAX: u64 = 200_000;

/// 日期键（按 UTC 天数，24h 滚动重置——足够防脚本爆破；如要精确本地时区
/// 零点重置可换 chrono::Local，当前零依赖实现避免引入 FFI/chrono）。
/// `pub(crate)`：`budget.rs` 复用同一日期口径，保证设备配额与厂商预算同日切换。
pub(crate) fn today_key() -> String {
    let days = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0) as i64
        / 86_400;
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}

/// 任意时间戳（UTC 秒）→ 同一口径的日期键。额度账本 v2 重放历史事件时用：
/// 事件自带 `ts`，重放必须按"事件发生那天"切日，结果才可复现。
pub(crate) fn day_key_from_secs(secs: i64) -> String {
    if secs <= 0 {
        return "1970-01-01".to_string();
    }
    let (y, m, d) = civil_from_days(secs / 86_400);
    format!("{y:04}-{m:02}-{d:02}")
}

/// 公历日 → 天数（1970-01-01 起，Howard Hinnant 算法；仅测试用）。
#[cfg(test)]
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// 天数 → 公历日（1970-01-01 起）。
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// 配额判定结果。
#[derive(Debug, Clone, PartialEq)]
pub enum QuotaDecision {
    /// 放行（附当日已用计数，供响应头/看板）。
    Allow { requests: u64, tokens: u64 },
    /// 超请求次数限额。
    ExceededRequests { limit: u64 },
    /// 超 Token 估算限额。
    ExceededTokens { limit: u64 },
}

/// 单设备每日配额状态（网关内存态，跨天重置）。
#[derive(Debug, Clone)]
pub struct QuotaState {
    pub date: String,
    pub requests: u64,
    pub tokens: u64,
    /// 请求次数限额（构造时固定；真实运行从 env 读一次，测试可经 with_limits 注入）。
    request_limit: u64,
    /// Token 估算限额（同上）。
    token_limit: u64,
}

impl QuotaState {
    /// 以今天日期初始化（计数为 0），限额从 env 读一次（WTE_QUOTA_REQUESTS / WTE_QUOTA_TOKENS）。
    pub fn today() -> Self {
        QuotaState {
            date: today_key(),
            requests: 0,
            tokens: 0,
            request_limit: daily_request_max(),
            token_limit: daily_token_max(),
        }
    }

    /// 显式指定限额（测试注入，避免并行测试间 env 串扰）。
    pub fn with_limits(request_limit: u64, token_limit: u64) -> Self {
        QuotaState {
            date: today_key(),
            requests: 0,
            tokens: 0,
            request_limit,
            token_limit,
        }
    }

    /// 请求次数限额（生产=env/默认；测试可经 `with_limits` 注入）。
    /// v2 额度路径也从此读取：保证与旧路径同源，注入的限额不再被 v2 忽略。
    pub fn request_limit(&self) -> u64 {
        self.request_limit
    }

    /// 跨天则重置（返回是否重置）。
    fn rollover(&mut self) -> bool {
        let today = today_key();
        if self.date != today {
            self.date = today;
            self.requests = 0;
            self.tokens = 0;
            true
        } else {
            false
        }
    }

    /// 请求进入前检查：是否允许本次调用（不修改计数）。
    pub fn check(&mut self) -> QuotaDecision {
        self.rollover();
        if self.requests >= self.request_limit {
            return QuotaDecision::ExceededRequests {
                limit: self.request_limit,
            };
        }
        if self.tokens >= self.token_limit {
            return QuotaDecision::ExceededTokens {
                limit: self.token_limit,
            };
        }
        QuotaDecision::Allow {
            requests: self.requests,
            tokens: self.tokens,
        }
    }

    /// 请求结束后记账：请求次数 +1。
    pub fn record_request(&mut self) {
        self.rollover();
        self.requests += 1;
    }

    /// 累加 Token 估算（流式按响应字节逐块累加；非流式按 content 一次累加）。
    pub fn add_tokens(&mut self, est_tokens: u64) {
        self.rollover();
        self.tokens = self.tokens.saturating_add(est_tokens);
    }

    /// 供前端看板读取的当日用量（含限额）。
    pub fn usage(&self) -> (u64, u64, u64, u64) {
        (
            self.requests,
            self.tokens,
            self.request_limit,
            self.token_limit,
        )
    }
}

/// 按上游响应字节估算 token（~4 字节/token，粗估够用）。
pub fn estimate_tokens(bytes: usize) -> u64 {
    (bytes / 4) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 环境变量测试串行锁（set_var/remove_var 多线程不安全，且限额读取读 env）。
    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn quota_starts_zero_and_allow() {
        let mut q = QuotaState::today();
        assert_eq!(q.requests, 0);
        match q.check() {
            QuotaDecision::Allow { requests, tokens } => {
                assert_eq!(requests, 0);
                assert_eq!(tokens, 0);
            }
            other => panic!("初始应放行，得到 {other:?}"),
        }
    }

    #[test]
    fn quota_requests_limit_blocks_after_max() {
        let _g = ENV_LOCK.lock().unwrap();
        // 用环境变量把限额降到 3，避免真的打满默认 100
        std::env::set_var("WTE_QUOTA_REQUESTS", "3");
        let mut q = QuotaState::today();
        // 正确语义：先 check（当前计数 < max 即放行）再 record（请求结束后记账）
        for i in 0..3 {
            assert!(
                matches!(q.check(), QuotaDecision::Allow { .. }),
                "第 {} 次应放行",
                i + 1
            );
            q.record_request();
        }
        // 第 4 次（used=3 >= 3）应超限
        match q.check() {
            QuotaDecision::ExceededRequests { limit } => assert_eq!(limit, 3),
            other => panic!("应超请求限额，得到 {other:?}"),
        }
        std::env::remove_var("WTE_QUOTA_REQUESTS");
    }

    #[test]
    fn quota_token_limit_blocks() {
        let _g = ENV_LOCK.lock().unwrap();
        std::env::set_var("WTE_QUOTA_TOKENS", "1000");
        let mut q = QuotaState::today();
        q.add_tokens(900); // 900 < 1000
        assert!(matches!(q.check(), QuotaDecision::Allow { .. }));
        q.add_tokens(200); // 1100 >= 1000
        match q.check() {
            QuotaDecision::ExceededTokens { limit } => assert_eq!(limit, 1000),
            other => panic!("应超 token 限额，得到 {other:?}"),
        }
        std::env::remove_var("WTE_QUOTA_TOKENS");
    }

    #[test]
    fn estimate_tokens_approx() {
        assert_eq!(estimate_tokens(4000), 1000);
        assert_eq!(estimate_tokens(0), 0);
        assert_eq!(estimate_tokens(3), 0);
    }

    #[test]
    fn civil_days_roundtrip() {
        // 1970-01-01 → 0；2000-01-01 → 10957；2026-11-12 → 20770 左右
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(days_from_civil(2000, 1, 1), 10957);
        let (y, m, d) = civil_from_days(10957);
        assert_eq!((y, m, d), (2000, 1, 1));
        let (y2, m2, d2) = civil_from_days(0);
        assert_eq!((y2, m2, d2), (1970, 1, 1));
    }
}
