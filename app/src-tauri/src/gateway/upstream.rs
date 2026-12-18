//! 上游调用 + SSE 透传（V6.2.0 网关引擎原生化 · 模块 1 之流式转发核心）
//!
//! 关键设计：上游（kilo / pollinations / OVH）返回的 SSE 字节流【原样透传】——
//! 不解析、不重编码、不落地缓冲，实现方案要求的「中间不缓冲、零延迟」。
//! 只有 auto/fast 需要「试首字」判断，命中后才把「首块 + 剩余流」透传。

use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use futures_util::stream;
use futures_util::StreamExt;
use serde_json::{json, Value};

use super::budget::{self, BudgetLedger};
use super::catalog::{self, ModelEntry};
use super::circuit::CircuitBreaker;
use super::health::ProviderHealthPool;
use crate::quota_core::{self, Reservation, SettleGuard};
use crate::route::complexity::ModelTier;
use super::quota::estimate_tokens;
use super::ratelimit::RateLedger;

/// 免 Key 自动切换的候选尝试上限（POC：OVH 匿名档最快，先试 6 个足够覆盖）
const AUTO_ATTEMPTS: usize = 6;
/// 调用方没给 `x-wte-budget-ms` 时的总时限（免费池首字普遍 15-20s，给到能试 3 个节点）。
const NO_BUDGET_TOTAL: Duration = Duration::from_secs(75);
/// 是否允许 auto 使用用户私有（付费）渠道。默认关闭：平台只在免费池内自动调度，
/// 充值额度必须由用户显式授权后才参与候选，绝不在后台静默扣费。
static ALLOW_PAID_CHANNELS: AtomicBool = AtomicBool::new(false);
/// 付费授权落盘只读一次（首次判定时加载），之后以内存态为准。
static PAID_LOADED: std::sync::Once = std::sync::Once::new();

/// 授权状态落盘位置：与 upstreams.json 同目录（`%APPDATA%/WebToExeLhm/`），升级不丢。
pub fn paid_config_path() -> std::path::PathBuf {
    crate::toolchain::manager::app_data_root().join("paid_channels.json")
}

/// 首次访问时从磁盘恢复授权状态。旧行为（不落盘、靠前端启动回灌）在「无前端场景」
/// （托盘常驻 / 无人值守 / 重启后先跑任务）会静默退回免费池，这里补上持久层。
fn load_paid_once() {
    PAID_LOADED.call_once(|| {
        let allow = std::fs::read_to_string(paid_config_path())
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.get("allow").and_then(|b| b.as_bool()))
            .unwrap_or(false);
        ALLOW_PAID_CHANNELS.store(allow, Ordering::Relaxed);
    });
}

pub fn allow_paid_channels() -> bool {
    load_paid_once();
    ALLOW_PAID_CHANNELS.load(Ordering::Relaxed)
}

pub fn set_allow_paid_channels(allow: bool) {
    ALLOW_PAID_CHANNELS.store(allow, Ordering::Relaxed);
    // 落盘失败不阻断授权本身：内存态已生效，本次运行照常按新授权调度
    let path = paid_config_path();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let body = json!({ "allow": allow }).to_string();
    if let Err(e) = std::fs::write(&path, body) {
        eprintln!("[gateway-rust] 付费渠道授权落盘失败（{path:?}）：{e}");
    }
}

/// 按授权状态裁剪候选：未授权时私有渠道一律不进入 auto 候选链。
pub fn selectable_candidates(candidates: Vec<ModelEntry>, allow_paid: bool) -> Vec<ModelEntry> {
    if allow_paid {
        return candidates;
    }
    candidates
        .into_iter()
        .filter(|m| m.channel_id.is_none())
        .collect()
}

/// 经济路由档位偏好（L6 能力 6）：
/// 简单任务先用轻量模型、难任务先用强档；该档没可用候选时按 `降级顺延` 顺序
/// 自动落到相邻档，绝不因为"档里没模型"就请求失败。
///
/// **只重排调用方给的候选，不新增任何条目**——所以必须先用 `selectable_candidates`
/// 裁过红线再调这里，否则等于绕开付费授权。对 `None` 档原样返回（保持旧行为）。
pub fn tier_preferred(candidates: Vec<ModelEntry>, tier: Option<ModelTier>) -> Vec<ModelEntry> {
    let Some(tier) = tier else {
        return candidates;
    };
    let want: u8 = match tier {
        ModelTier::Cheap => 0,
        ModelTier::Mid => 1,
        ModelTier::Strong => 2,
    };
    // 顺延顺序：本档 → 相邻档 → 剩下那档（不许留空，免费用尽也要能降级跑完）
    let order: [u8; 3] = match want {
        0 => [0, 1, 2],
        1 => [1, 2, 0],
        _ => [2, 1, 0],
    };
    let mut out: Vec<ModelEntry> = Vec::with_capacity(candidates.len());
    for cap in order {
        out.extend(
            candidates
                .iter()
                .filter(|m| catalog::capability_tier(&m.id) == cap)
                .cloned(),
        );
    }
    out
}
/// 推理模型降权（V9.3.2 · 免费额度保护）：
/// 把 `catalog::is_reasoning_model` 命中的候选整体挪到链尾——保留兜底能力，
/// 但绝不让它抢在链首先撞。动机见 `catalog::is_reasoning_model` 注释
/// （一次请求 31.7 万 token、单日超配额 75 倍的真事故）。
///
/// 唯一允许推理模型排前面的场景：**档位是 Strong 且不是 fast 通道**。
/// 理由：难任务确实需要长链推理；而 fast 通道首字超时只有 12s、最多试 4 个候选，
/// 推理模型几乎必然超时，留着先撞等于白烧 12s 再降级；cheap/mid 用推理模型
/// 则是花大钱办小事。
///
/// 纯重排，不增删候选：候选数不变，全池都是推理模型时顺序原样返回（宁可慢也不失败）。
pub fn deprioritize_reasoning(
    candidates: Vec<ModelEntry>,
    tier: Option<ModelTier>,
    fast: bool,
) -> Vec<ModelEntry> {
    if matches!(tier, Some(ModelTier::Strong)) && !fast {
        return candidates;
    }
    let (mut plain, reasoning): (Vec<ModelEntry>, Vec<ModelEntry>) = candidates
        .into_iter()
        .partition(|m| !catalog::is_reasoning_model(&m.id));
    if !reasoning.is_empty() && !plain.is_empty() {
        eprintln!(
            "[gateway] 推理模型后移（档位 {} / fast={}）：{}",
            tier.map(|t| t.as_str().to_string())
                .unwrap_or_else(|| "未指定".into()),
            fast,
            reasoning
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        );
    }
    plain.into_iter().chain(reasoning).collect()
}

/// auto 首字超时（普通 / fast）
const FIRST_TOKEN_TIMEOUT: Duration = Duration::from_secs(30);
const FAST_FIRST_TOKEN_TIMEOUT: Duration = Duration::from_secs(12);
/// 单次上游请求总超时
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(120);
/// 单次上游 TCP/TLS 连接超时（防 DNS/握手挂死；独立于整体超时，快速暴露连接层问题）
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// 上游调用失败（带人类可读信息 + 是否限流 + HTTP 状态码，供 auto 冷却/健康度判断）
#[derive(Debug, Clone)]
pub struct ChatFailure {
    pub message: String,
    pub rate_limited: bool,
    /// HTTP 状态码（None = 连接层失败：DNS/超时/TLS 握手）。
    /// 健康度池据此判断是否降级：5xx / 429 / None → Degraded 5 分钟。
    pub status: Option<u16>,
}

impl ChatFailure {
    fn new(message: impl Into<String>) -> Self {
        ChatFailure { message: message.into(), rate_limited: false, status: None }
    }
    /// 带 HTTP 状态码的失败（5xx / 4xx 区分；429 自动标记限流）。
    fn with_status(message: impl Into<String>, status: u16) -> Self {
        ChatFailure {
            message: message.into(),
            rate_limited: status == 429,
            status: Some(status),
        }
    }
}

