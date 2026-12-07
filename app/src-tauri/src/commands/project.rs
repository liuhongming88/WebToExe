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
pub async fn pick_project_dir(app: tauri::AppHandle) -> Result<PickResult, AppError> {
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

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoProjectResult {
    /// 英文物理目录名（如 proj_1711111111），不含任何中文字符
    pub name: String,
    /// 项目绝对路径（全英文，无中文段）
    pub root: String,
    /// 唯一项目 ID（uuid，落盘在 .wte/meta.json）
    pub project_id: String,
    /// 原始需求/项目标题（中文），前端左侧列表展示用
    pub title: String,
}

/// 英文物理目录名：`proj_{unix秒}`（同秒冲突追加 `_idx`），**彻底不含中文字符**。
/// 中文需求/项目名一律不进入目录名，保证编译与运行链路无字符编码问题。
fn ascii_project_dir(base: &Path, secs: u64) -> PathBuf {
    let mut candidate = base.join(format!("proj_{secs}"));
    let mut idx = 2u32;
    while candidate.exists() && idx < 1000 {
        candidate = base.join(format!("proj_{secs}_{idx}"));
        idx += 1;
    }
    candidate
}

/// 写 `.wte/meta.json`（项目元数据：唯一 projectId / 中文 title / 英文 dir / 创建时间）。
fn write_project_meta(root: &Path, meta: &WteMeta) -> Result<(), AppError> {
    let wte = root.join(".wte");
    std::fs::create_dir_all(&wte).map_err(|e| {
        AppError::new("META_WRITE_FAILED", "创建 .wte/ 目录失败").with_detail(e.to_string())
    })?;
    let body = serde_json::to_string_pretty(meta).map_err(|e| {
        AppError::new("META_WRITE_FAILED", "序列化 meta.json 失败").with_detail(e.to_string())
    })?;
    std::fs::write(wte.join("meta.json"), body).map_err(|e| {
        AppError::new("META_WRITE_FAILED", "写入 meta.json 失败").with_detail(e.to_string())
    })
}

/// create_auto_project({ name, baseDir }) -> { root, name }
///
/// 用户没有手动选目录时，由前端按「需求词 + 时间戳」生成目录名，
/// 这里负责在默认工作区（文档\WebToExeLhm_Projects）落盘建目录（含 src/），
/// 同名目录自动追加序号，绝不覆盖已有项目。
#[tauri::command]
pub async fn create_auto_project(
    name: String,
    base_dir: Option<String>,
) -> Result<AutoProjectResult, AppError> {
    let base = match base_dir {
        Some(b) if !b.trim().is_empty() => PathBuf::from(b),
        _ => dirs::document_dir()
            .or_else(dirs::home_dir)
            .unwrap_or_else(|| PathBuf::from("."))
            .join("WebToExeLhm_Projects"),
    };
    std::fs::create_dir_all(&base).map_err(|e| {
        AppError::new(
            "AUTO_PROJECT_CREATE_FAILED",
            format!("创建默认工作区失败：{e}"),
        )
    })?;
    // 物理目录名改纯英文（proj_{秒}），中文需求只进 meta.json 的 title，绝不进目录名
    let secs = now_ms() / 1000;
    let dir = ascii_project_dir(&base, secs);
    let dir_name = dir
        .file_name()
        .map(|x| x.to_string_lossy().to_string())
        .unwrap_or_else(|| format!("proj_{secs}"));
    std::fs::create_dir_all(dir.join("src")).map_err(|e| {
        AppError::new(
            "AUTO_PROJECT_CREATE_FAILED",
            format!("创建项目目录失败：{e}"),
        )
    })?;
    // 元数据：唯一 projectId + 中文 title（展示层）+ 英文 dir + 创建时间
    let project_id = uuid::Uuid::new_v4().to_string();
    let created_at = now_ms() as i64;
    let root_abs = dunce::simplified(&dir).to_string_lossy().to_string();
    let meta = WteMeta {
        project_id: project_id.clone(),
        name: name.clone(),
        title: name.clone(),
        dir: dir_name.clone(),
        template: "cpp".to_string(),
        version: "v0.1.0".to_string(),
        created_at,
        entry_file: String::new(),
        root: root_abs.clone(),
    };
    write_project_meta(&dir, &meta)?;
    Ok(AutoProjectResult {
        name: dir_name,
        root: root_abs,
        project_id,
        title: name,
    })
}

// ---------- RAE 规范：create_rae_project（全生命周期管理的起点） ----------

/// 归一化的项目模板标识（写入 .wte/meta.json 与返回给前端）。
fn normalize_rae_template(raw: &str) -> Result<&'static str, AppError> {
    let t = raw.trim().to_ascii_lowercase();
    match t.as_str() {
        "cpp" | "c++" | "cpp17" | "cxx" => Ok("cpp"),
        "python" | "py" => Ok("python"),
        "html" | "h5" | "web" | "webpage" => Ok("html"),
        "blank" | "empty" | "" => Ok("blank"),
        other => Err(AppError::new(
            "RAE_TEMPLATE_INVALID",
            format!("不支持的模板「{other}」，可选：cpp / python / html / blank"),
        )),
    }
}

/// 模板的极简入口占位文件。返回 (相对路径, 代码)；blank 模板返回 ("", "")。
/// C++ 占位必须能在 MinGW 下直接编译通过（证明环境完整）。
fn placeholder_for_rae(tpl: &str) -> (&'static str, &'static str) {
    match tpl {
        "python" => (
            "src/main.py",
            "# WebToExeLhm RAE 初始占位：证明 Python 环境完整\nprint(\"Hello from WebToExeLhm!\")\n",
        ),
        "html" => (
            "src/index.html",
            "<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n  <meta charset=\"UTF-8\">\n  <title>WebToExeLhm 新项目</title>\n</head>\n<body>\n  <h1>Hello from WebToExeLhm!</h1>\n</body>\n</html>\n",
        ),
        "blank" => ("", ""),
        // cpp（默认）：最小可编译入口，仅依赖 <iostream>
        _ => (
            "src/main.cpp",
            "// WebToExeLhm RAE 初始占位：证明 MinGW C++ 环境完整（可直接编译通过）\n#include <iostream>\n\nint main() {\n    std::cout << \"Hello from WebToExeLhm!\" << std::endl;\n    return 0;\n}\n",
        ),
    }
}

/// RAE 项目创建结果：前端据此切换项目上下文、展示初始状态。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMeta {
    /// 唯一项目 ID（uuid，落盘在 .wte/meta.json）
    pub project_id: String,
    /// 原始项目名（中文，兼容旧字段语义；展示建议用 `title`）
    pub name: String,
    /// 原始项目/需求标题（中文），前端展示层用
    pub title: String,
    /// 英文物理目录名（proj_xxx），不含中文字符
    pub dir: String,
    /// 项目绝对路径（规范化，无 \\?\ 前缀）
    pub root: String,
    pub template: String,
    /// 初始版本，固定 v0.1.0
    pub version: String,
    /// 创建时间（Unix 毫秒）
    pub created_at: i64,
    /// 入口文件相对路径（blank 模板为空串）
    pub entry_file: String,
    /// 初始占位文件内容（blank 模板为空串），前端直接喂给代码预览
    pub initial_code: String,
    /// 占位文件已写入（即初始状态可直接编译/运行）
    pub compile_ready: bool,
}

/// `.wte/meta.json` 的落盘结构（RAE 证据循环：记录项目何时、以何类型创建）。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WteMeta {
    project_id: String,
    /// 原始项目名（中文）
    name: String,
    /// 原始项目/需求标题（中文），前端展示层用
    title: String,
    /// 英文物理目录名（proj_xxx）
    dir: String,
    template: String,
    version: String,
    created_at: i64,
    entry_file: String,
    root: String,
}

