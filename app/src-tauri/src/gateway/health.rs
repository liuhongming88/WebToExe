//! 渠道健康度状态池 —— Rust 原生调度核心（取代外部 FreeLLMAPI 服务）。
//!
//! 刘总拍板：**不引入外部 FreeLLMAPI，把核心调度能力 Rust 原生植入内置网关**，
//! 保持安装包极简（零新增依赖）。本模块负责「健康度打分路由」：
//!
//! - 每渠道维护 **EMA 延迟** + **成功/失败计数** + **降级冷却**。
//! - 路由按 `score` 降序：**成功率 100% 优先**，同层内 **延迟低者优先**（用户要求）。
//! - 请求返回 **5xx 或 429**（以及连接层失败）→ 标记 `Degraded`，冷却 **5 分钟**；
//!   冷却期内 score = `-inf`，排到最后（不硬删，冷却后半开探测自然恢复）。
//!
//! 与既有 `circuit.rs` 的分工：
//! - `circuit`（熔断）：二元「通/断」+ 指数退避冷宫，是**安全阀**；
//! - `health`（本模块）：连续打分排序，是**择优器**；
//! 二者叠加：先按 health 排序，再受 circuit 放行约束。
//!
//! 存储：内存态 + **冷却墙钟落盘**（`%APPDATA%/WebToExeLhm/quota/health_cooldown.json`）。
//! 重启后仍记得 429/402 冷却剩余秒数，避免「杀进程洗冷却」绕过巡航调度。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// 5xx / 连接失败触发的降级冷却时长（用户要求 5 分钟）。
pub const DEGRADE_COOLDOWN: Duration = Duration::from_secs(5 * 60);
/// 429 限流的短冷却：先冷却 30 秒，自动切到下一个免费节点；连续 429 由熔断层继续指数退避。
pub const DEGRADE_RATE_LIMIT: Duration = Duration::from_secs(30);
/// 402 / 响应体额度错误的长冷却：欠费不会 5 分钟自愈，冷却 30 分钟避免反复锤死节点。
pub const COOLDOWN_LONG: Duration = Duration::from_secs(30 * 60);
/// 延迟 EMA 平滑系数（越大越跟随新采样）。
const LATENCY_EMA_ALPHA: f64 = 0.4;
/// 延迟惩罚上限（ms），防止极慢渠道分数无限负。
const LATENCY_CAP_MS: f64 = 8000.0;
/// 从未请求过的渠道给「中性偏上」分（未知不代表坏，但略低于已验证 100% 的满分）。
const UNKNOWN_SCORE: f64 = 1000.0;
/// 100% 成功率层的基线分（严格高于任何非 100% 渠道，满足「成功率 100% 优先」）。
const FULL_RATE_BASE: f64 = 2000.0;

/// 单渠道健康统计。
#[derive(Debug, Clone, Default)]
pub struct ProviderStats {
    /// 延迟指数移动平均（ms）。
    pub latency_ms_ema: f64,
    /// 成功次数。
    pub success: u64,
    /// 总次数（成功 + 失败）。
    pub total: u64,
    /// 降级到期时刻（None = 未降级）。
    pub degraded_until: Option<Instant>,
    /// 最近一次失败原因（人类可读，供看板展示）。
    pub last_error: Option<String>,
    /// 最近一次更新时间。
    pub last_update: Option<Instant>,
}

impl ProviderStats {
    /// 当前时刻是否处于降级冷却。
    pub fn degraded(&self, now: Instant) -> bool {
        self.degraded_until.map(|t| now < t).unwrap_or(false)
    }

    /// 成功率（从未请求 = 1.0 中性）。
    pub fn success_rate(&self) -> f64 {
        if self.total == 0 {
            1.0
        } else {
            self.success as f64 / self.total as f64
        }
    }

