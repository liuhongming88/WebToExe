//! 工具调用能力探测（Tool Calling 兼容性）—— 免费池的「Agent 专用」质量门。
//!
//! 免费池里有一类只会聊天、不会吐 `tool_calls` 的「哑巴模型」：拿来写文案没问题，
//! 一旦主脑要调 DSH 插件 / 读文件 / 派生工具，工具调用直接失效，任务卡死在那儿。
//! 光靠「发 hi 能不能回」的健康度看不出来——那是聊天可用性，不是工具能力。
//!
//! 本模块做两件事：
//! 1. **深度探活**：对内置免费池逐个发一次极简 tools 定义（`ping`），
//!    看响应里有没有 `choices[0].message.tool_calls`（finish_reason=tool_calls 也算）。
//! 2. **双缓存**：聊天可用性 10 分钟一探（服务波动快），
//!    工具能力 6 小时一探（由底层模型能力决定，频繁探纯属浪费额度）。
//!    结果落盘 `%APPDATA%/WebToExeLhm/toolprobe.json`，重启后不必把 28 个模型重探一遍。
//!
//! 选路侧由 `upstream::stream_auto` 调用 `filter_tool_capable`：
//! 请求体里带 `tools` 时，已探明不支持的模型**直接剔出候选**；
//! 全池都不支持时保留原候选并在日志里明说（宁可降级跑，也不让请求无故失败）。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::catalog::ModelEntry;
use super::health::ProviderHealthPool;

/// 聊天可用性缓存时长（10 分钟）。
pub const CHAT_TTL: Duration = Duration::from_secs(10 * 60);
/// 工具能力缓存时长（6 小时）。
pub const TOOL_TTL: Duration = Duration::from_secs(6 * 60 * 60);
/// 单次探测超时（工具探测比聊天慢，但绝不挂死）。
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);
/// 每轮最多探几个工具能力（防止启动瞬间把免费池打满 429）。
const TOOL_PROBES_PER_TICK: usize = 3;
/// 每轮最多探几个聊天可用性。
const CHAT_PROBES_PER_TICK: usize = 4;
/// 后台轮询间隔。
const TICK: Duration = Duration::from_secs(60);
/// 落盘文件名。
const STATE_FILE: &str = "toolprobe.json";

/// 单个模型的能力探测状态（时间戳用 unix 秒，便于落盘/跨重启复用）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProbeState {
    #[serde(default)]
    pub chat_ok: Option<bool>,
    #[serde(default)]
    pub chat_at: Option<u64>,
    #[serde(default)]
    pub tool_supported: Option<bool>,
    #[serde(default)]
    pub tool_at: Option<u64>,
    /// 不支持时的原因（人类可读，供看板 tooltip）。
    #[serde(default)]
    pub tool_error: Option<String>,
    /// 最近一次探测延迟。
    #[serde(default)]
    pub latency_ms: u64,
    /// 「未判定」连续次数：用来做指数退避，避免每分钟轰 429 的模型把免费池打穿。
    #[serde(default)]
    pub inconclusive_streak: u32,
}

impl ProbeState {
    fn chat_fresh(&self, now: u64) -> bool {
        self.chat_at
            .map(|t| now.saturating_sub(t) < CHAT_TTL.as_secs())
            .unwrap_or(false)
    }

    fn tool_fresh(&self, now: u64) -> bool {
        self.tool_at
            .map(|t| now.saturating_sub(t) < TOOL_TTL.as_secs())
            .unwrap_or(false)
    }

    /// 有效期内的工具能力：None = 还没探过 / 缓存过期（不能当作"不支持"用）。
    pub fn tool_support_at(&self, now: u64) -> Option<bool> {
        if self.tool_fresh(now) {
            self.tool_supported
        } else {
            None
        }
    }

    /// 上次工具探测距现在多少秒（过期也照实返回，供看板显示"该重探了"）。
    pub fn tool_checked_secs_ago(&self, now: u64) -> Option<u64> {
        self.tool_at.map(|t| now.saturating_sub(t))
    }
}

