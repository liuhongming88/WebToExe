//! 网关引擎原生化（V6.2.0 模块 1：统一大模型免 Key 网关，内置平台核心）
//!
//! 取代 Node 外挂网关（WebToExe-Gateway-Setup.exe 93MB）：
//! - 不 spawn 子进程，不依赖 gateway.json 文件通信；
//! - 在 Tauri 主程序启动时，用 tokio 异步运行时在后台线程拉起内嵌 axum HTTP Server；
//! - 端口 8787 起动态绑定（占用自增），与旧 auto_discover 的 [8787..8791] 一致。
//!
//! 契约 100% 对齐 free-gateway.js v1.0.0（/health、/v1/models、/v1/chat/completions SSE）。

pub mod catalog;
pub mod router;
pub mod upstream;

use router::{build_router, GatewayState};

/// 默认监听端口（与旧外挂网关 / brain.rs DEFAULT_BASE_URL 一致）。
pub const DEFAULT_PORT: u16 = 8787;
/// 端口动态绑定上限（与旧 auto_discover_gateway 盲扫 [8787..8791] 一致）。
pub const MAX_PORT: u16 = 8791;

/// 启动内嵌网关。`preferred_port` 优先，被占用则自增到 `max_port`。
/// 绑定成功后后台 spawn axum serve（不阻塞调用方），返回最终端口。
pub async fn start_server(preferred_port: u16, max_port: u16) -> Result<u16, String> {
    let siliconflow_key = std::env::var("SILICONFLOW_API_KEY").ok();
    let mut port = preferred_port;

    loop {
        match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            Ok(listener) => {
                let state = GatewayState { port, siliconflow_key: siliconflow_key.clone() };
                let router = build_router(state);
                let addr = listener
                    .local_addr()
                    .map_err(|e| format!("读取监听地址失败：{e}"))?;
                println!("[gateway-rust] 免费模型网关已就绪：http://{addr}/v1（免 Key，内置 Rust 引擎）");
                tokio::spawn(async move {
                    if let Err(e) = axum::serve(listener, router).await {
                        eprintln!("[gateway-rust] 服务异常退出：{e}");
                    }
                });
                return Ok(port);
            }
            Err(e) => {
                if port >= max_port {
                    return Err(format!("端口 {preferred_port}..={max_port} 均被占用：{e}"));
                }
                eprintln!("[gateway-rust] 端口 {port} 被占用，尝试 {}", port + 1);
                port += 1;
            }
        }
    }
}

/// 供 setup 调用的便捷入口：默认端口 + 上限。
pub async fn start_default() -> Result<u16, String> {
    start_server(DEFAULT_PORT, MAX_PORT).await
}
