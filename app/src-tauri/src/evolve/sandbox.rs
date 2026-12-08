//! evolve/sandbox.rs — L7 自举进化隔离舱 · 影子沙箱。
//!
//! 铁律：主脑自改进化的所有写入**只允许落在** `%APPDATA%/WebToExeLhm/evolve_sandbox/session-<ts>/repo/`
//! 这一影子副本里。活源码、活安装目录、系统目录一律不碰；越界即 [`AppError`]。
//!
//! 职责：
//! - 定位活 git 仓库根（向上找 `.git`）；
//! - `git clone` 到沙箱会话目录；
//! - 相对路径三重收口（空 / 绝对路径 / `..` / 冒号）；
//! - junction 复用 `node_modules`（`tauri build` 前端构建需要，零复制、只读）；
//! - `git status` 差异解析（供 patch.zip 打包）。

use crate::error::AppError;
use serde::Serialize;
use std::path::{Path, PathBuf};

/// 影子沙箱根目录名（用户指定）。
pub const EVOLVE_SANDBOX_DIR: &str = "evolve_sandbox";
/// 会话目录前缀：`session-<unix_ms>`。
pub const SESSION_PREFIX: &str = "session-";

/// 沙箱权限档位（功能级借鉴「只读/工作区/全权」三档，平台自研语义）。
/// 安全边界不破：**任何档位都禁写系统目录 / 活仓库 / 活安装目录**，
/// 写入永远只落在影子沙箱 repo 内；档位只决定「哪些动作被允许」。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SandboxTier {
    /// 只读：禁止一切写动作（list/read/check/finish 可用）。
    ReadOnly,
    /// 工作区（默认）：影子沙箱 repo 内可写，与既有自进化行为一致。
    Workspace,
    /// 全权：工作区 + 允许读活仓库/系统目录（可读不可写系统目录）。
    Full,
}

impl SandboxTier {
    /// 中文档位名（状态展示 / CLI --tier 解析）。
    pub fn label(self) -> &'static str {
        match self {
            SandboxTier::ReadOnly => "只读",
            SandboxTier::Workspace => "工作区",
            SandboxTier::Full => "全权",
        }
    }

    /// 是否允许写动作（edit / write）。ReadOnly 一律禁写。
    pub fn allows_write(self) -> bool {
        self != SandboxTier::ReadOnly
    }

    /// 是否允许读取沙箱外（活仓库 / 系统目录）。仅 Full 允许，且只读不写。
    pub fn allows_external_read(self) -> bool {
        self == SandboxTier::Full
    }
}

/// 从 CLI `--tier` 字符串解析档位（大小写不敏感；未知值回退工作区）。
pub fn parse_tier(s: &str) -> SandboxTier {
    match s.trim().to_ascii_lowercase().as_str() {
        "readonly" | "read-only" | "read_only" | "ro" => SandboxTier::ReadOnly,
        "full" => SandboxTier::Full,
        _ => SandboxTier::Workspace,
    }
}

/// 影子沙箱根：`%APPDATA%/WebToExeLhm/evolve_sandbox/`。
pub fn evolve_root() -> PathBuf {
    crate::toolchain::manager::app_data_root().join(EVOLVE_SANDBOX_DIR)
}

/// 会话目录（影子沙箱内）。
pub fn session_dir(id: &str) -> PathBuf {
    evolve_root().join(id)
}

/// 会话内的 git 克隆目录。
pub fn repo_dir(session: &Path) -> PathBuf {
    session.join("repo")
}

/// 会话内独立 cargo target（纯隔离，绝不碰活 target）。
pub fn target_dir(session: &Path) -> PathBuf {
    session.join("target")
}

/// 定位活仓库根：从 `source_root()`（`app/` 目录）向上找 `.git`。
/// 发行版安装目录无源码可上溯时，兜底到用户在设置页「开发者自举模式」绑定的源码目录。
pub fn live_repo_root() -> Option<PathBuf> {
    if let Some(app_root) = crate::commands::app::source_root() {
        if let Some(repo) = find_git_ancestor(&app_root) {
            return Some(repo);
        }
    }
    let bound = crate::bootstrap::load_config().source_root;
    let bound = bound.trim();
    if !bound.is_empty() {
        if let Some(repo) = find_git_ancestor(Path::new(bound)) {
            return Some(repo);
        }
    }
    None
}

