//! V9.0 免费算力巡航引擎（Free-Compute Cruise Engine）
//!
//! 刘总定调：平台终极核心竞争力是「免费」。把零散的福利模块重构成一个能
//! 自动找、自动领、自动轮询的统一引擎。本模块是引擎的「调度大脑 + 状态账本」：
//!
//! 1. **失败分类器** `classify`：统一判定 402/429/5xx/连接失败/**响应体额度错误**
//!    → 冷却；400/401/403/404 → 不重试也不惩罚节点。根治「欠费节点被反复重试」。
//! 2. **事件流** `CruiseLog`：环形缓冲最近 N 条「冷却/切换/搜寻/领取/全灭」事件，
//!    供极客控制台实时展示，绝不把底层错误抛给用户。
//! 3. **每日统计** `CruiseStats`：今日新池子数、已领额度(元)、切换次数、冷却次数，
//!    落盘 `cruise_stats.json`，跨天自动清零。
//! 4. **全网雷达** `run_radar_scan`：定时搜 GitHub / Gitee 的 free-api / llm-proxy，
//!    解析 README 提取 BaseURL + Key，探活后落盘 `discovered_pools.json` 并热重载进
//!    模型池（`catalog`），让免费池永远有新鲜血液。
//! 5. **后台巡航** `spawn_cruise`：网关启动后拉起 12h 雷达扫描 + 6h 免费模型目录同步
//!    + 3min 冷却节点复探。
//!
//! 设计原则：零新增依赖（复用 reqwest/tokio/serde/regex/uuid），所有网络调用包硬超时，
//! 失败一律静默降级，绝不 panic、绝不影响主请求链路。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

// ---------------------------------------------------------------------------
// 1. 失败分类器
// ---------------------------------------------------------------------------

/// 失败处置分类（驱动健康度冷却 + 事件记录）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureKind {
    /// 应冷却：402/429/5xx/连接失败/响应体额度错误。
    /// `long=true`（额度耗尽话术 / 地区封锁 / 402 / 响应体额度错误）
    /// → 网关侧按「长时间不会自愈」处置，直接 6 小时硬冷宫并退出常规轮询；
    /// 其余 → 短冷却（429 30 秒起，其它 5 分钟起），连续失败再逐级抬高。
    Cooldown { long: bool },
    /// 不应重试也不应惩罚：400/401/403/404 —— 配置或请求问题，重试同节点无意义，
    /// 但不惩罚节点（避免一个坏请求把好节点打进冷宫）。
    NoRetry,
    /// 其他瞬时错误：记失败计数但不冷却，留待半开探测自然恢复。
    Transient,
}

/// 额度耗尽相关短语（HTTP 状态之外的兜底：部分免费代理返回 200 但 body 是错误帧）。
const QUOTA_PHRASES: &[&str] = &[
    "insufficient_quota",
    "payment_required",
    "billing",
    "quota_exceeded",
    "余额不足",
    "额度已用完",
    "额度用尽",
    "欠费",
    "your credits are exhausted",
    "credit balance is too low",
    // V9.4 免费池真实话术（上游实测）：这类"免费额度用完"不是 30 秒能自愈的突发限流，
    // 之前只按 429 处理 → 30 秒后又去锤同一个死节点，正是"老是 429"的根因。
    "free usage limit reached",
    "usage limit reached",
    "free usage limit",
    "limit reached",
    "daily limit",
    "monthly limit",
];

/// 地区封锁话术：模型在本国不开放（通常回 403）。与额度同为「长时间不可用」，
/// 区别只是原因不是欠费，处置一致：长冷却 + 退出常规轮询。
const REGION_PHRASES: &[&str] = &[
    "not available in your country",
    "not available in your region",
    "country is not supported",
    "region is not supported",
    "unsupported country",
];

/// 响应体是否为额度/计费错误（200 包 error 帧的兜底检测）。
pub fn looks_like_quota_error(text: &str) -> bool {
    let low = text.to_ascii_lowercase();
    QUOTA_PHRASES.iter().any(|p| low.contains(p))
}

/// 响应体是否为地区封锁（不是欠费，也不是瞬时故障）。
pub fn looks_like_region_block(text: &str) -> bool {
    let low = text.to_ascii_lowercase();
    REGION_PHRASES.iter().any(|p| low.contains(p))
}

/// 统一失败分类。`status=None` 表示连接层失败（DNS/超时/TLS）。
pub fn classify(status: Option<u16>, body_or_msg: &str) -> FailureKind {
    // 额度耗尽 / 地区封锁优先于状态码：哪怕回的是 429 或 403，只要话术命中就按长冷却处置。
    if looks_like_quota_error(body_or_msg) || looks_like_region_block(body_or_msg) {
        return FailureKind::Cooldown { long: true };
    }
    match status {
        None => FailureKind::Cooldown { long: false }, // 连接层失败
        Some(402) => FailureKind::Cooldown { long: true },
        Some(429) | Some(408) => FailureKind::Cooldown { long: false },
        Some(c) if c >= 500 => FailureKind::Cooldown { long: false },
        Some(400) | Some(401) | Some(403) | Some(404) | Some(422) => FailureKind::NoRetry,
        Some(_) => FailureKind::Transient,
    }
}

// ---------------------------------------------------------------------------
// 2. README 解析（纯函数，可单测）
// ---------------------------------------------------------------------------

