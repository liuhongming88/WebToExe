//! axum 路由（V6.2.0 网关引擎原生化 · 模块 1 之 HTTP 壳）
//!
//! 契约（100% 对齐 free-gateway.js v1.0.0）：
//! - GET  /health               → { ok, gateway:"free-gateway", pool:"free-pool", port, version }
//! - GET  /v1/models            → { object:"list", data:[{id,object,created,owned_by,name,description,inputModalities}] }
//! - POST /v1/chat/completions  → stream=true 走 SSE（字节流透传）；false 聚合返回 JSON
//! - OPTIONS                    → CORS 预检（CorsLayer::permissive）
//! - 其它                       → { error:{message,type,code} }（对齐 not_found / model_not_found / bad_messages）
//!
//! 鉴权：匿名免 Key 契约——不强制校验 Authorization（插件携带占位 Bearer dsh-free，
//! 网关接受一切，仅硅基流动模型（需 key）读环境变量取真实 key）。

use axum::body::Body;
use axum::extract::State;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};

use super::catalog;
use super::market;
use super::upstream;

/// 网关共享状态（克隆到每个请求）。
#[derive(Clone)]
pub struct GatewayState {
    pub port: u16,
    /// 硅基流动 API Key（POC 从环境变量 SILICONFLOW_API_KEY 读；免 Key 通道不需要）
    pub siliconflow_key: Option<String>,
}

/// 组装路由器（供 start_server 监听）。
pub fn build_router(state: GatewayState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/v1/health", get(health))
        .route("/v1/models", get(models))
        .route("/v1/chat/completions", post(chat_completions))
        .route("/api/market/plugins", get(market::market_plugins))
        .route("/api/market/download/:id", get(market::market_download))
        .layer(tower_http::cors::CorsLayer::permissive())
        .with_state(state)
}

/// GET /health
async fn health(State(state): State<GatewayState>) -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "gateway": "free-gateway",
        "pool": "free-pool",
        "host": "127.0.0.1",
        "port": state.port,
        "version": "6.2.0-rust",
    }))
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
    for m in catalog::POOL_MODELS {
        let modalities = if m.vision { json!(["text", "image"]) } else { json!(["text"]) };
        data.push(json!({
            "id": m.id, "object": "model", "created": 0, "owned_by": "free-pool",
            "name": m.name, "description": m.description,
            "inputModalities": modalities,
        }));
    }
    Json(json!({ "object": "list", "data": data }))
}

/// POST /v1/chat/completions
async fn chat_completions(
    State(state): State<GatewayState>,
    Json(body): Json<Value>,
) -> Response {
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
    let model = model.trim();

    // 解析目标模型 → 上游调用
    let call: Result<Body, upstream::ChatFailure> = if model == "auto" {
        upstream::stream_auto(body.clone(), state.siliconflow_key.clone(), false).await
    } else if model == "fast" {
        upstream::stream_auto(body.clone(), state.siliconflow_key.clone(), true).await
    } else {
        match catalog::find_pool_model(model) {
            Some(entry) => upstream::stream_model(entry, body.clone(), state.siliconflow_key.clone()).await,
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

    match call {
        Ok(stream_body) => {
            if is_stream {
                sse_response(stream_body)
            } else {
                // 非流式：收集 SSE 字节，解析拼接 content/reasoning，返回 chat.completion JSON
                match collect_and_aggregate(stream_body).await {
                    Ok(agg) => Json(agg).into_response(),
                    Err(e) => json_error(502, e, "upstream_failed"),
                }
            }
        }
        Err(f) => json_error(502, f.message, "upstream_failed"),
    }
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
