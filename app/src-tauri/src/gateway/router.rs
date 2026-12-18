//! axum 路由（V6.2.0 网关引擎原生化 · 模块 1 之 HTTP 壳）
//!
//! 契约（100% 对齐 free-gateway.js v1.0.0）：
//! - GET  /health               → { ok, gateway:"free-gateway", pool:"free-pool", port, version }
//! - GET  /v1/models            → { object:"list", data:[{id,object,created,owned_by,name,description,inputModalities}] }
//! - POST /v1/chat/completions  → stream=true 走 SSE（字节流透传）；false 聚合返回 JSON
//! - OPTIONS                    → CORS 预检（CorsLayer::permissive）
//! - 其它                       → { error:{message,type,code} }（对齐 not_found / model_not_found / bad_messages）
//!
//! 鉴权（V8.1 本地 AI 算力总控台）：
//! `/v1/chat/completions` 接受两种凭据，二者其一即放行——
//! 1. 动态 token（客户端 Rust 经 `gateway_token()` 取，内存态、不落盘）；
//! 2. 外部固定 Key（`gateway_external_key_get` 生成，DPAPI 落盘，供 Cursor/Cline 等外部 Agent 调用）。
//! 都不匹配 → 401。硅基流动等需 Key 渠道的密钥由渠道 `apiKeyRef` 指向 DPAPI 密文。

use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::ToSocketAddrs;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tower_http::services::ServeDir;

use super::budget::BudgetLedger;
use super::catalog;
use super::circuit::CircuitBreaker;
use super::health::ProviderHealthPool;
use super::market;
use super::quota::{estimate_tokens, QuotaDecision, QuotaState};
use super::ratelimit::RateLedger;
use super::upstream;
use super::ws::{self, WsShared};
use crate::route::complexity::ModelTier;

/// 请求体里的难度档位字段名（本平台扩展；转发上游前会被剔除）。
const WTE_TIER_FIELD: &str = "wte_tier";
/// 请求体里的调试「随机池」开关字段名（本平台扩展；转发上游前会被剔除）。
/// 开启后 auto 调度把免费候选随机打散，均匀使用 28 个模型，避免集中 429。
const WTE_SHUFFLE_FIELD: &str = "wte_shuffle";

/// 档位标签 → `ModelTier`（认不出的标签当"未指定"，退回纯健康度调度）。
fn parse_tier(raw: &str) -> Option<ModelTier> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "cheap" => Some(ModelTier::Cheap),
        "mid" => Some(ModelTier::Mid),
        "strong" => Some(ModelTier::Strong),
        _ => None,
    }
}

/// 网关共享状态（克隆到每个请求）。
#[derive(Clone)]
pub struct GatewayState {
    pub port: u16,
    /// 动态鉴权 token（网关启动自签发；请求须带 `Authorization: Bearer <token>`）。
    pub token: String,
    /// 每日配额熔断（单设备限额：请求次数 / Token 估算，跨天重置）。
    pub quota: Arc<Mutex<QuotaState>>,
    /// 渠道级熔断 + 健康缓存（auto/fast 候选跳过冷宫、命中冷宫快速失败、健康优先）。
    pub circuit: Arc<CircuitBreaker>,
    /// 健康度打分状态池（Rust 原生调度核心：成功率 100% 优先 + 延迟低优先）。
    pub health: Arc<ProviderHealthPool>,
    /// 渠道级频控账本（每渠道窗口内超阈值跳过，防 IP 被封）。
    pub ratelimit: Arc<RateLedger>,
    /// 渠道级每日 Token 预算（单渠道吃干即自动跳过）。
    pub budget: Arc<BudgetLedger>,
    /// 多端协同 WS（第三战役 P3：与网关同生共死，`/v1/ws`）。
    pub ws: Arc<WsShared>,
}

/// 组装路由器（供 start_server 监听）。
pub fn build_router(state: GatewayState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/v1/health", get(health))
        .route("/v1/models", get(models))
        .route("/v1/chat/completions", post(chat_completions))
        .route("/v1/usage", get(usage))
        // 算力健康度（Rust 原生调度）：各免费渠道评分/延迟/成功率/降级 + 频控用量
        .route("/v1/provider-health", get(provider_health))
        .route("/api/market/plugins", get(market::market_plugins))
        .route("/api/market/download/:id", get(market::market_download))
        // 多端协同 WS（第三战役 P3）：内嵌 axum WS，与网关同生共死
        .route("/v1/ws", get(ws::ws_handler))
        // 多端协同（P4/P5）：手机静态页面托管 + 电脑端配对码/二维码
        .route("/v1/multimodal", get(multimodal_page))
        .route("/v1/multimodal/pair", get(multimodal_pair))
        .nest_service("/v1/mobile", ServeDir::new(mobile_dir()))
        .layer(
            // CORS 收窄（V6.3 安全加固）：只允许官方客户端 origin，拒绝任意跨域。
            // 打包版 WebView 是 tauri://localhost / https://tauri.localhost，dev 是 http://localhost:1420。
            tower_http::cors::CorsLayer::new()
                .allow_origin([
                    "tauri://localhost".parse().unwrap(),
                    "https://tauri.localhost".parse().unwrap(),
                    "http://localhost:1420".parse().unwrap(),
                    "http://127.0.0.1:1420".parse().unwrap(),
                ])
                .allow_methods([
                    axum::http::Method::GET,
                    axum::http::Method::POST,
                    axum::http::Method::OPTIONS,
                ])
                .allow_headers([
                    header::CONTENT_TYPE,
                    header::AUTHORIZATION,
                    header::ACCEPT,
                ]),
        )
        // 远程访问闸门（V8.2 跨网加固）：非可信来源必须在设置里显式「允许公网访问」；
        // 配对类接口再加同 IP 每分钟 5 次频控。放在 CORS 之后 → 预检不受影响。
        .layer(axum::middleware::from_fn(remote_guard))
        .with_state(state)
}

/// 安全闸门：没有来源信息（本机内部调用/单测 oneshot）视为本机，直接放行。
async fn remote_guard(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let ip = req
        .extensions()
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|ci| ci.0.ip());
    let Some(ip) = ip else {
        return next.run(req).await;
    };
    // 两条独立判定，命中任一即视为「公网来源」：
    // ① 来源 IP 不是可信网段（端口映射直连）；
    // ② 请求带 Cloudflare / 反代转发头（隧道从 127.0.0.1 回连，IP 看似本机，实测会被误放行）。
    let from_public =
        !super::remote_access::is_trusted_ip(ip) || super::remote_access::via_public_proxy(req.headers());
    if from_public && !super::remote_access::allow_remote() {
        eprintln!("[WebToExeLhm] 已拒绝公网来源 {ip}：未开启「允许公网访问」");
        return (
            StatusCode::FORBIDDEN,
            Json(json!({"error":{
                "message":"远程访问未开启：请在【手机遥控 → 跨网远程】里打开「允许公网访问」",
                "type":"forbidden","code":"remote_disabled"
            }})),
        )
            .into_response();
    }
    let path = req.uri().path().to_string();
    if path.starts_with("/v1/multimodal") && !super::remote_access::pair_rate_ok(ip) {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({"error":{
                "message":"配对请求过于频繁，请 1 分钟后再试",
                "type":"rate_limited","code":"rate_limited"
            }})),
        )
            .into_response();
    }
    next.run(req).await
}