/// create_rae_project({ projectName, rootDir?, template? }) -> ProjectMeta
///
/// RAE 规范的项目创建接口：
/// 1. 校验并规范化 rootDir（默认 `文档/WebToExeLhm_Projects`），project_name 净化防路径穿越；
/// 2. 在 `rootDir/<project_name>` 建标准骨架：`src/` + `.wte/`（隐藏状态目录）；
/// 3. `.wte/meta.json` 记录创建时间/项目类型/初始版本 v0.1.0；`.wte/history.json` 置空（检查点）；
/// 4. cpp/python/html 模板写极简入口占位文件，初始状态即可编译（证明环境完整）；
/// 5. 返回完整 [`ProjectMeta`]（唯一 projectId / 绝对路径 / 初始状态）。
///
/// 绝不覆盖已有项目：同名目录已存在直接报错。
#[tauri::command]
pub async fn create_rae_project(
    project_name: String,
    root_dir: Option<String>,
    template: Option<String>,
) -> Result<ProjectMeta, AppError> {
    let tpl = normalize_rae_template(template.as_deref().unwrap_or("cpp"))?;

    // --- 1. 目标基目录：用户传入需已存在（规范化防穿越）；缺省自动建默认工作区 ---
    let base = match root_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(b) => security::validate_project_root(b)?,
        None => {
            let d = dirs::document_dir()
                .or_else(dirs::home_dir)
                .unwrap_or_else(|| std::path::Path::new(".").to_path_buf())
                .join("WebToExeLhm_Projects");
            std::fs::create_dir_all(&d).map_err(|e| {
                AppError::new("RAE_BASE_CREATE_FAILED", format!("创建默认工作区失败：{e}"))
            })?;
            dunce::simplified(&d).to_path_buf()
        }
    };

    // --- 2. 物理目录名纯英文（proj_{秒}，防穿越 + 双保险：最终路径必须在 base 内）---
    // 中文项目名只进 meta.title / ProjectMeta.title，绝不进目录名——彻底规避编码问题。
    let title = project_name.trim().to_string();
    if title.is_empty() {
        return Err(AppError::new(
            "RAE_NAME_INVALID",
            "项目名不合法，请重新命名",
        ));
    }
    let secs = now_ms() / 1000;
    let mut project_path = base.join(format!("proj_{secs}"));
    let mut dup_idx = 2u32;
    while project_path.exists() && dup_idx < 1000 {
        project_path = base.join(format!("proj_{secs}_{dup_idx}"));
        dup_idx += 1;
    }
    let dir_name = project_path
        .file_name()
        .map(|x| x.to_string_lossy().to_string())
        .unwrap_or_else(|| format!("proj_{secs}"));
    let base_norm = dunce::simplified(&base);
    let proj_norm = dunce::simplified(&project_path);
    if !proj_norm.starts_with(&base_norm) {
        return Err(AppError::new(
            "RAE_PATH_TRAVERSAL",
            "项目路径越界（禁止路径穿越），已拒绝创建",
        )
        .with_detail(format!(
            "{} 不在 {} 内",
            proj_norm.display(),
            base_norm.display()
        )));
    }

    // --- 3. 标准骨架：src/ + .wte/ ---
    let src = project_path.join("src");
    let wte = project_path.join(".wte");
    std::fs::create_dir_all(&src).map_err(|e| {
        AppError::new("RAE_CREATE_FAILED", "创建 src/ 目录失败").with_detail(e.to_string())
    })?;
    std::fs::create_dir_all(&wte).map_err(|e| {
        AppError::new("RAE_CREATE_FAILED", "创建 .wte/ 状态目录失败").with_detail(e.to_string())
    })?;

    // --- 4. 占位入口文件（cpp/python/html），初始状态即可编译 ---
    let (entry_file, initial_code) = placeholder_for_rae(tpl);
    let compile_ready = !initial_code.is_empty();
    if compile_ready {
        let entry = project_path.join(entry_file);
        if let Some(p) = entry.parent() {
            std::fs::create_dir_all(p).map_err(|e| {
                AppError::new("RAE_CREATE_FAILED", "创建入口子目录失败").with_detail(e.to_string())
            })?;
        }
        std::fs::write(&entry, initial_code).map_err(|e| {
            AppError::new("RAE_CREATE_FAILED", format!("写入 {entry_file} 失败"))
                .with_detail(e.to_string())
        })?;
    }

    // --- 5. .wte/meta.json（证据循环：创建时间/类型/版本 v0.1.0）---
    let project_id = uuid::Uuid::new_v4().to_string();
    let created_at = now_ms() as i64;
    let root_abs = dunce::simplified(&project_path)
        .to_string_lossy()
        .to_string();
    let meta = WteMeta {
        project_id: project_id.clone(),
        name: title.clone(),
        title: title.clone(),
        dir: dir_name.clone(),
        template: tpl.to_string(),
        version: "v0.1.0".to_string(),
        created_at,
        entry_file: entry_file.to_string(),
        root: root_abs.clone(),
    };
    std::fs::write(
        wte.join("meta.json"),
        serde_json::to_string_pretty(&meta).map_err(|e| {
            AppError::new("RAE_CREATE_FAILED", "序列化 meta.json 失败").with_detail(e.to_string())
        })?,
    )
    .map_err(|e| {
        AppError::new("RAE_CREATE_FAILED", "写入 meta.json 失败").with_detail(e.to_string())
    })?;

    // --- 6. .wte/history.json 置空（检查点起始）---
    std::fs::write(wte.join("history.json"), "[]").map_err(|e| {
        AppError::new("RAE_CREATE_FAILED", "写入 history.json 失败").with_detail(e.to_string())
    })?;

    Ok(ProjectMeta {
        project_id,
        name: title.clone(),
        title,
        dir: dir_name,
        root: root_abs,
        template: tpl.to_string(),
        version: "v0.1.0".to_string(),
        created_at,
        entry_file: entry_file.to_string(),
        initial_code: initial_code.to_string(),
        compile_ready,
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
    /// 落盘后该文件的 sha256（前端据此更新「我手上的版本」，连续写同一文件不必重读）
    #[serde(default)]
    pub sha: String,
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
    /// 落盘前的本地自动修复记录（如 MinGW 宽字符 L"" 兼容问题），空则不返回
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub fixes: Vec<String>,
}

/// write_code({ root, code, language }) -> { entry_path, files, backup }
///
/// 支持多文件：代码块里 `// filename=src/xxx.cpp` 标注 → 按标注写入对应路径，
/// 多个 ```cpp 代码块可以各写一个文件。没有标注时，所有代码合并写入 src/main.cpp。
/// `language = "python"`（挂载 python.md 技能）时改为合并写入 src/main.py。
/// 路径限定：所有写入路径必须以 src/ 开头，且不允许 .. 或绝对路径穿越。
/// 命门覆盖守卫（A 级保护，落盘层硬校验）：
///
/// - `read_paths = None` → 老调用方 / 单测，不启用守卫（保持既有行为，向后兼容）；
/// - `read_paths = Some(已读文件列表)` → 严格模式：目标已存在且是命门文件时，
///   本轮必须 read_file 过它；否则拒绝写入（`GUARDED_NEEDS_READ`）。
///
/// 返回值 = 是否需要「已读被覆盖」的警告（由调用方在备份完成后打印实际 .bak 路径）。
fn guard_target(
    rel: &str,
    target: &Path,
    read_paths: &Option<Vec<String>>,
) -> Result<bool, AppError> {
    let Some(paths) = read_paths else {
        return Ok(false);
    };
    let reads = super::write_guard::read_set(Some(paths));
    match super::write_guard::judge(rel, target.is_file(), &reads) {
        super::write_guard::GuardVerdict::NeedsRead => Err(AppError::new(
            "GUARDED_NEEDS_READ",
            super::write_guard::needs_read_message(rel),
        )
        .with_detail(format!("guarded={rel};missing_read=true"))),
        super::write_guard::GuardVerdict::AllowedWithBackup => Ok(true),
        super::write_guard::GuardVerdict::Pass => Ok(false),
    }
}

/// 命门覆盖放行后的醒目警告（stderr → 前端另有红字进终端）
fn warn_guarded_overwrite(rel: &str, backup: &str) {
    eprintln!("{}", super::write_guard::overwritten_warning(rel, backup));
}

/// 跨模块版（write_text_file 在 book_extract.rs，命门覆盖也要用同一套警告口径）
pub(crate) fn warn_guarded_overwrite_pub(rel: &str, backup: &str) {
    warn_guarded_overwrite(rel, backup);
}

#[tauri::command]
pub async fn write_code(
    root: String,
    code: String,
    language: Option<String>,
    // 逃生口：true 时跳过 HTML 完整性体检直接落盘（用户主动选择【强制忽略校验并编译】）
    skip_html_validation: Option<bool>,
    // 命门写入守卫（A 级）：本轮已经 read_file 过哪些文件（相对项目根）。
    // None = 老调用方/测试，不启用守卫（向后兼容）；Some = 严格模式：
    // 覆盖 src/main.* / index.html / package.json / Cargo.toml 等命门文件前必须读过它，
    // 否则直接拒绝落盘；读过则强制 .bak + 打警告。
    read_paths: Option<Vec<String>>,
    // 并发写保护（CAS）：调用方「读到的那些文件的 sha256」。None = 老调用方/测试，不校验；
    // Some = 严格模式：落盘前比对磁盘当前 sha，不一致（别人先改了）直接拒绝写，返回 STALE_WRITE。
    expect_shas: Option<Vec<crate::commands::revision::PathSha>>,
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

    // 【物理防呆兜底】落盘前先自动修 MinGW 宽字符：
    // SetConsoleTitle(L"…") / SetWindowText(L"…") 直接删掉 L 前缀。
    // 纯净 MinGW 默认不开 UNICODE，L"" 是 wchar_t*，与 const char* 形参不匹配（编译必失败）。
    // 这一步不经过 AI，本地直接改掉，小白用户完全无感。
    let (code, wide_fixes) = sanitize_mingw_wide(&code);
    let fixes = if wide_fixes > 0 {
        eprintln!("[SYS] 已自动修复 MinGW 宽字符兼容问题（{wide_fixes} 处）");
        vec![format!(
            "{wide_fixes} 处 SetConsoleTitle/SetWindowText 的 L\"宽字符\" 已自动改为普通字符串"
        )]
    } else {
        Vec::new()
    };

    let root = security::validate_project_root(&root)?;
    // 自举写入：目标就是平台自身源码目录时，不做任何特殊阻断（只回传标记给前端提示）
    let self_update = super::app::is_self_project(&root);
    let src = root.join("src");
    std::fs::create_dir_all(&src).map_err(|e| {
        AppError::new("WRITE_CODE_FAILED", "创建 src/ 目录失败").with_detail(e.to_string())
    })?;

    // 入口文件名跟随需求：本轮需求点名了产物名（meta.product=snake）时，C++ 入口
    // 就落成 src/snake.cpp，而不是无条件的 src/main.cpp。物理文件名听需求的，
    // 但它只是文件名 —— 流水线不受影响（builder 扫 src/ 收集所有 .cpp）。
    // 只认 meta.product：product_name() 在没有 product 时会回退项目 title（
    // 「深色数据大屏」这类旧名字），拿它当文件名会把源码命名成历史项目名，不能接受。
    let wanted_entry: Option<String> = crate::builder::read_meta_field(&root, "product")
        .and_then(|p| crate::builder::sanitize_file_name(&p))
        .map(|p| format!("{p}.cpp"))
        .filter(|n| !n.contains('/') && !n.contains('\\') && !n.contains(".."));
    let cpp_default_rel = wanted_entry
        .as_deref()
        .map(|n| format!("src/{n}"))
        .unwrap_or_else(|| "src/main.cpp".to_string());

    // --- 语言判定：以「代码内容嗅探」为准，技能声明只作兜底 ---
    // 技能状态可能残留 / 切错（例如用户要求 Win32 GUI，路由却挂了 H5 技能），
    // 此时若盲信 language="html"，纯 C++ 代码会被塞进 HTML 完整性体检，
    // 报出「缺少 <html>」并拦截编译。所以先扫描代码特征，特征明确时直接覆盖声明。
    let declared_python = match language.as_deref() {
        Some(l) => l.eq_ignore_ascii_case("python") || l.eq_ignore_ascii_case("py"),
        None => detect_python_fence(&code),
    };
    let declared_html = matches!(language.as_deref(), Some(l) if l.eq_ignore_ascii_case("html"));
    let sniffed = sniff_code_language(&code);
    // 【语言一致性闭环】技能声明与代码内容嗅探冲突时，绝不「按内容偷偷落盘」：
    // 真机 11-20 22:32 事故：C++ 技能抓到上一轮残留的 HTML，旧逻辑按内容写成 src/index.html，
    // C++ 门禁发现 src/ 没有 .cpp → 打回语只说「请用 C++ 重写」→ 3 次同错熔断，一次编译都没跑。
    // 现在直接拒绝写入并点名真实语言，由前端生成「你输出的是 HTML，本项目要求 C++」的定点打回语。
    if let Some(s) = sniffed {
        let declared = if declared_html {
            "html"
        } else if declared_python {
            "python"
        } else {
            "cpp"
        };
        // 【语言-扩展名强校验】声明语言与内容语言不一致，一律拒绝写入：
        // - 真机 11-20 事故：C++ 技能抓到上一轮残留的 HTML，若按内容落盘会写成 index.html，
        //   C++ 门禁随后报「src 下无 .cpp」，打回语又不说清原因，3 次同错熔断、一次编译都没跑。
        // - 现在把「cpp 技能抓到 py / python 技能抓到 cpp」同样拦下，由前端生成定点打回语
        //   （必须点名「你输出/落盘的文件名与语言不匹配，请输出纯 X 并保存为 <入口>」）。
        // 唯一放行的历史容错：技能残留 html、内容却是纯 C++（技能状态曾残留成 H5，
        // 此时按 C++ 落盘才是对的，见 cpp_code_written_even_when_skill_says_html）。
        let legacy_html_skill_cpp_content = declared_html && s == "cpp";
        if s != declared && !legacy_html_skill_cpp_content {
            let want_file = match declared {
                "python" => "src/main.py",
                "html" => "src/index.html",
                _ => "src/main.cpp",
            };
            return Err(AppError::new(
                "LANG_MISMATCH",
                format!(
                    "语言错配：本轮技能要求 {declared}（入口 {want_file}），但抓到的代码内容是 {s}，已拒绝写入（绝不把 {s} 存成入口文件）"
                ),
            )
            .with_detail(format!("expected={declared};detected={s};want={want_file}")));
        }
    }
    let is_html = match sniffed {
        Some(s) => s == "html",
        // 双保险：即使将来嗅探顺序被改动，含 C++ 强特征的代码也绝不进入 HTML 体检
        None => declared_html && !cpp_strong_marker(&code),
    };
    let is_python = match sniffed {
        Some(s) => s == "python",
        None => declared_python,
    };

    // --- Diff 增量：SEARCH/REPLACE 补丁直接在本地原文件上应用 ---
    if code.contains("<<<<<<< SEARCH") {
        // 默认补丁打在入口文件；AI 若在 Diff 前标注 // filename=src/xxx.cpp 则按标注定位
        let default_rel = if is_python {
            "src/main.py"
        } else if is_html {
            "src/index.html"
        } else {
            cpp_default_rel.as_str()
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
        let original = tokio::fs::read_to_string(&target).await.map_err(|e| {
            AppError::new("DIFF_FAILED", "读取原文件失败").with_detail(e.to_string())
        })?;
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
        // 落盘前快照：把即将被覆盖的原文件存进 .wte-snapshots/round-N（失败可回滚）
        snapshot_files(&root, &[rel.clone()])?;
        // A 级守卫：命门文件覆盖前必须 read_file 过（否则整笔拒绝）
        let guarded = guard_target(&rel, &target, &read_paths)?;
        // CAS：读到的那份版本已过期（别人先改了）就拒绝写，绝不覆盖
        let sha_before = crate::commands::revision::guard_write(&target, &rel, &expect_shas)?;
        let bak = target.with_extension(bak_ext);
        let _ = tokio::fs::copy(&target, &bak).await;
        let backup = bak.is_file().then(|| bak.to_string_lossy().to_string());
        if guarded {
            warn_guarded_overwrite(
                &rel,
                backup.as_deref().unwrap_or("（备份失败，仅快照可回滚）"),
            );
        }
        tokio::fs::write(&target, &body).await.map_err(|e| {
            AppError::new("DIFF_FAILED", "写入补丁结果失败").with_detail(e.to_string())
        })?;
        let bytes = body.len();
        crate::commands::revision::log_write(&root, "apply_patch", &rel, &sha_before, &target);
        return Ok(WriteCodeResult {
            entry_path: target.to_string_lossy().to_string(),
            files: vec![WrittenFile {
                path: target.to_string_lossy().to_string(),
                bytes,
                sha: crate::commands::revision::sha_of_file(&target).unwrap_or_default(),
            }],
            backup,
            self_update,
            diff: Some(DiffApplied {
                applied: patches.len(),
                added_lines,
                new_code: body,
            }),
            fixes,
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
            // 诊断日志：报错时打印实际长度 + 末尾 50 字符，用于区分「真截断」与「误报」。
            // 真截断 → tail 会在标签中途戛然而止；误报 → tail 完整含 </script></body></html>。
            let tail: String = body
                .chars()
                .rev()
                .take(50)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect();
            eprintln!(
                "[BUILD] HTML 完整性校验失败：{}；len={}，tail={:?}",
                reason,
                body.len(),
                tail
            );
            if skip_html_validation.unwrap_or(false) {
                eprintln!("[BUILD] 用户选择【强制忽略校验并编译】，已放行（风险自负）");
            } else {
                return Err(AppError::new(
                    "HTML_INCOMPLETE",
                    format!(
                        "[ERROR] 生成的 HTML 不完整（{}），请重试。已拒绝写入半成品。",
                        reason
                    ),
                ));
            }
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
        // 落盘前快照：旧 index.html 存在时存进 .wte-snapshots/round-N（失败可回滚）
        snapshot_files(&root, &["src/index.html".to_string()])?;
        // A 级守卫：覆盖入口页面必须先 read_file 过
        let guarded = guard_target("src/index.html", &target, &read_paths)?;
        // CAS：入口页面的读到版本已过期则拒绝写
        let sha_before =
            crate::commands::revision::guard_write(&target, "src/index.html", &expect_shas)?;
        let mut backup: Option<String> = None;
        if target.is_file() {
            let bak = target.with_extension("html.bak");
            let _ = tokio::fs::copy(&target, &bak).await; // 备份失败不阻断主流程
            if bak.is_file() {
                backup = Some(bak.to_string_lossy().to_string());
            }
        }
        if guarded {
            warn_guarded_overwrite(
                "src/index.html",
                backup.as_deref().unwrap_or("（备份失败，仅快照可回滚）"),
            );
        }
        tokio::fs::write(&target, &body).await.map_err(|e| {
            AppError::new("WRITE_CODE_FAILED", "写入 src/index.html 失败")
                .with_detail(e.to_string())
        })?;
        crate::commands::revision::log_write(
            &root,
            "write_file",
            "src/index.html",
            &sha_before,
            &target,
        );
        return Ok(WriteCodeResult {
            entry_path: target.to_string_lossy().to_string(),
            files: vec![WrittenFile {
                path: target.to_string_lossy().to_string(),
                bytes: body.len(),
                sha: String::new(),
            }],
            backup,
            self_update,
            diff: None,
            fixes,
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
            return Err(AppError::new(
                "WRITE_CODE_INVALID",
                "Python 代码为空，未写入",
            ));
        }

        let target = src.join("main.py");
        // 落盘前快照：旧 main.py 存在时存进 .wte-snapshots/round-N（失败可回滚）
        snapshot_files(&root, &["src/main.py".to_string()])?;
        // A 级守卫：覆盖 Python 入口必须先 read_file 过
        let guarded = guard_target("src/main.py", &target, &read_paths)?;
        // CAS：Python 入口的读到版本已过期则拒绝写
        let sha_before =
            crate::commands::revision::guard_write(&target, "src/main.py", &expect_shas)?;
        let mut backup: Option<String> = None;
        if target.is_file() {
            let bak = target.with_extension("py.bak");
            let _ = tokio::fs::copy(&target, &bak).await; // 备份失败不阻断主流程
            if bak.is_file() {
                backup = Some(bak.to_string_lossy().to_string());
            }
        }
        if guarded {
            warn_guarded_overwrite(
                "src/main.py",
                backup.as_deref().unwrap_or("（备份失败，仅快照可回滚）"),
            );
        }
        tokio::fs::write(&target, &body).await.map_err(|e| {
            AppError::new("WRITE_CODE_FAILED", "写入 src/main.py 失败").with_detail(e.to_string())
        })?;
        crate::commands::revision::log_write(
            &root,
            "write_file",
            "src/main.py",
            &sha_before,
            &target,
        );
        return Ok(WriteCodeResult {
            entry_path: target.to_string_lossy().to_string(),
            files: vec![WrittenFile {
                path: target.to_string_lossy().to_string(),
                bytes: body.len(),
                sha: String::new(),
            }],
            backup,
            self_update,
            diff: None,
            fixes,
        });
    }

    // --- 拆代码块 ---
    // 头文件标签（```h / ```hpp）也要收：math_utils.h 被当成未知语言丢掉，
    // main.cpp 里的 #include "math_utils.h" 必然 fatal error。
    let blocks = extract_fenced_blocks(
        &code,
        &[
            "", "cpp", "c++", "cc", "cxx", "c", "h", "hpp", "hxx", "hh", "inl", "ipp",
        ],
    );
    let mut files: BTreeMap<String, String> = BTreeMap::new();

    // 路线 A：用「单独一行的 // filename=src/x.cpp」分隔多个文件（网关/模型最常见形态，
    // 经常根本没有代码围栏）。不认这个，整段会被写成 main.cpp，头文件凭空消失。
    let marked = split_by_filename_lines(&code);

    if marked.len() >= 2 {
        for (path, body) in marked {
            let normalized = normalize_path(&path);
            let slot = files.entry(normalized).or_default();
            if !slot.is_empty() && !slot.ends_with('\n') {
                slot.push('\n');
            }
            slot.push_str(&body);
        }
    } else if blocks.is_empty() {
        // 没有围栏：整段代码写入入口文件（默认 src/main.cpp，需求点过名就是 src/snake.cpp）
        files.insert(cpp_default_rel.clone(), code.clone());
    } else {
        for block in blocks.iter() {
            let (filename, body) = split_filename_annotation(block);
            // 没有文件名标注的块统一并入入口文件：
            // 直接拆成 main_1.cpp / main_2.cpp 会把同一份程序拆成多个编译单元，
            // 出现重复 main 或 undefined reference，比合并更糟。
            let path = filename.unwrap_or_else(|| cpp_default_rel.clone());
            // 规范化：去掉 ./，补 src/ 前缀
            let normalized = normalize_path(&path);
            let slot = files.entry(normalized).or_default();
            if !slot.is_empty() && !slot.ends_with('\n') {
                slot.push('\n');
            }
            slot.push_str(&body);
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

    // --- 大括号配平弱告警（不再拒绝写入） ---
    // 历史教训：RPA 抓取到「大括号未配平」的半截 C++ 时，这里返回 CODE_TRUNCATED 会让
    // 前端进入「等待网页继续输出」的死等态——但网页已静默、不会再输出，导致平台永久卡死。
    // 改为只打警告、照常写入：半截代码落盘后由编译器报错并触发 AI 修复，或由用户手动确认/重发，
    // 控制权交还给用户，绝不无限死等。
    for (path, body) in &files {
        if is_cpp_source(path) && braces_unbalanced(body) {
            eprintln!(
                "[WARN] write_code: 文件 {} 的 {{ 与 }} 不配平（疑似流式截断），已降级为警告并照常写入，交由编译器/用户兜底",
                path
            );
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

    // --- 写入 + 备份旧入口文件 ---
    let mut backup: Option<String> = None;
    let mut written: Vec<WrittenFile> = Vec::new();
    let mut entry_path = src.join(cpp_default_rel.strip_prefix("src/").unwrap_or("main.cpp"));
    let mut fixes = fixes; // 提前 mut，便于循环内 push 注入消息

    // 落盘前的「代码安检机」：
    //   1) 拦非 Windows 头文件（Linux/macOS 专属库在 MinGW 下必然编译失败）
    //   2) 剔除 ANSI 转义符（Windows 控制台不解析，只会打印成「←[2J」）
    //   3) 控制台程序强制注入 SetConsoleOutputCP，AI 忘写平台帮它写
    let mut console_u16_fixes = 0usize;
    let mut fast_exit_fixes = 0usize;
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
            // 6) 物理铲除 UTF-16 输出路径（_setmode(_O_U16TEXT) + wcout + L""）：
            //    它会把 stdout 变成 UTF-16LE 字节流，探针/CMD 按 UTF-8 读必然满屏「�」
            let repaired = fix_mojibake_symbols(&strip_ansi_escapes(body));
            let (repaired, u16_fixed) = sanitize_console_u16(&repaired);
            console_u16_fixes += u16_fixed;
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
            // 7) GUI 防秒退兜底：WinMain 入口必须带消息循环，否则窗口一闪而过 → 打回 AI 重写
            if !self_update && gui_missing_message_loop(&repaired) {
                return Err(AppError::new(
                    "GUI_NO_MESSAGE_LOOP",
                    "[ERROR] 生成的 GUI 程序缺少消息循环（GetMessage / DispatchMessage），窗口会一闪而过。\
                     请补上标准 while (GetMessage(...)) 消息循环后重试。",
                )
                .with_detail(format!(
                    "{} 使用 WinMain 入口但没有消息循环；没有 GetMessage/PeekMessage 窗口会立即销毁。",
                    rel_path
                )));
            }
            // 7.5) 物理注入美化（替代旧硬拦截）：Win32 窗口程序缺图标/圆角/字体/背景刷 → 平台自动注入；
            //      锚点匹配不到时打 WARN 放行，**绝不打回 AI 重写**（视觉质量铁律死循环的根因已移除）
            let (injected, inject_msgs) = inject_gui_beautifiers(&repaired);
            let repaired = ensure_console_utf8(&injected);
            for msg in &inject_msgs {
                fixes.push(msg.clone());
            }
            // 8) 控制台防秒退：main 结束前没有任何阻塞代码 → 物理补 system("pause")
            match ensure_no_fast_exit(&repaired) {
                Some(held) => {
                    fast_exit_fixes += 1;
                    *body = held;
                }
                None => *body = repaired,
            }
        }
    }

    if fast_exit_fixes > 0 {
        eprintln!("[SYS] 已自动补 system(\"pause\") 防止控制台闪退（{fast_exit_fixes} 处）");
        fixes.push(format!(
            "{fast_exit_fixes} 个控制台程序缺少阻塞代码，已在 main 结束前物理注入 system(\"pause\")（防秒退）"
        ));
    }
    if console_u16_fixes > 0 {
        eprintln!("[SYS] 已自动铲除控制台 UTF-16 输出（{console_u16_fixes} 处）");
        fixes.push(format!(
            "{console_u16_fixes} 处 _O_U16TEXT / wcout 宽字符输出已降级为 cout 窄字符 UTF-8（否则控制台与探针会满屏乱码）"
        ));
    }

    // --- 落盘前快照：只快照本轮将被覆盖的已存在文件（不全量复制），失败可回滚到任意轮 ---
    snapshot_files(&root, &files.keys().cloned().collect::<Vec<_>>())?;

    // 入口改名后的孤儿清理：本轮入口是 src/snake.cpp 时，磁盘上遗留的 src/main.cpp
    // 是上一轮的入口。两个 .cpp 都带 int main() 会让 g++ 报 multiple definition，
    // 所以把它挪成 main.cpp.orphan.bak（保留可取回），而不是留在编译搜索路径里。
    if cpp_default_rel != "src/main.cpp" {
        let orphan = src.join("main.cpp");
        if orphan.is_file() {
            let dest = src.join("main.cpp.orphan.bak");
            match tokio::fs::rename(&orphan, &dest).await {
                Ok(_) => eprintln!(
                    "[FS] 旧入口 src/main.cpp 已挪为 main.cpp.orphan.bak（新入口 {}）",
                    cpp_default_rel
                ),
                Err(e) => eprintln!("[FS] 旧入口 src/main.cpp 挪走失败（不阻断）：{e}"),
            }
        }
    }

    for (rel_path, body) in &files {
        let safe_inside = rel_path.strip_prefix("src/").unwrap_or(rel_path);
        let target = src.join(safe_inside);
        if let Some(parent) = target.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(|e| {
                AppError::new("WRITE_CODE_FAILED", "创建子目录失败").with_detail(e.to_string())
            })?;
        }
        // A 级守卫：命门文件（入口源码）覆盖前必须 read_file 过，否则整笔拒绝
        let guarded = guard_target(rel_path, &target, &read_paths)?;
        // CAS：这个文件在别人手里已经改过（读到版本过期）就整笔拒绝，不覆盖
        let sha_before = crate::commands::revision::guard_write(&target, rel_path, &expect_shas)?;
        // 备份：入口文件（main.cpp 或需求点名的 snake.cpp）被覆盖写时先备份
        let is_entry_file = target
            .file_name()
            .and_then(|f| f.to_str())
            .map(|n| n.ends_with(".cpp") && n == cpp_default_rel.strip_prefix("src/").unwrap_or(""))
            .unwrap_or(false);
        if backup.is_none() && is_entry_file && target.is_file() {
            let bak = target.with_extension("cpp.bak");
            let _ = tokio::fs::copy(&target, &bak).await; // 备份失败不阻断主流程
            if bak.is_file() {
                backup = Some(bak.to_string_lossy().to_string());
            }
            entry_path = target.clone();
        }
        if guarded {
            let bak_path = backup
                .clone()
                .unwrap_or_else(|| "（仅快照可回滚）".to_string());
            warn_guarded_overwrite(rel_path, &bak_path);
        }
        // 标注的文件正好是入口文件时，同样更新 entry_path
        if rel_path == &cpp_default_rel {
            entry_path = target.clone();
        }
        let body = body.strip_prefix('\u{feff}').unwrap_or(body);
        tokio::fs::write(&target, body).await.map_err(|e| {
            AppError::new("WRITE_CODE_FAILED", "写入文件失败").with_detail(e.to_string())
        })?;
        crate::commands::revision::log_write(&root, "write_file", rel_path, &sha_before, &target);
        written.push(WrittenFile {
            path: target.to_string_lossy().to_string(),
            bytes: body.len(),
            sha: crate::commands::revision::sha_of_file(&target).unwrap_or_default(),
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
        fixes,
    })
}

// ---------- Replit 式检查点快照（write_code 落盘前自动快照，失败可回滚到任意轮） ----------

/// 快照根目录名（位于项目 root 下，collect_sources 按点目录规则递归跳过）
const SNAPSHOT_DIR: &str = ".wte-snapshots";
/// 最多保留的快照轮数（更旧的在写入时自动删除）
const SNAPSHOT_KEEP: usize = 5;

/// 每轮快照的 meta.json 结构：{ round, ts_ms, files: [相对路径列表] }
#[derive(Debug, Serialize, Deserialize)]
struct SnapshotMeta {
    round: u32,
    ts_ms: u64,
    files: Vec<String>,
}

/// list_snapshots 的返回项
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotInfo {
    pub round: u32,
    pub ts_ms: u64,
    pub files: Vec<String>,
}

fn snapshots_root(root: &Path) -> PathBuf {
    root.join(SNAPSHOT_DIR)
}

/// 快照相对路径安全校验：必须位于 src/ 下，禁止 .. / 反斜杠（绝对路径自然不可能带 src/ 前缀）
fn safe_snapshot_rel(rel: &str) -> bool {
    rel.starts_with("src/") && !rel.contains("..") && !rel.contains('\\')
}

/// 现有快照轮次（升序）；快照目录不存在返回空
fn existing_rounds(root: &Path) -> Vec<u32> {
    let mut rounds: Vec<u32> = Vec::new();
    let Ok(entries) = std::fs::read_dir(snapshots_root(root)) else {
        return rounds;
    };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some(num) = name.strip_prefix("round-") else {
            continue;
        };
        if e.path().is_dir() {
            if let Ok(n) = num.parse::<u32>() {
                rounds.push(n);
            }
        }
    }
    rounds.sort_unstable();
    rounds.dedup();
    rounds
}

fn read_snapshot_meta(round_dir: &Path) -> Option<SnapshotMeta> {
    let raw = std::fs::read_to_string(round_dir.join("meta.json")).ok()?;
    serde_json::from_str(&raw).ok()
}

/// 落盘前快照：把 rel_files 中已存在的文件按相对路径复制进 round-N（N = 现有最大轮 + 1），
/// 写入 meta.json 后顺带 prune 旧轮。没有任何已存在文件时返回 None（不建空快照）。
/// 快照失败直接报错阻断写入：宁可少写一轮代码，也不能给用户一个回滚不了的假检查点。
fn snapshot_files(root: &Path, rel_files: &[String]) -> Result<Option<u32>, AppError> {
    let existing: Vec<&String> = rel_files
        .iter()
        .filter(|rel| safe_snapshot_rel(rel) && root.join(rel).is_file())
        .collect();
    if existing.is_empty() {
        return Ok(None);
    }
    let next = existing_rounds(root).last().map_or(1, |m| m + 1);
    let round_dir = snapshots_root(root).join(format!("round-{next}"));
    std::fs::create_dir_all(&round_dir).map_err(|e| {
        AppError::new("SNAPSHOT_FAILED", "创建快照目录失败").with_detail(e.to_string())
    })?;
    let mut files: Vec<String> = Vec::new();
    for rel in existing {
        let dest = round_dir.join(rel);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                AppError::new("SNAPSHOT_FAILED", "创建快照子目录失败").with_detail(e.to_string())
            })?;
        }
        std::fs::copy(root.join(rel), &dest).map_err(|e| {
            AppError::new("SNAPSHOT_FAILED", format!("快照文件失败：{rel}"))
                .with_detail(e.to_string())
        })?;
        files.push(rel.clone());
    }
    let meta = SnapshotMeta {
        round: next,
        ts_ms: now_ms(),
        files,
    };
    let raw = serde_json::to_string_pretty(&meta).map_err(|e| {
        AppError::new("SNAPSHOT_FAILED", "序列化快照元信息失败").with_detail(e.to_string())
    })?;
    std::fs::write(round_dir.join("meta.json"), raw).map_err(|e| {
        AppError::new("SNAPSHOT_FAILED", "写入 meta.json 失败").with_detail(e.to_string())
    })?;
    prune_snapshots(root);
    Ok(Some(next))
}

/// 只保留最近 SNAPSHOT_KEEP 轮快照，更旧的整目录删除
fn prune_snapshots(root: &Path) {
    let rounds = existing_rounds(root);
    let Some(overflow) = rounds.len().checked_sub(SNAPSHOT_KEEP) else {
        return;
    };
    for r in &rounds[..overflow] {
        let _ = std::fs::remove_dir_all(snapshots_root(root).join(format!("round-{r}")));
    }
}

/// list_snapshots({ root }) -> SnapshotInfo[]（旧 → 新）
#[tauri::command]
pub async fn list_snapshots(root: String) -> Result<Vec<SnapshotInfo>, AppError> {
    let root_path = security::validate_project_root(&root)?;
    let infos = existing_rounds(&root_path)
        .into_iter()
        .map(|r| {
            let dir = snapshots_root(&root_path).join(format!("round-{r}"));
            match read_snapshot_meta(&dir) {
                Some(meta) => SnapshotInfo {
                    round: meta.round,
                    ts_ms: meta.ts_ms,
                    files: meta.files,
                },
                // meta.json 缺失/损坏的轮次也要列出来（至少让前端能感知并清理）
                None => SnapshotInfo {
                    round: r,
                    ts_ms: 0,
                    files: Vec::new(),
                },
            }
        })
        .collect();
    Ok(infos)
}

/// rollback_snapshot({ root, round }) -> 还原的文件相对路径列表
///
/// 把第 round 轮快照里的文件写回项目原位置，随后删除该轮及所有更新轮的快照：
/// 回滚到的状态之后的「未来」一律作废，防止出现再回滚到已被撤销代码的歧义。
#[tauri::command]
pub async fn rollback_snapshot(root: String, round: u32) -> Result<Vec<String>, AppError> {
    let root_path = security::validate_project_root(&root)?;
    let round_dir = snapshots_root(&root_path).join(format!("round-{round}"));
    if !round_dir.is_dir() {
        return Err(AppError::new(
            "SNAPSHOT_NOT_FOUND",
            format!("第 {round} 轮快照不存在（可能已被清理或回滚）"),
        ));
    }
    let meta = read_snapshot_meta(&round_dir).ok_or_else(|| {
        AppError::new(
            "SNAPSHOT_INVALID",
            format!("第 {round} 轮快照的 meta.json 缺失或损坏"),
        )
    })?;
    let mut restored: Vec<String> = Vec::new();
    for rel in &meta.files {
        if !safe_snapshot_rel(rel) {
            return Err(AppError::new(
                "SNAPSHOT_INVALID",
                format!("快照文件路径不安全：{rel}"),
            ));
        }
        let snap_file = round_dir.join(rel);
        if !snap_file.is_file() {
            continue; // 快照里缺这个文件：跳过它，其余照常还原
        }
        let target = root_path.join(rel);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                AppError::new("SNAPSHOT_ROLLBACK_FAILED", "创建还原目录失败")
                    .with_detail(e.to_string())
            })?;
        }
        std::fs::copy(&snap_file, &target).map_err(|e| {
            AppError::new("SNAPSHOT_ROLLBACK_FAILED", format!("还原 {rel} 失败"))
                .with_detail(e.to_string())
        })?;
        restored.push(rel.clone());
    }
    // 删除该轮及更新轮的快照目录
    for r in existing_rounds(&root_path)
        .into_iter()
        .filter(|r| *r >= round)
    {
        let _ = std::fs::remove_dir_all(snapshots_root(&root_path).join(format!("round-{r}")));
    }
    Ok(restored)
}

/// clear_snapshots({ root }) -> bool（构建成功后由前端调用，清理全部快照；无快照返回 false）
#[tauri::command]
pub async fn clear_snapshots(root: String) -> Result<bool, AppError> {
    let root_path = security::validate_project_root(&root)?;
    let dir = snapshots_root(&root_path);
    if !dir.is_dir() {
        return Ok(false);
    }
    std::fs::remove_dir_all(&dir).map_err(|e| {
        AppError::new("SNAPSHOT_CLEAR_FAILED", "清理快照目录失败").with_detail(e.to_string())
    })?;
    Ok(true)
}

/// 文件树列表项（只回传路径、字节数与修改时间，不读内容）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFileEntry {
    pub path: String,
    pub bytes: usize,
    /// 最后修改时间（Unix 毫秒）。网页实时预览靠它判断「项目有没有变」，0 = 读不到
    pub mtime_ms: u64,
}

/// list_project_files({ root }) -> ProjectFileEntry[]
///
/// 右栏「项目文件」树的数据源：递归项目根，只列可识别的源码/文本文件（含配置），
/// 剪枝噪声目录（node_modules/target…）与 `.wte-snapshots`（快照是历史副本，不能混进当前树），
/// 不读文件内容；前端点击某个文件后再用 read_project_files 按需读取。
#[tauri::command]
pub async fn list_project_files(root: String) -> Result<Vec<ProjectFileEntry>, AppError> {
    let root_path = security::validate_project_root(&root)?;
    let mut out: Vec<ProjectFileEntry> = Vec::new();
    let walker = walkdir::WalkDir::new(&root_path)
        .follow_links(false)
        .max_depth(8)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 || !e.file_type().is_dir() {
                return true;
            }
            let name = e.file_name().to_string_lossy();
            !(name == SNAPSHOT_DIR || is_noise_dir(&name))
        })
        .filter_map(|e| e.ok());
    for f in walker {
        if out.len() >= MAX_STAT_FILES {
            break;
        }
        if !f.file_type().is_file() || !is_probe_source_ext(f.path()) {
            continue;
        }
        let rel = f
            .path()
            .strip_prefix(&root_path)
            .unwrap_or(f.path())
            .to_string_lossy()
            .replace('\\', "/");
        if is_noise_file(&rel) {
            continue;
        }
        let meta = f.metadata().ok();
        let bytes = meta.as_ref().map(|m| m.len() as usize).unwrap_or(0);
        let mtime_ms = meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        out.push(ProjectFileEntry {
            path: rel,
            bytes,
            mtime_ms,
        });
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

/// 快照文件内容（Diff 审阅左栏：前 = 该轮快照）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotFileContent {
    pub path: String,
    /// 该轮快照是否包含此文件；false = 当前文件在本轮快照之后才新增
    pub present: bool,
    pub code: String,
}

/// read_snapshot_file({ root, round, path }) -> SnapshotFileContent
///
/// Diff 审阅左栏：读取第 round 轮快照里的单个文件内容（与当前文件内容在前端做 Diff）。
/// 路径校验与快照写入同口径（必须在 src/ 下、无 `..` / 反斜杠）。
#[tauri::command]
pub async fn read_snapshot_file(
    root: String,
    round: u32,
    path: String,
) -> Result<SnapshotFileContent, AppError> {
    let root_path = security::validate_project_root(&root)?;
    let rel = path
        .trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .to_string();
    if !safe_snapshot_rel(&rel) {
        return Err(AppError::new(
            "SNAPSHOT_INVALID",
            format!("快照文件路径不安全：{rel}"),
        ));
    }
    let round_dir = snapshots_root(&root_path).join(format!("round-{round}"));
    if !round_dir.is_dir() {
        return Err(AppError::new(
            "SNAPSHOT_NOT_FOUND",
            format!("第 {round} 轮快照不存在（可能已被清理或回滚）"),
        ));
    }
    let file = round_dir.join(&rel);
    let present = file.is_file();
    let code = if present {
        std::fs::read_to_string(&file).unwrap_or_default()
    } else {
        String::new()
    };
    Ok(SnapshotFileContent {
        path: rel,
        present,
        code,
    })
}

