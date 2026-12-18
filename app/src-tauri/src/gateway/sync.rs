//! V9.0.4 免费模型目录自动同步（Free Model Catalog Sync）
//!
//! 巡航雷达（`cruise::run_radar_scan`）负责「找新网关」，本模块负责**找新模型**：
//! 从免 Key 上游的公开模型目录（Kilo `/api/gateway/models`、Pollinations `/models`）
//! 拉取当前仍标记为免费的模型 id，逐个用 1 token 的真实 chat 请求探活，
//! 通过后落盘 `synced_models.json` 并热重载进模型池（`catalog::reload_pool`）。
//!
//! 为什么需要它：内置 seed 是「某天写死的 21 款」，上游一改免费名单就出现
//! 「池子里 7 个 404、新免费模型却进不来」。雷达搜 GitHub 只能发现**网关**，
//! 而且多数要 Key；真正每天在变的免费**模型**，必须从上游自己的目录同步。
//!
//! 安全边界：
//! - 只从内置白名单端点拉目录（不接用户输入 URL），只探活白名单内的 chat 端点；
//! - 免费判定 = id 以 `:free` 结尾 或 prompt/completion 定价均为 0；
//! - 探活失败不写入，目录里消失的条目自动移除，绝不把死模型留在池里；
//! - 全程硬超时 + 静默降级，失败不影响主请求链路。

use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::catalog::{ModelEntry, KILO_CHAT, POLLI_CHAT};
use super::cruise::CruiseLog;

/// Kilo 公共模型目录（免 Key 可读；条目含 pricing，可判定免费档）。
/// 实测该端点吐数据很慢（20~40s+），因此与其它目录并发拉取、单源超时即放弃。
const KILO_MODELS_URL: &str = "https://api.kilo.ai/api/gateway/models";
/// OpenRouter 公共模型目录（无需 Key，响应快，含 pricing 与输出模态）。
/// Kilo 免 Key 网关透传了大量 OpenRouter 模型，故这里拿「免费 id 名单」、
/// 再到 Kilo 上逐个 1-token 探活——比等 Kilo 自己的慢目录可靠得多。
const OPENROUTER_MODELS_URL: &str = "https://openrouter.ai/api/v1/models";
/// Pollinations 公共模型目录（免 Key）。
const POLLI_MODELS_URL: &str = "https://text.pollinations.ai/models";
/// 目录请求硬超时（三个源并发，取最慢者）。Kilo 慢目录超时就跳过，不影响其它源。
const CATALOG_TIMEOUT_SECS: u64 = 25;
/// 单次同步最多探活多少个新模型（避免一次几十个 1-token 请求把上游惹毛）。
const PROBE_LIMIT: usize = 8;
/// 单个模型探活硬超时。
const PROBE_TIMEOUT_SECS: u64 = 8;

/// 同步来源白名单（决定探活打到哪个 chat 端点）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncSource {
    Kilo,
    Pollinations,
}

impl SyncSource {
    fn as_str(self) -> &'static str {
        match self {
            SyncSource::Kilo => "kilo",
            SyncSource::Pollinations => "pollinations",
        }
    }
    fn chat_endpoint(self) -> &'static str {
        match self {
            SyncSource::Kilo => KILO_CHAT,
            SyncSource::Pollinations => POLLI_CHAT,
        }
    }
}

/// 落盘的自动同步条目。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncedModel {
    /// 上游真实 model id（也是池内 id）。
    pub id: String,
    pub name: String,
    /// "kilo" / "pollinations"
    pub source: String,
    /// 完整 chat/completions 端点（随条目落盘，池热重载不依赖常量变化）。
    pub endpoint: String,
    /// 最近一次探活通过的日期（quota::today_key）。
    pub verified_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct SyncedStore {
    version: u32,
    /// 最近一次成功同步的 Unix 秒（0 = 从未成功）。
    #[serde(default)]
    last_sync_unix: u64,
    #[serde(default)]
    synced: Vec<SyncedModel>,
}

fn store_path() -> std::path::PathBuf {
    crate::toolchain::manager::app_data_root().join("synced_models.json")
}