/// 手机端静态目录（优先级：WTE_MOBILE_DIR 覆盖 > 打包资源目录 > dev 源码相对路径）。
/// 打包版把 public/mobile 复制进 resources/mobile（见 scripts/sign-self-before-bundle.mjs），
/// 安装到任意机器后 current_exe()/resources/mobile 恒存在，/v1/mobile 不再 404。
fn mobile_dir() -> String {
    if let Ok(d) = std::env::var("WTE_MOBILE_DIR") {
        if !d.is_empty() {
            return d;
        }
    }
    // 打包版：exe 同目录下 resources/mobile（NSIS 安装为 $INSTDIR/resources/）。
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            let res = parent.join("resources").join("mobile");
            if res.join("index.html").is_file() {
                return res.to_string_lossy().into_owned();
            }
        }
    }
    // dev 兜底：源码相对路径（构建机）。
    concat!(env!("CARGO_MANIFEST_DIR"), "/../public/mobile").to_string()
}

/// 本机局域网 IPv4（hostname 解析，挑非回环）；多网卡取第一个，失败 None。
/// 取局域网出口 IP：UDP connect 默认路由探测（不发任何包，零依赖）。
///
/// 旧实现按「主机名 DNS 解析」取 IP——多网卡机器（Tailscale/WSL/Hyper-V/VPN 虚拟网卡）
/// 常解析到手机根本访问不到的虚拟网卡地址，手机扫码后连不上（用户实测）。
/// UDP `connect` 只做本机路由查询（不发包）：返回的 local_addr 即默认路由出口网卡，
/// 天然落在真实 WiFi/以太网适配器上；无默认路由时回退主机名解析。
pub fn local_lan_ip() -> Option<String> {
    if let Ok(s) = std::net::UdpSocket::bind("0.0.0.0:0") {
        if s.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = s.local_addr() {
                if !addr.ip().is_loopback() {
                    return Some(addr.ip().to_string());
                }
            }
        }
    }
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "localhost".into());
    (host.as_str(), 0u16)
        .to_socket_addrs()
        .ok()?
        .filter(|a| a.is_ipv4() && !a.ip().is_loopback())
        .map(|a| a.ip().to_string())
        .next()
}

#[cfg(test)]
mod lan_ip_tests {
    use super::local_lan_ip;

    #[test]
    fn lan_ip_smoke() {
        // 有网环境：返回真实网卡 IP；完全离线：回退 None 或主机名解析结果。
        // 红线：绝不能返回 loopback（127.x 会让手机端扫码后连不上）。
        if let Some(ip) = local_lan_ip() {
            let addr: std::net::Ipv4Addr = ip
                .parse()
                .unwrap_or_else(|_| panic!("local_lan_ip 必须是 IPv4：{ip}"));
            assert!(!addr.is_loopback(), "绝不能给手机 127.x：{ip}");
        }
    }
}

#[cfg(test)]
mod tier_field_tests {
    use super::{parse_tier, WTE_TIER_FIELD};
    use crate::route::complexity::ModelTier;
    use serde_json::json;

    #[test]
    fn wte_tier_labels_map_to_model_tier() {
        assert_eq!(parse_tier("cheap"), Some(ModelTier::Cheap));
        assert_eq!(parse_tier(" MID "), Some(ModelTier::Mid));
        assert_eq!(parse_tier("Strong"), Some(ModelTier::Strong));
        assert_eq!(parse_tier("unknown"), None, "认不出的标签退回纯健康度调度");
    }

    #[test]
    fn wte_tier_is_stripped_from_forwarded_body() {
        let mut body = json!({ "model": "auto", "wte_tier": "cheap", "messages": [] });
        let tier = body.get(WTE_TIER_FIELD).and_then(|v| v.as_str()).and_then(parse_tier);
        assert_eq!(tier, Some(ModelTier::Cheap));
        if let Some(obj) = body.as_object_mut() {
            obj.remove(WTE_TIER_FIELD);
        }
        assert!(body.get(WTE_TIER_FIELD).is_none(), "平台扩展字段不得转发上游");
        assert_eq!(body.get("model").and_then(|v| v.as_str()), Some("auto"));
    }
}

#[cfg(test)]
mod models_catalog_tests {
    use super::models;
    use axum::{body::to_bytes, response::IntoResponse};

    /// /v1/models 必须暴露 reasoning 标记：外部 Agent 不知道 "openai-fast"
    /// 实际是 GPT-OSS 20B Reasoning，选一次就烧掉几万 token 免费配额。
    #[tokio::test]
    async fn models_exposes_reasoning_flag() {
        let resp = models().await.into_response();
        let bytes = to_bytes(resp.into_body(), usize::MAX)
            .await
            .expect("读取 /v1/models 响应体");
        let v: serde_json::Value = serde_json::from_slice(&bytes).expect("响应必须是 JSON");
        let data = v["data"].as_array().expect("data 必须是数组");
        let find = |id: &str| -> serde_json::Value {
            data.iter()
                .find(|m| m["id"] == id)
                .cloned()
                .unwrap_or_else(|| panic!("内置池应有 {id}"))
        };
        // 名字带 fast、实际是推理模型：必须标 true
        assert_eq!(find("openai-fast")["reasoning"], serde_json::json!(true));
        // 普通对话模型标 false
        assert_eq!(find("Qwen3.5-9B")["reasoning"], serde_json::json!(false));
        // auto / fast 两个虚拟条目不带该字段（它们是调度别名，不是具体模型）
        let auto = find("auto");
        assert!(
            auto.get("reasoning").is_none(),
            "auto 是调度别名，不该带 reasoning 标记"
        );
    }
}

