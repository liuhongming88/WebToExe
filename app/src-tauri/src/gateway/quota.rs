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

// ---------------------------------------------------------------------------
// 四维账本（RPM / RPD / TPM / TPD）
//
// 与旧模块的分工（并存，不互相替代）：
// - `QuotaState`：设备级 RPD/TPD 总闸；
// - `ratelimit`：渠道级粗窗口（仍保留作兜底）；
// - `budget`：渠道级日 Token 预算；
// - `Dim4Ledger`（本段）：渠道级滑动窗口四维 + **落盘**，让 429 冷却后重启仍记得水位，
//   切节点时按「本次预估 Token 是否塞得进 TPM/TPD」精确判定，而不是只看次数。
// ---------------------------------------------------------------------------

const MINUTE_MS: u64 = 60_000;
const DAY_MS: u64 = 86_400_000;

/// 默认四维限额（内置免费池；私有渠道不限）。
const DEFAULT_RPM: u32 = 20;
const DEFAULT_RPD: u32 = 500;
const DEFAULT_TPM: u64 = 8_000;
const DEFAULT_TPD: u64 = 70_000;

/// 单渠道四维限额（`None` = 该维不限）。
#[derive(Debug, Clone, Copy)]
pub struct Dim4Limits {
    pub rpm: Option<u32>,
    pub rpd: Option<u32>,
    pub tpm: Option<u64>,
    pub tpd: Option<u64>,
}

impl Dim4Limits {
    /// 内置免费池默认限额。
    pub fn free_default() -> Self {
        Dim4Limits {
            rpm: Some(
                std::env::var("WTE_DIM4_RPM")
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(DEFAULT_RPM),
            ),
            rpd: Some(
                std::env::var("WTE_DIM4_RPD")
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(DEFAULT_RPD),
            ),
            tpm: Some(
                std::env::var("WTE_DIM4_TPM")
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(DEFAULT_TPM),
            ),
            tpd: Some(
                std::env::var("WTE_DIM4_TPD")
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(DEFAULT_TPD),
            ),
        }
    }

    /// 私有 / 自有 Key：四维全开（花用户自己的额度）。
    pub fn unlimited() -> Self {
        Dim4Limits {
            rpm: None,
            rpd: None,
            tpm: None,
            tpd: None,
        }
    }
}

/// 按渠道键选限额：私有渠道不限；内置按 source 默认。
pub fn dim4_limits_for(key: &str, private: bool) -> Dim4Limits {
    if private {
        return Dim4Limits::unlimited();
    }
    // 单渠道 env 覆盖：WTE_DIM4_TPD_KILO=50000
    let mut lim = Dim4Limits::free_default();
    if let Some(v) = env_u64(&format!("WTE_DIM4_TPD_{}", key.to_ascii_uppercase())) {
        lim.tpd = Some(v);
    }
    if let Some(v) = env_u64(&format!("WTE_DIM4_TPM_{}", key.to_ascii_uppercase())) {
        lim.tpm = Some(v);
    }
    lim
}

fn env_u64(name: &str) -> Option<u64> {
    std::env::var(name).ok().and_then(|s| s.parse().ok())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 单渠道滑动窗口。
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
struct Dim4Window {
    /// 请求时间戳（ms）。
    #[serde(default)]
    req_ts: Vec<u64>,
    /// Token 事件：`(ts_ms, tokens)`。
    #[serde(default)]
    tok: Vec<(u64, u64)>,
}

impl Dim4Window {
    fn prune(&mut self, now: u64) {
        let day_cut = now.saturating_sub(DAY_MS);
        self.req_ts.retain(|&t| t > day_cut);
        self.tok.retain(|(t, _)| *t > day_cut);
    }

    fn req_in(&self, now: u64, window_ms: u64) -> u32 {
        let cut = now.saturating_sub(window_ms);
        self.req_ts.iter().filter(|&&t| t > cut).count() as u32
    }

    fn tok_in(&self, now: u64, window_ms: u64) -> u64 {
        let cut = now.saturating_sub(window_ms);
        self.tok
            .iter()
            .filter(|(t, _)| *t > cut)
            .map(|(_, n)| *n)
            .sum()
    }
}

/// 四维拒绝原因（供调度日志与看板）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Dim4Block {
    Rpm { used: u32, limit: u32 },
    Rpd { used: u32, limit: u32 },
    Tpm { used: u64, limit: u64, want: u64 },
    Tpd { used: u64, limit: u64, want: u64 },
}

impl Dim4Block {
    pub fn label(&self) -> &'static str {
        match self {
            Dim4Block::Rpm { .. } => "RPM",
            Dim4Block::Rpd { .. } => "RPD",
            Dim4Block::Tpm { .. } => "TPM",
            Dim4Block::Tpd { .. } => "TPD",
        }
    }
}

