//! 算力健康度 IPC：把网关侧 [`ProviderHealthPool`] / [`RateLedger`] 的内存态暴露给前端
//! 【扩展中心 → 🧠 免费模型池】Tab（绿 / 黄 / 红点 + 频控水位）。
//!
//! 与 HTTP `GET /v1/provider-health` **同源同结构**，区别只在传输通道：
//! 前端不必自己发 HTTP 请求（省掉端口探测与 CORS 折腾），直接走 Tauri IPC。
//! 网关未启动（全局句柄未注册）时返回 `ok=false` + 空列表，前端显示「网关未就绪」，
//! 不抛异常、不阻塞 UI。
use serde_json::json;

use crate::error::AppError;
use crate::gateway::{health, ratelimit};

/// 读取免费模型渠道的健康度 + 频控快照。
#[tauri::command]
pub fn gateway_provider_health() -> serde_json::Value {
    let pool = health::global();
    let ledger = ratelimit::global();
    let (Some(pool), Some(ledger)) = (pool, ledger) else {
        return json!({
            "ok": false,
            "providers": [],
            "rate": [],
            "note": "网关尚未启动（健康度池未注册）",
        });
    };
    let providers = pool.snapshot_all();
    let ids: Vec<String> = providers.iter().map(|p| p.id.clone()).collect();
    let rate = ledger.snapshot(&ids);
    json!({
        "ok": true,
        "providers": providers,
        "rate": rate,
        "note": format!("{} 个免费渠道", providers.len()),
    })
}

/// 把 path 规范化为以 `/` 开头的相对路径（兼容前端传完整 URL 或裸路径）。
fn normalize_gateway_path(path: &str) -> String {
    let p = path.trim();
    // 剥离可能误传的 127.0.0.1:8787 前缀
    let p = if let Some(idx) = p.find("127.0.0.1:") {
        &p[idx + "127.0.0.1:".len()..]
    } else {
        p
    };
    // 仅当形如 "8787/v1/..."（裸端口前缀）时剥离端口段；"v1/usage" 的 head 非纯数字，不剥
    let p = if let Some(idx) = p.find('/') {
        let head = &p[..idx];
        if !head.is_empty() && head.chars().all(|c| c.is_ascii_digit()) {
            &p[idx..]
        } else {
            p
        }
    } else {
        p
    };
    if p.starts_with('/') {
        p.to_string()
    } else if p.is_empty() {
        "/".to_string()
    } else {
        format!("/{p}")
    }
}

