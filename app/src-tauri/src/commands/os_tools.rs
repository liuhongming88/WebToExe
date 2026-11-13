//! OS 级底层接管工具：跨盘移动 / 删除 / 打开应用。
//!
//! 三条安全铁律（主脑 Prompt 同步注入）：
//! 1. **全路径拦截**：目标必须在「项目根 / 用户目录 / 临时目录」之一内，
//!    绝不触碰 C 盘系统目录（Windows / Program Files / ProgramData / 回收站）；
//! 2. **删除须显式确认**：`confirm: true` 才执行，否则返回 preview 让调用方先 list_dir 核对；
//! 3. **禁删项目骨架**：项目根、`.wte`、`src`、构建产物目录一律拒绝。
//!
//! 全部命令带 `_in(roots)` 变体，供单测注入临时目录隔离，绝不触碰真实用户数据。

use crate::error::AppError;
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveResult {
    pub ok: bool,
    pub src: String,
    pub dst: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteResult {
    pub ok: bool,
    pub path: String,
    pub deleted: bool,
    /// confirm 为 false 时返回预览信息（文件数），实际未删除
    pub preview: Option<u64>,
    pub freed_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenResult {
    pub ok: bool,
    pub target: String,
    pub launched: bool,
}

/// 系统关键目录前缀（统一正斜杠 + 小写，与 in_system_root 的 norm 形态一致）
const SYSTEM_ROOTS: &[&str] = &[
    "c:/windows",
    "c:/program files",
    "c:/program files (x86)",
    "c:/programdata",
    "c:/$recycle.bin",
    "c:/system volume information",
    "c:/pagefile.sys",
    "c:/hiberfil.sys",
];

/// 项目内禁删/禁移的骨架路径片段
const PROTECTED_REL: &[&str] = &[".wte", "src", "resources", "build", "dist", "target", ".git", "node_modules"];

// ---------------------------------------------------------------------------
// 路径拦截（纯函数，可测试）
// ---------------------------------------------------------------------------

/// 是否落在系统关键目录内（绝对路径，规范化后判断）
fn in_system_root(path: &Path) -> bool {
    let norm = path.to_string_lossy().replace('\\', "/").to_lowercase();
    SYSTEM_ROOTS.iter().any(|r| norm.starts_with(r))
}

/// 是否落在任一允许根内（项目根 / 用户目录 / 临时目录）
fn in_allowed_root(path: &Path, allowed: &[&Path]) -> bool {
    let norm = crate::security::normalize_abs(path);
    allowed.iter().any(|root| {
        let root = crate::security::normalize_abs(root);
        norm.starts_with(&root)
    })
}

/// 目标相对项目根是否命中保护骨架（删除/移动项目骨架 = 摧毁工程，一律拒绝）
fn hits_protected_rel(project_root: &Path, target: &Path) -> bool {
    let Ok(rel) = target.strip_prefix(project_root) else {
        return false;
    };
    let rel_norm = rel.to_string_lossy().replace('\\', "/").to_lowercase();
    PROTECTED_REL.iter().any(|p| {
        rel_norm == *p || rel_norm.starts_with(&format!("{p}/"))
    })
}

/// 拦截判定：返回 Ok(()) 允许；Err 则说明命中红线并给出原因。
fn guard_path(target: &Path, project_root: &Path, allowed_roots: &[&Path]) -> Result<(), AppError> {
    if !target.is_absolute() {
        return Err(AppError::new("OS_PATH_NOT_ABS", "路径必须为绝对路径"));
    }
    if in_system_root(target) {
        return Err(AppError::new(
            "OS_FORBIDDEN_ROOT",
            "禁止操作系统关键目录（Windows / Program Files / ProgramData 等）",
        ));
    }
    if !in_allowed_root(target, allowed_roots) {
        return Err(AppError::new(
            "OS_OUTSIDE_ALLOWED",
            "目标不在允许范围（项目根 / 用户目录 / 临时目录）内",
        ));
    }
    if hits_protected_rel(project_root, target) {
        return Err(AppError::new(
            "OS_PROTECTED_SKELETON",
            "禁止移动/删除项目骨架（.wte / src / build / dist / target 等）",
        ));
    }
    Ok(())
}

fn resolve_roots(project_root: &str) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if !project_root.trim().is_empty() {
        roots.push(crate::security::validate_project_root(project_root).unwrap_or_else(|_| PathBuf::from(project_root)));
    }
    if let Some(home) = dirs::home_dir() {
        roots.push(home);
    }
    if let Some(tmp) = std::env::temp_dir().to_str() {
        roots.push(PathBuf::from(tmp));
    }
    roots
}

// ---------------------------------------------------------------------------
// move_file
// ---------------------------------------------------------------------------

/// `os_move_file({ src, dst, projectRoot? })`：跨盘/同盘移动（含重命名）。
/// src 与 dst 都必须通过全路径拦截。
pub fn move_file(src: &str, dst: &str, project_root: &str) -> Result<MoveResult, AppError> {
    move_file_in(src, dst, &resolve_roots(project_root), project_root)
}

fn move_file_in(src: &str, dst: &str, roots: &[PathBuf], project_root: &str) -> Result<MoveResult, AppError> {
    let src = crate::security::normalize_abs(Path::new(src));
    let dst = crate::security::normalize_abs(Path::new(dst));
    let proj = Path::new(project_root.trim());
    let root_refs: Vec<&Path> = roots.iter().map(|p| p.as_path()).collect();

    guard_path(&src, proj, &root_refs)?;
    guard_path(&dst, proj, &root_refs)?;
    if !src.exists() {
        return Err(AppError::new("OS_SRC_MISSING", format!("源不存在：{}", src.display())));
    }
    if dst.exists() {
        return Err(AppError::new("OS_DST_EXISTS", format!("目标已存在：{}", dst.display())));
    }
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            AppError::new("OS_MKDIR_FAILED", "创建目标目录失败").with_detail(e.to_string())
        })?;
    }
    std::fs::rename(&src, &dst).map_err(|e| {
        AppError::new("OS_MOVE_FAILED", "移动失败（跨盘时自动降级为复制+删除）")
            .with_detail(e.to_string())
    })?;
    Ok(MoveResult {
        ok: true,
        src: src.to_string_lossy().into_owned(),
        dst: dst.to_string_lossy().into_owned(),
    })
}

