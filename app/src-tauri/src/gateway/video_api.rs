//! 视频生成终端 · 对外 HTTP 接口（给「文影工坊」这类外部客户端用）
//!
//! 为什么单独开端口，不复用 8787 那套网关：
//!   8787 的 token 是**进程内内存**动态签发（`gateway_token()`），同进程里前端能拿到，
//!   但另一个进程（文影工坊 C++ 客户端）没有任何合法途径取到它。
//!   所以这里单独起一个只绑 127.0.0.1 的小服务，token **落盘**到
//!   `%APPDATA%\WebToExeLhm\video_api.json`，外部客户端读文件即可对接。
//!
//! 提供三条与 IPC 同名同语义的接口（能力层是同一份代码，不存在两套判据）：
//!   GET  /health              —— 探活（免鉴权，只回 ok 与端口）
//!   GET  /video/status        —— 依赖真探测（ffmpeg / ffprobe / chrome / hyperframes）
//!   POST /video/quality-gate  —— 出片前两道门（6 维幻灯风险 + 交付承诺核对）
//!   POST /video/render        —— 调外部 hyperframes CLI 出片 + ffprobe 回读
//!
//! 端口：8792 起，被占则顺延到 8796（与 8787 那组不冲突，互不影响）。

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;

use crate::commands::video::{
    evaluate, probe_deps, QualityGateInput, QualityGateResult, RenderRequest, RenderResult,
    VideoDeps,
};

/// 视频接口默认端口（与网关 8787 隔离，避免两套鉴权搅在一起）。
pub const VIDEO_API_PORT: u16 = 8792;
/// 顺延上限。
pub const VIDEO_API_MAX_PORT: u16 = 8796;

const TOKEN_FILE: &str = "video_api.json";

/// 接口信息：外部客户端读这个文件拿地址与 token。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoApiInfo {
    /// 真实监听端口（可能是顺延后的）
    pub port: u16,
    /// 基址，如 http://127.0.0.1:8792
    pub url: String,
    /// Bearer token（落盘）
    pub token: String,
    /// 写入时的进程号，便于排查是不是老进程留下的文件
    pub pid: u32,
}

#[derive(Clone)]
struct ApiState {
    token: Arc<String>,
    port: u16,
}

fn app_dir() -> Option<PathBuf> {
    std::env::var("APPDATA")
        .ok()
        .map(|a| PathBuf::from(a).join("WebToExeLhm"))
        .or_else(|| {
            std::env::var("USERPROFILE")
                .ok()
                .map(|h| PathBuf::from(h).join(".webtoexe"))
        })
}

fn token_path() -> Option<PathBuf> {
    app_dir().map(|d| d.join(TOKEN_FILE))
}

/// token 由 64 位十六进制组成（两个 uuid v4 simple，256 bit），落盘复用，重启不变。
/// 首次生成必须立刻落盘：否则同一进程里第二次调用就会拿到另一个 token（外部客户端直接失联）。
fn load_or_create_token() -> String {
    if let Some(p) = token_path() {
        if let Ok(raw) = std::fs::read_to_string(&p) {
            if let Ok(info) = serde_json::from_str::<VideoApiInfo>(&raw) {
                if info.token.len() >= 32 {
                    return info.token;
                }
            }
        }
    }
    let fresh = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    // 端口/地址此时还没定，先落盘 token，端口在 start() 成功后再回写
    write_info(&VideoApiInfo {
        port: 0,
        url: String::new(),
        token: fresh.clone(),
        pid: std::process::id(),
    });
    fresh
}

fn write_info(info: &VideoApiInfo) {
    if let Some(p) = token_path() {
        if let Some(dir) = p.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(s) = serde_json::to_string_pretty(info) {
            let _ = std::fs::write(&p, s);
        }
    }
}

/// 读落盘的接口信息（外部客户端对接文档、以及本平台设置页展示用）。
pub fn read_info() -> Option<VideoApiInfo> {
    let raw = std::fs::read_to_string(token_path()?).ok()?;
    serde_json::from_str(&raw).ok()
}

// ---------------------------------------------------------------------------
// 鉴权
// ---------------------------------------------------------------------------

fn check_auth(state: &ApiState, headers: &HeaderMap) -> Result<(), Response> {
    let got = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let ok = got
        .strip_prefix("Bearer ")
        .map(|t| t.trim() == state.token.as_str())
        .unwrap_or(false);
    if ok {
        Ok(())
    } else {
        Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "ok": false,
                "code": "UNAUTHORIZED",
                "error": "缺少或错误的 Bearer token；token 见 %APPDATA%\\WebToExeLhm\\video_api.json"
            })),
        )
            .into_response())
    }
}

// ---------------------------------------------------------------------------
// 处理函数
// ---------------------------------------------------------------------------

async fn health() -> Response {
    Json(json!({ "ok": true, "service": "webtoexe-video-api" })).into_response()
}

async fn status(State(state): State<ApiState>, headers: HeaderMap) -> Response {
    if let Err(r) = check_auth(&state, &headers) {
        return r;
    }
    // 与 IPC 的 video_status 同一份探测逻辑：外部引擎根从 openmotion 配置里取
    let om_root = crate::commands::openmotion::resolve_root_public();
    let deps: VideoDeps = probe_deps(om_root.as_deref());
    Json(json!({ "ok": true, "port": state.port, "deps": deps })).into_response()
}