/// GET /v1/multimodal/pair —— 生成一次性配对 token + 二维码内容（完整 URL）。
/// 可选 `?host=`：跨网（Tailscale 100.x / 公网域名）时用该地址拼链接，手机 4G 也能扫码直连。
async fn multimodal_pair(
    State(state): State<GatewayState>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    // D5：用户点「刷新」→ fresh=1，先作废旧码再发新码，避免界面显示一个已废/已用的码。
    if matches!(q.get("fresh").map(|s| s.trim()), Some("1") | Some("true")) {
        state.ws.revoke_unused_pair_tokens();
    }
    let (token, expiry) = state.ws.gen_pair_token();
    let addr = pair_addr(&q, state.port);
    let tls = pair_tls(&q);
    let (http_scheme, ws_scheme) = if tls { ("https", "wss") } else { ("http", "ws") };
    let url = format!("{http_scheme}://{addr}/v1/mobile/index.html?pair={token}");
    let ws = format!("{ws_scheme}://{addr}/v1/ws");
    Json(json!({
        "token": token,
        "expiresAt": expiry,
        "url": url,
        "ws": ws,
        "host": addr,
        "tls": tls,
        "allowRemote": crate::gateway::remote_access::allow_remote(),
        "hint": if tls {
            "云隧道地址：手机不用装任何软件、也不用同一 WiFi，扫码直接打开即可（地址仅本次会话有效）。"
        } else {
            "把 url 发给手机（同一 WiFi，或两端加入同一虚拟局域网）扫码打开，或手动输入 token 连接。"
        },
    }))
}

/// 解析 `?host=` 覆盖地址：
/// - 未提供 → 本机局域网 IP + 端口（保持原有同 WiFi 行为）
/// - 提供 `100.x.x.x` / `my-pc.tailxxx.ts.net` / `host:port` → 原样（缺端口则补上网关端口）
/// - 提供域名 + `tls=1`（Cloudflare 隧道）→ **不补端口**：隧道域名对外就是 443
/// 仅允许字母数字与 `. : - _`，避免把任意输入拼进 WS 地址（不解析、不联网）。
fn pair_addr(q: &HashMap<String, String>, port: u16) -> String {
    let raw = q.get("host").map(|s| s.trim()).unwrap_or("");
    let cleaned: String = raw
        .trim_start_matches("http://")
        .trim_start_matches("https://")
        .trim_start_matches("ws://")
        .trim_start_matches("wss://")
        .trim_end_matches('/')
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | ':' | '-' | '_'))
        .collect();
    if cleaned.is_empty() {
        return format!(
            "{}:{}",
            local_lan_ip().unwrap_or_else(|| "127.0.0.1".into()),
            port
        );
    }
    // 已带纯数字端口就不再补（IPv6 字面量本页不支持，属已知限制）
    let has_port = cleaned
        .rsplit_once(':')
        .map(|(_, p)| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
        .unwrap_or(false);
    if has_port {
        return cleaned;
    }
    // 隧道场景给的是域名（走 443/SNI），补上本机端口会把手机带到不通的地址；
    // 纯数字 IP（局域网 / Tailscale）没有这样的大厂反代，仍按原规则补端口。
    let looks_like_domain = cleaned.chars().any(|c| c.is_ascii_alphabetic());
    if pair_tls(q) && looks_like_domain {
        return cleaned;
    }
    format!("{cleaned}:{port}")
}

/// 是否要求走 TLS：`?tls=1`（云隧道/反代场景）→ 链接用 https、WS 用 wss。
/// 手机端 `app.js` 本来就会按 `location.protocol` 自动选 wss，这里只是让生成的链接先对。
fn pair_tls(q: &HashMap<String, String>) -> bool {
    matches!(
        q.get("tls").map(|s| s.trim()),
        Some("1") | Some("true") | Some("yes")
    )
}

