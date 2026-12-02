//! 本地文件预览与「用系统默认程序打开」。
//!
//! 聊天流里的 `D:/xxx/a.png`、输入框胶囊、左侧产物，都通过这里在壳内预览：
//! 图片转 data URL 交给 Lightbox，文本/代码回传只读内容；其它文件交给系统程序。
//! 所有入口都只接受真实存在的文件，并对读取大小设上限，避免误读超大文件卡死前端。

use crate::error::AppError;
use base64::Engine;
use serde::Serialize;
use std::io::Read;
use std::path::Path;

/// 文本预览上限：代码/日志通常远小于此值，超过部分截断并标记 truncated
const MAX_TEXT_BYTES: u64 = 256 * 1024;
/// 图片预览上限：超过后建议用系统程序打开，避免 base64 膨胀拖垮 WebView
const MAX_IMAGE_BYTES: u64 = 12 * 1024 * 1024;

/// 可直接内联预览的图片扩展名 → MIME
fn image_mime(ext: &str) -> Option<&'static str> {
    match ext {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "svg" => Some("image/svg+xml"),
        "ico" => Some("image/x-icon"),
        "avif" => Some("image/avif"),
        _ => None,
    }
}

/// 本地文件预览结果（前端 FilePreviewHost 直接消费）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFilePreview {
    pub name: String,
    pub path: String,
    /// image | text | other
    pub kind: String,
    pub ext: String,
    pub bytes: u64,
    /// kind=text 时的只读内容
    pub text: Option<String>,
    /// kind=image 时的 data URL
    pub data_url: Option<String>,
    /// 文本是否因超过上限被截断
    pub truncated: bool,
}

fn read_text_preview(p: &Path, size: u64) -> Option<(String, bool)> {
    let f = std::fs::File::open(p).ok()?;
    let mut buf = Vec::new();
    f.take(MAX_TEXT_BYTES).read_to_end(&mut buf).ok()?;
    // 含 NUL 的文件按二进制处理（exe/dll/zip 等）
    if buf.contains(&0) {
        return None;
    }
    let truncated = size > MAX_TEXT_BYTES;
    let text = match String::from_utf8(buf) {
        Ok(s) => s,
        Err(e) => {
            if !truncated {
                return None;
            }
            // 截断点可能落在多字节字符中间：只在截断场景用 lossy 兜底
            String::from_utf8_lossy(&e.into_bytes()).into_owned()
        }
    };
    Some((text, truncated))
}

