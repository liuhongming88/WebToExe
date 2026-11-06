//! 项目相关命令。

use crate::error::AppError;
use crate::security;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Debug, Serialize)]
pub struct PickResult {
    pub path: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ValidateResult {
    pub ok: bool,
    pub entry_files: Vec<String>,
    pub errors: Vec<String>,
}

/// pick_project_dir() -> { path: string | null }
#[tauri::command]
pub async fn pick_project_dir(
    app: tauri::AppHandle,
) -> Result<PickResult, AppError> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app
        .dialog()
        .file()
        .blocking_pick_folder()
        .and_then(|p| p.into_path().ok());
    Ok(PickResult {
        path: picked.map(|p| p.to_string_lossy().to_string()),
    })
}

/// validate_cpp_project({ root }) -> { ok, entryFiles, errors }
///
/// 只校验目录本身可用（存在且是目录）。缺少 `src/` 或源文件不算失败：
/// 写入代码时 write_code 会自动创建 `src/main.cpp`，没必要把用户拦在门外。
#[tauri::command]
pub async fn validate_cpp_project(root: String) -> Result<ValidateResult, AppError> {
    let root = security::validate_project_root(&root)?;
    let sources = security::collect_sources(&root);
    Ok(ValidateResult {
        ok: true,
        entry_files: sources
            .iter()
            .map(|s| s.to_string_lossy().to_string())
            .collect(),
        errors: vec![],
    })
}

/// 大括号配平判定：跳过字符串字面量 / 字符 / 行注释 / 块注释后统计，
/// `{` 多于 `}` 即视为流式截断（代码不完整）。
fn braces_unbalanced(code: &str) -> bool {
    #[derive(PartialEq)]
    enum Mode {
        Normal,
        Str,
        Char,
        LineComment,
        BlockComment,
    }
    let mut mode = Mode::Normal;
    let mut depth: i64 = 0;
    let bytes: Vec<char> = code.chars().collect();
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        let next = bytes.get(i + 1).copied();
        match mode {
            Mode::Normal => match c {
                '"' => mode = Mode::Str,
                '\'' => mode = Mode::Char,
                '/' if next == Some('/') => mode = Mode::LineComment,
                '/' if next == Some('*') => {
                    mode = Mode::BlockComment;
                    i += 1;
                }
                '{' => depth += 1,
                '}' => depth -= 1,
                _ => {}
            },
            Mode::Str => match c {
                '\\' => i += 1,
                '"' => mode = Mode::Normal,
                _ => {}
            },
            Mode::Char => match c {
                '\\' => i += 1,
                '\'' => mode = Mode::Normal,
                _ => {}
            },
            Mode::LineComment => {
                if c == '\n' {
                    mode = Mode::Normal;
                }
            }
            Mode::BlockComment => {
                if c == '*' && next == Some('/') {
                    mode = Mode::Normal;
                    i += 1;
                }
            }
        }
        i += 1;
    }
    // 深度为负说明 } 多于 {（同样不完整，交给编译器报错即可，不算截断方向）
    depth > 0 || mode == Mode::BlockComment || mode == Mode::Str
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WrittenFile {
    pub path: String,
    pub bytes: usize,
}

/// Diff 增量结果：SEARCH/REPLACE 已在本地原文件上应用，前端据此做绿色高亮。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffApplied {
    /// 成功应用的补丁块数
    pub applied: usize,
    /// REPLACE 片段里的非空行（按 trim 后内容匹配，供预览区高亮）
    pub added_lines: Vec<String>,
    /// 应用补丁后的完整源码（预览区展示这份，而不是原始 Diff 文本）
    pub new_code: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteCodeResult {
    /// 主入口文件路径（标注了 filename=src/main.cpp 或默认 main.cpp）
    pub entry_path: String,
    /// 所有写入的文件（含 main.cpp）
    pub files: Vec<WrittenFile>,
    pub backup: Option<String>,
    /// 目标目录是平台自身源码（自举）：前端提示「前端热重载 / Rust 需重启」
    pub self_update: bool,
    /// Diff 增量结果；全量写入时为 None
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff: Option<DiffApplied>,
}

