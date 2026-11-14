//! 多端协同真机联调启动器（P5 · 局域网穿透测试专用）。
//!
//! 同进程启动内嵌网关（绑定 0.0.0.0，供局域网手机直连），不拉起 Tauri GUI，
//! 只暴露 WS + 配对 + 手机 H5 页面。用于刘总真机局域网测试。
//!
//! 用法：
//!   cargo run --offline --bin wte_ws_serve [port]
//!   默认 port = 8787（未被占用；63998 可能被 WorkBuddy 占用，勿选）。
//!
//! 启动后浏览器访问 http://<局域网IP>:<port>/v1/multimodal 即得配对码 + 二维码；
//! 手机连同一 WiFi 用相机扫码或手动输入配对码连接 ws://<IP>:<port>/v1/ws。

use std::time::Duration;

#[tokio::main]
async fn main() {
    let port: u16 = std::env::args()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(8787);

    eprintln!("[wte-ws-serve] 启动多端协同网关 :{port}（绑定 0.0.0.0，局域网手机可直连）…");

    // 复用网关内嵌启动：0.0.0.0 绑定 + 动态 token 鉴权 + /v1/ws 配对（120s 一次性）。
    match web_to_exe_lib::gateway::start_server_with_limits(port, port, None).await {
        Ok(_) => eprintln!("[wte-ws-serve] 网关已就绪，多端协同 WS 已启动（/v1/ws + /v1/mobile/ + /v1/multimodal）"),
        Err(e) => {
            eprintln!("[wte-ws-serve] 启动失败：{e}");
            std::process::exit(1);
        }
    }

    // 打印本机局域网地址，供用户浏览器/手机访问（local_lan_ip 为私有，这里从 socket 枚举取）。
    let lan_ip = lan_ip().unwrap_or_else(|| "127.0.0.1".into());
    eprintln!("[wte-ws-serve] ──────────────────────────────────────────────");
    eprintln!("[wte-ws-serve] 电脑端配对页（浏览器打开，含一次性配对码+二维码）：");
    eprintln!("[wte-ws-serve]   http://{lan_ip}:{port}/v1/multimodal");
    eprintln!("[wte-ws-serve] 手机 H5 页面（扫码自动跳转并带码）：");
    eprintln!("[wte-ws-serve]   http://{lan_ip}:{port}/v1/mobile/index.html");
    eprintln!("[wte-ws-serve] 手机手动连接：ws://{lan_ip}:{port}/v1/ws");
    eprintln!("[wte-ws-serve] 提示：手机与电脑须连同一 WiFi；配对码 120 秒内一次性使用。");
    eprintln!("[wte-ws-serve] ──────────────────────────────────────────────");
    eprintln!("[wte-ws-serve] 保持运行中…（Ctrl+C 停止）");

    // 保活：不退出，让 axum serve 在后台 tokio 任务里持续监听。
    loop {
        tokio::time::sleep(Duration::from_secs(3600)).await;
    }
}

/// 枚举本机非回环 IPv4 地址（局域网穿透用；失败回退 127.0.0.1）。
fn lan_ip() -> Option<String> {
    // 通过 UDP 连一个外部地址（不真正发包）拿本机出口 IP，作为局域网地址。
    // 对多网卡/多 WiFi 场景取第一个非回环即可满足真机联调。
    use std::net::UdpSocket;
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("8.8.8.8:80").ok()?;
    let ip = sock.local_addr().ok()?.ip();
    if ip.is_loopback() {
        None
    } else {
        Some(ip.to_string())
    }
}
