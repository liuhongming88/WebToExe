//! 书籍 → Agent Skill 的本地文本抽取层（book-to-skill 技能的执行底座）。
//!
//! 目标：把一本 PDF / EPUB / DOCX / XLSX / PPTX / HTML / TXT / Markdown 拆成「可按需读取」的章节文件，
//! 让模型只读当前要处理的一章，而不是把整本书塞进上下文。
//!
//! 输出结构（默认写到书旁的 `.bookskill/<书名>/`）：
//! ```text
//! _source.txt           全文（UTF-8，供 grep / 局部回读）
//! chapters/ch01-xxx.txt 章节切片（模型按章节生成摘要）
//! ```
//!
//! 设计原则：
//! - 不新增依赖：EPUB/DOCX/XLSX/PPTX 用已有 `zip` 解包（XLSX/PPTX 走 `office_kit` 原生解析），HTML 用正则去标签；
//! - PDF 优先走纯 Rust `pdf_kit`（lopdf）原生抽取；抽不出（扫描版/失败）且本机恰有 `pdftotext` 时兜底，均无则给出 OCR 提示，不 panic；
//! - 全部按 UTF-8 字符边界截断，绝不 `String::truncate` 到半个汉字。

use crate::error::AppError;
use regex::Regex;
use serde::Serialize;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

/// 单本书解析出的文本上限（超出只保留前缀，并在 notes 里标注）
const MAX_TEXT_BYTES: usize = 32 * 1024 * 1024;
/// 归一化后单章最大字符数（防止一本书只有 1 个大章节时无限膨胀）
const MAX_CHAPTER_CHARS: usize = 60_000;
/// 章节数量上限（超出的内容并入最后一章）
const MAX_CHAPTERS: usize = 400;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ChapterInfo {
    pub index: usize,
    pub title: String,
    /// 章节文本的绝对路径（交给 read_file 读取）
    pub file: String,
    pub chars: usize,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BookExtractResult {
    pub title: String,
    /// pdf / epub / docx / html / text
    pub format: String,
    pub source: String,
    pub work_dir: String,
    pub total_chars: usize,
    pub chapters: Vec<ChapterInfo>,
    pub truncated: bool,
    pub notes: Vec<String>,
}

fn ext_of(path: &Path) -> String {
    path.extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn format_of(ext: &str) -> Option<&'static str> {
    match ext {
        "pdf" => Some("pdf"),
        "epub" => Some("epub"),
        "docx" => Some("docx"),
        "xlsx" => Some("xlsx"),
        "pptx" => Some("pptx"),
        "html" | "htm" | "xhtml" => Some("html"),
        "txt" | "md" | "markdown" | "rst" | "adoc" | "org" => Some("text"),
        _ => None,
    }
}

/// 去标签：保留段落/标题结构，丢掉脚本样式与实体。
fn strip_html(raw: &str) -> String {
    // Rust regex 不支持反向引用：script/style/noscript 各写一条
    let script = Regex::new(r"(?is)<script[^>]*>.*?</script>").unwrap();
    let style = Regex::new(r"(?is)<style[^>]*>.*?</style>").unwrap();
    let noscript = Regex::new(r"(?is)<noscript[^>]*>.*?</noscript>").unwrap();
    let comment = Regex::new(r"(?s)<!--.*?-->").unwrap();
    let heading = Regex::new(r"(?is)<h[1-6][^>]*>").unwrap();
    let block = Regex::new(r"(?i)</?(p|div|br|li|tr|section|article|h[1-6])[^>]*>").unwrap();
    let tag = Regex::new(r"(?s)<[^>]+>").unwrap();

    let s = script.replace_all(raw, " ");
    let s = style.replace_all(&s, " ");
    let s = noscript.replace_all(&s, " ");
    let s = comment.replace_all(&s, " ");
    let s = heading.replace_all(&s, "\n\n## ");
    let s = block.replace_all(&s, "\n");
    let s = tag.replace_all(&s, " ");
    let s = s
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'");
    normalize_blank_lines(&s)
}

fn normalize_blank_lines(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut blanks = 0usize;
    for line in s.lines() {
        let t = line.trim_end();
        if t.trim().is_empty() {
            blanks += 1;
            if blanks <= 1 {
                out.push('\n');
            }
        } else {
            blanks = 0;
            out.push_str(t);
            out.push('\n');
        }
    }
    out.trim().to_string()
}

/// 从 zip 容器里按条目拼接文本（EPUB 的 xhtml / DOCX 的 document.xml）。
fn read_zip_text(path: &Path, keep: impl Fn(&str) -> bool) -> Result<String, AppError> {
    let file =
        fs::File::open(path).map_err(|e| AppError::new("BOOK_OPEN", format!("打不开文件：{e}")))?;
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|e| AppError::new("BOOK_ZIP", format!("不是有效的压缩容器：{e}")))?;
    let mut names: Vec<String> = (0..zip.len())
        .filter_map(|i| zip.by_index(i).ok().map(|f| f.name().to_string()))
        .filter(|n| keep(n))
        .collect();
    names.sort();
    let mut out = String::new();
    for name in names {
        let Ok(mut f) = zip.by_name(&name) else {
            continue;
        };
        let mut buf = Vec::new();
        if f.read_to_end(&mut buf).is_ok() {
            let text = String::from_utf8_lossy(&buf);
            if name.to_ascii_lowercase().ends_with(".xml") {
                // DOCX：先按段落切行，再交给 HTML 去标签
                let text = text.replace("</w:p>", "\n").replace("<w:br/>", "\n");
                out.push_str(&strip_html(&text));
            } else {
                out.push_str(&strip_html(&text));
            }
            out.push_str("\n\n");
        }
    }
    Ok(out)
}