/// 前端经 Tauri IPC 访问本地网关的**通用代理**（根治 Failed to fetch）。
///
/// 背景：前端直接 `fetch('http://127.0.0.1:8787/v1/multimodal/pair')` 被 WebView2 拦截
/// （CORS / 网络权限）→「刷新配对码」报红字 `Failed to fetch`。
/// 本命令由 **Rust 底层**请求本地端口，前端**绝不再直连端口**。
/// `8787` 不通时自动扫 `8788`、`8789`（网关端口自增占用时）。
///
/// 返回 `{ ok: true, status, body, port }`；全部端口不可达才返回错误。
#[tauri::command]
pub async fn proxy_gateway_get(
    path: String,
    headers: Option<std::collections::HashMap<String, String>>,
) -> Result<serde_json::Value, AppError> {
    // 端口候选：真实端口优先（网关被占时会自动上浮），再兜底扫 8787/8788/8789
    let mut candidates: Vec<u16> = vec![crate::gateway::active_port(), 8787, 8788, 8789];
    candidates.dedup();
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(2))
        .build()
        .map_err(|e| AppError::internal().with_detail(format!("构建 HTTP 客户端失败：{e}")))?;

    let rel = normalize_gateway_path(&path);
    let mut last_err = String::new();
    for port in candidates {
        let url = format!("http://127.0.0.1:{port}{rel}");
        let mut req = client.get(&url);
        if let Some(h) = &headers {
            for (k, v) in h {
                if k.eq_ignore_ascii_case("host") {
                    continue; // 不允许客户端覆盖 Host
                }
                req = req.header(k, v);
            }
        }
        match req.send().await {
            Ok(resp) => {
                let status = resp.status().as_u16();
                let body = resp.text().await.unwrap_or_default();
                return Ok(json!({
                    "ok": true,
                    "status": status,
                    "body": body,
                    "port": port,
                }));
            }
            Err(e) => {
                last_err = format!("127.0.0.1:{port} 连接失败：{e}");
                // 连接被拒 / 超时 → 试下一个端口
                continue;
            }
        }
    }
    Err(AppError::new(
        "GATEWAY_PROXY_UNREACHABLE",
        format!("本地网关不可达：{last_err}（已扫 8787/8788/8789）"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    /// 串行锁：`proxy_gateway_get_*` 两个测试都探测/占用 8787 端口，
    /// 并发执行会互相抢 mock server 的唯一 accept 连接（一个拿到响应、另一个撞上
    /// 已关闭连接报不可达），必须串行化避免 flaky。
    static PORT_LOCK: Mutex<()> = Mutex::new(());

    /// 路径规范化：兼容裸路径 / 完整 URL / 带端口前缀 / 空串。
    #[test]
    fn normalize_path_variants() {
        assert_eq!(normalize_gateway_path("/v1/multimodal/pair"), "/v1/multimodal/pair");
        assert_eq!(normalize_gateway_path("v1/usage"), "/v1/usage");
        // 完整 URL：剥离 127.0.0.1 前缀与端口
        assert_eq!(
            normalize_gateway_path("http://127.0.0.1:8787/v1/models"),
            "/v1/models"
        );
        // 裸「端口/路径」形态
        assert_eq!(normalize_gateway_path("8787/v1/health"), "/v1/health");
        // 空串 → 根
        assert_eq!(normalize_gateway_path(""), "/");
        assert_eq!(normalize_gateway_path("   "), "/");
    }

    /// 真实端口代理（8787 空闲时）：起本地微型 HTTP 服务器 → proxy_gateway_get 命中。
    /// 8787 已被占用（如测试机网关在跑）则跳过——不因环境误报。
    #[test]
    fn proxy_gateway_get_hits_local_server_when_free() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let _guard = PORT_LOCK.lock().unwrap();

        // 尝试独占 8787：失败说明被占（网关在跑/其它服务），跳过
        let listener = match TcpListener::bind("127.0.0.1:8787") {
            Ok(l) => l,
            Err(_) => {
                eprintln!("127.0.0.1:8787 已被占用，跳过 proxy 成功路径测试");
                return;
            }
        };
        let server = std::thread::spawn(move || {
            if let Ok((mut sock, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf);
                let body = r#"{"pong":true,"via":"proxy-test"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes());
            }
        });

        let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
        let r = rt
            .block_on(proxy_gateway_get("/v1/test".to_string(), None))
            .expect("proxy 应成功命中本地服务器");
        assert_eq!(r["status"], 200, "应拿到 200：{r}");
        assert_eq!(r["port"], 8787, "应命中 8787：{r}");
        let body = r["body"].as_str().unwrap_or("");
        assert!(body.contains("proxy-test"), "body 应含服务器回显：{body}");

        let _ = server.join();
    }

    /// 真实网关在线时：proxy 命中 /v1/multimodal/pair 返回配对码结构（根治 Failed to fetch 的实证）。
    /// 8787-8789 都不可达（网关没起）则跳过，不误报。
    #[test]
    fn proxy_gateway_get_real_pair_if_gateway_online() {
        let _guard = PORT_LOCK.lock().unwrap();
        let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
        let r = rt.block_on(proxy_gateway_get("/v1/multimodal/pair".to_string(), None));
        match r {
            Ok(v) => {
                let body = v["body"].as_str().unwrap_or("");
                // 防御：命中非真实网关（如本 crate 并发 mock 的 proxy-test 特征）
                // 或无 token 结构 → 判定网关未就绪，跳过不误报。
                if body.contains("\"via\":\"proxy-test\"") || !body.contains("\"token\"") {
                    eprintln!("8787 非真实网关（mock/无 token），跳过真实 pair 验证：{body}");
                    return;
                }
                assert_eq!(v["status"], 200, "真实网关应 200：{v}");
                // token 应为 6 位大写字母数字
                let tok = body
                    .split("\"token\":\"")
                    .nth(1)
                    .and_then(|s| s.split('"').next())
                    .unwrap_or("");
                assert_eq!(tok.len(), 6, "token 应为 6 位：{tok}");
            }
            Err(e) => {
                eprintln!("网关不在线，跳过真实 pair 验证：{e}");
            }
        }
    }
}
