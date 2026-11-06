//! 一键发布：通过 Gitee / GitHub 的 HTTP API 创建 Release 并上传产物附件。
//!
//! 设计原则：
//! - 不依赖 git，全程 HTTPS REST 调用（reqwest）；
//! - Token 只存在本机 %APPDATA%/WebToExe/publish.json，不进日志、不上遥测；
//! - 只允许发布 .exe / .apk 文件，防任意文件上传；
//! - 发布过程通过 `publish://log` 事件把进度实时推给左侧日志（[PUBLISH]）。

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use tauri::Emitter;

/// 发布配置（设置页「发布配置」卡片）
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PublishConfig {
    /// 平台："gitee" | "github"
    pub platform: String,
    /// 私人访问令牌（Gitee 私人令牌 / GitHub PAT）
    pub token: String,
    /// 默认发布仓库，格式 owner/name
    pub repo: String,
}

fn config_path() -> std::path::PathBuf {
    crate::toolchain::manager::app_data_root().join("publish.json")
}

/// 读取配置；文件缺失/损坏时返回空配置（未配置状态由前端拦截提示）。
pub fn load_config() -> PublishConfig {
    let Ok(raw) = std::fs::read_to_string(config_path()) else {
        return PublishConfig::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

/// 校验并落盘配置。repo 必须是 owner/name 形式；platform 只认 gitee / github。
pub fn save_config(mut cfg: PublishConfig) -> Result<PublishConfig, AppError> {
    cfg.platform = cfg.platform.trim().to_lowercase();
    cfg.repo = cfg.repo.trim().trim_matches('/').to_string();
    cfg.token = cfg.token.trim().to_string();
    if cfg.platform.is_empty() {
        cfg.platform = "gitee".to_string();
    }
    if cfg.platform != "gitee" && cfg.platform != "github" {
        return Err(AppError::new("PUBLISH_CONFIG_INVALID", "平台只支持 Gitee / GitHub"));
    }
    if !cfg.repo.is_empty() && !is_valid_repo(&cfg.repo) {
        return Err(AppError::new(
            "PUBLISH_CONFIG_INVALID",
            "仓库格式应为 owner/name，例如 WebToExe/min-gw",
        ));
    }
    let path = config_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    let body = serde_json::to_string_pretty(&cfg)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(&path, body).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(cfg)
}

/// owner/name 格式校验（两端非空，无多余斜杠）
fn is_valid_repo(repo: &str) -> bool {
    let mut parts = repo.split('/');
    matches!(parts.next(), Some(o) if !o.is_empty())
        && matches!(parts.next(), Some(r) if !r.is_empty())
        && parts.next().is_none()
}

#[tauri::command]
pub fn get_publish_config() -> PublishConfig {
    load_config()
}

#[tauri::command]
pub fn save_publish_config(cfg: PublishConfig) -> Result<PublishConfig, AppError> {
    save_config(cfg)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishResult {
    pub ok: bool,
    /// Release 网页链接（成功后前端引导用户点开）
    pub url: String,
}

/// 发布进度日志事件 → 前端 [PUBLISH]
fn emit_log(app: &tauri::AppHandle, line: &str) {
    if let Err(e) = app.emit("publish://log", serde_json::json!({ "line": line })) {
        eprintln!("[WebToExe] publish 日志事件发射失败: {e}");
    }
}

/// 把 HTTP 错误状态翻译成用户能看懂的提示
fn friendly_http_error(status: reqwest::StatusCode, body: &str) -> AppError {
    let detail: String = body.chars().take(300).collect();
    match status.as_u16() {
        401 => AppError::new("PUBLISH_AUTH", "Token 无效或已过期（401），请到设置中更新 Access Token"),
        403 => AppError::new("PUBLISH_AUTH", "没有权限（403）：请确认 Token 有该仓库的写权限"),
        404 => AppError::new("PUBLISH_NOT_FOUND", "仓库不存在或 Token 无权访问（404），请检查设置中的仓库名"),
        _ => AppError::new("PUBLISH_HTTP", format!("平台接口返回 {status}")).with_detail(detail),
    }
}

/// publish_release({ tagName, title, notes, filePath }) -> { ok, url }
///
/// 流程：创建 Release → 上传附件 → 返回网页链接。
/// GitHub 的 422（标签已存在）会自动复用旧 Release 继续传附件。
#[tauri::command]
pub async fn publish_release(
    app: tauri::AppHandle,
    tag_name: String,
    title: String,
    notes: String,
    file_path: String,
) -> Result<PublishResult, AppError> {
    let cfg = load_config();
    if cfg.token.is_empty() || cfg.repo.is_empty() {
        return Err(AppError::new(
            "PUBLISH_NOT_CONFIGURED",
            "请先在设置中配置发布信息（Access Token 与默认仓库）",
        ));
    }
    let tag = tag_name.trim().to_string();
    if tag.is_empty() {
        return Err(AppError::new("PUBLISH_INVALID", "标签版本不能为空"));
    }
    let title = if title.trim().is_empty() { tag.clone() } else { title.trim().to_string() };

    // 附件安全校验：只允许真实存在的 .exe / .apk
    let file = std::path::PathBuf::from(&file_path);
    let ext_ok = file
        .extension()
        .and_then(|x| x.to_str())
        .map(|x| x.eq_ignore_ascii_case("exe") || x.eq_ignore_ascii_case("apk"))
        .unwrap_or(false);
    if !file.is_file() || !ext_ok {
        return Err(AppError::new("PUBLISH_INVALID", "只能发布 dist/ 产物中的 .exe / .apk 文件"));
    }
    let file_name = file
        .file_name()
        .and_then(|x| x.to_str())
        .unwrap_or("artifact.bin")
        .to_string();
    let bytes = std::fs::read(&file)
        .map_err(|e| AppError::new("PUBLISH_INVALID", "产物文件读取失败").with_detail(e.to_string()))?;
    let size_mb = bytes.len() as f64 / 1048576.0;

    let mut parts = cfg.repo.splitn(2, '/');
    let (owner, repo) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(300))
        .user_agent("WebToExe-Publisher")
        .build()
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;

    emit_log(&app, &format!("正在创建 Release（{} {}/{} · {}）…", cfg.platform, owner, repo, tag));

    let (release_id, upload_url, html_url) = if cfg.platform == "github" {
        create_github_release(&client, &cfg.token, owner, repo, &tag, &title, &notes).await?
    } else {
        create_gitee_release(&client, &cfg.token, owner, repo, &tag, &title, &notes).await?
    };
    let _ = release_id;

    emit_log(
        &app,
        &format!("正在上传附件 {}（{size_mb:.1} MB）…", file_name),
    );

    let final_url = if cfg.platform == "github" {
        upload_github_asset(&client, &cfg.token, &upload_url, &file_name, bytes).await?;
        html_url
    } else {
        upload_gitee_asset(&client, &cfg.token, owner, repo, &upload_url, &file_name, bytes).await?;
        html_url
    };

    emit_log(&app, "附件上传完成");
    Ok(PublishResult { ok: true, url: final_url })
}

/// GitHub：创建 Release；422（标签已存在）时复用旧 Release。
/// 返回 (release_id, upload_url, html_url)。
async fn create_github_release(
    client: &reqwest::Client,
    token: &str,
    owner: &str,
    repo: &str,
    tag: &str,
    title: &str,
    notes: &str,
) -> Result<(u64, String, String), AppError> {
    let api = format!("https://api.github.com/repos/{owner}/{repo}/releases");
    let body = serde_json::json!({ "tag_name": tag, "name": title, "body": notes });
    let resp = client
        .post(&api)
        .bearer_auth(token)
        .header("Accept", "application/vnd.github+json")
        .json(&body)
        .send()
        .await
        .map_err(|e| AppError::new("PUBLISH_NET", "网络请求失败").with_detail(e.to_string()))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();

    if status.as_u16() == 422 {
        // 标签已存在：拉取旧 Release 复用（附件继续往上传）
        let get_url = format!("https://api.github.com/repos/{owner}/{repo}/releases/tags/{tag}");
        let resp = client
            .get(&get_url)
            .bearer_auth(token)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
            .map_err(|e| AppError::new("PUBLISH_NET", "网络请求失败").with_detail(e.to_string()))?;
        let st = resp.status();
        let tx = resp.text().await.unwrap_or_default();
        if !st.is_success() {
            return Err(friendly_http_error(st, &tx));
        }
        let v: serde_json::Value = serde_json::from_str(&tx)
            .map_err(|e| AppError::new("PUBLISH_HTTP", "平台响应解析失败").with_detail(e.to_string()))?;
        return parse_github_release(&v, tag);
    }
    if !status.is_success() {
        return Err(friendly_http_error(status, &text));
    }
    let v: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| AppError::new("PUBLISH_HTTP", "平台响应解析失败").with_detail(e.to_string()))?;
    parse_github_release(&v, tag)
}

fn parse_github_release(v: &serde_json::Value, tag: &str) -> Result<(u64, String, String), AppError> {
    let id = v.get("id").and_then(|x| x.as_u64()).unwrap_or(0);
    let upload = v
        .get("upload_url")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        // GitHub 返回的模板：https://uploads.github.com/.../assets{?name,label}
        .split('{')
        .next()
        .unwrap_or("")
        .to_string();
    let html = v.get("html_url").and_then(|x| x.as_str()).unwrap_or("").to_string();
    if id == 0 || upload.is_empty() {
        return Err(AppError::new("PUBLISH_HTTP", "创建 Release 失败：响应缺少 id / upload_url"));
    }
    let html = if html.is_empty() { format!("（Release {tag} 已创建）") } else { html };
    Ok((id, upload, html))
}

/// GitHub：上传附件（原始二进制 + query 传文件名）
async fn upload_github_asset(
    client: &reqwest::Client,
    token: &str,
    upload_url: &str,
    file_name: &str,
    bytes: Vec<u8>,
) -> Result<(), AppError> {
    let url = format!("{upload_url}?name={}", urlencoded(file_name));
    let resp = client
        .post(&url)
        .bearer_auth(token)
        .header("Accept", "application/vnd.github+json")
        .header("Content-Type", "application/octet-stream")
        .body(bytes)
        .send()
        .await
        .map_err(|e| AppError::new("PUBLISH_NET", "附件上传失败（网络）").with_detail(e.to_string()))?;
    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(friendly_http_error(status, &text));
    }
    Ok(())
}

