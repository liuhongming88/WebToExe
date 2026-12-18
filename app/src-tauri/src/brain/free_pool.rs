//! 内置免费池（free-pool）：免 Key · 免配置 · 自动降级。
//!
//! 从 `brain.rs`（原 8720 行 God File）切出的**第一个清晰边界**——免费池是独立策略：
//! 一条"没有 Key 也要能用"的公共兜底通道，与主通道调度、协议编排、代码生成无关。
//!
//! 本模块只负责：
//! - 通道常量（A：Pollinations；B：OVH）
//! - 非流式补全 `chat_free_pool` / `chat_free_pool_with_timeout`
//! - 流式补全 `chat_free_pool_stream`，单次实现 `free_pool_once` / `free_pool_stream_once`
//! - 配置派生 `free_pool_cfg` 与判定 `is_free_pool`
//!
//! 仍然复用父模块（`use super::*`）：`CHAT_GATE` 并发闸门、`diag` 日志、
//! `consume_sse_line` SSE 解析、`BrainConfig` / `FREE_POOL_MARKER`。
//! 额度铁律（先过账本 reserve，拿不到就不发请求）在函数内保持原样、未做改动。

use super::*;

/// 免费算力来源（2026-12-17 起可配）：
/// - `Direct`：brain 直连 Pollinations / OVH 匿名端点（境外、免 Key、不过预算）
/// - `Gateway`：交给本地内嵌网关调度（预算/熔断/记账/日志全生效）
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum FreePoolRoute {
    Direct,
    Gateway,
}

/// 读 `free_pool_mode` 决定免费算力来源。
///
/// 2026-12-18 起**默认 `Gateway`**：本机 IP 实测 pollinations 目录只剩 `openai-fast`
/// 一个推理模型（匿名 chat 400/402/503 抖动）、OVH 全模型 429，`Direct` 已撑不起主链路，
/// 默认走它等于默认「等两秒 + 模板答案」。显式写 `direct` 仍可回退旧行为（开关保留，
/// 换网络环境或池子恢复后可切回去）。
pub fn free_pool_route(cfg: &BrainConfig) -> FreePoolRoute {
    if cfg.free_pool_mode.trim().eq_ignore_ascii_case("direct") {
        FreePoolRoute::Direct
    } else {
        FreePoolRoute::Gateway
    }
}

/// 首选：Pollinations 免 Key 网关（OpenAI 兼容路径）。
pub(super) const FREE_POLL_URL: &str = "https://text.pollinations.ai/openai";
pub(super) const FREE_POLL_MODEL: &str = "openai-fast";
/// 备选：OVH 匿名档免密钥端点。
pub(super) const FREE_OVH_URL: &str = "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions";
pub(super) const FREE_OVH_MODEL: &str = "gpt-oss-20b";
/// 免费池单次请求超时（毫秒）。公共池不稳定，超时即静默降级。
const FREE_POOL_TIMEOUT_MS: u64 = 4000;
/// 开发者模式「备用通道」免费池超时：生成代码远慢于报错清洗，
/// 4s 快速失败会把备用通道变成永远失败，故放宽到 10s（仅降级路径使用）。
pub(super) const FREE_POOL_DEV_TIMEOUT_MS: u64 = 10_000;

/// 通道级冷却时长（2026-12-18，实测驱动）：
/// 实测当天 pollinations 对匿名请求在 400/402/503 之间抖动（402 = 匿名额度用尽的付费墙），
/// OVH 对本机 IP 全模型 429。两侧同时不通时，每个请求都先各花 0.6~2s 撞一次墙，
/// 再降级到本地正则——用户看到的是「AI 卡了两秒然后给了个模板答案」。
/// 命中确定性拒服务后冷却 10 分钟，把「每请求白撞」变成「每 10 分钟撞一次」。
const FREE_PROVIDER_COOL_MS: u64 = 10 * 60 * 1000;

/// 通道 → 冷却到期时刻。进程内内存态，不落盘：重启即视为上游可能已恢复。
static FREE_PROVIDER_COOL: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<&'static str, Instant>>,
> = std::sync::OnceLock::new();

