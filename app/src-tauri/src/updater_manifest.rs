//! Tauri updater 更新清单（latest.json）：生成、校验与发布。
//!
//! 对标 ToDesktop 的更新闭环：Release 发布成功后自动生成带 minisign 签名的
//! latest.json，并做两件事：
//! - 作为 Release 附件归档；
//! - Gitee 额外通过 contents API 写入仓库 `updater/latest.json`，
//!   使 raw 地址（tauri.conf.json 里的 updater 端点）永远指向最新版本。
//!
//! 签名来源：`tauri build` 在产物旁生成的 `<产物>.sig`（构建时需设置
//! TAURI_SIGNING_PRIVATE_KEY 环境变量，指向
//! C:\Users\Administrator\.tauri\webtoexe-updater.key）。
//! .sig 缺失时直接报错——不生成无签名的 latest.json（updater 会拒装）。

use crate::error::AppError;
use base64::Engine as _;
use std::path::Path;

/// 更新清单在仓库中的固定路径（Gitee contents API 与 raw 地址共用）
pub const MANIFEST_REPO_PATH: &str = "updater/latest.json";
/// raw 地址所在分支（必须与 tauri.conf.json endpoints 的 /raw/main/ 一致）
pub const MANIFEST_BRANCH: &str = "main";

/// 生成 Tauri updater 标准格式的 latest.json（serde_json::to_string_pretty）。
///
/// - `version`：新版本号（取 tauri.conf.json 的 version）
/// - `notes`：Release 说明
/// - `download_url`：产物 release asset 的浏览器下载地址
/// - `artifact_path`：产物本机路径；签名读取其旁的 `<产物路径>.sig` 并 trim
///
/// 输出格式：
/// ```json
/// { "version": "5.0.1", "notes": "...", "pub_date": "2026-11-09T12:00:00Z",
///   "platforms": { "windows-x86_64": { "signature": "<.sig 内容>", "url": "<下载地址>" } } }
/// ```
pub async fn build_latest_json(
    version: &str,
    notes: &str,
    download_url: &str,
    artifact_path: &Path,
) -> Result<String, AppError> {
    let version = version.trim();
    if version.is_empty() {
        return Err(AppError::new("UPDATER_MANIFEST_INVALID", "版本号不能为空，无法生成更新清单"));
    }
    let signature = read_signature(artifact_path)?;
    render_manifest(version, notes, &rfc3339_now(), &signature, download_url)
}

/// 纯渲染：给定全部字段拼出标准 JSON（签名与 pub_date 由调用方决定，便于测试）
fn render_manifest(
    version: &str,
    notes: &str,
    pub_date: &str,
    signature: &str,
    download_url: &str,
) -> Result<String, AppError> {
    let v = serde_json::json!({
        "version": version,
        "notes": notes,
        "pub_date": pub_date,
        "platforms": {
            "windows-x86_64": {
                "signature": signature,
                "url": download_url,
            }
        }
    });
    serde_json::to_string_pretty(&v)
        .map_err(|e| AppError::internal().with_detail(format!("latest.json 序列化失败: {e}")))
}

/// 读取产物旁的 `<产物路径>.sig`（tauri build 自动生成），内容 trim 后返回。
fn read_signature(artifact: &Path) -> Result<String, AppError> {
    let sig = sig_path(artifact);
    match std::fs::read_to_string(&sig) {
        Ok(raw) => Ok(raw.trim().to_string()),
        Err(_) => Err(AppError::new(
            "UPDATER_SIG_MISSING",
            "未找到签名文件：构建时需设置 TAURI_SIGNING_PRIVATE_KEY 环境变量（指向 C:\\Users\\Administrator\\.tauri\\webtoexe-updater.key）",
        )
        .with_detail(format!("签名文件路径：{}", sig.display()))),
    }
}

/// 签名文件路径 = 产物路径追加 `.sig`（与 tauri build 的产物命名规则一致）
pub fn sig_path(artifact: &Path) -> std::path::PathBuf {
    let mut s = artifact.as_os_str().to_os_string();
    s.push(".sig");
    s.into()
}

// ---- Gitee contents API：让 raw 地址永远指向最新版 ----