/// 从 `start` 逐级向上找含 `.git` 的目录（纯函数、可测）。
fn find_git_ancestor(start: &Path) -> Option<PathBuf> {
    let mut cur = Some(start.to_path_buf());
    while let Some(p) = cur {
        if p.join(".git").is_dir() {
            return Some(p);
        }
        cur = p.parent().map(|x| x.to_path_buf());
    }
    None
}

/// git 可执行文件：Windows 优先常见安装位，其余回退 PATH 里的 `git`。
pub fn git_bin() -> PathBuf {
    #[cfg(windows)]
    {
        for cand in [
            PathBuf::from(r"C:\Program Files\Git\cmd\git.exe"),
            PathBuf::from(r"C:\Program Files\Git\bin\git.exe"),
        ] {
            if cand.is_file() {
                return cand;
            }
        }
    }
    PathBuf::from("git")
}

/// 相对路径安全解析到 `root` 内：禁空 / 绝对路径 / `..` / 驱动器冒号。
///
/// 返回的是**词法**收口后的绝对路径（不解析符号链接）；最终写入前调用方
/// 还需对已存在父目录做 `canonicalize` 复核，防止沙箱内符号链接逃逸。
pub fn resolve_inside(root: &Path, rel: &str) -> Result<PathBuf, AppError> {
    let rel = rel.trim().replace('\\', "/");
    if rel.is_empty() {
        return Err(AppError::new("EVOLVE_PATH_EMPTY", "补丁路径不能为空"));
    }
    if rel.starts_with('/') || rel.contains(':') {
        return Err(AppError::new(
            "EVOLVE_PATH_INVALID",
            "补丁路径必须是相对仓库根的相对路径（禁止绝对路径）",
        ));
    }
    if rel.split('/').any(|c| c == "..") {
        return Err(AppError::new(
            "EVOLVE_PATH_INVALID",
            "补丁路径禁止包含 ..（防止越出影子沙箱）",
        ));
    }
    crate::security::normalize_inside(root, &rel)
}

/// 二次收口：对已存在文件做 `canonicalize`，确保其在 `root` 词法根内（防符号链接逃逸）。
/// 文件尚不存在时（新增文件）只做父目录链的 canonicalize 复核。
pub fn guard_no_symlink_escape(root: &Path, target: &Path) -> Result<(), AppError> {
    let root_c = std::fs::canonicalize(root).map_err(|e| {
        AppError::internal().with_detail(format!("沙箱根无法规范化：{e}"))
    })?;
    // 目标存在 → 直接规范化目标；不存在 → 规范化最近存在的祖先目录并拼接剩余段
    let mut cur = target.to_path_buf();
    let mut suffix: Vec<std::ffi::OsString> = Vec::new();
    let resolved = loop {
        match std::fs::canonicalize(&cur) {
            Ok(p) => break p,
            Err(_) => {
                let name = cur.file_name().ok_or_else(|| {
                    AppError::new("EVOLVE_PATH_INVALID", "补丁路径无效")
                })?;
                suffix.push(name.to_os_string());
                match cur.parent() {
                    Some(parent) => cur = parent.to_path_buf(),
                    None => {
                        return Err(AppError::new("EVOLVE_PATH_INVALID", "补丁路径无效"));
                    }
                }
            }
        }
    };
    for seg in suffix.into_iter().rev() {
        let p = resolved.join(seg);
        // 只做词法拼接：新增文件的后续段本就不存在，无法也无须 canonicalize
        if !p.starts_with(&root_c) {
            return Err(AppError::new(
                "EVOLVE_PATH_ESCAPE",
                "补丁路径越出影子沙箱（疑似符号链接逃逸），已阻断",
            ));
        }
    }
    Ok(())
}