fn cool_map() -> &'static std::sync::Mutex<std::collections::HashMap<&'static str, Instant>> {
    FREE_PROVIDER_COOL.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

pub(super) fn set_provider_cool(provider: &'static str, until: Instant) {
    cool_map()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(provider, until);
}

/// 该通道是否仍在冷却期（到期自动失效，无需后台清理）。
pub fn free_provider_cooling(provider: &'static str) -> bool {
    let m = cool_map().lock().unwrap_or_else(|e| e.into_inner());
    matches!(m.get(provider), Some(t) if *t > Instant::now())
}

/// 把通道打入冷却（确定性拒服务时调用）。
pub(super) fn cool_free_provider(provider: &'static str) {
    set_provider_cool(
        provider,
        Instant::now() + Duration::from_millis(FREE_PROVIDER_COOL_MS),
    );
}

/// 这个错误码是否代表「上游确定性拒服务」（值得冷却，而不是网络抖动）。
/// 只认 429 限流 / 402 付费墙 / 4xx / 5xx；连接超时、解析失败不冷却——那些是瞬时的。
pub(super) fn should_cool(code: &str) -> bool {
    matches!(
        code,
        "BRAIN_RATE_LIMITED" | "BRAIN_PAYMENT_REQUIRED" | "BRAIN_HTTP_ERROR" | "BRAIN_UPSTREAM_DOWN"
    )
}

/// 落到内置免费池的配置：空地址 + free-pool 标记。
pub(super) fn free_pool_cfg(cfg: &BrainConfig) -> BrainConfig {
    let mut out = cfg.clone();
    out.base_url = String::new();
    out.model = FREE_POOL_MARKER.to_string();
    out.api_key = String::new();
    out.api_kind = crate::anthropic::normalize_kind("openai");
    out.active_provider_id = FREE_POOL_MARKER.to_string();
    out
}

/// 当前激活的是否是「内置免费池」（免 Key · 免配置）。
/// 仅当用户没有填写地址（走 Pollinations → OVH 公共池）时成立；
/// 新版预设会把地址填成本地网关 127.0.0.1:8787，此时按普通网关请求。
pub fn is_free_pool(cfg: &BrainConfig) -> bool {
    let marked = cfg.model.trim() == FREE_POOL_MARKER
        || cfg.active_provider_id.trim() == FREE_POOL_MARKER;
    marked && cfg.base_url.trim().is_empty()
}

pub(super) async fn chat_free_pool(system: &str, user: &str, max_tokens: u32) -> Result<String, AppError> {
    chat_free_pool_with_timeout(system, user, max_tokens, FREE_POOL_TIMEOUT_MS).await
}

/// 免费池全通道失败时的消息（纯函数，便于单测）。
///
/// 历史坑：无论实际原因（402 付费墙 / 429 / 5xx / 全通道冷却中）都一律写
/// 「免费池响应超时」——排查时会被带偏去查网络，而 2026-12-18 实测的真实原因是
/// **402 付费墙**。现在把每级失败原因如实拼出来，一眼能看出该查什么。
pub(super) fn free_pool_failure_message(reasons: &[String], action: &str) -> String {
    if reasons.is_empty() {
        format!("[Brain] 免费池没有可用通道，{action}")
    } else {
        format!("[Brain] 免费池不可用（{}），{action}", reasons.join("；"))
    }
}

/// 免 Key 免费池补全（带超时）：主脑走 4s 快速失败；意图兜底走 10s（境外端点首包常 >4s）。
///
/// **额度铁律（架构师裁决）**：这条直连通道也必须先过额度账本的 `reserve`，拿不到预留就
/// **不发请求**——把"撞 429 / 被上游封 IP"前移到"根本不打"。v2 未开启时 `reserve_for`
/// 返回 `Ok(None)`，行为与旧版完全一致。
/// `pub`：供命令层复用（如 Skill 天梯「一键译中文」`skill_translate`），走同一闸门与额度铁律。
pub async fn chat_free_pool_with_timeout(
    system: &str,
    user: &str,
    max_tokens: u32,
    timeout_ms: u64,
) -> Result<String, AppError> {
    // 同一个 CHAT_GATE 闸门：避免免费池被并发打爆
    let _permit = CHAT_GATE.acquire().await;

    let body = serde_json::json!({
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": user },
        ],
        "temperature": 0.1,
        "max_tokens": max_tokens,
        "stream": false,
    });
    let prompt_tokens = crate::quota_core::estimate_prompt_tokens(body.to_string().len());
    // 每级为什么没成：拼进最终错误，别再把 402 说成「超时」
    let mut reasons: Vec<String> = Vec::new();

    // 首选 Pollinations → 备选 OVH（两级降级；每级各自预留、失败归还）
    for (url, model, provider, tag) in [
        (FREE_POLL_URL, FREE_POLL_MODEL, "pollinations", "A"),
        (FREE_OVH_URL, FREE_OVH_MODEL, "ovh", "B"),
    ] {
        if free_provider_cooling(provider) {
            diag(&format!(
                "[brain] free-pool 通道{tag}（{provider}）在冷却期，跳过不发请求"
            ));
            reasons.push(format!("{tag}={provider} 冷却中"));
            continue;
        }
        let gate = match crate::quota_core::reserve_for(
            &crate::quota_core::provider_scope(provider),
            prompt_tokens,
        ) {
            Ok(g) => g,
            Err(e) => {
                diag(&format!(
                    "[brain] free-pool 通道{tag} 额度不足，跳过不发请求：{}",
                    e.message()
                ));
                reasons.push(format!("{tag}={provider} 额度不足"));
                continue;
            }
        };
        match free_pool_once(url, model, &body, timeout_ms).await {
            Ok(text) if !text.trim().is_empty() => {
                crate::quota_core::settle(
                    gate,
                    Some(prompt_tokens + (text.len() as u64 / 4)),
                );
                diag(&format!("[brain] free-pool 通道{tag} OK ({} chars)", text.len()));
                return Ok(text);
            }
            Ok(_) => {
                crate::quota_core::release(gate);
                diag(&format!("[brain] free-pool 通道{tag} 返回空内容"));
                reasons.push(format!("{tag}={provider} 返回空内容"));
            }
            Err(e) => {
                crate::quota_core::release(gate);
                if should_cool(e.code) {
                    cool_free_provider(provider);
                }
                diag(&format!(
                    "[brain] free-pool 通道{tag}（{provider}）失败：{}",
                    e.message
                ));
                reasons.push(format!("{tag}={provider} {}", e.message));
            }
        }
    }

    // 两级都挂了：返回超时/不可用，调用方静默走本地正则
    Err(AppError::new(
        "BRAIN_FREE_POOL_DOWN",
        free_pool_failure_message(&reasons, "已使用本地正则清洗"),
    ))
}

