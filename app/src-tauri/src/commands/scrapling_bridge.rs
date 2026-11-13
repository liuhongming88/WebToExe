//! scrapling_bridge：本地 Scrapling 兜底抓取引擎调用。
//!
//! WebToExeLhm 内置 RPA 失效（网页改版 / Cloudflare 验证 / 连续无代码）时，前端呼叫
//! 本命令，由它 POST 到 `http://127.0.0.1:8888/fetch`，让 Scrapling 外部引擎
//! （StealthyFetcher + 自适应选择器）暴力抓取当前页面并返回干净代码/文本。
//!
//! 8888 端口未启动（连接失败）时返回特定错误码 `SCRAPLING_OFFLINE`，
//! 前端据此静默降级回内置 RPA，不打扰用户。

use crate::error::AppError;
use serde::{Deserialize, Serialize};

/// Scrapling 本地微服务基址（与 `scrapling-bridge` 的默认监听一致）
pub const SCRAPLING_HOST: &str = "http://127.0.0.1:8888";

/// 抓取超时：Scrapling 可能走 stealth 浏览器（patchright Chromium），给足时间
const TIMEOUT_SECS: u64 = 45;

/// 返回文本上限（超出截断，避免前端/编译流水线膨胀）
const MAX_BYTES: usize = 256 * 1024;

/// Scrapling 返回的单个代码块
#[derive(Serialize, Deserialize, Clone)]
pub struct ScraplingBlock {
    pub lang: String,
    pub code: String,
}

/// 统一抓取结果（前端直接消费，不抛 IPC 异常；连接失败才抛 SCRAPLING_OFFLINE）
#[derive(Serialize)]
pub struct ScraplingResult {
    pub ok: bool,
    /// 实际返回的内容形态：markdown / text / code / html / error
    pub content_type: String,
    /// markdown / text / html 模式的主内容文本；code 模式为空
    pub text: String,
    /// code 模式的代码块列表（lang + code）
    pub blocks: Vec<ScraplingBlock>,
    pub title: Option<String>,
    /// 实际使用的抓取器：stealth / http（调试用）
    pub fetcher_used: Option<String>,
    pub error: Option<String>,
}

/// `/health` 探测结果（设置页连通性指示灯用）
#[derive(Serialize)]
pub struct ScraplingHealth {
    pub reachable: bool,
    pub version: Option<String>,
    pub http_ready: Option<bool>,
    pub stealth_ready: Option<bool>,
    pub error: Option<String>,
}

/// Scrapling `/fetch` 原始响应（仅取需要的字段）
#[derive(Deserialize)]
struct ScraplingResp {
    ok: bool,
    #[serde(default)]
    content: Option<serde_json::Value>,
    title: Option<String>,
    fetcher_used: Option<String>,
    error: Option<String>,
}

