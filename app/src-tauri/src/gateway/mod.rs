//! 网关引擎原生化（V6.2.0 模块 1：统一大模型免 Key 网关，内置平台核心）
//!
//! 取代 Node 外挂网关（WebToExe-Gateway-Setup.exe 93MB）：
//! - 不 spawn 子进程，不依赖 gateway.json 文件通信；
//! - 在 Tauri 主程序启动时，用 tokio 异步运行时在后台线程拉起内嵌 axum HTTP Server；
//! - 端口 8787 起动态绑定（占用自增），与旧 auto_discover 的 [8787..8791] 一致。
//!
//! 契约 100% 对齐 free-gateway.js v1.0.0（/health、/v1/models、/v1/chat/completions SSE）。

pub mod catalog;
pub mod market;
pub mod router;
pub mod upstream;

use router::{build_router, GatewayState};

/// 默认监听端口（8787 归 Rust 内置网关所有；与旧外挂网关 / brain.rs DEFAULT_BASE_URL 一致）。
pub const DEFAULT_PORT: u16 = 8787;
/// 兼容旧签名保留（v6.2.0 已废弃端口自增，见 start_server 注释）。
pub const MAX_PORT: u16 = 8791;

/// 启动内嵌网关。`port` 为唯一绑定目标（默认 8787）。
/// 端口被占直接报错提示（不再自增）——V6.2.0 起 8787 归 Rust 内置网关所有，
/// 若被占说明旧版外挂网关进程仍在运行，需用户到任务管理器结束后重启。
/// `_max_port` 保留仅为兼容旧调用签名（v6.2.0 已废弃自增语义）。
pub async fn start_server(port: u16, _max_port: u16) -> Result<u16, String> {
    let siliconflow_key = std::env::var("SILICONFLOW_API_KEY").ok();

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
            Ok(port)
        }
        Err(e) => Err(format!(
            "端口 {port} 已被占用（可能旧版外挂网关仍在运行）。\
             请到任务管理器结束旧网关进程后重启，或设 WTE_GATEWAY_PORT 换端口。原因：{e}"
        )),
    }
}

/// 供 setup 调用的便捷入口：默认端口 + 上限。
pub async fn start_default() -> Result<u16, String> {
    start_server(DEFAULT_PORT, MAX_PORT).await
}