/// 免 Key 免费池【流式】补全：终端要看到代码一行行往上滚，不能再等整段一次性返回。
/// A（Pollinations）→ B（OVH），都拿不到内容就返回 FREE_POOL_DOWN，由调用方退回非流式。
/// 与上同规矩：每一级都先过账本预留。
pub(super) async fn chat_free_pool_stream(
    system: &str,
    user: &str,
    max_tokens: u32,
    on_delta: &mut (dyn FnMut(&str) + Send),
) -> Result<String, AppError> {
    let _permit = CHAT_GATE.acquire().await;
    let body = serde_json::json!({
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": user },
        ],
        "temperature": 0.1,
        "max_tokens": max_tokens,
        "stream": true,
    });
    let prompt_tokens = crate::quota_core::estimate_prompt_tokens(body.to_string().len());

    let mut reasons: Vec<String> = Vec::new();

    for (url, model, provider, tag) in [
        (FREE_POLL_URL, FREE_POLL_MODEL, "pollinations", "A"),
        (FREE_OVH_URL, FREE_OVH_MODEL, "ovh", "B"),
    ] {
        if free_provider_cooling(provider) {
            diag(&format!(
                "[brain] free-pool 通道{tag}（{provider}）在冷却期，跳过流式请求"
            ));
            reasons.push(format!("{tag}={provider} 冷却中"));
            continue;
        }
        let gate = match crate::quota_core::reserve_for(
            &crate::quota_core::provider_scope(provider),
            prompt_tokens,
        ) {
            Ok(g) => g,
            Err(e) => {
                diag(&format!(
                    "[brain] free-pool 通道{tag} 流式额度不足，跳过不发请求：{}",
                    e.message()
                ));
                reasons.push(format!("{tag}={provider} 额度不足"));
                continue;
            }
        };
        match free_pool_stream_once(url, model, &body, on_delta).await {
            Ok(text) if !text.trim().is_empty() => {
                crate::quota_core::settle(
                    gate,
                    Some(prompt_tokens + (text.len() as u64 / 4)),
                );
                diag(&format!(
                    "[brain] free-pool 通道{tag} 流式 OK（{} chars）",
                    text.len()
                ));
                return Ok(text);
            }
            Ok(_) => {
                crate::quota_core::release(gate);
                diag(&format!("[brain] free-pool 通道{tag} 流式返回空内容"));
                reasons.push(format!("{tag}={provider} 返回空内容"));
            }
            Err(e) => {
                crate::quota_core::release(gate);
                if should_cool(e.code) {
                    cool_free_provider(provider);
                }
                diag(&format!(
                    "[brain] free-pool 通道{tag}（{provider}）流式失败：{}",
                    e.message
                ));
                reasons.push(format!("{tag}={provider} {}", e.message));
            }
        }
    }

    Err(AppError::new(
        "BRAIN_FREE_POOL_DOWN",
        free_pool_failure_message(&reasons, "流式通道不可用，退回非流式"),
    ))
}