/// `git clone` 活仓库到沙箱会话目录，返回克隆出的仓库目录。
pub fn git_clone(session: &Path) -> Result<PathBuf, AppError> {
    let repo = live_repo_root().ok_or_else(|| {
        AppError::new(
            "EVOLVE_NO_REPO",
            "未找到平台源码 git 仓库：开发机请从源码目录运行；发行版请在设置页「开发者自举模式」绑定平台源码目录后再自进化",
        )
    })?;
    let dest = repo_dir(session);
    if dest.is_dir() {
        return Ok(dest);
    }
    std::fs::create_dir_all(session)
        .map_err(|e| AppError::internal().with_detail(format!("创建沙箱目录失败：{e}")))?;
    let out = std::process::Command::new(git_bin())
        .args([
            "clone",
            "--quiet",
            repo.to_str().ok_or_else(|| {
                AppError::new("EVOLVE_REPO_PATH", "仓库路径含非 UTF-8 字符，无法克隆")
            })?,
            dest.to_str().ok_or_else(|| {
                AppError::new("EVOLVE_REPO_PATH", "沙箱路径含非 UTF-8 字符，无法克隆")
            })?,
        ])
        .output()
        .map_err(|e| AppError::internal().with_detail(format!("git clone 启动失败：{e}")))?;
    if !out.status.success() {
        let tail = String::from_utf8_lossy(&out.stderr);
        let tail: String = tail.chars().rev().take(600).collect::<String>().chars().rev().collect();
        return Err(AppError::new("EVOLVE_CLONE_FAILED", "影子沙箱 git clone 失败").with_detail(tail));
    }
    Ok(dest)
}

/// junction 复用活仓库 `app/node_modules`（只读使用，零复制，避免沙箱内 npm install）。
#[cfg(windows)]
pub fn ensure_node_modules(session: &Path) -> Result<(), AppError> {
    use std::os::windows::process::CommandExt;
    let link = repo_dir(session).join("app").join("node_modules");
    if link.is_dir() || link.is_symlink() {
        return Ok(());
    }
    let target = match live_repo_root() {
        Some(r) => r.join("app").join("node_modules"),
        None => {
            return Err(AppError::new(
                "EVOLVE_NO_REPO",
                "未找到平台源码 git 仓库，无法复用 node_modules",
            ))
        }
    };
    if !target.is_dir() {
        return Err(AppError::new(
            "EVOLVE_NO_NODE_MODULES",
            "活源码缺少 node_modules，请先在 app/ 目录执行 npm install",
        ));
    }
    let out = std::process::Command::new("cmd.exe")
        .args(["/c", "mklink", "/J"])
        .arg(&link)
        .arg(&target)
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .output()
        .map_err(|e| AppError::internal().with_detail(format!("junction 启动失败：{e}")))?;
    if !out.status.success() {
        return Err(AppError::new(
            "EVOLVE_JUNCTION_FAILED",
            "复用 node_modules 的目录联接失败",
        )
        .with_detail(String::from_utf8_lossy(&out.stderr).to_string()));
    }
    Ok(())
}

/// 非 Windows：符号链接等价实现（开发机/CI 很少走到，尽力而为）。
#[cfg(not(windows))]
pub fn ensure_node_modules(session: &Path) -> Result<(), AppError> {
    let link = repo_dir(session).join("app").join("node_modules");
    if link.is_dir() || link.is_symlink() {
        return Ok(());
    }
    let target = live_repo_root()
        .ok_or_else(|| AppError::new("EVOLVE_NO_REPO", "未找到平台源码 git 仓库"))?
        .join("app")
        .join("node_modules");
    if !target.is_dir() {
        return Err(AppError::new(
            "EVOLVE_NO_NODE_MODULES",
            "活源码缺少 node_modules，请先在 app/ 目录执行 npm install",
        ));
    }
    std::os::unix::fs::symlink(&target, &link)
        .map_err(|e| AppError::internal().with_detail(format!("symlink 失败：{e}")))?;
    Ok(())
}

/// 一条 `git status` 变更记录。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    /// "M" | "A" | "D" | "R" | "??"
    pub status: String,
    pub path: String,
}

/// 解析 `git status --porcelain -z` 输出（NUL 分隔，重命名占两条：new\0old\0）。
/// 纯函数、可注入测试；真实 git 壳在 [`changed_files`]。
pub fn parse_status_z(bytes: &[u8]) -> Vec<ChangedFile> {
    let mut out = Vec::new();
    let mut i = 0usize;
    let n = bytes.len();
    while i < n {
        // 每条记录至少 4 字节：XY 空格 path \0
        if i + 3 >= n {
            break;
        }
        let x = bytes[i] as char;
        let y = bytes[i + 1] as char;
        let mut status = String::new();
        status.push(x);
        status.push(y);
        // 跳过 XY 后的空格
        let mut j = i + 2;
        while j < n && bytes[j] == b' ' {
            j += 1;
        }
        // 读 path 直到 NUL
        let start = j;
        while j < n && bytes[j] != 0 {
            j += 1;
        }
        let path = String::from_utf8_lossy(&bytes[start..j]).to_string();
        if !path.is_empty() {
            out.push(ChangedFile { status, path });
        }
        // 跳过本记录的 NUL
        i = j + 1;
    }
    out
}

