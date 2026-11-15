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
    // 去掉端口号部分（若形如 8787/v1/...）
    let p = if let Some(idx) = p.find('/') {
        &p[idx..]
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
    // 端口候选：8787 优先，再 8788、8789（对齐用户要求；网关 MAX_PORT 内自增占用）
    const CANDIDATES: [u16; 3] = [8787, 8788, 8789];
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(2))
        .build()
        .map_err(|e| AppError::internal().with_detail(format!("构建 HTTP 客户端失败：{e}")))?;

    let rel = normalize_gateway_path(&path);
    let mut last_err = String::new();
    for port in CANDIDATES {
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