/// 四维账本（内存 + 落盘）。
#[derive(Debug, Default)]
pub struct Dim4Ledger {
    windows: Mutex<std::collections::HashMap<String, Dim4Window>>,
    /// 测试可关掉落盘。
    persist: bool,
}

impl Dim4Ledger {
    pub fn new() -> Self {
        let mut led = Dim4Ledger {
            windows: Mutex::new(std::collections::HashMap::new()),
            persist: true,
        };
        led.load();
        led
    }

    /// 纯内存（单测用，不读写磁盘）。
    pub fn memory_only() -> Self {
        Dim4Ledger {
            windows: Mutex::new(std::collections::HashMap::new()),
            persist: false,
        }
    }

    fn path() -> std::path::PathBuf {
        // 测试/运维可重定向账本位置（与 WTE_QUOTA_* / WTE_DIM4_* 同族）。
        if let Ok(p) = std::env::var("WTE_DIM4_PATH") {
            if !p.trim().is_empty() {
                return std::path::PathBuf::from(p);
            }
        }
        crate::toolchain::manager::app_data_root()
            .join("quota")
            .join("dim4.json")
    }

    fn load(&mut self) {
        let p = Self::path();
        let Ok(raw) = std::fs::read_to_string(&p) else {
            return;
        };
        #[derive(serde::Deserialize)]
        struct Snap {
            windows: std::collections::HashMap<String, Dim4Window>,
        }
        let Ok(snap) = serde_json::from_str::<Snap>(&raw) else {
            return;
        };
        let now = now_ms();
        let mut map = snap.windows;
        for w in map.values_mut() {
            w.prune(now);
        }
        *self.windows.lock().unwrap_or_else(|e| e.into_inner()) = map;
    }

    fn save(&self) {
        if !self.persist {
            return;
        }
        let now = now_ms();
        let mut map = self.windows.lock().unwrap_or_else(|e| e.into_inner()).clone();
        for w in map.values_mut() {
            w.prune(now);
        }
        #[derive(serde::Serialize)]
        struct Snap {
            saved_at_ms: u64,
            windows: std::collections::HashMap<String, Dim4Window>,
        }
        let snap = Snap {
            saved_at_ms: now,
            windows: map,
        };
        let Ok(json) = serde_json::to_string_pretty(&snap) else {
            return;
        };
        let path = Self::path();
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, json).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }

    /// 请求进入前：四维是否允许（含本次预估 Token）。
    pub fn allow(&self, key: &str, limits: Dim4Limits, want_tokens: u64) -> Result<(), Dim4Block> {
        let now = now_ms();
        let mut states = self.windows.lock().unwrap_or_else(|e| e.into_inner());
        let w = states.entry(key.to_string()).or_default();
        w.prune(now);

        if let Some(lim) = limits.rpm {
            let used = w.req_in(now, MINUTE_MS);
            if used >= lim {
                return Err(Dim4Block::Rpm { used, limit: lim });
            }
        }
        if let Some(lim) = limits.rpd {
            let used = w.req_in(now, DAY_MS);
            if used >= lim {
                return Err(Dim4Block::Rpd { used, limit: lim });
            }
        }
        if let Some(lim) = limits.tpm {
            let used = w.tok_in(now, MINUTE_MS);
            if used.saturating_add(want_tokens) > lim {
                return Err(Dim4Block::Tpm {
                    used,
                    limit: lim,
                    want: want_tokens,
                });
            }
        }
        if let Some(lim) = limits.tpd {
            let used = w.tok_in(now, DAY_MS);
            if used.saturating_add(want_tokens) > lim {
                return Err(Dim4Block::Tpd {
                    used,
                    limit: lim,
                    want: want_tokens,
                });
            }
        }
        Ok(())
    }

    /// 请求发出：记一次 RPM/RPD。
    pub fn record_request(&self, key: &str) {
        let now = now_ms();
        {
            let mut states = self.windows.lock().unwrap_or_else(|e| e.into_inner());
            let w = states.entry(key.to_string()).or_default();
            w.prune(now);
            w.req_ts.push(now);
        }
        self.save();
    }

    /// 响应结算：记 TPM/TPD（真实或估算 Token）。
    pub fn record_tokens(&self, key: &str, tokens: u64) {
        if tokens == 0 {
            return;
        }
        let now = now_ms();
        {
            let mut states = self.windows.lock().unwrap_or_else(|e| e.into_inner());
            let w = states.entry(key.to_string()).or_default();
            w.prune(now);
            w.tok.push((now, tokens));
        }
        self.save();
    }

    /// 看板：四维已用快照。
    pub fn usage(&self, key: &str) -> (u32, u32, u64, u64) {
        let now = now_ms();
        let mut states = self.windows.lock().unwrap_or_else(|e| e.into_inner());
        let w = states.entry(key.to_string()).or_default();
        w.prune(now);
        (
            w.req_in(now, MINUTE_MS),
            w.req_in(now, DAY_MS),
            w.tok_in(now, MINUTE_MS),
            w.tok_in(now, DAY_MS),
        )
    }
}