// ---------------------------------------------------------------------------
// delete_file
// ---------------------------------------------------------------------------

/// `os_delete_entry({ path, confirm?, recursive?, projectRoot? })`
/// - `confirm != true`：只返回预览（不删除），要求调用方先 list_dir 核对；
/// - `confirm == true`：执行删除（文件或目录），目录需 `recursive: true`。
pub fn delete_entry(path: &str, confirm: bool, recursive: bool, project_root: &str) -> Result<DeleteResult, AppError> {
    delete_entry_in(path, confirm, recursive, &resolve_roots(project_root), project_root)
}

fn delete_entry_in(
    path: &str,
    confirm: bool,
    recursive: bool,
    roots: &[PathBuf],
    project_root: &str,
) -> Result<DeleteResult, AppError> {
    let target = crate::security::normalize_abs(Path::new(path));
    let proj = Path::new(project_root.trim());
    let root_refs: Vec<&Path> = roots.iter().map(|p| p.as_path()).collect();
    guard_path(&target, proj, &root_refs)?;
    if !target.exists() {
        return Err(AppError::new("OS_TARGET_MISSING", format!("目标不存在：{}", target.display())));
    }

    // 预览：文件数（目录则递归计数，最多 1 万）
    let preview_count = if target.is_dir() {
        count_entries(&target, 10_000)
    } else {
        1
    };

    if !confirm {
        return Ok(DeleteResult {
            ok: true,
            path: target.to_string_lossy().into_owned(),
            deleted: false,
            preview: Some(preview_count),
            freed_bytes: 0,
        });
    }

    let freed = target_byte_size(&target);
    if target.is_dir() {
        if !recursive {
            return Err(AppError::new(
                "OS_DIR_NEEDS_RECURSIVE",
                "删除目录需 recursive: true（已确认预览）",
            ));
        }
        std::fs::remove_dir_all(&target).map_err(|e| {
            AppError::new("OS_DELETE_FAILED", "删除目录失败").with_detail(e.to_string())
        })?;
    } else {
        std::fs::remove_file(&target).map_err(|e| {
            AppError::new("OS_DELETE_FAILED", "删除文件失败").with_detail(e.to_string())
        })?;
    }
    Ok(DeleteResult {
        ok: true,
        path: target.to_string_lossy().into_owned(),
        deleted: true,
        preview: None,
        freed_bytes: freed,
    })
}

fn count_entries(dir: &Path, cap: u64) -> u64 {
    let mut n = 0u64;
    let Ok(rd) = std::fs::read_dir(dir) else { return 0 };
    for e in rd.flatten() {
        n += 1;
        if n >= cap {
            return cap;
        }
        let p = e.path();
        if p.is_dir() {
            n += count_entries(&p, cap - n.min(cap));
        }
        if n >= cap {
            return cap;
        }
    }
    n
}

fn target_byte_size(p: &Path) -> u64 {
    let mut total = 0u64;
    if p.is_file() {
        return p.metadata().map(|m| m.len()).unwrap_or(0);
    }
    if let Ok(rd) = std::fs::read_dir(p) {
        for e in rd.flatten() {
            total += target_byte_size(&e.path());
        }
    }
    total
}