    /// 健康度评分（越高越优先）。
    ///
    /// 分层设计，严格满足用户「成功率 100% 优先，其次延迟低」：
    /// - 降级中 → `-inf`（排最后）；
    /// - 成功率 == 100% → `2000 - 延迟惩罚`（任何延迟都优于非满分渠道）；
    /// - 其余 → `成功率*1000 - 延迟惩罚`（最高不超过 1000）。
    /// 延迟惩罚 = min(latency_ms_ema, 8000) / 10，封顶 800 分。
    pub fn score(&self, now: Instant) -> f64 {
        if self.degraded(now) {
            return f64::NEG_INFINITY;
        }
        let rate = self.success_rate();
        let lat_pen = self.latency_ms_ema.min(LATENCY_CAP_MS) / 10.0;
        if rate >= 0.9999 {
            FULL_RATE_BASE - lat_pen
        } else {
            rate * 1000.0 - lat_pen
        }
    }

    /// 更新延迟 EMA（`total` 必须已 +1，`total<=1` 视为首采样直接赋值）。
    fn update_latency(&mut self, latency_ms: u64) {
        let v = latency_ms as f64;
        if self.total <= 1 || self.latency_ms_ema <= 0.0 {
            self.latency_ms_ema = v;
        } else {
            self.latency_ms_ema = self.latency_ms_ema * (1.0 - LATENCY_EMA_ALPHA) + v * LATENCY_EMA_ALPHA;
        }
    }
}

/// 供前端「算力健康度」页读取的渠道快照。
#[derive(Debug, Clone, Serialize)]
pub struct HealthSnapshot {
    pub id: String,
    pub name: String,
    pub source: String,
    /// 是否来自「极客保险箱」的用户私有渠道（true）或系统内置免费池（false）。
    pub private: bool,
    /// 私有渠道 id，供调度台齿轮跳回保险箱定位；内置节点为 null。
    pub channel_id: Option<String>,
    /// 健康度评分（-inf 表示降级，JSON 序列化为 null 由前端处理）。
    pub score: f64,
    pub success_rate: f64,
    pub latency_ms: u64,
    pub success: u64,
    pub total: u64,
    /// 状态：healthy / degraded / unknown。
    pub state: String,
    /// 降级剩余秒数（0 = 未降级）。
    pub degraded_secs_left: u64,
    pub last_error: Option<String>,
    /// 所在渠道今日已用 Token（厂商级预算，同渠道内各模型共用）。
    pub budget_used: u64,
    /// 所在渠道今日 Token 限额（0 = 不限，私有渠道默认不限）。
    pub budget_limit: u64,
    /// 今日预算是否已用尽（用尽后 auto 会跳过该渠道）。
    pub budget_exhausted: bool,
    /// 工具调用能力探测结论：Some(true) 会吐 tool_calls / Some(false) 哑巴 / None 未探或缓存过期。
    pub tool_support: Option<bool>,
    /// 距上次工具能力探测多少秒（None = 从没探过）。
    pub tool_checked_secs_ago: Option<u64>,
}

/// 健康度状态池（共享到每个请求；内部 Mutex 保护状态表）。
#[derive(Debug, Default)]
pub struct ProviderHealthPool {
    states: Mutex<HashMap<String, ProviderStats>>,
}

/// 冷却落盘条目（墙钟毫秒，可跨进程）。
#[derive(Debug, Clone, Serialize, Deserialize)]
struct CooldownSnap {
    until_ms: u64,
    #[serde(default)]
    last_error: Option<String>,
    #[serde(default)]
    success: u64,
    #[serde(default)]
    total: u64,
    #[serde(default)]
    latency_ms_ema: f64,
}

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn cooldown_path() -> std::path::PathBuf {
    crate::toolchain::manager::app_data_root()
        .join("quota")
        .join("health_cooldown.json")
}

impl ProviderHealthPool {
    /// 新建空池并从磁盘恢复未过期冷却。
    pub fn new() -> Self {
        let pool = ProviderHealthPool {
            states: Mutex::new(HashMap::new()),
        };
        pool.load_cooldowns();
        pool
    }

