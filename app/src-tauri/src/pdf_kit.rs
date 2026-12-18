//! 纯 Rust PDF 文本抽取（`lopdf`）——**不依赖 poppler / pdftotext**。
//!
//! 与 `office_kit.rs` 同属「摆脱外部运行时」批次：PDF 读取原先硬依赖 PATH 里的
//! `pdftotext`（poppler）。本模块用纯 Rust 库直接解析 PDF：按页解压内容流，
//! 结合字体 ToUnicode 映射还原文本，零外部进程。
//!
//! 边界：
//!   - 扫描版 PDF（整页是图片、无文字层）抽不出文本，返回空串由调用方提示 OCR；
//!   - 加密 PDF 直接报错（不做密码破解）；
//!   - 单页解析失败只跳过该页，不整本失败。

use crate::error::AppError;

/// 单页解压上限（防解压炸弹）：64 MB。
const MAX_PAGE_BYTES: usize = 64 * 1024 * 1024;

/// 抽取 PDF 全文（按页序拼接；无文字层返回空串）。
pub fn read_pdf(path: &str) -> Result<String, AppError> {
    let doc = lopdf::Document::load(path)
        .map_err(|e| AppError::new("PDF_LOAD", format!("PDF 打开失败：{e}")))?;
    if doc.is_encrypted() {
        return Err(AppError::new(
            "PDF_ENCRYPTED",
            "PDF 已加密，无法抽取文本；请先去掉密码后再试。",
        ));
    }
    let mut pages: Vec<u32> = doc.get_pages().keys().copied().collect();
    pages.sort_unstable();
    if pages.is_empty() {
        return Err(AppError::new("PDF_EMPTY", "PDF 没有页面"));
    }
    let mut out = String::new();
    for chunk in doc.extract_text_chunks_with_limit(&pages, MAX_PAGE_BYTES) {
        // 单页失败（损坏流 / 不支持的滤镜）跳过，继续后面的页
        let Ok(text) = chunk else { continue };
        if text.trim().is_empty() {
            continue;
        }
        out.push_str(&text);
        if !text.ends_with('\n') {
            out.push('\n');
        }
    }
    Ok(out)
}

/// IPC：纯 Rust 抽取 PDF 文本（无文字层返回空串）。
#[tauri::command]
pub fn pdf_read_text(path: String) -> Result<String, AppError> {
    read_pdf(&path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_path(name: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("wte-pdf-test-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join(name)
    }

    #[test]
    fn rejects_non_pdf_file() {
        let p = tmp_path("fake.pdf");
        std::fs::write(&p, b"this is not a pdf").unwrap();
        let err = read_pdf(p.to_str().unwrap()).unwrap_err();
        assert_eq!(err.to_string().contains("PDF"), true, "应给出 PDF 相关错误");
        let _ = std::fs::remove_dir_all(p.parent().unwrap());
    }

    #[test]
    fn missing_file_errors() {
        let p = tmp_path("nope.pdf");
        assert!(read_pdf(p.to_str().unwrap()).is_err());
        let _ = std::fs::remove_dir_all(p.parent().unwrap());
    }

    /// 人工回归：读取真实 PDF（放 `%TEMP%\wte-pdf-samples\sample.pdf`），样本不存在则跳过。
    /// 跑法：`cargo test pdf_kit::tests::read_external_pdf_sample -- --ignored --nocapture`
    #[test]
    #[ignore = "requires-local-ui: 需要真实 PDF 样本（%TEMP%/wte-pdf-samples/sample.pdf）"]
    fn read_external_pdf_sample() {
        let p = std::env::temp_dir()
            .join("wte-pdf-samples")
            .join("sample.pdf");
        if !p.exists() {
            return;
        }
        let text = read_pdf(p.to_str().unwrap()).expect("PDF 应可读");
        println!("PDF text bytes={} chars={}", text.len(), text.chars().count());
        println!("{}", text.chars().take(300).collect::<String>());
        assert!(!text.trim().is_empty(), "真实 PDF 应抽出文本");
        assert!(text.contains("第二段"), "中文应正确还原");
        assert!(text.contains("English"), "英文应还原");
    }
}