/// 免 Key 池条目 → 上游请求。OpenAI 兼容 body 原样转发（model 字段按需覆写）；
/// `apiKind: anthropic` 的私有渠道自动翻译成 Messages API（端点 / body / 鉴权）。
async fn call_upstream(
    entry: &ModelEntry,
    mut body: Value,
) -> Result<reqwest::Response, ChatFailure> {
    let anthropic = crate::anthropic::is_anthropic(&entry.api_kind);
    // model 字段覆写为目录 id（auto/fast 候选时前端传的是 "auto"/"fast"，上游不识别）；
    // 统一强制 stream:true —— 网关内部永远向上游请求流式（对齐 free-gateway.js 做法：
    // 客户端非流式由网关聚合 SSE 后返回 JSON，上游一律走 SSE）。
    if let Some(m) = body.as_object_mut() {
        m.insert(
            "model".into(),
            json!(entry
                .upstream_model
                .as_deref()
                .unwrap_or(entry.id.as_str())),
        );
        m.insert("stream".into(), json!(true));
        // 剥离网关内部专用字段（stage 等），避免原样透传给上游：
        // 实测 OVH 匿名上游对扩展参数 `stage:module` 返回 400
        //   feature 'extra arguments: {"stage":"module"}' is not currently supported
        // → 免费池全灭 → 502 upstream_failed → 主脑被迫降级，生成不稳。
        // stage 是 brain.rs 的分阶段路由标记（architect/module/race/repair），
        // 仅供网关内部选模型用，绝不应当发送给上游。
        m.remove("stage");
    }
    // Anthropic 原生渠道：OpenAI body → Messages body（system 抽取 / tool_use / max_tokens 必填）
    let payload = if anthropic {
        crate::anthropic::to_anthropic_body(&body, ANTHROPIC_MAX_TOKENS)
    } else {
        body
    };
    let endpoint = if anthropic {
        crate::anthropic::messages_endpoint(&entry.endpoint)
    } else {
        entry.endpoint.clone()
    };
    // 免 Key 上游（OVH 匿名档）强制直连：实测 OVH 直连 200，而走系统代理反而失败
    // （网关进程环境变量 HTTP_PROXY 可能指向已失效端口 → 免费池全灭 → 502 upstream_failed）。
    // 对齐 brain.rs 客户端侧 is_direct_host + no_proxy 的既定策略，从根上消除 502。
    let mut req = reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(CONNECT_TIMEOUT)
        .build()
        .map_err(|e| ChatFailure::new(format!("上游客户端初始化失败：{e}")))?
        .post(endpoint.as_str())
        .json(&payload)
        .timeout(UPSTREAM_TIMEOUT);
    // 鉴权（V8.1 多源聚合）：
    // - 渠道带 apiKeyRef → 解密 secrets/<ref>.bin（DPAPI）注入私有 Key；
    // - 其余免 Key 通道（OVH 匿名档 / kilo / pollinations）不加任何凭据。
    let entry_key = entry
        .api_key_ref
        .as_deref()
        .and_then(crate::commands::plugins::secret_load);
    let bearer = entry_key.as_deref();
    if anthropic {
        // Anthropic 版本头必须始终携带；x-api-key 仅在拿到 Key 时注入（本地免 Key 代理可留空）
        req = req.header("anthropic-version", crate::anthropic::ANTHROPIC_VERSION);
        if let Some(k) = bearer {
            req = req.header("x-api-key", k);
        }
    } else if let Some(k) = bearer {
        req = req.bearer_auth(k);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| {
            // 完整 error 落控制台（超时/连接/DNS/TLS 握手各归其因，杜绝裸 502 甩锅）
            eprintln!(
                "[gateway] 上游请求失败 {} -> {}: {:?}",
                entry.id, endpoint, e
            );
            ChatFailure::new(format!("上游请求失败（{}）：{e}", entry.id))
        })?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body_text = resp.text().await.unwrap_or_default();
        eprintln!(
            "[gateway] 上游 HTTP 非 2xx {} -> {}: {} {}",
            entry.id,
            endpoint,
            status,
            truncate(&body_text, 200)
        );
        let rate = status.as_u16() == 429;
        let msg = format!("{} 上游 HTTP {}：{}", entry.id, status, truncate(&body_text, 200));
        let _ = rate;
        return Err(ChatFailure::with_status(msg, status.as_u16()));
    }
    Ok(resp)
}

/// Anthropic 请求的 max_tokens 兜底（Messages API 要求必填）。
const ANTHROPIC_MAX_TOKENS: u32 = 8192;

/// Anthropic SSE 逐行翻译状态（保持流式：不缓冲整段响应）。
struct AnthropicStream {
    inner: std::pin::Pin<
        Box<dyn futures_util::Stream<Item = Result<Bytes, reqwest::Error>> + Send>,
    >,
    buf: String,
    pending: VecDeque<Bytes>,
    translator: crate::anthropic::SseTranslator,
    ended: bool,
}

impl AnthropicStream {
    fn drain_lines(&mut self) {
        while let Some(pos) = self.buf.find('\n') {
            let line = self.buf[..pos].trim_end_matches('\r').to_string();
            self.buf.drain(..=pos);
            self.push_line(&line);
        }
    }

    fn push_line(&mut self, line: &str) {
        let Some(data) = line.trim_start().strip_prefix("data:") else {
            return;
        };
        let data = data.trim();
        if data.is_empty() {
            return;
        }
        if let Ok(ev) = serde_json::from_str::<Value>(data) {
            for f in self.translator.translate(&ev) {
                self.pending.push_back(Bytes::from(f));
            }
        }
    }
}

/// 上游响应 → OpenAI 兼容字节流。Anthropic 走 SSE 翻译，其余原样透传。
fn upstream_body(entry: &ModelEntry, resp: reqwest::Response) -> Body {
    if !crate::anthropic::is_anthropic(&entry.api_kind) {
        let bytes = resp.bytes_stream().map(|b| b.map_err(axum::Error::new));
        return Body::from_stream(bytes);
    }
    let state = AnthropicStream {
        inner: Box::pin(resp.bytes_stream()),
        buf: String::new(),
        pending: VecDeque::new(),
        translator: crate::anthropic::SseTranslator::new(),
        ended: false,
    };
    let out = stream::unfold(state, |mut st| async move {
        loop {
            if let Some(chunk) = st.pending.pop_front() {
                return Some((Ok::<Bytes, axum::Error>(chunk), st));
            }
            if st.ended {
                return None;
            }
            match st.inner.next().await {
                Some(Ok(bytes)) => {
                    st.buf.push_str(&String::from_utf8_lossy(&bytes));
                    st.drain_lines();
                }
                Some(Err(e)) => {
                    st.ended = true;
                    return Some((Err(axum::Error::new(e)), st));
                }
                None => {
                    if !st.buf.trim().is_empty() {
                        let line = std::mem::take(&mut st.buf);
                        st.push_line(&line);
                    }
                    if !st.translator.is_done() {
                        st.pending.push_back(Bytes::from_static(b"data: [DONE]\n\n"));
                    }
                    st.ended = true;
                }
            }
        }
    });
    Body::from_stream(out)
}

/// 首块是否含有效增量内容（排除空 delta / [DONE] / 纯 role 帧）
fn first_block_has_content(text: &str) -> bool {
    let has_data = text.contains("\"delta\"") || text.contains("\"content\"");
    let not_done = !text.contains("[DONE]");
    let has_payload = text.contains("data:");
    has_data && not_done && has_payload
}

fn truncate(s: &str, n: usize) -> String {
    if s.len() <= n {
        s.to_string()
    } else {
        // s[..n] 按字节切：n 落进中文（3 字节/字）中间会 panic（真机：中文 body 直接崩）。
        // 取「≤n 的最后一个字符边界」再切，只多不损。
        let boundary = s
            .char_indices()
            .map(|(i, _)| i)
            .take_while(|&i| i <= n)
            .last()
            .unwrap_or(0);
        let mut out = s[..boundary].to_string();
        out.push_str("…");
        out
    }
}

/// 上游主机指纹（`scheme://host`，忽略路径/查询）。
///
/// 同一主机下的模型共用同一个匿名额度池：OVH 一个模型 429，其它 OVH 模型也一定 429。
/// `stream_auto` 因此按主机整体跳过，避免把预算浪费在同一个被限流的上游上。
pub fn endpoint_host_id(endpoint: &str) -> String {
    let trimmed = endpoint.trim();
    let after_scheme = trimmed.split("://").nth(1).unwrap_or(trimmed);
    let host = after_scheme.split('/').next().unwrap_or(after_scheme);
    host.split('?').next().unwrap_or(host).to_ascii_lowercase()
}

/// 厂商级预算键（同渠道各模型共用一个额度池）。
fn entry_budget_key(entry: &ModelEntry) -> String {
    budget::budget_key(&entry.source, entry.channel_id.as_deref())
}

/// 四维账本键：与厂商预算同口径（同 source / 私有 channel 共用 RPM·TPM 池）。
fn entry_dim4_key(entry: &ModelEntry) -> String {
    entry_budget_key(entry)
}

/// 四维闸：按本次预估 Token 精确判定能否打该渠道；拦下则换节点。
fn check_dim4(entry: &ModelEntry, want_tokens: u64) -> Result<(), String> {
    let Some(led) = super::quota::dim4_global() else {
        return Ok(());
    };
    let key = entry_dim4_key(entry);
    let lim = super::quota::dim4_limits_for(&key, entry.channel_id.is_some());
    led.allow(&key, lim, want_tokens).map_err(|b| {
        format!(
            "{} 四维账本 {} 已满（本次约 {want_tokens} Token），自动切下一节点。",
            entry.id,
            b.label()
        )
    })
}