/// 沙箱内 `git status --porcelain -z` 变更文件清单。
pub fn changed_files(session: &Path) -> Result<Vec<ChangedFile>, AppError> {
    let repo = repo_dir(session);
    let out = std::process::Command::new(git_bin())
        .current_dir(&repo)
        .args(["status", "--porcelain", "-z", "--untracked-files=all"])
        .output()
        .map_err(|e| AppError::internal().with_detail(format!("git status 启动失败：{e}")))?;
    if !out.status.success() {
        return Err(AppError::new("EVOLVE_STATUS_FAILED", "git status 失败")
            .with_detail(String::from_utf8_lossy(&out.stderr).to_string()));
    }
    Ok(parse_status_z(&out.stdout))
}

/// 沙箱内 `git diff HEAD`（已跟踪文件的源码差异，审计用）。
pub fn git_diff_text(session: &Path) -> Result<String, AppError> {
    let repo = repo_dir(session);
    let out = std::process::Command::new(git_bin())
        .current_dir(&repo)
        .args(["diff", "HEAD", "--no-color"])
        .output()
        .map_err(|e| AppError::internal().with_detail(format!("git diff 启动失败：{e}")))?;
    if !out.status.success() {
        return Err(AppError::new("EVOLVE_DIFF_FAILED", "git diff 失败")
            .with_detail(String::from_utf8_lossy(&out.stderr).to_string()));
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_rejects_absolute_and_parent_and_colon() {
        let root = Path::new("D:/fake/root");
        for bad in ["/etc/passwd", "C:/Windows", "../x", "a/../../b", "a/.."] {
            assert!(resolve_inside(root, bad).is_err(), "应拒绝：{bad}");
        }
        assert!(resolve_inside(root, "app/src/main.rs").is_ok());
        assert!(resolve_inside(root, "").is_err());
    }

    #[test]
    fn resolve_normalizes_backslashes() {
        let root = Path::new("D:/fake/root");
        let p = resolve_inside(root, "app\\src\\brain.rs").unwrap();
        assert!(p.to_string_lossy().replace('\\', "/").ends_with("app/src/brain.rs"));
    }

    #[test]
    fn parse_status_z_reads_modified_added_deleted() {
        let raw = b" M app/src/a.rs\0A  app/src/new.rs\0D  app/src/old.rs\0?? docs/note.md\0";
        let files = parse_status_z(raw);
        assert_eq!(files.len(), 4);
        assert_eq!(files[0].status, " M");
        assert_eq!(files[0].path, "app/src/a.rs");
        assert_eq!(files[1].status, "A ");
        assert_eq!(files[1].path, "app/src/new.rs");
        assert_eq!(files[2].path, "app/src/old.rs");
        assert_eq!(files[3].status, "??");
        assert_eq!(files[3].path, "docs/note.md");
    }

    #[test]
    fn parse_status_z_handles_empty_and_truncated() {
        assert!(parse_status_z(b"").is_empty());
        assert!(parse_status_z(b" M").is_empty());
    }

    #[test]
    fn find_git_ancestor_walks_up_and_stops_at_git() {
        let base = std::env::temp_dir().join(format!("wte-evolve-gitroot-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("repo/app/src-tauri")).unwrap();
        std::fs::create_dir_all(base.join("repo/.git")).unwrap();

        // 从深层子目录往上能找到 repo（含 .git）
        let start = base.join("repo/app/src-tauri");
        let found = find_git_ancestor(&start).unwrap();
        assert!(found.ends_with("repo"), "{found:?}");

        // 无 .git 的目录往上找不到
        std::fs::create_dir_all(base.join("norepo/a/b")).unwrap();
        assert!(find_git_ancestor(&base.join("norepo/a/b")).is_none());

        std::fs::remove_dir_all(&base).ok();
    }
}