/// PDF：优先纯 Rust（`pdf_kit` / lopdf）原生抽取，零外部进程；
/// 抽不出（扫描版 / 原生失败）时，若本机恰好有 `pdftotext` 则兜底，否则提示 OCR。
fn load_pdf_text(path: &Path, notes: &mut Vec<String>) -> Result<String, AppError> {
    let native = crate::pdf_kit::read_pdf(path.to_string_lossy().as_ref());
    let native_err = match &native {
        Ok(t) if !t.trim().is_empty() => {
            notes.push("PDF 由纯 Rust（lopdf）原生抽取，不依赖 pdftotext。".to_string());
            return Ok(t.clone());
        }
        Ok(_) => None,
        Err(e) => Some(e.to_string()),
    };
    // 兜底：本机装了 poppler 时仍可用（可选加速/兼容），没有也不影响主路径。
    if let Ok(t) = read_pdf_text(path) {
        if !t.trim().is_empty() {
            notes.push("PDF 纯 Rust 未抽出文本，已回退本机 pdftotext。".to_string());
            return Ok(t);
        }
    }
    let mut msg = "PDF 未抽取到文本：可能是扫描版/图片型 PDF，需要 OCR 后再转换。".to_string();
    if let Some(e) = native_err {
        msg.push_str(&format!("（原生解析：{e}）"));
    }
    Err(AppError::new("BOOK_PDF_EMPTY", msg))
}

/// PDF：调用 poppler 的 pdftotext（-layout 保留版式）；不存在则返回可执行的安装提示。
fn read_pdf_text(path: &Path) -> Result<String, AppError> {
    let output = std::process::Command::new("pdftotext")
        .arg("-layout")
        .arg("-enc")
        .arg("UTF-8")
        .arg(path)
        .arg("-")
        .output();
    match output {
        Ok(o) if o.status.success() => Ok(String::from_utf8_lossy(&o.stdout).into_owned()),
        Ok(o) => Err(AppError::new(
            "BOOK_PDF",
            format!(
                "pdftotext 解析失败：{}",
                String::from_utf8_lossy(&o.stderr).trim()
            ),
        )),
        Err(_) => Err(AppError::new(
            "BOOK_PDF_TOOL",
            "未找到 pdftotext。请安装 poppler 并加入 PATH，或先把 PDF 转成 EPUB / TXT 再转换。",
        )),
    }
}

/// 二维表格 → 纯文本：每行一行，列用 ` | ` 分隔，首行作表头（`# ` 前缀）。
fn render_xlsx_text(rows: &[Vec<String>]) -> String {
    let mut out = String::new();
    for (i, row) in rows.iter().enumerate() {
        let cells: Vec<&str> = row.iter().map(|c| c.trim()).collect();
        if cells.iter().all(|c| c.is_empty()) {
            continue;
        }
        let line = cells.join(" | ");
        if i == 0 {
            out.push_str(&format!("# {line}\n"));
        } else {
            out.push_str(&format!("{line}\n"));
        }
    }
    out
}

