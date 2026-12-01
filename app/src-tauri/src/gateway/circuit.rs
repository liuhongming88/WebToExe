//! 网关侧熔断 + 健康判定缓存（V6.3 #5：防止连续失败拖垮免费池判定）。
//!
//! 设计（与免费池方案 #5「熔断」对齐）：
//! - **成功缓存**：渠道成功一次 → 记 6h 健康缓存。期间 auto/fast 判定直接信任该渠道
//!   健康，不再反复探测，且健康渠道在候选链中优先（配合先验排序）。
//! - **失败冷宫 + 指数退避**：渠道失败一次 → 记 10min 冷宫，冷宫内该渠道直接跳过，
//!   不再浪费 30s 首字超时死等；连续失败按指数退避延长（10min → 20min → 40min → 封顶 1h）。
//! - **用途**：
//!   1. auto/fast 候选链跳过「冷宫」渠道（不再逐个试 30s 首字死等）；
//!   2. 具体模型直接命中冷宫 → 快速失败（立即返回，不挂起）；
//!   3. 成功缓存让健康渠道被优先选中（auto 排序加分）。
//!
//! 存储：`HashMap<渠道id, CircuitState>` 内存态（网关与主程序同生共死，重启即清零）。
//! 状态机（每渠道独立）：
//! - `healthy_until`：健康缓存到期（None = 无缓存/已过期）
//! - `cooldown_until`：冷宫到期（None = 不在冷宫）
//! - `consecutive_failures`：连续失败计数（指数退避基数）

use std::collections::HashMap;
use std::sync::RwLock;
use std::time::{Duration, Instant};

/// 成功健康缓存时长（6h）：期间判定直接信任该渠道健康。
pub const HEALTHY_TTL: Duration = Duration::from_secs(6 * 60 * 60);
/// 失败冷宫基础时长（第 1 次失败）。
pub const COOLDOWN_BASE: Duration = Duration::from_secs(10 * 60);
/// 连续失败指数退避封顶（1h）。
pub const COOLDOWN_MAX: Duration = Duration::from_secs(60 * 60);
/// 429 限流的短冷却基数：先冷却 30 秒，立刻把机会让给下一个免费节点。
/// 连续 429 按 30s → 60s → 120s … 指数退避，封顶 30 分钟，避免反复锤同一条上游。
pub const COOLDOWN_RATE_LIMIT_BASE: Duration = Duration::from_secs(30);
/// 429 指数退避封顶（30min）。
pub const COOLDOWN_RATE_LIMIT_MAX: Duration = Duration::from_secs(30 * 60);
/// 连续失败达到硬阈值后的长冷宫（6h）：免费池里"当天没额度/地区锁"的节点不该每 30 分钟被锤一次。
pub const COOLDOWN_HARD_BLOCK: Duration = Duration::from_secs(6 * 60 * 60);

/// 单渠道熔断状态。
#[derive(Debug, Clone)]
struct CircuitState {
    /// 健康缓存到期时刻（None = 无健康缓存）。
    healthy_until: Option<Instant>,
    /// 冷宫到期时刻（None = 不在冷宫）。
    cooldown_until: Option<Instant>,
    /// 连续失败计数（指数退避基数）。
    consecutive_failures: u32,
}

impl CircuitState {
    fn new() -> Self {
        CircuitState {
            healthy_until: None,
            cooldown_until: None,
            consecutive_failures: 0,
        }
    }

    /// 当前时刻是否在冷宫内（决定是否跳过该渠道）。
    fn in_cooldown(&self, now: Instant) -> bool {
        self.cooldown_until.map(|t| now < t).unwrap_or(false)
    }

    /// 当前时刻是否有健康缓存。
    fn is_healthy(&self, now: Instant) -> bool {
        self.healthy_until.map(|t| now < t).unwrap_or(false)
    }
}