fn record_dim4_request(entry: &ModelEntry) {
    if let Some(led) = super::quota::dim4_global() {
        led.record_request(&entry_dim4_key(entry));
    }
}

fn record_dim4_tokens(key: &str, tokens: u64) {
    if let Some(led) = super::quota::dim4_global() {
        led.record_tokens(key, tokens);
    }
}

/// 把响应字节流包装成「按字节估算 token → 记入厂商预算」的流，透传内容原样不变。
fn count_budget(body: Body, ledger: Arc<BudgetLedger>, key: String) -> Body {
    let dim4_key = key.clone();
    let counted = body.into_data_stream().inspect(move |chunk| {
        if let Ok(bytes) = chunk {
            let est = estimate_tokens(bytes.len());
            if est > 0 {
                ledger.add_tokens(&key, est);
                record_dim4_tokens(&dim4_key, est);
            }
        }
    });
    Body::from_stream(counted)
}

// ---------------------------------------------------------------------------
// 额度内核 v2（`quota_core`）接入口
//
// 裁决铁律：**网关侧不允许任何绕过记账的通道**。
// v2 开启时，每次上游请求都必须先 `reserve_channel` 拿到预留才允许发请求；
// 流结束/断开统一由 `SettleGuard` 结算（拿不到 usage 就按字节估），失败则归还。
// v2 关闭（`WTE_QUOTA_V2=0`）时整段退化成旧的 `BudgetLedger`，可一键回退。
// ---------------------------------------------------------------------------

fn quota_v2_active() -> bool {
    quota_core::enabled() && quota_core::global().is_some()
}

/// 渠道额度 scope（与 `budget::budget_key` 同键，保证组与组之间不串味）。
fn entry_quota_scope(entry: &ModelEntry) -> String {
    quota_core::provider_scope(&entry_budget_key(entry))
}

/// 本次请求要预留多少 Token（请求体字节 / 4，封顶见 `MAX_RESERVE_PER_CALL`）。
fn wanted_tokens(body: &Value) -> u64 {
    let bytes = serde_json::to_string(body).map(|s| s.len()).unwrap_or(0);
    quota_core::estimate_prompt_tokens(bytes)
}

/// 渠道额度闸：拿到预留才放行；拿不到就带理由跳过（绝不发上游请求）。
///
/// **设备父闸只在 router 记一次**：router 已按整次请求预留并在流结束时结算，
/// 这里再 `counts_device=true` 会把同一请求记两遍（实测一次请求扣 2.9万+3万，
/// 5 次就把每日 10 万额度打穿）。渠道层只守自己的 provider 子窗口。
fn reserve_entry_quota(entry: &ModelEntry, body: &Value) -> Result<Option<Reservation>, String> {
    if !quota_v2_active() {
        return Ok(None);
    }
    let scope = entry_quota_scope(entry);
    let label = format!("{} 渠道水位", entry.id);
    match quota_core::reserve_channel(&scope, &label, wanted_tokens(body), false) {
        Ok(r) => Ok(r),
        Err(e) => Err(e.message()),
    }
}

/// v2 流式结算包装：按流过字节估算，`Drop` 时结算（断流也不漏账）。
///
/// 同时从 SSE 里捡 `usage.total_tokens`：**字节估算会把 SSE 包装和整段思考链算进去**
/// （实测「只回两个字」被估成 4.9k token、放大 60 倍，一天就能把免费额度烧完）。
/// 拿到上游真值就以真值为准，估算只做兜底。
fn count_quota_v2(body: Body, guard: Arc<SettleGuard>, dim4_key: String) -> Body {
    let mut tail: Vec<u8> = Vec::with_capacity(160);
    let counted = body.into_data_stream().inspect(move |chunk| {
        if let Ok(bytes) = chunk {
            guard.add_bytes(bytes.len());
            let est = estimate_tokens(bytes.len());
            if est > 0 {
                record_dim4_tokens(&dim4_key, est);
            }
            if let Some(total) = scan_total_tokens(&mut tail, bytes) {
                guard.set_usage(total);
            }
        }
    });
    Body::from_stream(counted)
}

/// 从 SSE 字节流里找 `"total_tokens":<n>`（跨 chunk 边界靠尾部残留兜住）。
/// 返回最近一次出现的值（usage 是本次请求的累计总量）。
fn scan_total_tokens(tail: &mut Vec<u8>, chunk: &[u8]) -> Option<u64> {
    const KEY: &[u8] = b"\"total_tokens\":";
    tail.extend_from_slice(chunk);
    let mut found: Option<u64> = None;
    let mut from = 0usize;
    while let Some(rel) = tail[from..]
        .windows(KEY.len())
        .position(|w| w == KEY)
    {
        let start = from + rel + KEY.len();
        let mut i = start;
        while i < tail.len() && (tail[i] == b' ' || tail[i] == b'"') {
            i += 1;
        }
        let dstart = i;
        while i < tail.len() && tail[i].is_ascii_digit() {
            i += 1;
        }
        if i > dstart {
            if let Ok(s) = std::str::from_utf8(&tail[dstart..i]) {
                if let Ok(v) = s.parse::<u64>() {
                    found = Some(v);
                }
            }
        }
        from = start;
    }
    // 只留尾部一段，避免长流把缓冲无限撑大（key 长度 + 数字留足余量）
    if tail.len() > 128 {
        let cut = tail.len() - 128;
        tail.drain(0..cut);
    }
    found
}

/// 长时不可用（免费额度耗尽的固定话术 / 地区封锁）：在失败记账之后把冷却延长到 30 分钟。
///
/// 为什么必须单独做：这类失败的状态码往往就是 429（地区封锁是 403），只按状态码处置得到的是
/// 30 秒短冷却——30 秒后又把同一个已经"今天没额度"的节点选出来再撞一次 429。这就是免费池
/// 「老是 429」的真实来源。延长后它退出常规轮询，只有在其它节点都不可用时才被半开探测一次。
fn note_long_unavailable(
    circuit: &CircuitBreaker,
    health: &ProviderHealthPool,
    key: &str,
    ms: u64,
    msg: &str,
    status: Option<u16>,
) {
    use crate::gateway::cruise::{classify, FailureKind};
    if matches!(classify(status, msg), FailureKind::Cooldown { long: true }) {
        // 首次命中就直接 6 小时硬冷宫（health 决定调度是否放行，circuit 决定快速失败），
        // 不再走「30 分钟冷却 → 到期必回同一个死节点」的老路。
        health.note_hard_block(key, ms, msg);
        circuit.record_hard_block(key);
    }
}

