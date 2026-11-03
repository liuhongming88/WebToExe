//! 剪贴板按需读取：用户点中栏「从剪贴板读取代码」按钮时读取一次系统剪贴板。
//!
//! 设计说明：后台高频轮询线程已移除（会产生无意义的失败日志刷屏），
//! 只保留手动兜底入口 `read_clipboard_code`。

use crate::error::AppError;
use clipboard_win::{formats, get_clipboard};
use serde::Serialize;
use std::time::Duration;

const MAX_BYTES: usize = 1024 * 1024;
/// 单次读取的重试次数：剪贴板常被其他程序短暂占用（OpenClipboard 失败），重试比直接跳过稳。
const READ_TRIES: usize = 3;
const READ_RETRY_DELAY: Duration = Duration::from_millis(120);

/// 手动读取剪贴板的结果（中栏「从剪贴板读取代码」按钮使用）
#[derive(Debug, Clone, Serialize)]
pub struct ClipboardRead {
    pub code: String,
    pub bytes: usize,
}

/// read_clipboard_code() -> { code, bytes }
///
/// 手动兜底入口：直接读取当前剪贴板并做宽松的代码识别。识别不到时报
/// `CLIPBOARD_NO_CODE`，由前端提示用户复制完整代码后再试。
#[tauri::command]
pub async fn read_clipboard_code() -> Result<ClipboardRead, AppError> {
    let text = read_text().map_err(|_| {
        AppError::new(
            "CLIPBOARD_READ_FAILED",
            "读取剪贴板失败（可能被其他程序占用，请稍后重试）",
        )
    })?;
    let code = extract(&text).ok_or_else(|| {
        AppError::new(
            "CLIPBOARD_NO_CODE",
            "剪贴板里没有识别到 C++ 代码（需包含 #include / int main，或超过 100 字符）",
        )
    })?;
    Ok(ClipboardRead {
        bytes: code.len(),
        code,
    })
}

/// `OpenClipboard` 会在其他程序短暂持有剪贴板时失败，重试几次再放弃。
fn read_text() -> Result<String, String> {
    let mut last = String::new();
    for i in 0..READ_TRIES {
        match get_clipboard(formats::Unicode) {
            Ok(t) => return Ok(t),
            Err(e) => {
                last = format!("{e:?}");
                if i + 1 < READ_TRIES {
                    std::thread::sleep(READ_RETRY_DELAY);
                }
            }
        }
    }
    Err(last)
}

/// 从剪贴板文本中提取代码：优先取 ``` 围栏内的内容，否则整段按代码判断。
fn extract(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_BYTES {
        return None;
    }

    // 有围栏就优先取围栏内容；不再强制要求语言标记是 cpp（AI 可能标成 text/plain 甚至写错）。
    // 一段回答里可能有多个围栏（讲解片段 + 最终代码），取最后一个像 C++ 的。
    if let Some(body) = fenced_code(trimmed) {
        return Some(body);
    }

    // 网页的「复制代码」按钮通常只复制裸代码，没有围栏。
    if looks_like_cpp(trimmed) {
        return Some(trimmed.to_string());
    }
    None
}

/// 扫描全部 ``` 围栏：先找严格像 C++ 的（#include / int main / std:: 等），
/// 再退到宽松规则（长度 > 100），都取最后一个，避免把讲解段落当代码。
fn fenced_code(text: &str) -> Option<String> {
    let mut strict: Option<String> = None;
    let mut loose: Option<String> = None;
    let mut cursor = 0;
    while let Some(pos) = text[cursor..].find("```") {
        let open = cursor + pos;
        let rest = &text[open + 3..];
        let Some(nl) = rest.find('\n') else { break };
        let body_start = open + 3 + nl + 1;
        let body_rest = &text[body_start..];
        let Some(end) = body_rest.find("```") else { break };
        let body = body_rest[..end].trim_end();
        if !body.is_empty() {
            if looks_like_cpp_strict(body) {
                strict = Some(body.to_string());
            } else if looks_like_cpp(body) {
                loose = Some(body.to_string());
            }
        }
        cursor = body_start + end + 3;
    }
    strict.or(loose)
}

/// 宽松识别：只要含 #include、int main，或文本足够长（>100 字符）就当作代码。
/// 太严格的规则会把「没有标准头文件」的 AI 代码挡在门外。
fn looks_like_cpp(s: &str) -> bool {
    s.contains("#include") || s.contains("int main") || s.chars().count() > 100
}

/// 围栏内选段用的严格规则：避免多段围栏时把长段散文捡回来。
fn looks_like_cpp_strict(s: &str) -> bool {
    s.contains("#include")
        || s.contains("int main")
        || s.contains("std::")
        || s.contains("using namespace")
        || s.contains("cout <<")
        || s.contains("printf(")
}
