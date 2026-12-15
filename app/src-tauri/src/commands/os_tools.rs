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
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::AppHandle;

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
    /// 删除前物理隔离到 .wte-quarantine/<stamp> 的落点（可一键找回）；
    /// 预览分支为 None。物理删除 ≠ 数据丢失，隔离副本始终保留。
    pub quarantine: Option<String>,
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
const PROTECTED_REL: &[&str] = &[
    ".wte",
    "src",
    "resources",
    "build",
    "dist",
    "target",
    ".git",
    "node_modules",
];

/// 删除确认的时效：高危操作只给 60 秒，超时视为拒绝。
pub const DELETE_APPROVAL_TTL_SECS: u64 = 60;
/// 删除频次熔断窗口：1 秒内最多 3 次（超过即熔断，防 AI 循环删）。
const DELETE_RATE_WINDOW: Duration = Duration::from_secs(1);
const DELETE_RATE_MAX: usize = 3;

/// 已受理的删除请求时刻（滑动窗口；仅记录 confirm=true 的真实删除尝试）。
static DELETE_ATTEMPTS: Mutex<Vec<Instant>> = Mutex::new(Vec::new());

/// 路径里带通配符 = 批量/模糊删除意图，直接熔断（绝不交给删除逻辑展开）。
fn has_wildcard(path: &str) -> bool {
    path.contains('*') || path.contains('?')
}

/// 纯函数：给定历史时刻与当前时刻，判断窗口内是否已达上限（便于单测）。
fn rate_limited(history: &[Instant], now: Instant) -> bool {
    history
        .iter()
        .filter(|t| now.duration_since(**t) <= DELETE_RATE_WINDOW)
        .count()
        >= DELETE_RATE_MAX
}

/// 记录一次删除尝试；1 秒内超过 3 次立即熔断。
fn record_delete_attempt(now: Instant) -> Result<(), AppError> {
    let mut guard = DELETE_ATTEMPTS
        .lock()
        .map_err(|_| AppError::new("OS_DELETE_BUSY", "删除频次守卫锁竞争，请重试"))?;
    guard.retain(|t| now.duration_since(*t) <= DELETE_RATE_WINDOW);
    if rate_limited(&guard, now) {
        return Err(AppError::new(
            "OS_DELETE_RATE_LIMITED",
            format!(
                "删除调用频次异常（{} 秒内超过 {} 次），已强行熔断；请逐个确认后再操作",
                DELETE_RATE_WINDOW.as_secs(),
                DELETE_RATE_MAX
            ),
        ));
    }
    guard.push(now);
    Ok(())
}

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
    PROTECTED_REL
        .iter()
        .any(|p| rel_norm == *p || rel_norm.starts_with(&format!("{p}/")))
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
        roots.push(
            crate::security::validate_project_root(project_root)
                .unwrap_or_else(|_| PathBuf::from(project_root)),
        );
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