/// 从 README 文本提取 OpenAI 兼容 BaseURL（命中 `/v1` 或显式 base_url 声明）。
pub fn parse_endpoints(readme: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    // 显式 base_url / baseUrl / BASE_URL 声明
    for cap in regex::Regex::new(r#"(?i)(?:base[_-]?url|api[_-]?base|endpoint)\s*[:=]\s*["']([^"']+)["']"#)
        .unwrap()
        .captures_iter(readme)
    {
        if let Some(m) = cap.get(1) {
            push_endpoint(&mut out, m.as_str());
        }
    }
    // 裸 URL：含 /v1 的 http(s) 地址（取到空白/引号/括号为止）
    for cap in regex::Regex::new(r#"https?://[^\s"'<>)]*"#).unwrap().find_iter(readme) {
        let u = cap.as_str();
        if u.contains("/v1") {
            push_endpoint(&mut out, u);
        }
    }
    out
}

fn push_endpoint(out: &mut Vec<String>, raw: &str) {
    let u = raw.trim().trim_end_matches(|c: char| c == ',' || c == ';' || c == '.');
    if u.len() < 8 || !u.starts_with("http") {
        return;
    }
    if !out.iter().any(|x| x == u) {
        out.push(u.to_string());
    }
}

/// 从 README 提取疑似 API Key（带明确前缀，避免误抓随机长串）。
pub fn parse_api_key(readme: &str) -> Option<String> {
    let re = regex::Regex::new(
        r#"(?i)(?:api[_-]?key|sk|token|secret|bearer)\s*[:=]\s*["']?([A-Za-z0-9_\-]{16,})["']?"#,
    )
    .unwrap();
    re.captures(readme).and_then(|c| c.get(1)).map(|m| m.as_str().to_string())
}

/// 把 README 提到的根地址规整成「chat/completions」完整端点。
pub fn normalize_chat_endpoint(base: &str) -> String {
    let b = base.trim().trim_end_matches('/');
    if b.ends_with("/chat/completions") {
        b.to_string()
    } else if b.ends_with("/v1") {
        format!("{b}/chat/completions")
    } else if b.contains("/v1/") {
        // 已是 /v1/something：替换尾部为 chat/completions
        let idx = b.find("/v1/").unwrap();
        format!("{}/v1/chat/completions", &b[..idx])
    } else {
        format!("{b}/v1/chat/completions")
    }
}

/// 从根地址推导 /v1/models 探活地址。
fn models_url(base: &str) -> String {
    let b = base.trim().trim_end_matches('/');
    if b.ends_with("/v1") {
        format!("{b}/models")
    } else if let Some(idx) = b.find("/v1/") {
        format!("{}/v1/models", &b[..idx])
    } else {
        format!("{b}/v1/models")
    }
}

// ---------------------------------------------------------------------------
// 3. 事件流（环形缓冲）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct CruiseEvent {
    pub ts: u64, // unix 秒
    pub kind: String, // cooled / switched / found / verified / claimed / exhausted / probed
    pub node: String,
    pub detail: String,
}

const EVENT_CAP: usize = 200;

#[derive(Debug, Default)]
struct CruiseLogInner {
    buf: VecDeque<CruiseEvent>,
}

#[derive(Debug, Default, Clone)]
pub struct CruiseLog {
    inner: Arc<Mutex<CruiseLogInner>>,
}

impl CruiseLog {
    pub fn new() -> Self {
        CruiseLog {
            inner: Arc::new(Mutex::new(CruiseLogInner::default())),
        }
    }
    pub fn push(&self, kind: &str, node: &str, detail: impl Into<String>) {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.buf.push_back(CruiseEvent {
            ts: now,
            kind: kind.to_string(),
            node: node.to_string(),
            detail: detail.into(),
        });
        if g.buf.len() > EVENT_CAP {
            g.buf.pop_front();
        }
    }
    pub fn recent(&self, limit: usize) -> Vec<CruiseEvent> {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.buf.iter().rev().take(limit).cloned().collect()
    }
}

// ---------------------------------------------------------------------------
// 4. 每日统计账本（持久化 + 跨天清零）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CruiseStats {
    pub date: String,
    pub pools_found: u64,
    pub pools_verified: u64,
    pub quota_claimed_yuan: f64,
    pub switchovers: u64,
    pub coolings: u64,
    pub claims_attempted: u64,
    pub claims_succeeded: u64,
    #[serde(default)]
    pub last_scan_at: String, // RFC3339-ish 或空
}

impl CruiseStats {
    fn rollover_if_needed(&mut self) {
        let today = crate::gateway::quota::today_key();
        if self.date != today {
            self.date = today;
            self.pools_found = 0;
            self.pools_verified = 0;
            self.quota_claimed_yuan = 0.0;
            self.switchovers = 0;
            self.coolings = 0;
            self.claims_attempted = 0;
            self.claims_succeeded = 0;
        }
    }
}

#[derive(Debug, Default)]
pub struct StatsLedger {
    stats: Mutex<CruiseStats>,
}

impl StatsLedger {
    pub fn new() -> Self {
        let mut s = load_stats().unwrap_or_default();
        s.rollover_if_needed();
        StatsLedger {
            stats: Mutex::new(s),
        }
    }
    pub fn snapshot(&self) -> CruiseStats {
        let mut g = self.stats.lock().unwrap_or_else(|e| e.into_inner());
        g.rollover_if_needed();
        g.clone()
    }
    pub fn add_found(&self, n: u64) {
        let mut g = self.stats.lock().unwrap_or_else(|e| e.into_inner());
        g.rollover_if_needed();
        g.pools_found = g.pools_found.saturating_add(n);
        save_stats(&g);
    }
    pub fn add_verified(&self, n: u64) {
        let mut g = self.stats.lock().unwrap_or_else(|e| e.into_inner());
        g.rollover_if_needed();
        g.pools_verified = g.pools_verified.saturating_add(n);
        save_stats(&g);
    }
    pub fn add_cooling(&self) {
        let mut g = self.stats.lock().unwrap_or_else(|e| e.into_inner());
        g.rollover_if_needed();
        g.coolings = g.coolings.saturating_add(1);
        save_stats(&g);
    }
    pub fn add_switchover(&self) {
        let mut g = self.stats.lock().unwrap_or_else(|e| e.into_inner());
        g.rollover_if_needed();
        g.switchovers = g.switchovers.saturating_add(1);
        save_stats(&g);
    }
    pub fn add_claimed(&self, yuan: f64) {
        let mut g = self.stats.lock().unwrap_or_else(|e| e.into_inner());
        g.rollover_if_needed();
        g.quota_claimed_yuan += yuan;
        g.claims_succeeded = g.claims_succeeded.saturating_add(1);
        save_stats(&g);
    }
    /// 记一次领取尝试（无论页面是否回传成功，先计入尝试数，便于控制台看真实转化）。
    pub fn add_claim_attempt(&self) {
        let mut g = self.stats.lock().unwrap_or_else(|e| e.into_inner());
        g.rollover_if_needed();
        g.claims_attempted = g.claims_attempted.saturating_add(1);
        save_stats(&g);
    }
    pub fn mark_scan_done(&self) {
        let mut g = self.stats.lock().unwrap_or_else(|e| e.into_inner());
        g.rollover_if_needed();
        g.last_scan_at = now_rfc3339();
        save_stats(&g);
    }
}