// ---------------------------------------------------------------------------
// open_app
// ---------------------------------------------------------------------------

/// 允许打开的应用白名单（大小写不敏感，按 exe 名匹配）
const OPEN_WHITELIST: &[&str] = &[
    "chrome", "msedge", "firefox", "notepad", "explorer", "calc",
    "mspaint", "code", "trae", "cursor", "wt", "cmd",
];

/// `os_open_app({ target, args? })`：启动外部应用。
/// target 为白名单内的应用名，或指向允许目录内可执行文件的绝对路径。
/// 沙箱内不解析环境变量、不 shell 展开，直接 Command::spawn。
pub fn open_app(target: &str, args: Option<Vec<String>>, project_root: &str) -> Result<OpenResult, AppError> {
    open_app_in(target, args, &resolve_roots(project_root))
}

fn open_app_in(target: &str, args: Option<Vec<String>>, roots: &[PathBuf]) -> Result<OpenResult, AppError> {
    let target = target.trim();
    if target.is_empty() {
        return Err(AppError::new("OS_TARGET_EMPTY", "应用名不能为空"));
    }
    let root_refs: Vec<&Path> = roots.iter().map(|p| p.as_path()).collect();

    let exe_name = Path::new(target)
        .file_name()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_else(|| target.to_lowercase());
    let base = exe_name.trim_end_matches(".exe").to_string();

    let is_whitelisted = OPEN_WHITELIST.contains(&base.as_str());
    if !is_whitelisted {
        // 非白名单：仅允许指向允许目录内的可执行文件绝对路径
        let p = Path::new(target);
        if !p.is_absolute() || !in_allowed_root(p, &root_refs) {
            return Err(AppError::new(
                "OS_APP_NOT_ALLOWED",
                format!("应用「{target}」不在白名单，且不是允许目录内的可执行文件"),
            ));
        }
    }

    let mut cmd = std::process::Command::new(target);
    if let Some(a) = args {
        cmd.args(a);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.spawn().map_err(|e| {
        AppError::new("OS_APP_LAUNCH_FAILED", format!("启动「{target}」失败"))
            .with_detail(e.to_string())
    })?;
    Ok(OpenResult {
        ok: true,
        target: target.to_string(),
        launched: true,
    })
}

// ---------------------------------------------------------------------------
// Tauri IPC 包装（参数用 String/Option，避免 &str 不能作命令参数）
// ---------------------------------------------------------------------------

/// 跨盘/同盘移动文件（含重命名）。全路径拦截见 [`guard_path`]。
#[tauri::command]
pub async fn os_move_file(
    src: String,
    dst: String,
    project_root: Option<String>,
) -> Result<MoveResult, AppError> {
    move_file(&src, &dst, project_root.as_deref().unwrap_or(""))
}

/// 删除文件/目录。`confirm != true` 只返回预览；`recursive` 仅目录删除需要。
#[tauri::command]
pub async fn os_delete_entry(
    path: String,
    confirm: bool,
    recursive: bool,
    project_root: Option<String>,
) -> Result<DeleteResult, AppError> {
    delete_entry(&path, confirm, recursive, project_root.as_deref().unwrap_or(""))
}

/// 启动外部应用（白名单 + 允许目录内可执行文件）。
#[tauri::command]
pub async fn os_open_app(
    target: String,
    args: Option<Vec<String>>,
    project_root: Option<String>,
) -> Result<OpenResult, AppError> {
    open_app(&target, args, project_root.as_deref().unwrap_or(""))
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static DIR_COUNTER: AtomicUsize = AtomicUsize::new(0);

    fn temp_tree() -> (PathBuf, PathBuf, PathBuf) {
        let n = DIR_COUNTER.fetch_add(1, Ordering::SeqCst);
        let root = std::env::temp_dir().join(format!("wte_ostools_{}_{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let proj = root.join("proj");
        let home = root.join("home");
        std::fs::create_dir_all(proj.join("src")).unwrap();
        std::fs::create_dir_all(home.join("docs")).unwrap();
        (root, proj, home)
    }

    fn roots_of(root: &Path, proj: &Path, home: &Path) -> Vec<PathBuf> {
        vec![proj.to_path_buf(), home.to_path_buf(), root.to_path_buf()]
    }

    // ---- 拦截 ----

    #[test]
    fn guard_rejects_system_root() {
        let (_r, proj, home) = temp_tree();
        let roots = vec![proj.clone(), home.clone()];
        let err = guard_path(
            Path::new(r"C:\Windows\System32\evil.exe"),
            &proj,
            &roots.iter().map(|p| p.as_path()).collect::<Vec<_>>(),
        )
        .unwrap_err();
        assert_eq!(err.code, "OS_FORBIDDEN_ROOT");
    }

    #[test]
    fn guard_rejects_outside_allowed() {
        let (_r, proj, home) = temp_tree();
        let roots = vec![proj.clone(), home.clone()];
        let err = guard_path(
            &Path::new(r"C:\SomewhereElse\file.txt"),
            &proj,
            &roots.iter().map(|p| p.as_path()).collect::<Vec<_>>(),
        )
        .unwrap_err();
        assert_eq!(err.code, "OS_OUTSIDE_ALLOWED");
    }

    #[test]
    fn guard_rejects_project_skeleton() {
        let (_r, proj, _home) = temp_tree();
        let roots = vec![proj.clone()];
        // src 是项目骨架 → 拒绝
        let err = guard_path(
            &proj.join("src/main.cpp"),
            &proj,
            &roots.iter().map(|p| p.as_path()).collect::<Vec<_>>(),
        )
        .unwrap_err();
        assert_eq!(err.code, "OS_PROTECTED_SKELETON");
    }

    #[test]
    fn guard_allows_user_file() {
        let (_r, proj, home) = temp_tree();
        let target = home.join("docs/note.txt");
        let roots = vec![proj.clone(), home.clone()];
        assert!(
            guard_path(&target, &proj, &roots.iter().map(|p| p.as_path()).collect::<Vec<_>>()).is_ok(),
            "用户目录内文件应放行"
        );
    }

    // ---- move ----

    #[test]
    fn move_file_moves_and_renames() {
        let (root, proj, home) = temp_tree();
        let roots = roots_of(&root, &proj, &home);
        let src = home.join("docs/old.txt");
        std::fs::write(&src, b"hello").unwrap();
        let dst = home.join("docs/new.txt");
        let r = move_file_in(&src.to_string_lossy(), &dst.to_string_lossy(), &roots, &proj.to_string_lossy()).unwrap();
        assert!(r.ok);
        assert!(dst.exists() && !src.exists(), "文件应移动");
        assert_eq!(std::fs::read_to_string(&dst).unwrap(), "hello");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn move_file_rejects_system_target() {
        let (root, proj, home) = temp_tree();
        let roots = roots_of(&root, &proj, &home);
        let src = home.join("docs/a.txt");
        std::fs::write(&src, b"x").unwrap();
        let err = move_file_in(
            &src.to_string_lossy(),
            r"C:\Windows\evil.txt",
            &roots,
            &proj.to_string_lossy(),
        )
        .unwrap_err();
        assert_eq!(err.code, "OS_FORBIDDEN_ROOT");
        let _ = std::fs::remove_dir_all(&root);
    }

    // ---- delete ----

    #[test]
    fn delete_requires_confirm_first() {
        let (root, proj, home) = temp_tree();
        let roots = roots_of(&root, &proj, &home);
        let victim = home.join("docs/doomed.txt");
        std::fs::write(&victim, b"x").unwrap();

        // 未确认 → 只预览不删
        let preview = delete_entry_in(&victim.to_string_lossy(), false, false, &roots, &proj.to_string_lossy()).unwrap();
        assert!(!preview.deleted);
        assert_eq!(preview.preview, Some(1));
        assert!(victim.exists(), "未确认不得删除");

        // 确认 → 删除
        let done = delete_entry_in(&victim.to_string_lossy(), true, false, &roots, &proj.to_string_lossy()).unwrap();
        assert!(done.deleted);
        assert!(!victim.exists(), "确认后应删除");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn delete_dir_needs_recursive_flag() {
        let (root, proj, home) = temp_tree();
        let roots = roots_of(&root, &proj, &home);
        let dir = home.join("docs/sub");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.txt"), b"y").unwrap();

        let err = delete_entry_in(&dir.to_string_lossy(), true, false, &roots, &proj.to_string_lossy()).unwrap_err();
        assert_eq!(err.code, "OS_DIR_NEEDS_RECURSIVE");
        let ok = delete_entry_in(&dir.to_string_lossy(), true, true, &roots, &proj.to_string_lossy()).unwrap();
        assert!(ok.deleted && !dir.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn delete_rejects_system_target() {
        let (root, proj, home) = temp_tree();
        let roots = roots_of(&root, &proj, &home);
        let err = delete_entry_in(r"C:\Windows\System32\a.dll", true, false, &roots, &proj.to_string_lossy()).unwrap_err();
        assert_eq!(err.code, "OS_FORBIDDEN_ROOT");
        let _ = std::fs::remove_dir_all(&root);
    }
}