/// 幻灯片文本 → 纯文本：每页一个二级标题 + 要点行。
fn render_pptx_text(slides: &[Vec<String>]) -> String {
    let mut out = String::new();
    for (i, slide) in slides.iter().enumerate() {
        out.push_str(&format!("## 第 {} 页\n", i + 1));
        for line in slide {
            let t = line.trim();
            if !t.is_empty() {
                out.push_str(&format!("- {t}\n"));
            }
        }
        out.push('\n');
    }
    out
}

fn load_text(path: &Path, format: &str) -> Result<(String, Vec<String>), AppError> {
    let mut notes = Vec::new();
    let raw = match format {
        "pdf" => load_pdf_text(path, &mut notes)?,
        "epub" => {
            let t = read_zip_text(path, |n| {
                let n = n.to_ascii_lowercase();
                (n.ends_with(".xhtml") || n.ends_with(".html") || n.ends_with(".htm"))
                    && !n.contains("nav.")
                    && !n.contains("toc.")
                    && !n.contains("cover.")
            })?;
            if t.trim().is_empty() {
                notes.push("EPUB 未解析出正文：可能是纯图片/固定版式电子书。".to_string());
            }
            t
        }
        "docx" => {
            let t = read_zip_text(path, |n| n == "word/document.xml")?;
            if t.trim().is_empty() {
                notes.push("DOCX 未解析出正文：文档可能只有图片。".to_string());
            }
            t
        }
        "xlsx" => {
            let t = render_xlsx_text(&crate::office_kit::read_xlsx(
                path.to_string_lossy().as_ref(),
            )?);
            if t.trim().is_empty() {
                notes.push("XLSX 未解析出数据：工作表可能为空。".to_string());
            }
            notes.push("XLSX 由纯库原生读取（zip + XML，不依赖 markitdown）。".to_string());
            t
        }
        "pptx" => {
            let t = render_pptx_text(&crate::office_kit::read_pptx(
                path.to_string_lossy().as_ref(),
            )?);
            if t.trim().is_empty() {
                notes.push("PPTX 未解析出文本：幻灯片可能只有图片。".to_string());
            }
            notes.push("PPTX 由纯库原生读取（zip + XML，不依赖 markitdown）。".to_string());
            t
        }
        "html" => {
            let bytes = fs::read(path)
                .map_err(|e| AppError::new("BOOK_OPEN", format!("读文件失败：{e}")))?;
            strip_html(&String::from_utf8_lossy(&bytes))
        }
        _ => {
            let bytes = fs::read(path)
                .map_err(|e| AppError::new("BOOK_OPEN", format!("读文件失败：{e}")))?;
            let text = String::from_utf8_lossy(&bytes).into_owned();
            if text.contains('\u{FFFD}') {
                notes.push(
                    "检测到非法 UTF-8 字节：非 UTF-8 文本可能显示为乱码，建议先转成 UTF-8。"
                        .to_string(),
                );
            }
            text
        }
    };
    let mut text = normalize_blank_lines(&raw);
    if text.len() > MAX_TEXT_BYTES {
        let mut cut = MAX_TEXT_BYTES;
        while cut > 0 && !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
        notes.push(format!(
            "正文超过 {} MB，已截断。",
            MAX_TEXT_BYTES / 1024 / 1024
        ));
    }
    Ok((text, notes))
}

fn heading_re() -> Regex {
    Regex::new(
        r"(?m)^(?:(?:#{1,3})\s+\S.*|第[一二三四五六七八九十百千0-9]+[章节篇部卷].*|(?:chapter|CHAPTER)\s+[0-9IVXLCivxlc]+.*)$",
    )
    .unwrap()
}

fn clean_title(line: &str) -> String {
    let t = line.trim().trim_start_matches('#').trim();
    let t: String = t.chars().take(80).collect();
    if t.is_empty() {
        "未命名章节".to_string()
    } else {
        t
    }
}