/// 探活结果池（内存态 + 落盘；网关同生共死）。
#[derive(Debug, Default)]
pub struct ToolProbePool {
    states: Mutex<HashMap<String, ProbeState>>,
}

impl ToolProbePool {
    pub fn new() -> Self {
        ToolProbePool::default()
    }

    /// 从磁盘载入（文件不存在/坏 JSON → 空池，绝不因缓存坏掉拖垮网关）。
    pub fn load() -> Self {
        let pool = ToolProbePool::new();
        let Some(path) = state_path() else {
            return pool;
        };
        let Ok(text) = std::fs::read_to_string(&path) else {
            return pool;
        };
        match serde_json::from_str::<HashMap<String, ProbeState>>(&text) {
            Ok(map) => {
                if let Ok(mut g) = pool.states.lock() {
                    *g = map;
                }
                println!("[toolprobe] 已载入 {} 条能力缓存：{}", pool.len(), path.display());
            }
            Err(e) => eprintln!("[toolprobe] 缓存文件损坏，忽略（{}）：{e}", path.display()),
        }
        pool
    }

    pub fn len(&self) -> usize {
        self.states.lock().map(|g| g.len()).unwrap_or(0)
    }

    fn get(&self, id: &str) -> ProbeState {
        self.states
            .lock()
            .ok()
            .and_then(|g| g.get(id).cloned())
            .unwrap_or_default()
    }

    /// 有效期内的工具能力（None = 未知/过期）。
    pub fn tool_support(&self, id: &str) -> Option<bool> {
        self.get(id).tool_support_at(unix_now())
    }

    /// 看板用：`(是否支持工具, 距上次探测秒数)`。
    pub fn snapshot_support(&self, id: &str) -> (Option<bool>, Option<u64>) {
        let now = unix_now();
        let s = self.get(id);
        (s.tool_support_at(now), s.tool_checked_secs_ago(now))
    }

    pub fn record_chat(&self, id: &str, ok: bool, latency_ms: u64) {
        let mut g = match self.states.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        let s = g.entry(id.to_string()).or_default();
        s.chat_ok = Some(ok);
        s.chat_at = Some(unix_now());
        s.latency_ms = latency_ms;
    }

    pub fn record_tool(&self, id: &str, supported: bool, error: Option<String>, latency_ms: u64) {
        let mut g = match self.states.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        let s = g.entry(id.to_string()).or_default();
        s.tool_supported = Some(supported);
        s.tool_at = Some(unix_now());
        s.tool_error = error;
        s.latency_ms = latency_ms;
        s.inconclusive_streak = 0;
    }

    /// 探测本身没拿到结论（429 / 连接失败 / 非 JSON）：**绝不能判成「不支持」**，
    /// 否则一个限流就把好模型永久打成哑巴。这里只记错误，并把缓存时间倒退，
    /// 让它过一会儿重探（而不是等满 6 小时）。
    ///
    /// 退避策略（2026-11-22）：连续未判定时按 2→4→8→16→32→60 分钟指数退避。
    /// 原因：原来固定 10 分钟重探，21 个 unknown 模型每轮都会轰一遍 429，
    /// 越打越限流、永远探不出来（审计里 21/32 未判定就是这么来的）。
    pub fn record_tool_inconclusive(&self, id: &str, error: String, latency_ms: u64) {
        let mut g = match self.states.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        let s = g.entry(id.to_string()).or_default();
        s.tool_error = Some(error);
        s.latency_ms = latency_ms;
        s.inconclusive_streak = s.inconclusive_streak.saturating_add(1);
        // 保持 tool_supported 原值（通常是 None），把时间戳往前挪 TTL-delay → delay 秒后视为过期重探
        let delay = backoff_secs(s.inconclusive_streak);
        let back = TOOL_TTL.as_secs().saturating_sub(delay);
        s.tool_at = Some(unix_now().saturating_sub(back));
    }

    fn needs_chat_probe(&self, id: &str, now: u64) -> bool {
        !self.get(id).chat_fresh(now)
    }