/// write_code({ root, code, language }) -> { entry_path, files, backup }
///
/// 支持多文件：代码块里 `// filename=src/xxx.cpp` 标注 → 按标注写入对应路径，
/// 多个 ```cpp 代码块可以各写一个文件。没有标注时，所有代码合并写入 src/main.cpp。
/// `language = "python"`（挂载 python.md 技能）时改为合并写入 src/main.py。
/// 路径限定：所有写入路径必须以 src/ 开头，且不允许 .. 或绝对路径穿越。
#[tauri::command]
pub async fn write_code(
    root: String,
    code: String,
    language: Option<String>,
) -> Result<WriteCodeResult, AppError> {
    if code.trim().is_empty() {
        return Err(AppError::new("WRITE_CODE_INVALID", "代码为空，未写入"));
    }
    if code.len() > 2 * 1024 * 1024 {
        return Err(AppError::new(
            "WRITE_CODE_INVALID",
            "代码超过 2 MiB，已拒绝写入",
        ));
    }
    let root = security::validate_project_root(&root)?;
    // 自举写入：目标就是平台自身源码目录时，不做任何特殊阻断（只回传标记给前端提示）
    let self_update = super::app::is_self_project(&root);
    let src = root.join("src");
    std::fs::create_dir_all(&src)
        .map_err(|e| AppError::new("WRITE_CODE_FAILED", "创建 src/ 目录失败").with_detail(e.to_string()))?;

    // --- Python 技能：不写 main.cpp，合并所有 python 代码块写入 src/main.py ---
    let is_python = match language.as_deref() {
        Some(l) => l.eq_ignore_ascii_case("python") || l.eq_ignore_ascii_case("py"),
        None => detect_python_fence(&code),
    };
    // --- H5 移动端技能（mobile_web）：合并 html 代码块写入 src/index.html ---
    let is_html = matches!(language.as_deref(), Some(l) if l.eq_ignore_ascii_case("html"));

    // --- Diff 增量：SEARCH/REPLACE 补丁直接在本地原文件上应用 ---
    if code.contains("<<<<<<< SEARCH") {
        // 默认补丁打在入口文件；AI 若在 Diff 前标注 // filename=src/xxx.cpp 则按标注定位
        let default_rel = if is_python {
            "src/main.py"
        } else if is_html {
            "src/index.html"
        } else {
            "src/main.cpp"
        };
        let rel = diff_filename(&code)
            .filter(|p| p.starts_with("src/") && !p.contains("..") && !p.contains('\\'))
            .unwrap_or_else(|| default_rel.to_string());
        let safe_rel = rel.strip_prefix("src/").unwrap_or(&rel);
        let target = src.join(safe_rel);
        if !target.is_file() {
            return Err(AppError::new(
                "DIFF_FALLBACK_FULL",
                format!("本地还没有 {rel}，无法应用补丁。请改为输出完整代码。"),
            ));
        }
        let bak_ext = target
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| format!("{e}.bak"))
            .unwrap_or_else(|| "bak".to_string());
        let original = tokio::fs::read_to_string(&target)
            .await
            .map_err(|e| AppError::new("DIFF_FAILED", "读取原文件失败").with_detail(e.to_string()))?;
        let patches = parse_search_replace(&code);
        if patches.is_empty() {
            return Err(AppError::new(
                "DIFF_FALLBACK_FULL",
                "未能解析出完整的 SEARCH/REPLACE 补丁。请改为输出完整代码。",
            ));
        }
        let (body, added_lines, failed) = apply_patches(&original, &patches);
        if !failed.is_empty() {
            return Err(AppError::new(
                "DIFF_FALLBACK_FULL",
                format!(
                    "补丁未命中本地文件（找不到 SEARCH 片段「{}」）。请改为输出完整代码。",
                    failed[0]
                ),
            ));
        }
        let bak = target.with_extension(bak_ext);
        let _ = tokio::fs::copy(&target, &bak).await;
        let backup = bak.is_file().then(|| bak.to_string_lossy().to_string());
        tokio::fs::write(&target, &body)
            .await
            .map_err(|e| AppError::new("DIFF_FAILED", "写入补丁结果失败").with_detail(e.to_string()))?;
        let bytes = body.len();
        return Ok(WriteCodeResult {
            entry_path: target.to_string_lossy().to_string(),
            files: vec![WrittenFile {
                path: target.to_string_lossy().to_string(),
                bytes,
            }],
            backup,
            self_update,
            diff: Some(DiffApplied {
                applied: patches.len(),
                added_lines,
                new_code: body,
            }),
        });
    }

    if is_html {
        let mut blocks = extract_fenced_blocks(&code, &["", "html", "htm"]);
        if blocks.is_empty() {
            // AI 误标成 ```cpp 等围栏时兜底提取
            blocks = extract_fenced_blocks(&code, &["", "cpp", "c++"]);
        }
        let body = if blocks.is_empty() {
            code.clone()
        } else {
            blocks.join("\n")
        };
        // 0. 去 BOM
        let body = body.strip_prefix('\u{feff}').unwrap_or(&body).to_string();
        if body.trim().is_empty() {
            return Err(AppError::new("WRITE_CODE_INVALID", "HTML 代码为空，未写入"));
        }
        // 1. 解包：AI 偶尔把整页 HTML 塞进 C++ 外壳（#include / int main / R"HTML(...)"），
        //    先抠出最内层的 <html>...</html>，丢弃外层 C++ 垃圾，避免把 C++ 当网页落盘
        let body = unwrap_html_from_cpp(&body);
        // 2. 清洗 AI 偶发混入的 HTTP 响应头（Content-Type / HTTP/1.1 状态行等）
        //    这些脏数据会干扰浏览器的编码判定，导致中文被 GBK 错误解码
        let body = strip_http_headers(&body);
        // 3. 强制 <meta charset="UTF-8"> 出现在 <head> 最前（防止浏览器用系统默认 GBK 解码）
        let body = ensure_charset_utf8(&body);
        // 4. 适配手机：AI 忘了 viewport 时自动补上；同时修掉 GBK 乱码运算符
        let body = ensure_viewport_meta(&fix_mojibake_symbols(&body));
        // 5. 完整性体检：AI 输出被截断时最常见的是 <script> 没闭合 ——
        //    页面 CSS 照常渲染（看起来 UI 正常），但 JS 永远不执行（按钮全失效）。
        //    这种半成品绝不落盘，直接打回让 AI 重写。
        if let Some(reason) = html_fatal_problem(&body) {
            return Err(AppError::new(
                "HTML_INCOMPLETE",
                format!(
                    "[ERROR] 生成的 HTML 不完整（{}），请重试。已拒绝写入半成品。",
                    reason
                ),
            ));
        }
        // 5. 注入 JS 错误浮层：打包后的 exe 在浏览器里运行，Console 无法回传平台，
        //    把报错直接画在页面上（红色横幅），排查「点了没反应」不用再靠猜。
        let body = inject_error_overlay(&body);

        // 诊断日志：写入前打印编码相关的自检信息（stderr，仅开发时可见）
        let has_cjk = body.chars().any(|c| matches!(c as u32, 0x4E00..=0x9FFF));
        eprintln!(
            "[BUILD] HTML 落盘诊断：代码字符数={}，包含中文字符={}",
            body.len(),
            if has_cjk { "是" } else { "否" }
        );

        let target = src.join("index.html");
        let mut backup: Option<String> = None;
        if target.is_file() {
            let bak = target.with_extension("html.bak");
            let _ = tokio::fs::copy(&target, &bak).await; // 备份失败不阻断主流程
            if bak.is_file() {
                backup = Some(bak.to_string_lossy().to_string());
            }
        }
        tokio::fs::write(&target, &body)
            .await
            .map_err(|e| {
                AppError::new("WRITE_CODE_FAILED", "写入 src/index.html 失败").with_detail(e.to_string())
            })?;
        return Ok(WriteCodeResult {
            entry_path: target.to_string_lossy().to_string(),
            files: vec![WrittenFile {
                path: target.to_string_lossy().to_string(),
                bytes: body.len(),
            }],
            backup,
            self_update,
            diff: None,
        });
    }

    if is_python {
        let mut blocks = extract_fenced_blocks(&code, &["", "python", "python3", "py"]);
        if blocks.is_empty() {
            // AI 误标成 ```cpp 等围栏时兜底提取
            blocks = extract_fenced_blocks(&code, &["", "cpp", "c++"]);
        }
        let body = if blocks.is_empty() {
            code.clone()
        } else {
            blocks.join("\n")
        };
        let body = body.strip_prefix('\u{feff}').unwrap_or(&body).to_string();
        if body.trim().is_empty() {
            return Err(AppError::new("WRITE_CODE_INVALID", "Python 代码为空，未写入"));
        }

        let target = src.join("main.py");
        let mut backup: Option<String> = None;
        if target.is_file() {
            let bak = target.with_extension("py.bak");
            let _ = tokio::fs::copy(&target, &bak).await; // 备份失败不阻断主流程
            if bak.is_file() {
                backup = Some(bak.to_string_lossy().to_string());
            }
        }
        tokio::fs::write(&target, &body)
            .await
            .map_err(|e| AppError::new("WRITE_CODE_FAILED", "写入 src/main.py 失败").with_detail(e.to_string()))?;
        return Ok(WriteCodeResult {
            entry_path: target.to_string_lossy().to_string(),
            files: vec![WrittenFile {
                path: target.to_string_lossy().to_string(),
                bytes: body.len(),
            }],
            backup,
            self_update,
            diff: None,
        });
    }

    // --- 拆代码块 ---
    let blocks = extract_fenced_blocks(&code, &["", "cpp", "c++"]);
    let mut files: BTreeMap<String, String> = BTreeMap::new();

    if blocks.is_empty() {
        // 没有围栏：整段代码作为 main.cpp 写入
        files.insert("src/main.cpp".to_string(), code.clone());
    } else {
        for (i, block) in blocks.iter().enumerate() {
            let (filename, body) = split_filename_annotation(block);
            let path = filename.unwrap_or_else(|| format!("src/main_{}.cpp", i + 1));
            // 规范化：去掉 ./，补 src/ 前缀
            let normalized = normalize_path(&path);
            files.entry(normalized).or_default().push_str(&body);
        }
    }

    // 至少要有 main.cpp 入口
    if !files.iter().any(|(k, _)| looks_like_main(k)) {
        // 如果只有一个文件且没标注 main，默认把最可能包含 int main() 的那个当入口
        if files.len() == 1 {
            let (_, body) = files.iter().next().unwrap();
            if body.contains("int main") {
                // 就它了
            } else {
                // 单文件但没 main，保持现状；构建阶段 g++ 会报错，让 AI 修
            }
        }
    }

    // --- 所有文件统一做 .cpp 括号配平（.h 不校验，声明可能不配平） ---
    for (path, body) in &files {
        if is_cpp_source(path) && braces_unbalanced(body) {
            return Err(AppError::new(
                "CODE_TRUNCATED",
                format!(
                    "文件 {} 疑似被截断（{{ 与 }} 不配平），已拒绝写入。请等待网页输出完整代码后重试",
                    path
                ),
            ));
        }
    }

    // --- 路径安全校验 ---
    for (rel_path, _) in &files {
        let p = Path::new(rel_path);
        if p.is_absolute() || rel_path.contains("..") || rel_path.contains('\\') {
            return Err(AppError::new(
                "WRITE_CODE_INVALID",
                format!("文件路径不安全：{}", rel_path),
            ));
        }
        let full = src.join(p.strip_prefix("src/").unwrap_or(p));
        let canonical = dunce::canonicalize(&src).ok();
        if let Some(canonical_root) = canonical {
            if let Ok(full_canonical) = dunce::canonicalize(&full) {
                if !full_canonical.starts_with(&canonical_root) {
                    return Err(AppError::new(
                        "WRITE_CODE_INVALID",
                        format!("文件路径逃逸 src/：{}", rel_path),
                    ));
                }
            }
        }
    }

    // --- 写入 + 备份旧 main.cpp ---
    let mut backup: Option<String> = None;
    let mut written: Vec<WrittenFile> = Vec::new();
    let mut entry_path = src.join("main.cpp");

    // 落盘前的「代码安检机」：
    //   1) 拦非 Windows 头文件（Linux/macOS 专属库在 MinGW 下必然编译失败）
    //   2) 剔除 ANSI 转义符（Windows 控制台不解析，只会打印成「←[2J」）
    //   3) 控制台程序强制注入 SetConsoleOutputCP，AI 忘写平台帮它写
    for (rel_path, body) in files.iter_mut() {
        if is_cpp_source(rel_path) {
            if let Some(hdr) = detect_linux_only(body) {
                return Err(AppError::new(
                    "LINUX_ONLY_CODE",
                    format!(
                        "[ERROR] 检测到 Linux/macOS 专属库 {}，请在 Windows 环境下重新生成。",
                        hdr
                    ),
                )
                .with_detail(format!(
                    "{} 中引用了 {}；Windows/MinGW 不提供该头文件。请改用标准 C++ 或 <windows.h>。",
                    rel_path, hdr
                )));
            }
            // 2) 剔除 ANSI 转义符（Windows 控制台不解析，只会打印成「←[2J」）
            // 3) 修复全角/乱码运算符（梅/÷ → /、脳/× → *、鈭?/− → -）
            // 4) 静态乱码拦截：源码里残留典型 GBK 乱码时拒绝落盘，避免运行后满屏「鎵嬫満」
            // 5) 控制台程序强制注入 SetConsoleOutputCP，AI 忘写平台帮它写
            let repaired = fix_mojibake_symbols(&strip_ansi_escapes(body));
            if let Some(where_) = cpp_mojibake_problem(&repaired) {
                return Err(AppError::new(
                    "CODE_MOJIBAKE",
                    format!(
                        "[ERROR] C++ 源码出现编码乱码（{}），已拒绝写入。请用 UTF-8 重新输出中文文案。",
                        where_
                    ),
                )
                .with_detail(format!(
                    "{} 中存在编码错乱的中文字符，编译运行后控制台必然显示乱码。请重新生成，不要复用这段文本。",
                    rel_path
                )));
            }
            *body = ensure_console_utf8(&repaired);
        }
    }

    for (rel_path, body) in &files {
        let safe_inside = rel_path.strip_prefix("src/").unwrap_or(rel_path);
        let target = src.join(safe_inside);
        if let Some(parent) = target.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| AppError::new("WRITE_CODE_FAILED", "创建子目录失败").with_detail(e.to_string()))?;
        }
        // 备份：只有 main.cpp 存在且是覆盖写才备份（多文件拆分时不做全量备份）
        if backup.is_none() && target.file_name().and_then(|f| f.to_str()) == Some("main.cpp") && target.is_file() {
            let bak = target.with_extension("cpp.bak");
            let _ = tokio::fs::copy(&target, &bak).await; // 备份失败不阻断主流程
            if bak.is_file() {
                backup = Some(bak.to_string_lossy().to_string());
            }
            entry_path = target.clone();
        }
        // 如果标注的文件就是 src/main.cpp，也更新 entry_path
        if rel_path == "src/main.cpp" {
            entry_path = target.clone();
        }
        let body = body.strip_prefix('\u{feff}').unwrap_or(body);
        tokio::fs::write(&target, body)
            .await
            .map_err(|e| AppError::new("WRITE_CODE_FAILED", "写入文件失败").with_detail(e.to_string()))?;
        written.push(WrittenFile {
            path: target.to_string_lossy().to_string(),
            bytes: body.len(),
        });
    }

    // 如果没有显式 main.cpp 但有其他 .cpp 文件，把第一个 .cpp 当入口
    if !files.contains_key("src/main.cpp") {
        if let Some(first_cpp) = written.first() {
            entry_path = PathBuf::from(first_cpp.path.clone());
        }
    }

    Ok(WriteCodeResult {
        entry_path: entry_path.to_string_lossy().to_string(),
        files: written,
        backup,
        self_update,
        diff: None,
    })
}

// ---------- Diff 补丁工具 ----------

/// Diff 块前 10 行内的 `// filename=src/xxx.cpp` 标注（可选）。
fn diff_filename(code: &str) -> Option<String> {
    code.lines().take(10).find_map(|line| {
        let t = line.trim();
        let rest = t.strip_prefix("//")?.trim();
        rest.strip_prefix("filename=")
            .map(|s| s.trim().to_string())
    })
}

/// 解析 `<<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE` 块（可连续多块）。
fn parse_search_replace(text: &str) -> Vec<(String, String)> {
    const OPEN: &str = "<<<<<<< SEARCH";
    const SEP: &str = "=======";
    const CLOSE: &str = ">>>>>>> REPLACE";
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find(OPEN) {
        let after = &rest[start + OPEN.len()..];
        let after = after.trim_start_matches(['\r', '\n']);
        let Some(sep_at) = after.find(SEP) else { break };
        let search = &after[..sep_at];
        let body = &after[sep_at + SEP.len()..];
        let body = body.trim_start_matches(['\r', '\n']);
        let Some(close_at) = body.find(CLOSE) else { break };
        let replace = &body[..close_at];
        let search = search.trim_end_matches(|c| c == '\r' || c == '\n');
        let replace = replace.trim_end_matches(|c| c == '\r' || c == '\n');
        if !search.trim().is_empty() {
            out.push((search.to_string(), replace.to_string()));
        }
        rest = &body[close_at + CLOSE.len()..];
    }
    out
}

