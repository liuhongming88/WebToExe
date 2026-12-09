//! poster_kit.rs —— 海报出稿的辅助能力（V9.6）
//!
//! 核心是 `export_html_to_pdf`：把单文件 A4 海报 HTML 用本机 Chromium 内核
//! （Edge / Chrome，复用 openmotion 的 `find_chrome`）无头打印成 PDF。
//! 这**不是外接服务**，只是用系统自带的本地浏览器做一次离线渲染；
//! 找不到浏览器时如实报错，前端降级为「网页预览 + Ctrl+P 手动打印」。

use std::path::PathBuf;
use std::time::Duration;

use tokio::process::Command;

use crate::commands::openmotion::find_chrome;
use crate::error::AppError;

/// 无头打印 A4 HTML → PDF。返回生成的 PDF 绝对路径。
///
/// 参数：
/// - `html_path`：单文件 HTML 的绝对或相对路径（必须存在）
/// - `pdf_path`：输出 PDF 路径（父目录须存在；已存在会被覆盖）
#[tauri::command]
pub async fn poster_export_pdf(html_path: String, pdf_path: String) -> Result<String, AppError> {
    export_html_to_pdf(&html_path, &pdf_path).await
}

pub async fn export_html_to_pdf(html_path: &str, pdf_path: &str) -> Result<String, AppError> {
    let html = PathBuf::from(html_path);
    if !html.is_file() {
        return Err(AppError::new("POSTER_HTML_MISSING", "海报 HTML 文件不存在"));
    }
    let pdf = PathBuf::from(pdf_path);
    let pdf_abs = if pdf.is_absolute() {
        pdf.clone()
    } else {
        std::env::current_dir()
            .map(|c| c.join(&pdf))
            .unwrap_or_else(|_| pdf.clone())
    };
    if let Some(parent) = pdf_abs.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    let browser = find_chrome().ok_or_else(|| {
        AppError::new(
            "POSTER_NO_BROWSER",
            "未找到本机 Chromium 内核（Edge / Chrome），无法导出 PDF；请改用网页预览 + Ctrl+P 打印",
        )
    })?;

    let file_url = url_from_path(&html);
    // 隔离的临时用户数据目录，避免与用户正在用的浏览器实例冲突
    let udd = std::env::temp_dir().join(format!("wte-poster-{}", std::process::id()));

    let mut last_err: Option<String> = None;
    // 新版 headless 优先；个别版本对 --headless=new 不识别时退回 --headless
    for headless in ["--headless=new", "--headless"] {
        let mut cmd = Command::new(&browser);
        cmd.args([
            headless,
            "--disable-gpu",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-extensions",
            "--hide-scrollbars",
            "--no-sandbox",
        ])
        .arg(format!("--user-data-dir={}", udd.display()))
        .arg(format!("--print-to-pdf={}", pdf_abs.display()))
        .arg("--no-pdf-header-footer")
        .arg("--print-to-pdf-no-header")
        .arg("--virtual-time-budget=5000")
        .arg("--timeout=30000")
        .arg(&file_url);
        // 静默输出：把 stdout/stderr 收走，避免子进程写终端
        cmd.stdout(std::process::Stdio::null());
        cmd.stderr(std::process::Stdio::piped());

        match tokio::time::timeout(Duration::from_secs(45), cmd.output()).await {
            Ok(Ok(out)) => {
                if !out.status.success() {
                    last_err = Some(format!(
                        "{} 退出码 {}：{}",
                        browser.display(),
                        out.status.code().unwrap_or(-1),
                        String::from_utf8_lossy(&out.stderr).trim()
                    ));
                    continue;
                }
            }
            Ok(Err(e)) => {
                last_err = Some(format!("启动 {} 失败：{e}", browser.display()));
                continue;
            }
            Err(_) => {
                last_err = Some("无头打印超时（45s）".to_string());
                continue;
            }
        }
        // 校验产出：必须是真实 PDF
        if let Ok(meta) = std::fs::metadata(&pdf_abs) {
            if meta.len() > 4 {
                let head = std::fs::read(&pdf_abs)
                    .map(|b| b[..b.len().min(4)].to_vec())
                    .unwrap_or_default();
                if head.starts_with(b"%PDF") {
                    let _ = std::fs::remove_dir_all(&udd);
                    return Ok(pdf_abs.to_string_lossy().to_string());
                }
            }
        }
        last_err = Some("PDF 产出缺失或内容为空".to_string());
    }
    let _ = std::fs::remove_dir_all(&udd);
    Err(AppError::new(
        "POSTER_EXPORT_FAILED",
        format!("海报导出 PDF 失败：{}", last_err.unwrap_or_default()),
    ))
}

/// 转 file:// URL（Windows 路径含盘符与反斜杠）。
fn url_from_path(p: &std::path::Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    if s.starts_with("file://") {
        return s;
    }
    format!("file:///{}", s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_keeps_abs_windows_drive() {
        let p = std::path::Path::new("C:\\work\\poster.html");
        assert_eq!(url_from_path(p), "file:///C:/work/poster.html");
    }

    #[test]
    fn url_passthrough() {
        let p = std::path::Path::new("file:///C:/a.html");
        assert_eq!(url_from_path(p), "file:///C:/a.html");
    }

    #[test]
    fn rejects_missing_html() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let r = rt.block_on(export_html_to_pdf("Z:\\nope\\x.html", "Z:\\nope\\x.pdf"));
        assert!(r.is_err());
    }
}