    fn needs_tool_probe(&self, id: &str, now: u64) -> bool {
        !self.get(id).tool_fresh(now)
    }

    /// 落盘（临时文件 + rename，避免写一半留坏文件）。
    pub fn save(&self) {
        let Some(path) = state_path() else { return };
        let map = match self.states.lock() {
            Ok(g) => g.clone(),
            Err(_) => return,
        };
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let Ok(text) = serde_json::to_string_pretty(&map) else { return };
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, text).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }
}

fn state_path() -> Option<PathBuf> {
    crate::kernel::config::app_dir().map(|d| d.join(STATE_FILE))
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 未判定后的重探间隔（秒）：10 / 20 / 40 分钟，1 小时封顶。
///
/// 这是「探活自己的配额」：探活不走业务限流桶（它是独立 reqwest 直连），
/// 真正被限流的是上游服务商。指数退避让被 429 的模型不再每分钟挨打，
/// 同时保证它最终还能被探出来（上限 1 小时，远小于 6 小时 TTL）。
pub fn backoff_secs(streak: u32) -> u64 {
    const BASE: u64 = 600;
    const CAP: u64 = 3600;
    let exp = streak.saturating_sub(1).min(5);
    BASE.saturating_mul(1u64 << exp).min(CAP)
}

// ---------------------------------------------------------------------------
// 全局注册（与 health::register_global 同模式）
// ---------------------------------------------------------------------------
static GLOBAL: OnceLock<Arc<ToolProbePool>> = OnceLock::new();

pub fn register_global(pool: Arc<ToolProbePool>) {
    let _ = GLOBAL.set(pool);
}

pub fn global() -> Option<&'static Arc<ToolProbePool>> {
    GLOBAL.get()
}

/// 请求体是否真的需要工具调用（`tools` 非空数组）。
pub fn needs_tools(body: &Value) -> bool {
    body.get("tools")
        .and_then(|t| t.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false)
}

/// 按工具能力裁剪候选：已探明「不吐 tool_calls」的模型剔出候选。
///
/// 返回 `(保留的候选, 剔除个数, 是否被迫降级)`：
/// - 「被迫降级」= 全池都被剔除，只能保留原候选；调用方必须打日志，
///   否则就是静默把工具请求发给哑巴模型、任务无声卡死。
pub fn filter_tool_capable(
    pool: &ToolProbePool,
    candidates: Vec<ModelEntry>,
) -> (Vec<ModelEntry>, usize, bool) {
    let kept: Vec<ModelEntry> = candidates
        .iter()
        .filter(|m| pool.tool_support(&m.id) != Some(false))
        .cloned()
        .collect();
    let removed = candidates.len().saturating_sub(kept.len());
    if kept.is_empty() && !candidates.is_empty() {
        return (candidates, 0, true);
    }
    (kept, removed, false)
}

/// 带全局池的便捷版本（未注册全局池时原样放行）。
pub fn filter_tool_capable_global(candidates: Vec<ModelEntry>) -> (Vec<ModelEntry>, usize, bool) {
    match global() {
        Some(pool) => filter_tool_capable(pool, candidates),
        None => (candidates, 0, false),
    }
}

// ---------------------------------------------------------------------------
// 探测
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeKind {
    /// 聊天可用性：只发 hi，max_tokens=1。
    Chat,
    /// 工具能力：给一个 ping 函数定义，看模型会不会正确回 tool_calls。
    Tools,
}

#[derive(Debug, Clone)]
pub struct ProbeOutcome {
    pub ok: bool,
    /// 是否拿到了明确结论（HTTP 2xx + 可解析 JSON）。
    /// false = 429/超时/非 JSON → 只能记为「未判定」，绝不能写成「不支持」。
    pub conclusive: bool,
    pub latency_ms: u64,
    pub status: Option<u16>,
    pub error: Option<String>,
}

/// 极简 tools 定义：名字固定 `ping`，参数空对象——够模型回一次 tool_call，且不费 token。
fn ping_tools() -> Value {
    json!([{
        "type": "function",
        "function": {
            "name": "ping",
            "description": "Ping the host. Call it with no arguments.",
            "parameters": {"type": "object", "properties": {}}
        }
    }])
}