/// 具体模型：POST 上游 → SSE 字节流原样透传。
///
/// 四重保护（依次）：
/// 1. 熔断：该渠道在冷宫 → 快速失败（不挂起 30s）；
/// 2. 频控：本渠道窗口内请求超阈值 → 跳过（保护 IP 不被封）；
/// 3. 健康度：该渠道降级中（5xx/429 冷却）→ 跳过；
/// 4. 厂商预算：该渠道今日 Token 额度用尽 → 跳过（防单厂商被吃干）。
/// 成功记健康缓存 + 延迟 EMA + 消耗预算；失败按状态码决定是否降级。
pub async fn stream_model(
    entry: &ModelEntry,
    body: Value,
    circuit: &CircuitBreaker,
    health: &ProviderHealthPool,
    rate: &RateLedger,
    budget: &Arc<BudgetLedger>,
) -> Result<Body, ChatFailure> {
    if !circuit.allow(&entry.id) {
        return Err(ChatFailure::new(format!(
            "{} 渠道正在熔断冷宫（连续失败退避中），已跳过以保护免费池。",
            entry.id
        )));
    }
    if !rate.allow(&entry.id) {
        return Err(ChatFailure::new(format!(
            "{} 渠道频控已达上限（本窗口 {} 次），跳过以保护 IP。",
            entry.id,
            rate.used(&entry.id)
        )));
    }
    if !health.is_available(&entry.id) {
        return Err(ChatFailure::new(format!(
            "{} 渠道健康度降级（5xx/429 冷却中），已跳过。",
            entry.id
        )));
    }
    // 主机级闸：同 endpoint 的账号级失败（429/402/5xx）已把整台主机冷却掉，
    // 这里不再让兄弟模型逐个撞墙（OVH 一家 28 款的老问题）。
    let host = endpoint_host_id(&entry.endpoint);
    if !health.host_available(&host) {
        return Err(ChatFailure::new(format!(
            "{} 所在主机 {} 处于账号级冷却（限流/欠费/故障），已跳过。",
            entry.id, host
        )));
    }
    let bkey = entry_budget_key(entry);
    // 额度闸：v2 开启时走两阶段账本（拿不到预留就不发请求）；关闭时退回旧内存水位。
    let mut ticket = match reserve_entry_quota(entry, &body) {
        Ok(t) => t,
        Err(msg) => return Err(ChatFailure::new(msg)),
    };
    let v2 = ticket.is_some();
    if !v2 && !budget.allow(&bkey) {
        return Err(ChatFailure::new(format!(
            "{} 所在渠道今日免费额度已用尽（{} Token）。请改用 auto 自动切换到其它免费渠道。",
            entry.id,
            budget.used(&bkey)
        )));
    }
    // 四维：按本次 prompt 估算 Token 精确闸门（TPM/TPD 级切节点）
    let want = wanted_tokens(&body);
    if let Err(msg) = check_dim4(entry, want) {
        quota_core::release(ticket.take());
        return Err(ChatFailure::new(msg));
    }
    record_dim4_request(entry);
    let t0 = Instant::now();
    // Rust 网关 #2 首字超时：指名模型路径（router 直接调 stream_model）此前只靠 reqwest 的
    // .timeout(120s) 兜底，上游「接受连接但不吐响应头」会挂满 120s（auto 路径有
    // FIRST_TOKEN_TIMEOUT，指名路径没有）。这里与 auto 同口径：30s 内不出响应头即判失败，
    // 让健康度冷却该节点并快速换下一个，而不是让用户白等两分钟。
    let called = tokio::time::timeout(FIRST_TOKEN_TIMEOUT, call_upstream(entry, body)).await;
    let upstream = match called {
        Ok(r) => r,
        Err(_) => Err(ChatFailure::new(format!(
            "{} 首字超时（>{:?}）",
            entry.id, FIRST_TOKEN_TIMEOUT
        ))),
    };
    match upstream {
        Ok(resp) => {
            let ms = t0.elapsed().as_millis() as u64;
            circuit.record_success(&entry.id);
            health.note_success(&entry.id, ms);
            // Anthropic 渠道在这里完成 SSE → OpenAI 帧翻译，其余渠道原样透传
            let body = upstream_body(entry, resp);
            match ticket.take().and_then(quota_core::settle_guard) {
                Some(guard) => Ok(count_quota_v2(body, guard, bkey.clone())),
                None => Ok(count_budget(body, budget.clone(), bkey)),
            }
        }
        Err(e) => {
            let ms = t0.elapsed().as_millis() as u64;
            quota_core::release(ticket.take());
            circuit.record_failure_with_status(&entry.id, e.status);
            health.note_failure(&entry.id, e.status, ms, &e.message);
            note_long_unavailable(circuit, health, &entry.id, ms, &e.message, e.status);
            // 账号级失败（429 限流 / 402 欠费）同时冷却整台主机：兄弟模型不用各撞一次。
            // 注意不含 5xx：单模型 503 不能连累同源轻量模型（只在本次请求内整组跳过）。
            if matches!(e.status, Some(429) | Some(402)) {
                health.note_host_failure(&host, ms, &e.message);
            }
            // V9.0 巡航：冷却类失败（402/429/5xx）记事件，供控制台展示
            if let crate::gateway::cruise::FailureKind::Cooldown { .. } =
                crate::gateway::cruise::classify(e.status, &e.message)
            {
                let reason: String = e.message.chars().take(80).collect();
                crate::gateway::cruise::note_cooled(
                    &entry.id,
                    &format!("指定模型 status={:?} {}", e.status, reason),
                );
            }
            Err(e)
        }
    }
}

/// auto 候选排序：内置免费节点永远先于私有渠道；免费之间按健康度择优，
/// 私有渠道（已获用户授权才进入候选）内部先遵守用户 priority，再比较健康度。
/// 这样默认只在免费池内调度，付费额度只有显式授权后才会被排到免费池之后使用。
fn order_auto_candidates(
    candidates: &mut [ModelEntry],
    ranks: &std::collections::HashMap<String, f64>,
) {
    candidates.sort_by(|a, b| {
        let a_private = a.channel_id.is_some();
        let b_private = b.channel_id.is_some();
        if a_private != b_private {
            return a_private.cmp(&b_private);
        }
        if a_private && a.priority != b.priority {
            return a.priority.cmp(&b.priority);
        }
        let sa = ranks.get(&a.id).copied().unwrap_or(1000.0);
        let sb = ranks.get(&b.id).copied().unwrap_or(1000.0);
        sb.partial_cmp(&sa).unwrap_or(std::cmp::Ordering::Equal)
    });
}

/// 尝试窗口内同源配额：前 `window` 个候选里，任何 source 最多 `max_per_source` 个。
///
/// 为什么需要：`order_auto_candidates` 按健康度排序，而同一家（OVH 的 28 款）健康度
/// 一起好、一起崩，会整段堆在窗口最前；一旦该家上游整体 429（实测本机 IP 被 OVH 全模型
/// 限流），窗口内每次尝试都打同一家，1.4 秒"全灭"直接 502，kilo / pollinations 根本轮不到。
/// `interleave_candidates` 的交错配额会被健康度重排冲掉，所以在排序之后再做一次硬配额。
fn cap_same_source_in_window(cands: &mut [ModelEntry], window: usize, max_per_source: usize) {
    if window == 0 || max_per_source == 0 {
        return;
    }
    let n = window.min(cands.len());
    let mut counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut scan = n; // 窗口外卖的备选起点，调换后前移避免重复比较
    for i in 0..n {
        let src = cands[i].source.clone();
        let c = counts.entry(src.clone()).or_insert(0);
        *c += 1;
        if *c <= max_per_source {
            continue;
        }
        // 往后找一个配额未满的不同来源来调换（窗口外的候选才会被换进来）
        let mut found: Option<usize> = None;
        while scan < cands.len() {
            let cand_src = cands[scan].source.clone();
            if cand_src != src && counts.get(&cand_src).copied().unwrap_or(0) < max_per_source {
                found = Some(scan);
                scan += 1;
                break;
            }
            scan += 1;
        }
        if let Some(j) = found {
            cands.swap(i, j);
            let new_src = cands[i].source.clone();
            *counts.entry(new_src).or_insert(0) += 1;
            if let Some(v) = counts.get_mut(&src) {
                *v = v.saturating_sub(1);
            }
        }
    }
}

/// 调试「随机池」开关：免费候选随机打散（均匀使用 28 模型，避免健康度集中的少数被打 429），
/// 已授权付费渠道仍按 priority 排后（付费额度不参与随机）。
fn shuffle_free_keep_private_priority(candidates: &mut [ModelEntry]) {
    let mut free: Vec<ModelEntry> = candidates
        .iter()
        .filter(|m| m.channel_id.is_none())
        .cloned()
        .collect();
    shuffle_slice(&mut free);
    let mut private: Vec<ModelEntry> = candidates
        .iter()
        .filter(|m| m.channel_id.is_some())
        .cloned()
        .collect();
    private.sort_by_key(|m| m.priority);
    free.extend(private);
    candidates.clone_from_slice(&free);
}

/// 零依赖 Fisher–Yates 洗牌（xorshift64* 伪随机；工程原则：不引入 rand 依赖）。
/// 用系统纳秒做种子，同一毫秒内多次调用也可能得到不同顺序，满足「随便用」的分散诉求。
fn shuffle_slice<T>(v: &mut [T]) {
    let seed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0x9E37_79B9_7F4A_7C15);
    let mut s = seed | 1; // 避免全 0 进入退化状态
    for i in (1..v.len()).rev() {
        // xorshift64*
        s ^= s >> 12;
        s ^= s << 25;
        s ^= s >> 27;
        let r = s.wrapping_mul(0x2545_F491_4F6C_DD1D);
        v.swap(i, (r as usize) % (i + 1));
    }
}

/// auto/fast：候选链按【私有优先 + 健康度打分】排序后逐个试首字，命中后返回「首块 + 剩余流」透传。
///
/// 调度（Rust 原生）：
/// - **私有优先**：用户私有节点先试，私有内部遵守 priority；同类节点再按 `health.score` 降序；
/// - **跳过降级**：5xx/429/超时冷却中的渠道第一轮跳过，后续候选立即接续；
/// - **频控保护**：单渠道窗口内超阈值直接跳过（防 IP 被封）；
/// - **厂商预算**：单渠道今日 Token 额度用尽的直接跳过，自动落到下一家；
/// - **半开兜底**：第一轮健康渠道全灭时，对降级渠道各试 1 次（最多 2 个），避免全渠道冷却期服务完全不可用；
/// - 成功记延迟 EMA + 健康缓存 + 消耗预算；失败按状态码决定是否降级 5 分钟。
pub async fn stream_auto(
    body: Value,
    fast: bool,
    tier: Option<ModelTier>,
    circuit: &CircuitBreaker,
    health: &ProviderHealthPool,
    rate: &RateLedger,
    budget: &Arc<BudgetLedger>,
) -> Result<Body, ChatFailure> {
    stream_auto_with_deadline(body, fast, tier, circuit, health, rate, budget, None, false).await
}

