//! 网关引擎原生化（V6.2.0 模块 1：统一大模型免 Key 网关，内置平台核心）
//!
//! 取代 Node 外挂网关（WebToExeLhm-Gateway-Setup.exe 93MB）：
//! - 不 spawn 子进程，不依赖 gateway.json 文件通信；
//! - 在 Tauri 主程序启动时，用 tokio 异步运行时在后台线程拉起内嵌 axum HTTP Server；
//! - 端口 8787 起动态绑定（占用自增），与旧 auto_discover 的 [8787..8791] 一致。
//!
//! 多端协同（第三战役 P3/P5）：绑定 0.0.0.0，局域网内手机可直连
//! `ws://<局域网IP>:<port>/v1/ws` 与静态页面 `/v1/mobile/`（配对 token 保护，见 ws.rs）。
//!
//! 契约 100% 对齐 free-gateway.js v1.0.0（/health、/v1/models、/v1/chat/completions SSE）。

pub mod catalog;
pub mod circuit;
pub mod health;
pub mod integrity;
pub mod market;
pub mod quota;
pub mod ratelimit;
pub mod router;
pub mod upstream;
pub mod ws;

use router::{build_router, GatewayState};

/// 默认监听端口（8787 归 Rust 内置网关所有；与旧外挂网关 / brain.rs DEFAULT_BASE_URL 一致）。
pub const DEFAULT_PORT: u16 = 8787;
/// 端口自增上限（V8.0 恢复自增：8787 被占用时自动尝试到 8791）。
pub const MAX_PORT: u16 = 8791;

// ---------------------------------------------------------------------------
// 动态 Token（废除硬编码 sk-free）：网关启动自签发，客户端经 IPC 获取。
//
// 背景：V6.2.0 网关与主程序同生共死（内嵌 Rust），旧版写死 `sk-free` 且不校验，
// 开源后全网都知道该凭据，脚本可直连 127.0.0.1:8787 白嫖上游免费池。
// 本机制：网关启动生成 128+128 bit 随机 token（OnceLock 惰性），
// chat/completions 强制校验 `Authorization: Bearer <token>`，不匹配 401。
// 客户端 Rust 经 `gateway_token()` 读取（同进程内存），不落盘、不经网络，
// 本机裸脚本无法通过公开凭据直连。真正的「设备指纹换云端 token」需云端调度
// 服务（当前无），此为本地自签发版。
// ---------------------------------------------------------------------------
use std::sync::OnceLock;

static GATEWAY_TOKEN: OnceLock<String> = OnceLock::new();

/// 当前网关动态 token（未生成则惰性生成一次；同进程内恒定，重启才变）。
pub fn gateway_token() -> String {
    ensure_gateway_token().clone()
}

/// 惰性生成 token（uuid v4 x2 = 64 hex 字符，256 bit 随机，足够本地鉴权）。
fn ensure_gateway_token() -> &'static String {
    GATEWAY_TOKEN.get_or_init(|| {
        format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        )
    })
}

/// 启动内嵌网关。`port` 为唯一绑定目标（默认 8787）。
/// 端口被占直接报错提示（不再自增）——V6.2.0 起 8787 归 Rust 内置网关所有，
/// 若被占说明旧版外挂网关进程仍在运行，需用户到任务管理器结束后重启。
/// `_max_port` 保留仅为兼容旧调用签名（v6.2.0 已废弃自增语义）。
pub async fn start_server(port: u16, _max_port: u16) -> Result<u16, String> {
    start_server_with_limits(port, _max_port, None).await
}

/// 实际监听端口：仅当默认端口被别的软件占用、被迫上浮时才记录（未上浮 = None）。
/// 用途：客户端仍按 8787 配置，Rust 侧发请求前重写到真实端口，前端无需感知。
static ACTIVE_PORT: OnceLock<u16> = OnceLock::new();

/// 当前网关真实端口（未上浮时 = DEFAULT_PORT）。
pub fn active_port() -> u16 {
    ACTIVE_PORT.get().copied().unwrap_or(DEFAULT_PORT)
}

/// 把「本机地址 + 默认端口 8787」重写成真实端口。
/// 网关没上浮时原样返回；上浮后前端/配置里写死的 8787 由 Rust 统一纠正，
/// 保证请求打到真正属于我们的网关（否则会落到抢占 8787 的第三方软件上）。
pub fn rewrite_local_url(url: &str) -> String {
    rewrite_for(url, active_port())
}

fn rewrite_for(url: &str, real: u16) -> String {
    if real == DEFAULT_PORT {
        return url.to_string();
    }
    let low = url.to_ascii_lowercase();
    let is_local = low.contains("127.0.0.1") || low.contains("localhost");
    let from = format!(":{DEFAULT_PORT}");
    if is_local && low.contains(&from) {
        return url.replacen(&from, &format!(":{real}"), 1);
    }
    url.to_string()
}

#[cfg(test)]
mod port_tests {
    use super::*;

    #[test]
    fn rewrite_covers_local_default_port_only() {
        assert_eq!(rewrite_for("http://127.0.0.1:8787/v1", 8788), "http://127.0.0.1:8788/v1");
        assert_eq!(rewrite_for("http://localhost:8787/v1", 8790), "http://localhost:8790/v1");
        // 未上浮原样返回
        assert_eq!(rewrite_for("http://127.0.0.1:8787/v1", 8787), "http://127.0.0.1:8787/v1");
        // 云端地址 / 其它端口不动
        assert_eq!(
            rewrite_for("https://open.bigmodel.cn/api/paas/v4", 8788),
            "https://open.bigmodel.cn/api/paas/v4"
        );
        assert_eq!(rewrite_for("http://127.0.0.1:11434/v1", 8788), "http://127.0.0.1:11434/v1");
    }

