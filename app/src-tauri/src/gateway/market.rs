//! 插件市场聚合器（V6.2.0 模块 4：去中心化获取 · Rust 接管 · 真实轮询）
//!
//! 从真实 Gitee 仓库的 `updater/plugins/manifest.json` 定期拉取市场清单，缓存在内存，
//! `/api/market/plugins` 返回真实数据（网络不通时用内置 seed 兜底，市场永不空）。
//!
//! - GET /api/market/plugins      → 市场清单（id/name/version/description/downloadUrl/sha256/signed）
//! - GET /api/market/download/:id → 下载 ZIP → SHA256 完整性校验 → 整个 ZIP 的 minisign 验签 → 安装
//! - spawn_poller()               → tokio 定时任务：立即拉一次 + 每 10 分钟刷新缓存
//!
//! 下载必须提供签名并复用 `install_signed_zip_to`；SHA256 不能替代发布者真实性验证。
//! 安装保留 Zip Slip 防护、plugin.json 权限校验与原子移入；无论成败都清理临时文件。

use std::sync::{Arc, OnceLock, RwLock};
use std::time::Duration;

use axum::extract::Path;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::router::json_error;
use crate::error::AppError;

/// 市场清单源：Gitee WebToExeLhm 仓库 `updater/plugins/manifest.json`（v6.2.0 开发线）。
const MANIFEST_URL: &str =
    "https://gitee.com/WebToExe/WebToExeLhm/raw/v6.2.0/updater/plugins/manifest.json";
/// 兜底源：main 分支（v6.2.0 合并 main 后主用；当前作为网络/分支回退）。
const MANIFEST_URL_FALLBACK: &str =
    "https://gitee.com/WebToExe/WebToExeLhm/raw/main/updater/plugins/manifest.json";
/// 轮询间隔：10 分钟。
const POLL_INTERVAL: Duration = Duration::from_secs(600);

/// 市场清单条目（动态拉取，非静态）。
#[derive(Clone, Debug)]
pub struct MarketEntry {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub download_url: String,
    pub sha256: String,
    /// 整个 ZIP 的 minisign 文本（或外层 base64）；SHA256 仅校验完整性，不能替代此字段。
    pub signature: Option<String>,
}

/// 内置 seed 兜底（首次轮询未完成 / 全部源拉取失败时保证市场不空）。
fn seed_entries() -> Vec<MarketEntry> {
    vec![MarketEntry {
        id: "provider-dsh-free".to_string(),
        name: "DSH 免费大模型 Provider".to_string(),
        version: "1.1.0".to_string(),
        description: "官方免 Key 免费大模型 Provider：一键接入内嵌 Rust 网关（30 款免费模型），安装后模型下拉框即读 30 款。".to_string(),
        download_url: "https://gitee.com/WebToExe/dsh-ai-swe-full/releases/download/v1.1.0/provider.zip".to_string(),
        sha256: "e2e023e0b06eaa639140abedeeabc017028143cc7ef08a35cb2a9e392a026313".to_string(),
        signature: None,
    }]
}

/// 全局市场缓存（OnceLock 初始化一次；写锁仅在轮询刷新时短暂持有）。
fn cache() -> Arc<RwLock<Vec<MarketEntry>>> {
    static CACHE: OnceLock<Arc<RwLock<Vec<MarketEntry>>>> = OnceLock::new();
    CACHE
        .get_or_init(|| Arc::new(RwLock::new(seed_entries())))
        .clone()
}