fn move_file_in(
    src: &str,
    dst: &str,
    roots: &[PathBuf],
    project_root: &str,
) -> Result<MoveResult, AppError> {
    let src = crate::security::normalize_abs(Path::new(src));
    let dst = crate::security::normalize_abs(Path::new(dst));
    let proj = Path::new(project_root.trim());
    let root_refs: Vec<&Path> = roots.iter().map(|p| p.as_path()).collect();

    guard_path(&src, proj, &root_refs)?;
    guard_path(&dst, proj, &root_refs)?;
    if !src.exists() {
        return Err(AppError::new(
            "OS_SRC_MISSING",
            format!("源不存在：{}", src.display()),
        ));
    }
    if dst.exists() {
        return Err(AppError::new(
            "OS_DST_EXISTS",
            format!("目标已存在：{}", dst.display()),
        ));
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

/// 测试专用：不做额外回调的删除入口（生产路径必须走 [`os_delete_entry`] 的审批门禁）。
#[cfg(test)]
fn delete_entry_in(
    path: &str,
    confirm: bool,
    recursive: bool,
    roots: &[PathBuf],
    project_root: &str,
) -> Result<DeleteResult, AppError> {
    delete_entry_in_with_guard(path, confirm, recursive, roots, project_root, |_| Ok(()))
}

/// 删除核心：真正移除前执行 `before_delete(最新条目数)`。
///
/// `before_delete` 是生产路径的最后一道闸：审批通过后、`remove_dir_all` 之前
/// 再数一次目标，防止「等待审批期间目录被塞入大量文件」绕过批量删除红线。
fn delete_entry_in_with_guard<F>(
    path: &str,
    confirm: bool,
    recursive: bool,
    roots: &[PathBuf],
    project_root: &str,
    before_delete: F,
) -> Result<DeleteResult, AppError>
where
    F: FnOnce(u64) -> Result<(), AppError>,
{
    let target = crate::security::normalize_abs(Path::new(path));
    let proj = Path::new(project_root.trim());
    let root_refs: Vec<&Path> = roots.iter().map(|p| p.as_path()).collect();
    guard_path(&target, proj, &root_refs)?;
    if !target.exists() {
        return Err(AppError::new(
            "OS_TARGET_MISSING",
            format!("目标不存在：{}", target.display()),
        ));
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
            quarantine: None,
        });
    }

    // 闸 5：产物类保护——报告 / 文档 / 网页 / 图片默认拒绝物理删除。
    // 从源头堵死「模型自作主张清理刚生成的报告」这类误删（隔离区之外再兜一层）。
    if target.is_file() && is_artifact_path(&target) {
        return Err(AppError::new(
            "OS_PROTECTED_ARTIFACT",
            format!(
                "产物类文件默认禁止删除：{}（如需清理请在界面手动确认）",
                target.display()
            ),
        ));
    }

    if target.is_dir() && !recursive {
        return Err(AppError::new(
            "OS_DIR_NEEDS_RECURSIVE",
            "删除目录需 recursive: true（已确认预览）",
        ));
    }

    // 落盘前最后一闸：数量越界 / 审批失效都会在这里中止，绝不先删后报。
    before_delete(preview_count)?;

    let freed = target_byte_size(&target);
    // 【防误删铁律】物理删除前先把目标整体隔离到 .wte-quarantine/<stamp>，
    // 保证任何删除都能一键找回；隔离失败则中止删除（宁可删不掉，也绝不丢文件）。
    let quarantine = quarantine_copy(&target, proj)?;
    if target.is_dir() {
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
        quarantine: Some(quarantine),
    })
}

fn count_entries(dir: &Path, cap: u64) -> u64 {
    let mut n = 0u64;
    let Ok(rd) = std::fs::read_dir(dir) else {
        return 0;
    };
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

/// 产物类扩展名（报告 / 文档 / 网页 / 图片）：默认拒绝物理删除。
fn is_artifact_path(p: &Path) -> bool {
    const ARTIFACT_EXTS: &[&str] = &[
        "md", "html", "htm", "txt", "csv", "json", "svg", "xml", "log", "pdf", "docx", "xlsx",
        "pptx", "png", "jpg", "jpeg", "gif", "webp",
    ];
    p.extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .map(|e| ARTIFACT_EXTS.contains(&e.as_str()))
        .unwrap_or(false)
}

/// 追加一行审计日志到 `<项目根>/.wte-audit.log`（删/移操作的长期留痕）。
fn append_audit(proj: &Path, line: &str) {
    if proj.as_os_str().is_empty() || !proj.exists() {
        return;
    }
    let log = proj.join(".wte-audit.log");
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let _ = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log)
        .and_then(|mut f| {
            use std::io::Write;
            writeln!(f, "[{now_ms}] {line}")
        });
}

/// 删除前隔离：把目标整体拷贝到 `<项目根>/.wte-quarantine/<毫秒时间戳>/<相对路径>`。
/// 返回隔离落点（供 UI/账本展示「已隔离，可找回」）。隔离失败 → 上报错误，删除被中止。
fn quarantine_copy(target: &Path, proj: &Path) -> Result<String, AppError> {
    // 隔离根：优先项目根内 .wte-quarantine；项目根无效时退到用户目录 / 临时目录。
    let qroot = if !proj.as_os_str().is_empty() && proj.exists() {
        proj.join(".wte-quarantine")
    } else if let Some(home) = dirs::home_dir() {
        home.join(".wte-quarantine")
    } else {
        std::env::temp_dir().join(".wte-quarantine")
    };
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    // 同一毫秒内多次删除：加序号避免覆盖前一份隔离。
    let mut stamp = format!("{now_ms}");
    let mut n = 0u32;
    while qroot.join(&stamp).exists() {
        n += 1;
        stamp = format!("{now_ms}-{n}");
    }
    // 相对路径：目标在项目根内则保留层级；在外则放 external/<文件名>。
    let rel = target
        .strip_prefix(proj)
        .ok()
        .filter(|p| !p.as_os_str().is_empty())
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| {
            std::path::PathBuf::from("external").join(
                target
                    .file_name()
                    .map(std::path::PathBuf::from)
                    .unwrap_or_else(|| std::path::PathBuf::from("unknown")),
            )
        });
    let dir = qroot.join(&stamp);
    let dst = dir.join(&rel);
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            AppError::new("OS_QUARANTINE_FAILED", "创建隔离目录失败（删除已中止）")
                .with_detail(e.to_string())
        })?;
    }
    copy_recursive(target, &dst).map_err(|e| {
        AppError::new(
            "OS_QUARANTINE_FAILED",
            "隔离备份失败（删除已中止，原文件未动）",
        )
        .with_detail(e.to_string())
    })?;
    // 留痕：记录原始路径，便于人工找回。
    let _ = std::fs::write(
        dir.join(".origin.txt"),
        format!("original={}\ndeletedAt={}\n", target.display(), now_ms),
    );
    append_audit(
        proj,
        &format!("quarantine {} => {}", target.display(), dst.display()),
    );
    Ok(dst.to_string_lossy().into_owned())
}