/// fetch_via_scrapling({ url, mode? }) -> { ok, content_type, text, blocks, ... }
///
/// POST `http://127.0.0.1:8888/fetch`，把 url + mode 交给 Scrapling 引擎。
/// - mode 默认 "markdown"（省 token）；自动兜底时前端传 "code"（拿代码块）。
/// - **连接失败 → Err(SCRAPLING_OFFLINE)**：8888 未启动，前端应静默降级内置 RPA。
/// - 服务运行但抓取失败 / 非 2xx → Ok{ok:false, error}（前端可读，不抛异常）。
#[tauri::command]
pub async fn fetch_via_scrapling(
    url: String,
    mode: Option<String>,
) -> Result<ScraplingResult, AppError> {
    let trimmed = url.trim().to_string();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Ok(ScraplingResult {
            ok: false,
            content_type: "error".into(),
            text: String::new(),
            blocks: vec![],
            title: None,
            fetcher_used: None,
            error: Some("url 必须以 http:// 或 https:// 开头".to_string()),
        });
    }
    let mode = mode.unwrap_or_else(|| "markdown".to_string());

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(TIMEOUT_SECS))
        .build()
        .map_err(|e| {
            AppError::new("SCRAPLING_BUILD_FAIL", format!("构建 HTTP 客户端失败：{e}"))
        })?;

    let body = serde_json::json!({ "url": trimmed, "mode": mode });
    // 连接失败（8888 未启动 / 拒绝连接）→ 特定错误码 SCRAPLING_OFFLINE
    let resp = client
        .post(format!("{SCRAPLING_HOST}/fetch"))
        .json(&body)
        .send()
        .await
        .map_err(|e| {
            AppError::new(
                "SCRAPLING_OFFLINE",
                format!("Scrapling 兜底引擎未运行（{SCRAPLING_HOST}）或连接失败：{e}"),
            )
        })?;

    let status = resp.status();
    let raw = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Ok(ScraplingResult {
            ok: false,
            content_type: "error".into(),
            text: String::new(),
            blocks: vec![],
            title: None,
            fetcher_used: None,
            error: Some(format!("Scrapling 返回 HTTP {}", status.as_u16())),
        });
    }

    let parsed: Result<ScraplingResp, _> = serde_json::from_str(&raw);
    let parsed = match parsed {
        Ok(p) => p,
        Err(e) => {
            return Ok(ScraplingResult {
                ok: false,
                content_type: "error".into(),
                text: String::new(),
                blocks: vec![],
                title: None,
                fetcher_used: None,
                error: Some(format!("Scrapling 响应解析失败：{e}")),
            })
        }
    };

    if !parsed.ok {
        return Ok(ScraplingResult {
            ok: false,
            content_type: "error".into(),
            text: String::new(),
            blocks: vec![],
            title: None,
            fetcher_used: parsed.fetcher_used,
            error: parsed.error,
        });
    }

    // 解析 content：字符串 → text；数组（code 模式）→ blocks
    let mut text = String::new();
    let mut blocks: Vec<ScraplingBlock> = vec![];
    match parsed.content {
        Some(serde_json::Value::String(s)) => text = s,
        Some(serde_json::Value::Array(arr)) => {
            for item in arr {
                if let (Some(lang), Some(code)) = (
                    item.get("lang").and_then(|v| v.as_str()),
                    item.get("code").and_then(|v| v.as_str()),
                ) {
                    blocks.push(ScraplingBlock {
                        lang: lang.to_string(),
                        code: code.to_string(),
                    });
                }
            }
        }
        _ => {}
    }
    if text.len() > MAX_BYTES {
        text.truncate(MAX_BYTES);
    }

    Ok(ScraplingResult {
        ok: true,
        content_type: mode,
        text,
        blocks,
        title: parsed.title,
        fetcher_used: parsed.fetcher_used,
        error: None,
    })
}

/// scrapling_health() -> { reachable, version?, http_ready?, stealth_ready?, error? }
///
/// 启动时 / 设置页「环境与依赖」区域 ping 一次 `/health`。
/// 8888 未启动时 reachable=false（不抛异常，前端据此显示红灯/灰灯）。
#[tauri::command]
pub async fn scrapling_health() -> Result<ScraplingHealth, AppError> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(3))
        .build()
        .map_err(|e| {
            AppError::new("SCRAPLING_BUILD_FAIL", format!("构建 HTTP 客户端失败：{e}"))
        })?;
    match client.get(format!("{SCRAPLING_HOST}/health")).send().await {
        Ok(resp) => {
            let raw = resp.text().await.unwrap_or_default();
            let v: serde_json::Value =
                serde_json::from_str(&raw).unwrap_or(serde_json::json!({}));
            Ok(ScraplingHealth {
                reachable: true,
                version: v.get("version").and_then(|x| x.as_str()).map(|s| s.to_string()),
                http_ready: v.get("http_ready").and_then(|x| x.as_bool()),
                stealth_ready: v.get("stealth_ready").and_then(|x| x.as_bool()),
                error: None,
            })
        }
        Err(e) => Ok(ScraplingHealth {
            reachable: false,
            version: None,
            http_ready: None,
            stealth_ready: None,
            error: Some(e.to_string()),
        }),
    }
}

/// get_web_chat_url() -> String
///
/// 读取当前网页聊天 Webview 的真实 URL（供 Scrapling 兜底抓「当前页」）。
/// Webview 未挂载时返回空串（非致命，前端回退到站点基址）。
#[tauri::command]
pub fn get_web_chat_url(app: tauri::AppHandle) -> Result<String, AppError> {
    use tauri::Manager;
    let Some(web) = app.get_webview(super::app::WEB_CHAT_LABEL) else {
        return Ok(String::new());
    };
    Ok(web.url().map(|u| u.to_string()).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constants_sane() {
        assert!(SCRAPLING_HOST.starts_with("http://127.0.0.1"));
        assert!(TIMEOUT_SECS >= 10);
        assert!(MAX_BYTES > 64 * 1024);
    }
}