/// 章节切分（纯函数，便于单测）：优先按标题，退化为等长分块。
fn split_chapters(text: &str) -> Vec<(String, String)> {
    let re = heading_re();
    let mut out: Vec<(String, String)> = Vec::new();
    let mut title = String::from("正文");
    let mut body = String::new();

    for line in text.lines() {
        if re.is_match(line) {
            if !body.trim().is_empty() {
                out.push((title.clone(), body.clone()));
            }
            title = clean_title(line);
            body.clear();
        }
        body.push_str(line);
        body.push('\n');
    }
    if !body.trim().is_empty() {
        out.push((title, body));
    }

    if out.len() < 2 {
        return chunk_by_chars(text, MAX_CHAPTER_CHARS)
            .into_iter()
            .enumerate()
            .map(|(i, chunk)| (format!("Part {}", i + 1), chunk))
            .collect();
    }

    // 超大章节再切块，避免单文件过大
    let mut refined: Vec<(String, String)> = Vec::new();
    for (t, b) in out {
        if b.chars().count() <= MAX_CHAPTER_CHARS {
            refined.push((t, b));
            continue;
        }
        for (i, chunk) in chunk_by_chars(&b, MAX_CHAPTER_CHARS)
            .into_iter()
            .enumerate()
        {
            refined.push((format!("{t}（{}）", i + 1), chunk));
        }
    }
    // 章节上限：多出来的并入最后一章
    if refined.len() > MAX_CHAPTERS {
        let tail: String = refined.drain(MAX_CHAPTERS - 1..).map(|(_, b)| b).collect();
        refined.push(("其余内容".to_string(), tail));
    }
    refined
}

fn chunk_by_chars(text: &str, size: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut n = 0usize;
    for ch in text.chars() {
        cur.push(ch);
        n += 1;
        if n >= size {
            out.push(cur.clone());
            cur.clear();
            n = 0;
        }
    }
    if !cur.trim().is_empty() {
        out.push(cur);
    }
    out
}