/// 全局搜索命中行
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GrepHit {
    pub path: String,
    pub line: u32,
    pub text: String,
}

/// 全局搜索结果
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GrepResult {
    pub hits: Vec<GrepHit>,
    pub files_scanned: usize,
    /// 命中数达到上限提前停止
    pub truncated: bool,
}

/// grep_project({ root, query, maxResults }) -> GrepResult
///
/// 命令面板「全局搜索」后端：对项目源码做大小写不敏感的字面量搜索。
/// 不等同于 AI 的 grep 工具（那个带上下文预算），这里面向人，扫全量可读源码；
/// 噪声目录与 `.wte-snapshots` 剪枝，单文件 >2MB 跳过，命中行文本截断到 300 字符。
#[tauri::command]
pub async fn grep_project(
    root: String,
    query: String,
    max_results: Option<usize>,
    case_sensitive: Option<bool>,
    whole_word: Option<bool>,
    regex: Option<bool>,
) -> Result<GrepResult, AppError> {
    let root_path = security::validate_project_root(&root)?;
    let raw = query.trim();
    if raw.is_empty() {
        return Ok(GrepResult {
            hits: Vec::new(),
            files_scanned: 0,
            truncated: false,
        });
    }
    let case_sensitive = case_sensitive.unwrap_or(false);
    let whole_word = whole_word.unwrap_or(false);
    // 正则模式：编译失败直接返回结构化错误，前端提示用户改表达式
    let re: Option<regex::Regex> = if regex.unwrap_or(false) {
        let pattern = if whole_word {
            format!(r"\b(?:{})\b", raw)
        } else {
            raw.to_string()
        };
        Some(
            regex::RegexBuilder::new(&pattern)
                .case_insensitive(!case_sensitive)
                .build()
                .map_err(|e| {
                    AppError::new("GREP_REGEX_INVALID", "正则表达式无效").with_detail(e.to_string())
                })?,
        )
    } else {
        None
    };
    let needle = if case_sensitive {
        raw.to_string()
    } else {
        raw.to_lowercase()
    };
    let matched = |line: &str| -> bool {
        if let Some(r) = &re {
            r.is_match(line)
        } else if whole_word {
            contains_whole_word(line, &needle, case_sensitive)
        } else if case_sensitive {
            line.contains(&needle)
        } else {
            line.to_lowercase().contains(&needle)
        }
    };
    let limit = max_results.unwrap_or(200).clamp(1, 500);
    let mut hits: Vec<GrepHit> = Vec::new();
    let mut files_scanned = 0usize;
    let mut truncated = false;
    let walker = walkdir::WalkDir::new(&root_path)
        .follow_links(false)
        .max_depth(8)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 || !e.file_type().is_dir() {
                return true;
            }
            let name = e.file_name().to_string_lossy();
            !(name == SNAPSHOT_DIR || is_noise_dir(&name))
        })
        .filter_map(|e| e.ok());
    for f in walker {
        if files_scanned >= MAX_STAT_FILES || hits.len() >= limit {
            truncated = hits.len() >= limit;
            break;
        }
        if !f.file_type().is_file() || !is_probe_source_ext(f.path()) {
            continue;
        }
        // 超大生成物/数据文件跳过，避免整文件读入内存
        if f.metadata()
            .map(|m| m.len() as usize > MAX_FILE_READ_BYTES)
            .unwrap_or(false)
        {
            continue;
        }
        let rel = f
            .path()
            .strip_prefix(&root_path)
            .unwrap_or(f.path())
            .to_string_lossy()
            .replace('\\', "/");
        if is_noise_file(&rel) {
            continue;
        }
        let Ok(code) = std::fs::read_to_string(f.path()) else {
            continue;
        };
        files_scanned += 1;
        for (i, line) in code.lines().enumerate() {
            if !matched(line) {
                continue;
            }
            hits.push(GrepHit {
                path: rel.clone(),
                line: (i + 1) as u32,
                text: line.trim().chars().take(300).collect(),
            });
            if hits.len() >= limit {
                truncated = true;
                break;
            }
        }
        if truncated {
            break;
        }
    }
    hits.sort_by(|a, b| a.path.cmp(&b.path).then(a.line.cmp(&b.line)));
    Ok(GrepResult {
        hits,
        files_scanned,
        truncated,
    })
}