/// 网关熔断器（共享到每个请求；内部 RwLock 保护状态表）。
///
/// 读写比：`allow` / `is_healthy` 在候选链排序与逐请求判定中高频只读，
/// `record_success` / `record_failure` 每请求至多一次。故用 RwLock 让并发请求的
/// 只读判定互不阻塞，写操作只在真正记账时短暂独占。
#[derive(Debug, Default)]
pub struct CircuitBreaker {
    states: RwLock<HashMap<String, CircuitState>>,
}

impl CircuitBreaker {
    /// 新建空熔断器。
    pub fn new() -> Self {
        CircuitBreaker {
            states: RwLock::new(HashMap::new()),
        }
    }

    /// 该渠道是否允许发起请求（不在冷宫即允许；健康缓存不阻塞，只影响排序）。
    pub fn allow(&self, key: &str) -> bool {
        self.allow_at(key, Instant::now())
    }

    /// 该渠道当前是否有健康缓存（供 auto/fast 排序加分）。
    pub fn is_healthy(&self, key: &str) -> bool {
        self.is_healthy_at(key, Instant::now())
    }

    /// 成功一次：清冷宫 + 清连续失败 + 记 6h 健康缓存。
    pub fn record_success(&self, key: &str) {
        self.record_success_at(key, Instant::now());
    }

    /// 失败一次：连续失败 +1，冷宫按指数退避（基础 10min × 2^(n-1)，封顶 1h）。
    pub fn record_failure(&self, key: &str) {
        self.record_failure_with_status(key, None);
    }

    /// 带 HTTP 状态码的失败记账（429 走短冷却 30s 起，其余仍按 10min 起）。
    pub fn record_failure_with_status(&self, key: &str, status: Option<u16>) {
        self.record_failure_status_at(key, Instant::now(), status);
    }

    /// 命中「长时间不可用」话术（免费额度耗尽 / 地区封锁）时的记账：
    /// 不等连续失败爬坡，第一次就把冷宫直接拉到 6 小时（对齐 health 的 note_hard_block）。
    pub fn record_hard_block(&self, key: &str) {
        let now = Instant::now();
        let mut states = self.states.write().unwrap_or_else(|e| e.into_inner());
        let st = states.entry(key.to_string()).or_insert_with(CircuitState::new);
        // 直接抬到硬阈值之上，后续即便再来普通失败也继续落在硬冷宫档，不会回落到 30s
        st.consecutive_failures = st.consecutive_failures.max(6).saturating_add(1);
        st.cooldown_until = Some(now + COOLDOWN_HARD_BLOCK);
    }

    // ---- 带显式时刻的内部实现（供单测模拟时间，不暴露公开 API） ----

    fn allow_at(&self, key: &str, now: Instant) -> bool {
        let states = self.states.read().unwrap_or_else(|e| e.into_inner());
        match states.get(key) {
            Some(s) => !s.in_cooldown(now),
            None => true,
        }
    }

    fn is_healthy_at(&self, key: &str, now: Instant) -> bool {
        let states = self.states.read().unwrap_or_else(|e| e.into_inner());
        states.get(key).map(|s| s.is_healthy(now)).unwrap_or(false)
    }

    fn record_success_at(&self, key: &str, now: Instant) {
        let mut states = self.states.write().unwrap_or_else(|e| e.into_inner());
        let st = states.entry(key.to_string()).or_insert_with(CircuitState::new);
        st.healthy_until = Some(now + HEALTHY_TTL);
        st.cooldown_until = None;
        st.consecutive_failures = 0;
    }

    fn record_failure_at(&self, key: &str, now: Instant) {
        self.record_failure_status_at(key, now, None);
    }