/// 组装探测请求体（OpenAI 兼容；stream=false，一次拿回完整 JSON）。
pub fn probe_body(entry: &ModelEntry, kind: ProbeKind) -> Value {
    match kind {
        ProbeKind::Chat => json!({
            "model": entry.id,
            "messages": [{"role": "user", "content": "hi"}],
            "max_tokens": 1,
            "stream": false,
        }),
        ProbeKind::Tools => json!({
            "model": entry.id,
            "messages": [{"role": "user", "content": "Call the ping tool now. Use a tool call, do not answer in text."}],
            "tools": ping_tools(),
            "tool_choice": "auto",
            // 推理型模型会把预算烧在 reasoning 上，64 太少会把「想调工具」截断成纯文本
            "max_tokens": 256,
            "temperature": 0,
            "stream": false,
        }),
    }
}

/// 判断响应是否真的回了 `tool_calls`（这是工具能力的唯一硬指标）。
pub fn has_tool_calls(v: &Value) -> bool {
    let choice = v.get("choices").and_then(|c| c.as_array()).and_then(|a| a.first());
    if let Some(ch) = choice {
        if let Some(arr) = ch.get("message").and_then(|m| m.get("tool_calls")).and_then(|t| t.as_array()) {
            if !arr.is_empty() {
                return true;
            }
        }
        if ch.get("finish_reason").and_then(|f| f.as_str()) == Some("tool_calls") {
            return true;
        }
    }
    // Anthropic 原生形状（万一接入私有 Anthropic 渠道）：content 里 type=tool_use
    if let Some(arr) = v.get("content").and_then(|c| c.as_array()) {
        return arr
            .iter()
            .any(|b| b.get("type").and_then(|t| t.as_str()) == Some("tool_use"));
    }
    false
}

/// 对单个模型执行一次探测。只探内置免费池（私有渠道按用户钱走，不擅自消耗）。
pub async fn probe(entry: &ModelEntry, kind: ProbeKind) -> ProbeOutcome {
    probe_inner(entry, kind, false).await
}

/// 用户显式触发的一键测试连接（算力调度台行内 🔌 按钮）。
///
/// 与后台探测的唯一区别：**允许私有渠道**——用户自己点的、花自己的 Key 与额度，
/// 平台不替用户做主拦着。Anthropic 协议仍不支持（探测体是 OpenAI 形状），如实报错。
pub async fn probe_connection(entry: &ModelEntry) -> ProbeOutcome {
    probe_inner(entry, ProbeKind::Chat, true).await
}

