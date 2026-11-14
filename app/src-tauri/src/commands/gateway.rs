//! 算力健康度 IPC：把网关侧 [`ProviderHealthPool`] / [`RateLedger`] 的内存态暴露给前端
//! 【扩展中心 → 🧠 免费模型池】Tab（绿 / 黄 / 红点 + 频控水位）。
//!
//! 与 HTTP `GET /v1/provider-health` **同源同结构**，区别只在传输通道：
//! 前端不必自己发 HTTP 请求（省掉端口探测与 CORS 折腾），直接走 Tauri IPC。
//! 网关未启动（全局句柄未注册）时返回 `ok=false` + 空列表，前端显示「网关未就绪」，
//! 不抛异常、不阻塞 UI。
use serde_json::json;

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