fn stats_path() -> std::path::PathBuf {
    crate::toolchain::manager::app_data_root().join("cruise_stats.json")
}

fn load_stats() -> Option<CruiseStats> {
    let raw = std::fs::read_to_string(stats_path()).ok()?;
    serde_json::from_str(&raw).ok()
}

fn save_stats(s: &CruiseStats) {
    let _ = (|| -> std::io::Result<()> {
        let dir = crate::toolchain::manager::app_data_root();
        std::fs::create_dir_all(&dir)?;
        let tmp = dir.join("cruise_stats.json.tmp");
        std::fs::write(&tmp, serde_json::to_string_pretty(s).unwrap_or_default())?;
        std::fs::rename(&tmp, stats_path())?;
        Ok(())
    })();
}

fn now_rfc3339() -> String {
    // 不引入 chrono：用秒级时间戳占位（展示足够，不依赖精确时区）
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs().to_string())
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// 5. 发现池存储（落盘 + 合并进 catalog）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredEntry {
    pub id: String,
    pub name: String,
    pub endpoint: String, // 完整 chat/completions URL
    pub models_url: String, // /v1/models 探活地址
    pub source: String,   // 固定 "discovered"
    pub api_key_ref: Option<String>,
    pub found_at: String,
    pub verified: bool,
    pub repo: String, // 来源仓库（展示用）
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct DiscoveredStore {
    version: u32,
    discovered: Vec<DiscoveredEntry>,
}

fn discovered_path() -> std::path::PathBuf {
    crate::toolchain::manager::app_data_root().join("discovered_pools.json")
}