static DIM4_GLOBAL: OnceLock<Arc<Dim4Ledger>> = OnceLock::new();

/// 网关启动注册四维账本（幂等）。
pub fn register_dim4(ledger: Arc<Dim4Ledger>) {
    let _ = DIM4_GLOBAL.set(ledger);
}

/// 全局四维账本。
pub fn dim4_global() -> Option<&'static Arc<Dim4Ledger>> {
    DIM4_GLOBAL.get()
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
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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

    #[test]
    fn dim4_rpm_blocks_before_request() {
        let led = Dim4Ledger::memory_only();
        let lim = Dim4Limits {
            rpm: Some(2),
            rpd: None,
            tpm: None,
            tpd: None,
        };
        assert!(led.allow("k", lim, 0).is_ok());
        led.record_request("k");
        led.record_request("k");
        match led.allow("k", lim, 0) {
            Err(Dim4Block::Rpm { used, limit }) => {
                assert_eq!(used, 2);
                assert_eq!(limit, 2);
            }
            other => panic!("应被 RPM 拦住，得到 {other:?}"),
        }
    }

    #[test]
    fn dim4_tpm_blocks_by_token_estimate() {
        let led = Dim4Ledger::memory_only();
        let lim = Dim4Limits {
            rpm: None,
            rpd: None,
            tpm: Some(100),
            tpd: None,
        };
        led.record_tokens("k", 90);
        assert!(led.allow("k", lim, 5).is_ok(), "90+5 ≤ 100 应放行");
        match led.allow("k", lim, 20) {
            Err(Dim4Block::Tpm { used, limit, want }) => {
                assert_eq!(used, 90);
                assert_eq!(limit, 100);
                assert_eq!(want, 20);
            }
            other => panic!("应被 TPM 拦住，得到 {other:?}"),
        }
    }

    #[test]
    fn dim4_tpd_independent_of_rpm() {
        let led = Dim4Ledger::memory_only();
        let lim = Dim4Limits {
            rpm: Some(100),
            rpd: None,
            tpm: None,
            tpd: Some(50),
        };
        led.record_tokens("k", 50);
        match led.allow("k", lim, 1) {
            Err(Dim4Block::Tpd { .. }) => {}
            other => panic!("TPD 吃干应拦，得到 {other:?}"),
        }
        // 次数仍富余
        let (rpm, _, _, tpd) = led.usage("k");
        assert_eq!(rpm, 0);
        assert_eq!(tpd, 50);
    }

    #[test]
    fn dim4_private_unlimited() {
        let lim = dim4_limits_for("my-key", true);
        assert!(lim.rpm.is_none() && lim.tpd.is_none());
        let led = Dim4Ledger::memory_only();
        led.record_tokens("my-key", u64::MAX / 4);
        assert!(led.allow("my-key", lim, 10_000).is_ok());
    }

    /// 重启持久化（刘总指令「429 冷却与切节点精确到 Token 级别」落地验证）：
    /// 先记 Token/请求 → 落盘 → 重建账本（模拟进程重启）→ 水位仍在，TPD 依旧能拦。
    #[test]
    fn dim4_persist_survives_restart() {
        let dir = std::env::temp_dir().join(format!("wte-dim4-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("dim4.json");
        std::env::set_var("WTE_DIM4_PATH", &path);
        let lim = Dim4Limits {
            rpm: Some(2),
            rpd: None,
            tpm: Some(100),
            tpd: Some(50),
        };
        {
            // 第一个实例（persist=true）：记账 + 落盘
            let led = Dim4Ledger::new();
            led.record_request("k");
            led.record_tokens("k", 40);
        }
        // 模拟重启：全新实例从同一路径 load，水位应跨重启保留
        let led2 = Dim4Ledger::new();
        let (rpm, _, _, tpd) = led2.usage("k");
        assert_eq!(rpm, 1, "RPM 应跨重启保留");
        assert_eq!(tpd, 40, "TPD 应跨重启保留");
        // 40 + 20 > 50：重启后仍被 TPD 精确拦下（Token 级判定）
        match led2.allow("k", lim, 20) {
            Err(Dim4Block::Tpd { used, .. }) => assert_eq!(used, 40),
            other => panic!("重启后 TPD 仍应拦下 40+20>50，得到 {other:?}"),
        }
        let _ = std::fs::remove_dir_all(&dir);
        std::env::remove_var("WTE_DIM4_PATH");
    }
}