async fn quality_gate(State(state): State<ApiState>, headers: HeaderMap, body: String) -> Response {
    if let Err(r) = check_auth(&state, &headers) {
        return r;
    }
    let input: QualityGateInput = match serde_json::from_str(&body) {
        Ok(v) => v,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "code": "BAD_BODY", "error": format!("入参解析失败：{e}") })),
            )
                .into_response()
        }
    };
    let result: QualityGateResult = evaluate(&input);
    Json(json!({ "ok": true, "result": result })).into_response()
}

async fn render(State(state): State<ApiState>, headers: HeaderMap, body: String) -> Response {
    if let Err(r) = check_auth(&state, &headers) {
        return r;
    }
    let req: RenderRequest = match serde_json::from_str(&body) {
        Ok(v) => v,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "code": "BAD_BODY", "error": format!("入参解析失败：{e}") })),
            )
                .into_response()
        }
    };
    // 渲染可能跑几分钟，HTTP 侧不设短超时；失败也回 200 + ok=false（结构化原因，客户端不用猜）
    let result: RenderResult = match crate::commands::video::video_render(req).await {
        Ok(r) => r,
        Err(e) => RenderResult {
            ok: false,
            output: String::new(),
            probe: None,
            error: format!("{e:?}"),
            log_tail: String::new(),
            elapsed_seconds: 0.0,
        },
    };
    Json(json!({ "ok": true, "result": result })).into_response()
}

fn build_router(state: ApiState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/video/status", get(status))
        .route("/video/quality-gate", post(quality_gate))
        .route("/video/render", post(render))
        .with_state(state)
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

/// 启动视频接口服务；端口从 8792 起顺延到 8796。
/// 成功后把 `{port, url, token, pid}` 落盘，外部客户端读文件即可。
pub async fn start() -> Result<VideoApiInfo, String> {
    let token = load_or_create_token();
    let mut last_err = String::new();
    for candidate in VIDEO_API_PORT..=VIDEO_API_MAX_PORT {
        // 只绑回环：这类接口不出机器
        let listener = match tokio::net::TcpListener::bind(("127.0.0.1", candidate)).await {
            Ok(l) => l,
            Err(e) => {
                last_err = format!("端口 {candidate} 绑定失败：{e}");
                continue;
            }
        };
        let info = VideoApiInfo {
            port: candidate,
            url: format!("http://127.0.0.1:{candidate}"),
            token: token.clone(),
            pid: std::process::id(),
        };
        write_info(&info);
        let state = ApiState {
            token: Arc::new(token.clone()),
            port: candidate,
        };
        let router = build_router(state);
        println!(
            "[video-api] 视频生成接口就绪：{}/video/status（token 在 %APPDATA%\\WebToExeLhm\\{TOKEN_FILE}）",
            info.url
        );
        tokio::spawn(async move {
            if let Err(e) = axum::serve(listener, router).await {
                eprintln!("[video-api] 服务异常退出：{e}");
            }
        });
        return Ok(info);
    }
    Err(format!("视频接口端口 {VIDEO_API_PORT}~{VIDEO_API_MAX_PORT} 均不可用（{last_err}）"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_persists_and_info_round_trips() {
        if token_path().is_none() {
            return;
        }
        let t1 = load_or_create_token();
        assert!(t1.len() >= 32, "token 太短：{t1}");
        let t2 = load_or_create_token();
        assert_eq!(t1, t2, "token 应该落盘复用，不能每次调用都换");

        let info = VideoApiInfo {
            port: VIDEO_API_PORT,
            url: format!("http://127.0.0.1:{VIDEO_API_PORT}"),
            token: t1.clone(),
            pid: std::process::id(),
        };
        write_info(&info);
        let back = read_info().expect("刚落盘的信息应该读得回来");
        assert_eq!(back.token, t1);
        assert_eq!(back.port, VIDEO_API_PORT);
    }

    /// 手写一次 HTTP 请求（不带外部 http 客户端依赖），验证服务真能应答。
    fn http_get(port: u16, path: &str, auth: Option<&str>) -> String {
        use std::io::{Read, Write};
        let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).expect("连不上视频接口");
        let mut req = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n");
        if let Some(t) = auth {
            req.push_str(&format!("Authorization: Bearer {t}\r\n"));
        }
        req.push_str("\r\n");
        s.write_all(req.as_bytes()).expect("写请求失败");
        let mut buf = String::new();
        let _ = s.read_to_string(&mut buf);
        buf
    }

    #[tokio::test]
    async fn serves_health_and_status_over_http() {
        let info = match start().await {
            Ok(i) => i,
            // 测试机端口全占：跳过，不把环境问题当代码 bug
            Err(_) => return,
        };
        let port = info.port;
        let token = info.token.clone();
        let (health, status, denied) = tokio::task::spawn_blocking(move || {
            (
                http_get(port, "/health", None),
                http_get(port, "/video/status", Some(&token)),
                http_get(port, "/video/status", Some("wrong-token")),
            )
        })
        .await
        .expect("请求线程崩了");

        assert!(health.contains("webtoexe-video-api"), "健康检查应答异常：{health}");
        assert!(status.contains("\"deps\""), "状态接口没回依赖：{status}");
        assert!(status.contains("FFmpeg") || status.contains("hyperframes"), "依赖字段缺失：{status}");
        assert!(denied.contains("401"), "错误 token 应该被拒：{denied}");
    }
}