/// 免费池单次【流式】请求：POST(stream:true) → 逐行 SSE → on_delta；返回拼接后的全文。
/// 不设整体超时（生成长代码远超 4s），只用「每块 30s」的卡顿看门狗。
async fn free_pool_stream_once(
    url: &str,
    model: &str,
    body: &serde_json::Value,
    on_delta: &mut (dyn FnMut(&str) + Send),
) -> Result<String, AppError> {
    const CHUNK_STALL_MS: u64 = 30_000;
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|e| AppError::new("BRAIN_UNAVAILABLE", "免费池客户端初始化失败").with_detail(e.to_string()))?;

    let mut payload = body.clone();
    payload["model"] = serde_json::Value::String(model.to_string());
    payload["stream"] = serde_json::Value::Bool(true);

    let resp = client
        .post(url)
        .header("Content-Type", "application/json")
        .header("Accept", "text/event-stream")
        .body(payload.to_string())
        .send()
        .await
        .map_err(|e| {
            AppError::new("BRAIN_UNAVAILABLE", "免费池流式请求失败").with_detail(e.to_string())
        })?;
    let status = resp.status();
    if !status.is_success() {
        // 与 `free_pool_once` 保持同一套码值：429 限流 / 402 付费墙 / 5xx 上游宕机 /
        // 其余 4xx 拒服务。冷却判定 `should_cool` 依赖这几个码，别改回统一码。
        let code = match status.as_u16() {
            429 => "BRAIN_RATE_LIMITED",
            402 => "BRAIN_PAYMENT_REQUIRED",
            s if s >= 500 => "BRAIN_UPSTREAM_DOWN",
            _ => "BRAIN_HTTP_ERROR",
        };
        return Err(AppError::new(
            code,
            format!("免费池流式 HTTP {}", status.as_u16()),
        ));
    }

    use futures_util::StreamExt;
    let mut out = String::new();
    let mut buf = String::new();
    let mut reason_sink = String::new();
    let mut stream = resp.bytes_stream();
    loop {
        let next = tokio::time::timeout(Duration::from_millis(CHUNK_STALL_MS), stream.next()).await;
        match next {
            Ok(Some(Ok(bytes))) => {
                buf.push_str(&String::from_utf8_lossy(&bytes));
                while let Some(pos) = buf.find('\n') {
                    let line = buf[..pos].trim_end_matches('\r').to_string();
                    buf.drain(..=pos);
                    let _ = consume_sse_line(&line, &mut out, on_delta, &mut reason_sink);
                }
            }
            Ok(Some(Err(e))) => {
                return Err(AppError::new("BRAIN_UNAVAILABLE", "免费池流式读取中断")
                    .with_detail(e.to_string()))
            }
            Ok(None) => break,
            Err(_) => {
                // 卡住 30s：已经吐出内容就当正常结束，一个字都没有才算失败
                if out.trim().is_empty() {
                    return Err(AppError::new("BRAIN_FREE_POOL_DOWN", "免费池流式首包超时"));
                }
                break;
            }
        }
    }
    if !buf.trim().is_empty() {
        let _ = consume_sse_line(&buf, &mut out, on_delta, &mut reason_sink);
    }
    // 免费池也有只回 reasoning 的模型（如 sensenova 中转），同样兜底
    if out.trim().is_empty() && !reason_sink.trim().is_empty() {
        diag("[brain] 免费池上游只回 reasoning 未回正文，已用思考链兜底为正文");
        out.push_str(reason_sink.trim());
    }
    Ok(out)
}