/// GET /v1/multimodal —— 电脑端配对码展示页（浏览器打开即得，无需前端 Vue build）。
/// 可选 `?host=`：跨网场景用虚拟局域网/公网地址生成二维码（见 [`pair_addr`]）；
/// 可选 `?tls=1`：云隧道场景生成 https/wss 链接。
async fn multimodal_page(
    State(state): State<GatewayState>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    // 真·一次性：每次打开配对页（含点「刷新」重开）都先作废全部未使用的旧码，
    // 保证同一时刻只有屏幕上的这一枚有效，旧码立刻失效。
    state.ws.revoke_unused_pair_tokens();
    let (token, _expiry) = state.ws.gen_pair_token();
    let addr = pair_addr(&q, state.port);
    let (http_scheme, ws_scheme) = if pair_tls(&q) { ("https", "wss") } else { ("http", "ws") };
    let url = format!("{http_scheme}://{addr}/v1/mobile/index.html?pair={token}");
    let ws = format!("{ws_scheme}://{addr}/v1/ws");
    // 跨网模式（带 host）与同网模式文案分开，避免把 4G 用户误导成「必须同一 WiFi」。
    let net_tip = if pair_tls(&q) {
        "云隧道模式：手机无需安装任何软件、也无需同一 WiFi，直接扫码即可连（该地址仅本次会话有效）。"
    } else if addr.starts_with("127.") || local_lan_ip().as_deref() == Some(addr.split(':').next().unwrap_or("")) {
        "手机与电脑连<b>同一 WiFi</b>，用相机扫下方二维码，或手动输入配对码连接。"
    } else {
        "跨网模式：手机走 4G/5G 也能连（两端需加入同一虚拟局域网 / Tailscale），扫码或输入配对码即可。"
    };
    let html = format!(
        r#"<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>多端协同 · 配对码</title>
<style>body{{font-family:system-ui,'Segoe UI','Microsoft YaHei';background:#0a0f1e;color:#e6f1ff;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}}
.card{{background:#111a2e;border:1px solid #23d5d5;border-radius:16px;padding:32px;max-width:520px;width:90%}}
h1{{font-size:20px;color:#23d5d5;margin:0 0 8px}} p{{color:#8aa0c0;font-size:14px;line-height:1.6}}
.code{{font-size:32px;letter-spacing:6px;background:#0a0f1e;border:1px dashed #23d5d5;border-radius:10px;padding:16px;text-align:center;margin:16px 0;font-family:Consolas,monospace;color:#fff}}
.url{{word-break:break-all;background:#0a0f1e;border-radius:8px;padding:10px;font-size:13px;color:#9fd7d7}}
.meta{{font-size:12px;color:#5a6f8f;margin-top:12px}} .tip{{color:#23d5d5;font-size:13px;margin-top:16px}}
#qr{{display:flex;justify-content:center;margin:12px 0}} img{{image-rendering:pixelated}}
</style></head><body><div class="card">
<h1>📱 多端协同 · 手机远控配对</h1>
<p>{net_tip}</p>
<div id="qr"></div>
<div class="code" id="tok">{token}</div>
<p class="url" id="url">{url}</p>
<p class="meta">WS：{ws} · 配对码一次性，120 秒内使用</p>
<p class="tip">手机连上后即可远程指挥：发 <b>@Coder 写个 Hello World</b> 触发编译。</p>
</div>
<!-- 二维码库随包内置（/v1/mobile/qrcode.min.js），断网/被墙也能出码 -->
<script src="/v1/mobile/qrcode.min.js"></script>
<script>
try {{
  var qr = qrcode(0, 'M'); qr.addData('{url}'); qr.make();
  document.getElementById('qr').innerHTML = qr.createImgTag(6, 16);
}} catch(e) {{ /* CDN 失败降级：仅显示配对码文本，可手动输入 */ }}
</script></body></html>"#,
        token = token,
        url = url,
        ws = ws,
        net_tip = net_tip
    );
    Html(html)
}

/// GET /health
async fn health(State(state): State<GatewayState>) -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "gateway": "free-gateway",
        "pool": "free-pool",
        "host": "127.0.0.1",
        "port": state.port,
        // 跟随 Cargo 包版本，避免发版后 /health 仍报旧号（曾硬编码 6.2.0-rust）
        "version": concat!(env!("CARGO_PKG_VERSION"), "-rust"),
        "auth": "dynamic-token|external-key",
        "externalKey": crate::gateway::external_key_opt().is_some(),
        "sources": catalog::pool().len(),
    }))
}

/// GET /v1/usage —— 当日配额用量（前端 Token 看板）。
/// 返回 { date, requests, tokens, requestLimit, tokenLimit, remaining }。
async fn usage(State(state): State<GatewayState>) -> impl IntoResponse {
    let (requests, tokens, req_limit, tok_limit) = {
        let q = state.quota.lock().unwrap_or_else(|e| e.into_inner());
        q.usage()
    };
    Json(json!({
        "date": state.quota.lock().unwrap_or_else(|e| e.into_inner()).date,
        "requests": requests,
        "tokens": tokens,
        "requestLimit": req_limit,
        "tokenLimit": tok_limit,
        "requestsRemaining": req_limit.saturating_sub(requests),
        "tokensRemaining": tok_limit.saturating_sub(tokens),
    }))
}

/// GET /v1/provider-health —— 算力健康度看板数据（Rust 原生调度）。
///
/// 返回每个免费渠道的：健康度评分 / 成功率 / 延迟 EMA / 降级状态 / 频控用量。
/// 前端「扩展中心 · 算力健康度」Tab 经 Tauri IPC 或直接 fetch 本端点读取。
async fn provider_health(State(state): State<GatewayState>) -> impl IntoResponse {
    let providers = state.health.snapshot_all(Some(&state.budget));
    let ids: Vec<String> = providers.iter().map(|p| p.id.clone()).collect();
    let rate = state.ratelimit.snapshot(&ids);
    Json(json!({
        "ok": true,
        "providers": providers,
        "rate": rate,
    }))
}

/// 校验动态 token（Authorization: Bearer <token>）。401 统一提示。
fn check_auth(headers: &HeaderMap, expect: &str) -> bool {
    let Some(v) = headers.get(header::AUTHORIZATION) else {
        return false;
    };
    let Ok(s) = v.to_str() else {
        return false;
    };
    let bearer = s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer "));
    bearer == Some(expect)
}

/// 配额检查：超限返回 429 错误响应，放行返回 None。
///
/// 注意：这是 **v2 关闭时的回退路径**。文案已统一成「平台每日赠送额度」口径——
/// 旧的「今日免费 Token 已用完（单设备每日约 …）」说法会让人以为在甩锅给上游，已下线。
fn check_quota(quota: &Mutex<QuotaState>) -> Option<Response> {
    let mut q = quota.lock().unwrap_or_else(|e| e.into_inner());
    match q.check() {
        QuotaDecision::Allow { .. } => None,
        QuotaDecision::ExceededRequests { limit } => Some(json_error(
            429,
            format!("{}今日请求次数已用完（每日 {limit} 次），明日 00:00 自动续上。绑定自己的 API Key 可立即继续使用。", crate::quota_core::DEVICE_GRANT_LABEL),
            "quota_exceeded",
        )),
        QuotaDecision::ExceededTokens { .. } => Some(json_error(
            429,
            format!("{}今日已用完，明日 00:00 自动为您续上。绑定自己的 API Key 可立即继续使用。", crate::quota_core::DEVICE_GRANT_LABEL),
            "quota_exceeded",
        )),
    }
}

/// GET /v1/models —— 返回免 Key 池目录 + auto/fast 伪模型（对齐运行中网关 28 款）。
async fn models() -> impl IntoResponse {
    let mut data: Vec<Value> = vec![
        json!({
            "id": "auto", "object": "model", "created": 0, "owned_by": "free-pool",
            "name": "自动切换（推荐）",
            "description": "自动挑当前最快的免费模型，失败自动换下一个；带图片时自动切到识图模型",
            "inputModalities": ["text", "image"],
        }),
        json!({
            "id": "fast", "object": "model", "created": 0, "owned_by": "free-pool",
            "name": "最快模型（简单问题）",
            "description": "纯按实测速度挑模型，适合一句话问答/翻译/补全；带图片时自动切识图模型",
            "inputModalities": ["text", "image"],
        }),
    ];
    for m in catalog::pool().iter() {
        let modalities = if m.vision { json!(["text", "image"]) } else { json!(["text"]) };
        // reasoning：外部 Agent（Cursor / Cline / 自写脚本）据此刻意避开推理模型——
        // 它们不知道 "openai-fast" 实际是 GPT-OSS 20B Reasoning，选中一次就烧掉
        // 几万 token 配额（真事故：单请求 31.7 万 token）。auto/fast 已在内部对推理模型降权。
        let reasoning = catalog::is_reasoning_model(&m.id);
        data.push(json!({
            "id": m.id, "object": "model", "created": 0, "owned_by": "free-pool",
            "name": m.name, "description": m.description,
            "inputModalities": modalities,
            "reasoning": reasoning,
        }));
    }
    Json(json!({ "object": "list", "data": data }))
}

/// POST /v1/chat/completions
async fn chat_completions(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    // —— 鉴权（V8.1）：动态 token 或外部固定 Key，二者其一 ——
    let external_ok = crate::gateway::external_key_opt()
        .map(|k| check_auth(&headers, &k))
        .unwrap_or(false);
    if !check_auth(&headers, &state.token) && !external_ok {
        return json_error(
            401,
            "未授权：缺少或错误的凭据（动态 Token 或网关外部 Key）。",
            "unauthorized",
        );
    }
    // —— 每日额度闸（v2 灰度优先；`WTE_QUOTA_V2` 未开启则走旧 quota）——
    // 口径统一成「平台每日赠送额度」：用完的提示必须说"明天自动续上"，不能像防滥用限流。
    let mut v2_res: Option<crate::quota_core::Reservation> = None;
    let mut v2_prompt_tokens: u64 = 0;
    // 测试开关（开发终端「不限流」）：只跳过本机网关的每日额度闸，
    // 鉴权与上游调度不变；发版时该入口随开发终端一起隐藏。
    if !crate::gateway::test_unlimited() {
        if crate::quota_core::enabled() {
            if let Some(core) = crate::quota_core::global() {
                // v2 额度路径的请求限额与旧路径同源：`state.quota` 已把「env/默认」或
                // 测试注入（with_limits）固定到 request_limit。此前 v2 单独读 env，导致
                // start_server_with_limits 注入的限额被忽略（smoke_quota_exceeded 拿不到 429）。
                let req_limit = state.quota.lock().unwrap_or_else(|e| e.into_inner()).request_limit();
                // 原子「检查+记账」：不再 requests_today() 与 note_request() 两次取锁
                //（并发下可集体越限，Rust 网关 #7）。
                if !core.try_note_request(req_limit) {
                    return json_error(
                        429,
                        format!("{}今日请求次数已用完（每日 {req_limit} 次），明日 00:00 自动续上。绑定自己的 API Key 可立即继续使用。", crate::quota_core::DEVICE_GRANT_LABEL),
                        "quota_exceeded",
                    );
                }
                v2_prompt_tokens = crate::quota_core::estimate_prompt_tokens(body.to_string().len());
                match crate::quota_core::reserve_for(crate::quota_core::DEVICE_SCOPE, v2_prompt_tokens) {
                    Ok(r) => v2_res = r,
                    Err(e) => return json_error(429, e.message(), "quota_exceeded"),
                }
            } else {
                // v2 开启但核心未 boot（集成测试进程不调 lib.rs::boot()，global() 为 None）：
                // 回退旧路径。配额门绝不能因核心缺失而静默关闭（否则异常态/测试下形同虚设）。
                if let Some(err) = check_quota(&state.quota) {
                    return err;
                }
                state.quota.lock().unwrap_or_else(|e| e.into_inner()).record_request();
            }
        } else if let Some(err) = check_quota(&state.quota) {
            return err;
        }
        // 旧口径：请求次数按「进入网关」计（防空消息爆破）；v2 已在上面 `note_request` 计过。
        // v2 disabled 时上方 else-if 只 check 未 record，这里补 record；v2 enabled 时此分支不执行。
        if !crate::quota_core::enabled() {
            state.quota.lock().unwrap_or_else(|e| e.into_inner()).record_request();
        }
    }
    let quota = state.quota.clone();

    // messages 非空校验（契约 bad_messages）
    let messages_ok = body
        .get("messages")
        .and_then(|v| v.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    if !messages_ok {
        return json_error(400, "messages 不能为空", "bad_messages");
    }

    let is_stream = body.get("stream").and_then(|v| v.as_bool()).unwrap_or(true);
    let model = body.get("model").and_then(|v| v.as_str()).unwrap_or("auto");
    let model = model.trim().to_string();
    // —— L6 经济路由（能力 6）——
    // 主脑按任务难度算出的档位（cheap/mid/strong）随请求体透传进来，网关只把它
    // 当成「候选尝试顺序的偏好」，且排在付费红线之后（见 upstream::tier_preferred）。
    // 该字段是本平台扩展，转发上游前必须剔除，避免污染 OpenAI 标准请求体。
    let tier = body
        .get(WTE_TIER_FIELD)
        .and_then(|v| v.as_str())
        .and_then(parse_tier);
    // 调试「随机池」开关：body 里带 wte_shuffle=true 时，auto 调度打散免费候选，均匀使用 28 模型
    let shuffle = body
        .get(WTE_SHUFFLE_FIELD)
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let mut body = body;
    if let Some(obj) = body.as_object_mut() {
        obj.remove(WTE_TIER_FIELD);
        obj.remove(WTE_SHUFFLE_FIELD);
    }

    // 调用方总预算（可选）：意图兜底等交互链路会带 `x-wte-budget-ms`，
    // 网关据此在预算内轮询节点并收敛单次首字超时，避免调用方先超时、把网关的
    // 真实失败原因吞掉（旧表现：客户端 4s 超时 → 静默降级本地规则）。
    let budget_ms = headers
        .get("x-wte-budget-ms")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|ms| (1_000..=180_000).contains(ms));
    let deadline = budget_ms.map(|ms| Instant::now() + Duration::from_millis(ms));

    // 解析目标模型 → 上游调用（健康度排序 + 频控 + 熔断 + L6 难度档位）
    let call: Result<Body, upstream::ChatFailure> = if model == "auto" {
        upstream::stream_auto_with_deadline(
            body.clone(),
            false,
            tier,
            &state.circuit,
            &state.health,
            &state.ratelimit,
            &state.budget,
            deadline,
            shuffle,
        )
        .await
    } else if model == "fast" {
        upstream::stream_auto_with_deadline(
            body.clone(),
            true,
            tier,
            &state.circuit,
            &state.health,
            &state.ratelimit,
            &state.budget,
            deadline,
            shuffle,
        )
        .await
    } else {
        match catalog::find_pool_model(&model) {
            Some(entry) => {
                match upstream::stream_model(
                    &entry,
                    body.clone(),
                    &state.circuit,
                    &state.health,
                    &state.ratelimit,
                    &state.budget,
                )
                .await
                {
                    Ok(b) => Ok(b),
                    Err(e) if entry.channel_id.is_some() => {
                        // 安全隔离：极客保险箱里的私有渠道（如本地 Claude 代理）挂掉
                        // （超时 / 429 / 5xx）→ 自动降级回内置免费池，主脑不卡死。
                        eprintln!(
                            "[gateway] 私有渠道 {} 不可用（{}），自动降级到内置免费池 auto",
                            entry.id, e.message
                        );
                        upstream::stream_auto_with_deadline(
                            body.clone(),
                            false,
                            tier,
                            &state.circuit,
                            &state.health,
                            &state.ratelimit,
                            &state.budget,
                            deadline,
                            shuffle,
                        )
                        .await
                    }
                    Err(e) => Err(e),
                }
            }
            None => {
                return json_error(
                    400,
                    format!(
                        "免费池里没有模型 {model}。GET /v1/models 可看完整列表。",
                    ),
                    "model_not_found",
                )
            }
        }
    };

    // 记账：token 按响应量估算在下面累加（请求次数已提前计）
    match call {
        Ok(stream_body) => {
            if is_stream {
                // v2：流式按"字节→token"累计，流结束（Body 被 drop）时一次性结算；
                //     拿不到真实 usage 就按累计估算（账本标 est_only 语义）。
                if let Some(res) = v2_res.take() {
                    let guard = Arc::new(SettleOnce {
                        res: std::sync::Mutex::new(Some(res)),
                        out: Arc::new(std::sync::atomic::AtomicU64::new(v2_prompt_tokens)),
                    });
                    let counting = counting_body_v2(stream_body, guard);
                    return sse_response(counting);
                }
                let counting = counting_body(stream_body, quota.clone());
                sse_response(counting)
            } else {
                // 非流式：收集 SSE 字节，解析拼接 content/reasoning，返回 chat.completion JSON
                match collect_and_aggregate(stream_body).await {
                    Ok(agg) => {
                        // 估算 token：content + reasoning 字节 /4
                        let est = agg["choices"][0]["message"]["content"]
                            .as_str()
                            .map(|s| estimate_tokens(s.len()))
                            .unwrap_or(0);
                        if let Some(res) = v2_res.take() {
                            crate::quota_core::settle(
                                Some(res),
                                Some(v2_prompt_tokens + est as u64),
                            );
                        } else {
                            quota.lock().unwrap_or_else(|e| e.into_inner()).add_tokens(est);
                        }
                        Json(agg).into_response()
                    }
                    Err(e) => {
                        crate::quota_core::release(v2_res.take());
                        eprintln!("[gateway] 502 上游聚合失败: {e}");
                        json_error(502, e, "upstream_failed")
                    }
                }
            }
        }
        Err(f) => {
            // 请求失败：预留额度必须归还，不能把"没发生的一次调用"记成消耗
            crate::quota_core::release(v2_res.take());
            eprintln!("[gateway] 502 上游失败: {}", f.message);
            json_error(502, f.message, "upstream_failed")
        }
    }
}

/// 流式结算守卫：Body 流被消费完/断开时（`Arc` 最后一个引用释放）自动 `settle`。
/// 用 `Arc` + `Drop` 而不是"读完再补记账"，是因为 SSE 可能在任意时刻断线，
/// 断线也必须把已经吐出去的字节记进账本。
struct SettleOnce {
    res: std::sync::Mutex<Option<crate::quota_core::Reservation>>,
    out: Arc<std::sync::atomic::AtomicU64>,
}

impl Drop for SettleOnce {
    fn drop(&mut self) {
        let r = self
            .res
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(r) = r {
            let used = self.out.load(std::sync::atomic::Ordering::Relaxed);
            let reserved = r.tokens();
            crate::quota_core::settle(Some(r), Some(used.max(reserved)));
        }
    }
}

/// v2 流式计数包装：逐块累加估算 token，守卫随流释放时结算。
fn counting_body_v2(body: Body, guard: Arc<SettleOnce>) -> Body {
    use futures_util::StreamExt;
    let out = guard.out.clone();
    let stream = body.into_data_stream().inspect(move |chunk| {
        if let Ok(bytes) = chunk {
            let est = estimate_tokens(bytes.len());
            if est > 0 {
                out.fetch_add(est, std::sync::atomic::Ordering::Relaxed);
            }
        }
        // 持有 guard 到流结束（闭包被 Body 持有，Body drop → guard drop → settle）
        let _hold = &guard;
    });
    Body::from_stream(stream)
}

/// 流式 body 计数包装：逐块累加响应字节 → 估算 token → 计入配额。
fn counting_body(body: Body, quota: Arc<Mutex<QuotaState>>) -> Body {
    use futures_util::StreamExt;
    let stream = body.into_data_stream().inspect(move |chunk| {
        if let Ok(bytes) = chunk {
            let est = estimate_tokens(bytes.len());
            if est > 0 {
                quota.lock().unwrap_or_else(|e| e.into_inner()).add_tokens(est);
            }
        }
    });
    Body::from_stream(stream)
}

/// SSE 响应（Content-Type text/event-stream，透传上游字节流）。
fn sse_response(body: Body) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::CONNECTION, "keep-alive")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(body)
        .unwrap_or_else(|_| {
            json_error(500, "SSE 响应构造失败", "internal")
        })
}

/// 非流式聚合：读透传流的所有字节，解析 SSE data 帧，拼出 content/reasoning + finish_reason。
async fn collect_and_aggregate(body: Body) -> Result<Value, String> {
    let bytes = axum::body::to_bytes(body, 32 * 1024 * 1024)
        .await
        .map_err(|e| format!("读取上游流失败：{e}"))?;
    let text = String::from_utf8_lossy(&bytes);
    let mut content = String::new();
    let mut reasoning = String::new();
    let mut finish_reason = "stop".to_string();
    // 工具调用分片聚合：SSE 里 tool_calls 按 index 分块下发（name 只来一次，arguments 逐片拼接），
    // 早期版本只拼 content，导致「上游明明返回了工具调用，聚合后却什么都没有」，
    // 前端只能走文本降级 —— 真实模型的 Function Calling 因此完全失效。
    let mut tool_calls: std::collections::BTreeMap<u64, Value> = std::collections::BTreeMap::new();

    for line in text.lines() {
        let line = line.trim();
        if !line.starts_with("data:") {
            continue;
        }
        let payload = line[5..].trim();
        if payload == "[DONE]" {
            break;
        }
        let Ok(chunk) = serde_json::from_str::<Value>(payload) else { continue };
        let choice = chunk.get("choices").and_then(|c| c.get(0));
        if let Some(delta) = choice.and_then(|c| c.get("delta")) {
            if let Some(t) = delta.get("content").and_then(|v| v.as_str()) {
                content.push_str(t);
            }
            if let Some(t) = delta.get("reasoning_content").and_then(|v| v.as_str()) {
                reasoning.push_str(t);
            }
            if let Some(arr) = delta.get("tool_calls").and_then(|v| v.as_array()) {
                for tc in arr {
                    let idx = tc.get("index").and_then(|v| v.as_u64()).unwrap_or(0);
                    let entry = tool_calls.entry(idx).or_insert_with(|| {
                        json!({ "id": "", "type": "function", "function": { "name": "", "arguments": "" } })
                    });
                    if let Some(id) = tc.get("id").and_then(|v| v.as_str()) {
                        if !id.is_empty() {
                            entry["id"] = json!(id);
                        }
                    }
                    if let Some(t) = tc.get("type").and_then(|v| v.as_str()) {
                        if !t.is_empty() {
                            entry["type"] = json!(t);
                        }
                    }
                    if let Some(f) = tc.get("function") {
                        if let Some(n) = f.get("name").and_then(|v| v.as_str()) {
                            if !n.is_empty() {
                                entry["function"]["name"] = json!(n);
                            }
                        }
                        if let Some(a) = f.get("arguments").and_then(|v| v.as_str()) {
                            let cur = entry["function"]["arguments"].as_str().unwrap_or("");
                            entry["function"]["arguments"] = json!(format!("{cur}{a}"));
                        }
                    }
                }
            }
        }
        if let Some(fr) = choice.and_then(|c| c.get("finish_reason")).and_then(|v| v.as_str()) {
            if !fr.is_empty() {
                finish_reason = fr.to_string();
            }
        }
    }

    let mut message = json!({ "role": "assistant", "content": content });
    if !reasoning.is_empty() {
        message["reasoning_content"] = json!(reasoning);
    }
    if !tool_calls.is_empty() {
        // 补齐 id：个别上游只给 index 不给 id，前端按 OpenAI 契约需要稳定 id 回灌
        let mut out: Vec<Value> = Vec::with_capacity(tool_calls.len());
        for (i, (_, mut v)) in tool_calls.into_iter().enumerate() {
            if v["id"].as_str().unwrap_or("").is_empty() {
                v["id"] = json!(format!("call_{}_{}", uuid_like(), i));
            }
            out.push(v);
        }
        message["tool_calls"] = json!(out);
        if finish_reason == "stop" {
            finish_reason = "tool_calls".to_string();
        }
    }
    Ok(json!({
        "id": format!("chatcmpl-rust-{}", uuid_like()),
        "object": "chat.completion",
        "created": chrono_now(),
        "model": "",
        "choices": [{ "index": 0, "message": message, "finish_reason": finish_reason }],
    }))
}

/// JSON 错误响应（对齐网关 error 结构）。`pub(crate)` 供 market 模块复用。
pub(crate) fn json_error(status: u16, message: impl Into<String>, code: &str) -> Response {
    let body = json!({
        "error": {
            "message": message.into(),
            "type": "invalid_request_error",
            "code": code,
        }
    });
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_REQUEST);
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Body::from(serde_json::to_vec(&body).unwrap_or_default()))
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

/// 伪随机短 id（对齐 chatcmpl-xxx 形态；POC 无需密码学强度）。
fn uuid_like() -> String {
    let n: u64 = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    format!("{:x}{:x}", n, rand_salt())
}

fn rand_salt() -> u64 {
    // 标准库随机哈希器 + 纳秒时间混合，足够生成非重复 id
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let mut h = RandomState::new().build_hasher();
    let n = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    h.write_u64(n);
    h.finish()
}

/// 当前 unix 秒。
fn chrono_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod provider_health_tests {
    use super::*;
    use crate::gateway::start_server_with_limits;

    /// 端到端：启动真实网关 → GET /v1/provider-health → 断言返回各渠道健康度结构。
    #[tokio::test]
    async fn provider_health_endpoint_returns_json() {
        let port = 18787u16;
        if start_server_with_limits(port, port, Some((100, 100_000)))
            .await
            .is_err()
        {
            eprintln!("端口 {port} 被占用，跳过端到端健康度测试");
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let resp = client
            .get(format!("http://127.0.0.1:{port}/v1/provider-health"))
            .send()
            .await
            .expect("请求 /v1/provider-health 失败");
        assert!(resp.status().is_success(), "端点应 200");
        let body: Value = resp.json().await.expect("解析 JSON 失败");
        assert_eq!(body["ok"], true);
        let providers = body["providers"].as_array().expect("providers 应为数组");
        assert!(!providers.is_empty(), "应至少有一个免费渠道");
        let p0 = &providers[0];
        for key in ["id", "score", "success_rate", "latency_ms", "state"] {
            assert!(p0.get(key).is_some(), "渠道快照缺少字段 {key}");
        }
        assert!(body["rate"].as_array().is_some(), "rate 应为数组");
    }

    /// 跨网加固回归：`?tls=1` 必须生成 https/wss，配对码必须 8 位且非空。
    /// 这条测试守的是「手机扫码拿到的地址协议对不对」——协议错了手机浏览器会直接拦。
    #[tokio::test]
    async fn pair_endpoint_honours_tls_and_uses_8_char_token() {
        let port = 18788u16;
        if start_server_with_limits(port, port, Some((100, 100_000)))
            .await
            .is_err()
        {
            eprintln!("端口 {port} 被占用，跳过配对接口加固测试");
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        let client = reqwest::Client::builder().no_proxy().build().unwrap();

        // 云隧道场景：host 为 trycloudflare 域名 + tls=1
        let resp = client
            .get(format!(
                "http://127.0.0.1:{port}/v1/multimodal/pair?host=demo-test.trycloudflare.com&tls=1"
            ))
            .send()
            .await
            .expect("请求 /v1/multimodal/pair 失败");
        assert!(resp.status().is_success(), "配对接口应 200");
        let body: Value = resp.json().await.expect("解析配对 JSON 失败");
        let token = body["token"].as_str().unwrap_or("");
        assert_eq!(token.len(), 8, "配对码应为 8 位，实际 {token:?}");
        assert_eq!(body["tls"], true);
        assert_eq!(
            body["host"].as_str().unwrap_or(""),
            "demo-test.trycloudflare.com",
            "隧道域名走 443，不能补本机端口"
        );
        let url = body["url"].as_str().unwrap();
        assert!(url.starts_with("https://"), "tls=1 时链接必须 https：{url}");
        let ws = body["ws"].as_str().unwrap();
        assert!(ws.starts_with("wss://"), "tls=1 时 WS 必须 wss：{ws}");

        // 局域网场景（不带 tls）：仍应是 http/ws，避免把同 WiFi 用户带偏
        let resp2 = client
            .get(format!("http://127.0.0.1:{port}/v1/multimodal/pair?host=192.168.1.9"))
            .send()
            .await
            .expect("请求 /v1/multimodal/pair 失败");
        let body2: Value = resp2.json().await.expect("解析配对 JSON 失败");
        assert!(body2["url"].as_str().unwrap().starts_with("http://"));
        assert!(body2["ws"].as_str().unwrap().starts_with("ws://"));
        assert_eq!(body2["tls"], false);
    }
}

/// 非流式聚合的回归测试（不依赖网络）：工具调用分片必须被拼回完整 tool_calls。
#[cfg(test)]
mod aggregate_tests {
    use super::*;
    use axum::body::Body;

    fn sse(frames: &[&str]) -> Body {
        let mut raw = String::new();
        for f in frames {
            raw.push_str(&format!("data: {f}\n\n"));
        }
        raw.push_str("data: [DONE]\n\n");
        Body::from(raw)
    }

    #[tokio::test]
    async fn aggregates_streamed_tool_call_fragments() {
        let body = sse(&[
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"write_file","arguments":"{\"path\":"}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"a.cpp\"}"}}]}}]}"#,
            r#"{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}"#,
        ]);
        let out = collect_and_aggregate(body).await.expect("聚合应成功");
        let msg = &out["choices"][0]["message"];
        let calls = msg["tool_calls"].as_array().expect("tool_calls 必须被保留");
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0]["id"], "call_1");
        assert_eq!(calls[0]["type"], "function");
        assert_eq!(calls[0]["function"]["name"], "write_file");
        assert_eq!(calls[0]["function"]["arguments"], "{\"path\":\"a.cpp\"}");
        assert_eq!(out["choices"][0]["finish_reason"], "tool_calls");
    }

    #[tokio::test]
    async fn keeps_multiple_tool_calls_in_index_order() {
        let body = sse(&[
            r#"{"choices":[{"delta":{"tool_calls":[{"index":1,"id":"b","type":"function","function":{"name":"finish","arguments":"{}"}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","type":"function","function":{"name":"list_dir","arguments":"{}"}}]}}]}"#,
        ]);
        let out = collect_and_aggregate(body).await.expect("聚合应成功");
        let calls = out["choices"][0]["message"]["tool_calls"].as_array().unwrap();
        assert_eq!(calls[0]["id"], "a");
        assert_eq!(calls[1]["id"], "b");
    }

    #[tokio::test]
    async fn plain_text_stream_still_aggregates() {
        let body = sse(&[
            r#"{"choices":[{"delta":{"content":"你好"}}]}"#,
            r#"{"choices":[{"delta":{"content":"，世界"},"finish_reason":"stop"}]}"#,
        ]);
        let out = collect_and_aggregate(body).await.expect("聚合应成功");
        assert_eq!(out["choices"][0]["message"]["content"], "你好，世界");
        assert!(out["choices"][0]["message"].get("tool_calls").is_none());
    }

    #[tokio::test]
    async fn fills_missing_tool_call_id() {
        let body = sse(&[
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"finish","arguments":"{}"}}]}}]}"#,
        ]);
        let out = collect_and_aggregate(body).await.expect("聚合应成功");
        let id = out["choices"][0]["message"]["tool_calls"][0]["id"]
            .as_str()
            .unwrap_or_default();
        assert!(!id.is_empty(), "缺失 id 时必须补齐，否则前端无法回灌");
    }
}