/// 拉取 manifest 并解析为市场条目（校验必填字段；多源顺序尝试）。
async fn fetch_manifest() -> Result<Vec<MarketEntry>, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败：{e}"))?;

    let mut last_err = String::from("无可用源");
    for url in [MANIFEST_URL, MANIFEST_URL_FALLBACK] {
        let resp = match client.get(url).send().await {
            Ok(r) => r,
            Err(e) => {
                last_err = format!("{url} 请求失败：{e}");
                continue;
            }
        };
        if !resp.status().is_success() {
            last_err = format!("{url} HTTP {}", resp.status());
            continue;
        }
        let v: Value = match resp.json().await {
            Ok(v) => v,
            Err(e) => {
                last_err = format!("{url} JSON 解析失败：{e}");
                continue;
            }
        };
        let arr = v
            .get("plugins")
            .and_then(|x| x.as_array())
            .ok_or_else(|| format!("{url} 缺 plugins 数组"))?;
        let entries: Vec<MarketEntry> = arr.iter().filter_map(parse_entry).collect();
        if entries.is_empty() {
            last_err = format!("{url} 解析后为空");
            continue;
        }
        return Ok(entries);
    }
    Err(last_err)
}

/// 单条 manifest 条目 → MarketEntry（必填 id/name/version/downloadUrl/sha256，缺则丢弃）。
fn parse_entry(v: &Value) -> Option<MarketEntry> {
    Some(MarketEntry {
        id: v.get("id")?.as_str()?.to_string(),
        name: v.get("name")?.as_str()?.to_string(),
        version: v.get("version")?.as_str()?.to_string(),
        description: v
            .get("description")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
        download_url: v.get("downloadUrl")?.as_str()?.to_string(),
        sha256: v.get("sha256")?.as_str()?.to_string(),
        signature: v
            .get("signature")
            .and_then(|x| x.as_str())
            .map(str::to_string),
    })
}

/// 市场下载的硬门槛：缺失签名直接拒绝，绝不能拿 SHA256 冒充发布者真实性。
fn require_market_signature(entry: &MarketEntry) -> Result<&str, AppError> {
    entry
        .signature
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            AppError::new(
                "PLUGIN_SIGNATURE_REQUIRED",
                format!("市场插件 {} 缺少 minisign 签名，已拒绝安装", entry.id),
            )
        })
}

/// 拉取真实 manifest 并刷新内存缓存（成功返回条数；失败保留现有缓存）。
/// 供轮询任务与测试共用；网络不通返回 Err 但缓存不受影响。
pub async fn refresh_market() -> Result<usize, String> {
    let entries = fetch_manifest().await?;
    let n = entries.len();
    if let Ok(mut c) = cache().write() {
        *c = entries;
    }
    Ok(n)
}

/// 启动市场清单轮询任务（与内嵌网关同生共死，主程序启动时调用一次）。
/// 立即拉取一次，之后每 10 分钟刷新；失败保留现有缓存不覆盖。
pub fn spawn_poller() {
    tauri::async_runtime::spawn(async move {
        loop {
            match refresh_market().await {
                Ok(n) => println!("[market] 市场清单刷新成功：{n} 款插件"),
                Err(e) => eprintln!("[market] 市场清单拉取失败：{e}（保留现有缓存）"),
            }
            tokio::time::sleep(POLL_INTERVAL).await;
        }
    });
}

/// GET /api/market/plugins —— 返回内存缓存（优先真实 manifest，seed 兜底）。
pub async fn market_plugins() -> impl IntoResponse {
    // 缓存若为空（异常清空）则先同步拉一次，确保首次请求即有数据。
    let entries = cache().read().map(|c| c.clone()).unwrap_or_default();
    let entries = if entries.is_empty() {
        fetch_manifest().await.unwrap_or_else(|_| seed_entries())
    } else {
        entries
    };
    let data: Vec<Value> = entries
        .iter()
        .map(|e| {
            json!({
                "id": e.id,
                "name": e.name,
                "version": e.version,
                "description": e.description,
                "downloadUrl": e.download_url,
                "sha256": e.sha256,
                "signed": e.signature.as_deref().is_some_and(|s| !s.trim().is_empty()),
            })
        })
        .collect();
    Json(json!({ "plugins": data }))
}