/// 构造 Gitee contents API 的 PUT 参数（纯函数，便于单测）。
/// `sha` 为 Some 时表示文件已存在（更新必须带 sha）；None 表示首次创建。
/// `branch` 非空时携带，保证写入与 raw 端点读取同一分支。
pub fn contents_update_params(
    token: &str,
    content_b64: &str,
    message: &str,
    sha: Option<&str>,
    branch: &str,
) -> serde_json::Value {
    let mut params = serde_json::json!({
        "access_token": token,
        "content": content_b64,
        "message": message,
    });
    if let Some(sha) = sha {
        params["sha"] = serde_json::json!(sha);
    }
    if !branch.is_empty() {
        params["branch"] = serde_json::json!(branch);
    }
    params
}

/// 把 latest.json 写入 Gitee 仓库（contents API）：
/// 文件已存在时先 GET 拿 sha 再 PUT 更新；不存在（404）直接创建。
/// 返回 raw 浏览地址（可直接作为 updater 端点）。
pub async fn put_gitee_contents_manifest(
    client: &reqwest::Client,
    token: &str,
    owner: &str,
    repo: &str,
    manifest: &str,
) -> Result<String, AppError> {
    let api =
        format!("https://gitee.com/api/v5/repos/{owner}/{repo}/contents/{MANIFEST_REPO_PATH}");

    // 1) 先 GET：文件已存在则取 sha（PUT 更新时必填）
    let sha = match client
        .get(&api)
        .query(&[("access_token", token), ("ref", MANIFEST_BRANCH)])
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            let text = resp.text().await.unwrap_or_default();
            serde_json::from_str::<serde_json::Value>(&text)
                .ok()
                .and_then(|v| v.get("sha").and_then(|s| s.as_str()).map(|s| s.to_string()))
        }
        // 404（不存在）或响应异常都按「首次创建」处理；若文件实际存在，
        // PUT 会因缺 sha 被 Gitee 拒绝并报 400，错误会原样暴露给用户
        _ => None,
    };

    // 2) PUT 提交（content 为 base64）
    let content_b64 = base64::engine::general_purpose::STANDARD.encode(manifest.as_bytes());
    let message = format!("chore(updater): 发布更新清单 {MANIFEST_REPO_PATH}");
    let params = contents_update_params(token, &content_b64, &message, sha.as_deref(), MANIFEST_BRANCH);
    let resp = client
        .put(&api)
        .json(&params)
        .send()
        .await
        .map_err(|e| AppError::new("PUBLISH_NET", "更新清单提交失败（网络）").with_detail(e.to_string()))?;
    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(crate::publish::friendly_http_error(status, &text));
    }
    Ok(format!("https://gitee.com/{owner}/{repo}/raw/{MANIFEST_BRANCH}/{MANIFEST_REPO_PATH}"))
}

// ---- RFC3339 时间戳（不引入 chrono：epoch → 公历，纯算法） ----

/// 当前 UTC 时间的 RFC3339 字符串，如 `2026-11-09T12:00:00Z`
fn rfc3339_now() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    rfc3339_from_epoch(secs)
}

/// epoch 秒 → `YYYY-MM-DDThh:mm:ssZ`（UTC）
fn rfc3339_from_epoch(secs: i64) -> String {
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    let (h, m, s) = (rem / 3600, rem % 3600 / 60, rem % 60);
    let (y, mo, d) = civil_from_days(days);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{m:02}:{s:02}Z")
}