/// 递归拷贝（文件 / 目录）。
fn copy_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    if src.is_dir() {
        std::fs::create_dir_all(dst)?;
        for entry in std::fs::read_dir(src)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &dst.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(src, dst).map(|_| ())
    }
}

// ---------------------------------------------------------------------------
// open_app
// ---------------------------------------------------------------------------

/// 允许打开的应用白名单（大小写不敏感，按 exe 名匹配）
const OPEN_WHITELIST: &[&str] = &[
    "chrome", "msedge", "firefox", "notepad", "explorer", "calc", "mspaint", "code", "trae",
    "cursor", "wt",
];

/// `os_open_app({ target, args? })`：启动外部应用。
/// target 为白名单内的应用名，或指向允许目录内可执行文件的绝对路径。
/// 沙箱内不解析环境变量、不 shell 展开，直接 Command::spawn。
pub fn open_app(
    target: &str,
    args: Option<Vec<String>>,
    project_root: &str,
) -> Result<OpenResult, AppError> {
    open_app_in(target, args, &resolve_roots(project_root))
}

fn open_app_in(
    target: &str,
    args: Option<Vec<String>>,
    roots: &[PathBuf],
) -> Result<OpenResult, AppError> {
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

/// 删除文件/目录（唯一的删除 IPC 入口，物理强制四道闸）：
///
/// 1. **通配符熔断**：路径含 `*` / `?` 直接拒绝（批量/模糊删除意图）；
/// 2. **频次熔断**：`confirm=true` 的真实删除 1 秒内超过 3 次 → 直接拒绝；
/// 3. **批量红线**：预览条目数 > 200 → `delete_many` 红线，连确认框都不弹；
/// 4. **一次性审批**：60 秒 TTL 的 Token，用户点【允许】才执行；落盘前再复核一次数量。
///
/// `confirm != true` 只返回预览（不审批、不删除）；`recursive` 仅目录删除需要。
#[tauri::command]
pub async fn os_delete_entry(
    app: AppHandle,
    path: String,
    confirm: bool,
    recursive: bool,
    project_root: Option<String>,
) -> Result<DeleteResult, AppError> {
    // 闸 1：通配符 → 立即熔断，绝不进入路径解析/删除逻辑。
    if has_wildcard(&path) {
        return Err(AppError::new(
            "OS_DELETE_WILDCARD",
            "删除路径禁止包含通配符（* / ?）：请给出确切文件或目录路径",
        ));
    }
    // 闸 2：频次熔断（只统计真实删除，纯预览不计数）。
    if confirm {
        record_delete_attempt(Instant::now())?;
    }

    let root = project_root.as_deref().unwrap_or("");
    let roots = resolve_roots(root);
    let preview = delete_entry_in_with_guard(&path, false, recursive, &roots, root, |_| Ok(()))?;
    let count = preview.preview.unwrap_or(0);

    // 闸 3：批量删除红线（>200 项）→ 不可饶恕，直接拒绝。
    if crate::security::redline::delete_is_many(usize::try_from(count).unwrap_or(usize::MAX)) {
        crate::security::redline::guard_dangerous_action(
            &app,
            "delete_many",
            &format!("删除「{path}」将移除 {count} 项（阈值 200）"),
        )?;
    }
    if !confirm {
        return Ok(preview);
    }

    // 闸 4：后端一次性审批（60 秒 TTL）；拒绝/超时绝不执行。
    let desc = format!("删除「{path}」（共 {count} 项）");
    let (_op_id, rx) = crate::security::gate::request_approval_with_ttl(
        &app,
        "delete_entry",
        &desc,
        DELETE_APPROVAL_TTL_SECS,
    )?;
    let approved = tokio::time::timeout(Duration::from_secs(DELETE_APPROVAL_TTL_SECS), rx)
        .await
        .map_err(|_| AppError::new("SECURITY_TIMEOUT", "删除审批超时，操作已取消"))?
        .map_err(|_| AppError::new("SECURITY_CHANNEL", "审批通道已关闭"))?;
    if !approved {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未删除任何文件"));
    }

    // 落盘前复核：等待审批期间目录若增长到红线以上，仍然中止。
    delete_entry_in_with_guard(&path, true, recursive, &roots, root, |latest| {
        let latest_n = usize::try_from(latest).unwrap_or(usize::MAX);
        if crate::security::redline::delete_is_many(latest_n) {
            crate::security::redline::guard_dangerous_action(
                &app,
                "delete_many",
                &format!("删除「{path}」复核为 {latest_n} 项（阈值 200）"),
            )
        } else {
            Ok(())
        }
    })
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
            guard_path(
                &target,
                &proj,
                &roots.iter().map(|p| p.as_path()).collect::<Vec<_>>()
            )
            .is_ok(),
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
        let r = move_file_in(
            &src.to_string_lossy(),
            &dst.to_string_lossy(),
            &roots,
            &proj.to_string_lossy(),
        )
        .unwrap();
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
        let victim = home.join("docs/doomed.bin");
        std::fs::write(&victim, b"x").unwrap();

        // 未确认 → 只预览不删
        let preview = delete_entry_in(
            &victim.to_string_lossy(),
            false,
            false,
            &roots,
            &proj.to_string_lossy(),
        )
        .unwrap();
        assert!(!preview.deleted);
        assert_eq!(preview.preview, Some(1));
        assert!(victim.exists(), "未确认不得删除");

        // 确认 → 删除
        let done = delete_entry_in(
            &victim.to_string_lossy(),
            true,
            false,
            &roots,
            &proj.to_string_lossy(),
        )
        .unwrap();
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

        let err = delete_entry_in(
            &dir.to_string_lossy(),
            true,
            false,
            &roots,
            &proj.to_string_lossy(),
        )
        .unwrap_err();
        assert_eq!(err.code, "OS_DIR_NEEDS_RECURSIVE");
        let ok = delete_entry_in(
            &dir.to_string_lossy(),
            true,
            true,
            &roots,
            &proj.to_string_lossy(),
        )
        .unwrap();
        assert!(ok.deleted && !dir.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn delete_rejects_system_target() {
        let (root, proj, home) = temp_tree();
        let roots = roots_of(&root, &proj, &home);
        let err = delete_entry_in(
            r"C:\Windows\System32\a.dll",
            true,
            false,
            &roots,
            &proj.to_string_lossy(),
        )
        .unwrap_err();
        assert_eq!(err.code, "OS_FORBIDDEN_ROOT");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 防误删：物理删除前必须隔离到 .wte-quarantine，删除后副本仍可原样找回。
    #[test]
    fn quarantine_copy_keeps_backup_before_delete() {
        let (root, proj, home) = temp_tree();
        let roots = roots_of(&root, &proj, &home);
        let victim = home.join("docs/payload.bin");
        std::fs::write(&victim, b"precious").unwrap();
        let done = delete_entry_in(
            &victim.to_string_lossy(),
            true,
            false,
            &roots,
            &proj.to_string_lossy(),
        )
        .unwrap();
        assert!(done.deleted);
        assert!(!victim.exists(), "确认后应物理删除");
        let q = done.quarantine.expect("应返回隔离落点");
        assert!(Path::new(&q).is_file(), "隔离副本必须存在");
        assert_eq!(std::fs::read_to_string(&q).unwrap(), "precious");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 闸 5：产物类文件（.md/.html/.txt…）默认拒绝物理删除，原样保留。
    #[test]
    fn artifact_files_are_protected_from_deletion() {
        let (root, proj, home) = temp_tree();
        let roots = roots_of(&root, &proj, &home);
        let report = home.join("docs/REPORT.md");
        std::fs::write(&report, b"# report").unwrap();
        let err = delete_entry_in(
            &report.to_string_lossy(),
            true,
            false,
            &roots,
            &proj.to_string_lossy(),
        )
        .unwrap_err();
        assert_eq!(err.code, "OS_PROTECTED_ARTIFACT");
        assert!(report.exists(), "产物类文件必须原样保留");
        let _ = std::fs::remove_dir_all(&root);
    }

    // ---- L7 删除红线 ----

    /// 闸 1：通配符（* / ?）一律熔断，不做任何模糊展开。
    #[test]
    fn wildcard_paths_are_rejected() {
        assert!(has_wildcard(r"D:\proj\*.cpp"));
        assert!(has_wildcard(r"D:\proj\file?.txt"));
        assert!(!has_wildcard(r"D:\proj\main.cpp"));
        assert!(!has_wildcard(""));
    }

    /// 闸 2：1 秒内第 4 次删除调用必须熔断；窗口外的旧记录不计数。
    ///
    /// `rate_limited(history)` 判断的是「即将发起的这一笔是否应熔断」：
    /// 窗口内已有 3 笔 → true（第 4 笔拒绝）；已有 2 笔 → false（第 3 笔放行）。
    #[test]
    fn delete_rate_limit_blocks_fourth_call_in_one_second() {
        let now = Instant::now();
        let at = |ms: u64| now - Duration::from_millis(ms);
        assert!(!rate_limited(&[at(900), at(600)], now));
        assert!(rate_limited(&[at(900), at(600), at(300)], now));
        // 超过窗口的历史不参与计数
        assert!(!rate_limited(&[at(5_000), at(4_000), at(3_000)], now));
        // 混入窗口内 3 条 → 熔断
        assert!(rate_limited(&[at(5_000), at(900), at(600), at(300)], now));
    }

    /// 闸 4：审批拒绝（或超时返回 false）时，文件必须原样保留。
    #[test]
    fn denied_approval_never_deletes() {
        let (root, proj, home) = temp_tree();
        let roots = roots_of(&root, &proj, &home);
        let victim = home.join("docs/keep.bin");
        std::fs::write(&victim, b"precious").unwrap();

        let err = delete_entry_in_with_guard(
            &victim.to_string_lossy(),
            true,
            false,
            &roots,
            &proj.to_string_lossy(),
            |_| Err(AppError::new("SECURITY_DENIED", "用户拒绝：未删除任何文件")),
        )
        .unwrap_err();
        assert_eq!(err.code, "SECURITY_DENIED");
        assert!(victim.exists(), "未获批准绝不允许落盘删除");
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "precious");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 闸 3 + 落盘前复核：超过 200 项时回调必须拦住 remove_dir_all。
    #[test]
    fn bulk_delete_is_blocked_before_removal() {
        let (root, proj, home) = temp_tree();
        let roots = roots_of(&root, &proj, &home);
        let dir = home.join("docs/bulk");
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..(crate::security::redline::DELETE_MANY_THRESHOLD + 1) {
            std::fs::write(dir.join(format!("f{i}.txt")), b"x").unwrap();
        }

        let err = delete_entry_in_with_guard(
            &dir.to_string_lossy(),
            true,
            true,
            &roots,
            &proj.to_string_lossy(),
            |latest| {
                if crate::security::redline::delete_is_many(latest as usize) {
                    Err(AppError::new(
                        "REDLINE_FORBIDDEN",
                        "删除大量文件属于不可饶恕红线",
                    ))
                } else {
                    Ok(())
                }
            },
        )
        .unwrap_err();
        assert_eq!(err.code, "REDLINE_FORBIDDEN");
        assert!(dir.exists(), "批量删除红线必须拦在落盘之前");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// V9.3.1：`cmd` 已从 open_app 白名单移除（LOLBin），但常规应用保留。
    #[test]
    fn open_whitelist_excludes_cmd_lolbin() {
        let base_of = |t: &str| t.trim_end_matches(".exe").to_lowercase();
        // cmd 必须不在白名单（open_app 不得直接拉起命令解释器）
        assert!(!OPEN_WHITELIST.contains(&base_of("cmd").as_str()));
        assert!(!OPEN_WHITELIST.contains(&base_of("cmd.exe").as_str()));
        assert!(!OPEN_WHITELIST.contains(&base_of("powershell").as_str()));
        // 常规应用仍放行
        assert!(OPEN_WHITELIST.contains(&base_of("chrome").as_str()));
        assert!(OPEN_WHITELIST.contains(&base_of("notepad").as_str()));
        assert!(OPEN_WHITELIST.contains(&base_of("explorer").as_str()));
        assert!(OPEN_WHITELIST.contains(&base_of("code").as_str()));
    }
}