/// GET /api/market/download/:id
pub async fn market_download(Path(id): Path<String>) -> Response {
    let entries = cache().read().map(|c| c.clone()).unwrap_or_default();
    let Some(entry) = entries.iter().find(|e| e.id == id).cloned() else {
        return json_error(404, format!("市场里没有插件 {id}"), "plugin_not_found");
    };
    let signature = match require_market_signature(&entry) {
        Ok(s) => crate::gateway::integrity::decode_key_file(s),
        Err(e) => return json_error(400, e.message, e.code),
    };

    // 1) 下载 Gitee ZIP（60s 超时）
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
    {
        Ok(c) => c,
        Err(e) => return json_error(500, format!("初始化 HTTP 客户端失败：{e}"), "internal"),
    };
    let resp = match client.get(&entry.download_url).send().await {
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
    let digest = sha256_hex(&bytes);
    if digest != entry.sha256 {
        return json_error(
            400,
            format!("SHA256 校验失败（期望 {}，实际 {}），已丢弃", entry.sha256, digest),
            "sha_mismatch",
        );
    }

    // 3) 写临时文件 → 整个 ZIP 验签 → 安全解压与权限校验 → 原子移入 → 清理
    let tmp_path = std::env::temp_dir().join(format!("wte-market-{}.zip", uuid::Uuid::new_v4()));
    let plugins_dir = crate::commands::plugins::plugins_dir();
    // AGENTS.md §2.6：文件/IO 类操作必须后台执行。这里写 ZIP + 解压验签可能数百 ms~数 s，
    // 若在 async axum 处理器里同步跑会占住一个 tokio worker（Rust 网关 #6），并发下载时叠加阻塞。
    let joined = tokio::task::spawn_blocking(move || {
        if let Err(e) = std::fs::write(&tmp_path, &bytes) {
            return Err::<crate::commands::plugins::PluginInfo, (String, &'static str)>(
                (format!("写入临时市场包失败：{e}"), "internal"),
            );
        }
        let r = crate::commands::plugins::install_signed_zip_to(&plugins_dir, &tmp_path, &signature)
            .map_err(|e| (e.to_string(), "install_failed"));
        let _ = std::fs::remove_file(&tmp_path);
        r
    })
    .await;
    let result = match joined {
        Ok(r) => r,
        Err(e) => Err((format!("市场安装任务失败：{e}"), "internal")),
    };

    match result {
        Ok(info) => Json(json!({
            "ok": true,
            "plugin": serde_json::to_value(&info).unwrap_or_else(|_| json!({"id": entry.id})),
        }))
        .into_response(),
        Err((msg, code)) => json_error(500, msg, code),
    }
}

/// 计算字节的 SHA256 hex（防篡改校验；独立纯函数便于单测）。
pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// SHA256 校验：内容一致 → 匹配；内容被篡改 → 不匹配（CDN 劫持投毒防线）。
    #[test]
    fn sha256_verify_rejects_tampered() {
        let bytes = b"provider-dsh-free.zip-content";
        let good = sha256_hex(bytes);
        assert_eq!(good, sha256_hex(bytes), "同一内容应稳定");

        // 篡改一个字节 → 哈希必然不同
        let mut tampered = bytes.to_vec();
        tampered[0] ^= 0x01;
        assert_ne!(good, sha256_hex(&tampered), "篡改后哈希应不同");

        // 篡改中间字节
        let mut t2 = bytes.to_vec();
        let mid = t2.len() / 2;
        t2[mid] = b'X';
        assert_ne!(good, sha256_hex(&t2), "中间篡改哈希应不同");
    }

    #[test]
    fn market_download_requires_real_signature_not_only_sha256() {
        let entry = parse_entry(&json!({
            "id": "demo",
            "name": "Demo",
            "version": "1.0.0",
            "downloadUrl": "https://example.com/demo.zip",
            "sha256": "abc"
        }))
        .expect("未签名条目可展示，但不能安装");
        let err = require_market_signature(&entry).expect_err("SHA256 不能代替发布者签名");
        assert_eq!(err.code, "PLUGIN_SIGNATURE_REQUIRED");
    }

    /// 已知向量：sha256("abc") 权威值，验证算法实现正确。
    #[test]
    fn sha256_known_vector() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
