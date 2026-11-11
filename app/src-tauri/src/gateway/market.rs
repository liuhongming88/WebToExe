//! 插件市场聚合器（V6.2.0 模块 4：去中心化获取 · Rust 接管）
//!
//! - GET /api/market/plugins      → 内置市场清单（id/name/version/downloadUrl/sha256）
//! - GET /api/market/download/:id → reqwest 拉取 Gitee ZIP → SHA256 校验 → 解压到 plugins 目录
//!
//! 复用现有 `install_zip_to`（Zip Slip 防护 + plugin.json 校验 + 原子移入 plugins/<id>/），
//! 下载完成后无论成败清理临时文件，绝不遗留垃圾。

use axum::extract::Path;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::router::json_error;

/// 市场清单条目。
pub struct MarketEntry {
    pub id: &'static str,
    pub name: &'static str,
    pub version: &'static str,
    pub download_url: &'static str,
    pub sha256: &'static str,
}

/// 内置市场清单（V6.2.0 起由 Rust 网关直接发布；Gitee release asset 为单一 zip 源）。
pub const MARKET_ENTRIES: &[MarketEntry] = &[MarketEntry {
    id: "provider-dsh-free",
    name: "DSH 免费大模型 Provider",
    version: "1.1.0",
    download_url: "https://gitee.com/WebToExe/dsh-ai-swe-full/releases/download/v1.1.0/provider.zip",
    sha256: "e2e023e0b06eaa639140abedeeabc017028143cc7ef08a35cb2a9e392a026313",
}];

/// GET /api/market/plugins
pub async fn market_plugins() -> impl IntoResponse {
    let data: Vec<Value> = MARKET_ENTRIES
        .iter()
        .map(|e| {
            json!({
                "id": e.id,
                "name": e.name,
                "version": e.version,
                "downloadUrl": e.download_url,
                "sha256": e.sha256,
            })
        })
        .collect();
    Json(json!({ "plugins": data }))
}

/// GET /api/market/download/:id
pub async fn market_download(Path(id): Path<String>) -> Response {
    let Some(entry) = MARKET_ENTRIES.iter().find(|e| e.id == id) else {
        return json_error(404, format!("市场里没有插件 {id}"), "plugin_not_found");
    };

    // 1) 下载 Gitee ZIP（60s 超时）
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .build()
    {
        Ok(c) => c,
        Err(e) => return json_error(500, format!("初始化 HTTP 客户端失败：{e}"), "internal"),
    };
    let resp = match client.get(entry.download_url).send().await {
        Ok(r) => r,
        Err(e) => return json_error(502, format!("市场下载失败：{e}"), "download_failed"),
    };
    if !resp.status().is_success() {
        return json_error(
            502,
            format!("市场下载失败：HTTP {}", resp.status()),
            "download_failed",
        );
    }
    let bytes = match resp.bytes().await {
        Ok(b) => b,
        Err(e) => return json_error(502, format!("读取市场包失败：{e}"), "download_failed"),
    };

    // 2) SHA256 校验（防篡改 / 防错误资产）
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let digest = hex::encode(hasher.finalize());
    if digest != entry.sha256 {
        return json_error(
            400,
            format!("SHA256 校验失败（期望 {}，实际 {}），已丢弃", entry.sha256, digest),
            "sha_mismatch",
        );
    }

    // 3) 写临时文件 → 复用 install_zip_to（Zip Slip + plugin.json 校验 + 原子移入）→ 清理
    let tmp_path = std::env::temp_dir().join(format!("wte-market-{}.zip", uuid::Uuid::new_v4()));
    if let Err(e) = std::fs::write(&tmp_path, &bytes) {
        return json_error(500, format!("写入临时市场包失败：{e}"), "internal");
    }
    let result = crate::commands::plugins::install_zip_to(
        &crate::commands::plugins::plugins_dir(),
        &tmp_path,
    );
    let _ = std::fs::remove_file(&tmp_path);

    match result {
        Ok(info) => Json(json!({
            "ok": true,
            "plugin": serde_json::to_value(&info).unwrap_or_else(|_| json!({"id": entry.id})),
        }))
        .into_response(),
        Err(e) => json_error(500, format!("市场插件安装失败：{e}"), "install_failed"),
    }
}