/// 全词匹配：needle 两侧不能是 ASCII 字母/数字/下划线
fn contains_whole_word(line: &str, needle: &str, case_sensitive: bool) -> bool {
    if needle.is_empty() {
        return false;
    }
    let hay = if case_sensitive {
        line.to_string()
    } else {
        line.to_lowercase()
    };
    let bytes = hay.as_bytes();
    let mut start = 0usize;
    while start <= hay.len() {
        let Some(pos) = hay[start..].find(needle) else {
            break;
        };
        let i = start + pos;
        let j = i + needle.len();
        let before_ok = i == 0 || !is_word_byte(bytes[i - 1]);
        let after_ok = j >= hay.len() || !is_word_byte(bytes[j]);
        if before_ok && after_ok {
            return true;
        }
        // 前进一个字符，避免死循环且保持 UTF-8 边界
        let step = hay[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
        start = i + step;
    }
    false
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

// ---------- MinGW 宽字符本地兜底 ----------

/// 跳过以 `i` 处双引号开始的字符串字面量，返回结束引号后一位。
fn skip_c_string(bytes: &[u8], mut i: usize, end: usize) -> usize {
    i += 1;
    while i < end {
        match bytes[i] {
            b'\\' => i += 2,
            b'"' => return i + 1,
            _ => i += 1,
        }
    }
    i
}

/// 跳过字符字面量 `'…'`，返回结束引号后一位。
fn skip_c_char(bytes: &[u8], mut i: usize, end: usize) -> usize {
    i += 1;
    while i < end {
        match bytes[i] {
            b'\\' => i += 2,
            b'\'' => return i + 1,
            _ => i += 1,
        }
    }
    i
}

/// 扫描 `SetConsoleTitle` / `SetWindowText` 调用（无 W 后缀版本），
/// 把实参里所有 `L"..."` 的 `L` 前缀物理删除，返回（修复后的代码, 修复处数）。
/// 覆盖 `SetConsoleTitle(L"...")` 与 `SetWindowText(hwnd, L"...")` 两种写法；
/// 显式 `.W` 版本接受宽字符，保留 `L`；只删除 ASCII 'L'，字节索引不会破坏 UTF-8 中文。
fn sanitize_mingw_wide(code: &str) -> (String, usize) {
    let bytes = code.as_bytes();
    // 长度与字节布局完全一致，仅用于定位 API 名（忽略大小写）
    let lower = code.to_ascii_lowercase();
    let mut drops: Vec<usize> = Vec::new();

    for needle in ["setconsoletitle", "setwindowtext"] {
        let mut from = 0usize;
        while let Some(pos) = lower[from..].find(needle) {
            let start = from + pos;
            let mut j = start + needle.len();
            // 可选 A / W 后缀：W 版本接受宽字符，必须保留 L
            let mut wide_suffix = false;
            match bytes.get(j) {
                Some(b'a') | Some(b'A') => j += 1,
                Some(b'w') | Some(b'W') => {
                    wide_suffix = true;
                    j += 1;
                }
                _ => {}
            }
            while bytes.get(j).map(u8::is_ascii_whitespace).unwrap_or(false) {
                j += 1;
            }
            if bytes.get(j) != Some(&b'(') {
                from = start + needle.len();
                continue;
            }
            // 定位匹配的右括号（字符串/字符字面量内部括号不计数）
            let mut k = j + 1;
            let mut depth = 1usize;
            while k < bytes.len() && depth > 0 {
                match bytes[k] {
                    b'"' => {
                        k = skip_c_string(bytes, k, bytes.len());
                        continue;
                    }
                    b'\'' => {
                        k = skip_c_char(bytes, k, bytes.len());
                        continue;
                    }
                    b'(' => depth += 1,
                    b')' => depth -= 1,
                    _ => {}
                }
                k += 1;
            }
            let end = k.min(bytes.len());
            if !wide_suffix {
                // 只扫顶层实参（嵌套调用里的 L"" 交给它自己的 API 规则）
                let mut m = j + 1;
                let mut inner = 0usize;
                while m < end {
                    match bytes[m] {
                        b'"' => {
                            m = skip_c_string(bytes, m, end);
                            continue;
                        }
                        b'\'' => {
                            m = skip_c_char(bytes, m, end);
                            continue;
                        }
                        b'(' => {
                            inner += 1;
                            m += 1;
                        }
                        b')' => {
                            if inner > 0 {
                                inner -= 1;
                            }
                            m += 1;
                        }
                        b'L' if inner == 0 && bytes.get(m + 1) == Some(&b'"') => {
                            let prev_ok = m == 0
                                || !matches!(
                                    bytes[m - 1],
                                    b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'_'
                                );
                            if prev_ok {
                                drops.push(m);
                            }
                            m += 1; // 下一个循环从引号开始，由字符串跳过逻辑吃掉
                        }
                        _ => m += 1,
                    }
                }
            }
            from = start + needle.len();
        }
    }

    if drops.is_empty() {
        return (code.to_string(), 0);
    }
    // 两个 API 名是分两趟扫的，位置可能交错，必须先排序再按序重组
    drops.sort_unstable();
    let count = drops.len();
    let mut out = String::with_capacity(code.len());
    let mut last = 0usize;
    for idx in drops {
        out.push_str(&code[last..idx]);
        last = idx + 1; // 跳过 'L'
    }
    out.push_str(&code[last..]);
    (out, count)
}

// ---------- 控制台 UTF-16 输出兜底（防「满屏 �」死循环） ----------

/// Win32 宽字符 API 特征：出现这些说明 `L"…"` 是给真正接受 wchar_t 的接口用的，
/// 此时绝不能删 `L` 前缀（删了反而编译失败）。
const WIDE_API_MARKERS: [&str; 8] = [
    "winmain",
    "setwindowtextw",
    "createwindowexw",
    "messageboxw",
    "widechartomultibyte",
    "drawtextw",
    "registerclassw",
    "textoutw",
];

/// 删除源码里所有 `L"` / `L'` 前缀（字符串字面量内部不处理），返回（结果, 删除处数）。
fn strip_wide_prefix(code: &str) -> (String, usize) {
    let bytes = code.as_bytes();
    let mut out = String::with_capacity(code.len());
    let mut i = 0usize;
    let mut count = 0usize;
    let is_ident = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    while i < bytes.len() {
        match bytes[i] {
            b'"' => {
                let end = skip_c_string(bytes, i, bytes.len());
                out.push_str(&code[i..end]);
                i = end;
            }
            b'\'' => {
                let end = skip_c_char(bytes, i, bytes.len());
                out.push_str(&code[i..end]);
                i = end;
            }
            b'L' if bytes.get(i + 1) == Some(&b'"') && (i == 0 || !is_ident(bytes[i - 1])) => {
                count += 1;
                i += 1; // 跳过 L，下一轮从引号开始被整段吃进
            }
            _ => {
                let ch_len = code[i..].chars().next().map(char::len_utf8).unwrap_or(1);
                out.push_str(&code[i..i + ch_len]);
                i += ch_len;
            }
        }
    }
    (out, count)
}

/// 控制台 UTF-16 输出兜底（实测根因）：
/// `_setmode(_fileno(stdout), _O_U16TEXT)` 会把 stdout 变成 UTF-16LE 字节流，
/// 而 UTF-8 控制台（平台已注入 SetConsoleOutputCP(CP_UTF8)）与运行探针都按 UTF-8 读 → 满屏「�」，
/// 探针判 PROBE_GARBLED 又把报错回传网页，模型继续写 wcout，形成死循环。
///
/// 处理方式（纯物理、不经 AI）：
/// 1. 删掉含 `_O_U16TEXT` 的 `_setmode(...)` 语句；
/// 2. `std::wcout/wcin` 降级为 `std::cout/cin`；
/// 3. 该文件内 `L"…"` 去掉 `L` 前缀（仅当没有 Win32 宽字符 API 混用）。
///
/// 未命中 `_O_U16TEXT`、或文件里混用了 `SetWindowTextW` 这类真正吃 wchar_t 的接口时，
/// 原样返回（交给编译报错闭环处理），避免误改。
fn sanitize_console_u16(code: &str) -> (String, usize) {
    let lower = code.to_ascii_lowercase();
    if !lower.contains("_o_u16text") {
        return (code.to_string(), 0);
    }
    if WIDE_API_MARKERS.iter().any(|k| lower.contains(k)) {
        return (code.to_string(), 0);
    }

    // 1) 逐行删除 _setmode(...) 语句（保留行尾换行，其余原样）
    let mut kept = String::with_capacity(code.len());
    let mut stmt_fixes = 0usize;
    for line in code.split_inclusive('\n') {
        let l = line.to_ascii_lowercase();
        if l.contains("_setmode") && l.contains("_o_u16text") {
            stmt_fixes += 1;
            continue;
        }
        kept.push_str(line);
    }

    // 2) 宽流降级为窄流
    let mut wide_stream_fixes = 0usize;
    let mut s = kept;
    for (from, to) in [
        ("std::wcout", "std::cout"),
        ("std::wcin", "std::cin"),
        ("std::wcerr", "std::cerr"),
        ("wcout", "cout"),
        ("wcin", "cin"),
        ("wcerr", "cerr"),
    ] {
        if s.contains(from) {
            wide_stream_fixes += s.matches(from).count();
            s = s.replace(from, to);
        }
    }

    // 3) 去 L 前缀
    let (s, literal_fixes) = strip_wide_prefix(&s);

    let total = stmt_fixes + wide_stream_fixes + literal_fixes;
    if total == 0 {
        return (code.to_string(), 0);
    }
    (s, total)
}

// ---------- Diff 补丁工具 ----------

/// Diff 块前 10 行内的 `// filename=src/xxx.cpp` 标注（可选）。
fn diff_filename(code: &str) -> Option<String> {
    code.lines().take(10).find_map(|line| {
        let t = line.trim();
        let rest = t.strip_prefix("//")?.trim();
        rest.strip_prefix("filename=").map(|s| s.trim().to_string())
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
        let Some(close_at) = body.find(CLOSE) else {
            break;
        };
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
fn apply_patches(
    original: &str,
    patches: &[(String, String)],
) -> (String, Vec<String>, Vec<String>) {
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
                // 围栏信息串可能是 "cpp"、"cpp:src/x.cpp"、"cpp src/x.cpp"、"C++17"，
                // 只要开头能对上标签就收；冒号/空格后面跟的路径作为文件名标注带进块体。
                if fence_tag_matches(after, tags) {
                    let prefix = fence_filename(after)
                        .map(|name| format!("// filename={name}\n"))
                        .unwrap_or_default();
                    current = Some(prefix);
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

/// 围栏信息串是否命中标签：精确相等，或 "标签 + 冒号/空格 + 附加信息"（如 cpp:src/a.cpp）。
fn fence_tag_matches(info: &str, tags: &[&str]) -> bool {
    let info = info.trim();
    if info.is_empty() {
        return tags.iter().any(|t| t.is_empty());
    }
    // 语言名后面允许跟 : 或空格，再接文件名 / 版本号（C++17）
    let lang: String = info
        .split(|c: char| c == ':' || c.is_whitespace())
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    tags.iter().any(|t| {
        let t: &str = *t;
        if t.is_empty() {
            return false;
        }
        if lang == t {
            return true;
        }
        // cpp17 / c++17 / cxx20 这类带版本后缀的写法也算命中；css / cmake 不算
        lang.strip_prefix(t)
            .map(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit() || c == '+'))
            .unwrap_or(false)
    })
}

/// 从围栏信息串里抠文件名："cpp src/math_utils.cpp" → src/math_utils.cpp
fn fence_filename(info: &str) -> Option<String> {
    let rest = info
        .split_once(|c: char| c == ':' || c.is_whitespace())
        .map(|(_, r)| r.trim())
        .unwrap_or("");
    if rest.is_empty() {
        return None;
    }
    let candidate = rest
        .split_whitespace()
        .next()
        .unwrap_or("")
        .trim_matches(|c| c == '`' || c == '"' || c == '\'');
    is_cpp_file_name(candidate).then(|| candidate.to_string())
}

/// 是否像一个 C++ 源/头文件名（用于识别 "// math_utils.cpp" 这类裸注释标注）
fn is_cpp_file_name(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    if lower.contains(' ') || lower.contains('=') {
        return false;
    }
    [".cpp", ".cc", ".cxx", ".c++", ".h", ".hpp", ".hxx", ".hh"]
        .iter()
        .any(|e| lower.ends_with(e))
}

/// 控制台程序强制 UTF-8：
///   1) 源码含中文时，确保有 `#include <windows.h>` 与 `#include <cstdlib>`
///   2) 在 `int main()` 函数体第一行注入 `SetConsoleOutputCP(CP_UTF8); SetConsoleCP(CP_UTF8);`
///
/// 乱码根因：源码 / 可执行字符集都是 UTF-8，但 Windows 控制台默认按 GBK（936）解码。
/// 直接调 Win32 API 切代码页，不依赖外部 `chcp.exe` —— PATH / PATHEXT 一旦被裁剪，
/// `system("chcp 65001")` 会报「'chcp' 不是内部或外部命令」，代码页没切成，中文全乱码。
/// GUI 程序（WinMain / CreateWindow）没有控制台，跳过以免干扰。
fn ensure_console_utf8(code: &str) -> String {
    // 幂等标记：新写法（SetConsoleOutputCP）与旧版注入的 chcp 都不再重复处理
    if code.contains("SetConsoleOutputCP") || code.contains("chcp 65001") {
        return code.to_string();
    }
    let lower = code.to_ascii_lowercase();
    if lower.contains("winmain") || lower.contains("createwindow") {
        return code.to_string();
    }
    // 没有中文就没有乱码风险，不往纯英文程序里塞东西
    let has_cjk = code
        .chars()
        .any(|c| matches!(c as u32, 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF));
    if !has_cjk {
        return code.to_string();
    }

    let src = add_windows_include(code);
    // system() 声明在 <cstdlib>；AI 常常只写 <iostream>，漏了会直接编译失败
    let mut src = if src.to_ascii_lowercase().contains("<cstdlib>")
        || src.to_ascii_lowercase().contains("<stdlib.h>")
    {
        src
    } else {
        format!("#include <cstdlib>\n{src}")
    };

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
        "\n    SetConsoleOutputCP(CP_UTF8); // WebToExeLhm 自动注入：控制台切 UTF-8，消除中文乱码\n    SetConsoleCP(CP_UTF8);\n",
    );
    src
}

/// 源码里是否已有「等待用户操作」的阻塞代码（有就不必再补 pause）。
fn has_blocking_exit(lower: &str) -> bool {
    const HOLDS: [&str; 12] = [
        "system(\"pause\"",
        "system(\"pause\")",
        "cin.get",
        "cin.ignore",
        "cin >>",
        "getchar",
        "_getch",
        "getch(",
        "kbhit",
        "scanf(",
        "getline(cin",
        "messagebox",
    ];
    HOLDS.iter().any(|h| lower.contains(h))
}

/// 找到 `int main` 的函数体区间（大括号起点 / 匹配的收尾大括号，字节偏移）。
/// 只在函数体内找 `return 0;`，避免误改 main 之后其他函数的 return。
fn main_body_range(code: &str) -> Option<(usize, usize)> {
    let lower = code.to_ascii_lowercase();
    let main_pos = lower.find("int main")?;
    let brace = main_pos + code[main_pos..].find('{')?;
    let mut depth = 0i32;
    for (i, ch) in code[brace..].char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some((brace, brace + i));
                }
            }
            _ => {}
        }
    }
    None
}

/// 无头 GUI（WinMain 入口）却没有任何消息循环 → 窗口会一闪而过，直接打回让 AI 重写。
/// 用 DialogBox / CreateDialog 自带模态循环的写法不算缺循环。
fn gui_missing_message_loop(code: &str) -> bool {
    let lower = code.to_ascii_lowercase();
    if !lower.contains("winmain") {
        return false;
    }
    // MessageBox / DialogBox 自带模态消息循环，不要求手写 while (GetMessage)
    const LOOPS: [&str; 6] = [
        "getmessage",
        "peekmessage",
        "dialogbox",
        "createdialog",
        "msgwaitformultipleobjects",
        "messagebox",
    ];
    !LOOPS.iter().any(|k| lower.contains(k))
}

/// M3 视觉质量铁律门禁：WinMain 窗口程序缺关键 UI 元素时返回缺口列表（非空 = 不合格，打回 AI 重写）。
/// 只针对「真实窗口应用」（WinMain + CreateWindow/CreateWindowEx）；对话框/控制台/非窗口跳过。
/// 每一项都是 cpp_gui 技能「视觉质量铁律」的硬性验收项，缺一即不合格。
fn gui_ui_quality_gaps(code: &str) -> Vec<String> {
    let lower = code.to_ascii_lowercase();
    // 仅真实窗口程序：WinMain 入口 + 用 CreateWindow 建窗
    if !lower.contains("winmain")
        || !(lower.contains("createwindowex") || lower.contains("createwindow"))
    {
        return Vec::new();
    }
    let mut gaps: Vec<String> = Vec::new();
    // 1) 应用图标：资源已由平台经 windres 嵌入为整数资源 ID 1，代码必须 LoadIcon + WM_SETICON
    if !lower.contains("loadicon") {
        gaps.push(
            "应用图标缺失：WNDCLASSEXW 里必须 wc.hIcon = wc.hIconSm = LoadIcon(hInstance, MAKEINTRESOURCE(1));\
             CreateWindowEx 后必须 SendMessage(hwnd, WM_SETICON, ICON_BIG/ICON_SMALL, (LPARAM)LoadIcon(hInstance, MAKEINTRESOURCE(1)));"
                .to_string(),
        );
    }
    // 2) 自定义浅色背景：必须处理 WM_ERASEBKGND 或 WM_CTLCOLORSTATIC 之一（CreateSolidBrush 浅色刷）
    if !lower.contains("wm_erasebkgnd") && !lower.contains("wm_ctlcolorstatic") {
        gaps.push(
            "自定义背景缺失：static HBRUSH 在 WM_CREATE 用 CreateSolidBrush(窗口背景色) 创建一次；\
             必须处理 WM_ERASEBKGND（FillRect 填满客户区）或 WM_CTLCOLORSTATIC（SetBkColor 后返回刷子），禁止系统默认白底。"
                .to_string(),
        );
    }
    // 3) 圆角窗口：CreateRoundRectRgn + SetWindowRgn 成对出现
    if !lower.contains("createroundrectrgn") || !lower.contains("setwindowrgn") {
        gaps.push(
            "圆角缺失：WM_CREATE 里 HRGN r = CreateRoundRectRgn(0,0,宽+1,高+1,28,28); SetWindowRgn(hwnd, r, TRUE);\
             （专业模式可 ≤8px，但 CreateRoundRectRgn 与 SetWindowRgn 必须成对出现）"
                .to_string(),
        );
    }
    // 4) 微软雅黑字体
    if !lower.contains("createfont") {
        gaps.push(
            "字体缺失：CreateFont(...\"微软雅黑\") 创建 HFONT，SendMessage(hwnd, WM_SETFONT, (WPARAM)hFont, TRUE) 绑定每个控件，\
             杜绝默认 System 字体锯齿。"
                .to_string(),
        );
    }
    gaps
}

/// 平台级物理注入：Win32 窗口程序缺图标/背景/圆角/字体时，自动按锚点顺序插入美化代码。
/// 设计哲学：**绝不打回 AI 重写**——能注入就注入（找到唯一锚点即插入），锚点匹配不到就给 WARN 放行。
/// 这是为了打破"视觉质量铁律死循环"：大模型生成 1.7 万字节代码，漏一个圆角就被无限打回。
///
/// 返回 (修改后代码, 注入/警告信息列表)：
///   - [FIX] 已物理注入 XXX 美化代码
///   - [WARN] 缺少 XXX 美化 API，已强制放行编译
pub fn inject_gui_beautifiers(code: &str) -> (String, Vec<String>) {
    let mut src = code.to_string();
    let mut msgs: Vec<String> = Vec::new();
    let gaps = gui_ui_quality_gaps(&src);
    if gaps.is_empty() {
        return (src, msgs);
    }
    let lower = src.to_ascii_lowercase();

    // --- 1) 应用图标 (wc.hIcon + WM_SETICON) ---
    if !lower.contains("loadicon") {
        let icon_ok = inject_hicon(&mut src) && inject_wm_seticon(&mut src);
        if icon_ok {
            msgs.push("[FIX] 已物理注入应用图标代码（wc.hIcon + WM_SETICON）".to_string());
        } else {
            msgs.push("[WARN] 缺少应用图标 LoadIcon API，已强制放行编译".to_string());
        }
    }

    // --- 2) 圆角窗口 (CreateRoundRectRgn + SetWindowRgn) ---
    if !lower.contains("createroundrectrgn") || !lower.contains("setwindowrgn") {
        let rgn_ok = inject_round_rgn(&mut src);
        if rgn_ok {
            msgs.push("[FIX] 已物理注入圆角窗口（CreateRoundRectRgn + SetWindowRgn）".to_string());
        } else {
            msgs.push("[WARN] 缺少圆角 CreateRoundRectRgn 美化 API，已强制放行编译".to_string());
        }
    }

    // --- 3) 微软雅黑字体 ---
    if !lower.contains("createfont") {
        let font_ok = inject_yahei_font(&mut src);
        if font_ok {
            msgs.push("[FIX] 已物理注入微软雅黑字体（CreateFont + WM_SETFONT）".to_string());
        } else {
            msgs.push("[WARN] 缺少 CreateFont 微软雅黑字体 API，已强制放行编译".to_string());
        }
    }

    // --- 4) 自定义背景刷 (WM_ERASEBKGND + WM_CTLCOLORSTATIC) ---
    if !lower.contains("wm_erasebkgnd") && !lower.contains("wm_ctlcolorstatic") {
        let brush_ok = inject_bg_brush(&mut src);
        if brush_ok {
            msgs.push(
                "[FIX] 已物理注入浅色背景刷（WM_ERASEBKGND + WM_CTLCOLORSTATIC）".to_string(),
            );
        } else {
            msgs.push(
                "[WARN] 缺少 WM_ERASEBKGND/WM_CTLCOLORSTATIC 自定义背景刷，已强制放行编译"
                    .to_string(),
            );
        }
    }

    (src, msgs)
}

/// 在 WNDCLASSEXW/WNDCLASSEX 初始化块里注入 hIcon 赋值。
/// 类变量名与 HINSTANCE 变量名都从源码提取；提取不到就放弃（绝不硬编码 hInstance/wc）。
fn inject_hicon(src: &mut String) -> bool {
    let Some(class_var) = extract_wndclass_var(src) else {
        return false;
    };
    let Some(inst_var) = extract_instance_var(src) else {
        return false;
    };
    let lower = src.to_ascii_lowercase();
    let anchor = format!("{}.hinstance", class_var.to_ascii_lowercase());
    let register_pos = lower.find("registerclass").unwrap_or(lower.len());

    // 首选锚点：wc.hInstance = ...; 之后、RegisterClassEx 之前
    if let Some(abs) = lower.find(&anchor) {
        if abs < register_pos {
            let line_end = src[abs..].find('\n').map(|i| abs + i).unwrap_or(src.len());
            let indent = indent_of(src, line_end);
            let insert = format!(
                "\n{indent}{class_var}.hIcon   = LoadIcon({inst_var}, MAKEINTRESOURCE(1));\n\
                 {indent}{class_var}.hIconSm = LoadIcon({inst_var}, MAKEINTRESOURCE(1));\n"
            );
            src.insert_str(line_end, &insert);
            return true;
        }
    }

    // 备选锚点：RegisterClassEx 之前一行，保证注册前生效
    if register_pos >= src.len() {
        return false;
    }
    let line_start = src[..register_pos].rfind('\n').map(|i| i + 1).unwrap_or(0);
    let indent = indent_of(src, line_start);
    let insert = format!(
        "{indent}{class_var}.hIcon   = LoadIcon({inst_var}, MAKEINTRESOURCE(1));\n\
         {indent}{class_var}.hIconSm = LoadIcon({inst_var}, MAKEINTRESOURCE(1));\n"
    );
    src.insert_str(line_start, &insert);
    true
}

/// 返回包含 pos 的那一行行首缩进。
fn indent_of(src: &str, pos: usize) -> String {
    let line_start = src[..pos].rfind('\n').map(|i| i + 1).unwrap_or(0);
    src[line_start..]
        .chars()
        .take_while(|c| *c == ' ' || *c == '\t')
        .collect()
}

/// 从 open 位置的 '(' 开始做括号配对，返回匹配 ')' 的字节下标。
/// 跳过字符串/字符字面量与 `//` 行注释，避免括号出现在 L"..." 文案里时错位。
fn find_matching_paren(src: &str, open: usize) -> Option<usize> {
    let bytes = src.as_bytes();
    let mut depth = 0i32;
    let mut i = open;
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == b'\\' {
                i += 2;
                continue;
            }
            if b == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        match b {
            b'"' | b'\'' => quote = Some(b),
            b'/' if i + 1 < bytes.len() && bytes[i + 1] == b'/' => {
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// 提取 WNDCLASSEXW/WNDCLASSEX 的变量名（如 `WNDCLASSEXW wc = ...` → `wc`）。
fn extract_wndclass_var(src: &str) -> Option<String> {
    let lower = src.to_ascii_lowercase();
    let p = lower.find("wndclassex")?;
    let rest = &src[p + "wndclassex".len()..];
    // 吃掉类型后缀 W / A / EXW 等，再取变量名
    let rest = rest.trim_start_matches(|c: char| c.is_ascii_alphanumeric());
    let rest = rest.trim_start();
    let name: String = rest
        .chars()
        .take_while(|c| c.is_alphanumeric() || *c == '_')
        .collect();
    let first = name.chars().next()?;
    if !(first.is_ascii_alphabetic() || first == '_') {
        return None;
    }
    Some(name)
}

/// 提取 WinMain 第一个 HINSTANCE 形参名；未命名或找不到就返回 None（调用方应跳过注入）。
fn extract_instance_var(src: &str) -> Option<String> {
    let lower = src.to_ascii_lowercase();
    let p = lower.find("winmain")?;
    let open = src[p..].find('(').map(|i| p + i)?;
    let close = find_matching_paren(src, open)?;
    for part in src[open + 1..close].split(',') {
        let words: Vec<&str> = part.split_whitespace().collect();
        if !words.iter().any(|w| w.eq_ignore_ascii_case("hinstance")) {
            continue;
        }
        let name = *words
            .iter()
            .rev()
            .find(|w| !w.eq_ignore_ascii_case("hinstance"))?;
        let first = name.chars().next()?;
        if first.is_ascii_alphabetic() || first == '_' {
            return Some(name.to_string());
        }
    }
    None
}

/// 在 CreateWindowEx 调用语句的 `;` 之后注入 WM_SETICON。
/// 用括号配对定位调用结尾，多行 CreateWindowEx 也不会把语句插进参数表。
/// hwnd / hInstance 变量名都从源码提取，提取不到就放弃（调用方给 WARN 放行）。
fn inject_wm_seticon(src: &mut String) -> bool {
    let lower = src.to_ascii_lowercase();
    let Some(p) = lower.find("createwindowex") else {
        return false;
    };
    let Some(open) = src[p..].find('(').map(|i| p + i) else {
        return false;
    };
    let Some(close) = find_matching_paren(src, open) else {
        return false;
    };
    let Some(semi) = src[close..].find(';').map(|i| close + i) else {
        return false;
    };
    let Some(hwnd_var) = extract_hwnd_var(src) else {
        return false;
    };
    let Some(inst_var) = extract_instance_var(src) else {
        return false;
    };
    let indent = indent_of(src, p);
    let insert = format!(
        "\n{indent}// WebToExeLhm 自动注入：应用图标\n\
         {indent}SendMessage({hwnd_var}, WM_SETICON, ICON_BIG,   (LPARAM)LoadIcon({inst_var}, MAKEINTRESOURCE(1)));\n\
         {indent}SendMessage({hwnd_var}, WM_SETICON, ICON_SMALL, (LPARAM)LoadIcon({inst_var}, MAKEINTRESOURCE(1)));\n"
    );
    src.insert_str(semi + 1, &insert);
    true
}

/// 圆角窗口：定位 ShowWindow/UpdateWindow，在它之前用 GetClientRect 取真实客户区做圆角。
/// 找不到 hwnd 变量或两个锚点都缺失时返回 false（绝不把语句追加到文件末尾）。
fn inject_round_rgn(src: &mut String) -> bool {
    let Some(hwnd_var) = extract_hwnd_var(src) else {
        return false;
    };
    let lower = src.to_ascii_lowercase();
    let Some(pos) = lower
        .find("showwindow")
        .or_else(|| lower.find("updatewindow"))
    else {
        return false;
    };
    let line_start = src[..pos].rfind('\n').map(|i| i + 1).unwrap_or(0);
    let indent = indent_of(src, line_start);
    let insert = format!(
        "{indent}// WebToExeLhm 自动注入：圆角窗口\n\
         {indent}RECT __wte_rc; GetClientRect({hwnd_var}, &__wte_rc);\n\
         {indent}SetWindowRgn({hwnd_var}, CreateRoundRectRgn(0, 0, __wte_rc.right + 1, __wte_rc.bottom + 1, 28, 28), TRUE);\n"
    );
    src.insert_str(line_start, &insert);
    true
}

/// 提取 CreateWindowEx 赋值左侧的 HWND 变量名（`HWND hwnd = CreateWindowExW(...` → `hwnd`）。
/// 只认同行 `=` 前的标识符；返回值被丢弃（没有赋值）时返回 None。
fn extract_hwnd_var(src: &str) -> Option<String> {
    let lower = src.to_ascii_lowercase();
    let p = lower.find("createwindowex")?;
    let line_start = src[..p].rfind('\n').map(|i| i + 1).unwrap_or(0);
    let before = &src[line_start..p];
    let eq = before.rfind('=')?;
    let name: String = before[..eq]
        .trim_end()
        .chars()
        .rev()
        .take_while(|c| c.is_alphanumeric() || *c == '_')
        .collect::<Vec<char>>()
        .into_iter()
        .rev()
        .collect();
    let first = name.chars().next()?;
    if first.is_ascii_alphabetic() || first == '_' {
        Some(name)
    } else {
        None
    }
}

/// 定位 WndProc 函数定义，返回 (函数名下标, '(' 下标, ')' 下标)。
/// 跳过 `lpfnWndProc` 这类标识符内部的命中，且要求 ')' 之后紧跟 '{'（定义而非调用）。
fn find_wndproc_def(src: &str) -> Option<(usize, usize, usize)> {
    let lower = src.to_ascii_lowercase();
    let mut search = 0usize;
    while let Some(rel) = lower[search..].find("wndproc") {
        let p = search + rel;
        let word_start = src[..p]
            .chars()
            .last()
            .map_or(true, |c| !(c.is_alphanumeric() || c == '_'));
        if word_start {
            if let Some(open) = src[p..].find('(').map(|i| p + i) {
                if let Some(close) = find_matching_paren(src, open) {
                    if src[close + 1..].trim_start().starts_with('{') {
                        return Some((p, open, close));
                    }
                }
            }
        }
        search = p + "wndproc".len();
    }
    None
}

/// 提取 WndProc 第一个形参（HWND）的名字；形参未命名或找不到定义返回 None。
fn extract_wndproc_hwnd(src: &str) -> Option<String> {
    let (_, open, close) = find_wndproc_def(src)?;
    let first = src[open + 1..close].split(',').next()?;
    let words: Vec<&str> = first.split_whitespace().collect();
    if words.len() < 2 {
        return None;
    }
    let name = words.last()?;
    let first_char = name.chars().next()?;
    if first_char.is_ascii_alphabetic() || first_char == '_' {
        Some(name.to_string())
    } else {
        None
    }
}

/// 微软雅黑字体：在 WM_CREATE 的 case 体内注入 CreateFont + WM_SETFONT。
/// 整段用 `{}` 包裹，避免 `switch` 里连写 case 时 "jump to case label crosses initialization"。
fn inject_yahei_font(src: &mut String) -> bool {
    let Some(hwnd_var) = extract_wndproc_hwnd(src) else {
        return false;
    };
    let lower = src.to_ascii_lowercase();
    let Some(case_pos) = lower.find("case wm_create") else {
        return false;
    };
    let Some(break_rel) = lower[case_pos..].find("break") else {
        return false;
    };
    let line_start = src[..case_pos + break_rel]
        .rfind('\n')
        .map(|i| i + 1)
        .unwrap_or(0);
    let line_indent = indent_of(src, line_start);
    let block_indent = format!("{line_indent}    ");

    let insert = format!(
        "{line_indent}// WebToExeLhm 自动注入：微软雅黑字体\n\
         {line_indent}{{\n\
         {block_indent}static HFONT __wte_font = CreateFont(-18,0,0,0,FW_BOLD,0,0,0,\n\
         {block_indent}    GB2312_CHARSET,OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,\n\
         {block_indent}    CLEARTYPE_QUALITY,DEFAULT_PITCH,\"微软雅黑\");\n\
         {block_indent}SendMessage({hwnd_var}, WM_SETFONT, (WPARAM)__wte_font, TRUE);\n\
         {line_indent}}}\n"
    );
    src.insert_str(line_start, &insert);
    true
}

/// 浅色背景刷：在 WndProc 的 switch(message) 里 default: 之前插入
/// WM_ERASEBKGND + WM_CTLCOLORSTATIC 两个 case。
/// 刷子由各 case 块内的 static 懒创建，**不依赖外部符号**，保证「插了 case 就一定有刷子」。
fn inject_bg_brush(src: &mut String) -> bool {
    inject_erase_brush_cases(src)
}

/// 从 from 起找 `default :` 标签位置，跳过 `CW_USEDEFAULT` 之类标识符内部的 "default"。
fn find_default_label(src: &str, from: usize) -> Option<usize> {
    let lower = src.to_ascii_lowercase();
    let mut search = from;
    while let Some(rel) = lower[search..].find("default") {
        let p = search + rel;
        let word_start = src[..p]
            .chars()
            .last()
            .map_or(true, |c| !(c.is_alphanumeric() || c == '_'));
        if word_start && src[p + "default".len()..].trim_start().starts_with(':') {
            return Some(p);
        }
        search = p + "default".len();
    }
    None
}

/// 在 WndProc 的 switch(message) 里 default: 之前插入 WM_ERASEBKGND + WM_CTLCOLORSTATIC 两个 case。
/// 找不到 WndProc / switch / default 都返回 false（宁可 WARN 放行，也不插到错误位置）。
fn inject_erase_brush_cases(src: &mut String) -> bool {
    let Some((_, _, params_close)) = find_wndproc_def(src) else {
        return false;
    };
    let lower = src.to_ascii_lowercase();
    // 只认 WndProc 形参之后的第一个 switch，避免命中 WinMain 或其它函数里的 switch
    let Some(switch_rel) = lower[params_close..].find("switch") else {
        return false;
    };
    let switch_pos = params_close + switch_rel;
    let Some(brace_rel) = lower[switch_pos..].find('{') else {
        return false;
    };
    let brace_open = switch_pos + brace_rel;
    let Some(default_abs) = find_default_label(src, brace_open) else {
        return false;
    };
    let default_line_start = src[..default_abs].rfind('\n').map(|i| i + 1).unwrap_or(0);
    let line_indent = indent_of(src, default_line_start);
    let block_indent = format!("{line_indent}    ");

    let insert = format!(
        "{line_indent}// WebToExeLhm 自动注入：浅色背景刷处理\n\
         {line_indent}case WM_ERASEBKGND: {{\n\
         {block_indent}static HBRUSH __wte_bg = CreateSolidBrush(RGB(248, 250, 252));\n\
         {block_indent}FillRect((HDC)wParam, NULL, __wte_bg);\n\
         {block_indent}return 1;\n\
         {line_indent}}}\n\
         {line_indent}case WM_CTLCOLORSTATIC: {{\n\
         {block_indent}static HBRUSH __wte_bg2 = CreateSolidBrush(RGB(248, 250, 252));\n\
         {block_indent}SetBkColor((HDC)wParam, RGB(248, 250, 252));\n\
         {block_indent}return (LRESULT)__wte_bg2;\n\
         {line_indent}}}\n"
    );
    src.insert_str(default_line_start, &insert);
    true
}

/// 控制台程序防秒退：main 结束前没有任何阻塞/暂停代码 → 物理补 `system("pause")`，
/// 并在缺少 `<cstdlib>` 时补上（system 的声明所在）。
/// 返回 Some(新代码) 表示确实注入；GUI / 已有阻塞 / 找不到 main 收尾时返回 None。
fn ensure_no_fast_exit(code: &str) -> Option<String> {
    let lower = code.to_ascii_lowercase();
    // GUI 程序没有控制台，pause 毫无意义
    if lower.contains("winmain") || lower.contains("createwindow") {
        return None;
    }
    if has_blocking_exit(&lower) {
        return None;
    }
    let (brace, end) = main_body_range(code)?;
    // 只用 main 函数体范围内的最后一个 return 0;（没有就按函数体收尾补）
    let rel = code[brace..end].to_ascii_lowercase().rfind("return 0");
    let idx = match rel {
        Some(p) => brace + p,
        None => end,
    };
    let mut src = code.to_string();
    let line_start = src[..idx].rfind('\n').map(|i| i + 1).unwrap_or(0);
    let indent: String = src[line_start..idx]
        .chars()
        .take_while(|c| *c == ' ' || *c == '\t')
        .collect();
    src.insert_str(
        idx,
        &format!("system(\"pause\"); // WebToExeLhm 自动注入：防止控制台程序闪退\n{indent}"),
    );
    let lower_src = src.to_ascii_lowercase();
    if !(lower_src.contains("<cstdlib>") || lower_src.contains("<stdlib.h>")) {
        src = format!("#include <cstdlib>\n{src}");
    }
    Some(src)
}

/// C++ 源码中典型的 GBK 乱码特征。
///
/// 这些组合几乎只可能来自编码错乱（把 UTF-8 中文按 GBK 解码后再写回源码），
/// 正常中文文案不会自然出现；命中即拒绝落盘，交给 AI 重新输出。
const CPP_MOJIBAKE_FEATURES: [&str; 11] = [
    "锟斤拷",
    "烫烫烫",
    "屯屯屯",
    "锘匡",
    "鎵",
    "绠€",
    "闅惧害",
    "鍒囨崲",
    "閫€鍑",
    "鈭?",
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
        let end = code[p..]
            .find('\n')
            .map(|i| p + i + 1)
            .unwrap_or(code.len());
        return format!("{}#include <windows.h>\n{}", &code[..end], &code[end..]);
    }
    format!("#include <windows.h>\n{}", code)
}

/// 确保 H5 页面带 viewport（手机适配）：缺失时插到 <head> 之后，无 <head> 则插到最前。
fn ensure_viewport_meta(html: &str) -> String {
    const VIEWPORT: &str =
        r#"<meta name="viewport" content="width=device-width, initial-scale=1.0">"#;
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
    if html_tag_unclosed(&lower, "script") {
        return Some("存在未闭合的 <script> 标签（输出被截断，JS 不会执行）");
    }
    if html_tag_unclosed(&lower, "style") {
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

/// 检测 `<tag>` 是否未闭合（HTML raw text 感知）。
///
/// `<script>/<style>` 的内容是 raw text：真正的标签只有开 `<tag>` 和第一个 `</tag>`，
/// 内容里出现的 `<tag` 字样（如 JS 字符串 `'<script src="...">'`、动态注入脚本）
/// **不是标签**。旧实现用 `matches("<tag").count()` 子串计数，会把 JS 里的 `<tag`
/// 误计为开标签，虚增计数导致「完整页面被误报未闭合」。本函数逐个真实开标签
/// 找它的闭合，找不到才判定未闭合——彻底消除 JS/样式内容污染。
fn html_tag_unclosed(lower: &str, tag: &str) -> bool {
    let open_marker = format!("<{tag}");
    let close_marker = format!("</{tag}>");
    let mut rest = lower;
    loop {
        let Some(idx) = rest.find('<') else {
            return false;
        };
        rest = &rest[idx..];
        if rest.starts_with(&open_marker) && tag_boundary(&rest[open_marker.len()..]) {
            // 真实开标签：raw text 直到第一个 </tag>（HTML 规范：第一个即结束）
            match rest[open_marker.len()..].find(&close_marker) {
                Some(j) => rest = &rest[open_marker.len() + j + close_marker.len()..],
                None => return true, // 无闭合 → 未闭合
            }
        } else if rest.starts_with(&close_marker) {
            // 孤立闭合（无匹配开标签）：跳过，避免死循环
            rest = &rest[close_marker.len()..];
        } else {
            rest = &rest[1..];
        }
    }
}

/// `<tag` 后必须是标签边界：`>`、空格、`/`、`\t`、`\n`、`\r` 或结尾。
/// 避免把 `<scripting>`、`<styleguide>` 这类前缀同形的词误当标签。
fn tag_boundary(after: &str) -> bool {
    match after.chars().next() {
        None => true,
        Some(c) => matches!(c, '>' | ' ' | '/' | '\t' | '\n' | '\r'),
    }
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
/* WebToExeLhm 注入 · JS 错误浮层：打包后的程序在独立浏览器里运行，报错无法回传平台 */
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
      bar.textContent = '[' + kind + '] ' + msg + (extra ? '\n' + extra : '') + '\n（WebToExeLhm 调试提示，可发送控制台报错以定位问题）';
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
    haystack[from..]
        .iter()
        .position(|&b| b == target)
        .map(|p| from + p)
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
    format!(
        "{}\n    {}{}",
        &html[..head_pos],
        meta_text,
        &removed[head_pos..]
    )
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
        if trimmed.len() >= 8 && trimmed[..5].eq_ignore_ascii_case("HTTP/") {
            // 简单验证：HTTP/1.1 200 OK
            let rest = &trimmed[5..];
            if let Some(space) = rest.find(' ') {
                let version = &rest[..space];
                let status_code = &rest[space + 1..];
                let valid_version = version.contains('.')
                    && version.chars().all(|c| c.is_ascii_digit() || c == '.');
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
                && key
                    .chars()
                    .next()
                    .map_or(false, |c| c.is_ascii_alphabetic())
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

/// C++ 编译单元强特征（兼容抓取结果带 BOM、以及 `# include` 这种带空格写法）。
/// 只要命中，就绝不能把这段代码交给 HTML 校验：纯网页不会出现 `#include` / `WinMain`。
fn cpp_strong_marker(code: &str) -> bool {
    let lower = code.trim_start_matches('\u{feff}').to_ascii_lowercase();
    let has_directive = |name: &str| {
        lower.lines().any(|line| {
            let Some(rest) = line.trim_start().strip_prefix('#') else {
                return false;
            };
            rest.trim_start().starts_with(name)
        })
    };
    has_directive("include")
        || has_directive("pragma")
        || lower.contains("int main(")
        || lower.contains("int main (")
        || lower.contains("winmain")
        || lower.contains("std::cout")
}

/// 代码内容嗅探：不信任当前挂载的技能（技能可能残留或切错），按代码特征判断真实语言。
///
/// 返回 `Some("cpp" | "html" | "python")`；`None` 表示特征不明显，沿用调用方声明。
/// 判定顺序按「强特征优先」：C++ 的 `#include` / `WinMain` 等绝不会出现在纯网页里，
/// 所以先判 C++；再判 HTML 文档结构；最后才用 Python 关键字兜底。
fn sniff_code_language(code: &str) -> Option<&'static str> {
    // 抓取结果可能带 BOM：不先剥掉会让「行首 #include」判定落空
    let lower = code.trim_start_matches('\u{feff}').to_ascii_lowercase();
    let line_starts = |needle: &str| {
        lower
            .lines()
            .any(|line| line.trim_start().starts_with(needle))
    };
    // C++：编译单元特征（含 // filename=xxx.cpp 标注）
    let cpp_file_annotation = lower.lines().take(10).any(|line| {
        let t = line.trim_start();
        let Some(rest) = t.strip_prefix("//") else {
            return false;
        };
        let rest = rest.trim_start();
        ["filename=", "file=", "srcfile="].iter().any(|p| {
            rest.strip_prefix(p)
                .map(|name| {
                    let n = name.trim().to_ascii_lowercase();
                    n.ends_with(".cpp")
                        || n.ends_with(".cc")
                        || n.ends_with(".cxx")
                        || n.ends_with(".h")
                })
                .unwrap_or(false)
        })
    });
    if cpp_strong_marker(code) || cpp_file_annotation {
        return Some("cpp");
    }
    // HTML：必须是真正的文档结构标签（单个 <div> 片段不算）
    if lower.contains("<!doctype") || lower.contains("<html") || lower.contains("<body") {
        return Some("html");
    }
    // Python：排除 JS/前端工程（import/from 在 React/Vue 代码里同样常见）
    let js_like = lower.contains("=>")
        || lower.contains("</")
        || lower.contains("jsx")
        || lower.contains("tsx")
        || lower.contains("document.")
        || lower.contains("window.");
    if !js_like
        && (line_starts("def ")
            || lower.contains("print(")
            // 纯 import 的 Python 片段：Python 几乎不用 ; 和 {，用这两个符号排除 JS/TS
            || (line_starts("import ") && !lower.contains(';') && !lower.contains('{')))
    {
        return Some("python");
    }
    None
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
/// 「整行就是一个文件名标注」才返回文件名；行里还有别的代码则返回 None。
/// 支持：`// filename=src/a.cpp`、`// file: a.h`、`// src/util.cpp`、`===== src/b.cpp =====`
fn pure_marker(line: &str) -> Option<String> {
    let t = line.trim();
    if t.is_empty() {
        return None;
    }
    let core: &str = if t.starts_with("=====") {
        t.trim_matches('=')
    } else if let Some(r) = t.strip_prefix("//") {
        r
    } else if let Some(r) = t.strip_prefix("/*") {
        r.trim_end_matches("*/")
    } else if let Some(r) = t.strip_prefix('*') {
        r
    } else {
        return None;
    };
    let core = core.trim();
    let lower = core.to_ascii_lowercase();
    let mut rest = core;
    for key in ["filename", "srcfile", "filepath", "path", "file"] {
        if lower.starts_with(key) {
            // key 全是 ASCII，字节下标即字符边界
            rest = core[key.len()..].trim();
            break;
        }
    }
    let rest = rest
        .trim_start_matches(|c: char| c == '=' || c == ':' || c.is_whitespace())
        .trim_matches(|c| c == '`' || c == '"' || c == '\'')
        .trim();
    is_cpp_file_name(rest).then(|| rest.to_string())
}

/// 按「单独一行的文件名标注」切分整段代码（忽略 ``` 围栏行）。
/// 少于 2 个文件时返回空，调用方继续走围栏/单文件逻辑。
fn split_by_filename_lines(code: &str) -> Vec<(String, String)> {
    let mut files: Vec<(String, String)> = Vec::new();
    let mut current: Option<(String, Vec<&str>)> = None;
    for line in code.lines() {
        if line.trim().starts_with("```") {
            continue;
        }
        if let Some(name) = pure_marker(line) {
            if let Some((p, lines)) = current.take() {
                files.push((p, lines.join("\n").trim().to_string()));
            }
            current = Some((name, Vec::new()));
            continue;
        }
        if let Some((_, lines)) = current.as_mut() {
            lines.push(line);
        }
    }
    if let Some((p, lines)) = current.take() {
        files.push((p, lines.join("\n").trim().to_string()));
    }
    files.retain(|(_, body)| !body.trim().is_empty());
    files
}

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
        if let Some(name) = filename_from_comment(stripped) {
            let remaining: Vec<&str> = lines.iter().skip(i + 1).copied().collect();
            let body = remaining.join("\n");
            return (Some(name), body.trim_start_matches('\n').to_string());
        }
        // 第一行不是注释也不是分隔行 → 没有标注（不再往下猜，避免把正文注释误当文件名）
        let is_comment_like = stripped.starts_with("//")
            || stripped.starts_with("/*")
            || stripped.starts_with('*')
            || stripped.starts_with("=====");
        if !is_comment_like {
            break;
        }
    }
    (None, block.to_string())
}

/// 从一行注释里抠出文件名。支持的写法（模型输出五花八门，全都得认）：
/// `// filename=src/a.cpp`、`// file: src/a.cpp`、`// path = a.h`、
/// `/* src/a.cpp */`、`// src/a.cpp`、`// math_utils.h`、`===== src/a.cpp =====`
fn filename_from_comment(line: &str) -> Option<String> {
    let s = line.trim();
    if let Some(inner) = s.strip_prefix("=====") {
        let name = inner.trim_matches('=').trim();
        if is_cpp_file_name(name) {
            return Some(name.to_string());
        }
    }
    let body = s
        .trim_start_matches("//")
        .trim_start_matches("/*")
        .trim_end_matches("*/")
        .trim();
    // key = value / key: value 形式
    for key in [
        "filename",
        "file",
        "srcfile",
        "path",
        "filepath",
        "file name",
    ] {
        let lower = body.to_ascii_lowercase();
        if !lower.starts_with(key) {
            continue;
        }
        let rest = body[key.len()..]
            .trim_start_matches(|c: char| c == '=' || c == ':' || c.is_whitespace());
        let name = rest.trim_matches(|c| c == '`' || c == '"' || c == '\'');
        if is_cpp_file_name(name) {
            return Some(name.to_string());
        }
    }
    // 裸文件名注释：// src/math_utils.cpp
    let bare = body.trim_matches(|c| c == '`' || c == '"' || c == '\'');
    if is_cpp_file_name(bare) {
        return Some(bare.to_string());
    }
    None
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
/// 单文件读取硬上限（大文件防爆）：单个文件超过此值强制截断 + 警告，
/// 防止超大文件（>2MB）被整体读入内存导致前端内存溢出。
const MAX_FILE_READ_BYTES: usize = 2 * 1024 * 1024;
const MAX_CONTEXT_FILES: usize = 32;

/// 统计扫描（audit_project_stats / analyze_project 回传真实规模）的文件上限。
/// 与「喂模型上下文」的 MAX_CONTEXT_FILES 解耦：28 万行级的真项目动辄 300+ 源码文件，
/// 若沿用 32 预算做统计，报告与大屏的数字会被截断成 32，用户看到的规模是假的。
const MAX_STAT_FILES: usize = 20_000;
/// history.json 最多保留的快照数量
const HISTORY_MAX_ENTRIES: usize = 20;

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SourceFile {
    /// 相对项目根路径，如 src/main.cpp
    pub path: String,
    pub code: String,
    pub bytes: usize,
    /// 磁盘原文 sha256（对「完整文件」算，不受下面 code 截断影响）。
    /// 前端把它当「我读到的那份版本」，写回时作为 expect_sha 传回来做 CAS 比对；
    /// 拿不到（文件读失败）时为空串，等价于不做校验。
    #[serde(default)]
    pub sha: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceBundle {
    pub files: Vec<SourceFile>,
    pub total_bytes: usize,
    /// 源码总量超过上限，已按文件顺序截断
    pub truncated: bool,
    /// 截断/防爆警告（如「文件 X 超过 2MB 已截断」），供前端展示与排查
    #[serde(default)]
    pub warnings: Vec<String>,
}

/// 按字节上限截断字符串（UTF-8 边界安全），返回（截断后内容，是否发生截断）。
///
/// 大文件防爆的核心纯函数：`code.len() > max_bytes` 时在不超过 `max_bytes` 的
/// 最大字符边界截断，绝不破坏多字节 UTF-8 字符；未超限原样返回。
fn truncate_code(code: &str, max_bytes: usize) -> (String, bool) {
    if code.len() <= max_bytes {
        return (code.to_string(), false);
    }
    let cut = code
        .char_indices()
        .find(|(i, _)| *i >= max_bytes)
        .map(|(i, _)| i)
        .unwrap_or(code.len());
    (code[..cut].to_string(), true)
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
        path.extension()
            .and_then(|x| x.to_str())
            .map(|x| x.to_ascii_lowercase())
            .as_deref(),
        Some("cpp")
            | Some("cc")
            | Some("cxx")
            | Some("c++")
            | Some("h")
            | Some("hpp")
            | Some("hh")
            | Some("hxx")
            | Some("py")
            | Some("pyw")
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
                sha: String::new(),
            })
        })
        .collect();
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

/// 兜底读取：`<root>/src/` 里没有可识别源码时（前端项目 / 源码直接放在根目录），
/// 在整个项目根递归扫描全量语言（含 html/js/css/vue/ts…），让 list_dir / read_file
/// 也能分析任意项目，而不是返回空目录。
/// 噪声目录（node_modules/.git/target 等）剪枝；单文件超 2MB 截断。
fn read_all_source_files(root: &Path) -> Vec<SourceFile> {
    let mut out: Vec<SourceFile> = Vec::new();
    let walker = walkdir::WalkDir::new(root)
        .follow_links(false)
        .max_depth(8)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            !(e.file_type().is_dir() && is_noise_dir(&e.file_name().to_string_lossy()))
        })
        .filter_map(|e| e.ok());
    for f in walker {
        if out.len() >= MAX_CONTEXT_FILES {
            break;
        }
        if !f.file_type().is_file() || !is_probe_source_ext(f.path()) {
            continue;
        }
        let rel = f
            .path()
            .strip_prefix(root)
            .unwrap_or(f.path())
            .to_string_lossy()
            .replace('\\', "/");
        if is_noise_file(&rel) {
            continue;
        }
        let Ok(mut code) = std::fs::read_to_string(f.path()) else {
            continue;
        };
        if code.len() > MAX_FILE_READ_BYTES {
            code = truncate_code(&code, MAX_FILE_READ_BYTES).0;
        }
        out.push(SourceFile {
            path: rel,
            bytes: code.len(),
            code,
            sha: String::new(),
        });
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

/// 全量统计扫描：整个项目根递归、剪枝噪声目录，但**不套用** MAX_CONTEXT_FILES 预算，
/// 用于 audit_project_stats 与 analyze_project 回传真实规模（文件数 / 行数 / 字节数 / 语言分布）。
/// 与 read_all_source_files 的区别：后者服务「喂模型 32 文件」的上下文读取，本函数只服务统计，
/// 上限用 MAX_STAT_FILES，避免 300+ 源码文件的真实项目被统计成「只有 32 个文件」。
fn scan_all_source_files(root: &Path) -> Vec<SourceFile> {
    let mut out: Vec<SourceFile> = Vec::new();
    let walker = walkdir::WalkDir::new(root)
        .follow_links(false)
        .max_depth(8)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            !(e.file_type().is_dir() && is_noise_dir(&e.file_name().to_string_lossy()))
        })
        .filter_map(|e| e.ok());
    for f in walker {
        if out.len() >= MAX_STAT_FILES {
            break;
        }
        if !f.file_type().is_file() || !is_probe_source_ext(f.path()) {
            continue;
        }
        let rel = f
            .path()
            .strip_prefix(root)
            .unwrap_or(f.path())
            .to_string_lossy()
            .replace('\\', "/");
        if is_noise_file(&rel) {
            continue;
        }
        let Ok(code) = std::fs::read_to_string(f.path()) else {
            continue;
        };
        out.push(SourceFile {
            path: rel,
            bytes: code.len(),
            code,
            sha: String::new(),
        });
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

/// 判断 root 是否像「多目录源码工程」（前端 + 后端分离，如 WebToExeLhm 的 app/src + src-tauri）。
/// 这类工程的真实代码不在根 src/ 下，若仍按 src/ 约定读，list_dir/analyze 只会扫到
/// 根 src 的零散文件，漏掉 app/src、src-tauri 的几百个文件。
fn looks_like_full_project(root: &Path) -> bool {
    root.join("app").join("src").is_dir()
        || root.join("app").join("src-tauri").is_dir()
        || root.join("src-tauri").is_dir()
        || root.join("package.json").exists()
        || root.join("Cargo.toml").exists()
}

/// 先按 C++/Python 的 `src/` 约定读；多目录工程或 src/ 无结果时全量递归兜底，
/// 兼容前端/脚本/全栈项目。
fn read_project_files_smart(root: &Path) -> Vec<SourceFile> {
    if looks_like_full_project(root) {
        return read_all_source_files(root);
    }
    let narrow = read_source_files(root);
    if narrow.is_empty() {
        read_all_source_files(root)
    } else {
        narrow
    }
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

/// read_project_sources({ root }) -> { files, totalBytes, truncated, warnings }
///
/// 供 agent.ts 在每次发送需求前读取项目历史代码，包装进「系统指令 + 旧代码 + 新需求」。
/// 大文件防爆：单文件 >2MB 强制截断（warnings 记录），跨文件仍受 512KB 累计预算。
#[tauri::command]
pub async fn read_project_sources(root: String) -> Result<SourceBundle, AppError> {
    let root = security::validate_project_root(&root)?;
    let all = read_source_files(&root);
    let mut files: Vec<SourceFile> = Vec::new();
    let mut total = 0usize;
    let mut truncated = false;
    let mut warnings: Vec<String> = Vec::new();
    for mut f in all {
        if files.len() >= MAX_CONTEXT_FILES {
            truncated = true;
            break;
        }
        // 1) 单文件 2MB 硬上限（大文件防爆：防止超大文件整体读入内存撑爆前端）
        if f.code.len() > MAX_FILE_READ_BYTES {
            let (c, _t) = truncate_code(&f.code, MAX_FILE_READ_BYTES);
            f.code = c;
            f.bytes = f.code.len();
            truncated = true;
            warnings.push(format!(
                "文件 {} 超过 2MB，已截断（防前端内存溢出）",
                f.path
            ));
            log::warn!("read_project_sources 单文件超 2MB 截断: {}", f.path);
        }
        // 2) 跨文件累计预算（Prompt 膨胀防线）
        let remain = MAX_CONTEXT_BYTES.saturating_sub(total);
        if f.code.len() > remain {
            let (c, _t) = truncate_code(&f.code, remain);
            f.code = c;
            f.bytes = f.code.len();
            truncated = true;
            warnings.push(format!("文件 {} 超过上下文预算，已截断", f.path));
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
        warnings,
    })
}

// ---------- 项目目录体检（平台的「第一只眼睛」） ----------

/// 体检一个候选项目目录：它是不是真的「项目源码目录」，还是被误选成了程序安装目录。
///
/// 背景：用户让平台"分析项目"时，平台此前从不体检所选目录，直接把
/// `read_project_sources` 的结果（可能 0 个文件）喂给模型，模型拿到空上下文后
/// 反过来追问用户"您想分析哪方面"——完全没按用户要求来。
/// 体检让平台**选完目录就知道**：0 源码、或命中程序安装目录特征，当场拦下并提示，
/// 不让模型在空上下文里瞎猜。
///
/// 与 [`read_source_files`] 的区别：后者只为平台自建的 C++ 工程服务（只扫 `src/`、
/// 只认 C++/Python 扩展名）；体检必须认**全量语言**、扫**整个项目根**，因为它要回答
/// "这个目录是不是项目"而非"这个项目能不能编译"。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootProbe {
    /// 目录是否存在且可访问
    pub exists: bool,
    /// 扫到的源码文件数（全量扩展名，限深 6 层、限 2 万文件）
    pub source_files: usize,
    /// 顶层条目数
    pub top_entries: usize,
    /// 顶层条目预览（最多 12 项），供前端提示用户核对
    pub preview: Vec<String>,
    /// 递归源码文件名样本（最多 12 项，相对项目根的路径）。
    /// preview 只含顶层条目，源码常在 `src/` 下一层；前端判「新旧产物语言」需要它。
    #[serde(default)]
    pub source_sample: Vec<String>,
    /// 按顶层目录聚合的源码文件数（最多 12 组，降序）。
    /// 只读分析的模型常靠反复 list_dir 摸布局；一次体检就能给出「哪个目录大」，
    /// 让它直接用 prefix 精确读取，而不是烧满轮次换前缀试探（真机 12-05）。
    #[serde(default)]
    pub top_dirs: Vec<RootProbeDir>,
    /// 是否命中「程序安装目录」特征
    pub looks_like_install_dir: bool,
    /// 是否是平台自身的源码目录（app/ 或仓库根）：绝不能再当项目根去构建
    #[serde(default)]
    pub looks_like_platform_source: bool,
    /// 结论说明（空 = 正常；非空 = 选错目录的具体原因）
    pub reason: String,
}

/// 顶层目录的源码文件计数（相对项目根；`.` 表示根目录下的散装文件）。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootProbeDir {
    pub path: String,
    pub files: usize,
}

/// 体检用的全量源码扩展名：不止 C++/Python，凡能被人读、能进 Prompt 的语言都算。
fn is_probe_source_ext(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|x| x.to_str())
            .map(|x| x.to_ascii_lowercase())
            .as_deref(),
        Some("c")
            | Some("cpp")
            | Some("cc")
            | Some("cxx")
            | Some("c++")
            | Some("h")
            | Some("hpp")
            | Some("hh")
            | Some("hxx")
            | Some("py")
            | Some("pyw")
            | Some("js")
            | Some("jsx")
            | Some("ts")
            | Some("tsx")
            | Some("mjs")
            | Some("cjs")
            | Some("vue")
            | Some("svelte")
            | Some("html")
            | Some("htm")
            | Some("css")
            | Some("scss")
            | Some("less")
            | Some("json")
            | Some("md")
            | Some("mdx")
            | Some("rs")
            | Some("go")
            | Some("java")
            | Some("kt")
            | Some("swift")
            | Some("cs")
            | Some("rb")
            | Some("php")
            | Some("sh")
            | Some("ps1")
            | Some("yml")
            | Some("yaml")
            | Some("toml")
            | Some("ini")
    )
}

/// 程序安装目录特征识别：命中即返回原因说明。
///
/// 这类目录里可能有 .exe / .asar / 大量二进制，但没有任何源码。用户误选后 AI
/// 只会拿到空上下文，然后反问一堆无关问题。
fn install_dir_reason(root: &Path) -> Option<&'static str> {
    // 安装目录最硬的标志：目录里躺着平台自己的可执行文件。D:\WebToExeLhm 这类自定义
    // 安装路径不在 Program Files / AppData 下，靠路径模式永远识别不出来，但 exe 一定在。
    if root.join("web-to-exe.exe").is_file() {
        return Some("目录含 web-to-exe.exe（WebToExeLhm 安装目录，不是项目源码）");
    }
    let p = root
        .to_string_lossy()
        .to_ascii_lowercase()
        .replace('/', "\\");
    if p.contains("\\program files") {
        return Some("位于 Program Files 下（系统程序安装目录）");
    }
    if p.contains("\\appdata\\local\\programs\\") {
        return Some("位于 AppData\\Local\\Programs 下（绿色/便携软件安装目录）");
    }
    if p.contains("\\appdata\\roaming\\") {
        return Some("位于 AppData\\Roaming 下（应用私有配置目录）");
    }
    None
}

/// probe_project_root({ root }) -> { exists, sourceFiles, topEntries, preview,
///                                  looksLikeInstallDir, reason }
///
/// 纯只读、无副作用，可对任意路径调用（不调 `validate_project_root` 的合法性校验，
/// 因为体检的目的正是发现"这根本不是合法项目根"）。
#[tauri::command]
pub async fn probe_project_root(root: String) -> Result<RootProbe, AppError> {
    let path = std::path::PathBuf::from(&root);
    if !path.is_dir() {
        return Ok(RootProbe {
            exists: false,
            source_files: 0,
            top_entries: 0,
            preview: Vec::new(),
            source_sample: Vec::new(),
            top_dirs: Vec::new(),
            looks_like_install_dir: false,
            looks_like_platform_source: false,
            reason: "目录不存在或无法访问".into(),
        });
    }
    let install = install_dir_reason(&path);
    let platform = crate::security::platform_source_reason(&path);
    let mut source_files = 0usize;
    let mut top_entries = 0usize;
    let mut preview: Vec<String> = Vec::new();
    let mut source_sample: Vec<String> = Vec::new();
    let mut top_dir_counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut scanned = 0usize;
    // 与全量扫描同口径：备份/依赖/构建产物不算「当前项目源码」。
    // 尤其 .wte-backup 是 prepare_project_src 清理前的旧代码；把它算进来会让
    // 注入的「磁盘现状」与模型 list_dir 看到的对不上，模型陷入反复确认不写码。
    for e in walkdir::WalkDir::new(&path)
        .follow_links(false)
        .max_depth(6)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            !(e.file_type().is_dir() && is_noise_dir(&e.file_name().to_string_lossy()))
        })
        .filter_map(|e| e.ok())
    {
        scanned += 1;
        if scanned > 20_000 {
            break; // 防爆：2 万条目足够判定目录性质
        }
        if e.depth() == 0 {
            continue;
        }
        if e.depth() == 1 {
            top_entries += 1;
            if preview.len() < 12 {
                preview.push(e.file_name().to_string_lossy().to_string());
            }
        }
        if e.file_type().is_file() && is_probe_source_ext(e.path()) {
            source_files += 1;
            let rel = e
                .path()
                .strip_prefix(&path)
                .unwrap_or_else(|_| e.path())
                .to_string_lossy()
                .replace('\\', "/");
            // 顶层目录聚合：`src/a.cpp` → `src`；根目录散装文件 → `.`
            let group = if rel.contains('/') {
                rel.split('/').next().unwrap_or(".").to_string()
            } else {
                ".".to_string()
            };
            *top_dir_counts.entry(group).or_insert(0) += 1;
            if source_sample.len() < 12 {
                source_sample.push(rel);
            }
            if source_files >= 20_000 {
                break;
            }
        }
    }
    let mut top_dirs: Vec<RootProbeDir> = top_dir_counts
        .into_iter()
        .map(|(path, files)| RootProbeDir { path, files })
        .collect();
    top_dirs.sort_by(|a, b| b.files.cmp(&a.files).then_with(|| a.path.cmp(&b.path)));
    top_dirs.truncate(12);
    let looks_like_install_dir = install.is_some();
    let looks_like_platform_source = platform.is_some();
    let reason = if let Some(r) = install {
        r.to_string()
    } else if let Some(r) = platform {
        format!("{r}：不能作为构建项目根（产物会污染平台自身）；请选择独立项目目录")
    } else if source_files == 0 {
        "目录下没有找到任何源码文件（可能选错了目录，或该项目源码在其他位置）".to_string()
    } else {
        String::new()
    };
    Ok(RootProbe {
        exists: true,
        source_files,
        top_entries,
        preview,
        source_sample,
        top_dirs,
        looks_like_install_dir,
        looks_like_platform_source,
        reason,
    })
}