fn load_discovered_store() -> DiscoveredStore {
    let raw = match std::fs::read_to_string(discovered_path()) {
        Ok(r) => r,
        Err(_) => return DiscoveredStore::default(),
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_discovered_store(store: &DiscoveredStore) {
    let _ = (|| -> std::io::Result<()> {
        let dir = crate::toolchain::manager::app_data_root();
        std::fs::create_dir_all(&dir)?;
        let tmp = dir.join("discovered_pools.json.tmp");
        std::fs::write(&tmp, serde_json::to_string_pretty(store).unwrap_or_default())?;
        std::fs::rename(&tmp, discovered_path())?;
        Ok(())
    })();
}

/// 供 catalog 调用：把发现池转成 ModelEntry 列表（已验证的才入池）。
pub fn discovered_model_entries() -> Vec<crate::gateway::catalog::ModelEntry> {
    let store = load_discovered_store();
    store
        .discovered
        .into_iter()
        .filter(|e| e.verified)
        .map(|e| crate::gateway::catalog::ModelEntry {
            id: e.id.clone(),
            // 池内 id 是 disc-xxx（事件/健康度身份），上游只认探活拿到的模型名
            upstream_model: Some(e.name.clone()),
            name: e.name,
            description: format!("巡航发现 · {} 【自动探活】", e.repo),
            endpoint: e.endpoint,
            source: e.source,
            vision: false,
            priority: 6, // 兜底：内置免费池先试，发现池垫后
            channel_id: None,
            api_key_ref: e.api_key_ref,
            api_kind: "openai".into(),
        })
        .collect()
}

/// 发现池快照（供前端「免 Token 端点爬取」列表展示）。
///
/// 安全契约：只回传 `hasKey` 布尔，**绝不回传 api_key_ref 原文、更不回传 Key 明文**。
/// 排序：已探活（已自动入池）在前，其余按发现时间倒序。
pub fn discovered_snapshot() -> Vec<Value> {
    let store = load_discovered_store();
    let mut list: Vec<Value> = store
        .discovered
        .into_iter()
        .map(|e| {
            serde_json::json!({
                "id": e.id,
                "name": e.name,
                "endpoint": e.endpoint,
                "modelsUrl": e.models_url,
                "source": e.source,
                "hasKey": e.api_key_ref.is_some(),
                "foundAt": e.found_at,
                "verified": e.verified,
                "repo": e.repo,
            })
        })
        .collect();
    list.sort_by(|a, b| {
        let av = a["verified"].as_bool().unwrap_or(false);
        let bv = b["verified"].as_bool().unwrap_or(false);
        bv.cmp(&av)
    });
    list
}

/// 端点归一化指纹（去重用：host + path，忽略尾部斜杠与 query）。
fn endpoint_fingerprint(url: &str) -> String {
    let u = url.trim().trim_end_matches('/').to_ascii_lowercase();
    let u = u.split('?').next().unwrap_or(&u);
    u.to_string()
}

fn existing_endpoint_fingerprints() -> Vec<String> {
    let mut fps: Vec<String> = Vec::new();
    for m in crate::gateway::catalog::pool().iter() {
        fps.push(endpoint_fingerprint(&m.endpoint));
    }
    for e in load_discovered_store().discovered.iter() {
        fps.push(endpoint_fingerprint(&e.endpoint));
    }
    fps
}

// ---------------------------------------------------------------------------
// 6. 全网雷达扫描（GitHub / Gitee → README → 探活 → 入池）
// ---------------------------------------------------------------------------

const RADAR_KEYWORDS: &[&str] = &["free-api", "llm-proxy", "free llm api", "openai proxy free"];
const RADAR_PER_PAGE: usize = 6;
const RADAR_HTTP_TIMEOUT: u64 = 10;

fn radar_client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .user_agent("WebToExeLhm-Cruise/9.0 (+https://gitee.com/liuhongming88)")
        .timeout(Duration::from_secs(RADAR_HTTP_TIMEOUT))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

/// 单仓库 README 文本抓取。
async fn fetch_readme(client: &reqwest::Client, host: &str, full_name: &str, branch: &str) -> Option<String> {
    let raw = if host == "github" {
        format!("https://raw.githubusercontent.com/{full_name}/{branch}/README.md")
    } else {
        format!("https://gitee.com/{full_name}/raw/{branch}/README.md")
    };
    let resp = client.get(&raw).send().await.ok()?;
    if !resp.status().is_success() {
        // 尝试 README.en.md（仅 github）
        if host == "github" {
            let alt = format!("https://raw.githubusercontent.com/{full_name}/{branch}/README.en.md");
            let r2 = client.get(&alt).send().await.ok()?;
            if r2.status().is_success() {
                return r2.text().await.ok();
            }
        }
        return None;
    }
    resp.text().await.ok()
}

/// 探活：GET /v1/models，200 且含 data 数组即视为存活，返回前几个模型 id。
///
/// 一个免费网关通常同时挂多个模型；只取第一个会把可用面缩到 1 个，
/// 这里最多取 5 个，让「自动发现一个池」= 自动补进多个模型。
async fn probe_models(client: &reqwest::Client, models_url: &str, api_key: Option<&str>) -> Vec<String> {
    let mut req = client.get(models_url);
    if let Some(k) = api_key {
        req = req.bearer_auth(k);
    }
    let resp = match tokio::time::timeout(Duration::from_secs(8), req.send()).await {
        Ok(Ok(r)) => r,
        _ => return Vec::new(),
    };
    if !resp.status().is_success() {
        return Vec::new();
    }
    let Ok(v) = resp.json::<Value>().await else {
        return Vec::new();
    };
    let Some(data) = v.get("data").and_then(|x| x.as_array()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for it in data {
        if let Some(id) = it.get("id").and_then(|x| x.as_str()).map(str::trim) {
            if !id.is_empty() && !out.iter().any(|m| m == id) {
                out.push(id.to_string());
                if out.len() >= 5 {
                    break;
                }
            }
        }
    }
    out
}

/// 执行一次全网雷达扫描（网络调用；出错静默降级）。
pub async fn run_radar_scan(log: &CruiseLog, stats: &StatsLedger) -> RadarScanReport {
    let client = radar_client();
    let mut new_found: u64 = 0;
    let mut new_verified: u64 = 0;
    let existing = existing_endpoint_fingerprints();
    let mut store = load_discovered_store();

    // 收集候选仓库（GitHub + Gitee）
    let mut repos: Vec<(String, String, String, String)> = Vec::new(); // (host, full_name, branch, repo)
    for kw in RADAR_KEYWORDS {
        if repos.len() >= 24 {
            break;
        }
        // GitHub
        if let Ok(resp) = client
            .get("https://api.github.com/search/repositories")
            .query(&[("q", *kw), ("sort", "updated"), ("per_page", RADAR_PER_PAGE.to_string().as_str())])
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
        {
            if let Ok(v) = resp.json::<Value>().await {
                if let Some(items) = v.get("items").and_then(|x| x.as_array()) {
                    for it in items {
                        let Some(full) = it.get("full_name").and_then(|x| x.as_str()) else { continue };
                        let branch = it
                            .get("default_branch")
                            .and_then(|x| x.as_str())
                            .unwrap_or("main");
                        let repo = it
                            .get("html_url")
                            .and_then(|x| x.as_str())
                            .unwrap_or(full)
                            .to_string();
                        repos.push(("github".into(), full.to_string(), branch.to_string(), repo));
                    }
                }
            }
        }
        // Gitee（国内更稳）
        if let Ok(resp) = client
            .get("https://gitee.com/api/v5/search/repositories")
            .query(&[("q", *kw), ("per_page", RADAR_PER_PAGE.to_string().as_str())])
            .send()
            .await
        {
            if let Ok(v) = resp.json::<Value>().await {
                if let Some(items) = v.as_array() {
                    for it in items {
                        let Some(full) = it.get("full_name").and_then(|x| x.as_str()) else { continue };
                        let branch = it
                            .get("default_branch")
                            .and_then(|x| x.as_str())
                            .unwrap_or("master");
                        let repo = it
                            .get("html_url")
                            .and_then(|x| x.as_str())
                            .unwrap_or(full)
                            .to_string();
                        repos.push(("gitee".into(), full.to_string(), branch.to_string(), repo));
                    }
                }
            }
        }
    }
    repos.truncate(24);

    let repos_scanned = repos.len() as u64;
    for (host, full, branch, repo) in repos {
        let Some(readme) = fetch_readme(&client, &host, &full, &branch).await else {
            continue;
        };
        if readme.len() < 80 {
            continue; // SPA 空壳 / 太短
        }
        let endpoints = parse_endpoints(&readme);
        let key = parse_api_key(&readme);
        for base in endpoints {
            let chat = normalize_chat_endpoint(&base);
            let fp = endpoint_fingerprint(&chat);
            if existing.iter().any(|e| e == &fp) || store.discovered.iter().any(|e| endpoint_fingerprint(&e.endpoint) == fp) {
                continue;
            }
            new_found += 1;
            // 探活
            let murl = models_url(&base);
            let probed = probe_models(&client, &murl, key.as_deref()).await;
            let verified = !probed.is_empty();
            if verified {
                new_verified += 1;
            }
            // Key 只存一份（引用名复用），多个模型条目共享同一引用。
            let saved_ref = if verified {
                key.as_ref().and_then(|k| {
                    let ref_id = format!("disc-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
                    crate::commands::plugins::secret_save(&ref_id, k)
                        .ok()
                        .map(|_| ref_id)
                })
            } else {
                None
            };
            let models = if verified {
                probed.clone()
            } else {
                vec![format!("{host}-auto")]
            };
            for model in models {
                let id = format!("disc-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
                log.push(
                    if verified { "verified" } else { "found" },
                    &id,
                    format!(
                        "{} → {} · {model}（{}）",
                        repo,
                        chat,
                        if verified { "探活通过，已入池" } else { "探活未过，仅记录" }
                    ),
                );
                store.discovered.push(DiscoveredEntry {
                    id,
                    name: model,
                    endpoint: chat.clone(),
                    models_url: murl.clone(),
                    source: "discovered".into(),
                    api_key_ref: saved_ref.clone(),
                    found_at: crate::gateway::quota::today_key(),
                    verified,
                    repo: repo.clone(),
                });
            }
        }
    }

    // V9.4 FreeLLMAPI 蒸馏：免费 Key 供应商注册表（需 Key 仅记录）+ 本机免 Key 探活入池
    scan_freekey_registry(&client, log, &mut store, &existing, &mut new_found, &mut new_verified).await;

    store.version = 1;
    save_discovered_store(&store);
    if new_found > 0 {
        stats.add_found(new_found);
    }
    if new_verified > 0 {
        stats.add_verified(new_verified);
        // 热重载模型池：把新验证的发现池节点纳入调度
        crate::gateway::catalog::reload_pool();
        log.push("found", "", format!("雷达扫描完成：新发现 {new_found} 个池子，{new_verified} 个探活通过并已入池"));
    } else {
        log.push("found", "", format!("雷达扫描完成：新发现 {new_found} 个池子（暂无探活通过）"));
    }
    stats.mark_scan_done();

    RadarScanReport {
        repos_scanned,
        new_found,
        new_verified,
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct RadarScanReport {
    pub repos_scanned: u64,
    pub new_found: u64,
    pub new_verified: u64,
}

// ---------------------------------------------------------------------------
// 6.5 免费 Key 供应商注册表（FreeLLMAPI 蒸馏：只融数据，不跑第二网关）
// ---------------------------------------------------------------------------

/// 蒸馏自 MIT 许可的 tashfeenahmed/freellmapi 供应商目录（87 家免费层）+ pdf2zh 官方服务表。
/// 平台不运行它的 Node 网关，只吸收「哪些供应商有免费层、去哪领 Key」这份注册表。
///
/// 两条铁律：
/// 1. **需 Key 供应商仅记录、绝不自动入池**（verified=false）：用户自领免费 Key 入保险箱后
///    才参与调度；平台不代领、不编造 Key。
/// 2. **Pollinations 陷阱**：它的 /v1/models 无 Key 也回 200，但 chat/completions 回 401
///    （上游 issue #608 实测）。只探 models 就入池就是假阳性——故需 Key 供应商一律不探活、
///    不入池；只有真正免 Key 的本机 Ollama 走探活入池。
struct RegistryProvider {
    name: &'static str,
    chat: &'static str,
    models: &'static str,
    signup: &'static str,
    keyless: bool,
    note: &'static str,
}

const FREEKEY_REGISTRY: &[RegistryProvider] = &[
    RegistryProvider { name: "Groq", chat: "https://api.groq.com/openai/v1/chat/completions", models: "https://api.groq.com/openai/v1/models", signup: "https://console.groq.com/keys", keyless: false, note: "免费层·推理极快" },
    RegistryProvider { name: "Google AI Studio", chat: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", models: "https://generativelanguage.googleapis.com/v1beta/openai/models", signup: "https://aistudio.google.com/apikey", keyless: false, note: "Gemini 免费层" },
    RegistryProvider { name: "Cerebras", chat: "https://api.cerebras.ai/v1/chat/completions", models: "https://api.cerebras.ai/v1/models", signup: "https://cloud.cerebras.ai", keyless: false, note: "免费层·晶圆级推理" },
    RegistryProvider { name: "NVIDIA NIM", chat: "https://integrate.api.nvidia.com/v1/chat/completions", models: "https://integrate.api.nvidia.com/v1/models", signup: "https://build.nvidia.com", keyless: false, note: "免费层" },
    RegistryProvider { name: "Mistral", chat: "https://api.mistral.ai/v1/chat/completions", models: "https://api.mistral.ai/v1/models", signup: "https://console.mistral.ai", keyless: false, note: "免费层" },
    RegistryProvider { name: "OpenRouter", chat: "https://openrouter.ai/api/v1/chat/completions", models: "https://openrouter.ai/api/v1/models", signup: "https://openrouter.ai/keys", keyless: false, note: ":free 后缀模型免费" },
    RegistryProvider { name: "智谱 GLM", chat: "https://open.bigmodel.cn/api/paas/v4/chat/completions", models: "https://open.bigmodel.cn/api/paas/v4/models", signup: "https://open.bigmodel.cn", keyless: false, note: "glm-4-flash 免费" },
    RegistryProvider { name: "SiliconFlow", chat: "https://api.siliconflow.cn/v1/chat/completions", models: "https://api.siliconflow.cn/v1/models", signup: "https://cloud.siliconflow.cn", keyless: false, note: "部分模型免费" },
    RegistryProvider { name: "ModelScope", chat: "https://api-inference.modelscope.cn/v1/chat/completions", models: "https://api-inference.modelscope.cn/v1/models", signup: "https://modelscope.cn/my/myaccesstoken", keyless: false, note: "免费推理额度" },
    RegistryProvider { name: "DeepSeek", chat: "https://api.deepseek.com/v1/chat/completions", models: "https://api.deepseek.com/v1/models", signup: "https://platform.deepseek.com", keyless: false, note: "注册送额度" },
    RegistryProvider { name: "Pollinations", chat: "https://gen.pollinations.ai/v1/chat/completions", models: "https://gen.pollinations.ai/v1/models", signup: "https://pollinations.ai", keyless: false, note: "陷阱：models 无Key也200、chat 401→必须领Key" },
    RegistryProvider { name: "Ollama 本地", chat: "http://127.0.0.1:11434/v1/chat/completions", models: "http://127.0.0.1:11434/v1/models", signup: "", keyless: true, note: "本机离线·免Key" },
];

/// 注册表登记：去重后逐条落发现池。需 Key 的 verified=false 仅记录（前端显示「需领Key」），
/// 免 Key 的（本机 Ollama）探活通过才入池。失败静默降级，绝不 panic。
async fn scan_freekey_registry(
    client: &reqwest::Client,
    log: &CruiseLog,
    store: &mut DiscoveredStore,
    existing: &[String],
    new_found: &mut u64,
    new_verified: &mut u64,
) {
    let mut added: u64 = 0;
    for p in FREEKEY_REGISTRY {
        let fp = endpoint_fingerprint(p.chat);
        if existing.iter().any(|e| e == &fp)
            || store.discovered.iter().any(|e| endpoint_fingerprint(&e.endpoint) == fp)
        {
            continue;
        }
        let mut verified = false;
        let mut probed: Vec<String> = Vec::new();
        if p.keyless {
            probed = probe_models(client, p.models, None).await;
            verified = !probed.is_empty();
        }
        let id = format!("disc-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
        let name = if p.keyless {
            match probed.first() {
                Some(m) => m.clone(),
                None => format!("{}·注册表免Key", p.name),
            }
        } else {
            format!("{}·免费层需领Key", p.name)
        };
        let msg = if p.keyless {
            match probed.first() {
                Some(m) => format!("注册表免Key探活通过 {} model={m}", p.name),
                None => format!("注册表免Key探活未过 {}（本机服务未起？）仅记录", p.name),
            }
        } else {
            format!("免费Key候选 {}：{} 领Key后入保险箱；{}", p.name, p.signup, p.note)
        };
        log.push(if verified { "verified" } else { "found" }, &id, msg);
        store.discovered.push(DiscoveredEntry {
            id,
            name,
            endpoint: p.chat.to_string(),
            models_url: p.models.to_string(),
            source: "freekey-registry".into(),
            api_key_ref: None,
            found_at: crate::gateway::quota::today_key(),
            verified,
            repo: if p.signup.is_empty() { "local".into() } else { p.signup.to_string() },
        });
        added += 1;
        *new_found += 1;
        if verified {
            *new_verified += 1;
        }
    }
    if added > 0 {
        log.push("found", "", format!("免费Key注册表（FreeLLMAPI 蒸馏）：新登记 {added} 个候选"));
    }
}

// ---------------------------------------------------------------------------
// 7. 冷却节点复探（加速自愈）
// ---------------------------------------------------------------------------

/// 复探所有「降级中」的发现池/内置节点：打一发 /v1/models，通则清除降级。
pub async fn reprobe_cooled(health: &crate::gateway::health::ProviderHealthPool, log: &CruiseLog) {
    let client = radar_client();
    let snap = health.snapshot_all(None);
    let mut recovered = 0u64;
    for s in snap {
        if s.state != "degraded" {
            continue;
        }
        // 只对发现池节点做轻量复探（内置节点靠半开探测自然恢复）
        if s.source != "discovered" {
            continue;
        }
        let murl = format!("{}/v1/models", s.id); // 占位：真实复探走 catalog endpoint
        let _ = murl;
        if let Some(entry) = crate::gateway::catalog::find_pool_model(&s.id) {
            let base = entry.endpoint.trim_end_matches("/chat/completions");
            let murl = models_url(base);
            let key = entry
                .api_key_ref
                .as_deref()
                .and_then(|r| crate::commands::plugins::secret_load(r));
            if !probe_models(&client, &murl, key.as_deref()).await.is_empty() {
                health.note_success(&s.id, 200);
                recovered += 1;
            }
        }
    }
    if recovered > 0 {
        log.push("probed", "", format!("复探恢复 {recovered} 个冷却节点"));
    }
}

/// 自动领取页回传的 BaseURL + Key → 探活 → 加密落盘 → 并入发现池 → 热重载。
///
/// 这是机制 #2 的「领完后自动合成 API 配置」：页面脚本把 `base_url` / `api_key`
/// 回传后，这里先打一发 `/v1/models` 验活，通过才把 Key 存入 DPAPI 保险箱，
/// 再写入 `discovered_pools.json`，调用 `catalog::reload_pool()` 让新节点立刻参与调度。
/// 探活失败/重复端点/加密失败一律返回 None，不污染发现池。
pub async fn import_claimed_pool(
    endpoint: &str,
    api_key: &str,
    source: &str,
    log: &CruiseLog,
    stats: &StatsLedger,
) -> Option<String> {
    let endpoint = endpoint.trim();
    let api_key = api_key.trim();
    if endpoint.len() < 8 || api_key.len() < 8 {
        return None;
    }
    let chat = normalize_chat_endpoint(endpoint);
    let fp = endpoint_fingerprint(&chat);
    if existing_endpoint_fingerprints().iter().any(|e| e == &fp) {
        return None;
    }
    let base = chat
        .strip_suffix("/chat/completions")
        .unwrap_or(&chat)
        .to_string();
    let murl = models_url(&base);
    let client = radar_client();
    let model = probe_models(&client, &murl, Some(api_key)).await.into_iter().next()?;

    let id = format!("disc-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
    // 复用插件密钥保险箱（DPAPI），控制台只展示 disc-* 引用，绝不明文展示 Key。
    let key_ref = id.clone();
    if crate::commands::plugins::secret_save(&key_ref, api_key).is_err() {
        return None;
    }
    let mut store = load_discovered_store();
    store.discovered.push(DiscoveredEntry {
        id: id.clone(),
        name: model,
        endpoint: chat.clone(),
        models_url: murl,
        source: "discovered".into(),
        api_key_ref: Some(key_ref),
        found_at: crate::gateway::quota::today_key(),
        verified: true,
        repo: source.to_string(),
    });
    store.version = 1;
    save_discovered_store(&store);
    stats.add_found(1);
    stats.add_verified(1);
    crate::gateway::catalog::reload_pool();
    log.push(
        "verified",
        &id,
        format!("自动领取页导入 API 配置：{source} → {chat}"),
    );
    Some(id)
}

/// 手动单节点探活：GET /v1/models，通则清除冷却（恢复调度）。
pub async fn probe_node(id: &str, log: &CruiseLog) -> bool {
    let Some(entry) = crate::gateway::catalog::find_pool_model(id) else {
        return false;
    };
    let base = entry.endpoint.trim_end_matches("/chat/completions");
    let murl = models_url(base);
    let key = entry
        .api_key_ref
        .as_deref()
        .and_then(|r| crate::commands::plugins::secret_load(r));
    let client = radar_client();
    if !probe_models(&client, &murl, key.as_deref()).await.is_empty() {
        if let Some(h) = crate::gateway::health::global() {
            h.note_success(id, 200);
        }
        log.push("probed", id, "手动探活通过，已恢复调度");
        true
    } else {
        log.push("probed", id, "手动探活未通过");
        false
    }
}

// ---------------------------------------------------------------------------
// 8. 全局句柄 + 后台巡航
// ---------------------------------------------------------------------------

pub struct CruiseEngine {
    pub log: CruiseLog,
    pub stats: StatsLedger,
}

static ENGINE: OnceLock<Arc<CruiseEngine>> = OnceLock::new();

pub fn register_global(engine: Arc<CruiseEngine>) {
    let _ = ENGINE.set(engine);
}

pub fn global() -> Option<&'static Arc<CruiseEngine>> {
    ENGINE.get()
}

/// 网关启动时拉起后台巡航（幂等：仅首次生效）。
pub fn spawn_cruise() {
    let engine = ENGINE.get_or_init(|| {
        Arc::new(CruiseEngine {
            log: CruiseLog::new(),
            stats: StatsLedger::new(),
        })
    });
    let e = engine.clone();
    let e2 = engine.clone();
    let e3 = engine.clone();
    tauri::async_runtime::spawn(async move {
        // 雷达：启动后 90s 首次（错开启动高峰），之后每 12 小时一次
        // （L7 防线二 · 白嫖防滥用：自动搜寻免费池每 12 小时只准 1 次，防脚本爆破封 IP）
        let mut first = true;
        loop {
            let wait = if first {
                first = false;
                Duration::from_secs(90)
            } else {
                Duration::from_secs(12 * 3600)
            };
            tokio::time::sleep(wait).await;
            // 雷达扫描失败不允许崩循环
            let _ = run_radar_scan(&e.log, &e.stats).await;
        }
    });
    tauri::async_runtime::spawn(async move {
        // 免费模型目录同步：启动后 45s 首次（比雷达早，先把当天的新免费模型补齐），
        // 之后每 6 小时一次。只拉公开目录 + 少量 1-token 探活，成本远低于雷达。
        let mut first = true;
        loop {
            let wait = if first {
                first = false;
                Duration::from_secs(45)
            } else {
                Duration::from_secs(6 * 3600)
            };
            tokio::time::sleep(wait).await;
            let _ = super::sync::sync_free_models_locked(&e3.log).await;
        }
    });
    tauri::async_runtime::spawn(async move {
        // 冷却节点复探：每 3 分钟
        loop {
            tokio::time::sleep(Duration::from_secs(180)).await;
            if let Some(health) = crate::gateway::health::global() {
                let _ = reprobe_cooled(health, &e2.log).await;
            }
        }
    });
}

/// 便捷：全局引擎记一次冷却事件 + 统计。
pub fn note_cooled(node: &str, reason: &str) {
    if let Some(e) = ENGINE.get() {
        e.log.push("cooled", node, reason);
        e.stats.add_cooling();
    }
}
/// 便捷：全局引擎记一次切换。
pub fn note_switchover() {
    if let Some(e) = ENGINE.get() {
        e.stats.add_switchover();
    }
}
/// 便捷：全局引擎记一次全灭。
pub fn note_exhausted(tried: usize) {
    if let Some(e) = ENGINE.get() {
        e.log.push("exhausted", "", format!("本轮免费池全部失败，已尝试 {tried} 个节点，自动重试中"));
    }
}

// ---------------------------------------------------------------------------
// 9. 扫描节流 + 发现池计数（供命令层调用）
// ---------------------------------------------------------------------------

static LAST_SCAN_UNIX: AtomicU64 = AtomicU64::new(0);
/// L7 防线二 · 白嫖防滥用：autoClaim 冷却窗口（12 小时），防脚本反复薅免费额度封号。
pub const CLAIM_COOLDOWN_SECS: u64 = 12 * 3600;
static LAST_CLAIM_UNIX: AtomicU64 = AtomicU64::new(0);

/// 限流时间戳落盘（重启不重置，真正「每 12 小时 1 次」跨会话生效）。
///
/// 为什么落盘：`LAST_SCAN_UNIX` / `LAST_CLAIM_UNIX` 若只留进程内，应用重启即清零，
/// 12 小时冷却被绕过——白嫖防滥用形同虚设。落盘后无论重启与否都按真实墙钟计时。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct CruiseLimits {
    last_scan_unix: u64,
    last_claim_unix: u64,
}

static LIMITS_LOADED: std::sync::Once = std::sync::Once::new();

fn last_limits_path() -> std::path::PathBuf {
    crate::toolchain::manager::app_data_root().join("cruise_limits.json")
}

fn load_limits() -> Option<CruiseLimits> {
    let raw = std::fs::read_to_string(last_limits_path()).ok()?;
    serde_json::from_str(&raw).ok()
}

fn save_limits(l: &CruiseLimits) {
    let _ = (|| -> std::io::Result<()> {
        let dir = crate::toolchain::manager::app_data_root();
        std::fs::create_dir_all(&dir)?;
        let tmp = dir.join("cruise_limits.json.tmp");
        std::fs::write(&tmp, serde_json::to_string_pretty(l).unwrap_or_default())?;
        std::fs::rename(&tmp, last_limits_path())?;
        Ok(())
    })();
}

/// 首次访问时从磁盘加载限流时间戳（幂等，只执行一次）。
fn ensure_limits_loaded() {
    LIMITS_LOADED.call_once(|| {
        if let Some(l) = load_limits() {
            LAST_SCAN_UNIX.store(l.last_scan_unix, Ordering::Relaxed);
            LAST_CLAIM_UNIX.store(l.last_claim_unix, Ordering::Relaxed);
        }
    });
}

fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 手动「立即扫描」是否允许（5 分钟节流；force=true 绕过）。
pub fn scan_eligible(force: bool) -> bool {
    ensure_limits_loaded();
    if force {
        return true;
    }
    now_unix().saturating_sub(LAST_SCAN_UNIX.load(Ordering::Relaxed)) >= 300
}
pub fn mark_scan_started() {
    ensure_limits_loaded();
    let t = now_unix();
    LAST_SCAN_UNIX.store(t, Ordering::Relaxed);
    save_limits(&CruiseLimits {
        last_scan_unix: t,
        last_claim_unix: LAST_CLAIM_UNIX.load(Ordering::Relaxed),
    });
}
pub fn seconds_since_last_scan() -> u64 {
    ensure_limits_loaded();
    now_unix().saturating_sub(LAST_SCAN_UNIX.load(Ordering::Relaxed))
}
/// L7 防线二 · autoClaim 是否允许（12 小时冷却；force=true 绕过，供用户手动触发）。
pub fn claim_eligible(force: bool) -> bool {
    ensure_limits_loaded();
    if force {
        return true;
    }
    now_unix().saturating_sub(LAST_CLAIM_UNIX.load(Ordering::Relaxed)) >= CLAIM_COOLDOWN_SECS
}
pub fn mark_claim_started() {
    ensure_limits_loaded();
    let t = now_unix();
    LAST_CLAIM_UNIX.store(t, Ordering::Relaxed);
    save_limits(&CruiseLimits {
        last_scan_unix: LAST_SCAN_UNIX.load(Ordering::Relaxed),
        last_claim_unix: t,
    });
}
pub fn seconds_since_last_claim() -> u64 {
    ensure_limits_loaded();
    now_unix().saturating_sub(LAST_CLAIM_UNIX.load(Ordering::Relaxed))
}
/// 已验证并入池的发现池节点数。
pub fn discovered_count() -> usize {
    load_discovered_store().discovered.iter().filter(|e| e.verified).count()
}
/// 发现池总记录数（含未探活通过）。
pub fn discovered_total() -> usize {
    load_discovered_store().discovered.len()
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_402_cools_long() {
        assert_eq!(classify(Some(402), ""), FailureKind::Cooldown { long: true });
    }
    #[test]
    fn classify_429_and_5xx_cool_short() {
        assert_eq!(classify(Some(429), ""), FailureKind::Cooldown { long: false });
        assert_eq!(classify(Some(503), ""), FailureKind::Cooldown { long: false });
        assert_eq!(classify(None, "timeout"), FailureKind::Cooldown { long: false });
    }
    #[test]
    fn classify_4xx_config_no_retry() {
        assert_eq!(classify(Some(400), ""), FailureKind::NoRetry);
        assert_eq!(classify(Some(401), ""), FailureKind::NoRetry);
        assert_eq!(classify(Some(403), ""), FailureKind::NoRetry);
        assert_eq!(classify(Some(404), ""), FailureKind::NoRetry);
    }
    #[test]
    fn classify_200_with_quota_body_cools_long() {
        // 免费代理返回 200 但 body 是额度错误帧
        assert_eq!(
            classify(Some(200), "data: {\"error\":{\"code\":\"insufficient_quota\"}}"),
            FailureKind::Cooldown { long: true }
        );
        assert_eq!(
            classify(Some(200), "余额不足，请充值"),
            FailureKind::Cooldown { long: true }
        );
    }
    #[test]
    fn classify_other_transient() {
        assert_eq!(classify(Some(409), ""), FailureKind::Transient);
    }
    #[test]
    fn quota_phrase_detection() {
        assert!(looks_like_quota_error("payment_required"));
        assert!(looks_like_quota_error("Your credits are exhausted"));
        assert!(!looks_like_quota_error("hello world"));
    }
    #[test]
    fn free_tier_limit_and_region_block_are_long_cooldown() {
        // 上游真实话术（.dsh/our-free-model/availability.json 实测）：免费额度用完
        let body = "Free usage limit reached. Free models work in OpenCode (https://opencode.ai); \
                    subscribe to OpenCode Go to keep going: https://opencode.ai/go";
        assert!(looks_like_quota_error(body), "免费额度话术必须命中额度检测");
        assert_eq!(classify(Some(429), body), FailureKind::Cooldown { long: true });
        assert_eq!(classify(Some(200), body), FailureKind::Cooldown { long: true });
        // 地区封锁：回 403 也不能当成"配置错误不惩罚"，否则每次轮询都会再选它
        let region = "This model is not available in your country";
        assert!(looks_like_region_block(region));
        assert_eq!(classify(Some(403), region), FailureKind::Cooldown { long: true });
        // 真·配置错误仍不惩罚：403 但不带地区话术
        assert_eq!(classify(Some(403), "invalid api key"), FailureKind::NoRetry);
    }
    #[test]
    fn parse_endpoints_from_readme() {
        let readme = r#"
        # Free API
        base_url = "https://api.free.example/v1"
        也可以用 https://proxy.foo/v1/chat/completions
        const API_BASE='https://bar.cn/v1'
        "#;
        let eps = parse_endpoints(readme);
        assert!(eps.iter().any(|e| e.contains("free.example")));
        assert!(eps.iter().any(|e| e.contains("proxy.foo")));
        assert!(eps.iter().any(|e| e.contains("bar.cn")));
    }
    #[test]
    fn parse_api_key_with_prefix() {
        assert_eq!(
            parse_api_key("api_key: sk-abcd1234efgh5678ijkl"),
            Some("sk-abcd1234efgh5678ijkl".to_string())
        );
        assert!(parse_api_key("just some text without key").is_none());
    }
    #[test]
    fn normalize_chat_endpoint_variants() {
        assert_eq!(
            normalize_chat_endpoint("https://x.com/v1"),
            "https://x.com/v1/chat/completions"
        );
        assert_eq!(
            normalize_chat_endpoint("https://x.com/v1/chat/completions"),
            "https://x.com/v1/chat/completions"
        );
        assert_eq!(
            normalize_chat_endpoint("https://x.com/"),
            "https://x.com/v1/chat/completions"
        );
    }
    #[test]
    fn stats_rollover_clears_daily_counters() {
        let ledger = StatsLedger::new();
        ledger.add_found(5);
        ledger.add_verified(2);
        // 手工塞成昨天
        {
            let mut g = ledger.stats.lock().unwrap_or_else(|e| e.into_inner());
            g.date = "1970-01-01".into();
        }
        let snap = ledger.snapshot(); // rollover
        assert_eq!(snap.pools_found, 0);
        assert_eq!(snap.pools_verified, 0);
    }
    #[test]
    fn event_ring_buffer_caps_at_200() {
        let log = CruiseLog::new();
        for i in 0..300 {
            log.push("cooled", &format!("n{i}"), "x");
        }
        let recent = log.recent(10);
        assert_eq!(recent.len(), 10);
        assert_eq!(recent[0].node, "n299"); // 最新的在前
    }
    #[test]
    fn endpoint_fingerprint_ignores_query_and_trailing_slash() {
        assert_eq!(
            endpoint_fingerprint("HTTPS://X.COM/v1/"),
            endpoint_fingerprint("https://x.com/v1?a=1")
        );
    }
    #[test]
    fn freekey_registry_wellformed_and_keyless_guarded() {
        assert!(FREEKEY_REGISTRY.len() >= 10);
        for p in FREEKEY_REGISTRY {
            assert!(p.chat.starts_with("http"), "{} chat 地址非法", p.name);
            assert!(p.chat.ends_with("/chat/completions"), "{} chat 地址缺尾", p.name);
            assert!(p.models.ends_with("/models"), "{} models 地址缺尾", p.name);
        }
        // 只有本机 Ollama 真正免Key；需Key供应商（含 Pollinations 陷阱）一律不得标 keyless，
        // 否则 models-200/chat-401 假阳性会混进免费池。
        let keyless: Vec<&str> = FREEKEY_REGISTRY.iter().filter(|p| p.keyless).map(|p| p.name).collect();
        assert_eq!(keyless, vec!["Ollama 本地"]);
        let poll = FREEKEY_REGISTRY.iter().find(|p| p.name == "Pollinations").unwrap();
        assert!(!poll.keyless);
        assert!(poll.note.contains("401"));
    }
    #[test]
    fn freekey_registry_dedup_by_fingerprint() {
        let p = &FREEKEY_REGISTRY[0];
        let fp = endpoint_fingerprint(p.chat);
        assert_eq!(fp, endpoint_fingerprint(&format!("{}/", p.chat)));
        assert_eq!(fp, endpoint_fingerprint(&format!("{}?x=1", p.chat)));
    }
}