    /// 失败记账内核：429 用 30s 起步的短冷却，其它失败保持 10min 起步。
    /// 两者都按连续失败次数指数退避，分别封顶 30min / 1h。
    fn record_failure_status_at(&self, key: &str, now: Instant, status: Option<u16>) {
        let mut states = self.states.write().unwrap_or_else(|e| e.into_inner());
        let st = states.entry(key.to_string()).or_insert_with(CircuitState::new);
        st.consecutive_failures = st.consecutive_failures.saturating_add(1);
        let (base, cap) = if status == Some(429) {
            (COOLDOWN_RATE_LIMIT_BASE, COOLDOWN_RATE_LIMIT_MAX)
        } else {
            (COOLDOWN_BASE, COOLDOWN_MAX)
        };
        // 指数退避：base * 2^(n-1)，封顶 cap
        let n = st.consecutive_failures;
        let cooldown = if n <= 1 {
            base
        } else {
            let exp = n - 1;
            base.saturating_mul(1u32 << exp.min(10) as u32).min(cap)
        };
        // 连续失败 ≥ 6 次（指数退避早已顶到 cap）说明这个节点不是"忙一下"，而是当天没额度/被地区锁，
        // 30 分钟一探等于一天锤 48 次。拉到 6 小时再试一次，明显降低无谓 429。
        // shortcut: 6 小时是经验值，若遇到"节点整段时间性抖动"再改成按上次成功时间推算。
        let cooldown = if n >= 6 {
            cooldown.max(COOLDOWN_HARD_BLOCK)
        } else {
            cooldown
        };
        st.cooldown_until = Some(now + cooldown);
        // 失败不清健康缓存（健康缓存过期自然失效，不因单次失败清空）
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(secs: u64) -> Instant {
        // 基准：UNIX 纪元 + secs（仅供单测相对时间计算）
        Instant::now() + Duration::from_secs(secs)
    }

    #[test]
    fn fresh_breaker_allows_all() {
        let cb = CircuitBreaker::new();
        assert!(cb.allow_at("ovh-model", t(0)));
        assert!(!cb.is_healthy_at("ovh-model", t(0)));
    }

    #[test]
    fn success_marks_healthy_and_clears_cooldown() {
        let cb = CircuitBreaker::new();
        cb.record_failure_at("k", t(0));
        assert!(!cb.allow_at("k", t(10)), "失败后 10s 仍在冷宫（10min 冷宫）");

        cb.record_success_at("k", t(60));
        assert!(cb.allow_at("k", t(61)));
        assert!(cb.is_healthy_at("k", t(61)));
        // 6h 后健康缓存过期
        assert!(cb.is_healthy_at("k", t(60) + HEALTHY_TTL - Duration::from_secs(1)));
        assert!(!cb.is_healthy_at("k", t(60) + HEALTHY_TTL + Duration::from_secs(1)));
    }

    #[test]
    fn failure_cooldown_base_10min() {
        let cb = CircuitBreaker::new();
        cb.record_failure_at("k", t(0));
        // 9min59s 仍在冷宫，10min 后放行
        assert!(!cb.allow_at("k", t(0) + Duration::from_secs(9 * 60 + 59)));
        assert!(cb.allow_at("k", t(0) + Duration::from_secs(10 * 60)));
        assert!(!cb.is_healthy_at("k", t(0) + Duration::from_secs(10 * 60)));
    }

    #[test]
    fn rate_limited_cools_30s_then_exponential_backoff() {
        let cb = CircuitBreaker::new();
        // 第 1 次 429 → 30s 短冷却（先让位给下一个免费节点）
        cb.record_failure_status_at("k", t(0), Some(429));
        assert!(!cb.allow_at("k", t(29)), "429 应冷却 30 秒");
        assert!(cb.allow_at("k", t(30)));
        // 第 2 次 429 → 60s
        cb.record_failure_status_at("k", t(30), Some(429));
        assert!(!cb.allow_at("k", t(89)));
        assert!(cb.allow_at("k", t(90)));
        // 第 3 次 429 → 120s
        cb.record_failure_status_at("k", t(90), Some(429));
        assert!(!cb.allow_at("k", t(209)));
        assert!(cb.allow_at("k", t(210)));
    }

    #[test]
    fn server_error_keeps_10min_base() {
        let cb = CircuitBreaker::new();
        cb.record_failure_status_at("k", t(0), Some(503));
        assert!(!cb.allow_at("k", t(9 * 60)), "5xx 不应套用 429 的 30s 短冷却");
        assert!(cb.allow_at("k", t(10 * 60)));
    }

    #[test]
    fn exponential_backoff_on_consecutive_failures() {
        let cb = CircuitBreaker::new();
        // 第 1 次失败（t=0）→ 冷宫 10min → 到 t=10min
        cb.record_failure_at("k", t(0));
        assert!(!cb.allow_at("k", t(0) + Duration::from_secs(9 * 60)));
        assert!(cb.allow_at("k", t(0) + Duration::from_secs(10 * 60)));
        // 第 2 次失败（t=11min，冷宫已过）→ 连续 2 次 → 20min → 到 t=31min
        cb.record_failure_at("k", t(0) + Duration::from_secs(11 * 60));
        assert!(!cb.allow_at("k", t(0) + Duration::from_secs(30 * 60)));
        assert!(cb.allow_at("k", t(0) + Duration::from_secs(32 * 60)));
        // 第 3 次失败（t=33min，冷宫已过）→ 连续 3 次 → 40min → 到 t=73min
        cb.record_failure_at("k", t(0) + Duration::from_secs(33 * 60));
        assert!(!cb.allow_at("k", t(0) + Duration::from_secs(72 * 60)));
        assert!(cb.allow_at("k", t(0) + Duration::from_secs(74 * 60)));
    }

    #[test]
    fn cooldown_caps_at_1h_until_hard_block() {
        let cb = CircuitBreaker::new();
        let mut start = t(0);
        // 前 5 次：仍按指数退避封顶 1h
        for i in 1..=5 {
            cb.record_failure_at("k", start);
            let cooldown = match cb.states.read().unwrap_or_else(|e| e.into_inner()).get("k").unwrap().cooldown_until {
                Some(t) => t - start,
                None => Duration::from_secs(0),
            };
            assert!(
                cooldown <= COOLDOWN_MAX,
                "第 {i} 次失败冷宫 {cooldown:?} 应封顶 1h"
            );
            start += Duration::from_secs(2 * 60 * 60); // 跳过冷宫再失败
        }
        // 第 6 次：连续失败达硬阈值 → 长冷宫 6h（免费池当天没额度的节点不该每 30 分钟被锤）
        cb.record_failure_at("k", start);
        let cooldown = match cb.states.read().unwrap_or_else(|e| e.into_inner()).get("k").unwrap().cooldown_until {
            Some(t) => t - start,
            None => Duration::from_secs(0),
        };
        assert_eq!(cooldown, COOLDOWN_HARD_BLOCK);
    }

    #[test]
    fn hard_block_is_immediate_six_hours() {
        // 免费额度耗尽 / 地区封锁：第一次命中就 6 小时，不等连续失败爬坡
        let cb = CircuitBreaker::new();
        cb.record_hard_block("dead");
        let start = Instant::now();
        assert!(!cb.allow_at("dead", start), "记完应当直接处于冷宫");
        let left = cb.states.read().unwrap_or_else(|e| e.into_inner()).get("dead").unwrap().cooldown_until.unwrap() - start;
        assert!(
            left >= COOLDOWN_HARD_BLOCK - Duration::from_secs(2),
            "硬冷宫应约 6 小时，实际 {left:?}"
        );
        // 后续普通失败仍落在硬冷宫档，不回落
        cb.record_failure_status_at("dead", start, Some(429));
        let left = cb.states.read().unwrap_or_else(|e| e.into_inner()).get("dead").unwrap().cooldown_until.unwrap() - start;
        assert!(left >= COOLDOWN_HARD_BLOCK - Duration::from_secs(2), "不应回落到 30s 档");
    }

    #[test]
    fn success_resets_consecutive_failures() {
        let cb = CircuitBreaker::new();
        cb.record_failure_at("k", t(0));
        cb.record_failure_at("k", t(0) + Duration::from_secs(11 * 60));
        cb.record_success_at("k", t(0) + Duration::from_secs(31 * 60));
        // 连续失败清零 → 下次失败回到基础 10min
        cb.record_failure_at("k", t(0) + Duration::from_secs(32 * 60));
        assert!(!cb.allow_at("k", t(0) + Duration::from_secs(41 * 60)));
        assert!(cb.allow_at("k", t(0) + Duration::from_secs(42 * 60)));
    }
}