/// Howard Hinnant 的 days→(年, 月, 日) 算法（civil_from_days）
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32; // [1, 12]
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 校验 `YYYY-MM-DDThh:mm:ssZ` 形态（RFC3339 UTC）
    fn is_rfc3339_utc(s: &str) -> bool {
        let b = s.as_bytes();
        b.len() == 20
            && b[0..4].iter().all(|c| c.is_ascii_digit())
            && b[4] == b'-'
            && b[5..7].iter().all(|c| c.is_ascii_digit())
            && b[7] == b'-'
            && b[8..10].iter().all(|c| c.is_ascii_digit())
            && b[10] == b'T'
            && b[11..13].iter().all(|c| c.is_ascii_digit())
            && b[13] == b':'
            && b[14..16].iter().all(|c| c.is_ascii_digit())
            && b[16] == b':'
            && b[17..19].iter().all(|c| c.is_ascii_digit())
            && b[19] == b'Z'
    }

    /// build_latest_json 生成合法 updater 清单：version/notes/pub_date(RFC3339)/
    /// platforms.windows-x86_64.signature+url 全齐，且签名 trim 生效
    #[tokio::test]
    async fn latest_json_is_valid_updater_manifest() {
        let dir = std::env::temp_dir().join("webtoexe_updater_manifest_test");
        std::fs::create_dir_all(&dir).unwrap();
        let artifact = dir.join("WebToExe_5.0.1_x64-setup.exe");
        std::fs::write(&artifact, b"fake-installer").unwrap();
        // minisign .sig 文件实际含注释行 + base64 行，验证整体 trim
        std::fs::write(sig_path(&artifact), "\nuntrusted comment: sig\nRWQF+Xk9c2lnbmF0dXJlCg==\n").unwrap();

        let json = build_latest_json(
            "5.0.1",
            "修复自动更新断链",
            "https://gitee.com/a/b/releases/download/v5.0.1/WebToExe_5.0.1_x64-setup.exe",
            &artifact,
        )
        .await
        .expect("签名存在时应生成 latest.json");

        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(v["version"], "5.0.1");
        assert_eq!(v["notes"], "修复自动更新断链");
        assert!(is_rfc3339_utc(v["pub_date"].as_str().unwrap()), "pub_date 应为 RFC3339");
        let plat = &v["platforms"]["windows-x86_64"];
        assert_eq!(plat["signature"].as_str().unwrap(), "untrusted comment: sig\nRWQF+Xk9c2lnbmF0dXJlCg==");
        assert_eq!(
            plat["url"].as_str().unwrap(),
            "https://gitee.com/a/b/releases/download/v5.0.1/WebToExe_5.0.1_x64-setup.exe"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// .sig 缺失时返回明确错误（不生成无签名清单），错误信息引导设置 TAURI_SIGNING_PRIVATE_KEY
    #[tokio::test]
    async fn missing_sig_returns_clear_error() {
        // 用极不可能存在的路径，确保 .sig 缺失
        let artifact = std::env::temp_dir().join("webtoexe_updater_manifest_test/never-built-setup.exe");
        let _ = std::fs::remove_file(sig_path(&artifact));
        let err = build_latest_json("5.0.1", "n", "https://example.com/a.exe", &artifact)
            .await
            .unwrap_err();
        assert_eq!(err.code, "UPDATER_SIG_MISSING");
        assert!(err.message.contains("TAURI_SIGNING_PRIVATE_KEY"));
        assert!(err.message.contains("webtoexe-updater.key"));
    }

    /// contents API 参数构造：首次创建不带 sha；更新必带 sha；branch 恒携带
    #[test]
    fn contents_params_sha_only_when_updating() {
        let create = contents_update_params("tok", "YmFzZTY0", "first", None, "main");
        assert!(create.get("sha").is_none(), "首次创建不应携带 sha");
        assert_eq!(create["access_token"], "tok");
        assert_eq!(create["content"], "YmFzZTY0");
        assert_eq!(create["message"], "first");
        assert_eq!(create["branch"], "main");

        let update = contents_update_params("tok", "YmFzZTY0", "update", Some("abc123sha"), "main");
        assert_eq!(update["sha"], "abc123sha", "更新已存在文件必须携带 sha");
    }

    /// epoch → RFC3339：已知锚点校验（1970 元年 / 2025-11-09 / 2026-11-09）
    #[test]
    fn rfc3339_known_epochs() {
        assert_eq!(rfc3339_from_epoch(0), "1970-01-01T00:00:00Z");
        assert_eq!(rfc3339_from_epoch(1_762_689_600), "2025-11-09T12:00:00Z");
        assert_eq!(rfc3339_from_epoch(20_766 * 86_400), "2026-11-09T00:00:00Z");
        assert!(is_rfc3339_utc(&rfc3339_now()));
    }

    /// 签名文件路径推导：产物路径追加 .sig（不替换原扩展名）
    #[test]
    fn sig_path_appends_suffix() {
        let p = sig_path(std::path::Path::new("dist/app-setup.exe"));
        assert_eq!(p, std::path::Path::new("dist/app-setup.exe.sig"));
    }
}
