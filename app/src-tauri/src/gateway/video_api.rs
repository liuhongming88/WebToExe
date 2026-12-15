//! 视频生成终端 · 对外 HTTP 接口（给「文影工坊」这类外部客户端用）
//!
//! 为什么单独开端口，不复用 8787 那套网关：
//!   8787 的 token 是**进程内内存**动态签发（`gateway_token()`），同进程里前端能拿到，
//!   但另一个进程（文影工坊 C++ 客户端）没有任何合法途径取到它。
//!   所以这里单独起一个只绑 127.0.0.1 的小服务，token **落盘**到
//!   `%APPDATA%\WebToExeLhm\video_api.json`，外部客户端读文件即可对接。
//!
//! 提供与 IPC 同名同语义的接口（能力层是同一份代码，不存在两套判据）：
//!   GET  /health              —— 探活（免鉴权，只回 ok 与端口）
//!   GET  /video/status        —— 依赖真探测（ffmpeg / ffprobe / chrome / hyperframes）
//!   POST /video/quality-gate  —— 出片前两道门（6 维幻灯风险 + 交付承诺核对）
//!   POST /video/build-project —— 分镜 → 可渲染的合成工程（写 index.html）
//!   POST /video/render        —— 调外部 hyperframes CLI 出片 + ffprobe 回读
//!   POST /video/open          —— 交接：让平台切到「视频生成」板块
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
use std::sync::{Arc, Mutex, OnceLock};

use crate::commands::video::{
    build_project, evaluate, probe_deps, BuildRequest, QualityGateInput, QualityGateResult,
    RenderRequest, RenderResult, VideoDeps, VideoHandoff,
};

/// 视频接口默认端口（与网关 8787 隔离，避免两套鉴权搅在一起）。
pub const VIDEO_API_PORT: u16 = 8792;
/// 顺延上限。
pub const VIDEO_API_MAX_PORT: u16 = 8796;

const TOKEN_FILE: &str = "video_api.json";
static START_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 视频接口 axum 服务的后台任务句柄：应用退出时统一 abort。
static VIDEO_API_TASK: OnceLock<Mutex<Option<tokio::task::JoinHandle<()>>>> = OnceLock::new();

fn video_api_task_slot() -> &'static Mutex<Option<tokio::task::JoinHandle<()>>> {
    VIDEO_API_TASK.get_or_init(|| Mutex::new(None))
}

/// 应用退出时中止视频接口服务（幂等）。
pub fn shutdown() {
    if let Ok(mut g) = video_api_task_slot().lock() {
        if let Some(h) = g.take() {
            h.abort();
        }
    }
}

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

/// 外部客户端「生成视频」的入参：只带路径，不搬 JSON 正文（分镜文件本体留在工程目录）
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OpenRequest {
    pub scene_plan: String,
    pub project: String,
    pub title: String,
}

async fn open(State(state): State<ApiState>, headers: HeaderMap, body: String) -> Response {
    if let Err(r) = check_auth(&state, &headers) {
        return r;
    }
    let req: OpenRequest = match serde_json::from_str(&body) {
        Ok(v) => v,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "code": "BAD_BODY", "error": format!("入参解析失败：{e}") })),
            )
                .into_response()
        }
    };
    // 分镜文件必须真的存在：不然后面平台打开一个空板块，用户只会以为按钮坏了
    let plan = PathBuf::from(req.scene_plan.trim());
    if plan.as_os_str().is_empty() || !plan.is_file() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "ok": false,
                "code": "SCENE_PLAN_MISSING",
                "error": format!("分镜文件不存在：{}", plan.display())
            })),
        )
            .into_response();
    }
    let handoff = VideoHandoff {
        scene_plan: plan.display().to_string(),
        project: req.project.clone(),
        title: req.title.clone(),
    };
    match crate::commands::video::write_handoff(&handoff) {
        Ok(p) => Json(json!({
            "ok": true,
            "obtained": "handoff",
            "handoffFile": p.display().to_string(),
            "scenePlan": handoff.scene_plan,
            "project": handoff.project,
            "title": handoff.title
        }))
        .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "ok": false, "code": "HANDOFF_WRITE_FAILED", "error": e })),
        )
            .into_response(),
    }
}

/// `/video/build-project`：分镜 → 可渲染的 hyperframes 工程（写 index.html）。
/// 外部客户端可以自己调它，省掉手工搭工程这一步。
async fn build(State(state): State<ApiState>, headers: HeaderMap, body: String) -> Response {
    if let Err(r) = check_auth(&state, &headers) {
        return r;
    }
    let req: BuildRequest = match serde_json::from_str(&body) {
        Ok(r) => r,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "code": "BAD_BODY", "error": e.to_string() })),
            )
                .into_response();
        }
    };
    let result = build_project(&req);
    Json(json!({ "ok": result.ok, "result": result })).into_response()
}