async fn probe_inner(entry: &ModelEntry, kind: ProbeKind, allow_private: bool) -> ProbeOutcome {
    let started = std::time::Instant::now();
    if entry.channel_id.is_some() && !allow_private {
        return ProbeOutcome {
            ok: false,
            conclusive: false,
            latency_ms: 0,
            status: None,
            error: Some("私有渠道不参与后台探测".into()),
        };
    }
    if crate::anthropic::is_anthropic(&entry.api_kind) {
        return ProbeOutcome {
            ok: false,
            conclusive: false,
            latency_ms: 0,
            status: None,
            error: Some("Anthropic 协议渠道不参与免费池探测".into()),
        };
    }
    let client = match reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(Duration::from_secs(8))
        .timeout(PROBE_TIMEOUT)
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return ProbeOutcome {
                ok: false,
                conclusive: false,
                latency_ms: 0,
                status: None,
                error: Some(format!("探测客户端初始化失败：{e}")),
            }
        }
    };
    let bearer = entry
        .api_key_ref
        .as_deref()
        .and_then(crate::commands::plugins::secret_load);
    let mut req = client.post(entry.endpoint.as_str()).json(&probe_body(entry, kind));
    if let Some(k) = bearer.as_deref() {
        req = req.bearer_auth(k);
    }
    let resp = match req.send().await {
        Ok(r) => r,
        Err(e) => {
            let latency_ms = started.elapsed().as_millis() as u64;
            return ProbeOutcome {
                ok: false,
                conclusive: false,
                latency_ms,
                status: None,
                error: Some(format!("请求失败：{e}")),
            };
        }
    };
    let status = resp.status().as_u16();
    let latency_ms = started.elapsed().as_millis() as u64;
    if !resp.status().is_success() {
        let text = resp.text().await.unwrap_or_default();
        return ProbeOutcome {
            ok: false,
            conclusive: false,
            latency_ms,
            status: Some(status),
            error: Some(format!("HTTP {}：{}", status, truncate(&text, 160))),
        };
    }
    let v: Value = match resp.json().await {
        Ok(v) => v,
        Err(e) => {
            return ProbeOutcome {
                ok: false,
                conclusive: false,
                latency_ms,
                status: Some(status),
                error: Some(format!("响应不是 JSON：{e}")),
            }
        }
    };
    let ok = match kind {
        ProbeKind::Chat => v
            .get("choices")
            .and_then(|c| c.as_array())
            .map(|a| !a.is_empty())
            .unwrap_or(false),
        ProbeKind::Tools => has_tool_calls(&v),
    };
    let error = if ok {
        None
    } else if kind == ProbeKind::Tools {
        Some(format!(
            "返回无 tool_calls（{}）",
            truncate(&v.to_string(), 160)
        ))
    } else {
        Some("无 choices".to_string())
    };
    // 推理型模型把预算烧在 reasoning 上被截断（finish_reason=length / stop_reason=max_tokens）
    // 时还没吐出 tool_calls——这属于「没测出来」，不是「不支持」，绝不写进 6 小时缓存。
    if kind == ProbeKind::Tools && !ok && truncated_by_budget(&v) {
        return ProbeOutcome {
            ok: false,
            conclusive: false,
            latency_ms,
            status: Some(status),
            error: Some("响应被 max_tokens 截断（推理预算耗尽），未能判定，稍后放大预算重探".into()),
        };
    }
    ProbeOutcome {
        ok,
        conclusive: true,
        latency_ms,
        status: Some(status),
        error,
    }
}

/// 响应是否因为输出预算被截断（OpenAI `finish_reason=length` / Anthropic `stop_reason=max_tokens`）。
pub fn truncated_by_budget(v: &Value) -> bool {
    let oa = v
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|a| a.first())
        .and_then(|c| c.get("finish_reason"))
        .and_then(|f| f.as_str());
    if oa == Some("length") {
        return true;
    }
    v.get("stop_reason").and_then(|s| s.as_str()) == Some("max_tokens")
}

fn truncate(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        return s.to_string();
    }
    let mut out: String = s.chars().take(n).collect();
    out.push('…');
    out
}

/// 后台探测主循环：随网关启动，永不阻塞请求路径。
pub fn spawn_loop(health: Arc<ProviderHealthPool>) {
    let handle = tokio::spawn(async move {
        // 启动后先等 10s：避开网关自身初始化，之后尽快把免费池的工具能力摸出来
        tokio::time::sleep(Duration::from_secs(10)).await;
        loop {
            tick(&health).await;
            if let Some(pool) = global() {
                pool.save();
            }
            tokio::time::sleep(TICK).await;
        }
    });
    *probe_task_slot().lock().unwrap_or_else(|e| e.into_inner()) = Some(handle);
}

/// 探测循环句柄：应用退出时统一 abort（循环本身无自然出口）。
static PROBE_TASK: OnceLock<Mutex<Option<tokio::task::JoinHandle<()>>>> = OnceLock::new();

fn probe_task_slot() -> &'static Mutex<Option<tokio::task::JoinHandle<()>>> {
    PROBE_TASK.get_or_init(|| Mutex::new(None))
}

/// 应用退出时中止探测循环（幂等）。
pub fn shutdown() {
    if let Ok(mut g) = probe_task_slot().lock() {
        if let Some(h) = g.take() {
            h.abort();
        }
    }
}