fn load_store() -> SyncedStore {
    let Ok(raw) = std::fs::read_to_string(store_path()) else {
        return SyncedStore::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_store(store: &SyncedStore) {
    let _ = (|| -> std::io::Result<()> {
        let dir = crate::toolchain::manager::app_data_root();
        std::fs::create_dir_all(&dir)?;
        let tmp = dir.join("synced_models.json.tmp");
        std::fs::write(&tmp, serde_json::to_string_pretty(store).unwrap_or_default())?;
        std::fs::rename(&tmp, store_path())?;
        Ok(())
    })();
}

/// 供 `catalog::build_pool` 调用：把已探活通过的同步条目并入模型池。
///
/// priority = 5：内置 seed（1~4）先试，同步补进来的新模型紧随其后，
/// 雷达发现池（6）仍垫底。
pub fn synced_model_entries() -> Vec<ModelEntry> {
    load_store()
        .synced
        .into_iter()
        .map(|e| ModelEntry {
            id: e.id.clone(),
            name: e.name,
            description: format!("自动同步 · {} 免费模型目录 【实时探活】", e.source),
            endpoint: e.endpoint,
            source: e.source,
            vision: false,
            priority: 5,
            channel_id: None,
            api_key_ref: None,
            api_kind: "openai".into(),
            upstream_model: None,
        })
        .collect()
}

/// 当前自动同步并已入池的模型数。
pub fn synced_count() -> usize {
    load_store().synced.len()
}

/// 距上次成功同步多少秒（从未同步返回 u64::MAX）。
pub fn seconds_since_last_sync() -> u64 {
    let last = load_store().last_sync_unix;
    if last == 0 {
        return u64::MAX;
    }
    now_unix().saturating_sub(last)
}

/// 同步报告（命令层 / 事件流展示）。
#[derive(Debug, Clone, Serialize, Default)]
pub struct SyncReport {
    pub catalog_models: usize,
    pub newly_probed: usize,
    pub added: usize,
    pub removed: usize,
    pub total: usize,
}

/// 免费判定：`:free` 后缀优先；否则看 pricing 的 prompt/completion 是否为 0。
fn is_free_model(id: &str, pricing: Option<&Value>) -> bool {
    if id.to_ascii_lowercase().ends_with(":free") {
        return true;
    }
    let Some(p) = pricing else { return false };
    let zero = |key: &str| -> Option<bool> {
        let v = p.get(key)?;
        let n = match v {
            Value::Number(n) => n.as_f64()?,
            Value::String(s) => s.trim().parse::<f64>().ok()?,
            _ => return None,
        };
        Some(n.abs() < f64::EPSILON)
    };
    matches!((zero("prompt"), zero("completion")), (Some(true), Some(true)))
}

/// 从 Kilo `/api/gateway/models` 响应解析免费模型（纯函数，便于单测）。
///
/// 兼容两种响应：`{data:[...]}` 与裸数组；`id` 缺失的条目直接跳过。
pub fn parse_free_models(payload: &Value) -> Vec<(String, String)> {
    let items = payload
        .get("data")
        .and_then(|v| v.as_array())
        .or_else(|| payload.as_array());
    let Some(items) = items else { return Vec::new() };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for it in items {
        let Some(id) = it.get("id").and_then(|v| v.as_str()).map(str::trim) else {
            continue;
        };
        if id.is_empty() || !is_free_model(id, it.get("pricing")) {
            continue;
        }
        if !seen.insert(id.to_string()) {
            continue;
        }
        // 只要文本输出模型：OpenRouter 目录里混有音乐/图像模型（lyria 等），
        // 它们没有 chat 能力，探活必然失败，先按 output_modalities 剔掉。
        if let Some(mods) = it
            .pointer("/architecture/output_modalities")
            .and_then(|v| v.as_array())
        {
            if !mods.iter().any(|m| m.as_str() == Some("text")) {
                continue;
            }
        }
        let name = it
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id)
            .to_string();
        out.push((id.to_string(), name));
    }
    out
}

/// Pollinations `/models` 返回裸数组 `[{name, description, ...}]` 或字符串数组。
pub fn parse_pollinations_models(payload: &Value) -> Vec<(String, String)> {
    let Some(items) = payload.as_array() else { return Vec::new() };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for it in items {
        let id = match it {
            Value::String(s) => s.trim().to_string(),
            Value::Object(o) => o
                .get("name")
                .or_else(|| o.get("id"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("")
                .to_string(),
            _ => continue,
        };
        if id.is_empty() || !seen.insert(id.clone()) {
            continue;
        }
        out.push((id.clone(), id));
    }
    out
}

/// 1 token 真实探活：只有 200 才算「这个免费模型现在能用」。
async fn probe_chat(client: &reqwest::Client, source: SyncSource, model: &str) -> bool {
    let body = json!({
        "model": model,
        "messages": [{ "role": "user", "content": "hi" }],
        "max_tokens": 1,
        "stream": false
    });
    let fut = client
        .post(source.chat_endpoint())
        .json(&body)
        .send();
    match tokio::time::timeout(Duration::from_secs(PROBE_TIMEOUT_SECS), fut).await {
        Ok(Ok(resp)) => resp.status().is_success(),
        _ => false,
    }
}

async fn fetch_catalog(client: &reqwest::Client, url: &str) -> Option<Value> {
    let fut = client
        .get(url)
        .header("Accept", "application/json")
        .send();
    match tokio::time::timeout(Duration::from_secs(CATALOG_TIMEOUT_SECS), fut).await {
        Ok(Ok(resp)) if resp.status().is_success() => resp.json::<Value>().await.ok(),
        _ => None,
    }
}

fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 执行一次免费模型目录同步（网络调用；失败静默降级）。
///
/// 流程：
/// 1. 拉 Kilo 目录（失败则回退 Pollinations），解析免费 id；
/// 2. 目录里已消失的旧条目 → 移除（这两家是白名单来源，消失即下架）；
/// 3. 池里没有、历史也没探过的新 id → 逐个 1-token 探活，通过才落盘；
/// 4. 有增删则 `catalog::reload_pool()` 热重载，事件流记一条。
pub async fn sync_free_models(log: &CruiseLog) -> SyncReport {
    let mut report = SyncReport::default();
    let client = match reqwest::Client::builder()
        .no_proxy()
        .user_agent("WebToExeLhm-Cruise/9.0 (+https://gitee.com/liuhongming88)")
        .timeout(Duration::from_secs(CATALOG_TIMEOUT_SECS))
        .build()
    {
        Ok(c) => c,
        Err(_) => return report,
    };

    // 1. 拉目录。三个源并发（Kilo 慢目录不再拖住整体），能拉到就并入候选。
    let (kilo_v, openrouter_v, polli_v) = tokio::join!(
        fetch_catalog(&client, KILO_MODELS_URL),
        fetch_catalog(&client, OPENROUTER_MODELS_URL),
        fetch_catalog(&client, POLLI_MODELS_URL)
    );
    let mut candidates: Vec<(SyncSource, String, String)> = Vec::new();
    // 只有「上游自己的权威目录」拉到，才允许据此删除旧条目；
    // OpenRouter 名单只做增量发现（它不等于 Kilo 的完整目录），避免误删 Kilo 独占模型。
    let kilo_authoritative = kilo_v.is_some();
    let polli_authoritative = polli_v.is_some();
    if let Some(v) = kilo_v {
        for (id, name) in parse_free_models(&v) {
            candidates.push((SyncSource::Kilo, id, name));
        }
    }
    if let Some(v) = openrouter_v {
        for (id, name) in parse_free_models(&v) {
            // OpenRouter 名单 → Kilo 免 Key 透传端点探活（Kilo 目录本身经常超时）
            candidates.push((SyncSource::Kilo, id, name));
        }
    }
    if let Some(v) = polli_v {
        for (id, name) in parse_pollinations_models(&v) {
            candidates.push((SyncSource::Pollinations, id, name));
        }
    }
    if candidates.is_empty() {
        log.push(
            "found",
            "",
            "免费模型目录同步：本轮未拉到任何目录（上游超时/网络受限），保留现有池不改动",
        );
        return report;
    }
    // 两个目录可能给出同一个 id（Kilo 自己的目录 + OpenRouter 名单），去重后再探活。
    let mut seen_candidates = HashSet::new();
    candidates.retain(|(src, id, _)| seen_candidates.insert((src.as_str().to_string(), id.clone())));
    report.catalog_models = candidates.len();

    let mut store = load_store();
    let mut live: HashSet<(String, String)> = HashSet::new();
    for (src, id, _) in &candidates {
        live.insert((src.as_str().to_string(), id.clone()));
    }

    // 2. 目录里消失 → 移除（仅当该来源的权威目录本轮拉取成功）。
    let before = store.synced.len();
    store.synced.retain(|e| {
        let authoritative = match e.source.as_str() {
            "pollinations" => polli_authoritative,
            _ => kilo_authoritative,
        };
        !authoritative || live.contains(&(e.source.clone(), e.id.clone()))
    });
    report.removed = before.saturating_sub(store.synced.len());

    // 3. 探活新 id：跳过池内已有的、历史已同步的。
    let mut known: HashSet<String> = super::catalog::pool()
        .iter()
        .map(|m| m.id.clone())
        .collect();
    for e in &store.synced {
        known.insert(e.id.clone());
    }
    let mut probed = 0usize;
    for (src, id, name) in candidates {
        if probed >= PROBE_LIMIT {
            break;
        }
        if known.contains(&id) {
            continue;
        }
        probed += 1;
        if !probe_chat(&client, src, &id).await {
            continue;
        }
        known.insert(id.clone());
        store.synced.push(SyncedModel {
            id,
            name,
            source: src.as_str().to_string(),
            endpoint: src.chat_endpoint().to_string(),
            verified_at: super::quota::today_key(),
        });
        report.added += 1;
    }
    report.newly_probed = probed;
    report.total = store.synced.len();

    store.version = 1;
    store.last_sync_unix = now_unix();
    save_store(&store);

    if report.added > 0 || report.removed > 0 {
        super::catalog::reload_pool();
        log.push(
            "verified",
            "",
            format!(
                "免费模型同步：新入池 {} 个 · 移除已下架 {} 个 · 当前自动同步 {} 个",
                report.added, report.removed, report.total
            ),
        );
    } else {
        log.push(
            "found",
            "",
            format!(
                "免费模型同步：目录 {} 个，无新增（已入池 {} 个）",
                report.catalog_models, report.total
            ),
        );
    }
    report
}

/// 进程内串行锁：后台定时任务与用户「立即扫描」可能同时触发同步，
/// 避免两次同步交叉读写 `synced_models.json`。
fn sync_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

/// 加锁版同步（命令层 / 后台任务统一入口）。
pub async fn sync_free_models_locked(log: &CruiseLog) -> SyncReport {
    let _guard = sync_lock().lock().await;
    sync_free_models(log).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn free_suffix_counts_even_without_pricing() {
        let v = json!({ "data": [{ "id": "foo/bar:free", "name": "Foo Bar" }] });
        assert_eq!(
            parse_free_models(&v),
            vec![("foo/bar:free".to_string(), "Foo Bar".to_string())]
        );
    }

    #[test]
    fn zero_pricing_counts_as_free() {
        let v = json!({
            "data": [
                { "id": "zero", "pricing": { "prompt": "0", "completion": "0" } },
                { "id": "zero-num", "pricing": { "prompt": 0, "completion": 0.0 } },
                { "id": "paid", "pricing": { "prompt": "0.000001", "completion": "0" } },
                { "id": "unknown" }
            ]
        });
        let ids: Vec<String> = parse_free_models(&v).into_iter().map(|(id, _)| id).collect();
        assert_eq!(ids, vec!["zero".to_string(), "zero-num".to_string()]);
    }

    #[test]
    fn parse_dedupes_and_accepts_bare_array() {
        let v = json!([
            { "id": "a:free", "name": "A" },
            { "id": "a:free", "name": "A dup" },
            { "id": "b:free" }
        ]);
        let out = parse_free_models(&v);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].0, "a:free");
        assert_eq!(out[1].1, "b:free", "缺 name 时回退 id");
    }

    #[test]
    fn pollinations_accepts_object_and_string_items() {
        let v = json!([
            { "name": "openai-fast", "description": "x" },
            "openai",
            { "id": "flux" },
            { "description": "no id" }
        ]);
        let ids: Vec<String> = parse_pollinations_models(&v)
            .into_iter()
            .map(|(id, _)| id)
            .collect();
        assert_eq!(ids, vec!["openai-fast", "openai", "flux"]);
    }

    #[test]
    fn malformed_payload_is_empty_not_panic() {
        assert!(parse_free_models(&json!({ "data": "nope" })).is_empty());
        assert!(parse_free_models(&json!(null)).is_empty());
        assert!(parse_pollinations_models(&json!({ "data": [] })).is_empty());
    }

    /// 真机手动验证：拉真实免费目录 + 1-token 探活 + 落盘入池。
    /// 跑法：`cargo test --lib real_free_catalog_sync -- --ignored --nocapture`
    #[tokio::test]
    #[ignore = "requires-net: 依赖外网与免费池，手动执行：cargo test --lib real_free_catalog_sync -- --ignored --nocapture"]
    async fn real_free_catalog_sync() {
        let log = CruiseLog::new();
        let report = sync_free_models_locked(&log).await;
        println!("sync report = {report:?}");
        assert!(
            report.catalog_models > 0,
            "应至少从一家免 Key 目录拉到模型（检查网络 / 上游目录）"
        );
        for e in log.recent(10) {
            println!("[{}] {}", e.kind, e.detail);
        }
    }
}