/// 全量源码扫描要跳过的噪声目录：这些目录里的文件不该进上下文（会爆预算且无信息量）。
/// `.wte-backup` 是 prepare_project_src 清理前的旧源码/旧产物备份，绝不能当成当前项目源码。
fn is_noise_dir(name: &str) -> bool {
    matches!(
        name,
        "node_modules"
            | ".git"
            | ".svn"
            | ".hg"
            | "target"
            | "dist"
            | "build"
            | "out"
            | "__pycache__"
            | ".venv"
            | "venv"
            | "env"
            | ".idea"
            | ".vscode"
            | ".next"
            | ".nuxt"
            | ".gradle"
            | ".cargo"
            | "Pods"
            | "vendor"
            | "obj"
            | "bin"
            | ".cache"
            | ".turbo"
            | ".wte-backup"
    )
}

/// 全量扫描要跳过的噪声文件：巨型生成物/锁文件不进上下文（预算留给真正的源码）。
fn is_noise_file(rel: &str) -> bool {
    let lower = rel.to_ascii_lowercase();
    lower.ends_with("package-lock.json")
        || lower.ends_with("pnpm-lock.yaml")
        || lower.ends_with("yarn.lock")
        || lower.ends_with("cargo.lock")
        || lower.ends_with(".min.js")
        || lower.ends_with(".min.css")
        || lower.ends_with(".map")
}