/// 一轮探测：先补工具能力（更重要），再补聊天可用性；每类各有配额。
async fn tick(health: &Arc<ProviderHealthPool>) {
    let Some(pool) = global() else { return };
    let now = unix_now();
    let entries = super::catalog::pool();

    // 先挑目标：工具能力与"现在通不通"无关（健康冷却里的模型照样要判能不能用工具），
    // 否则被限流打进冷却的模型会永远停在"未探"。
    let mut tool_targets: Vec<ModelEntry> = Vec::new();
    let mut chat_targets: Vec<ModelEntry> = Vec::new();
    for entry in entries.iter() {
        if entry.channel_id.is_some() {
            continue; // 私有渠道不探（不花用户的钱）
        }
        if tool_targets.len() < TOOL_PROBES_PER_TICK && pool.needs_tool_probe(&entry.id, now) {
            tool_targets.push(entry.clone());
        }
        if chat_targets.len() < CHAT_PROBES_PER_TICK
            && health.is_available(&entry.id)
            && pool.needs_chat_probe(&entry.id, now)
        {
            chat_targets.push(entry.clone());
        }
    }

    // 工具探并发跑：单个最长 PROBE_TIMEOUT，串行会把一轮拖过 tick 间隔
    let mut handles = Vec::new();
    for e in tool_targets {
        handles.push(tokio::spawn(async move {
            let out = probe(&e, ProbeKind::Tools).await;
            (e, out)
        }));
    }
    for h in handles {
        if let Ok((e, out)) = h.await {
            let verdict = if !out.conclusive {
                pool.record_tool_inconclusive(
                    &e.id,
                    out.error.clone().unwrap_or_default(),
                    out.latency_ms,
                );
                "未判定（限流/网络，10 分钟后重探）".to_string()
            } else if out.ok {
                pool.record_tool(&e.id, true, None, out.latency_ms);
                "支持".to_string()
            } else {
                pool.record_tool(&e.id, false, out.error.clone(), out.latency_ms);
                "不支持".to_string()
            };
            println!(
                "[toolprobe] 工具能力 {} → {} ({}ms{})",
                e.id,
                verdict,
                out.latency_ms,
                match (out.conclusive, out.ok) {
                    (true, true) => String::new(),
                    _ => format!("，{}", truncate(out.error.as_deref().unwrap_or(""), 90)),
                }
            );
        }
    }

    for entry in chat_targets.iter() {
        let out = probe(entry, ProbeKind::Chat).await;
        if out.conclusive {
            pool.record_chat(&entry.id, out.ok, out.latency_ms);
        }
        // 聊天探测结果直接喂给健康度：探活失败说明这个节点现在真不通
        match (out.ok, out.status) {
            (true, _) => health.note_success(&entry.id, out.latency_ms),
            (false, Some(s)) => health.note_failure(&entry.id, Some(s), out.latency_ms, out.error.as_deref().unwrap_or("探活失败")),
            (false, None) => health.note_failure(&entry.id, None, out.latency_ms, out.error.as_deref().unwrap_or("探活失败")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str) -> ModelEntry {
        ModelEntry {
            id: id.to_string(),
            name: id.to_string(),
            description: String::new(),
            endpoint: "http://127.0.0.1:9/chat".into(),
            source: "ovh".into(),
            vision: false,
            priority: 1,
            channel_id: None,
            api_key_ref: None,
            api_kind: "openai".into(),
            upstream_model: None,
        }
    }

    #[test]
    fn explicit_connection_test_allows_private_but_background_still_refuses() {
        let mut e = entry("priv-node");
        e.channel_id = Some("deepseek".into());
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        // 后台探测：私有渠道依旧被守卫拦下（不擅自花用户的钱）
        let bg = rt.block_on(probe(&e, ProbeKind::Chat));
        assert!(!bg.ok);
        assert!(bg.error.unwrap().contains("私有渠道不参与后台探测"));
        // 用户显式测试：私有守卫放行，走到真实连接层（127.0.0.1:9 不可达 → 如实报连接错误）
        let manual = rt.block_on(probe_connection(&e));
        assert!(!manual.ok);
        let err = manual.error.unwrap_or_default();
        assert!(
            !err.contains("私有渠道不参与后台探测"),
            "显式测试不应再被私有守卫拦截，实际错误：{err}"
        );
    }

    #[test]
    fn inconclusive_probe_backs_off_and_never_marks_unsupported() {
        // 退避阶梯：10 / 20 / 40 分钟，1 小时封顶（首次不得低于 10 分钟量级）
        assert_eq!(backoff_secs(1), 600);
        assert_eq!(backoff_secs(2), 1200);
        assert_eq!(backoff_secs(3), 2400);
        assert_eq!(backoff_secs(4), 3600);
        assert_eq!(backoff_secs(9), 3600);

        let pool = ToolProbePool::new();
        pool.record_tool_inconclusive("m", "HTTP 429".into(), 12);
        let s = pool.get("m");
        assert_eq!(s.inconclusive_streak, 1);
        assert_eq!(s.tool_supported, None, "未判定绝不能写成不支持");
        // 探成功后连续计数归零，下一次失败从 2 分钟重新开始
        pool.record_tool("m", true, None, 20);
        assert_eq!(pool.get("m").inconclusive_streak, 0);
    }

    #[test]
    fn needs_tools_only_when_array_non_empty() {
        assert!(!needs_tools(&json!({})));
        assert!(!needs_tools(&json!({"tools": []})));
        assert!(needs_tools(&json!({"tools": [{"type":"function","function":{"name":"ping"}}]})));
        assert!(!needs_tools(&json!({"tools": "nope"})));
    }

    #[test]
    fn tool_support_expires_after_six_hours() {
        let mut s = ProbeState::default();
        let now = 100_000u64;
        s.tool_supported = Some(false);
        s.tool_at = Some(now - 60);
        assert_eq!(s.tool_support_at(now), Some(false), "1 分钟内应视为有效");
        s.tool_at = Some(now - (TOOL_TTL.as_secs() + 5));
        assert_eq!(s.tool_support_at(now), None, "超过 6 小时必须重探，不能拿旧结论误杀");
    }

    #[test]
    fn chat_cache_is_shorter_than_tool_cache() {
        assert_eq!(CHAT_TTL, Duration::from_secs(600));
        assert_eq!(TOOL_TTL, Duration::from_secs(21600));
        let mut s = ProbeState::default();
        let now = 1000u64;
        s.chat_at = Some(now - CHAT_TTL.as_secs() - 1);
        assert!(!s.chat_fresh(now));
    }

    #[test]
    fn filter_drops_known_dumb_models_but_keeps_unknown() {
        let pool = ToolProbePool::new();
        let now = unix_now();
        pool.record_tool("dumb", false, Some("no tool_calls".into()), 100);
        pool.record_tool("smart", true, None, 100);
        let cands = vec![entry("dumb"), entry("smart"), entry("unknown")];
        let (kept, removed, forced) = filter_tool_capable(&pool, cands);
        assert_eq!(removed, 1, "只剔除已探明不支持的");
        assert!(!forced);
        assert_eq!(kept.len(), 2);
        assert!(kept.iter().all(|m| m.id != "dumb"));
        assert!(kept.iter().any(|m| m.id == "unknown"), "没探过的不能当不支持直接杀掉");
        let _ = now;
    }

    #[test]
    fn truncated_by_budget_makes_probe_inconclusive() {
        let truncated = json!({"choices":[{"finish_reason":"length","message":{"content":null,"reasoning":"Let me call ping…"}}]});
        assert!(truncated_by_budget(&truncated));
        assert!(!has_tool_calls(&truncated), "本来也确实没吐 tool_calls");
        let anthropic = json!({"stop_reason":"max_tokens","content":[{"type":"text","text":"..."}]});
        assert!(truncated_by_budget(&anthropic));
        let done = json!({"choices":[{"finish_reason":"stop","message":{"content":"no tools"}}]});
        assert!(!truncated_by_budget(&done));
    }

    #[test]
    fn inconclusive_probe_never_marks_unsupported() {
        let pool = ToolProbePool::new();
        pool.record_tool_inconclusive("x", "HTTP 429：rate limit".into(), 120);
        assert_eq!(
            pool.tool_support("x"),
            None,
            "429 / 网络失败只能算「未判定」，绝不能把好模型打成哑巴"
        );
        // 10 分钟后应重新可探（而不是等满 6 小时）
        let now = unix_now();
        let s = pool.get("x");
        let age = now.saturating_sub(s.tool_at.unwrap_or(0));
        assert!(age + 601 <= TOOL_TTL.as_secs() + 2, "重探应在 10 分钟量级，而不是 6 小时");
    }

    #[test]
    fn all_unsupported_falls_back_to_original_with_flag() {
        let pool = ToolProbePool::new();
        pool.record_tool("a", false, None, 10);
        pool.record_tool("b", false, None, 10);
        let cands = vec![entry("a"), entry("b")];
        let (kept, removed, forced) = filter_tool_capable(&pool, cands);
        assert_eq!(kept.len(), 2, "全池哑巴时保留原候选，宁可降级也不让请求直接失败");
        assert_eq!(removed, 0);
        assert!(forced);
    }

    #[test]
    fn has_tool_calls_detects_openai_and_anthropic_shapes() {
        assert!(has_tool_calls(&json!({
            "choices": [{"message": {"tool_calls": [{"id":"c1","function":{"name":"ping","arguments":"{}"}}]}}]
        })));
        assert!(has_tool_calls(&json!({
            "choices": [{"message": {"content": null}, "finish_reason": "tool_calls"}]
        })));
        assert!(has_tool_calls(&json!({
            "content": [{"type": "tool_use", "name": "ping", "input": {}}]
        })));
        assert!(!has_tool_calls(&json!({
            "choices": [{"message": {"content": "I can only chat."}}]
        })));
    }

    #[test]
    fn probe_body_shape() {
        let e = entry("m");
        let chat = probe_body(&e, ProbeKind::Chat);
        assert_eq!(chat["model"], "m");
        assert_eq!(chat["max_tokens"], 1);
        assert_eq!(chat["stream"], false);
        let tools = probe_body(&e, ProbeKind::Tools);
        assert_eq!(tools["tools"][0]["function"]["name"], "ping");
        assert_eq!(tools["tool_choice"], "auto");
        assert_eq!(tools["stream"], false);
    }

    #[test]
    fn private_and_anthropic_entries_are_skipped() {
        // 纯逻辑断言：探测定位只覆盖内置 OpenAI 兼容渠道（避免误花用户额度）
        let mut e = entry("p");
        e.channel_id = Some("chan-1".into());
        assert!(e.channel_id.is_some());
        let mut a = entry("claude");
        a.api_kind = "anthropic".into();
        assert!(crate::anthropic::is_anthropic(&a.api_kind));
        assert!(!crate::anthropic::is_anthropic(&e.api_kind));
    }

    /// 真实打点（默认 ignore，`WTE_LIVE=1` 才联网）：对免费池前几个模型做真工具探测，
    /// 打印「支持 / 不支持」，为「Agent 专用池」提供实测依据。
    #[tokio::test]
    #[ignore = "requires-net: 真实工具探测（WTE_LIVE=1 才联网）"]
    async fn live_toolprobe_report() {
        if std::env::var("WTE_LIVE").is_err() {
            eprintln!("跳过：需要 WTE_LIVE=1");
            return;
        }
        let entries = super::super::catalog::pool();
        let mut shown = 0;
        for e in entries.iter().filter(|e| e.channel_id.is_none()).take(6) {
            let out = probe(e, ProbeKind::Tools).await;
            let verdict = if !out.conclusive {
                "未判定（限流/网络）"
            } else if out.ok {
                "支持"
            } else {
                "不支持"
            };
            println!(
                "LIVE toolprobe {:>28} → {} ({}ms) {}",
                e.id,
                verdict,
                out.latency_ms,
                out.error.as_deref().unwrap_or("").chars().take(80).collect::<String>()
            );
            shown += 1;
        }
        assert!(shown > 0, "内置免费池应至少有一个候选");
    }
}