fn build_router(state: ApiState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/video/status", get(status))
        .route("/video/quality-gate", post(quality_gate))
        .route("/video/render", post(render))
        .route("/video/build-project", post(build))
        .route("/video/open", post(open))
        .with_state(state)
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

/// 启动视频接口服务；端口从 8792 起顺延到 8796。
/// 成功后把 `{port, url, token, pid}` 落盘，外部客户端读文件即可。
pub async fn start() -> Result<VideoApiInfo, String> {
    // 串行化启动：并发启用时，后一次必须等前一次完成监听再复用，不能读到半截状态。
    let _guard = START_LOCK.lock().await;
    // 同一进程重复启用/指定目录时复用现有监听，不能顺延端口再起一套服务。
    if let Some(info) = read_info() {
        if info.pid == std::process::id()
            && std::net::TcpStream::connect(("127.0.0.1", info.port)).is_ok()
        {
            return Ok(info);
        }
    }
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
        let handle = tokio::spawn(async move {
            if let Err(e) = axum::serve(listener, router).await {
                eprintln!("[video-api] 服务异常退出：{e}");
            }
        });
        *video_api_task_slot().lock().unwrap_or_else(|e| e.into_inner()) = Some(handle);
        return Ok(info);
    }
    Err(format!("视频接口端口 {VIDEO_API_PORT}~{VIDEO_API_MAX_PORT} 均不可用（{last_err}）"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    /// 视频接口测试全串行：它们共用同一份落盘 token/info 与同一批回环端口，
    /// 并行跑会互相踩（全量测试时偶发，单跑必过）。
    static TEST_LOCK: Mutex<()> = Mutex::new(());

    fn test_guard() -> std::sync::MutexGuard<'static, ()> {
        TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 等服务真正可连接：`start()` 只负责 spawn 监听任务，端口 bind 与 accept 之间仍有调度间隙，
    /// 高负载下测试可能先建立连接失败。这里重试到就绪，而不是把调度延迟当成缺陷。
    fn wait_ready(port: u16) {
        for _ in 0..100 {
            if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        panic!("视频接口 {port} 在 2s 内未就绪");
    }

    #[test]
    fn token_persists_and_info_round_trips() {
        let _guard = test_guard();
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
        let _guard = test_guard();
        let info = match start().await {
            Ok(i) => i,
            // 测试机端口全占：跳过，不把环境问题当代码 bug
            Err(_) => return,
        };
        let port = info.port;
        wait_ready(port);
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

    fn http_post(port: u16, path: &str, token: &str, body: &str) -> String {
        use std::io::{Read, Write};
        let mut s = std::net::TcpStream::connect(("127.0.0.1", port)).expect("连不上视频接口");
        let req = format!(
            "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        s.write_all(req.as_bytes()).expect("写请求失败");
        let mut buf = String::new();
        let _ = s.read_to_string(&mut buf);
        buf
    }

    /// 按钮链路的核心：外部客户端推分镜 → 落交接单 → 平台前端取走。
    #[tokio::test]
    async fn open_accepts_existing_scene_plan_and_rejects_missing() {
        let _guard = test_guard();
        let info = match start().await {
            Ok(i) => i,
            Err(_) => return,
        };
        wait_ready(info.port);
        // 造一个真的 scene_plan 文件，证明校验的是文件存在而不是字符串长度
        let plan = std::env::temp_dir().join("wte_video_open_test.json");
        std::fs::write(&plan, r#"{"scenes":[{"kind":"video","motion":true,"say":"旁白"}]}"#)
            .expect("写临时分镜失败");
        let plan_str = plan.display().to_string().replace('\\', "\\\\");
        let plan_missing = std::env::temp_dir().join("wte_no_such_plan_9fe3.json");
        let missing_str = plan_missing.display().to_string().replace('\\', "\\\\");

        let port = info.port;
        let token = info.token.clone();
        let ok_body = format!(
            r#"{{"scenePlan":"{plan_str}","project":"测试书","title":"第 1 章"}}"#
        );
        let bad_body = format!(r#"{{"scenePlan":"{missing_str}"}}"#);
        let (good, bad) = tokio::task::spawn_blocking(move || {
            (
                http_post(port, "/video/open", &token, &ok_body),
                http_post(port, "/video/open", &token, &bad_body),
            )
        })
        .await
        .expect("请求线程崩了");

        assert!(good.contains("\"ok\":true"), "有效分镜应被接收：{good}");
        assert!(good.contains("handoff"), "应回交接单信息：{good}");
        assert!(bad.contains("SCENE_PLAN_MISSING"), "不存在的分镜必须被拒：{bad}");

        // 交接单真落了盘，并且取一次就消失
        let taken = crate::commands::video::take_handoff().expect("open 之后应该有交接单");
        assert_eq!(taken.project, "测试书");
        assert!(crate::commands::video::take_handoff().is_none(), "不能被重复消费");
        let _ = std::fs::remove_file(&plan);
    }
}