/// read_project_sources_all({ root }) -> SourceBundle
///
/// 与 [`read_project_sources`] 的区别：扫**整个项目根**而非只 `src/`，认**全量语言**
/// （`is_probe_source_ext`）而非只 C++/Python。供开发者模式「分析任意项目」使用——
/// 用户选一个前端/脚本项目目录也能把真实源码注入上下文，而不是得到「暂无源码文件」。
/// 噪声目录（node_modules/.git/target 等）整体剪枝；预算/防爆策略与 read_project_sources 一致。
#[tauri::command]
pub async fn read_project_sources_all(root: String) -> Result<SourceBundle, AppError> {
    let root = security::validate_project_root(&root)?;
    let mut files: Vec<SourceFile> = Vec::new();
    let mut total = 0usize;
    let mut truncated = false;
    let mut warnings: Vec<String> = Vec::new();
    let mut scanned = 0usize;
    let walker = walkdir::WalkDir::new(&root)
        .follow_links(false)
        .max_depth(8)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            if e.file_type().is_dir() && is_noise_dir(&e.file_name().to_string_lossy()) {
                return false; // 剪枝：整个噪声目录不进遍历
            }
            true
        })
        .filter_map(|e| e.ok());
    for f in walker {
        scanned += 1;
        if scanned > 60_000 || files.len() >= MAX_CONTEXT_FILES {
            truncated = true;
            break;
        }
        if !f.file_type().is_file() || !is_probe_source_ext(f.path()) {
            continue;
        }
        let rel = f
            .path()
            .strip_prefix(&root)
            .unwrap_or(f.path())
            .to_string_lossy()
            .replace('\\', "/");
        if is_noise_file(&rel) {
            continue;
        }
        let Ok(code) = std::fs::read_to_string(f.path()) else {
            continue;
        };
        let mut sf = SourceFile {
            path: rel,
            bytes: code.len(),
            code,
            sha: String::new(),
        };
        // 1) 单文件 2MB 硬上限（防前端内存溢出）
        if sf.code.len() > MAX_FILE_READ_BYTES {
            let (c, _t) = truncate_code(&sf.code, MAX_FILE_READ_BYTES);
            sf.code = c;
            sf.bytes = sf.code.len();
            truncated = true;
            warnings.push(format!(
                "文件 {} 超过 2MB，已截断（防前端内存溢出）",
                sf.path
            ));
        }
        // 2) 跨文件累计预算（Prompt 膨胀防线）
        let remain = MAX_CONTEXT_BYTES.saturating_sub(total);
        if sf.code.len() > remain {
            let (c, _t) = truncate_code(&sf.code, remain);
            sf.code = c;
            sf.bytes = sf.code.len();
            truncated = true;
            warnings.push(format!("文件 {} 超过上下文预算，已截断", sf.path));
        }
        total += sf.bytes;
        files.push(sf);
        if truncated {
            break;
        }
    }
    Ok(SourceBundle {
        files,
        total_bytes: total,
        truncated,
        warnings,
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
    /// 实际扫描的项目根（回传真实路径，杜绝「以为在扫源码、实则扫安装目录」）
    pub root: String,
    /// 源码文件数（显式回传，前端/模型可据此判断扫描是否落空）
    pub source_files: usize,
    /// 命中的顶层目录（如 app/src、app/src-tauri），一眼看出扫了哪些子树
    pub top_dirs: Vec<String>,
}

/// 汇总扫描命中的顶层目录（取路径前两段，如 app/src、app/src-tauri），最多 20 个。
fn collect_top_dirs(files: &[SourceFile]) -> Vec<String> {
    let mut set = std::collections::BTreeSet::new();
    for f in files {
        let rel = f.path.replace('\\', "/");
        let segs: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
        match segs.len() {
            0 => {}
            1 => {
                set.insert("(根)".to_string());
            }
            _ => {
                set.insert(format!("{}/{}", segs[0], segs[1]));
            }
        }
    }
    set.into_iter().take(20).collect()
}

/// 轻量全量清单：只取 (相对路径, 字节数)，不读文件内容。
/// 供 analyze_project / list_dir / grep 拿到**真实的全量文件集合**（1748 个而非 32 个），
/// 内容由 read_file / read_project_files 按需直读，不再从「32 文件上下文预算」里筛。
pub(crate) fn scan_project_file_list(root: &Path) -> Vec<(String, usize)> {
    let mut out: Vec<(String, usize)> = Vec::new();
    let walker = walkdir::WalkDir::new(root)
        .follow_links(false)
        .max_depth(8)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            !(e.file_type().is_dir() && is_noise_dir(&e.file_name().to_string_lossy()))
        })
        .filter_map(|e| e.ok());
    for f in walker {
        if out.len() >= MAX_STAT_FILES {
            break;
        }
        if !f.file_type().is_file() || !is_probe_source_ext(f.path()) {
            continue;
        }
        let rel = f
            .path()
            .strip_prefix(root)
            .unwrap_or(f.path())
            .to_string_lossy()
            .replace('\\', "/");
        if is_noise_file(&rel) {
            continue;
        }
        let len = f.metadata().map(|m| m.len() as usize).unwrap_or(0);
        out.push((rel, len));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// 与 [`collect_top_dirs`] 同口径，但入参是轻量清单的 (path, bytes)，避免为算目录再读全文。
fn collect_top_dirs_from_list(entries: &[(String, usize)]) -> Vec<String> {
    let mut set = std::collections::BTreeSet::new();
    for (rel, _) in entries {
        let p = rel.replace('\\', "/");
        let segs: Vec<&str> = p.split('/').filter(|s| !s.is_empty()).collect();
        match segs.len() {
            0 => {}
            1 => {
                set.insert("(根)".to_string());
            }
            _ => {
                set.insert(format!("{}/{}", segs[0], segs[1]));
            }
        }
    }
    set.into_iter().take(20).collect()
}

/// 从单份源码里提取核心签名：class/struct 声明 + 函数定义行（不含控制流语句）。
pub(crate) fn extract_signatures(code: &str) -> Vec<String> {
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
    let scan_root = root.to_string_lossy().to_string();
    // 全量轻量清单：list_dir / grep 据此看到 1700+ 真实文件（不再只见根目录 32 个辅助文件）。
    // 签名只对前 300 个文件生成，避免全量签名拖垮前端；path / bytes 一律全量回传。
    let entries = scan_project_file_list(&root);
    let source_files = entries.len();
    let total_bytes = entries.iter().map(|(_, b)| *b).sum();
    let top_dirs = collect_top_dirs_from_list(&entries);
    const SIGNATURE_LIMIT: usize = 300;
    let files = entries
        .into_iter()
        .enumerate()
        .map(|(i, (path, bytes))| AnalyzedFile {
            signatures: if i < SIGNATURE_LIMIT {
                std::fs::read_to_string(root.join(&path))
                    .map(|c| extract_signatures(&c))
                    .unwrap_or_default()
            } else {
                Vec::new()
            },
            path,
            bytes,
        })
        .collect();
    Ok(AnalyzeResult {
        files,
        total_bytes,
        root: scan_root,
        source_files,
        top_dirs,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LangStat {
    pub ext: String,
    pub files: usize,
    pub lines: usize,
}

/// 自检流水线第一步：确定性统计（文件数 / 行数 / 字节 / 语言分布），
/// 供 audit_project 模板直接生成「报告 + 数据大屏」，不再靠模型自由发挥。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditStats {
    pub root: String,
    pub files: usize,
    pub lines: usize,
    pub bytes: usize,
    pub languages: Vec<LangStat>,
    pub generated_at_ms: u64,
}

#[tauri::command]
pub async fn audit_project_stats(root: String) -> Result<AuditStats, AppError> {
    let root = security::validate_project_root(&root)?;
    let all = scan_all_source_files(&root);
    let mut map: std::collections::BTreeMap<String, (usize, usize)> =
        std::collections::BTreeMap::new();
    let mut lines = 0usize;
    let mut bytes = 0usize;
    for f in &all {
        let lc = f.code.lines().count();
        lines += lc;
        bytes += f.bytes;
        let ext = std::path::Path::new(&f.path)
            .extension()
            .map(|e| e.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        let entry = map.entry(ext).or_insert((0, 0));
        entry.0 += 1;
        entry.1 += lc;
    }
    let languages = map
        .into_iter()
        .map(|(ext, (files, lines))| LangStat { ext, files, lines })
        .collect();
    Ok(AuditStats {
        root: root.to_string_lossy().to_string(),
        files: all.len(),
        lines,
        bytes,
        languages,
        generated_at_ms: now_ms(),
    })
}

/// read_project_files({ root, paths }) -> { files, totalBytes, truncated, warnings }
///
/// Project RAG 第二步：只读取主脑点名要修改的文件，避免全量塞入 Prompt。
/// 大文件防爆：单文件 >2MB 强制截断（warnings 记录），跨文件仍受 512KB 累计预算。
#[tauri::command]
pub async fn read_project_files(
    root: String,
    paths: Vec<String>,
) -> Result<SourceBundle, AppError> {
    let root = security::validate_project_root(&root)?;
    let wanted: Vec<String> = paths
        .into_iter()
        .map(|p| {
            p.trim()
                .replace('\\', "/")
                .trim_start_matches("./")
                .to_string()
        })
        .filter(|p| {
            !p.is_empty()
                && !p.contains("..")
                && !p.starts_with('/')
                && !(p.len() > 1 && p.as_bytes()[1] == b':')
        })
        .collect();
    let mut files: Vec<SourceFile> = Vec::new();
    let mut total = 0usize;
    let mut truncated = false;
    let mut warnings: Vec<String> = Vec::new();
    // 按请求路径直接读盘：不再从「32 文件上下文预算」的集合里筛，
    // 否则 app/src、app/src-tauri 下的文件永远读不到（模型会误判成「源码不在项目里」）。
    for rel in wanted {
        if files.len() >= MAX_CONTEXT_FILES {
            truncated = true;
            break;
        }
        let abs = root.join(&rel);
        if !dunce::simplified(&abs).starts_with(dunce::simplified(&root)) {
            warnings.push(format!("路径越界，已跳过 {}", rel));
            continue;
        }
        let Ok(mut code) = std::fs::read_to_string(&abs) else {
            warnings.push(format!("文件不可读 {}", rel));
            continue;
        };
        // 版本指纹：对磁盘完整原文算 sha256（截断发生在下面，不能拿截断后的算）
        let sha = std::fs::read(&abs)
            .map(|b| crate::commands::revision::sha_of_bytes(&b))
            .unwrap_or_default();
        if code.len() > MAX_FILE_READ_BYTES {
            code = truncate_code(&code, MAX_FILE_READ_BYTES).0;
            truncated = true;
            warnings.push(format!("文件 {} 超过 2MB，已截断（防前端内存溢出）", rel));
        }
        let remain = MAX_CONTEXT_BYTES.saturating_sub(total);
        if code.len() > remain {
            code = truncate_code(&code, remain).0;
            truncated = true;
            warnings.push(format!("文件 {} 超过上下文预算，已截断", rel));
        }
        total += code.len();
        files.push(SourceFile {
            path: rel,
            bytes: code.len(),
            code,
            sha,
        });
    }
    Ok(SourceBundle {
        files,
        total_bytes: total,
        truncated,
        warnings,
    })
}

/// save_code_history({ root, label }) -> 快照元信息
///
/// 编译/运行全部通过后调用，把当前 src/ 全量源码写入 `%APPDATA%/WebToExeLhm/history.json`。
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
            if l.is_empty() {
                "未命名".to_string()
            } else {
                l.to_string()
            }
        },
        ts: now_ms(),
        root: dunce::simplified(&root_path).to_string_lossy().to_string(),
        files: files
            .into_iter()
            .map(|f| HistoryFile {
                path: f.path,
                code: f.code,
            })
            .collect(),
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
    std::fs::create_dir_all(&src).map_err(|e| {
        AppError::new("WRITE_CODE_FAILED", "创建 src/ 目录失败").with_detail(e.to_string())
    })?;

    for f in &entry.files {
        let p = Path::new(&f.path);
        if !f.path.starts_with("src/")
            || p.is_absolute()
            || f.path.contains("..")
            || f.path.contains('\\')
        {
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
            std::fs::create_dir_all(parent).map_err(|e| {
                AppError::new("WRITE_CODE_FAILED", "创建子目录失败").with_detail(e.to_string())
            })?;
        }
        std::fs::write(&target, &f.code).map_err(|e| {
            AppError::new("WRITE_CODE_FAILED", "写入回滚文件失败").with_detail(e.to_string())
        })?;
        written.push(WrittenFile {
            path: target.to_string_lossy().to_string(),
            bytes: f.code.len(),
            sha: crate::commands::revision::sha_of_file(&target).unwrap_or_default(),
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

/// forget_recent_project({ path })
///
/// 从「最近项目」记忆里彻底移除一条，只删记录、绝不删除磁盘目录。
/// 项目列表面板上的「删除」按钮走这里：失效的旧项（目录已不存在、点开报错的）
/// 也能清掉，列表里不留任何空占位行。
#[tauri::command]
pub async fn forget_recent_project(path: String) -> Result<(), AppError> {
    crate::workspace::forget(&path)
}

/// 按目录名在常见位置（各盘符根、用户主目录/桌面/文档/下载）查找项目目录。
/// 只做浅层扫描（1 层），用于把用户口头的「pm_ws-xxx」解析成真实绝对路径，
/// 避免工具只能拿到一个没有盘符的文件夹名、误以为项目是空的。
#[tauri::command]
pub async fn find_dir_by_name(name: String) -> Result<Vec<String>, AppError> {
    let needle = name.trim().trim_end_matches(['\\', '/']).to_string();
    if needle.is_empty() {
        return Err(AppError::new("FIND_EMPTY", "目录名不能为空"));
    }
    let nd = needle.to_lowercase();
    let mut roots: Vec<PathBuf> = Vec::new();
    for c in b'C'..=b'Z' {
        let p = PathBuf::from(format!("{}:\\", c as char));
        if p.exists() {
            roots.push(p);
        }
    }
    if let Ok(home) = std::env::var("USERPROFILE") {
        let h = PathBuf::from(home);
        roots.push(h.clone());
        for sub in ["Desktop", "Documents", "Downloads"] {
            roots.push(h.join(sub));
        }
    }
    let mut exact: Vec<String> = Vec::new();
    let mut fuzzy: Vec<String> = Vec::new();
    'outer: for root in roots {
        let Ok(rd) = std::fs::read_dir(&root) else {
            continue;
        };
        for e in rd.flatten() {
            if !e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            let nm = e.file_name().to_string_lossy().to_lowercase();
            let p = e.path().to_string_lossy().into_owned();
            if nm == nd {
                exact.push(p);
            } else if nm.contains(&nd) || nd.contains(nm.as_str()) {
                fuzzy.push(p);
            }
            if exact.len() + fuzzy.len() >= 50 {
                break 'outer;
            }
        }
    }
    let mut out: Vec<String> = Vec::new();
    for p in exact.into_iter().chain(fuzzy.into_iter()) {
        if !out.contains(&p) {
            out.push(p);
        }
    }
    out.truncate(20);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::{
        braces_unbalanced, install_dir_reason, is_probe_source_ext, looks_like_full_project,
        read_project_files, scan_all_source_files, scan_project_file_list, truncate_code,
        MAX_CONTEXT_BYTES,
    };

    #[tokio::test]
    async fn probe_project_root_ignores_backup_and_dependency_dirs() {
        let base = std::env::temp_dir().join(format!("wte_probe_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("src")).unwrap();
        std::fs::create_dir_all(base.join(".wte-backup")).unwrap();
        std::fs::create_dir_all(base.join("node_modules/pkg")).unwrap();
        std::fs::write(base.join("src/app.cpp"), "int main(){}").unwrap();
        std::fs::write(base.join("meta.json"), "{}").unwrap();
        // 备份/依赖里的源码不该算「当前项目源码」：否则注入数量与 list_dir 对不上，
        // 模型会反复确认而不写码（真机 12-05 卡在中间）。
        std::fs::write(base.join(".wte-backup/old.cpp"), "int old(){}").unwrap();
        std::fs::write(base.join("node_modules/pkg/lib.js"), "module.exports={}").unwrap();

        let r = super::probe_project_root(base.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(r.source_files, 2, "只算 src/app.cpp 与 meta.json");
        assert_eq!(r.top_entries, 2, "只算 src 与 meta.json 两个顶层条目");
        assert!(!r.preview.iter().any(|x| x.contains("wte-backup")));
        assert!(!r.preview.iter().any(|x| x.contains("node_modules")));
        // 递归源码样本用于判项目主体语言（顶层 preview 里看不到 src/ 下的 html/cpp）
        assert!(
            r.source_sample.iter().any(|x| x == "src/app.cpp"),
            "source_sample 应包含递归源码相对路径，实际 {:?}",
            r.source_sample
        );
        assert!(!r.source_sample.iter().any(|x| x.contains("wte-backup")));
        assert!(!r.source_sample.iter().any(|x| x.contains("node_modules")));
        // 顶层目录聚合：src 与根目录各 1 个源码，备份/依赖不参与
        let src = r.top_dirs.iter().find(|d| d.path == "src").map(|d| d.files);
        assert_eq!(src, Some(1), "top_dirs 应统计 src=1，实际 {:?}", r.top_dirs);
        assert_eq!(
            r.top_dirs.iter().map(|d| d.files).sum::<usize>(),
            2,
            "top_dirs 合计应等于 source_files（2）"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    // ---- 全量统计：scan_all_source_files 不得被 32 文件上下文预算截断 ----

    #[test]
    fn scan_all_source_files_ignores_context_budget() {
        let base = std::env::temp_dir().join(format!("wte_stat_{}", std::process::id()));
        let app_src = base.join("app").join("src");
        std::fs::create_dir_all(&app_src).unwrap();
        for i in 0..40 {
            std::fs::write(
                app_src.join(format!("m{i}.ts")),
                format!("export const v{i} = {i};\n"),
            )
            .unwrap();
        }
        std::fs::write(base.join("README.md"), "# r\n").unwrap();
        let scanned = scan_all_source_files(&base);
        assert!(
            scanned.len() > 32,
            "统计不能被 32 预算截断，实际 {}",
            scanned.len()
        );
        assert!(
            scanned.iter().any(|f| f.path.starts_with("app/src/")),
            "必须扫到 app/src 下的 ts"
        );
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn scan_project_file_list_covers_app_subtree() {
        let base = std::env::temp_dir().join(format!("wte_list_{}", std::process::id()));
        let app_src = base.join("app").join("src");
        std::fs::create_dir_all(&app_src).unwrap();
        for i in 0..40 {
            std::fs::write(app_src.join(format!("c{i}.ts")), "export {};\n").unwrap();
        }
        std::fs::write(base.join("README.md"), "# r\n").unwrap();
        let list = scan_project_file_list(&base);
        assert!(list.len() > 32, "全量清单应超过 32，实际 {}", list.len());
        assert!(
            list.iter().any(|(p, _)| p == "app/src/c0.ts"),
            "必须包含 app/src 下的文件"
        );
        std::fs::remove_dir_all(&base).ok();
    }

    // ---- 项目目录体检：is_probe_source_ext / install_dir_reason ----

    #[test]
    fn probe_ext_accepts_all_languages() {
        for c in [
            "a.cpp", "a.cc", "a.h", "a.hpp", "a.py", "a.js", "a.ts", "a.tsx", "a.vue", "a.html",
            "a.css", "a.json", "a.md", "a.rs", "a.go", "a.java", "a.kt", "a.cs", "a.rb", "a.php",
            "a.yml", "a.toml", "a.sh", "a.ps1", "a.svelte", "a.mjs",
        ] {
            assert!(
                is_probe_source_ext(std::path::Path::new(c)),
                "应识别 {c} 为源码"
            );
        }
    }

    #[test]
    fn probe_ext_rejects_binary_and_unknown() {
        for c in [
            "a.exe",
            "a.dll",
            "a.ico",
            "a.png",
            "a.asar",
            "a.zip",
            "a.bin",
            "a.o",
            "a.obj",
            "a.dat",
            "a.woff2",
            "a.log",
            "a.txt",
            "a.gitignore",
        ] {
            assert!(
                !is_probe_source_ext(std::path::Path::new(c)),
                "不应识别 {c} 为源码"
            );
        }
    }

    #[test]
    fn probe_ext_case_insensitive() {
        assert!(is_probe_source_ext(std::path::Path::new("MAIN.CPP")));
        assert!(is_probe_source_ext(std::path::Path::new("App.Vue")));
        assert!(is_probe_source_ext(std::path::Path::new("README.MD")));
    }

    #[test]
    fn install_dir_reason_hits_programs_and_appdata() {
        assert!(install_dir_reason(std::path::Path::new(r"C:\Program Files\Trae CN")).is_some());
        assert!(install_dir_reason(std::path::Path::new(
            r"C:\Users\me\AppData\Local\Programs\Trae CN"
        ))
        .is_some());
        assert!(
            install_dir_reason(std::path::Path::new(r"C:\Users\me\AppData\Roaming\SomeApp"))
                .is_some()
        );
    }

    /// 防误删关键：自定义安装目录（D:\WebToExeLhm）不在 Program Files/AppData 下，
    /// 但目录里有 web-to-exe.exe，必须被识别为安装目录，否则项目根防呆形同虚设。
    #[test]
    fn install_dir_reason_hits_custom_install_with_exe() {
        let base = std::env::temp_dir().join(format!("wte_probe_install_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(base.join("web-to-exe.exe"), b"fake").unwrap();
        assert!(
            install_dir_reason(&base).is_some(),
            "含 web-to-exe.exe 的目录必须被识别为安装目录"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 多目录源码工程（app/src + src-tauri）必须被识别为全量工程，否则 analyze 漏扫。
    #[test]
    fn looks_like_full_project_detects_app_src() {
        let base = std::env::temp_dir().join(format!("wte_fullproj_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("app").join("src")).unwrap();
        std::fs::create_dir_all(base.join("app").join("src-tauri").join("src")).unwrap();
        assert!(
            looks_like_full_project(&base),
            "app/src + src-tauri 应判为多目录工程"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn install_dir_reason_none_for_normal_projects() {
        assert!(install_dir_reason(std::path::Path::new(r"D:\projects\my_game")).is_none());
        assert!(install_dir_reason(std::path::Path::new(
            r"C:\Users\me\Documents\WebToExeLhm_Projects\贪吃蛇_20261113"
        ))
        .is_none());
    }

    // ---- 大文件防爆：truncate_code / read_project_files 单文件 2MB 硬上限 ----

    #[test]
    fn truncate_code_keeps_short_untouched() {
        let s = "hello 你好";
        let (out, clipped) = truncate_code(s, 1024);
        assert_eq!(out, s, "未超限应原样返回");
        assert!(!clipped, "未超限不应标记截断");
    }

    #[test]
    fn truncate_code_clips_over_limit() {
        let s = "abcdefghij"; // 10 字节
        let (out, clipped) = truncate_code(s, 5);
        assert!(clipped, "超限应标记截断");
        assert_eq!(out, "abcde", "ASCII 应按字节精确截断");
        assert_eq!(out.len(), 5);
    }

    #[test]
    fn truncate_code_is_utf8_boundary_safe() {
        let s = "你好世界"; // 每字 3 字节
        let (out, clipped) = truncate_code(s, 7);
        assert!(clipped);
        assert!(s.starts_with(&out), "截断结果必须是原串前缀");
        assert!(
            std::str::from_utf8(out.as_bytes()).is_ok(),
            "不得在 UTF-8 多字节字符中间切断"
        );
        assert!(out.len() < s.len(), "确实发生截断");
    }

    #[test]
    fn read_project_files_truncates_oversize_file() {
        let base = std::env::temp_dir().join(format!("wte_bigfile_{}", std::process::id()));
        let src = base.join("src");
        std::fs::create_dir_all(&src).unwrap();
        // 构造 >2MB 文件（2MB + 100 字节），验证单文件防爆上限触发
        let big = "A".repeat(2 * 1024 * 1024 + 100);
        std::fs::write(src.join("big.cpp"), &big).unwrap();

        let rt = tokio::runtime::Runtime::new().unwrap();
        let result = rt.block_on(read_project_files(
            base.to_string_lossy().to_string(),
            vec!["src/big.cpp".to_string()],
        ));
        let bundle = result.expect("读取应成功");
        assert!(bundle.truncated, "超 2MB 文件应标记截断");
        assert!(!bundle.files.is_empty(), "应返回文件");
        assert!(
            bundle.files[0].bytes <= MAX_CONTEXT_BYTES,
            "单文件不得超过上下文预算，实际 {}",
            bundle.files[0].bytes
        );
        assert!(
            bundle.warnings.iter().any(|w| w.contains("超过 2MB")),
            "应含 2MB 防爆警告，得到：{:?}",
            bundle.warnings
        );
        let _ = std::fs::remove_dir_all(&base);
    }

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
        assert!(
            sigs.iter().any(|s| s.starts_with("class SnakeGame")),
            "{sigs:?}"
        );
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
        let original =
            "#include <iostream>\nint main() {\n    std::cout << \"hi\";\n    return 0;\n}\n";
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
            None,
            None,
            None,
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

    /// 端到端回归（真实 g++）：网关返回 main.cpp + math_utils.h + math_utils.cpp 时，
    /// 三个文件必须全部落盘 → 递归收集到 2 个翻译单元 → 一条 g++ 命令编译成功。
    /// 这是「多文件工程编译失败」的直接回归用例（旧实现只保留最后一个代码块，math_utils.cpp 直接丢失）。
    #[tokio::test]
    async fn multi_file_reply_writes_all_files_and_compiles() {
        let dir = std::env::temp_dir().join(format!("wte_multi_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let reply = "\
这是三个文件。

```cpp
// filename=src/main.cpp
#include <iostream>
#include \"math_utils.h\"

int main() {
    std::cout << add(2, 3) << std::endl;
    return 0;
}
```

```cpp
// filename=src/math_utils.h
#pragma once
int add(int a, int b);
```

```cpp
// filename=src/math_utils.cpp
#include \"math_utils.h\"
int add(int a, int b) { return a + b; }
```
";
        let code = crate::brain::extract_cpp(reply).expect("多文件回复应能提取");
        let r = super::write_code(
            dir.to_string_lossy().to_string(),
            code,
            Some("cpp".to_string()),
            None,
            None,
            None,
        )
        .await
        .unwrap();

        assert_eq!(r.files.len(), 3, "三个文件都要落盘：{:?}", r.files);
        for f in ["main.cpp", "math_utils.h", "math_utils.cpp"] {
            assert!(dir.join("src").join(f).is_file(), "缺少 {f}");
        }

        let sources = crate::security::collect_sources(&dir);
        assert_eq!(sources.len(), 2, "应收集到 2 个 .cpp（.h 不单独编译）");

        // 真实 g++：找不到内置 MinGW（CI/别的机器）就跳过编译断言，逻辑断言已覆盖
        let Some(gpp) = bundled_gpp() else {
            eprintln!("[skip] 未找到内置 MinGW，跳过真实编译断言");
            let _ = std::fs::remove_dir_all(&dir);
            return;
        };
        let out = dir.join("dist").join("multi.exe");
        std::fs::create_dir_all(out.parent().unwrap()).unwrap();
        let mut cmd = std::process::Command::new(&gpp);
        cmd.env("PATH", {
            let bin = gpp.parent().unwrap();
            let mut p = vec![bin.to_path_buf()];
            if let Some(old) = std::env::var_os("PATH") {
                p.extend(std::env::split_paths(&old));
            }
            std::env::join_paths(p).unwrap_or_default()
        });
        cmd.args([
            "-std=c++17",
            "-O2",
            "-static",
            "-static-libgcc",
            "-static-libstdc++",
        ]);
        cmd.args(["-finput-charset=UTF-8", "-fexec-charset=GBK"]);
        for inc in crate::security::collect_include_dirs(&dir) {
            cmd.arg("-I").arg(inc);
        }
        for s in &sources {
            cmd.arg(s);
        }
        cmd.arg("-o").arg(&out).current_dir(&dir);
        let res = cmd.output().expect("g++ 启动失败");
        assert!(
            res.status.success(),
            "多文件编译必须成功，stderr=\n{}",
            String::from_utf8_lossy(&res.stderr)
        );
        assert!(out.is_file(), "必须产出 exe");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 拿真实网关回复（WTE_REPLY_FILE 指向保存的模型正文）跑完整链路：
    /// 提取 → 落盘 → 递归收集 → 真实 g++。默认 ignore，手动触发：
    ///   WTE_REPLY_FILE=/tmp/reply.txt cargo test --lib live_gateway_reply -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn live_gateway_reply_pipeline() {
        let Ok(reply_path) = std::env::var("WTE_REPLY_FILE") else {
            eprintln!("[skip] 未设置 WTE_REPLY_FILE");
            return;
        };
        let reply = std::fs::read_to_string(&reply_path).expect("读取回复失败");
        let dir = std::env::temp_dir().join(format!("wte_live_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let code = crate::brain::extract_cpp(&reply).expect("网关回复应能提取代码");
        eprintln!("--- 提取结果 ---\n{code}\n---");

        let r = super::write_code(
            dir.to_string_lossy().to_string(),
            code,
            Some("cpp".to_string()),
            None,
            None,
            None,
        )
        .await
        .unwrap();
        let written: Vec<String> = r.files.iter().map(|f| f.path.replace('\\', "/")).collect();
        eprintln!("--- 落盘文件 ---\n{}\n---", written.join("\n"));
        assert!(
            written.iter().any(|p| p.ends_with("main.cpp")),
            "缺 main.cpp"
        );
        assert!(
            written.iter().any(|p| p.ends_with("math_utils.h")),
            "缺 math_utils.h"
        );
        assert!(
            written.iter().any(|p| p.ends_with("math_utils.cpp")),
            "缺 math_utils.cpp"
        );

        let sources = crate::security::collect_sources(&dir);
        eprintln!(
            "--- 编译单元 ---\n{}",
            sources
                .iter()
                .map(|p| p.strip_prefix(&dir).unwrap().to_string_lossy().to_string())
                .collect::<Vec<_>>()
                .join("\n")
        );
        assert_eq!(sources.len(), 2, "应有两个 .cpp");

        let gpp = bundled_gpp().expect("未找到内置 MinGW");
        let out = dir.join("dist").join("live.exe");
        std::fs::create_dir_all(out.parent().unwrap()).unwrap();
        let mut cmd = std::process::Command::new(&gpp);
        cmd.env("PATH", {
            let mut p = vec![gpp.parent().unwrap().to_path_buf()];
            if let Some(old) = std::env::var_os("PATH") {
                p.extend(std::env::split_paths(&old));
            }
            std::env::join_paths(p).unwrap_or_default()
        });
        cmd.args([
            "-std=c++17",
            "-O2",
            "-static",
            "-static-libgcc",
            "-static-libstdc++",
        ]);
        cmd.args(["-finput-charset=UTF-8", "-fexec-charset=GBK"]);
        for inc in crate::security::collect_include_dirs(&dir) {
            cmd.arg("-I").arg(inc);
        }
        for s in &sources {
            cmd.arg(s);
        }
        cmd.arg("-o").arg(&out).current_dir(&dir);
        let res = cmd.output().expect("g++ 启动失败");
        let stderr = String::from_utf8_lossy(&res.stderr);
        eprintln!("--- g++ stderr ---\n{stderr}\n---");
        assert!(res.status.success(), "真实用例编译失败：\n{stderr}");
        assert!(out.is_file(), "未产出 exe");
        // 跑一下产物，确认输出正确
        let run = std::process::Command::new(&out).output().expect("运行失败");
        eprintln!("--- 运行输出 ---\n{}", String::from_utf8_lossy(&run.stdout));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 内置 MinGW 的 g++.exe（用户机器上由工具链管理器安装）
    fn bundled_gpp() -> Option<std::path::PathBuf> {
        let base = dirs::data_dir()?.join("WebToExeLhm").join("toolchains");
        let entries = std::fs::read_dir(base).ok()?;
        for e in entries.flatten() {
            let g = e.path().join("bin").join("g++.exe");
            if g.is_file() {
                return Some(g);
            }
        }
        None
    }

    /// 代码嗅探：不信任技能声明，纯 C++ 代码无论声明成什么语言都按 C++ 处理。
    #[test]
    fn sniff_language_overrides_stale_skill() {
        let cpp = r#"
#include <windows.h>
int WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int n) {
    MessageBox(NULL, "hi", "demo", MB_OK);
    return 0;
}
"#;
        assert_eq!(super::sniff_code_language(cpp), Some("cpp"));
        let html = "<!DOCTYPE html>\n<html><body>hi</body></html>";
        assert_eq!(super::sniff_code_language(html), Some("html"));
        let py = "import os\n\ndef main():\n    print(os.name)\n";
        assert_eq!(super::sniff_code_language(py), Some("python"));
        // JS 工程里的 import/=> 不能被误判成 Python
        let js = "import React from 'react';\nconst App = () => <div />;";
        assert_eq!(super::sniff_code_language(js), None);
    }

    /// C++ 里内嵌 HTML 字符串（例如把网页模板塞进 R"HTML(...)"）：
    /// `#include` 仍是强特征，HTML 标记不能反过来劫持校验规则。
    #[test]
    fn cpp_with_embedded_html_is_still_cpp() {
        let code = r#"
#include <string>
const char* page = R"HTML(<!DOCTYPE html><html><body>hi</body></html>)HTML";
int main() { return 0; }
"#;
        assert_eq!(super::sniff_code_language(code), Some("cpp"));
    }

    /// 抓取结果带 BOM / `# include` 带空格：同样必须判成 C++，不能被当成 HTML。
    #[test]
    fn cpp_directive_with_bom_and_space() {
        let code = "\u{feff}#  include <iostream>\nint value = 0;";
        assert_eq!(super::sniff_code_language(code), Some("cpp"));
    }

    /// 端到端：技能残留为 H5，但网页回传的是纯 C++ —— 必须按 C++ 落盘，
    /// 绝不能拿 HTML 完整性体检去拦截（「缺少 <html>」的假报错）。
    #[tokio::test]
    async fn cpp_code_written_even_when_skill_says_html() {
        let dir = std::env::temp_dir().join(format!("wte_sniff_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let code = r#"
#include <windows.h>
int WINAPI WinMain(HINSTANCE hInst, HINSTANCE hPrev, LPSTR cmd, int show) {
    MessageBox(NULL, "hello", "demo", MB_OK);
    return 0;
}
"#;
        let r = super::write_code(
            dir.to_string_lossy().to_string(),
            code.to_string(),
            Some("html".to_string()),
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert!(dir.join("src/main.cpp").is_file(), "应按 C++ 写入 main.cpp");
        assert!(
            !dir.join("src/index.html").is_file(),
            "不应误写成 index.html"
        );
        assert!(r.entry_path.ends_with("main.cpp"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 真机 11-20 22:32 回归：C++ 技能抓到上一轮残留的 HTML，
    /// 必须直接报 LANG_MISMATCH 且不落盘（否则会写成 index.html，C++ 门禁空转 3 次熔断）。
    #[tokio::test]
    async fn cpp_skill_rejects_html_content_without_writing() {
        let dir = std::env::temp_dir().join(format!("wte_langmix_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let html = "<!DOCTYPE html><html><body><h1>大屏时钟</h1></body></html>";
        let err = super::write_code(
            dir.to_string_lossy().to_string(),
            html.to_string(),
            Some("cpp".to_string()),
            None,
            None,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "LANG_MISMATCH");
        assert!(
            !dir.join("src/index.html").is_file() && !dir.join("src/main.cpp").is_file(),
            "语言错配时不得写入任何入口文件"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 端到端：C++ 代码里带 `<html>` 字符串 + 技能声明 html ——
    /// 仍必须按 C++ 落盘，绝不能让 HTML 文档标记反过来触发 HTML 完整性体检。
    #[tokio::test]
    async fn cpp_with_html_string_never_validated_as_html() {
        let dir = std::env::temp_dir().join(format!("wte_sniff_html_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let code = r#"
#include <string>
const char* page = R"HTML(<!DOCTYPE html><html><body>hi</body></html>)HTML";
int main() { return 0; }
"#;
        let r = super::write_code(
            dir.to_string_lossy().to_string(),
            code.to_string(),
            Some("html".to_string()),
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert!(
            dir.join("src/main.cpp").is_file(),
            "含 #include 必须按 C++ 落盘"
        );
        assert!(!dir.join("src/index.html").is_file(), "不得把 C++ 写成网页");
        assert!(r.entry_path.ends_with("main.cpp"));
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
            None,
            None,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "DIFF_FALLBACK_FULL");
        assert_eq!(
            std::fs::read_to_string(dir.join("src/main.py")).unwrap(),
            original
        );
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

    /// 典型控制台程序：注入 windows.h + cstdlib + 代码页 API 到 main 首行
    #[test]
    fn ensure_console_utf8_injects_into_plain_console_app() {
        let code = "#include <iostream>\nint main() {\n    std::cout << \"打地鼠\" << std::endl;\n    return 0;\n}\n";
        let out = super::ensure_console_utf8(code);
        assert!(out.contains("#include <windows.h>"));
        assert!(
            out.contains("#include <cstdlib>"),
            "system() 需要 <cstdlib>"
        );
        let main = out.find("int main").unwrap();
        let cp = out.find("SetConsoleOutputCP(CP_UTF8)").unwrap();
        assert!(cp > main, "注入点必须在 main 之后");
        // 注入语句必须在函数体第一个 { 之后、其余逻辑之前
        let brace = out[main..].find('{').unwrap() + main;
        assert!(cp > brace);
        let first_stmt = out[brace + 1..].trim_start();
        assert!(
            first_stmt.starts_with("SetConsoleOutputCP(CP_UTF8)"),
            "必须是 main 第一条语句"
        );
        // 不再依赖外部 chcp（PATH 被裁剪时会找不到）
        assert!(!out.contains("system(\"chcp"), "out={out}");
    }

    /// 代码页设置幂等（新写法或旧版 chcp 注入都不再重复处理）；纯英文程序不动
    #[test]
    fn ensure_console_utf8_idempotent() {
        let chcp = "#include <cstdlib>\n#include <windows.h>\nint main() {\n    system(\"chcp 65001 > nul\");\n    printf(\"中文\");\n}\n";
        assert_eq!(super::ensure_console_utf8(chcp), chcp);
        // 已手写 SetConsoleOutputCP 的代码不再追加
        let legacy = "#include <windows.h>\nint main() {\n    SetConsoleOutputCP(65001);\n    printf(\"中文\");\n}\n";
        assert_eq!(super::ensure_console_utf8(legacy), legacy);
        // 纯英文程序不动
        let once = super::ensure_console_utf8("#include <iostream>\nint main() { return 0; }\n");
        assert_eq!(super::ensure_console_utf8(&once), once);
    }

    /// GUI 程序（WinMain / CreateWindow）不应被注入（它们没有控制台）
    #[test]
    fn ensure_console_utf8_skips_gui_programs() {
        let gui = "#include <windows.h>\nint WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int s) { return 0; }\n";
        assert_eq!(super::ensure_console_utf8(gui), gui);
        let gui2 =
            "int main() { CreateWindow(L\"w\", L\"w\", 0, 0, 0, 100, 100, 0, 0, 0, 0); return 0; }";
        let out = super::ensure_console_utf8(gui2);
        assert!(
            !out.contains("SetConsoleOutputCP"),
            "含 CreateWindow 的 GUI 程序不注入"
        );
    }

    // ---------- 控制台防秒退 / GUI 消息循环兜底 ----------

    #[test]
    fn ensure_no_fast_exit_injects_pause_before_return() {
        let code =
            "#include <iostream>\nint main() {\n    std::cout << \"hi\";\n    return 0;\n}\n";
        let out = super::ensure_no_fast_exit(code).expect("应注入 pause");
        assert!(out.contains("#include <cstdlib>"), "必须补 system 的声明头");
        let pause = out.find("system(\"pause\")").unwrap();
        let ret = out.find("return 0;").unwrap();
        assert!(pause < ret, "pause 必须在 return 0; 之前");
    }

    #[test]
    fn ensure_no_fast_exit_is_idempotent_and_skips_blocking() {
        let held = "int main() {\n    system(\"pause\");\n    return 0;\n}\n";
        assert!(
            super::ensure_no_fast_exit(held).is_none(),
            "已有 pause 不再注入"
        );
        let cin_get = "int main() { std::cout << \"x\"; std::cin.get(); return 0; }";
        assert!(
            super::ensure_no_fast_exit(cin_get).is_none(),
            "cin.get 已是阻塞代码"
        );
        let input = "int main() { int x; std::cin >> x; return 0; }";
        assert!(
            super::ensure_no_fast_exit(input).is_none(),
            "cin >> 已是阻塞代码"
        );
        let gui = "int WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int s) { return 0; }";
        assert!(
            super::ensure_no_fast_exit(gui).is_none(),
            "GUI 不注入 pause"
        );
        assert!(
            super::ensure_no_fast_exit("int add(int a,int b){return a+b;}").is_none(),
            "无 main 不注入"
        );
    }

    #[test]
    fn ensure_no_fast_exit_only_touches_main_body() {
        let code = "int helper() { return 0; }\nint main() {\n    return 0;\n}\nint after() { return 0; }\n";
        let out = super::ensure_no_fast_exit(code).expect("应注入");
        let first_ret = out.find("int main").unwrap();
        let pause = out.find("system(\"pause\")").unwrap();
        assert!(pause > first_ret, "只能改 main，不能改前面的 helper");
    }

    #[test]
    fn gui_missing_message_loop_flags_winmain_without_loop() {
        let bad = "int WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int s) { CreateWindow(\"w\",\"w\",0,0,0,0,0,0,0,0,0,0); return 0; }";
        assert!(super::gui_missing_message_loop(bad), "缺消息循环必须打回");
        let good = "int WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int s) { MSG m; while (GetMessage(&m, 0, 0, 0)) { TranslateMessage(&m); DispatchMessage(&m); } return 0; }";
        assert!(!super::gui_missing_message_loop(good), "标准消息循环通过");
        assert!(
            !super::gui_missing_message_loop("int main(){return 0;}"),
            "控制台程序不检查"
        );
        let dlg = "int WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int s) { DialogBox(h, 0, 0, 0); return 0; }";
        assert!(
            !super::gui_missing_message_loop(dlg),
            "DialogBox 自带模态循环"
        );
    }

    /// M3 视觉质量铁律门禁：裸窗口必须打回，合规窗口通过，控制台/非窗口跳过
    #[test]
    fn gui_ui_quality_gaps_flags_bare_window_and_passes_compliant() {
        // 裸窗口：只有 WinMain + CreateWindow，没有图标/背景/圆角/字体 → 4 项全缺
        let bare = "int WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int s) { \
            WNDCLASSEXW wc={sizeof(wc)}; RegisterClassExW(&wc); \
            HWND w=CreateWindowExW(0,L\"w\",L\"w\",0,0,0,0,0,0,0,0,0,0); \
            MSG m; while(GetMessage(&m,0,0,0)){TranslateMessage(&m);DispatchMessage(&m);} return 0; }";
        let gaps = super::gui_ui_quality_gaps(bare);
        assert!(
            gaps.iter().any(|g| g.contains("图标")),
            "裸窗口必须报图标缺失，got {:?}",
            gaps
        );
        assert!(
            gaps.iter().any(|g| g.contains("背景")),
            "裸窗口必须报背景缺失，got {:?}",
            gaps
        );
        assert!(
            gaps.iter().any(|g| g.contains("圆角")),
            "裸窗口必须报圆角缺失，got {:?}",
            gaps
        );
        assert!(
            gaps.iter().any(|g| g.contains("字体")),
            "裸窗口必须报字体缺失，got {:?}",
            gaps
        );

        // 合规窗口：图标+背景+圆角+字体全齐 → 通过
        let compliant = "int WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int s) { \
            WNDCLASSEXW wc={sizeof(wc)}; wc.hIcon=LoadIcon(h,MAKEINTRESOURCE(1)); wc.hIconSm=LoadIcon(h,MAKEINTRESOURCE(1)); \
            HWND w=CreateWindowExW(0,L\"w\",L\"w\",0,0,0,0,0,0,0,0,0,0); \
            HRGN r=CreateRoundRectRgn(0,0,521,381,28,28); SetWindowRgn(w,r,TRUE); \
            HFONT f=CreateFont(-18,0,0,0,FW_BOLD,0,0,0,GB2312_CHARSET,0,0,CLEARTYPE_QUALITY,0,L\"微软雅黑\"); \
            SendMessage(w,WM_SETFONT,(WPARAM)f,TRUE); \
            HBRUSH b=CreateSolidBrush(RGB(248,250,252)); \
            case WM_ERASEBKGND: FillRect((HDC)wParam,0,b); return 1; \
            case WM_CTLCOLORSTATIC: SetBkColor((HDC)wParam,RGB(248,250,252)); return (LRESULT)b; \
            MSG m; while(GetMessage(&m,0,0,0)){TranslateMessage(&m);DispatchMessage(&m);} return 0; }";
        let good = super::gui_ui_quality_gaps(compliant);
        assert!(good.is_empty(), "合规窗口不应有缺口，got {:?}", good);

        // 控制台程序：不检查
        assert!(
            super::gui_ui_quality_gaps("int main(){return 0;}").is_empty(),
            "控制台跳过"
        );
        // 对话框程序：没有 CreateWindow，跳过窗口门禁
        let dlg = "int WINAPI WinMain(HINSTANCE h, HINSTANCE p, LPSTR c, int s) { DialogBox(h,0,0,0); return 0; }";
        assert!(super::gui_ui_quality_gaps(dlg).is_empty(), "对话框跳过");
    }

    // ---------- GUI 美化物理注入：锚点鲁棒性 ----------

    /// 典型大模型产物：多行 CreateWindowEx、hInst 命名、两行式 WndProc、WM_CREATE 无花括号。
    const GUI_FIXTURE: &str = r#"#include <windows.h>

LRESULT CALLBACK WndProc(HWND hWnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
    case WM_CREATE:
        break;
    case WM_DESTROY:
        PostQuitMessage(0);
        break;
    default:
        return DefWindowProc(hWnd, msg, wParam, lParam);
    }
    return 0;
}

int WINAPI WinMain(HINSTANCE hInst, HINSTANCE, LPSTR, int nCmdShow) {
    WNDCLASSEXW wc = { sizeof(wc) };
    wc.lpfnWndProc = WndProc;
    wc.hInstance = hInst;
    RegisterClassExW(&wc);
    HWND hWnd = CreateWindowExW(
        0, L"Demo", L"Demo",
        WS_OVERLAPPEDWINDOW,
        CW_USEDEFAULT, CW_USEDEFAULT, 640, 420,
        NULL, NULL, hInst, NULL);
    ShowWindow(hWnd, nCmdShow);
    UpdateWindow(hWnd);
    MSG m;
    while (GetMessage(&m, NULL, 0, 0)) { TranslateMessage(&m); DispatchMessage(&m); }
    return 0;
}
"#;

    /// 多行 CreateWindowEx 必须在整条语句的 `;` 之后插入，且变量名取自源码（hWnd / hInst）
    #[test]
    fn inject_icon_uses_extracted_names_and_statement_end() {
        let mut code = GUI_FIXTURE.to_string();
        assert!(
            super::inject_hicon(&mut code),
            "wc.hInstance 锚点存在，应注入成功"
        );
        assert!(
            super::inject_wm_seticon(&mut code),
            "多行 CreateWindowEx 应能定位语句结尾"
        );
        assert!(
            code.contains("wc.hIcon   = LoadIcon(hInst, MAKEINTRESOURCE(1));"),
            "类变量/实例变量必须来自源码，got:\n{code}"
        );
        assert!(
            code.contains("SendMessage(hWnd, WM_SETICON, ICON_BIG"),
            "hwnd 必须来自源码，got:\n{code}"
        );
        let semi = code.find("NULL, NULL, hInst, NULL);").expect("调用结尾");
        let icon = code.find("SendMessage(hWnd, WM_SETICON, ICON_BIG").unwrap();
        assert!(icon > semi, "WM_SETICON 不能插进参数表中间，got:\n{code}");
        assert!(
            icon < code.find("ShowWindow").unwrap(),
            "图标必须在使用前设置"
        );
        assert!(!super::braces_unbalanced(&code), "注入后花括号必须仍配平");
    }

    /// 没有 ShowWindow/UpdateWindow 锚点时放弃（绝不把语句追加到文件末尾）
    #[test]
    fn inject_round_rgn_skips_without_anchor() {
        let original = GUI_FIXTURE
            .replace("ShowWindow(hWnd, nCmdShow);", "")
            .replace("UpdateWindow(hWnd);", "");
        let mut code = original.clone();
        assert!(!super::inject_round_rgn(&mut code), "无锚点必须返回 false");
        assert_eq!(code, original, "无锚点时源码必须原样返回");
    }

    /// 圆角注入点必须在 ShowWindow 之前，且用 GetClientRect 取真实客户区（不再猜宽高）
    #[test]
    fn inject_round_rgn_inserts_before_show_window() {
        let mut code = GUI_FIXTURE.to_string();
        assert!(super::inject_round_rgn(&mut code));
        let rgn = code
            .find("SetWindowRgn(hWnd, CreateRoundRectRgn(0, 0, __wte_rc.right + 1, __wte_rc.bottom + 1, 28, 28), TRUE);")
            .unwrap_or_else(|| panic!("got:\n{code}"));
        assert!(rgn < code.find("ShowWindow").unwrap());
        assert!(code.contains("GetClientRect(hWnd, &__wte_rc);"));
        assert!(!super::braces_unbalanced(&code));
    }

    /// WM_CREATE 没写花括号时，static HFONT 必须被 `{}` 包住，且 SendMessage 用 WndProc 的形参名
    #[test]
    fn inject_font_wraps_case_in_block() {
        let mut code = GUI_FIXTURE.to_string();
        assert!(super::inject_yahei_font(&mut code));
        assert!(
            code.contains("SendMessage(hWnd, WM_SETFONT, (WPARAM)__wte_font, TRUE);"),
            "got:\n{code}"
        );
        let comment = code.find("// WebToExeLhm 自动注入：微软雅黑字体").unwrap();
        let after_comment = code[comment..].find('\n').unwrap() + comment + 1;
        assert!(
            code[after_comment..].trim_start().starts_with('{'),
            "static 必须紧跟花括号块，got:\n{code}"
        );
        assert!(!super::braces_unbalanced(&code));
    }

    /// 背景刷 case 必须自带刷子（不引用外部未声明符号），且都插在 default: 之前
    #[test]
    fn inject_brush_cases_are_self_contained() {
        let mut code = GUI_FIXTURE.to_string();
        assert!(super::inject_bg_brush(&mut code));
        assert!(
            code.contains("static HBRUSH __wte_bg = CreateSolidBrush(RGB(248, 250, 252));"),
            "got:\n{code}"
        );
        assert!(
            !code.contains("__wte_bgbrush"),
            "不得再引用未声明的旧刷子符号，got:\n{code}"
        );
        let create = code.find("static HBRUSH __wte_bg = ").unwrap();
        let used = code.find("FillRect((HDC)wParam, NULL, __wte_bg);").unwrap();
        assert!(create < used, "必须先创建刷子再使用");
        let default = code.find("default:").unwrap();
        assert!(code.find("case WM_ERASEBKGND:").unwrap() < default);
        assert!(code.find("case WM_CTLCOLORSTATIC:").unwrap() < default);
        assert!(!super::braces_unbalanced(&code));
    }

    /// switch 没有 default: 时放弃注入（不插到 switch 末尾猜位置）
    #[test]
    fn inject_brush_cases_require_default_label() {
        let original = GUI_FIXTURE.replace("default:", "// otherwise");
        let mut code = original.clone();
        assert!(
            !super::inject_bg_brush(&mut code),
            "无 default 必须返回 false"
        );
        assert_eq!(code, original);
    }

    /// CreateWindowEx 返回值没有赋给变量时，hwnd / 圆角都放弃注入（不硬编码 hwnd）
    #[test]
    fn inject_skips_when_hwnd_not_assigned() {
        let original = r#"int WINAPI WinMain(HINSTANCE hInstance, HINSTANCE, LPSTR, int) {
    WNDCLASSEXW wc = { sizeof(wc) };
    wc.hInstance = hInstance;
    RegisterClassExW(&wc);
    CreateWindowExW(0, L"a", L"a", 0, 0, 0, 640, 420, NULL, NULL, hInstance, NULL);
    ShowWindow(GetActiveWindow(), 1);
    return 0;
}
"#;
        let mut code = original.to_string();
        assert!(
            !super::inject_wm_seticon(&mut code),
            "无赋值左侧变量必须放弃"
        );
        assert!(!super::inject_round_rgn(&mut code), "同上");
        assert_eq!(code, original);
    }

    /// 端到端：四项美化全部注入成功、无 WARN、注入后大括号仍配平
    #[test]
    fn inject_gui_beautifiers_end_to_end_keeps_braces_balanced() {
        let (out, msgs) = super::inject_gui_beautifiers(GUI_FIXTURE);
        let fixes = msgs.iter().filter(|m| m.starts_with("[FIX]")).count();
        assert_eq!(fixes, 4, "四项美化都应注入成功，got {msgs:?}");
        assert!(
            !msgs.iter().any(|m| m.starts_with("[WARN]")),
            "不应有 WARN，got {msgs:?}"
        );
        assert!(!super::braces_unbalanced(&out), "got:\n{out}");
        assert!(out.contains("loadicon") || out.contains("LoadIcon"));
        assert!(out.contains("SetWindowRgn"));
        assert!(out.contains("CreateFont"));
        assert!(out.contains("WM_ERASEBKGND"));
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

    /// BUG 复现：JS 内容里出现 `<script` 字样（动态加载脚本的常见写法），
    /// 旧实现用 `matches("<script").count()` 子串计数，把 JS 字符串里的
    /// `<script src="...">` 误计为开标签 → 虚增 script_open → 误报「未闭合」。
    /// 完整页面（含 </script></body></html>）被拒绝，导致 500 行 HTML 编译不了。
    #[test]
    fn html_script_literal_in_js_is_not_false_positive() {
        let html = "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"></head><body>\
<button id=\"b\">打</button>\
<script>\
  // 动态注入脚本：JS 字符串里出现 <script 字样\
  var s = '<script src=\"https://cdn.example/x.js\"></' + 'script>';\
  document.write(s);\
</script>\
</body></html>";
        assert!(
            super::html_fatal_problem(html).is_none(),
            "JS 内容含 <script 字样不应误报「未闭合 <script>」"
        );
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
        assert!(
            once.contains("addEventListener('error'")
                || once.contains("addEventListener('unhandledrejection'")
        );
        let pos_overlay = once.find("__wte_err_overlay").unwrap();
        let pos_body_end = once.rfind("</body>").unwrap();
        assert!(pos_overlay < pos_body_end, "浮层必须在 </body> 之前");
        // 二次处理不再重复注入
        let twice = super::inject_error_overlay(&once);
        assert_eq!(
            twice.matches("__wte_err_overlay").count(),
            once.matches("__wte_err_overlay").count()
        );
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

    // ---------- MinGW 宽字符物理兜底 ----------

    /// 纯净 MinGW 不开 UNICODE：SetConsoleTitle(L"…") 的 L 必须被物理删掉。
    #[test]
    fn sanitize_mingw_wide_drops_l_prefix() {
        let code = "#include <windows.h>\nint main() {\n    SetConsoleTitle(L\"简易钢琴\");\n    return 0;\n}\n";
        let (out, n) = super::sanitize_mingw_wide(code);
        assert_eq!(n, 1);
        assert!(out.contains("SetConsoleTitle(\"简易钢琴\")"), "{out}");
        assert!(!out.contains("L\"简易钢琴\""), "{out}");
        // 中文必须完好（字节级删除 L 不能破坏 UTF-8）
        assert!(out.contains("简易钢琴"));
    }

    /// SetWindowText(L"…") 同样要删 L；但显式 .W 版本必须保留 L"字符串"。
    #[test]
    fn sanitize_mingw_wide_keeps_wide_suffix() {
        let code = "SetWindowText(hwnd, L\"标题\");\nSetWindowTextW(hwnd, L\"标题\");\n";
        let (out, n) = super::sanitize_mingw_wide(code);
        assert_eq!(n, 1, "只应修普通版本：{out}");
        assert!(out.contains("SetWindowText(hwnd, \"标题\")"), "{out}");
        assert!(out.contains("SetWindowTextW(hwnd, L\"标题\")"), "{out}");
    }

    /// 显式 A 版本也接受 const char*，L 前缀必须删。
    #[test]
    fn sanitize_mingw_wide_drops_l_for_ansi_suffix() {
        let code = "SetWindowTextA(hwnd, L\"标题\");\n";
        let (out, n) = super::sanitize_mingw_wide(code);
        assert_eq!(n, 1);
        assert!(out.contains("SetWindowTextA(hwnd, \"标题\")"), "{out}");
    }

    /// 不含宽字符前缀的代码必须原样返回，计数为 0。
    #[test]
    fn sanitize_mingw_wide_untouched_clean_code() {
        let code =
            "#include <iostream>\nint main() {\n    std::cout << \"hello\";\n    return 0;\n}\n";
        let (out, n) = super::sanitize_mingw_wide(code);
        assert_eq!(n, 0);
        assert_eq!(out, code);
    }

    /// 多处同时命中：计数正确，全部被修。
    #[test]
    fn sanitize_mingw_wide_multiple_hits() {
        let code = "SetConsoleTitle(L\"A\");\nSetConsoleTitle(L\"简易钢琴\");\nSetWindowText(h, L\"B\");\n";
        let (out, n) = super::sanitize_mingw_wide(code);
        assert_eq!(n, 3, "{out}");
        assert!(!out.contains("L\""), "{out}");
        assert!(out.contains("SetConsoleTitle(\"简易钢琴\")"), "{out}");
    }

    // ---------- 控制台 UTF-16 输出兜底（防「满屏 �」死循环） ----------

    /// 实测驱动：`_setmode(_O_U16TEXT)` + `wcout` + `L""` 必须被铲成窄字符 UTF-8 输出。
    #[test]
    fn sanitize_console_u16_converts_wide_output() {
        let code = concat!(
            "#include <windows.h>\n",
            "#include <io.h>\n",
            "#include <fcntl.h>\n",
            "#include <iostream>\n",
            "int main(){\n",
            "    _setmode(_fileno(stdout), _O_U16TEXT);\n",
            "    std::wcout << L\"欢迎来到猜数字游戏\" << std::endl;\n",
            "    std::wcin.get();\n",
            "    return 0;\n",
            "}\n",
        );
        let (out, n) = super::sanitize_console_u16(code);
        assert!(n >= 3, "n={n}, out={out}");
        assert!(!out.contains("_O_U16TEXT"), "{out}");
        assert!(!out.contains("wcout"), "{out}");
        assert!(!out.contains("L\""), "{out}");
        assert!(out.contains("std::cout << \"欢迎来到猜数字游戏\""), "{out}");
        assert!(
            out.contains("#include <windows.h>"),
            "头文件不能被误删：{out}"
        );
    }

    /// 混用 Win32 宽字符 API 的文件必须原样保留（删 L 会直接编译失败）。
    #[test]
    fn sanitize_console_u16_keeps_wide_api_code() {
        let code = concat!(
            "int main(){\n",
            "    _setmode(_fileno(stdout), _O_U16TEXT);\n",
            "    SetWindowTextW(hwnd, L\"标题\");\n",
            "    return 0;\n",
            "}\n",
        );
        let (out, n) = super::sanitize_console_u16(code);
        assert_eq!(n, 0);
        assert_eq!(out, code);
    }

    /// 没有 UTF-16 输出的干净代码必须零改动（幂等，避免把正常程序改坏）。
    #[test]
    fn sanitize_console_u16_untouched_clean_code() {
        let code = "#include <iostream>\nint main(){ std::cout << \"OK\" << std::endl; }\n";
        let (out, n) = super::sanitize_console_u16(code);
        assert_eq!(n, 0);
        assert_eq!(out, code);
    }

    // ---------- 并发写保护（revision / CAS）----------

    /// 端到端：读到 v1、磁盘已变 v2 时 write_code 必须整笔拒绝（STALE_WRITE），
    /// 磁盘保持 v2 原样；带正确 sha 时放行，并把这一笔记进 .wte/rev_log.jsonl。
    #[tokio::test]
    async fn write_code_rejects_stale_revision() {
        let dir = std::env::temp_dir().join(format!("wte_cas_e2e_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let v1 = "// v1\nint main() { return 0; }\n";
        std::fs::write(dir.join("src").join("main.cpp"), v1).unwrap();
        let stale = crate::commands::revision::sha_of_file(&dir.join("src/main.cpp")).unwrap();

        // 另一个会话把手上的改动写进去了
        let v2 = "// v2 by other session\nint main() { return 2; }\n";
        std::fs::write(dir.join("src").join("main.cpp"), v2).unwrap();

        let expect = Some(vec![crate::commands::revision::PathSha {
            path: "src/main.cpp".to_string(),
            sha: stale,
        }]);
        let err = super::write_code(
            dir.to_string_lossy().to_string(),
            "// v3 from me\nint main() { return 3; }\n".to_string(),
            None,
            None,
            None,
            expect,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "STALE_WRITE", "{}", err.message);
        // 盘上仍是别人的 v2，绝没被覆盖
        assert_eq!(
            std::fs::read_to_string(dir.join("src/main.cpp")).unwrap(),
            v2
        );

        // 重读拿到最新 sha 后再写 → 放行，并留台账
        let fresh = crate::commands::revision::sha_of_file(&dir.join("src/main.cpp")).unwrap();
        let ok = super::write_code(
            dir.to_string_lossy().to_string(),
            "// v3 from me\nint main() { return 3; }\n".to_string(),
            None,
            None,
            None,
            Some(vec![crate::commands::revision::PathSha {
                path: "src/main.cpp".to_string(),
                sha: fresh,
            }]),
        )
        .await
        .unwrap();
        assert!(!ok.files[0].sha.is_empty(), "写入结果必须回传新 sha");
        assert!(std::fs::read_to_string(dir.join("src/main.cpp"))
            .unwrap()
            .contains("v3 from me"));
        let log = std::fs::read_to_string(dir.join(".wte/rev_log.jsonl")).unwrap();
        let last: serde_json::Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
        assert_eq!(last["path"], "src/main.cpp");
        assert_eq!(last["tool"], "write_file");
    }

    // ---------- Replit 式检查点快照 ----------

    /// 端到端：write_code 覆盖前自动快照 → rollback 后内容还原为快照前的版本，
    /// 且该轮及更新轮的快照目录被删除。
    #[tokio::test]
    async fn snapshot_then_rollback_restores_previous_content() {
        let dir = std::env::temp_dir().join(format!("wte_snap_e2e_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let original = "// round-0\nint main() { return 0; }\n";
        std::fs::write(dir.join("src").join("main.cpp"), original).unwrap();

        // 第一轮重写：旧内容进 round-1 快照
        let r1 = super::write_code(
            dir.to_string_lossy().to_string(),
            "// round-1\n#include <iostream>\nint main() { std::cout << 1; return 0; }\n"
                .to_string(),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert!(r1.entry_path.ends_with("main.cpp"));
        assert!(std::fs::read_to_string(dir.join("src/main.cpp"))
            .unwrap()
            .contains("round-1"));

        let snaps = super::list_snapshots(dir.to_string_lossy().to_string())
            .await
            .unwrap();
        assert_eq!(snaps.len(), 1, "{snaps:?}");
        assert_eq!(snaps[0].round, 1);
        assert_eq!(snaps[0].files, vec!["src/main.cpp".to_string()]);
        assert!(snaps[0].ts_ms > 0, "meta.json 里应有时间戳");
        // 快照内容 = 覆盖前的原文件
        assert_eq!(
            std::fs::read_to_string(dir.join(".wte-snapshots/round-1/src/main.cpp")).unwrap(),
            original
        );

        // 第二轮重写：round-1 的内容进 round-2 快照
        super::write_code(
            dir.to_string_lossy().to_string(),
            "// round-2\n#include <iostream>\nint main() { std::cout << 2; return 0; }\n"
                .to_string(),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            super::list_snapshots(dir.to_string_lossy().to_string())
                .await
                .unwrap()
                .len(),
            2
        );

        // 回滚到第 1 轮：文件还原为快照前的原内容
        let restored = super::rollback_snapshot(dir.to_string_lossy().to_string(), 1)
            .await
            .unwrap();
        assert_eq!(restored, vec!["src/main.cpp".to_string()]);
        assert_eq!(
            std::fs::read_to_string(dir.join("src/main.cpp")).unwrap(),
            original
        );
        // 回滚后该轮及更新轮（round-1 / round-2）全部删除
        assert!(!dir.join(".wte-snapshots/round-1").exists());
        assert!(!dir.join(".wte-snapshots/round-2").exists());
        assert!(super::list_snapshots(dir.to_string_lossy().to_string())
            .await
            .unwrap()
            .is_empty());

        // 清理全部快照：无快照时返回 false，目录也被移除
        std::fs::write(dir.join("src/main.cpp"), original).unwrap();
        super::write_code(
            dir.to_string_lossy().to_string(),
            "// round-3\n#include <iostream>\nint main() { std::cout << 3; return 0; }\n"
                .to_string(),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert!(super::clear_snapshots(dir.to_string_lossy().to_string())
            .await
            .unwrap());
        assert!(!dir.join(".wte-snapshots").exists());
        assert!(!super::clear_snapshots(dir.to_string_lossy().to_string())
            .await
            .unwrap());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 首次写入（目标文件不存在）不建空快照：round 从第一次真正覆盖才开始计数。
    #[tokio::test]
    async fn snapshot_skipped_when_no_existing_files() {
        let dir = std::env::temp_dir().join(format!("wte_snap_new_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        super::write_code(
            dir.to_string_lossy().to_string(),
            "#include <iostream>\nint main() { std::cout << \"first\"; return 0; }\n".to_string(),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert!(
            super::list_snapshots(dir.to_string_lossy().to_string())
                .await
                .unwrap()
                .is_empty(),
            "全新工程不应产生快照"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 文件树数据源：只列当前源码并跳过 .wte-snapshots；read_snapshot_file 能读回快照内容，
    /// 快照里不存在的文件返回 present=false。
    #[tokio::test]
    async fn list_project_files_skips_snapshots_and_reads_snapshot_file() {
        let dir = std::env::temp_dir().join(format!("wte_files_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".wte-snapshots/round-1/src")).unwrap();
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/main.cpp"), "// current").unwrap();
        std::fs::write(dir.join(".wte-snapshots/round-1/src/main.cpp"), "// old").unwrap();

        let root = dir.to_string_lossy().to_string();
        let files = super::list_project_files(root.clone()).await.unwrap();
        assert_eq!(files.len(), 1, "快照副本不能出现在文件树：{files:?}");
        assert_eq!(files[0].path, "src/main.cpp");
        // 实时预览靠 mtime 判断「文件有没有变」：真实文件必须带毫秒时间戳
        assert!(files[0].mtime_ms > 0, "真实文件应带 mtime：{files:?}");

        let snap = super::read_snapshot_file(root.clone(), 1, "src/main.cpp".to_string())
            .await
            .unwrap();
        assert!(snap.present);
        assert_eq!(snap.code, "// old");

        let missing = super::read_snapshot_file(root, 1, "src/new.cpp".to_string())
            .await
            .unwrap();
        assert!(!missing.present);
        assert_eq!(missing.code, "");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 全局搜索：大小写不敏感、行号正确、跳过快照副本与噪声目录。
    #[tokio::test]
    async fn grep_project_finds_lines_and_skips_snapshots() {
        let dir = std::env::temp_dir().join(format!("wte_grep_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".wte-snapshots/round-1/src")).unwrap();
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/a.cpp"), "int main() {\n  return Hello;\n}\n").unwrap();
        std::fs::write(dir.join(".wte-snapshots/round-1/src/a.cpp"), "Hello old\n").unwrap();

        let root = dir.to_string_lossy().to_string();
        let r = super::grep_project(root, "hello".to_string(), Some(10), None, None, None)
            .await
            .unwrap();
        assert_eq!(r.hits.len(), 1, "只应命中当前源码：{:?}", r.hits);
        assert_eq!(r.hits[0].path, "src/a.cpp");
        assert_eq!(r.hits[0].line, 2);
        assert!(r.hits[0].text.contains("Hello"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// collect_sources 绝不能扫 .wte-snapshots（快照里的旧 .cpp 一旦进编译就是重复定义）。
    #[test]
    fn collect_sources_skips_snapshot_dir() {
        let dir = std::env::temp_dir().join(format!("wte_snap_scan_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(
            dir.join("src")
                .join(".wte-snapshots")
                .join("round-1")
                .join("src"),
        )
        .unwrap();
        std::fs::write(dir.join("src").join("main.cpp"), "int main() { return 0; }").unwrap();
        std::fs::write(
            dir.join("src")
                .join(".wte-snapshots")
                .join("round-1")
                .join("src")
                .join("main.cpp"),
            "int main() { return 1; }",
        )
        .unwrap();
        let found = crate::security::collect_sources(&dir);
        assert_eq!(found.len(), 1, "快照目录里的 .cpp 不能参与编译：{found:?}");
        assert!(found[0].ends_with("main.cpp"));
        assert!(
            !found[0].to_string_lossy().contains(".wte-snapshots"),
            "收集结果不能含快照路径：{found:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// prune：超过 5 轮自动删最旧，只保留最近 5 轮。
    #[test]
    fn snapshot_prune_keeps_latest_five_rounds() {
        let dir = std::env::temp_dir().join(format!("wte_snap_prune_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let mut expected_round = 1u32;
        for i in 0..7u32 {
            std::fs::write(dir.join("src/main.cpp"), format!("// v{i}")).unwrap();
            let round = super::snapshot_files(&dir, &["src/main.cpp".to_string()])
                .unwrap()
                .expect("已存在文件必须产生快照");
            assert_eq!(round, expected_round, "轮次应从 1 连续递增");
            expected_round += 1;
        }
        let rounds = super::existing_rounds(&dir);
        assert_eq!(rounds, vec![3, 4, 5, 6, 7], "只保留最近 5 轮：{rounds:?}");
        // 保留下来的最旧一轮（round-3）内容应是第 2 次写入前的 v2
        assert_eq!(
            std::fs::read_to_string(dir.join(".wte-snapshots/round-3/src/main.cpp")).unwrap(),
            "// v2"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// RAE 测试专用临时目录（用进程号隔离，避免并行测试互踩）。
    fn tmp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("wte_rae_{tag}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    // ---------- RAE 规范：create_rae_project ----------

    #[test]
    fn rae_template_normalization_and_invalid() {
        assert_eq!(super::normalize_rae_template("cpp").unwrap(), "cpp");
        assert_eq!(super::normalize_rae_template("C++").unwrap(), "cpp");
        assert_eq!(super::normalize_rae_template("python").unwrap(), "python");
        assert_eq!(super::normalize_rae_template("html").unwrap(), "html");
        assert_eq!(super::normalize_rae_template("blank").unwrap(), "blank");
        assert_eq!(super::normalize_rae_template("").unwrap(), "blank");
        assert_eq!(
            super::normalize_rae_template("ruby").unwrap_err().code,
            "RAE_TEMPLATE_INVALID"
        );
    }

    #[test]
    fn rae_placeholder_compiles_for_cpp_and_empty_for_blank() {
        let (entry, code) = super::placeholder_for_rae("cpp");
        assert_eq!(entry, "src/main.cpp");
        assert!(code.contains("int main"), "C++ 占位必须含 main");
        assert!(
            code.contains("#include <iostream>"),
            "C++ 占位必须含 iostream"
        );

        let (entry, code) = super::placeholder_for_rae("python");
        assert_eq!(entry, "src/main.py");
        assert!(code.contains("print("));

        let (entry, code) = super::placeholder_for_rae("blank");
        assert_eq!(entry, "");
        assert!(code.is_empty());
    }

    #[tokio::test]
    async fn rae_create_project_writes_skeleton_meta_and_placeholder() {
        let dir = tmp_dir("rae");
        let meta = super::create_rae_project(
            "贪吃蛇".to_string(),
            Some(dir.to_string_lossy().to_string()),
            Some("cpp".to_string()),
        )
        .await
        .expect("应创建成功");

        assert!(!meta.project_id.is_empty(), "必须有唯一 projectId");
        assert_eq!(meta.name, "贪吃蛇");
        assert_eq!(meta.template, "cpp");
        assert_eq!(meta.version, "v0.1.0");
        assert_eq!(meta.entry_file, "src/main.cpp");
        assert!(meta.compile_ready, "cpp 模板必须写好占位");
        assert!(meta.initial_code.contains("int main"));
        assert!(
            meta.root.starts_with(&dir.to_string_lossy().to_string()),
            "root 应在基目录内"
        );

        // 骨架存在
        let project = std::path::PathBuf::from(&meta.root);
        assert!(project.join("src").is_dir(), "src/ 目录必须存在");
        assert!(project.join(".wte").is_dir(), ".wte/ 目录必须存在");
        assert!(project.join("src/main.cpp").is_file(), "入口占位必须存在");

        // meta.json 记录创建时间/类型/版本
        let raw = std::fs::read_to_string(project.join(".wte/meta.json")).unwrap();
        let m: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(m["projectId"], meta.project_id);
        assert_eq!(m["name"], "贪吃蛇");
        assert_eq!(m["title"], "贪吃蛇");
        assert!(
            m["dir"].as_str().unwrap().starts_with("proj_"),
            "物理目录名必须纯英文前缀"
        );
        assert_eq!(m["template"], "cpp");
        assert_eq!(m["version"], "v0.1.0");
        assert_eq!(m["entryFile"], "src/main.cpp");
        assert!(m["createdAt"].as_i64().unwrap() > 0, "必须记录创建时间");

        // history.json 空白（检查点起始）
        assert_eq!(
            std::fs::read_to_string(project.join(".wte/history.json")).unwrap(),
            "[]"
        );

        // 同名项目：物理目录改英文时间戳后，重复创建落在独立目录，绝不覆盖原项目
        let dup = super::create_rae_project(
            "贪吃蛇".to_string(),
            Some(dir.to_string_lossy().to_string()),
            Some("cpp".to_string()),
        )
        .await
        .expect("同名项目应创建独立英文目录（不再因目录名撞名报错）");
        assert_ne!(dup.root, meta.root, "同名项目必须落在不同目录");
        assert_eq!(dup.title, "贪吃蛇", "title 保留原始中文项目名");
        assert!(dup.dir.starts_with("proj_"), "物理目录名必须纯英文前缀");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn rae_create_project_blank_has_no_entry_and_path_traversal_blocked() {
        let dir = tmp_dir("rae-blank");
        // blank 模板：只建骨架，不写占位
        let meta = super::create_rae_project(
            "空项目".to_string(),
            Some(dir.to_string_lossy().to_string()),
            Some("blank".to_string()),
        )
        .await
        .expect("blank 应创建成功");
        assert_eq!(meta.entry_file, "");
        assert!(!meta.compile_ready);
        assert!(meta.initial_code.is_empty());
        assert!(!std::path::PathBuf::from(&meta.root)
            .join("src/main.cpp")
            .exists());

        // 路径穿越：../evil 净化后必须落在基目录内（绝不越界）
        let evil = super::create_rae_project(
            "../evil".to_string(),
            Some(dir.to_string_lossy().to_string()),
            Some("cpp".to_string()),
        )
        .await
        .expect("净化后仍是合法单段名，应能创建");
        let evil_path = std::path::PathBuf::from(&evil.root);
        let base = dunce::simplified(&dir);
        assert!(
            evil_path.starts_with(&base),
            "净化后的项目路径必须仍在基目录内，got {}",
            evil.root
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