/// Gitee：创建 Release。upload_url 没有模板，附件走固定 attach_files 接口，
/// 这里把 release id 编码进返回的第 2 个槽位复用。
async fn create_gitee_release(
    client: &reqwest::Client,
    token: &str,
    owner: &str,
    repo: &str,
    tag: &str,
    title: &str,
    notes: &str,
) -> Result<(u64, String, String), AppError> {
    let api = format!("https://gitee.com/api/v5/repos/{owner}/{repo}/releases");
    let form = [
        ("access_token", token),
        ("tag_name", tag),
        ("name", title),
        ("body", notes),
        ("target_commitish", "master"),
    ];
    let resp = client
        .post(&api)
        .form(&form)
        .send()
        .await
        .map_err(|e| AppError::new("PUBLISH_NET", "网络请求失败").with_detail(e.to_string()))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(friendly_http_error(status, &text));
    }
    let v: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| AppError::new("PUBLISH_HTTP", "平台响应解析失败").with_detail(e.to_string()))?;
    let id = v.get("id").and_then(|x| x.as_u64()).unwrap_or(0);
    if id == 0 {
        return Err(AppError::new("PUBLISH_HTTP", "创建 Release 失败：响应缺少 id"));
    }
    let html = format!("https://gitee.com/{owner}/{repo}/releases/{tag}");
    Ok((id, id.to_string(), html))
}