/// 在原文里定位 SEARCH 片段：先精确匹配，失败后按「逐行 trim 后内容」匹配，
/// 容忍 AI 输出时多/少缩进、行尾空格与 CRLF 差异。
/// 归一化命中时返回原文首行缩进，应用补丁时据此把 REPLACE 重新缩进。
fn find_snippet(haystack: &str, needle: &str) -> Option<(usize, usize, String)> {
    if let Some(pos) = haystack.find(needle) {
        return Some((pos, pos + needle.len(), String::new()));
    }
    let needle_lines: Vec<&str> = needle
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect();
    if needle_lines.is_empty() {
        return None;
    }
    // (起始字节, 结束字节（不含换行）, trim 后的行内容, 行首缩进)
    let mut lines: Vec<(usize, usize, String, String)> = Vec::new();
    let mut offset = 0usize;
    for line in haystack.split_inclusive('\n') {
        let text = line.trim_end_matches(['\r', '\n']);
        let indent: String = text.chars().take_while(|c| c.is_whitespace()).collect();
        lines.push((offset, offset + text.len(), text.trim().to_string(), indent));
        offset += line.len();
    }
    for i in 0..lines.len() {
        if lines[i].2.is_empty() {
            continue;
        }
        if lines[i].2 != needle_lines[0] {
            continue;
        }
        let mut ok = true;
        let mut matched = 0usize;
        let mut last_end = lines[i].1;
        for j in i..lines.len() {
            if lines[j].2.is_empty() {
                continue;
            }
            if matched >= needle_lines.len() {
                break;
            }
            if lines[j].2 != needle_lines[matched] {
                ok = false;
                break;
            }
            matched += 1;
            last_end = lines[j].1;
        }
        if ok && matched == needle_lines.len() {
            return Some((lines[i].0, last_end, lines[i].3.clone()));
        }
    }
    None
}