/// 真实模型端到端（默认忽略：依赖外网与免费池可用性，按需手动跑）。
/// 跑法：`cargo test --lib real_model_chat_roundtrip -- --ignored --nocapture`
/// 验证链路：内嵌网关鉴权 → 免费池上游 → 真实模型回复 / 工具调用。
#[cfg(test)]
mod real_model_e2e {
    use super::*;
    use crate::gateway::{gateway_token, start_server_with_limits};

    #[tokio::test]
    #[ignore = "requires-net: 依赖外网与免费池，手动执行：cargo test --lib real_model_chat_roundtrip -- --ignored"]
    async fn real_model_chat_roundtrip() {
        let port = 18899u16;
        let started = start_server_with_limits(port, port, Some((50, 200_000))).await;
        if started.is_err() {
            eprintln!("端口 {port} 被占用，跳过真实模型端到端");
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;

        // max_tokens 必须给够：免费池多为思考模型，预算太小会全烧在推理上、
        // 正文为空（finish_reason=length），看起来像「模型没说话」。
        let body = serde_json::json!({
            "model": "auto",
            "stream": false,
            "max_tokens": 800,
            "messages": [
                { "role": "user", "content": "只回复两个字：收到" }
            ]
        });
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(90))
            .build()
            .unwrap();
        let resp = client
            .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
            .bearer_auth(gateway_token())
            .json(&body)
            .send()
            .await
            .expect("请求内嵌网关失败（网络不可达？）");

        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        eprintln!("[e2e] status={status} body={}", &text[..text.len().min(600)]);
        assert!(status.is_success(), "真实模型端到端失败：{status} {text}");
        let json: Value = serde_json::from_str(&text).expect("网关应返回 JSON");
        let content = json["choices"][0]["message"]["content"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        assert!(!content.trim().is_empty(), "模型应返回非空内容：{text}");
    }

    /// 真实模型是否真的支持 Function Calling（P0-06 降级策略的前提）。
    ///
    /// 跑法：`cargo test --lib real_model_tool_call_roundtrip -- --ignored --nocapture`
    /// 现象解读：若返回 tool_calls 为空，说明该免费模型不支持工具调用，
    /// 前端会走「代码块文本」降级链，而不是假装成功。
    #[tokio::test]
    #[ignore = "requires-net: 依赖外网与免费池，手动执行：cargo test --lib real_model_tool_call_roundtrip -- --ignored"]
    async fn real_model_tool_call_roundtrip() {
        let port = 18900u16;
        if start_server_with_limits(port, port, Some((50, 200_000)))
            .await
            .is_err()
        {
            eprintln!("端口 {port} 被占用，跳过真实模型工具调用端到端");
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;

        let body = serde_json::json!({
            "model": "auto",
            "stream": false,
            "max_tokens": 800,
            "messages": [
                { "role": "system", "content": "必须调用工具完成，不要用文字回答。" },
                { "role": "user", "content": "把 hello 写入 src/main.cpp，然后收尾。" }
            ],
            "tools": [
                {
                    "type": "function",
                    "function": {
                        "name": "write_file",
                        "description": "写入源码文件",
                        "parameters": {
                            "type": "object",
                            "properties": {
                                "path": { "type": "string" },
                                "content": { "type": "string" }
                            },
                            "required": ["path", "content"]
                        }
                    }
                },
                {
                    "type": "function",
                    "function": {
                        "name": "finish",
                        "description": "任务完成",
                        "parameters": {
                            "type": "object",
                            "properties": { "summary": { "type": "string" } },
                            "required": ["summary"]
                        }
                    }
                }
            ]
        });
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(90))
            .build()
            .unwrap();
        let resp = client
            .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
            .bearer_auth(gateway_token())
            .json(&body)
            .send()
            .await
            .expect("请求内嵌网关失败（网络不可达？）");
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        eprintln!(
            "[e2e-tools] status={status} body={}",
            &text[..text.len().min(800)]
        );
        assert!(status.is_success(), "真实模型工具调用失败：{status} {text}");
        let json: Value = serde_json::from_str(&text).expect("网关应返回 JSON");
        let calls = json["choices"][0]["message"]["tool_calls"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        assert!(
            !calls.is_empty(),
            "免费池模型未返回 tool_calls（不支持 FC，前端应走文本降级）：{text}"
        );
        let name = calls[0]["function"]["name"].as_str().unwrap_or_default();
        eprintln!("[e2e-tools] 命中工具：{name}");
    }
}