fn slugify(s: &str, max: usize) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in s.chars() {
        if ch.is_alphanumeric() || ch == '_' {
            out.push(ch);
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    trimmed
        .chars()
        .take(max)
        .collect::<String>()
        .trim_matches('-')
        .to_string()
}

/// 书籍/文档 → 章节文件。`out_dir` 为空时写到书旁的 `.bookskill/<书名>/`。
#[tauri::command]
pub async fn book_extract(
    path: String,
    out_dir: Option<String>,
) -> Result<BookExtractResult, AppError> {
    let src = PathBuf::from(path.trim());
    if path.trim().is_empty() {
        return Err(AppError::new("BOOK_BAD_PATH", "path 不能为空"));
    }
    if !src.is_file() {
        return Err(AppError::new(
            "BOOK_NOT_FOUND",
            format!("文件不存在：{}", src.display()),
        ));
    }
    let ext = ext_of(&src);
    let format = format_of(&ext).ok_or_else(|| {
        AppError::new(
            "BOOK_UNSUPPORTED",
            format!("不支持的格式 .{ext}（支持 pdf / epub / docx / xlsx / pptx / html / txt / md / rst / adoc）"),
        )
    })?;

    let (text, mut notes) = load_text(&src, format)?;
    if text.trim().is_empty() {
        return Err(AppError::new(
            "BOOK_EMPTY",
            "未抽取到正文（可能是扫描版 PDF / 纯图片文档，需要 OCR）",
        ));
    }

    let stem = src.file_stem().and_then(|s| s.to_str()).unwrap_or("book");
    let title = stem.to_string();
    let work_dir = match out_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(d) => PathBuf::from(d),
        None => src
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join(".bookskill")
            .join(slugify(stem, 40)),
    };
    let chapters_dir = work_dir.join("chapters");
    fs::create_dir_all(&chapters_dir)
        .map_err(|e| AppError::new("BOOK_WRITE", format!("创建输出目录失败：{e}")))?;
    fs::write(work_dir.join("_source.txt"), &text)
        .map_err(|e| AppError::new("BOOK_WRITE", format!("写入全文失败：{e}")))?;

    let mut chapters = Vec::new();
    for (i, (chapter_title, body)) in split_chapters(&text).into_iter().enumerate() {
        let idx = i + 1;
        let slug = slugify(&chapter_title, 36);
        let name = if slug.is_empty() {
            format!("ch{idx:02}.txt")
        } else {
            format!("ch{idx:02}-{slug}.txt")
        };
        let file = chapters_dir.join(name);
        fs::write(&file, &body)
            .map_err(|e| AppError::new("BOOK_WRITE", format!("写入章节失败：{e}")))?;
        chapters.push(ChapterInfo {
            index: idx,
            title: chapter_title,
            file: file.to_string_lossy().into_owned(),
            chars: body.chars().count(),
        });
    }

    if format == "pdf" {
        notes.push("PDF 优先纯 Rust 抽取；扫描版需要 OCR 后才能转换。".to_string());
    }
    if chapters.is_empty() {
        notes.push("没有识别到章节，已按等长分块输出。".to_string());
    }

    Ok(BookExtractResult {
        title,
        format: format.to_string(),
        source: src.to_string_lossy().into_owned(),
        work_dir: work_dir.to_string_lossy().into_owned(),
        total_chars: text.chars().count(),
        truncated: notes.iter().any(|n| n.contains("已截断")),
        chapters,
        notes,
    })
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WriteTextResult {
    pub path: String,
    pub bytes: usize,
    pub created: bool,
    /// 命门文件被覆盖时的备份路径（`<file>.bak`）；普通写入为 None
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup: Option<String>,
    /// 落盘后该文件的 sha256（前端据此更新手上的版本，连续写同一文件无需重读）
    #[serde(default)]
    pub sha: String,
}

/// 知识通道专用：在项目根内写任意文本文件（SKILL.md / chapters / 索引三件套）。
/// `write_code` 只能写语言入口源码，写不了 Markdown，因此单独提供受根目录约束的写文件命令。
#[tauri::command]
pub async fn write_text_file(
    root: String,
    path: String,
    content: String,
    append: Option<bool>,
    // A 级命门守卫：本轮已 read_file 过的相对路径；None = 老调用方不启用
    read_paths: Option<Vec<String>>,
    // 并发写保护（CAS）：调用方读到的 sha256；None = 老调用方不校验。
    // 追加模式（append=true）不做 CAS——追加不改前文，不会冲掉别人的改动。
    expect_sha: Option<String>,
) -> Result<WriteTextResult, AppError> {
    use std::io::Write;
    let root_path = crate::security::validate_project_root(&root)?;
    let target = crate::security::normalize_inside(&root_path, &path)?;
    let existed = target.exists();
    let rel = path.replace('\\', "/");
    let rel = rel
        .trim_start_matches("./")
        .trim_start_matches('/')
        .to_string();
    // A 级守卫：命门文件（index.html / package.json / Cargo.toml / src/main.*）覆盖前必须读过
    let mut backup: Option<String> = None;
    if let Some(paths) = read_paths.as_ref() {
        let reads = super::write_guard::read_set(Some(paths));
        match super::write_guard::judge(&rel, existed, &reads) {
            super::write_guard::GuardVerdict::NeedsRead => {
                return Err(AppError::new(
                    "GUARDED_NEEDS_READ",
                    super::write_guard::needs_read_message(&rel),
                )
                .with_detail(format!("guarded={rel};missing_read=true")));
            }
            super::write_guard::GuardVerdict::AllowedWithBackup => {
                // 强制 .bak：write_text_file 原先没有备份能力，命门覆盖必须留底
                let bak = target.with_extension(format!(
                    "{}.bak",
                    target.extension().and_then(|e| e.to_str()).unwrap_or("txt")
                ));
                if fs::copy(&target, &bak).is_ok() {
                    backup = Some(bak.to_string_lossy().into_owned());
                }
                super::project::warn_guarded_overwrite_pub(
                    &rel,
                    backup.as_deref().unwrap_or("（备份失败）"),
                );
            }
            super::write_guard::GuardVerdict::Pass => {}
        }
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| AppError::new("BOOK_WRITE", format!("创建目录失败：{e}")))?;
    }
    let append = append.unwrap_or(false);
    // CAS：整份覆盖前比对「我读到的版本」与磁盘现状，过期就拒绝（追加模式放行）
    let sha_before = if append {
        None
    } else {
        super::revision::check(&target, &rel, expect_sha.as_deref())?;
        super::revision::sha_of_file(&target)
    };
    let mut f = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(append)
        .truncate(!append)
        .open(&target)
        .map_err(|e| AppError::new("BOOK_WRITE", format!("打开文件失败：{e}")))?;
    f.write_all(content.as_bytes())
        .map_err(|e| AppError::new("BOOK_WRITE", format!("写入失败：{e}")))?;
    if !append {
        super::revision::log_write(&root_path, "write_text", &rel, &sha_before, &target);
    }
    Ok(WriteTextResult {
        path: target.to_string_lossy().into_owned(),
        bytes: content.len(),
        created: !existed,
        backup,
        sha: super::revision::sha_of_file(&target).unwrap_or_default(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_html_keeps_structure_and_drops_script() {
        let s = strip_html(
            "<html><head><title>T</title><style>.a{}</style></head><body><h1>一</h1><p>甲&amp;乙</p><script>x()</script><p>丙</p></body></html>",
        );
        assert!(s.contains("## 一"));
        assert!(s.contains("甲&乙"));
        assert!(s.contains("丙"));
        assert!(!s.contains("x()"));
        assert!(!s.contains(".a{}"));
    }

    #[test]
    fn split_chapters_by_markdown_heading() {
        let text = "# 第一章 开始\n内容一\n\n# 第二章 继续\n内容二\n";
        let ch = split_chapters(text);
        assert_eq!(ch.len(), 2);
        assert_eq!(ch[0].0, "第一章 开始");
        assert_eq!(ch[1].0, "第二章 继续");
    }

    #[test]
    fn split_chapters_falls_back_to_chunks() {
        // 100k 字符 > MAX_CHAPTER_CHARS(60k) → 必须退化为等长分块
        let text = "无标题正文".repeat(20_000);
        let ch = split_chapters(&text);
        assert!(ch.len() >= 2);
        assert!(ch[0].0.starts_with("Part "));
    }

    #[test]
    fn slugify_is_filesystem_safe() {
        assert_eq!(slugify("第一章：开始/结束?", 40), "第一章-开始-结束");
        assert_eq!(slugify("...", 40), "");
    }

    #[test]
    fn xlsx_and_pptx_are_supported_formats() {
        assert_eq!(format_of("xlsx"), Some("xlsx"));
        assert_eq!(format_of("pptx"), Some("pptx"));
        // 大小写来自 ext_of 的 to_ascii_lowercase，这里直接验证小写入口
        assert_eq!(format_of("exe"), None);
    }

    #[test]
    fn render_xlsx_text_joins_cells_and_marks_header() {
        let rows = vec![
            vec!["姓名".to_string(), "分数".to_string()],
            vec!["张三".to_string(), "95".to_string()],
            vec![String::new(), String::new()],
        ];
        let text = render_xlsx_text(&rows);
        assert!(text.starts_with("# 姓名 | 分数"), "首行作表头");
        assert!(text.contains("张三 | 95"));
        assert_eq!(text.lines().count(), 2, "空行应丢弃");
    }

    #[test]
    fn render_pptx_text_one_heading_per_slide() {
        let slides = vec![
            vec!["封页".to_string(), "要点".to_string()],
            vec![String::new()],
        ];
        let text = render_pptx_text(&slides);
        assert!(text.contains("## 第 1 页"));
        assert!(text.contains("- 封页"));
        assert!(text.contains("## 第 2 页"));
        assert!(!text.contains("- \n"), "空文本不应产生要点行");
    }

    /// 人工回归：外部样本（WPS 生成）走完整 book_extract 文本装载链路。
    /// 样本不存在则跳过。
    #[test]
    #[ignore = "requires-local-ui: 需要 WPS 生成的外部样本"]
    fn load_text_reads_external_office_samples() {
        let dir = std::env::temp_dir().join("wte-office-external");
        let xlsx = dir.join("wps.xlsx");
        if xlsx.exists() {
            let (text, notes) = load_text(&xlsx, "xlsx").expect("xlsx 装载应成功");
            assert!(text.contains("城市 | 人口"), "表头应渲染为一行");
            assert!(text.contains("北京 | 2189"), "数据行应渲染");
            assert!(notes.iter().any(|n| n.contains("纯库原生读取")));
        }
        let pptx = dir.join("wps.pptx");
        if pptx.exists() {
            let (text, notes) = load_text(&pptx, "pptx").expect("pptx 装载应成功");
            assert!(text.contains("## 第 1 页"), "第 1 页标题");
            assert!(text.contains("WPS 标题页"), "段内 run 应拼接");
            assert!(text.contains("- 第一点"), "要点行");
            assert!(notes.iter().any(|n| n.contains("纯库原生读取")));
        }
        let pdf = std::env::temp_dir()
            .join("wte-pdf-samples")
            .join("sample.pdf");
        if pdf.exists() {
            let (text, notes) = load_text(&pdf, "pdf").expect("pdf 装载应成功");
            assert!(text.contains("第二段"), "PDF 中文应还原");
            assert!(
                notes.iter().any(|n| n.contains("纯 Rust（lopdf）")),
                "应走原生 PDF 路径"
            );
        }
    }
}