/// 把 REPLACE 片段按原文缩进重新排布（仅归一化匹配时使用）。
fn reindent(replace: &str, indent: &str) -> String {
    if indent.is_empty() {
        return replace.to_string();
    }
    replace
        .lines()
        .map(|l| {
            if l.trim().is_empty() {
                String::new()
            } else {
                format!("{indent}{}", l.trim_start())
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 依次应用补丁，返回 (新全文, REPLACE 非空行, 未命中的 SEARCH 首行)。
fn apply_patches(original: &str, patches: &[(String, String)]) -> (String, Vec<String>, Vec<String>) {
    let mut body = original.to_string();
    let mut added_lines: Vec<String> = Vec::new();
    let mut failed: Vec<String> = Vec::new();
    for (search, replace) in patches {
        match find_snippet(&body, search) {
            Some((start, end, indent)) => {
                let repl = reindent(replace, &indent);
                body.replace_range(start..end, &repl);
                for line in replace.lines() {
                    let t = line.trim();
                    if !t.is_empty() {
                        added_lines.push(t.to_string());
                    }
                }
            }
            None => {
                let head: String = search
                    .lines()
                    .next()
                    .unwrap_or("")
                    .trim()
                    .chars()
                    .take(80)
                    .collect();
                failed.push(head);
            }
        }
    }
    (body, added_lines, failed)
}

// ---------- 多文件解析工具 ----------

/// 从原始文本里提取围栏代码块。
/// `python = false` 时只认 ```cpp / ```c++ / 裸围栏；`python = true` 时只认
/// 提取围栏代码块：tags 为可接受的围栏标签（"" 表示裸围栏，匹配不区分大小写）。
fn extract_fenced_blocks(text: &str, tags: &[&str]) -> Vec<String> {
    let mut blocks = Vec::new();
    let mut lines = text.lines();
    let mut current: Option<String> = None;
    while let Some(line) = lines.next() {
        let trimmed = line.trim();
        let is_fence = trimmed.starts_with("```");
        match current.as_mut() {
            None if is_fence => {
                let after = trimmed.trim_start_matches('`').trim();
                let accepted = tags.iter().any(|t| after.eq_ignore_ascii_case(t));
                if accepted {
                    current = Some(String::new());
                }
            }
            Some(buf) if is_fence => {
                if !buf.trim().is_empty() {
                    blocks.push(std::mem::take(buf));
                }
                current = None;
            }
            Some(buf) => {
                if !buf.is_empty() || !line.is_empty() {
                    buf.push_str(line);
                    buf.push('\n');
                }
            }
            _ => {}
        }
    }
    if let Some(buf) = current {
        if !buf.trim().is_empty() {
            blocks.push(buf);
        }
    }
    blocks
}

/// 控制台程序强制 UTF-8：
///   1) 确保源码里有 `#include <windows.h>`
///   2) 在 `int main()` 函数体第一行注入 `SetConsoleOutputCP(65001);`
///
/// AI 生成的 Windows 控制台程序经常忘记设置代码页，导致中文字面量在 GBK 控制台下
/// 变成「鎵嬫満鎵撳湴榧」这种乱码。这里不依赖 AI 是否照做，落盘前统一补上。
/// GUI 程序（WinMain / CreateWindow）没有控制台，跳过以免干扰。
fn ensure_console_utf8(code: &str) -> String {
    if code.contains("SetConsoleOutputCP") || code.contains("chcp 65001") {
        return code.to_string();
    }
    let lower = code.to_ascii_lowercase();
    if lower.contains("winmain") || lower.contains("createwindow") {
        return code.to_string();
    }

    let mut src = add_windows_include(code);

    // 在 int main 的函数体开头注入（多文件时只有含 main 的那个文件会被改）
    let lower = src.to_ascii_lowercase();
    let Some(main_pos) = lower.find("int main") else {
        return src;
    };
    let Some(brace_rel) = src[main_pos..].find('{') else {
        return src;
    };
    let brace = main_pos + brace_rel;
    src.insert_str(
        brace + 1,
        "\n    SetConsoleOutputCP(65001); // WebToExe 自动注入：控制台按 UTF-8 输出\n    SetConsoleCP(65001);        // WebToExe 自动注入：控制台按 UTF-8 读入\n",
    );
    src
}

/// C++ 源码中典型的 GBK 乱码特征。
///
/// 这些组合几乎只可能来自编码错乱（把 UTF-8 中文按 GBK 解码后再写回源码），
/// 正常中文文案不会自然出现；命中即拒绝落盘，交给 AI 重新输出。
const CPP_MOJIBAKE_FEATURES: [&str; 11] = [
    "锟斤拷", "烫烫烫", "屯屯屯", "锘匡", "鎵", "绠€", "闅惧害", "鍒囨崲", "閫€鍑", "鈭?",
    "\u{FFFD}",
];

/// 扫描 C++ 源码中的乱码特征，命中时返回带行号的描述（行号方便 AI 精准定位）。
fn cpp_mojibake_problem(code: &str) -> Option<String> {
    for seq in CPP_MOJIBAKE_FEATURES {
        if let Some(line) = code.lines().position(|l| l.contains(seq)) {
            return Some(format!("第 {} 行出现乱码「{}」", line + 1, seq));
        }
    }
    None
}

/// 检测 Linux / macOS 专属头文件。
/// 返回第一个命中的头文件（如 `<unistd.h>`），未命中返回 None。
/// MinGW 不提供这些头文件，带着它们编译必然失败，所以落盘前直接拦截。
fn detect_linux_only(code: &str) -> Option<String> {
    const BANNED: [&str; 8] = [
        "<unistd.h>",
        "<sys/select.h>",
        "<sys/wait.h>",
        "<sys/mman.h>",
        "<pthread.h>",
        "<arpa/inet.h>",
        "<netdb.h>",
        "<termios.h>",
    ];
    let lower = code.to_ascii_lowercase();
    for hdr in BANNED {
        if lower.contains(hdr) {
            return Some(hdr.to_string());
        }
    }
    // 泛化的 <sys/xxx.h>（stat.h 除外：MinGW 提供，且大量标准代码在用）
    let mut rest = lower.as_str();
    while let Some(pos) = rest.find("<sys/") {
        let tail = &rest[pos..];
        let end = tail.find('>').map(|i| i + 1).unwrap_or(tail.len());
        let hdr = &tail[..end];
        if !hdr.starts_with("<sys/stat.h>") && hdr.ends_with(".h>") {
            return Some(hdr.to_string());
        }
        rest = &rest[pos + 4..];
        if rest.is_empty() {
            break;
        }
    }
    None
}

/// 剔除源码里的 ANSI 转义序列（`\033[2J`、`\x1b[H`、`\e[1;32m` 以及真实 ESC 字节形式）。
/// Windows 控制台不解析这些序列，只会把「←[2J」原样打印成乱码文字。
fn strip_ansi_escapes(code: &str) -> String {
    let bytes = code.as_bytes();
    let mut out = String::with_capacity(code.len());
    let mut i = 0usize;
    while i < bytes.len() {
        // 源码里的文本形式：\033[、\x1b[、\e[
        let text_form = if bytes[i] == b'\\' {
            if code[i..].starts_with("\\033[") {
                Some(i + 5)
            } else if code[i..].starts_with("\\x1b[") {
                Some(i + 5)
            } else if code[i..].starts_with("\\e[") {
                Some(i + 3)
            } else {
                None
            }
        } else {
            None
        };
        // 真实 ESC 字节形式：0x1B 0x5B
        let real_form = if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            Some(i + 2)
        } else {
            None
        };
        if let Some(mut j) = text_form.or(real_form) {
            // 跳过参数字节（数字 / ; / ? 等），直到遇到终止字母
            while j < bytes.len() {
                let b = bytes[j];
                if b.is_ascii_alphabetic() {
                    j += 1;
                    break;
                }
                if !(b.is_ascii_digit() || matches!(b, b';' | b'?' | b'<' | b'=' | b'>' | b'!')) {
                    break;
                }
                j += 1;
            }
            i = j;
            continue;
        }
        let ch = code[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// 补 `#include <windows.h>`：已有则不动；存在 winsock2.h 时插在它下一行（Windows 要求 winsock2 先包含）。
fn add_windows_include(code: &str) -> String {
    let lower = code.to_ascii_lowercase();
    if lower.contains("#include <windows.h>") || lower.contains("#include<windows.h>") {
        return code.to_string();
    }
    if let Some(p) = lower.find("#include <winsock2.h>") {
        let end = code[p..].find('\n').map(|i| p + i + 1).unwrap_or(code.len());
        return format!("{}#include <windows.h>\n{}", &code[..end], &code[end..]);
    }
    format!("#include <windows.h>\n{}", code)
}

/// 确保 H5 页面带 viewport（手机适配）：缺失时插到 <head> 之后，无 <head> 则插到最前。
fn ensure_viewport_meta(html: &str) -> String {
    const VIEWPORT: &str = r#"<meta name="viewport" content="width=device-width, initial-scale=1.0">"#;
    if html.to_ascii_lowercase().contains("name=\"viewport\"") {
        return html.to_string();
    }
    let lower = html.to_ascii_lowercase();
    if let Some(pos) = lower.find("<head>") {
        let at = pos + "<head>".len();
        return format!("{}\n    {}", &html[..at], VIEWPORT) + &html[at..];
    }
    format!("{}\n{}", VIEWPORT, html)
}

/// 抠出被 C++ 外壳包住的 HTML。
///
/// 网页 AI 偶尔会输出 `#include <iostream>` + `int main()` + `R"HTML(<html>...</html>)"`，
/// 或把整页 HTML 塞进 `std::cout`。这里从文档开头（`<!doctype` / `<html` / `<body`）
/// 截到最后一个 `</html>`，丢弃外层所有 C++ 垃圾；找不到边界时保持原样，
/// 交给后续完整性体检打回重写。
fn unwrap_html_from_cpp(code: &str) -> String {
    let lower = code.to_ascii_lowercase();
    let has_cpp_shell = [
        "#include",
        "int main",
        "std::",
        "using namespace",
        "cout",
        "cin",
        "r\"",
    ]
    .iter()
    .any(|m| lower.contains(m));
    if !has_cpp_shell {
        return code.to_string();
    }
    // 文档真正的起点：取 <!doctype / <html / <body 中最早出现的一个
    let candidates = [
        lower.find("<!doctype"),
        lower.find("<html"),
        lower.find("<body"),
    ];
    let start = candidates.iter().filter_map(|p| *p).min();
    let Some(start) = start else {
        return code.to_string();
    };
    match lower.rfind("</html>") {
        Some(end) if end > start => code[start..end + "</html>".len()].trim().to_string(),
        _ => code[start..].trim().to_string(),
    }
}

/// 修复被 GBK 错误解码的运算符符号（HTML 与 C++ 源码通用）。
///
/// 映射：`梅`/`÷` → `/`，`脳`/`×` → `*`，`鈭?`/`−` → `-`。
/// `梅` 只有在左右都不是汉字时才替换，避免误伤「梅花」这类正常文案。
///
/// UTF-8 的 ÷ (C3 B7)、× (C3 97) 若被按 GBK 解码，会变成汉字「梅」「脳」；
/// U+2212 减号（E2 88 92）则会变成「鈭?」。计算器/数学逻辑因此算错。
///
/// 「梅」只在**不与汉字相邻**时才替换 —— 这样既能修好 `6 梅 3` 这种运算符，
/// 又不会破坏正常文本里的「梅花」。
fn fix_mojibake_symbols(html: &str) -> String {
    fn is_cjk(c: char) -> bool {
        matches!(c as u32, 0x3400..=0x4DBF | 0x4E00..=0x9FFF)
    }
    // 先处理两字符组合的乱码（鈭 + ? / 鈭 + 替换符）
    let pre: String = html.replace("鈭?", "-").replace("鈭\u{FFFD}", "-");
    let chars: Vec<char> = pre.chars().collect();
    let mut out = String::with_capacity(pre.len());
    for (i, &c) in chars.iter().enumerate() {
        let prev_cjk = i > 0 && is_cjk(chars[i - 1]);
        let next_cjk = i + 1 < chars.len() && is_cjk(chars[i + 1]);
        let mapped = match c {
            '梅' if !prev_cjk && !next_cjk => Some('/'),
            '脳' => Some('*'),
            '÷' => Some('/'),
            '×' => Some('*'),
            '−' => Some('-'),
            _ => None,
        };
        out.push(mapped.unwrap_or(c));
    }
    out
}

/// 网页完整性体检：返回 Some(原因) 表示必须拒绝落盘。
///
/// AI 流式输出被截断时，最典型的症状就是 `<script>` 没有闭合：
/// CSS 在 <head> 里照样生效（看起来 UI 完全正常），但末尾的 JS 永远不会执行，
/// 表现为「按钮点了没反应」。这种半成品会直接进产物中心，必须拦在落盘前。
fn html_fatal_problem(html: &str) -> Option<&'static str> {
    let lower = html.to_ascii_lowercase();
    // 必须是一整页 HTML：缺 <html>/<body>/<!DOCTYPE 说明抓到的可能是 C++ 残片或纯文本
    if lower.find("<html").is_none()
        && lower.find("<!doctype").is_none()
        && lower.find("<body").is_none()
    {
        return Some("未检测到 HTML 文档结构（缺少 <html>/<body>）");
    }
    // 结束标签是完整性的硬指标：没有 </html> 就是流式输出被截断
    if lower.find("</html>").is_none() {
        return Some("缺少 </html> 结束标签（输出被截断）");
    }
    let script_open = lower.matches("<script").count();
    let script_close = lower.matches("</script>").count();
    if script_open > script_close {
        return Some("存在未闭合的 <script> 标签（输出被截断，JS 不会执行）");
    }
    let style_open = lower.matches("<style").count();
    let style_close = lower.matches("</style>").count();
    if style_open > style_close {
        return Some("存在未闭合的 <style> 标签（输出被截断）");
    }
    let trimmed = html.trim_end();
    if trimmed.is_empty() {
        return Some("页面内容为空");
    }
    if !trimmed.ends_with('>') {
        return Some("代码在标签中途结束（输出被截断）");
    }
    None
}

/// 注入「JS 错误浮层」：把 window.onerror / unhandledrejection / 资源加载失败
/// 直接画成页面顶部的红色横幅。
///
/// 打包后的桌面程序是在系统浏览器（Edge/Chrome）里跑的独立进程，
/// Console 日志没法回传平台左侧面板；画在页面上是唯一能让用户直接看到报错的方式。
fn inject_error_overlay(html: &str) -> String {
    const MARK: &str = "__wte_err_overlay";
    if html.contains(MARK) {
        return html.to_string();
    }
    const SNIPPET: &str = r##"<script>
/* WebToExe 注入 · JS 错误浮层：打包后的程序在独立浏览器里运行，报错无法回传平台 */
(function () {
  if (window.__wte_err_overlay) return;
  window.__wte_err_overlay = 1;
  function show(kind, msg, extra) {
    try {
      var bar = document.getElementById('__wte_err_bar');
      if (!bar) {
        bar = document.createElement('div');
        bar.id = '__wte_err_bar';
        bar.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:2147483647;background:#c92a2a;color:#fff;font:13px/1.5 "Segoe UI",system-ui,sans-serif;padding:10px 14px;white-space:pre-wrap;box-shadow:0 2px 8px rgba(0,0,0,.45)';
        (document.body || document.documentElement).appendChild(bar);
      }
      bar.textContent = '[' + kind + '] ' + msg + (extra ? '\n' + extra : '') + '\n（WebToExe 调试提示，可发送控制台报错以定位问题）';
      document.title = '⚠️ ' + kind;
    } catch (e) {}
  }
  window.addEventListener('error', function (e) {
    if (e && e.target && e.target.tagName === 'SCRIPT') {
      show('脚本加载失败', e.target.src || '内联脚本'); return;
    }
    show('JS 错误', (e && e.message) || 'unknown', e && e.filename ? e.filename + ':' + e.lineno + ':' + e.colno : '');
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    var r = e && e.reason;
    show('Promise 未处理', (r && r.message) || String(r));
  });
})();
</script>"##;
    let lower = html.to_ascii_lowercase();
    if let Some(p) = lower.rfind("</body>") {
        return format!("{}{}{}", &html[..p], SNIPPET, &html[p..]);
    }
    if let Some(p) = lower.rfind("</html>") {
        return format!("{}{}{}", &html[..p], SNIPPET, &html[p..]);
    }
    format!("{}{}", html, SNIPPET)
}

/// 浏览器在 `file:///` 协议下，若 HTML 没有显式 charset 会用系统默认编码（中文 Windows 为 GBK），
/// 导致中文字符被错误解码为乱码。此函数：
///   - 已存在 charset 时，确保值为 UTF-8 且位于 <head> 最前
///   - 完全缺失时，直接注入到 <head> 之后；无 <head> 则插到 HTML 最前
fn ensure_charset_utf8(html: &str) -> String {
    const CHARSET: &str = "<meta charset=\"UTF-8\">";

    // 只在 <meta ...> 标签内部查找 charset —— 绝不动 <script> 里的 "charset="。
    // AI 写的 JS 里常见 document.charset="gbk"、charset="xxx" 这类字符串，
    // 旧实现全局搜索 charset= 并替换，会直接把脚本内容改坏（UI 正常、JS 全废）。
    if let Some(meta) = find_charset_meta(html) {
        let val = meta.value.to_ascii_lowercase();
        if val.contains("utf-8") || val == "utf8" {
            return move_charset_to_head_front(html);
        }
        // 不是 UTF-8：整段 <meta> 替换成标准写法，再挪到 <head> 最前
        let mut replaced = String::with_capacity(html.len());
        replaced.push_str(&html[..meta.tag_start]);
        replaced.push_str(CHARSET);
        replaced.push_str(&html[meta.tag_end..]);
        return move_charset_to_head_front(&replaced);
    }

    let lower = html.to_ascii_lowercase();

    // 2. 没有 charset：注入到 <head> 之后
    if let Some(head_pos) = lower.find("<head>") {
        let head_end = head_pos + "<head>".len();
        return format!("{}\n    {}", &html[..head_end], CHARSET) + &html[head_end..];
    }

    // 3. 连 <head> 都没有：插到最前（DOCTYPE 之后）
    if let Some(doctype_pos) = lower.find("<!doctype") {
        if let Some(gt) = html[doctype_pos..].find('>') {
            let after = doctype_pos + gt + 1;
            return format!("{}\n{}", &html[..after], CHARSET) + &html[after..];
        }
    }
    format!("{}\n{}", CHARSET, html)
}

/// 一个带 charset 属性的 <meta> 标签位置与取值
struct CharsetMeta {
    tag_start: usize,
    tag_end: usize,
    value: String,
}

/// 扫描第一个包含 charset= 的 <meta> 标签（不进入 <script>/<style> 内容）
fn find_charset_meta(html: &str) -> Option<CharsetMeta> {
    let lower = html.to_ascii_lowercase();
    let mut idx = 0usize;
    while let Some(rel) = lower[idx..].find("<meta") {
        let tag_start = idx + rel;
        let Some(gt_rel) = html[tag_start..].find('>') else {
            break;
        };
        let tag_end = tag_start + gt_rel + 1;
        let slice_lower = &lower[tag_start..tag_end];
        if let Some(cs_rel) = slice_lower.find("charset=") {
            let val_start = tag_start + cs_rel + "charset=".len();
            let (quote, content_start) = match html.as_bytes().get(val_start) {
                Some(b'"') => (Some(b'"'), val_start + 1),
                Some(b'\'') => (Some(b'\''), val_start + 1),
                _ => (None, val_start),
            };
            let content_end = match quote {
                Some(q) => find_byte(html.as_bytes(), q, content_start)
                    .map(|p| p.min(tag_end))
                    .unwrap_or(tag_end),
                None => {
                    let bytes = html.as_bytes();
                    let mut p = content_start;
                    while p < tag_end
                        && !matches!(bytes[p], b' ' | b'>' | b'\t' | b'\n' | b'/' | b'?')
                    {
                        p += 1;
                    }
                    p
                }
            };
            if content_end >= content_start && content_end <= html.len() {
                return Some(CharsetMeta {
                    tag_start,
                    tag_end,
                    value: html[content_start..content_end].to_string(),
                });
            }
        }
        idx = tag_end;
    }
    None
}

fn find_byte(haystack: &[u8], target: u8, from: usize) -> Option<usize> {
    haystack[from..].iter().position(|&b| b == target).map(|p| from + p)
}

/// 把已存在的 <meta charset="..."> 挪到 <head> 标签之后的最前面。
/// 浏览器要求 charset 声明尽量靠前才会在解析前生效。
fn move_charset_to_head_front(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let head_tag = "<head>";
    let head_pos = match lower.find(head_tag) {
        Some(p) => p + head_tag.len(),
        None => return html.to_string(),
    };

    // 找第一个 charset meta：简单策略，从 head_tag 之后开始找 <meta ... charset=
    // 因为 <meta 标签自闭合，一直扫到 > 为止（需要处理自闭合 />）
    let bytes = html.as_bytes();
    let search_from = head_pos;
    // 先找 <meta 出现的位置
    let mut meta_start = None;
    let mut idx = search_from;
    while idx < bytes.len().saturating_sub(5) {
        if &lower.as_bytes()[idx..idx + 5] == b"<meta" {
            // 从这里找 >
            if let Some(gt) = find_byte(bytes, b'>', idx) {
                let meta_text = &html[idx..=gt];
                let meta_lower = &lower[idx..=gt];
                if meta_lower.contains("charset=") {
                    meta_start = Some((idx, gt + 1, meta_text.to_string()));
                    break;
                }
                idx = gt + 1;
                continue;
            }
        }
        idx += 1;
    }

    let Some((start, end, meta_text)) = meta_start else {
        return html.to_string();
    };

    // 从原位置删掉，插到 <head> 之后
    let removed = format!("{}{}", &html[..start], &html[end..]);
    format!("{}\n    {}{}", &html[..head_pos], meta_text, &removed[head_pos..])
}

/// 清洗 AI 偶发混入的 HTTP 响应头：
/// AI 有时会把 HTTP/1.1 状态行、Content-Type、Content-Length 等头部当代码输出。
/// 判定：开头 15 行内出现 HTTP/1.x 状态行或 2+ 个标准 HTTP 头部行，后跟空行，再后跟 HTML/代码。
fn strip_http_headers(text: &str) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let mut header_lines = 0usize;
    let mut has_status_line = false;
    let mut cut_at: Option<usize> = None; // 空行位置

    let mut i = 0;
    while i < lines.len() && i < 15 {
        let trimmed = lines[i].trim();
        if trimmed.is_empty() {
            // 空行：头部段结束。只要出现过任何 HTTP 头部行或状态行，后面又跟着 HTML/代码 → 清洗
            if header_lines >= 1 || has_status_line {
                cut_at = Some(i);
                break;
            }
            // 还没见过头部 → 空行不算脏数据，继续看后面
            break;
        }
        // HTTP 状态行：HTTP/x.y 数字
        if trimmed.len() >= 8
            && trimmed[..5].eq_ignore_ascii_case("HTTP/")
        {
            // 简单验证：HTTP/1.1 200 OK
            let rest = &trimmed[5..];
            if let Some(space) = rest.find(' ') {
                let version = &rest[..space];
                let status_code = &rest[space + 1..];
                let valid_version = version.contains('.') && version.chars().all(|c| c.is_ascii_digit() || c == '.');
                let valid_code = status_code.chars().take(3).all(|c| c.is_ascii_digit());
                if valid_version && valid_code {
                    has_status_line = true;
                    i += 1;
                    continue;
                }
            }
        }
        // HTTP 头部行：Key: Value
        // Key = token（字母开头，后接字母/数字/连字符）
        if let Some(colon) = trimmed.find(':') {
            let key = &trimmed[..colon];
            let val = &trimmed[colon + 1..];
            let key_ok = !key.is_empty()
                && key.chars().next().map_or(false, |c| c.is_ascii_alphabetic())
                && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
            let val_ok = !val.trim().is_empty();
            if key_ok && val_ok {
                header_lines += 1;
                i += 1;
                continue;
            }
        }
        // 不是头部行也不是空行 → 结束
        break;
    }

    let Some(empty_line) = cut_at else {
        return text.to_string();
    };

    // 确认空行之后是代码/HTML：跳过多余空行
    let mut j = empty_line + 1;
    while j < lines.len() && lines[j].trim().is_empty() {
        j += 1;
    }
    if j >= lines.len() {
        return text.to_string();
    }
    let next = lines[j].trim();
    if next.starts_with('<') || next.starts_with("<!") || next.starts_with("<?") {
        lines[j..].join("\n")
    } else {
        text.to_string()
    }
}

/// 未显式传 language 时的兜底：文本里出现 ```python / ```py 围栏即视为 Python。
fn detect_python_fence(text: &str) -> bool {
    text.lines().any(|line| {
        let trimmed = line.trim();
        if !trimmed.starts_with("```") {
            return false;
        }
        let tag = trimmed.trim_start_matches('`').trim().to_ascii_lowercase();
        tag == "python" || tag == "python3" || tag == "py"
    })
}

/// 从代码块的前 N 行里找 `// filename=xxx.cpp` 标注；
/// 找到就移除那一行，返回 (filename, 剩余代码)
fn split_filename_annotation(block: &str) -> (Option<String>, String) {
    let lines: Vec<&str> = block.lines().collect();
    for (i, line) in lines.iter().enumerate() {
        let stripped = line.trim();
        if stripped.is_empty() {
            continue;
        }
        // 只在文件开头几行（前 5 行）匹配，之后的注释不作为文件名
        if i > 5 {
            break;
        }
        // 支持: // filename=xxx.cpp  // file=xxx.cpp  // srcfile=xxx.cpp
        let patterns = ["// filename=", "// file=", "// srcfile="];
        if let Some(rest) = patterns.iter().find_map(|p| stripped.strip_prefix(p)) {
            let filename = rest.trim().trim_end_matches(|c| c == '`' || c == '"' || c == '\'').to_string();
            let remaining_lines: Vec<&str> = lines.iter().skip(i + 1).copied().collect();
            let body = remaining_lines.join("\n");
            return (Some(filename), body);
        }
        // 第一行不是空行也不是注释 → 没有标注
        if !stripped.starts_with("//") {
            break;
        }
    }
    (None, block.to_string())
}

fn normalize_path(raw: &str) -> String {
    let mut s = raw.trim().replace('\\', "/");
    if s.starts_with("./") {
        s = s[2..].to_string();
    }
    if !s.starts_with("src/") {
        s = format!("src/{}", s.trim_start_matches('/'));
    }
    s
}

fn is_cpp_source(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".cpp")
        || lower.ends_with(".c++")
        || lower.ends_with(".cc")
        || lower.ends_with(".cxx")
        || lower.ends_with(".ipp")
}

fn looks_like_main(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.contains("main") && is_cpp_source(path)
}

// ---------- 模块一：上下文记忆（读取 src/ 源码 + 编译成功快照） ----------

/// 单次注入 AI 的历史源码上限：超过后按文件顺序截断，避免提示词无限膨胀
const MAX_CONTEXT_BYTES: usize = 512 * 1024;
const MAX_CONTEXT_FILES: usize = 32;
/// history.json 最多保留的快照数量
const HISTORY_MAX_ENTRIES: usize = 20;

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SourceFile {
    /// 相对项目根路径，如 src/main.cpp
    pub path: String,
    pub code: String,
    pub bytes: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceBundle {
    pub files: Vec<SourceFile>,
    pub total_bytes: usize,
    /// 源码总量超过上限，已按文件顺序截断
    pub truncated: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HistoryFile {
    pub path: String,
    pub code: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: String,
    pub label: String,
    pub ts: u64,
    /// 快照来源项目根：只允许回滚到同一项目
    pub root: String,
    pub files: Vec<HistoryFile>,
    pub total_bytes: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryMeta {
    pub id: String,
    pub label: String,
    pub ts: u64,
    pub root: String,
    pub total_bytes: usize,
    pub file_count: usize,
}

impl HistoryEntry {
    fn meta(&self) -> HistoryMeta {
        HistoryMeta {
            id: self.id.clone(),
            label: self.label.clone(),
            ts: self.ts,
            root: self.root.clone(),
            total_bytes: self.total_bytes,
            file_count: self.files.len(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    pub files: Vec<WrittenFile>,
    pub entry_path: String,
}

fn is_source_ext(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|x| x.to_str()).map(|x| x.to_ascii_lowercase()).as_deref(),
        Some("cpp") | Some("cc") | Some("cxx") | Some("c++") | Some("h") | Some("hpp")
            | Some("hh") | Some("hxx") | Some("py") | Some("pyw")
    )
}

/// 递归读取 `<root>/src/` 下的所有 C++ 源码（含头文件），返回项目内相对路径
fn read_source_files(root: &Path) -> Vec<SourceFile> {
    let src = root.join("src");
    if !src.is_dir() {
        return Vec::new();
    }
    let mut out: Vec<SourceFile> = walkdir::WalkDir::new(&src)
        .follow_links(false)
        .into_iter()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_file() && is_source_ext(e.path()))
        .filter_map(|e| {
            let code = std::fs::read_to_string(e.path()).ok()?;
            let path = e
                .path()
                .strip_prefix(root)
                .unwrap_or(e.path())
                .to_string_lossy()
                .replace('\\', "/");
            Some(SourceFile {
                path,
                bytes: code.len(),
                code,
            })
        })
        .collect();
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

fn history_path() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("history.json")
}

fn load_history() -> Vec<HistoryEntry> {
    std::fs::read_to_string(history_path())
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_history(entries: &[HistoryEntry]) -> Result<(), AppError> {
    let path = history_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    let raw = serde_json::to_string_pretty(entries)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(&path, raw).map_err(|e| AppError::internal().with_detail(e.to_string()))
}

/// 路径比较用的归一化：统一分隔符、大小写与结尾斜杠
fn normalize_for_compare(p: &str) -> String {
    p.trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// read_project_sources({ root }) -> { files, totalBytes, truncated }
///
/// 供 agent.ts 在每次发送需求前读取项目历史代码，包装进「系统指令 + 旧代码 + 新需求」。
#[tauri::command]
pub async fn read_project_sources(root: String) -> Result<SourceBundle, AppError> {
    let root = security::validate_project_root(&root)?;
    let all = read_source_files(&root);
    let mut files: Vec<SourceFile> = Vec::new();
    let mut total = 0usize;
    let mut truncated = false;
    for mut f in all {
        if files.len() >= MAX_CONTEXT_FILES {
            truncated = true;
            break;
        }
        let remain = MAX_CONTEXT_BYTES.saturating_sub(total);
        if f.code.len() > remain {
            // 按字符边界截断，避免破坏 UTF-8
            let cut = f
                .code
                .char_indices()
                .find(|(i, _)| *i >= remain)
                .map(|(i, _)| i)
                .unwrap_or(f.code.len());
            f.code.truncate(cut);
            f.bytes = f.code.len();
            truncated = true;
        }
        total += f.bytes;
        files.push(f);
        if truncated {
            break;
        }
    }
    Ok(SourceBundle {
        files,
        total_bytes: total,
        truncated,
    })
}

// ---------- 模块一：Project RAG ----------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalyzedFile {
    /// 相对项目根路径，如 src/main.cpp
    pub path: String,
    pub bytes: usize,
    /// 提取到的函数/类签名（去掉函数体，只留声明行）
    pub signatures: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalyzeResult {
    pub files: Vec<AnalyzedFile>,
    pub total_bytes: usize,
}

/// 从单份源码里提取核心签名：class/struct 声明 + 函数定义行（不含控制流语句）。
fn extract_signatures(code: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in code.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with("//") || t.starts_with('#') {
            continue;
        }
        // class / struct / enum 声明
        if (t.starts_with("class ") || t.starts_with("struct ") || t.starts_with("enum "))
            && !t.contains(';')
        {
            out.push(t.trim_end_matches('{').trim().to_string());
            continue;
        }
        // 函数定义行：含 ( 且以 { 或空结尾，不含 = ; 开头不是控制关键字
        if !t.contains('(') || t.contains(';') || t.contains('=') {
            continue;
        }
        let head = t.split('(').next().unwrap_or("").trim();
        let first = head.split_whitespace().next().unwrap_or("");
        if matches!(
            first,
            "if" | "for" | "while" | "switch" | "catch" | "return" | "sizeof" | "else" | "do"
        ) || first.is_empty()
            || head.starts_with("return")
        {
            continue;
        }
        // 看起来像函数：括号配对，且 '(' 前的最后一个 token 是标识符（可含 ::）
        let name = head
            .split_whitespace()
            .last()
            .unwrap_or("")
            .trim_matches(|c: char| c == '*' || c == '&');
        if name.is_empty()
            || !name
                .chars()
                .all(|c| c.is_alphanumeric() || c == '_' || c == ':' || c == '~')
        {
            continue;
        }
        out.push(t.trim_end_matches('{').trim().to_string());
        if out.len() >= 40 {
            break; // 单文件签名上限，防止巨型文件撑爆 Prompt
        }
    }
    out
}

/// analyze_project({ root }) -> { files: [{path, bytes, signatures}], totalBytes }
///
/// Project RAG 第一步：递归 src/ 提取目录树 + 函数/类签名，供主脑决定需要修改哪些文件。
#[tauri::command]
pub async fn analyze_project(root: String) -> Result<AnalyzeResult, AppError> {
    let root = security::validate_project_root(&root)?;
    let all = read_source_files(&root);
    let total_bytes = all.iter().map(|f| f.bytes).sum();
    let files = all
        .into_iter()
        .map(|f| AnalyzedFile {
            signatures: extract_signatures(&f.code),
            path: f.path,
            bytes: f.bytes,
        })
        .collect();
    Ok(AnalyzeResult { files, total_bytes })
}

/// read_project_files({ root, paths }) -> { files, totalBytes, truncated }
///
/// Project RAG 第二步：只读取主脑点名要修改的文件，避免全量塞入 Prompt。
#[tauri::command]
pub async fn read_project_files(root: String, paths: Vec<String>) -> Result<SourceBundle, AppError> {
    let root = security::validate_project_root(&root)?;
    let wanted: std::collections::BTreeSet<String> = paths
        .into_iter()
        .map(|p| p.trim().replace('\\', "/").trim_start_matches("./").to_string())
        .filter(|p| !p.is_empty() && !p.contains(".."))
        .collect();
    let all = read_source_files(&root);
    let mut files: Vec<SourceFile> = Vec::new();
    let mut total = 0usize;
    let mut truncated = false;
    for mut f in all.into_iter().filter(|f| wanted.contains(&f.path)) {
        if files.len() >= MAX_CONTEXT_FILES {
            truncated = true;
            break;
        }
        let remain = MAX_CONTEXT_BYTES.saturating_sub(total);
        if f.code.len() > remain {
            let cut = f
                .code
                .char_indices()
                .find(|(i, _)| *i >= remain)
                .map(|(i, _)| i)
                .unwrap_or(f.code.len());
            f.code.truncate(cut);
            f.bytes = f.code.len();
            truncated = true;
        }
        total += f.bytes;
        files.push(f);
        if truncated {
            break;
        }
    }
    Ok(SourceBundle {
        files,
        total_bytes: total,
        truncated,
    })
}

/// save_code_history({ root, label }) -> 快照元信息
///
/// 编译/运行全部通过后调用，把当前 src/ 全量源码写入 `%APPDATA%/WebToExe/history.json`。
#[tauri::command]
pub async fn save_code_history(root: String, label: String) -> Result<HistoryMeta, AppError> {
    let root_path = security::validate_project_root(&root)?;
    let files = read_source_files(&root_path);
    if files.is_empty() {
        return Err(AppError::new(
            "HISTORY_EMPTY",
            "项目中没有可保存的源码，未生成历史版本",
        ));
    }
    let total_bytes = files.iter().map(|f| f.bytes).sum();
    let entry = HistoryEntry {
        id: uuid::Uuid::new_v4().simple().to_string(),
        label: {
            let l = label.trim();
            if l.is_empty() { "未命名".to_string() } else { l.to_string() }
        },
        ts: now_ms(),
        root: dunce::simplified(&root_path).to_string_lossy().to_string(),
        files: files.into_iter().map(|f| HistoryFile { path: f.path, code: f.code }).collect(),
        total_bytes,
    };
    let mut all = load_history();
    all.push(entry.clone());
    if all.len() > HISTORY_MAX_ENTRIES {
        all.drain(0..all.len() - HISTORY_MAX_ENTRIES);
    }
    save_history(&all)?;
    Ok(entry.meta())
}

/// list_code_history({ root? }) -> 快照元信息列表（新→旧）
#[tauri::command]
pub async fn list_code_history(root: Option<String>) -> Result<Vec<HistoryMeta>, AppError> {
    let root_key = root
        .as_deref()
        .map(normalize_for_compare)
        .filter(|r| !r.is_empty());
    let mut list: Vec<HistoryMeta> = load_history()
        .into_iter()
        .filter(|e| match &root_key {
            Some(r) => normalize_for_compare(&e.root) == *r,
            None => true,
        })
        .map(|e| e.meta())
        .collect();
    list.sort_by(|a, b| b.ts.cmp(&a.ts));
    Ok(list)
}

/// get_code_history({ id }) -> 含完整源码的快照
#[tauri::command]
pub async fn get_code_history(id: String) -> Result<HistoryEntry, AppError> {
    load_history()
        .into_iter()
        .find(|e| e.id == id)
        .ok_or_else(|| AppError::new("HISTORY_NOT_FOUND", "历史版本不存在或已被清理"))
}

/// restore_code_history({ root, id }) -> { files, entryPath }
///
/// 把快照源码写回 `<root>/src/`，并删除快照之外的源码文件，避免回滚后残留旧入口。
#[tauri::command]
pub async fn restore_code_history(root: String, id: String) -> Result<RestoreResult, AppError> {
    let root_path = security::validate_project_root(&root)?;
    let entry = load_history()
        .into_iter()
        .find(|e| e.id == id)
        .ok_or_else(|| AppError::new("HISTORY_NOT_FOUND", "历史版本不存在或已被清理"))?;
    if normalize_for_compare(&entry.root) != normalize_for_compare(&root) {
        return Err(AppError::new(
            "HISTORY_ROOT_MISMATCH",
            "该历史版本属于另一个项目目录，不能回滚到当前项目",
        ));
    }
    let src = root_path.join("src");
    std::fs::create_dir_all(&src)
        .map_err(|e| AppError::new("WRITE_CODE_FAILED", "创建 src/ 目录失败").with_detail(e.to_string()))?;

    for f in &entry.files {
        let p = Path::new(&f.path);
        if !f.path.starts_with("src/") || p.is_absolute() || f.path.contains("..") || f.path.contains('\\') {
            return Err(AppError::new(
                "HISTORY_INVALID",
                format!("历史版本文件路径不安全：{}", f.path),
            ));
        }
    }

    let keep: HashSet<&str> = entry.files.iter().map(|f| f.path.as_str()).collect();
    for existing in read_source_files(&root_path) {
        if !keep.contains(existing.path.as_str()) {
            let _ = std::fs::remove_file(root_path.join(&existing.path));
        }
    }

    let mut written = Vec::new();
    for f in &entry.files {
        let target = root_path.join(&f.path);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| AppError::new("WRITE_CODE_FAILED", "创建子目录失败").with_detail(e.to_string()))?;
        }
        std::fs::write(&target, &f.code)
            .map_err(|e| AppError::new("WRITE_CODE_FAILED", "写入回滚文件失败").with_detail(e.to_string()))?;
        written.push(WrittenFile {
            path: target.to_string_lossy().to_string(),
            bytes: f.code.len(),
        });
    }

    let entry_path = entry
        .files
        .iter()
        .find(|f| f.path == "src/main.cpp")
        .or_else(|| entry.files.first())
        .map(|f| root_path.join(&f.path).to_string_lossy().to_string())
        .unwrap_or_else(|| src.join("main.cpp").to_string_lossy().to_string());

    Ok(RestoreResult {
        files: written,
        entry_path,
    })
}

/// 项目根目录（供前端展示）。已移除：前端直接用 store.root，
/// 不再走 Rust 端二次校验路径（前端 pick_project_dir 已做过校验）。

/// get_recent_projects() -> RecentProject[]（新→旧，最多 10 条）
#[tauri::command]
pub async fn get_recent_projects() -> Vec<crate::workspace::RecentProject> {
    crate::workspace::recent_projects()
}

/// record_project_open({ path, skill, note })
///
/// 打开/切回项目、构建成功时更新工作区记忆；note 为空时保留旧状态。
#[tauri::command]
pub async fn record_project_open(
    path: String,
    skill: String,
    note: String,
) -> Result<(), AppError> {
    crate::workspace::record_open(&path, &skill, &note)
}

#[cfg(test)]
mod tests {
    use super::braces_unbalanced;

    /// 完整代码：字符串/字符/注释里的括号不参与计数，正常配平。
    #[test]
    fn balanced_code_passes() {
        let ok = r#"
#include <iostream>
int main() {
    // 注释里有一个孤括号 {
    std::string s = "字符串里的 } 也忽略";
    char c = '{';
    /* 块注释 { { { */
    std::cout << s << c;
    return 0;
}
"#;
        assert!(!braces_unbalanced(ok));
    }

    /// 流式截断：只抓到函数开头就被切断。
    #[test]
    fn truncated_code_rejected() {
        let cut = "int main() {\n    char board[15][15];\n    for (int i = 0;";
        assert!(braces_unbalanced(cut));
    }

    /// 截断点在字符串或块注释中间时同样判定为不完整。
    #[test]
    fn truncated_inside_string_or_comment_rejected() {
        assert!(braces_unbalanced("int main() { std::string s = \"abc"));
        assert!(braces_unbalanced("int main() { /* 未闭合注释"));
    }

    /// } 多于 { 不算截断方向：交给编译器报语法错，不拦截写入。
    #[test]
    fn extra_closing_brace_not_truncation() {
        assert!(!braces_unbalanced("int main() { } }"));
    }

    /// RAG 签名提取：抓到 class 与函数定义行，跳过控制流与语句。
    #[test]
    fn extract_signatures_finds_classes_and_functions() {
        let code = r#"
#include <iostream>
class SnakeGame {
public:
    void run();
private:
    int score;
};
void drawBoard(int n) {
    std::cout << n;
}
int main() {
    for (int i = 0; i < 3; i++) {
        drawBoard(i);
    }
    return 0;
}
"#;
        let sigs = super::extract_signatures(code);
        assert!(sigs.iter().any(|s| s.starts_with("class SnakeGame")), "{sigs:?}");
        assert!(sigs.iter().any(|s| s.contains("drawBoard")), "{sigs:?}");
        assert!(sigs.iter().any(|s| s.contains("main")), "{sigs:?}");
        // 控制流行不能被当成函数签名
        assert!(!sigs.iter().any(|s| s.starts_with("for")), "{sigs:?}");
    }

    /// Python 技能：只提取 ```python / ```py 围栏，不会把 ```cpp 混进来。
    #[test]
    fn python_blocks_only_match_python_fences() {
        let text = "这是代码：\n```python\nprint(1)\n```\n附带说明\n";
        let blocks = super::extract_fenced_blocks(text, &["", "python", "python3", "py"]);
        assert_eq!(blocks.len(), 1);
        assert!(blocks[0].contains("print(1)"), "{blocks:?}");
        let cpp = "```cpp\nint main(){}\n```";
        assert!(super::extract_fenced_blocks(cpp, &["", "python", "python3", "py"]).is_empty());
    }

    /// 未显式传 language 时，靠围栏标签兜底识别 Python。
    #[test]
    fn python_fence_detected_without_language() {
        assert!(super::detect_python_fence("```python\nprint(1)\n```"));
        assert!(super::detect_python_fence("```py\nprint(1)\n```"));
        assert!(!super::detect_python_fence("```cpp\nint main(){}\n```"));
    }

    /// Diff：解析 SEARCH/REPLACE 并在原文上精确替换。
    #[test]
    fn diff_parse_and_apply() {
        let original = "#include <iostream>\nint main() {\n    std::cout << \"hi\";\n    return 0;\n}\n";
        let diff = "<<<<<<< SEARCH\n    std::cout << \"hi\";\n=======\n    std::cout << \"hello\" << std::endl;\n>>>>>>> REPLACE\n";
        let patches = super::parse_search_replace(diff);
        assert_eq!(patches.len(), 1);
        let (body, added, failed) = super::apply_patches(original, &patches);
        assert!(failed.is_empty(), "{failed:?}");
        assert!(body.contains("hello"));
        assert!(added.iter().any(|l| l.contains("hello")));
    }

    /// Diff：缩进不一致时按逐行 trim 归一化命中，并保留原文缩进。
    #[test]
    fn diff_indent_tolerant_match() {
        let original = "def main():\n    x = 1\n    print(x)\n";
        let patches = vec![("x = 1\nprint(x)".to_string(), "x = 2\nprint(x)".to_string())];
        let (body, _, failed) = super::apply_patches(original, &patches);
        assert!(failed.is_empty(), "{failed:?}");
        assert!(body.contains("    x = 2"), "{body}");
    }

    /// Diff：SEARCH 找不到时必须报失败，交给上层降级「输出完整代码」。
    #[test]
    fn diff_missing_snippet_reports_failure() {
        let original = "int main() { return 0; }\n";
        let patches = vec![("void setup()".to_string(), "void init()".to_string())];
        let (_, _, failed) = super::apply_patches(original, &patches);
        assert_eq!(failed.len(), 1);
        assert!(failed[0].contains("setup"));
    }

    /// 端到端：Python Diff 落盘并回传打补丁后的完整源码。
    #[tokio::test]
    async fn write_code_applies_python_diff() {
        let dir = std::env::temp_dir().join(format!("wte_diff_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(
            dir.join("src/main.py"),
            "def main():\n    print(1)\n\nif __name__ == \"__main__\":\n    main()\n",
        )
        .unwrap();
        let diff = "<<<<<<< SEARCH\n    print(1)\n=======\n    print(2)\n>>>>>>> REPLACE\n";
        let r = super::write_code(
            dir.to_string_lossy().to_string(),
            diff.to_string(),
            Some("python".to_string()),
        )
        .await
        .unwrap();
        let d = r.diff.expect("应返回 Diff 结果");
        assert_eq!(d.applied, 1);
        assert!(d.new_code.contains("print(2)"));
        assert!(dir.join("src/main.py.bak").is_file());
        assert!(std::fs::read_to_string(dir.join("src/main.py"))
            .unwrap()
            .contains("print(2)"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 端到端：Diff 未命中必须返回 DIFF_FALLBACK_FULL，且不改动原文件。
    #[tokio::test]
    async fn write_code_diff_miss_keeps_original() {
        let dir = std::env::temp_dir().join(format!("wte_diffmiss_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let original = "def main():\n    print(1)\n\nif __name__ == \"__main__\":\n    main()\n";
        std::fs::write(dir.join("src/main.py"), original).unwrap();
        let diff = "<<<<<<< SEARCH\n    print(999)\n=======\n    print(2)\n>>>>>>> REPLACE\n";
        let err = super::write_code(
            dir.to_string_lossy().to_string(),
            diff.to_string(),
            Some("python".to_string()),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "DIFF_FALLBACK_FULL");
        assert_eq!(std::fs::read_to_string(dir.join("src/main.py")).unwrap(), original);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---------- HTTP 头清洗 & charset 强制注入 ----------

    /// 用户真实污染场景：AI 把 HTTP Content-Type 当代码头部输出。
    #[test]
    fn strip_http_headers_removes_content_type_prefix() {
        let dirty = "Content-Type: text/html\n\n<!DOCTYPE html>\n<html>ok</html>";
        let clean = super::strip_http_headers(dirty);
        assert!(
            !clean.starts_with("Content-Type"),
            "HTTP 头应被剥掉，实际：{}",
            &clean[..clean.len().min(50)]
        );
        assert!(clean.starts_with("<!DOCTYPE html>"));
        assert!(clean.contains("<html>ok</html>"));
    }

    /// 完整 HTTP/1.1 状态行 + 多行头部 + HTML 正文
    #[test]
    fn strip_http_headers_handles_full_response() {
        let dirty = "\
HTTP/1.1 200 OK
Content-Type: text/html
Content-Length: 1234
Server: nginx

<!DOCTYPE html>
<html><head></head><body>你好世界</body></html>";
        let clean = super::strip_http_headers(dirty);
        assert!(clean.starts_with("<!DOCTYPE html>"));
        assert!(clean.contains("你好世界"));
        // 不会误删 HTML 里真的出现 "Content-Type" 字样的情况（因为只有头部段空行后才触发）
    }

    /// 正常 HTML（没有 HTTP 头污染）应原样返回
    #[test]
    fn strip_http_headers_ignores_clean_html() {
        let clean = "<!DOCTYPE html>\n<html><body>pure</body></html>";
        assert_eq!(super::strip_http_headers(clean), clean);
    }

    /// C++ 代码里的 `Content-Type` 字符串常量不应被误删（只有跟空行 + HTML 标签组合才触发）
    #[test]
    fn strip_http_headers_leaves_cpp_strings_alone() {
        let cpp = "#include <iostream>\nconst char* ct = \"Content-Type: text/html\";\nint main(){return 0;}";
        assert_eq!(super::strip_http_headers(cpp), cpp);
    }

    /// HTML 已存在 charset=UTF-8 时确保它在 <head> 最前
    #[test]
    fn ensure_charset_utf8_moves_existing_to_head_front() {
        let html = r#"<!DOCTYPE html>
<html>
<head>
<title>打地鼠</title>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width">
</head>
<body></body>
</html>"#;
        let out = super::ensure_charset_utf8(html);
        let head_end = out.find("<head>").unwrap() + "<head>".len();
        // head 之后紧跟着就是 charset meta（可能有换行和缩进，但下一个标签就是它）
        let after_head = &out[head_end..];
        assert!(
            after_head.contains("<meta charset=\"UTF-8\">"),
            "charset meta 必须在 <head> 之后可见，实际：{after_head}"
        );
        // title 应该在 charset 之后
        let charset_idx = out.find("charset=\"UTF-8\"").unwrap();
        let title_idx = out.find("<title>").unwrap();
        assert!(charset_idx < title_idx, "charset 必须在 title 之前");
    }

    /// 完全没有 charset meta 时注入到 <head> 之后
    #[test]
    fn ensure_charset_utf8_injects_when_missing() {
        let html = "<!DOCTYPE html>\n<html>\n<head>\n<title>no charset</title>\n</head>\n<body></body>\n</html>";
        let out = super::ensure_charset_utf8(html);
        assert!(out.contains("<meta charset=\"UTF-8\">"));
        let head_end = out.find("<head>").unwrap() + "<head>".len();
        let after_head = &out[head_end..];
        assert!(
            after_head.starts_with("\n    <meta charset=\"UTF-8\">"),
            "charset 应紧跟 <head>，实际：{}",
            &after_head[..40.min(after_head.len())]
        );
    }

    // ---------- 控制台 UTF-8 注入 ----------

    /// 典型控制台程序：注入 windows.h + SetConsoleOutputCP 到 main 首行
    #[test]
    fn ensure_console_utf8_injects_into_plain_console_app() {
        let code = "#include <iostream>\nint main() {\n    std::cout << \"打地鼠\" << std::endl;\n    return 0;\n}\n";
        let out = super::ensure_console_utf8(code);
        assert!(out.contains("#include <windows.h>"));
        let main = out.find("int main").unwrap();
        let cp = out.find("SetConsoleOutputCP(65001)").unwrap();
        assert!(cp > main, "注入点必须在 main 之后");
        // 注入语句必须在函数体第一个 { 之后、其余逻辑之前
        let brace = out[main..].find('{').unwrap() + main;
        assert!(cp > brace);
        let first_stmt = out[brace + 1..].trim_start();
        assert!(first_stmt.starts_with("SetConsoleOutputCP(65001)"), "必须是 main 第一条语句");
    }

    /// 已经写了 SetConsoleOutputCP 的代码不重复注入
    #[test]
    fn ensure_console_utf8_idempotent() {
        let code = "#include <windows.h>\nint main() {\n    SetConsoleOutputCP(65001);\n    return 0;\n}\n";
        assert_eq!(super::ensure_console_utf8(code), code);
        // 连续两次处理结果稳定
        let once = super::ensure_console_utf8("#include <iostream>\nint main() { return 0; }\n");
        assert_eq!(super::ensure_console_utf8(&once), once);
    }

    /// GUI 程序（WinMain / CreateWindow）不应被注入（它们没有控制台）
    #[test]
    fn ensure_console_utf8_skips_gui_programs() {
        let gui = "#include <windows.h>\nint WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int s) { return 0; }\n";
        assert_eq!(super::ensure_console_utf8(gui), gui);
        let gui2 = "int main() { CreateWindow(L\"w\", L\"w\", 0, 0, 0, 100, 100, 0, 0, 0, 0); return 0; }";
        let out = super::ensure_console_utf8(gui2);
        assert!(!out.contains("SetConsoleOutputCP"), "含 CreateWindow 的 GUI 程序不注入");
    }

    /// winsock2.h 必须排在 windows.h 之前
    #[test]
    fn windows_include_respects_winsock_order() {
        let code = "#include <winsock2.h>\n#include <ws2tcpip.h>\nint main() { return 0; }\n";
        let out = super::add_windows_include(code);
        let ws2 = out.find("#include <winsock2.h>").unwrap();
        let win = out.find("#include <windows.h>").unwrap();
        assert!(win > ws2, "windows.h 必须在 winsock2.h 之后");
    }

    // ---------- 非 Windows 代码拦截 ----------

    #[test]
    fn detect_linux_only_catches_unistd_and_pthread() {
        assert_eq!(
            super::detect_linux_only("#include <unistd.h>\nint main(){}"),
            Some("<unistd.h>".to_string())
        );
        assert_eq!(
            super::detect_linux_only("#include <pthread.h>\nint main(){}"),
            Some("<pthread.h>".to_string())
        );
        assert_eq!(
            super::detect_linux_only("#include <sys/select.h>\nint main(){}"),
            Some("<sys/select.h>".to_string())
        );
        // 泛化的 sys/ 头文件同样拦截
        assert_eq!(
            super::detect_linux_only("#include <sys/time.h>\nint main(){}"),
            Some("<sys/time.h>".to_string())
        );
    }

    #[test]
    fn detect_linux_only_allows_windows_and_sys_stat() {
        let ok = "#include <iostream>\n#include <windows.h>\n#include <sys/stat.h>\nint main(){}\n";
        assert_eq!(super::detect_linux_only(ok), None);
    }

    // ---------- ANSI 转义符剔除 ----------

    #[test]
    fn strip_ansi_removes_all_escape_forms() {
        let code = concat!(
            "#include <iostream>\n",
            "int main() {\n",
            "    std::cout << \"\\033[2J\\033[H\" << std::endl;\n",
            "    std::cout << \"\\x1b[1;32m绿色\\x1b[0m\" << std::endl;\n",
            "    std::cout << \"打地鼠\" << std::endl;\n",
            "    return 0;\n}\n"
        );
        let out = super::strip_ansi_escapes(code);
        assert!(!out.contains("\\033["));
        assert!(!out.contains("\\x1b["));
        assert!(!out.contains("[2J"));
        assert!(!out.contains("[1;32m"));
        // 中文与正常代码必须原样保留
        assert!(out.contains("打地鼠"));
        assert!(out.contains("绿色"));
        assert!(out.contains("#include <iostream>"));
    }

    /// 真实 ESC 字节序列（0x1B 0x5B）也要被剔除
    #[test]
    fn strip_ansi_removes_real_esc_bytes() {
        let code = "int main(){ printf(\"\u{1b}[2J\"); return 0; }";
        let out = super::strip_ansi_escapes(code);
        assert!(!out.contains('\u{1b}'));
        assert!(out.contains("printf(\"\""));
    }

    // ---------- H5 页面完整性 / CSA 防护 ----------

    /// <script> 未闭合（AI 输出被截断）必须拒绝落盘，否则 UI 正常但按钮全失效
    #[test]
    fn html_incomplete_script_is_rejected() {
        let truncated = "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><style>.hole{}</style></head><body><button id=\"b\">打</button><script>document.getElementById('b').onclick=funct";
        assert!(super::html_fatal_problem(truncated).is_some());
    }

    #[test]
    fn html_complete_page_passes() {
        let ok = "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><style>.a{}</style></head><body><button>打</button><script>var a=1;</script></body></html>";
        assert!(super::html_fatal_problem(ok).is_none());
    }

    /// 缺少 </html> 说明输出被截断：必须拒绝落盘，等待/重试
    #[test]
    fn html_missing_closing_html_is_rejected() {
        let page = "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"></head><body><script>var a=1;</script></body>";
        assert!(super::html_fatal_problem(page).is_some());
    }

    /// 纯 C++ 残片（没有任何 HTML 结构）不能被当成 index.html 写入
    #[test]
    fn non_html_content_is_rejected() {
        let cpp = "#include <iostream>\nint main(){ std::cout << 1; }";
        assert!(super::html_fatal_problem(cpp).is_some());
    }

    /// C++ 外壳包裹的 HTML：必须抠出最内层网页代码，丢弃 C++ 垃圾
    #[test]
    fn cpp_wrapped_html_is_unwrapped() {
        let wrapped = "#include <iostream>\nint main() {\n  std::cout << R\"HTML(<!DOCTYPE html><html><head><meta charset=\"UTF-8\"></head><body><button>打</button><script>var a=1;</script></body></html>)\" << std::endl;\n  return 0;\n}";
        let out = super::unwrap_html_from_cpp(wrapped);
        assert!(out.starts_with("<!DOCTYPE html>"));
        assert!(out.ends_with("</html>"));
        assert!(!out.contains("#include"));
        assert!(!out.contains("int main"));
        assert!(super::html_fatal_problem(&out).is_none());
    }

    /// 纯 HTML（没有 C++ 外壳）不得被解包逻辑改动
    #[test]
    fn plain_html_is_not_touched_by_unwrap() {
        let html = "<!DOCTYPE html><html><body><script>var s=\"#include\";</script></body></html>";
        assert_eq!(super::unwrap_html_from_cpp(html), html);
    }

    /// JS 里的 charset= 文本不能被当成 meta charset 修改（旧实现会改坏脚本）
    #[test]
    fn charset_inside_script_is_never_touched() {
        let html = "<!DOCTYPE html><html><head><title>t</title><script>document.charset='gbk';var x=\"charset=gbk\";</script></head><body></body></html>";
        let out = super::ensure_charset_utf8(html);
        assert!(out.contains("document.charset='gbk'"));
        assert!(out.contains("var x=\"charset=gbk\""));
        assert!(out.contains("<meta charset=\"UTF-8\">"));
    }

    /// 非 UTF-8 的 meta 会被整段替换为 UTF-8，且不残留旧值
    #[test]
    fn non_utf8_meta_is_replaced() {
        let html = "<!DOCTYPE html><html><head><meta charset=\"gb2312\"><title>t</title></head><body></body></html>";
        let out = super::ensure_charset_utf8(html);
        assert!(out.contains("<meta charset=\"UTF-8\">"));
        assert!(!out.contains("gb2312"));
    }

    /// 错误浮层只注入一次，且插在 </body> 之前
    #[test]
    fn error_overlay_injected_once_before_body_end() {
        let html = "<!DOCTYPE html><html><body><script>var a=1;</script></body></html>";
        let once = super::inject_error_overlay(html);
        assert!(once.contains("__wte_err_overlay"));
        assert!(once.contains("addEventListener('error'") || once.contains("addEventListener('unhandledrejection'"));
        let pos_overlay = once.find("__wte_err_overlay").unwrap();
        let pos_body_end = once.rfind("</body>").unwrap();
        assert!(pos_overlay < pos_body_end, "浮层必须在 </body> 之前");
        // 二次处理不再重复注入
        let twice = super::inject_error_overlay(&once);
        assert_eq!(twice.matches("__wte_err_overlay").count(), once.matches("__wte_err_overlay").count());
    }

    // ---------- 乱码运算符修复 ----------

    /// 计算器里的 ÷ × − 及其 GBK 乱码形式统一修成 ASCII 运算符
    #[test]
    fn mojibake_operators_are_replaced() {
        let html = "6 ÷ 3 = 2 | 6 梅 3 = 2 | 4 脳 5 = 20 | 4 × 5 | 5 − 2 | 4 鈭? 2";
        let out = super::fix_mojibake_symbols(html);
        assert_eq!(out.matches('/').count(), 2, "÷ 与乱码 梅 都要变成 /");
        assert_eq!(out.matches('*').count(), 2, "× 与乱码 脳 都要变成 *");
        assert_eq!(out.matches('-').count(), 2, "− 与乱码 鈭? 都要变成 -");
        assert!(!out.contains('梅'));
        assert!(!out.contains('脳'));
        assert!(!out.contains('÷'));
        assert!(!out.contains('×'));
    }

    /// 正常中文文本里的「梅花」不能被误伤
    #[test]
    fn mojibake_keeps_legit_chinese() {
        let html = "<p>梅花开了，梅子很好喝</p>";
        assert_eq!(super::fix_mojibake_symbols(html), html);
    }

    // ---------- C++ 控制台乱码拦截 ----------

    /// 源码里的全角/乱码运算符要修成 ASCII，否则 C++ 直接编译失败
    #[test]
    fn cpp_mojibake_operators_are_repaired() {
        let code = "int a = 6 梅 3; int b = 2 脳 4; int c = 5 鈭? 1;";
        let out = super::fix_mojibake_symbols(code);
        assert!(out.contains("6 / 3"));
        assert!(out.contains("2 * 4"));
        assert!(out.contains("5 - 1"));
    }

    /// 典型 GBK 乱码（鎵嬫満…）必须拒绝落盘，不能等到运行后才由探针发现
    #[test]
    fn cpp_mojibake_text_is_rejected() {
        let code = "#include <iostream>\nint main(){ std::cout << \"鎵嬫満鎵撳湴榧\"; }";
        let hit = super::cpp_mojibake_problem(code).expect("应当命中乱码特征");
        assert!(hit.contains("第 2 行"), "错误信息应带行号：{hit}");
    }

    /// 正常 UTF-8 中文文案不能被误判
    #[test]
    fn cpp_clean_chinese_is_accepted() {
        let code = "#include <iostream>\nint main(){ std::cout << \"手机打地鼠\"; }";
        assert!(super::cpp_mojibake_problem(code).is_none());
    }
}