/// Gitee：上传附件（multipart form，字段名 file，access_token 走表单字段）
async fn upload_gitee_asset(
    client: &reqwest::Client,
    token: &str,
    owner: &str,
    repo: &str,
    release_id: &str,
    file_name: &str,
    bytes: Vec<u8>,
) -> Result<(), AppError> {
    let url = format!(
        "https://gitee.com/api/v5/repos/{owner}/{repo}/releases/{release_id}/attach_files"
    );
    let part = reqwest::multipart::Part::bytes(bytes).file_name(file_name.to_string());
    let form = reqwest::multipart::Form::new()
        .text("access_token", token.to_string())
        .part("file", part);
    let resp = client
        .post(&url)
        .multipart(form)
        .send()
        .await
        .map_err(|e| AppError::new("PUBLISH_NET", "附件上传失败（网络）").with_detail(e.to_string()))?;
    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(friendly_http_error(status, &text));
    }
    Ok(())
}

/// 极简 URL 编码（文件名只含字母数字点横线下划线时原样返回）
fn urlencoded(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// repo 格式校验：owner/name 合法；空段、多斜杠、空串一律拒绝
    #[test]
    fn repo_format_validation() {
        assert!(is_valid_repo("WebToExe/min-gw"));
        assert!(is_valid_repo("a/b"));
        assert!(!is_valid_repo(""));
        assert!(!is_valid_repo("a"));
        assert!(!is_valid_repo("/b"));
        assert!(!is_valid_repo("a/"));
        assert!(!is_valid_repo("a/b/c"));
    }

    /// 配置保存/读取回环 + 平台与仓库校验
    #[test]
    fn config_roundtrip_and_validation() {
        // 非法平台
        let bad = PublishConfig { platform: "gitlab".into(), token: "t".into(), repo: "a/b".into() };
        assert!(save_config(bad).is_err());
        // 非法仓库格式
        let bad = PublishConfig { platform: "gitee".into(), token: "t".into(), repo: "a/b/c".into() };
        assert!(save_config(bad).is_err());
        // 合法配置回环（gitee + 去首尾斜杠）
        let ok = PublishConfig { platform: " Gitee ".into(), token: " tok ".into(), repo: "/a/b/".into() };
        let saved = save_config(ok).expect("合法配置应保存成功");
        assert_eq!(saved.platform, "gitee");
        assert_eq!(saved.repo, "a/b");
        assert_eq!(saved.token, "tok");
        let loaded = load_config();
        assert_eq!(loaded.repo, "a/b");
        // 还原为空配置，避免污染本机状态
        let _ = save_config(PublishConfig::default());
    }

    /// urlencoded：常规字符原样，特殊字符转义
    #[test]
    fn urlencoded_escapes() {
        assert_eq!(urlencoded("app-v1.0_setup.exe"), "app-v1.0_setup.exe");
        assert_eq!(urlencoded("我的 应用.apk"), "%E6%88%91%E7%9A%84%20%E5%BA%94%E7%94%A8.apk");
    }
}