    /// 从落盘恢复：把 `until_ms` 换成进程内 `Instant` 剩余时长。
    fn load_cooldowns(&self) {
        let Ok(raw) = std::fs::read_to_string(cooldown_path()) else {
            return;
        };
        #[derive(Deserialize)]
        struct File {
            channels: HashMap<String, CooldownSnap>,
        }
        let Ok(file) = serde_json::from_str::<File>(&raw) else {
            return;
        };
        let now_ms = unix_ms();
        let now = Instant::now();
        let mut states = self.states.lock().unwrap();
        for (id, snap) in file.channels {
            if snap.until_ms <= now_ms {
                continue;
            }
            let left = Duration::from_millis(snap.until_ms - now_ms);
            let s = states.entry(id).or_default();
            s.degraded_until = Some(now + left);
            s.last_error = snap.last_error;
            s.success = snap.success;
            s.total = snap.total.max(snap.success);
            if snap.latency_ms_ema > 0.0 {
                s.latency_ms_ema = snap.latency_ms_ema;
            }
            s.last_update = Some(now);
        }
    }

    /// 把仍在冷却中的渠道刷到磁盘（成功清冷却也会重写，保证重启后不再误伤）。
    fn persist_cooldowns(&self) {
        let now = Instant::now();
        let now_ms = unix_ms();
        let states = self.states.lock().unwrap();
        let mut channels = HashMap::new();
        for (id, s) in states.iter() {
            let Some(until) = s.degraded_until else {
                continue;
            };
            let left = until.saturating_duration_since(now);
            if left.is_zero() {
                continue;
            }
            channels.insert(
                id.clone(),
                CooldownSnap {
                    until_ms: now_ms + left.as_millis() as u64,
                    last_error: s.last_error.clone(),
                    success: s.success,
                    total: s.total,
                    latency_ms_ema: s.latency_ms_ema,
                },
            );
        }
        drop(states);
        #[derive(Serialize)]
        struct File {
            saved_at_ms: u64,
            channels: HashMap<String, CooldownSnap>,
        }
        let file = File {
            saved_at_ms: now_ms,
            channels,
        };
        let Ok(json) = serde_json::to_string_pretty(&file) else {
            return;
        };
        let path = cooldown_path();
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, json).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }

    /// 该渠道当前评分（未知渠道返回中性分）。
    pub fn score(&self, key: &str) -> f64 {
        self.score_at(key, Instant::now())
    }

    fn score_at(&self, key: &str, now: Instant) -> f64 {
        let states = self.states.lock().unwrap();
        states
            .get(key)
            .map(|s| s.score(now))
            .unwrap_or(UNKNOWN_SCORE)
    }

    /// 该渠道是否可用（未降级）。
    pub fn is_available(&self, key: &str) -> bool {
        self.is_available_at(key, Instant::now())
    }

    fn is_available_at(&self, key: &str, now: Instant) -> bool {
        let states = self.states.lock().unwrap();
        !states.get(key).map(|s| s.degraded(now)).unwrap_or(false)
    }

    /// 一次性取全部已知渠道评分快照（避免排序时反复加锁）。
    pub fn ranks(&self) -> HashMap<String, f64> {
        let now = Instant::now();
        let states = self.states.lock().unwrap();
        states
            .iter()
            .map(|(k, s)| (k.clone(), s.score(now)))
            .collect()
    }

    /// 记录一次成功：清降级 + 成功计数 + 更新延迟 EMA。
    pub fn note_success(&self, key: &str, latency_ms: u64) {
        let now = Instant::now();
        {
            let mut states = self.states.lock().unwrap();
            let s = states.entry(key.to_string()).or_default();
            s.total = s.total.saturating_add(1);
            s.success = s.success.saturating_add(1);
            s.degraded_until = None;
            s.last_error = None;
            s.last_update = Some(now);
            s.update_latency(latency_ms);
        }
        self.persist_cooldowns();
    }

    /// 记录一次失败：失败计数 + 更新延迟；命中 5xx/429/连接失败 → 降级 5 分钟。
    ///
    /// `status = None` 表示连接层失败（DNS/超时/TLS 握手），同样降级以保护免费池与 IP。
    pub fn note_failure(&self, key: &str, status: Option<u16>, latency_ms: u64, err: &str) {
        let now = Instant::now();
        {
            let mut states = self.states.lock().unwrap();
            let s = states.entry(key.to_string()).or_default();
            s.total = s.total.saturating_add(1);
            s.last_error = Some(err.to_string());
            s.last_update = Some(now);
            s.update_latency(latency_ms);
            // V9.0 巡航引擎：402（欠费）/ 408（超时）也纳入冷却；402 走长冷却（欠费不会 5 分钟自愈）。
            let trigger = match status {
                Some(c) => c >= 500 || c == 429 || c == 402 || c == 408,
                None => true,
            };
            let cooldown = match status {
                Some(402) => COOLDOWN_LONG,
                // 429：先冷却 30 秒让位给其它免费节点（不是判死刑，也不允许反复锤同一条上游）
                Some(429) => DEGRADE_RATE_LIMIT,
                _ => DEGRADE_COOLDOWN,
            };
            if trigger {
                s.degraded_until = Some(now + cooldown);
            }
        }
        self.persist_cooldowns();
    }

    /// 响应体额度错误（HTTP 200 但 body 喊欠费/余额不足）→ 长冷却，同 402 处置。
    /// 用于兜底那些返回 200 却在 SSE 首帧里塞 `insufficient_quota` 的免费代理。
    pub fn note_quota_error(&self, key: &str, latency_ms: u64, err: &str) {
        let now = Instant::now();
        {
            let mut states = self.states.lock().unwrap();
            let s = states.entry(key.to_string()).or_default();
            s.total = s.total.saturating_add(1);
            s.last_error = Some(err.to_string());
            s.last_update = Some(now);
            s.update_latency(latency_ms);
            s.degraded_until = Some(now + COOLDOWN_LONG);
        }
        self.persist_cooldowns();
    }

    /// 探测超时（调用方预算切片导致的主动放弃）→ 只做 30 秒短降级。
    /// 这类超时不是上游故障，若按 5 分钟降级会在一次运行里把整池锁死，
    /// 后续请求全部被误判为「不可用」。
    pub fn note_probe_timeout(&self, key: &str, latency_ms: u64, err: &str) {
        let now = Instant::now();
        {
            let mut states = self.states.lock().unwrap();
            let s = states.entry(key.to_string()).or_default();
            s.total = s.total.saturating_add(1);
            s.last_error = Some(err.to_string());
            s.last_update = Some(now);
            s.update_latency(latency_ms);
            s.degraded_until = Some(now + DEGRADE_RATE_LIMIT);
        }
        self.persist_cooldowns();
    }

    /// 全量渠道快照（结合 catalog：展示每个免费渠道的通断状态，含从未请求的）。
    /// `budget`：厂商级每日 Token 预算账本，用于给每行附带额度水位（None = 不展示）。
    pub fn snapshot_all(&self, budget: Option<&super::budget::BudgetLedger>) -> Vec<HealthSnapshot> {
        let now = Instant::now();
        let states = self.states.lock().unwrap();
        super::catalog::pool()
            .iter()
            .map(|e| {
                let st = states.get(&e.id);
                let (score, rate, lat, succ, total, state, left, err) = match st {
                    Some(s) => {
                        let left = s
                            .degraded_until
                            .and_then(|t| t.checked_duration_since(now))
                            .map(|d| d.as_secs())
                            .unwrap_or(0);
                        let state = if s.degraded(now) {
                            "degraded"
                        } else if s.total == 0 {
                            "unknown"
                        } else {
                            "healthy"
                        };
                        (
                            s.score(now),
                            s.success_rate(),
                            s.latency_ms_ema.round() as u64,
                            s.success,
                            s.total,
                            state,
                            left,
                            s.last_error.clone(),
                        )
                    }
                    None => (UNKNOWN_SCORE, 1.0, 0, 0, 0, "unknown", 0, None),
                };
                // 厂商级预算：同渠道（source / channel_id）各模型共用一个额度池
                let budget_key = super::budget::budget_key(&e.source, e.channel_id.as_deref());
                let (budget_used, budget_limit) = budget
                    .map(|b| b.usage(&budget_key))
                    .unwrap_or((0, 0));
                // 工具能力（Tool Calling 兼容性）：全局探活池未注册或未探过 → (None, None)
                let (tool_support, tool_checked_secs_ago) = super::toolprobe::global()
                    .map(|p| p.snapshot_support(&e.id))
                    .unwrap_or((None, None));
                HealthSnapshot {
                    id: e.id.clone(),
                    name: e.name.clone(),
                    source: e.source.clone(),
                    private: e.channel_id.is_some(),
                    channel_id: e.channel_id.clone(),
                    score,
                    success_rate: rate,
                    latency_ms: lat,
                    success: succ,
                    total,
                    state: state.to_string(),
                    degraded_secs_left: left,
                    last_error: err,
                    budget_used,
                    budget_limit,
                    budget_exhausted: budget_limit > 0 && budget_used >= budget_limit,
                    // 工具能力：读 toolprobe 全局池（未注册 / 未探过 → None，不误杀）
                    tool_support,
                    tool_checked_secs_ago,
                }
            })
            .collect()
    }
}