fn preview_blocking(path: &str) -> Result<LocalFilePreview, AppError> {
    let p = Path::new(path);
    if !p.exists() {
        return Err(AppError::new("FILE_NOT_FOUND", "文件不存在").with_detail(path.to_string()));
    }
    if !p.is_file() {
        return Err(AppError::new(
            "FILE_NOT_FOUND",
            "只能预览文件，不能预览目录",
        ));
    }
    let meta = std::fs::metadata(p).map_err(|e| {
        AppError::new("FILE_READ_FAILED", "读取文件信息失败").with_detail(e.to_string())
    })?;
    let size = meta.len();
    let name = p
        .file_name()
        .map(|x| x.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let ext = p
        .extension()
        .and_then(|x| x.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    if let Some(mime) = image_mime(&ext) {
        if size > MAX_IMAGE_BYTES {
            return Err(AppError::new(
                "FILE_TOO_LARGE",
                "图片超过 12MB，建议用系统默认程序打开",
            ));
        }
        let bytes = std::fs::read(p).map_err(|e| {
            AppError::new("FILE_READ_FAILED", "读取图片失败").with_detail(e.to_string())
        })?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        return Ok(LocalFilePreview {
            name,
            path: path.to_string(),
            kind: "image".into(),
            ext,
            bytes: size,
            text: None,
            data_url: Some(format!("data:{mime};base64,{b64}")),
            truncated: false,
        });
    }

    match read_text_preview(p, size) {
        Some((text, truncated)) => Ok(LocalFilePreview {
            name,
            path: path.to_string(),
            kind: "text".into(),
            ext,
            bytes: size,
            text: Some(text),
            data_url: None,
            truncated,
        }),
        None => Ok(LocalFilePreview {
            name,
            path: path.to_string(),
            kind: "other".into(),
            ext,
            bytes: size,
            text: None,
            data_url: None,
            truncated: false,
        }),
    }
}

/// preview_local_file({ path }) -> LocalFilePreview
///
/// 图片返回 data URL（内联放大），文本/代码返回只读内容，其它返回 kind=other
/// 由前端改为调用系统默认程序打开。
#[tauri::command]
pub async fn preview_local_file(path: String) -> Result<LocalFilePreview, AppError> {
    preview_blocking(&path)
}

#[cfg(windows)]
fn open_with_system(p: &Path) -> std::io::Result<()> {
    use std::process::Command;
    if p.is_dir() {
        Command::new("explorer").arg(p).spawn().map(|_| ())
    } else {
        // start 让 Windows 按文件关联调起默认软件；空标题参数避免路径被当成窗口标题
        Command::new("cmd")
            .args(["/C", "start", ""])
            .arg(p)
            .spawn()
            .map(|_| ())
    }
}

#[cfg(target_os = "macos")]
fn open_with_system(p: &Path) -> std::io::Result<()> {
    std::process::Command::new("open")
        .arg(p)
        .spawn()
        .map(|_| ())
}

#[cfg(all(not(windows), not(target_os = "macos")))]
fn open_with_system(p: &Path) -> std::io::Result<()> {
    std::process::Command::new("xdg-open")
        .arg(p)
        .spawn()
        .map(|_| ())
}

/// open_local_path({ path }) -> ()
///
/// 用系统默认程序打开文件（图片看原图、文本进默认编辑器、exe/apk 直接启动）。
#[tauri::command]
pub async fn open_local_path(path: String) -> Result<(), AppError> {
    let p = Path::new(&path);
    if !p.exists() {
        return Err(AppError::new("FILE_NOT_FOUND", "文件不存在").with_detail(path));
    }
    open_with_system(p).map_err(|e| {
        AppError::new("FILE_OPEN_FAILED", "调用系统程序打开失败").with_detail(e.to_string())
    })
}

#[cfg(windows)]
fn reveal_with_system(p: &Path) -> std::io::Result<()> {
    use std::process::Command;
    if p.is_dir() {
        Command::new("explorer").arg(p).spawn().map(|_| ())
    } else {
        Command::new("explorer")
            .arg(format!("/select,{}", p.to_string_lossy()))
            .spawn()
            .map(|_| ())
    }
}

#[cfg(target_os = "macos")]
fn reveal_with_system(p: &Path) -> std::io::Result<()> {
    std::process::Command::new("open")
        .arg("-R")
        .arg(p)
        .spawn()
        .map(|_| ())
}

#[cfg(all(not(windows), not(target_os = "macos")))]
fn reveal_with_system(p: &Path) -> std::io::Result<()> {
    let dir = if p.is_dir() {
        p
    } else {
        p.parent().unwrap_or(p)
    };
    std::process::Command::new("xdg-open")
        .arg(dir)
        .spawn()
        .map(|_| ())
}

/// reveal_local_path({ path }) -> ()
///
/// 在系统文件管理器中定位这个路径（文件会选中，目录直接打开）。
#[tauri::command]
pub async fn reveal_local_path(path: String) -> Result<(), AppError> {
    let p = Path::new(&path);
    if !p.exists() {
        return Err(AppError::new("FILE_NOT_FOUND", "文件不存在").with_detail(path));
    }
    reveal_with_system(p).map_err(|e| {
        AppError::new("FILE_REVEAL_FAILED", "打开所在目录失败").with_detail(e.to_string())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("wte_fs_{}_{}", std::process::id(), name));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn preview_text_file_returns_readonly_content() {
        let dir = tmp("text");
        let p = dir.join("hello.txt");
        std::fs::write(&p, "你好 WebToExe").unwrap();
        let r = preview_blocking(p.to_string_lossy().as_ref()).unwrap();
        assert_eq!(r.kind, "text");
        assert_eq!(r.ext, "txt");
        assert_eq!(r.text.as_deref(), Some("你好 WebToExe"));
        assert!(!r.truncated);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_binary_file_falls_back_to_other() {
        let dir = tmp("binary");
        let p = dir.join("app.bin");
        std::fs::write(&p, [0u8, 1, 2, 3, 4]).unwrap();
        let r = preview_blocking(p.to_string_lossy().as_ref()).unwrap();
        assert_eq!(r.kind, "other");
        assert!(r.text.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_large_text_is_truncated() {
        let dir = tmp("large");
        let p = dir.join("big.log");
        std::fs::write(&p, vec![b'a'; MAX_TEXT_BYTES as usize + 32]).unwrap();
        let r = preview_blocking(p.to_string_lossy().as_ref()).unwrap();
        assert_eq!(r.kind, "text");
        assert!(r.truncated);
        assert_eq!(r.text.as_ref().unwrap().len(), MAX_TEXT_BYTES as usize);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_missing_file_is_rejected() {
        let err = preview_blocking("D:/definitely/not/here.png").unwrap_err();
        assert_eq!(err.code, "FILE_NOT_FOUND");
    }
}