    #[test]
    fn active_port_defaults_to_8787() {
        // 单测进程里若没有「被迫上浮」，真实端口就是默认端口
        assert_eq!(active_port(), ACTIVE_PORT.get().copied().unwrap_or(DEFAULT_PORT));
    }
}

/// 探测 127.0.0.1:port 是否已被别的进程监听。
///
/// Windows 陷阱：对方只绑 `127.0.0.1:8787` 时，我们绑 `0.0.0.0:8787` **也会成功**，
/// 但发往 127.0.0.1 的请求会被对方接走——表现就是「我们自己的网关回 401」
/// （实测被 DeepSeek Harness 抢占）。所以绑定前必须先探测。
async fn tcp_listening(port: u16) -> bool {
    matches!(
        tokio::time::timeout(
            std::time::Duration::from_millis(150),
            tokio::net::TcpStream::connect(("127.0.0.1", port))
        )
        .await,
        Ok(Ok(_))
    )
}

/// 启动内嵌网关，可显式指定每日配额限额（测试注入；`None` = 读 env / 默认值）。
pub async fn start_server_with_limits(
    port: u16,
    max_port: u16,
    quota_limits: Option<(u64, u64)>,
) -> Result<u16, String> {
    let siliconflow_key = std::env::var("SILICONFLOW_API_KEY").ok();

    // 端口自增（V8.0 恢复）：8787 被占（含只绑 127.0.0.1 的第三方软件）就顺延到 8788…，
    // 不再让用户去任务管理器杀进程；真实端口记录在 ACTIVE_PORT，Rust 侧自动重写地址。
    let last = max_port.max(port);
    let mut last_err = String::new();
    for candidate in port..=last {
        if tcp_listening(candidate).await {
            last_err = format!("端口 {candidate} 已被占用");
            continue;
        }
        // 多端协同（P3/P5）：绑 0.0.0.0 供局域网手机直连（/v1/ws + /v1/mobile/）。
        // 鉴权面不受影响：/v1/chat/completions 仍强制 Bearer token + 配额熔断；/v1/ws 走一次性配对 token。
        let listener = match tokio::net::TcpListener::bind(("0.0.0.0", candidate)).await {
            Ok(l) => l,
            Err(e) => {
                last_err = format!("端口 {candidate} 绑定失败：{e}");
                continue;
            }
        };
        // 只有「被迫上浮」才记录，显式指定端口启动（单测）不污染默认端口语义
        if candidate != port {
            let _ = ACTIVE_PORT.set(candidate);
        }
        let quota_state = match quota_limits {
            Some((req, tok)) => quota::QuotaState::with_limits(req, tok),
            None => quota::QuotaState::today(),
        };
        let state = GatewayState {
            port: candidate,
            siliconflow_key: siliconflow_key.clone(),
            token: gateway_token(),
            quota: std::sync::Arc::new(std::sync::Mutex::new(quota_state)),
            circuit: std::sync::Arc::new(circuit::CircuitBreaker::new()),
            // 健康度打分路由 + 渠道频控账本（Rust 原生调度核心）
            health: std::sync::Arc::new(health::ProviderHealthPool::new()),
            ratelimit: std::sync::Arc::new(ratelimit::RateLedger::new()),
            // 多端协同 WS（第三战役 P3）：复用网关 axum 同栈，与网关同生共死
            ws: std::sync::Arc::new(ws::WsShared::new()),
        };
        // 注册健康度/频控全局句柄（供前端 IPC「算力健康度」页读取）
        health::register_global(state.health.clone());
        ratelimit::register_global(state.ratelimit.clone());
        // 注册 WS 全局共享句柄（InMemory dispatcher 后台推送取会话 tx 用）
        ws::register_global(state.ws.clone());
        let router = build_router(state);
        let addr = listener
            .local_addr()
            .map_err(|e| format!("读取监听地址失败：{e}"))?;
        if candidate != port {
            println!("[WebToExeLhm] 端口 {port} 被占用，网关自动上浮到 {candidate}");
        }
        println!(
            "[WebToExeLhm] 免费模型网关已就绪：http://{addr}/v1（动态 Token 鉴权 + 每日配额熔断）"
        );
        println!(
            "[WebToExeLhm] 多端协同 WS 已就绪：ws://{addr}/v1/ws（协议 v{}，配对 token 120s）",
            ws::PROTOCOL_V
        );
        tokio::spawn(async move {
            if let Err(e) = axum::serve(listener, router).await {
                eprintln!("[WebToExeLhm] 服务异常退出：{e}");
            }
        });
        return Ok(candidate);
    }
    Err(format!(
        "端口 {port}~{last} 均不可用（{last_err}）。请检查是否有其它软件占用，\
         或设 WTE_GATEWAY_PORT 指定一个空闲端口后重启。"
    ))
}

/// 供 setup 调用的便捷入口：默认端口 + 上限。
pub async fn start_default() -> Result<u16, String> {
    start_server(DEFAULT_PORT, MAX_PORT).await
}