// ---------------------------------------------------------------------------
// 全局注册（供 Tauri IPC 读后端健康度；与 ws::register_global 同模式）。
// ---------------------------------------------------------------------------
static GLOBAL: OnceLock<Arc<ProviderHealthPool>> = OnceLock::new();

/// 网关启动时注册全局句柄（多次调用幂等，仅首次生效）。
pub fn register_global(pool: Arc<ProviderHealthPool>) {
    let _ = GLOBAL.set(pool);
}

/// 读取全局健康度池（未注册返回 None）。
pub fn global() -> Option<&'static Arc<ProviderHealthPool>> {
    GLOBAL.get()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(base: Instant, secs: u64) -> Instant {
        base + Duration::from_secs(secs)
    }

    #[test]
    fn success_rate_and_score_100pct_priority() {
        let base = Instant::now();
        // 100% 成功率但慢（3000ms）
        let mut a = ProviderStats::default();
        a.total = 4;
        a.success = 4;
        a.latency_ms_ema = 3000.0;
        // 90% 成功率但快（100ms）
        let mut b = ProviderStats::default();
        b.total = 10;
        b.success = 9;
        b.latency_ms_ema = 100.0;
        // 用户要求「成功率 100% 优先」→ a 必须高于 b
        assert!(
            a.score(base) > b.score(base),
            "100%成功率(慢) 应优先于 90%成功率(快)：a={} b={}",
            a.score(base),
            b.score(base)
        );
    }

    #[test]
    fn same_rate_lower_latency_wins() {
        let base = Instant::now();
        let mut fast = ProviderStats::default();
        fast.total = 5;
        fast.success = 5;
        fast.latency_ms_ema = 200.0;
        let mut slow = ProviderStats::default();
        slow.total = 5;
        slow.success = 5;
        slow.latency_ms_ema = 4000.0;
        assert!(fast.score(base) > slow.score(base), "同成功率下延迟低者优先");
    }

    #[test]
    fn failure_5xx_degrades_5min() {
        let pool = ProviderHealthPool::new();
        pool.note_failure("ovh-x", Some(503), 120, "boom");
        assert!(!pool.is_available("ovh-x"), "5xx 应降级");
        // 4分59秒仍在降级
        assert!(pool.score("ovh-x").is_infinite() && pool.score("ovh-x").is_sign_negative());
    }

    #[test]
    fn failure_429_degrades() {
        let pool = ProviderHealthPool::new();
        pool.note_failure("kilo-x", Some(429), 80, "rate limited");
        assert!(!pool.is_available("kilo-x"), "429 应降级");
    }

    #[test]
    fn failure_400_does_not_degrade() {
        let pool = ProviderHealthPool::new();
        pool.note_failure("ovh-y", Some(400), 50, "bad request");
        assert!(pool.is_available("ovh-y"), "4xx(非429) 不应降级");
    }

    #[test]
    fn failure_402_degrades_long_cruise() {
        // V9.0 巡航引擎：402（欠费）必须立即冷却，否则会被反复重试锤死
        let pool = ProviderHealthPool::new();
        pool.note_failure("openrouter-x", Some(402), 60, "insufficient_quota");
        assert!(!pool.is_available("openrouter-x"), "402 应降级冷却");
    }

    #[test]
    fn quota_error_in_body_degrades_long() {
        // 200 但响应体喊欠费 → note_quota_error 长冷却
        let pool = ProviderHealthPool::new();
        pool.note_quota_error("disc-x", 90, "data: {\"error\":{\"code\":\"insufficient_quota\"}}");
        assert!(!pool.is_available("disc-x"), "响应体额度错误应降级");
    }

    #[test]
    fn success_recovers_from_degrade() {
        let pool = ProviderHealthPool::new();
        pool.note_failure("ovh-z", Some(500), 100, "err");
        assert!(!pool.is_available("ovh-z"));
        pool.note_success("ovh-z", 150);
        assert!(pool.is_available("ovh-z"), "成功一次应清除降级");
        assert!(pool.score("ovh-z") > 0.0);
    }

    #[test]
    fn unknown_channel_neutral() {
        let pool = ProviderHealthPool::new();
        assert!(pool.is_available("never-touched"));
        assert_eq!(pool.score("never-touched"), UNKNOWN_SCORE);
    }

    #[test]
    fn degrades_expire_after_cooldown() {
        let base = Instant::now();
        let mut s = ProviderStats::default();
        s.degraded_until = Some(at(base, 300));
        assert!(s.degraded(at(base, 299)));
        assert!(!s.degraded(at(base, 300)), "5 分钟后降级自动失效（半开探测）");
    }

    #[test]
    fn latency_ema_smooths() {
        let pool = ProviderHealthPool::new();
        pool.note_success("k", 1000);
        assert_eq!(pool.states.lock().unwrap().get("k").unwrap().latency_ms_ema, 1000.0);
        pool.note_success("k", 2000);
        // EMA: 1000*0.6 + 2000*0.4 = 1400
        let ema = pool.states.lock().unwrap().get("k").unwrap().latency_ms_ema;
        assert!((ema - 1400.0).abs() < 1.0, "EMA 平滑计算，得到 {ema}");
    }

    #[test]
    fn ranks_snapshot_contains_all() {
        let pool = ProviderHealthPool::new();
        pool.note_success("some-id", 100);
        let ranks = pool.ranks();
        assert_eq!(ranks.get("some-id").copied(), Some(FULL_RATE_BASE - 10.0)); // 100% 层, 100ms/10=10
        let snap = pool.snapshot_all(None);
        assert!(!snap.is_empty(), "快照应覆盖 catalog 全量渠道");
        // 附带预算账本时，每行应带出额度水位（内置 ovh 默认有上限）
        let ledger = crate::gateway::budget::BudgetLedger::new();
        let with_budget = pool.snapshot_all(Some(&ledger));
        let free = with_budget
            .iter()
            .find(|s| s.source == "pollinations")
            .expect("应存在 pollinations 内置渠道");
        assert!(free.budget_limit > 0, "内置免费渠道应带默认日预算");
        assert!(!free.budget_exhausted);
    }
}