/// 免费池单次请求：POST 到 OpenAI 兼容端点，解析 `choices[0].message.content`。
/// `timeout_ms`：主脑生成/修复保持快速失败（FREE_POOL_TIMEOUT_MS）；
/// 意图兜底已改为走本地免 Key 网关（见 `free_pool_intent`），不再经此直连境外端点。
async fn free_pool_once(url: &str, model: &str, body: &serde_json::Value, timeout_ms: u64) -> Result<String, AppError> {
    // 免 Key 免费池端点（pollinations / OVH）均在境外，必须直连。
    // 否则 reqwest 拾取环境变量系统代理（WorkBuddy 沙箱注入的 127.0.0.1:52881，
    // 拦截境外域名）→ 请求失败 → 主脑免费池降级失败。
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(timeout_ms))
        .build()
        .map_err(|e| AppError::new("BRAIN_UNAVAILABLE", "免费池客户端初始化失败").with_detail(e.to_string()))?;

    let mut payload = body.clone();
    payload["model"] = serde_json::Value::String(model.to_string());

    let resp = client
        .post(url)
        .header("Content-Type", "application/json")
        .body(payload.to_string())
        .send()
        .await
        .map_err(|e| {
            let kind = if e.is_timeout() {
                "请求超时"
            } else if e.is_connect() {
                "无法建立连接"
            } else {
                "请求失败"
            };
            AppError::new("BRAIN_UNAVAILABLE", kind)
        })?;

    let status = resp.status();
    if status == 429 {
        return Err(AppError::new("BRAIN_RATE_LIMITED", "免费池限流 (429)"));
    }
    if status == 402 {
        // 402 = 付费墙 / 匿名免费额度用尽（2026-12-18 实测 pollinations 已出现）。
        // 这不是「网络抖一下」，重试只会在付费墙前反复撞，交给冷却表处理。
        return Err(AppError::new(
            "BRAIN_PAYMENT_REQUIRED",
            "免费池要求付费 (402)：匿名免费额度已用尽",
        ));
    }
    if !status.is_success() {
        // 4xx/5xx 都是确定性拒服务，保留码值细分：5xx 单独一类便于日志区分上游宕机。
        let code = if status.as_u16() >= 500 {
            "BRAIN_UPSTREAM_DOWN"
        } else {
            "BRAIN_HTTP_ERROR"
        };
        return Err(AppError::new(code, format!("免费池 HTTP {}", status.as_u16())));
    }

    let json: serde_json::Value = resp.json().await.map_err(|e| {
        AppError::new("BRAIN_UNAVAILABLE", "免费池响应解析失败").with_detail(e.to_string())
    })?;

    let text = json
        .get("choices")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("content"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    Ok(text)
}