/// 与 `stream_auto` 相同，但带调用方总预算（`deadline`）。
///
/// 意图兜底等「用户正在等回复」的链路必须能在预算内给出结论：
/// - 预算耗尽立即停止尝试，返回明确失败（上层可重试或如实降级）；
/// - 每次尝试的首字超时收敛到「剩余预算」，不会用 30s 首字超时把 15s 预算撑爆。
#[allow(clippy::too_many_arguments)]
pub async fn stream_auto_with_deadline(
    body: Value,
    fast: bool,
    tier: Option<ModelTier>,
    circuit: &CircuitBreaker,
    health: &ProviderHealthPool,
    rate: &RateLedger,
    budget: &Arc<BudgetLedger>,
    deadline: Option<Instant>,
    shuffle: bool,
) -> Result<Body, ChatFailure> {
    // 0) 无预算头的调用方（第三方 / 网页直连）也要有个总时限：否则逐个节点各等 30s，
    //    一次请求能拖到 2 分钟，体感就是「点了没反应」。有预算头的保持调用方口径。
    let deadline = deadline.or_else(|| Some(Instant::now() + NO_BUDGET_TOTAL));
    // 1) 基础候选（跨源混合，保证单一 source 抖动不全灭）
    let mut candidates = catalog::interleave_candidates(&catalog::auto_candidates());
    // 2) 未获用户显式授权时，私有（付费）渠道完全不进入候选：默认只用免费池。
    let allow_paid = allow_paid_channels();
    let had_private = candidates.iter().any(|m| m.channel_id.is_some());
    candidates = selectable_candidates(candidates, allow_paid);
    if candidates.is_empty() {
        let message = if had_private {
            "免费池暂无可用模型；如需使用你配置的付费渠道，请在设置中显式授权后再试"
        } else {
            "免费池暂无可用模型"
        };
        return Err(ChatFailure::new(message));
    }
    // 2.5) 工具调用能力门（Tool Calling 兼容性）：
    //      请求体带 tools 时，已探明「不吐 tool_calls」的免费模型直接剔出候选——
    //      否则主脑调 DSH 插件 / 读文件会被路由到哑巴模型，工具调用静默失效、任务卡死。
    //      全池都哑巴时保留原候选（宁可降级跑通，也不让请求无故失败），并在日志里明说。
    if super::toolprobe::needs_tools(&body) {
        let before = candidates.len();
        let (kept, removed, forced) = super::toolprobe::filter_tool_capable_global(candidates);
        candidates = kept;
        if removed > 0 {
            eprintln!(
                "[gateway] 工具需求 → 跳过 {removed} 个不支持 tool_calls 的模型（候选 {before} → {}）",
                candidates.len()
            );
        }
        if forced {
            eprintln!("[gateway] 警告：免费池全部候选都不支持工具调用，本次只能降级使用（工具可能失效）");
        }
    }
    // 3) 免费池内部按健康度择优；已授权的私有渠道排在免费池之后，按 priority → 健康度。
    //    调试「随机池」开关开启时跳过择优：免费候选随机打散，均匀使用 28 个模型避免集中 429；
    //    已授权付费渠道仍按 priority 排后（付费额度不参与随机，绝不后台随机烧钱）。
    if shuffle {
        shuffle_free_keep_private_priority(&mut candidates);
    } else {
        let ranks = health.ranks();
        order_auto_candidates(&mut candidates, &ranks);
        // 3.5) L6 经济路由：难度档位偏好排在「红线 + 健康度」之后，只改尝试顺序不改候选集。
        candidates = tier_preferred(candidates, tier);
        // 3.6) 推理模型后移：档位偏好排完再挪，保证最终顺序里推理模型落在链尾。
        //      顺序不能颠倒——先挪再按档位排，等于把刚挪走的推理模型又排回来。
        candidates = deprioritize_reasoning(candidates, tier, fast);
    }

    let base_attempts = if fast { AUTO_ATTEMPTS.min(4) } else { AUTO_ATTEMPTS };
    // 尝试窗口内同源配额：健康度排序会让同一家（如 OVH 的 28 款）霸占窗口，
    // 该家整体 429 时窗口内每次都打同一家 → 秒级全灭 502（真机事故）。
    // 这里保证窗口内同一 source 最多 2 个，其余名额让给别的免费源。
    cap_same_source_in_window(&mut candidates, base_attempts, 2);
    let private_count = candidates.iter().filter(|m| m.channel_id.is_some()).count();
    let has_free = candidates.iter().any(|m| m.channel_id.is_none());
    // 私有节点再多也必须给内置免费池留至少一次兜底机会，避免私有全部 429/超时后无免费可试。
    let attempts = if has_free {
        base_attempts.max(private_count.saturating_add(1)).min(candidates.len())
    } else {
        base_attempts.min(candidates.len())
    };
    let first_timeout = if fast { FAST_FIRST_TOKEN_TIMEOUT } else { FIRST_TOKEN_TIMEOUT };
    let mut last_err = ChatFailure::new("免费池暂无候选模型");
    let mut tried: Vec<String> = Vec::new();
    // 本轮已被限流/连接失败的上游主机：同主机其它模型共用额度池，整组跳过，
    // 把有限的预算留给真正不同的免费节点（kilo / pollinations / 发现池）。
    let mut cooled_hosts: HashSet<String> = HashSet::new();
    let mut budget_exhausted = false;

    // 两轮：①健康渠道优先（attempts 个）；②健康全灭时对降级渠道半开探测（≤2 个）。
    'rounds: for round in 0..2 {
        let limit = if round == 0 { attempts } else { 2 };
        let mut attempted = 0usize;
        for entry in candidates.iter() {
            if attempted >= limit {
                break;
            }
            // 调用方预算耗尽：立即收口，绝不继续拖时间
            if let Some(dl) = deadline {
                if Instant::now() >= dl {
                    budget_exhausted = true;
                    break 'rounds;
                }
            }
            let host = endpoint_host_id(&entry.endpoint);
            if cooled_hosts.contains(&host) {
                if round == 0 {
                    tried.push(format!("{}[同源冷却]", entry.id));
                }
                continue;
            }
            // 跨请求的主机级冷却（账号级 429/402/5xx 记账，重启后由落盘恢复）：
            // 同一 endpoint 整组跳过，别让兄弟模型逐个撞墙。
            if !health.host_available(&host) {
                if round == 0 {
                    tried.push(format!("{}[主机冷却]", entry.id));
                }
                continue;
            }
            if !circuit.allow(&entry.id) {
                if round == 0 {
                    tried.push(format!("{}[熔断]", entry.id));
                }
                continue;
            }
            let available = health.is_available(&entry.id);
            if round == 0 && !available {
                tried.push(format!("{}[降级]", entry.id));
                continue;
            }
            if round == 1 && available {
                continue;
            }
            // 半开探测门控：同一节点 15 分钟内只探一次（对齐参考项目 probeIntervalMinutes=15）。
            // 否则冷却到期后每个用户请求都会去摸一遍，白天几十次请求 = 几十次 429。
            if round == 1 && !health.claim_probe(&entry.id) {
                continue;
            }
            // 额度闸（v2：两阶段账本；关闭：旧内存水位）
            let mut ticket = match reserve_entry_quota(entry, &body) {
                Ok(t) => t,
                Err(msg) => {
                    tried.push(format!("{}[额度]", entry.id));
                    last_err = ChatFailure::new(msg);
                    continue;
                }
            };
            if !quota_v2_active() && !budget.allow(&entry_budget_key(entry)) {
                tried.push(format!("{}[日额度]", entry.id));
                continue;
            }
            let want = wanted_tokens(&body);
            if let Err(_msg) = check_dim4(entry, want) {
                quota_core::release(ticket.take());
                tried.push(format!("{}[四维]", entry.id));
                continue;
            }
            if !rate.allow(&entry.id) {
                quota_core::release(ticket.take());
                tried.push(format!("{}[频控]", entry.id));
                continue;
            }
            record_dim4_request(entry);
            attempted += 1;
            let t0 = Instant::now();
            // 有预算时：按「还能试几个不同节点」切片，保证在一个慢模型上耗尽预算之前
            // 先轮询到别的免费节点（429 的节点会立刻返回，几乎不消耗预算）。
            // 无预算时保持原行为（单次尝试沿用首字超时 / 上游总超时）。
            let attempt_budget = match deadline {
                Some(dl) => {
                    let left = dl.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        budget_exhausted = true;
                        break 'rounds;
                    }
                    // 同源冷却的主机不再计入可试节点（它们会被整组跳过）
                    let remaining_nodes = candidates
                        .iter()
                        .filter(|m| !cooled_hosts.contains(&endpoint_host_id(&m.endpoint)))
                        .count()
                        .max(1);
                    let slots = remaining_nodes.min(3) as u32;
                    (left / slots)
                        .max(Duration::from_secs(4))
                        .min(first_timeout)
                        .min(left)
                }
                // 调用方没给预算时（第三方/网页直连）也别用 120s 单发：一次哑等两分钟，
                // 体感就是「卡死 → 502」。用首字超时兜住，失败换下一个节点。
                None => first_timeout,
            };
            // 本次预算 < 正常首字超时 → 是我们主动切片探测，不是上游真的挂了。
            // 这种超时不能写 10 分钟熔断，否则一次运行就会把整池锁死。
            let sliced_probe = attempt_budget < first_timeout;
            let resp = match tokio::time::timeout(attempt_budget, call_upstream(entry, body.clone()))
                .await
            {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => {
                    quota_core::release(ticket.take());
                    let ms = t0.elapsed().as_millis() as u64;
                    circuit.record_failure_with_status(&entry.id, e.status);
                    health.note_failure(&entry.id, e.status, ms, &e.message);
                    note_long_unavailable(circuit, health, &entry.id, ms, &e.message, e.status);
                    // 只有「账号级」失败才整组跳过同源主机：
                    //   429 限流 / 402 欠费 / 5xx 服务端故障 → 同主机的兄弟模型大概率同样不可用；
                    //   单模型超时 / 空响应 / 首块无正文 → 可能是重型模型慢，不能连累同源的轻量模型。
                    let account_level = matches!(e.status, Some(429) | Some(402))
                        || e.status.is_some_and(|s| s >= 500);
                    if account_level {
                        cooled_hosts.insert(host.clone());
                        // 本次请求内的整组跳过之外，429/402 还要记账到主机级冷却（跨请求生效）；
                        // 5xx 只做本次请求内跳过，避免单模型故障把整家锁半小时。
                        if matches!(e.status, Some(429) | Some(402)) {
                            health.note_host_failure(&host, ms, &e.message);
                        }
                        let reason: String = e.message.chars().take(80).collect();
                        crate::gateway::cruise::note_cooled(
                            &entry.id,
                            &format!("status={:?} {}（同源整组跳过）", e.status, reason),
                        );
                    }
                    crate::gateway::cruise::note_switchover();
                    last_err = e.clone();
                    tried.push(entry.id.to_string());
                    continue;
                }
                Err(_) => {
                    // 预算内的整次尝试超时（建连/响应头阶段挂住）
                    quota_core::release(ticket.take());
                    let ms = t0.elapsed().as_millis() as u64;
                    if sliced_probe {
                        health.note_probe_timeout(&entry.id, ms, "预算切片内未出首字（探测）");
                    } else {
                        circuit.record_failure(&entry.id);
                        health.note_failure(&entry.id, None, ms, "上游响应超时");
                    }
                    crate::gateway::cruise::note_cooled(&entry.id, "上游响应超时");
                    crate::gateway::cruise::note_switchover();
                    last_err = ChatFailure::new(format!("{} 上游响应超时（>{:?}）", entry.id, attempt_budget));
                    tried.push(entry.id.to_string());
                    continue;
                }
            };
            let mut stream = upstream_body(entry, resp).into_data_stream();
            // 首字超时兜底：免费池偶尔会挂住（同样收敛在剩余预算内）
            let first = match tokio::time::timeout(attempt_budget, stream.next()).await {
                Ok(Some(Ok(b))) => b,
                Ok(Some(Err(e))) => {
                    quota_core::release(ticket.take());
                    let ms = t0.elapsed().as_millis() as u64;
                    circuit.record_failure(&entry.id);
                    health.note_failure(&entry.id, None, ms, &format!("读取首块失败：{e}"));
                    last_err = ChatFailure::new(format!("{} 读取首块失败：{e}", entry.id));
                    tried.push(entry.id.to_string());
                    continue;
                }
                Ok(None) => {
                    quota_core::release(ticket.take());
                    let ms = t0.elapsed().as_millis() as u64;
                    circuit.record_failure(&entry.id);
                    health.note_failure(&entry.id, None, ms, "空响应");
                    last_err = ChatFailure::new(format!("{} 空响应", entry.id));
                    tried.push(entry.id.to_string());
                    continue;
                }
                Err(_) => {
                    quota_core::release(ticket.take());
                    let ms = t0.elapsed().as_millis() as u64;
                    if sliced_probe {
                        health.note_probe_timeout(&entry.id, ms, "预算切片内首字超时（探测）");
                    } else {
                        circuit.record_failure(&entry.id);
                        health.note_failure(&entry.id, None, ms, "首字超时");
                    }
                    last_err =
                        ChatFailure::new(format!("{} 首字超时（>{:?}）", entry.id, attempt_budget));
                    tried.push(entry.id.to_string());
                    continue;
                }
            };
            let head_text = String::from_utf8_lossy(&first);
            // V9.0 巡航：200 但首帧是额度错误（insufficient_quota / 余额不足）→ 长冷却 + 换下一个，
            // 兜底那些返回 200 却在 SSE 首帧塞错误的免费代理。
            if crate::gateway::cruise::looks_like_quota_error(&head_text) {
                quota_core::release(ticket.take());
                let ms = t0.elapsed().as_millis() as u64;
                // 200 但首帧就是额度错误 → 与「额度耗尽」同档处置：6 小时硬冷宫 + 主机整组冷却
                health.note_hard_block(&entry.id, ms, "响应体额度错误");
                circuit.record_hard_block(&entry.id);
                health.note_host_failure(&host, ms, "响应体额度错误");
                cooled_hosts.insert(host.clone());
                crate::gateway::cruise::note_cooled(&entry.id, "200 响应体额度错误（同源整组跳过）");
                crate::gateway::cruise::note_switchover();
                last_err = ChatFailure::new(format!("{} 响应体额度错误，已冷却 6 小时", entry.id));
                tried.push(entry.id.to_string());
                continue;
            }
            if !first_block_has_content(&head_text) {
                quota_core::release(ticket.take());
                let ms = t0.elapsed().as_millis() as u64;
                circuit.record_failure(&entry.id);
                health.note_failure(&entry.id, None, ms, "首块无正文");
                last_err = ChatFailure::new(format!("{} 首块无正文", entry.id));
                tried.push(entry.id.to_string());
                continue;
            }
            // 命中：记延迟 EMA + 健康缓存 6h + 首块 + 剩余流 拼接透传
            let ms = t0.elapsed().as_millis() as u64;
            circuit.record_success(&entry.id);
            health.note_success(&entry.id, ms);
            let rest = stream;
            let combined = stream::once(async move { Ok::<_, axum::Error>(first) }).chain(rest);
            let out_body = Body::from_stream(combined);
            return Ok(match ticket.take().and_then(quota_core::settle_guard) {
                Some(guard) => count_quota_v2(out_body, guard, entry_budget_key(entry)),
                None => count_budget(out_body, budget.clone(), entry_budget_key(entry)),
            });
        }
        // 第一轮 attempted==0 说明全部被降级/频控/熔断挡住 → 进入第二轮半开
    }

    // V9.0 巡航：两轮全失败也绝不把底层 402/429 抛给用户 —— 记全灭事件 + 友好提示，
    // 让上层（主脑）自动重试，或引导用户去巡航控制台扫新池子。
    // 全灭归因（v9.0.2 真机事故）：千篇一律的「节点冷却/限流」会让用户以为平台没在轮询，
    // 实际最常见的真因是**本地免费池日预算被自己用光**（kilo/pollinations 打满）。
    // 这里按 tried 标签分类，文案照实说，并给出恢复时间与出路，不再让用户盲猜。
    let quota_blocked = tried
        .iter()
        .filter(|t| t.contains("[额度]") || t.contains("[日额度]") || t.contains("[四维]"))
        .count();
    let cooled_blocked = tried
        .iter()
        .filter(|t| {
            t.contains("[同源冷却]")
                || t.contains("[主机冷却]")
                || t.contains("[熔断]")
                || t.contains("[频控]")
        })
        .count();
    let damp_blocked = tried.iter().filter(|t| t.contains("[降级]")).count();
    eprintln!(
        "[cruise] 免费池全灭，尝试 {} 个：{}；最后错误 status={:?}：{}",
        tried.len(),
        tried.join(", "),
        last_err.status,
        last_err.message
    );
    crate::gateway::cruise::note_exhausted(tried.len());
    // GUI 进程 eprintln 全部丢失，全灭原因必须落盘，否则真机上只能盲猜哪一层挡的。
    crate::brain::diag(&format!(
        "[gateway] 免费池全灭（候选 {} 个｜额度挡 {} / 冷却限流 {} / 降级 {}）：{} | last_err={}",
        candidates.len(),
        quota_blocked,
        cooled_blocked,
        damp_blocked,
        tried.join(" / "),
        last_err.message
    ));
    if budget_exhausted {
        return Err(ChatFailure::new(
            "免费池排队超时：本轮预算内未等到可用节点，已停止继续尝试（调用方可重试或切换通道）。"
                .to_string(),
        ));
    }
    // 按真实原因出提示：额度耗尽 ≠ 上游故障，别再把自家账本说成别人的限流。
    let msg = if quota_blocked > 0 && cooled_blocked == 0 && damp_blocked == 0 {
        format!(
            "今日免费额度已用完：本机免费池日预算耗尽（额度挡 {} 个，无上游故障），北京时间 08:00 自动续上。想现在继续，请到「扩展中心 · 算力调度」绑定自有 Key。",
            quota_blocked
        )
    } else if quota_blocked > cooled_blocked + damp_blocked {
        format!(
            "免费池今日额度基本用尽（额度挡 {} 个 / 上游限流 {} 个 / 降级 {} 个），北京时间 08:00 自动续上；也可到「扩展中心 · 算力调度」绑定自有 Key 立即继续。",
            quota_blocked, cooled_blocked, damp_blocked
        )
    } else {
        format!(
            "免费算力巡航：当前免费节点均处于冷却/限流中（额度挡 {} / 冷却限流 {} / 降级 {}），已自动切换重试；若持续失败，请到「扩展中心 · 巡航控制台」扫描新池子或绑定自有 Key。",
            quota_blocked, cooled_blocked, damp_blocked
        )
    };
    Err(ChatFailure::new(msg))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, channel_id: Option<&str>, priority: u8) -> ModelEntry {
        ModelEntry {
            id: id.into(),
            name: id.into(),
            description: String::new(),
            endpoint: "https://example.invalid/v1/chat/completions".into(),
            source: if channel_id.is_some() { "custom".into() } else { "ovh".into() },
            vision: false,
            priority,
            channel_id: channel_id.map(str::to_string),
            api_key_ref: None,
            api_kind: "openai".into(),
            upstream_model: None,
        }
    }

    #[test]
    fn free_nodes_precede_private_and_private_respects_priority() {
        let mut candidates = vec![
            entry("ovh-free", None, 1),
            entry("private-second", Some("ds-2"), 2),
            entry("private-first", Some("ds-1"), 0),
        ];
        let ranks = std::collections::HashMap::from([
            ("ovh-free".into(), 2000.0),
            ("private-first".into(), 1000.0),
            ("private-second".into(), 900.0),
        ]);
        order_auto_candidates(&mut candidates, &ranks);
        let ids: Vec<&str> = candidates.iter().map(|m| m.id.as_str()).collect();
        // 默认免费优先，付费渠道即使健康度更高也只排在免费池之后。
        assert_eq!(ids, ["ovh-free", "private-first", "private-second"]);
    }

    /// 真机事故回归：本机 IP 被 OVH 全模型 429，健康度排序把 OVH 堆满尝试窗口，
    /// 窗口内 6 次全打同一家 → 1.4 秒"全灭"502，kilo 轮不到（实测 kilo 其他免费模型可用）。
    #[test]
    fn same_source_is_capped_inside_attempt_window() {
        let mut candidates: Vec<ModelEntry> = Vec::new();
        for i in 0..8 {
            candidates.push(entry(&format!("ovh-{i}"), None, 1));
        }
        for (id, src) in [
            ("kilo-auto-free", "kilo"),
            ("kilo-nemotron", "kilo"),
            ("polli-fast", "pollinations"),
            ("polli-openai", "pollinations"),
        ] {
            let mut m = entry(id, None, 2);
            m.source = src.into();
            candidates.push(m);
        }

        // 排序前状态：健康度同涨同跌，OVH 整段堆在窗口最前
        cap_same_source_in_window(&mut candidates, 6, 2);

        let window: Vec<&str> = candidates.iter().take(6).map(|m| m.source.as_str()).collect();
        let ovh_in_window = window.iter().filter(|s| **s == "ovh").count();
        assert!(
            ovh_in_window <= 2,
            "窗口内同源必须受配额约束，实际 {window:?}"
        );
        assert!(
            window.contains(&"kilo"),
            "kilo 必须能在窗口内轮到一个名额，实际 {window:?}"
        );
    }

    #[test]
    fn endpoint_host_groups_same_provider_models() {
        // OVH 同主机多模型必须归为同一组，429 时整组跳过，不浪费预算。
        assert_eq!(
            endpoint_host_id("https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions?a=1"),
            endpoint_host_id("https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions")
        );
        assert_ne!(
            endpoint_host_id("https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions"),
            endpoint_host_id("https://api.kilo.ai/api/gateway/chat/completions"),
            "不同上游不能互相拖累"
        );
        assert_eq!(
            endpoint_host_id("https://TEXT.Pollinations.ai/openai"),
            "text.pollinations.ai"
        );
    }

    #[test]
    fn paid_channels_require_explicit_authorization() {
        let candidates = vec![
            entry("ovh-free", None, 1),
            entry("private-ds", Some("deepseek"), 0),
        ];
        let free_only = selectable_candidates(candidates.clone(), false);
        assert_eq!(free_only.len(), 1, "未授权时私有渠道必须被排除");
        assert_eq!(free_only[0].id, "ovh-free");

        let all = selectable_candidates(candidates, true);
        assert_eq!(all.len(), 2, "显式授权后才允许使用付费渠道");
    }

    #[test]
    fn shuffle_keeps_all_candidates_free_first_private_by_priority() {
        let mut candidates = vec![
            entry("free-a", None, 1),
            entry("free-b", None, 1),
            entry("free-c", None, 1),
            entry("private-low", Some("p2"), 5),
            entry("private-high", Some("p1"), 0),
        ];
        let mut before: Vec<String> = candidates.iter().map(|m| m.id.clone()).collect();
        shuffle_free_keep_private_priority(&mut candidates);
        let after: Vec<String> = candidates.iter().map(|m| m.id.clone()).collect();
        // 候选不丢不增
        before.sort();
        let mut after_sorted = after.clone();
        after_sorted.sort();
        assert_eq!(after_sorted, before, "随机打散不得增删候选");
        // 免费池在前、付费按 priority 排后（随机只作用于免费池）
        let private_start = after
            .iter()
            .position(|id| id.starts_with("private"))
            .expect("必须存在付费候选");
        assert!(
            after[..private_start].iter().all(|id| !id.starts_with("private")),
            "免费候选必须排在付费之前"
        );
        assert_eq!(after[private_start], "private-high", "付费候选按 priority 升序排后");
        assert_eq!(after[private_start + 1], "private-low");
    }

    #[test]
    fn shuffle_slice_is_total_on_empty_and_singleton() {
        let mut empty: Vec<u32> = vec![];
        shuffle_slice(&mut empty);
        assert!(empty.is_empty());
        let mut one = vec![7u32];
        shuffle_slice(&mut one);
        assert_eq!(one, vec![7]);
    }

    /// 经济性实测报告（默认忽略，手动跑）：
    /// `cargo test --lib --offline economy_report -- --ignored --nocapture`
    /// `WTE_LIVE=1` 才打真实上游（否则只算路由，不联网）。
    ///
    /// 第一段（纯离线）：需求文本 → 难度分 / 档位 → 各档候选前 3
    ///   —— 证明「该省就省」的选择逻辑：简单活派小模型，重活才上大模型。
    /// 第二段（联网）：按该档首选顺序真打一发，量首字延迟
    ///   —— 证明这些候选真能跑，而不是纸面排序。
    #[tokio::test]
    #[ignore = "requires-net: 真实打一发量首字延迟"]
    async fn economy_report() {
        use crate::route::complexity::{score, tier_for, ModelTier, RouteContext};

        let mut prompts: Vec<(String, String)> = vec![
            (
                "单点改文案".into(),
                "把 index.vue 里的按钮文字改成「提交订单」，颜色改成蓝色".into(),
            ),
            (
                "从零写程序".into(),
                "帮我写一个计算器：支持加减乘除和括号，用 Win32 GDI 画出界面，能打包成 exe".into(),
            ),
            (
                "工程级重构".into(),
                "重构整个项目的网络层：拆成独立模块，加并发限流和请求加密，兼容跨平台构建".into(),
            ),
        ];
        prompts.push(("超长需求".into(), "把项目做完。".repeat(200)));

        println!("\n===== 第一段：难度 → 档位 → 候选（离线，免费池，未授权付费）=====");
        for (name, req) in &prompts {
            let ctx = RouteContext {
                needs_build: true,
                file_count: 0,
                history_fail_rate: None,
                paid_allowed: false,
            };
            let sc = score(req, &ctx);
            let tier = tier_for(&sc, false);
            println!(
                "\n[{name}] {} 字 → 总分 {}（长度{} 范围{} 构建{} 关键词{} 历史{}）→ 档位 {}",
                req.chars().count(),
                sc.total,
                sc.dims.length,
                sc.dims.scope,
                sc.dims.build,
                sc.dims.keyword,
                sc.dims.history,
                tier.as_str()
            );
            for t in [ModelTier::Cheap, ModelTier::Mid, ModelTier::Strong] {
                let chain = tier_preferred(
                    selectable_candidates(
                        crate::gateway::catalog::interleave_candidates(
                            &crate::gateway::catalog::auto_candidates(),
                        ),
                        false,
                    ),
                    Some(t),
                );
                let head: Vec<String> = chain
                    .iter()
                    .take(3)
                    .map(|m| format!("{}(档{})", m.id, crate::gateway::catalog::capability_tier(&m.id)))
                    .collect();
                println!("    若用 {:>6} 档 → 前 3：{}", t.as_str(), head.join(" → "));
            }
        }

        if std::env::var("WTE_LIVE").ok().as_deref() != Some("1") {
            println!("\n（跳过联网段：设 WTE_LIVE=1 再跑可量真实首字延迟）");
            return;
        }

        println!("\n===== 第二段：按档位首选顺序真打一发（量首字延迟）=====");
        let body = serde_json::json!({
            "model": "auto",
            "messages": [{"role": "user", "content": "只回复两个字：好的"}],
            "max_tokens": 8,
            "stream": true,
        });
        for t in [ModelTier::Cheap, ModelTier::Mid, ModelTier::Strong] {
            let chain = tier_preferred(
                selectable_candidates(
                    crate::gateway::catalog::interleave_candidates(&crate::gateway::catalog::auto_candidates()),
                    false,
                ),
                Some(t),
            );
            let circuit = CircuitBreaker::new();
            let health = ProviderHealthPool::new();
            let rate = RateLedger::new();
            let budget = Arc::new(BudgetLedger::new());
            for entry in chain.iter().take(2) {
                let t0 = Instant::now();
                let r = stream_model(entry, body.clone(), &circuit, &health, &rate, &budget).await;
                let ms = t0.elapsed().as_millis();
                match r {
                    Ok(_) => println!("  {:>6} 档 · {:<48} 首字 {} ms  ✅", t.as_str(), entry.id, ms),
                    Err(e) => println!("  {:>6} 档 · {:<48} {} ms  ❌ {}", t.as_str(), entry.id, ms, e.message),
                }
            }
        }
    }

    #[test]
    fn tier_preference_reorders_by_capability_and_keeps_all_candidates() {
        fn caps(v: &[ModelEntry]) -> Vec<u8> {
            v.iter().map(|m| catalog::capability_tier(&m.id)).collect()
        }
        // 档位序列是否严格按 `order` 分组（允许某档为空，但不许乱序回插）
        fn follows(caps: &[u8], order: [u8; 3]) -> bool {
            let mut idx = 0usize;
            for c in caps {
                while idx < 3 && order[idx] != *c {
                    idx += 1;
                }
                if idx == 3 {
                    return false;
                }
            }
            true
        }
        let pool: Vec<ModelEntry> = catalog::auto_candidates()
            .into_iter()
            .filter(|m| m.channel_id.is_none())
            .collect();

        let cheap = tier_preferred(pool.clone(), Some(ModelTier::Cheap));
        assert_eq!(cheap.len(), pool.len(), "重排不许丢候选");
        let c = caps(&cheap);
        assert!(follows(&c, [0, 1, 2]), "cheap 档应轻量→中→强顺延：{c:?}");
        assert_eq!(c.first().copied(), Some(0), "cheap 档第一个必须轻量：{c:?}");

        let mid = tier_preferred(pool.clone(), Some(ModelTier::Mid));
        let c = caps(&mid);
        assert!(follows(&c, [1, 2, 0]), "mid 档应中→强→轻顺延：{c:?}");
        assert_eq!(c.first().copied(), Some(1), "mid 档第一个必须中档：{c:?}");

        let strong = tier_preferred(pool.clone(), Some(ModelTier::Strong));
        let c = caps(&strong);
        assert!(follows(&c, [2, 1, 0]), "strong 档应强→中→轻顺延：{c:?}");
        assert_eq!(c.first().copied(), Some(2), "strong 档第一个必须强档：{c:?}");

        // 未指定档位（老路径 / 外部网关）→ 顺序原样不动
        let same = tier_preferred(pool.clone(), None);
        let before: Vec<&str> = pool.iter().map(|m| m.id.as_str()).collect();
        let after: Vec<&str> = same.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(before, after);
    }

    #[test]
    fn deprioritize_reasoning_pushes_to_tail_except_strong_non_fast() {
        // 用真实池而不是手搓候选：名单一旦和内置 seed 脱节，这里立刻红
        let pool: Vec<ModelEntry> = catalog::auto_candidates()
            .into_iter()
            .filter(|m| m.channel_id.is_none())
            .collect();
        assert!(
            pool.iter().any(|m| catalog::is_reasoning_model(&m.id)),
            "内置池应有推理模型，否则本测试失去意义"
        );
        assert!(
            pool.iter().any(|m| !catalog::is_reasoning_model(&m.id)),
            "内置池应有非推理模型"
        );

        for (tier, fast) in [
            (None, false),
            (Some(ModelTier::Cheap), false),
            (Some(ModelTier::Mid), false),
            (Some(ModelTier::Cheap), true),
            (Some(ModelTier::Strong), true),
        ] {
            let out = deprioritize_reasoning(pool.clone(), tier, fast);
            assert_eq!(out.len(), pool.len(), "重排不许丢候选");
            let first_reasoning = out.iter().position(|m| catalog::is_reasoning_model(&m.id));
            let last_plain = out.iter().rposition(|m| !catalog::is_reasoning_model(&m.id));
            if let (Some(fr), Some(lp)) = (first_reasoning, last_plain) {
                assert!(
                    lp < fr,
                    "档位 {tier:?} fast={fast} 时推理模型必须整体落在普通模型之后"
                );
            }
        }

        // Strong + 非 fast：难任务允许推理模型排前面，顺序必须原样
        let strong = deprioritize_reasoning(pool.clone(), Some(ModelTier::Strong), false);
        let before: Vec<&str> = pool.iter().map(|m| m.id.as_str()).collect();
        let after: Vec<&str> = strong.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(before, after, "Strong 档 + 非 fast 不许改动顺序");
    }

    #[test]
    fn strong_tier_cannot_bypass_paid_redline() {
        // 红线先裁、档位后排序：未授权时即使升到 Strong，也捞不回私有渠道
        let candidates = vec![
            entry("private-opus", Some("claude-proxy"), 0),
            entry("ovh-free", None, 1),
        ];
        let gated = selectable_candidates(candidates, false);
        let ordered = tier_preferred(gated, Some(ModelTier::Strong));
        assert_eq!(ordered.len(), 1);
        assert_eq!(ordered[0].id, "ovh-free");
        assert!(ordered.iter().all(|m| m.channel_id.is_none()), "升档绝不引入私有渠道");
    }

    #[test]
    fn rate_limited_or_timed_out_private_node_falls_through_to_free_pool() {
        for status in [Some(429), None] {
            let health = ProviderHealthPool::new();
            health.note_failure("private-ds", status, 100, "私有节点不可用");
            let mut candidates = vec![
                entry("private-ds", Some("deepseek"), 0),
                entry("ovh-free", None, 1),
            ];
            order_auto_candidates(&mut candidates, &health.ranks());
            // 与 stream_auto 第一轮一致：降级私有节点被跳过，紧邻的免费节点接续。
            let next = candidates
                .iter()
                .find(|m| health.is_available(&m.id))
                .expect("必须有免费兜底节点");
            assert_eq!(next.id, "ovh-free", "status={status:?} 时应无缝落到免费池");
        }
    }

    /// 回归（Rust #5）：n 落在中文多字节字符中间时，字节切片 s[..n] 会 panic。
    #[test]
    fn truncate_does_not_panic_on_chinese_utf8_boundary() {
        let s = "你好，世界！这是一段中文 body";
        // n 故意取 2、4、5（都落在中文字符中间）
        for n in [1usize, 2, 4, 5, 7, 8] {
            let out = truncate(s, n);
            assert!(out.len() <= n + 3, "n={n} out.len()={}", out.len());
            assert!(out.ends_with('…'));
        }
        // 短于 n 原样返回
        assert_eq!(truncate(s, 1000), s);
        // 恰好等于 → 原样
        assert_eq!(truncate(s, s.len()), s);
    }
}
