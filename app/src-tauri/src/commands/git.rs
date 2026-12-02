//! Git 集成：状态 / 差异 / 暂存 / 提交 / 分支 / 日志。
//!
//! 复用工具链自动安装的 Git（`runtimes/git-2.47.1`），不引入 `git2` 依赖；
//! 内部安装缺失时回退系统 PATH 里的 `git`。所有命令只操作当前项目根，
//! 非 Git 仓库返回结构化状态（`isRepo=false`）或可读错误码，绝不 panic。

use crate::error::AppError;
use crate::security;
use crate::toolchain::ToolchainManager;
use crate::AppState;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// 单个变更文件的状态（porcelain v1 的 XY 两列 + 派生标记）。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileEntry {
    pub path: String,
    /// 暂存区状态列（`M`/`A`/`D`/`R`/`?` 等，空格表示无）
    pub index: String,
    /// 工作区状态列
    pub worktree: String,
    /// 是否有已暂存改动
    pub staged: bool,
    /// 是否为未跟踪文件
    pub untracked: bool,
}

/// 仓库状态快照。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub is_repo: bool,
    pub branch: String,
    pub files: Vec<GitFileEntry>,
    pub staged_count: usize,
    pub unstaged_count: usize,
}

/// 一次提交的摘要。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitCommit {
    pub hash: String,
    pub short_hash: String,
    pub author: String,
    /// 提交时间（毫秒时间戳）
    pub time_ms: i64,
    pub subject: String,
}

/// 分支列表。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitBranches {
    pub current: String,
    pub branches: Vec<String>,
}

/// 单个文件的某个版本内容（用于 Diff 左右两侧）。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileContent {
    pub content: String,
    pub exists: bool,
}

/// 解析 Git 可执行文件：优先工具链托管安装，其次系统 PATH。
fn git_exe(state: &AppState) -> PathBuf {
    let mgr = ToolchainManager::new();
    if let Ok(p) = mgr.runtime_bin_path("git", &state.manifest) {
        if p.exists() {
            return p;
        }
    }
    PathBuf::from("git")
}

/// 构造带统一安全/编码参数的 Git 命令（禁用分页、关闭路径引号转义）。
fn base_cmd(state: &AppState, root: &Path) -> Command {
    let mut cmd = Command::new(git_exe(state));
    cmd.arg("--no-pager")
        .arg("-c")
        .arg("core.quotePath=false")
        .arg("-C")
        .arg(root)
        // 仓库操作绝不等待凭据输入，避免界面卡死
        .env("GIT_TERMINAL_PROMPT", "0");
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：不闪控制台
    cmd
}

/// 执行 Git 命令并返回原始输出（非零退出码不视为错误，由调用方判断）。
fn run_git_owned(state: &AppState, root: &Path, args: &[String]) -> Result<Output, AppError> {
    base_cmd(state, root).args(args).output().map_err(|e| {
        AppError::new("GIT_UNAVAILABLE", "Git 不可用，请先在工具链面板安装 Git")
            .with_detail(e.to_string())
    })
}

fn run_git(state: &AppState, root: &Path, args: &[&str]) -> Result<Output, AppError> {
    let owned: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
    run_git_owned(state, root, &owned)
}

/// 执行 Git 命令，要求退出码为 0，否则返回带 stderr 的可读错误。
fn run_ok(state: &AppState, root: &Path, args: &[&str]) -> Result<String, AppError> {
    let out = run_git(state, root, args)?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(AppError::new(
            "GIT_FAILED",
            format!("git {} 执行失败", args.first().copied().unwrap_or("")),
        )
        .with_detail(if err.is_empty() {
            "未知错误".into()
        } else {
            err
        }));
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

/// 路径比较：Windows 大小写不敏感。
fn same_dir(a: &Path, b: &Path) -> bool {
    let na = security::normalize_abs(a);
    let nb = security::normalize_abs(b);
    #[cfg(windows)]
    {
        na.to_string_lossy()
            .eq_ignore_ascii_case(&nb.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        na == nb
    }
}

/// 仓库顶层目录；不在任何 Git 仓库内返回 None。
fn repo_toplevel(state: &AppState, root: &Path) -> Option<PathBuf> {
    let out = run_git(state, root, &["rev-parse", "--show-toplevel"]).ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(PathBuf::from(s))
    }
}

/// 当前项目根本身就是仓库顶层才算「本项目的 Git 仓库」。
/// 避免项目目录恰好位于某个父仓库里时，误把整棵父仓库当成本项目。
fn is_project_repo(state: &AppState, root: &Path) -> bool {
    repo_toplevel(state, root).is_some_and(|top| same_dir(&top, root))
}

/// 规范化前端传入的项目内相对路径：统一 `/`，拒绝绝对路径与 `..`。
fn rel_path(raw: &str) -> Result<String, AppError> {
    let s = raw.trim().replace('\\', "/");
    if s.is_empty() {
        return Err(AppError::new("PATH_EMPTY", "路径不能为空"));
    }
    if s.starts_with('/') || s.contains(':') {
        return Err(AppError::new("PATH_ABSOLUTE", "只接受项目内的相对路径"));
    }
    let mut parts: Vec<&str> = Vec::new();
    for seg in s.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(AppError::new("PATH_INVALID_SEGMENT", "路径中包含非法片段"));
        }
        parts.push(seg);
    }
    Ok(parts.join("/"))
}

/// 解析 `git status --porcelain=v1` 输出。
///
/// 行格式：`XY PATH`；重命名/复制为 `XY OLD -> NEW`（取 NEW）。
/// `core.quotePath=false` 已关闭八进制转义，这里只需剥掉可能残留的双引号。
fn parse_status(stdout: &str) -> Vec<GitFileEntry> {
    let mut out: Vec<GitFileEntry> = Vec::new();
    for line in stdout.lines() {
        if line.len() < 4 {
            continue;
        }
        let bytes = line.as_bytes();
        let index = bytes[0] as char;
        let worktree = bytes[1] as char;
        let rest = line[3..].trim();
        let path = if matches!(index, 'R' | 'C') || matches!(worktree, 'R' | 'C') {
            rest.rsplit(" -> ").next().unwrap_or(rest)
        } else {
            rest
        };
        let path = path.trim().trim_matches('"').to_string();
        if path.is_empty() {
            continue;
        }
        let untracked = index == '?' && worktree == '?';
        let staged = !untracked && index != ' ';
        out.push(GitFileEntry {
            path,
            index: index.to_string(),
            worktree: worktree.to_string(),
            staged,
            untracked,
        });
    }
    out.sort_by(|a, b| a.path.to_lowercase().cmp(&b.path.to_lowercase()));
    out
}

/// 解析 `git log --pretty=format:%H%x1f%h%x1f%an%x1f%at%x1f%s` 输出。
fn parse_log(stdout: &str) -> Vec<GitCommit> {
    let mut out = Vec::new();
    for line in stdout.lines() {
        let mut it = line.split('\x1f');
        let (Some(hash), Some(short), Some(author), Some(at), Some(subject)) =
            (it.next(), it.next(), it.next(), it.next(), it.next())
        else {
            continue;
        };
        if hash.is_empty() {
            continue;
        }
        let time_ms = at.trim().parse::<i64>().unwrap_or(0) * 1000;
        out.push(GitCommit {
            hash: hash.to_string(),
            short_hash: short.to_string(),
            author: author.to_string(),
            time_ms,
            subject: subject.to_string(),
        });
    }
    out
}

/// 当前分支名；空仓库（尚无提交）也能返回未出生的分支名。
fn current_branch(state: &AppState, root: &Path) -> String {
    if let Ok(out) = run_git(state, root, &["symbolic-ref", "--short", "HEAD"]) {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !s.is_empty() {
                return s;
            }
        }
    }
    if let Ok(out) = run_git(state, root, &["rev-parse", "--abbrev-ref", "HEAD"]) {
        if out.status.success() {
            return String::from_utf8_lossy(&out.stdout).trim().to_string();
        }
    }
    String::new()
}

/// 是否已有首个提交（空仓库无法用 HEAD 做 reset/show）。
fn has_head(state: &AppState, root: &Path) -> bool {
    run_git(state, root, &["rev-parse", "--verify", "--quiet", "HEAD"])
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// 读取并组装状态（调用方已确认 root 是项目仓库）。
fn read_status(state: &AppState, root: &Path) -> Result<GitStatus, AppError> {
    let stdout = run_ok(
        state,
        root,
        &["status", "--porcelain=v1", "--untracked-files=all"],
    )?;
    let files = parse_status(&stdout);
    let staged_count = files.iter().filter(|f| f.staged).count();
    let unstaged_count = files
        .iter()
        .filter(|f| f.untracked || f.worktree != " ")
        .count();
    Ok(GitStatus {
        is_repo: true,
        branch: current_branch(state, root),
        files,
        staged_count,
        unstaged_count,
    })
}

/// 项目 Git 状态；非仓库返回 `isRepo=false` 的空状态，前端据此显示「初始化」入口。
#[tauri::command]
pub fn git_status(state: tauri::State<'_, AppState>, root: String) -> Result<GitStatus, AppError> {
    let root_abs = security::validate_project_root(&root)?;
    if !is_project_repo(&state, &root_abs) {
        return Ok(GitStatus {
            is_repo: false,
            branch: String::new(),
            files: Vec::new(),
            staged_count: 0,
            unstaged_count: 0,
        });
    }
    read_status(&state, &root_abs)
}

/// 在项目根初始化 Git 仓库（已初始化则直接返回当前状态）。
#[tauri::command]
pub fn git_init(state: tauri::State<'_, AppState>, root: String) -> Result<GitStatus, AppError> {
    let root_abs = security::validate_project_root(&root)?;
    if !is_project_repo(&state, &root_abs) {
        run_ok(&state, &root_abs, &["init"])?;
    }
    read_status(&state, &root_abs)
}

/// 查看工作区与暂存区（或暂存区与 HEAD）的差异文本。
#[tauri::command]
pub fn git_diff(
    state: tauri::State<'_, AppState>,
    root: String,
    path: String,
    staged: bool,
) -> Result<String, AppError> {
    let root_abs = security::validate_project_root(&root)?;
    if !is_project_repo(&state, &root_abs) {
        return Err(AppError::new("GIT_NOT_REPO", "当前项目还不是 Git 仓库"));
    }
    let rel = rel_path(&path)?;
    // 仅做越界校验，阻止 `../` 逃逸项目根
    security::normalize_inside(&root_abs, &rel)?;
    let mut args: Vec<String> = vec!["diff".into(), "--no-color".into(), "--unified=3".into()];
    if staged {
        args.push("--cached".into());
    }
    args.push("--".into());
    args.push(rel);
    let out = run_git_owned(&state, &root_abs, &args)?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(AppError::new("GIT_DIFF_FAILED", "读取 Git 差异失败").with_detail(err));
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

/// 读取文件在 HEAD 或暂存区（index）中的内容，供 Diff 左右两侧使用。
/// `rev` 只接受 `"head"` / `"index"`；不存在（新文件 / 已删除）返回 `exists=false`。
#[tauri::command]
pub fn git_show_file(
    state: tauri::State<'_, AppState>,
    root: String,
    path: String,
    rev: String,
) -> Result<GitFileContent, AppError> {
    let root_abs = security::validate_project_root(&root)?;
    if !is_project_repo(&state, &root_abs) {
        return Err(AppError::new("GIT_NOT_REPO", "当前项目还不是 Git 仓库"));
    }
    let rel = rel_path(&path)?;
    security::normalize_inside(&root_abs, &rel)?;
    let spec = match rev.as_str() {
        "head" => format!("HEAD:{rel}"),
        "index" => format!(":{rel}"),
        _ => return Err(AppError::new("GIT_BAD_REV", "版本参数只能是 head 或 index")),
    };
    let out = run_git(&state, &root_abs, &["show", &spec])?;
    if !out.status.success() {
        return Ok(GitFileContent {
            content: String::new(),
            exists: false,
        });
    }
    Ok(GitFileContent {
        content: String::from_utf8_lossy(&out.stdout).to_string(),
        exists: true,
    })
}

/// 暂存指定文件；`paths` 为空表示暂存全部改动（含新增/删除）。
#[tauri::command]
pub fn git_stage(
    state: tauri::State<'_, AppState>,
    root: String,
    paths: Option<Vec<String>>,
) -> Result<(), AppError> {
    let root_abs = security::validate_project_root(&root)?;
    if !is_project_repo(&state, &root_abs) {
        return Err(AppError::new("GIT_NOT_REPO", "当前项目还不是 Git 仓库"));
    }
    let list = paths.unwrap_or_default();
    let mut args: Vec<String> = vec!["add".into()];
    if list.is_empty() {
        args.push("-A".into());
    } else {
        args.push("--".into());
        for p in list {
            let rel = rel_path(&p)?;
            security::normalize_inside(&root_abs, &rel)?;
            args.push(rel);
        }
    }
    let out = run_git_owned(&state, &root_abs, &args)?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(AppError::new("GIT_STAGE_FAILED", "暂存失败").with_detail(err));
    }
    Ok(())
}

/// 取消暂存指定文件；`paths` 为空表示取消全部暂存。
/// 空仓库（尚无 HEAD）回退到 `git rm --cached`，避免 reset HEAD 失败。
#[tauri::command]
pub fn git_unstage(
    state: tauri::State<'_, AppState>,
    root: String,
    paths: Option<Vec<String>>,
) -> Result<(), AppError> {
    let root_abs = security::validate_project_root(&root)?;
    if !is_project_repo(&state, &root_abs) {
        return Err(AppError::new("GIT_NOT_REPO", "当前项目还不是 Git 仓库"));
    }
    let list = paths.unwrap_or_default();
    let head = has_head(&state, &root_abs);
    let mut args: Vec<String> = if head {
        vec!["reset".into(), "-q".into(), "HEAD".into()]
    } else {
        vec![
            "rm".into(),
            "--cached".into(),
            "-r".into(),
            "--ignore-unmatch".into(),
        ]
    };
    let has_paths = !list.is_empty();
    if has_paths {
        args.push("--".into());
        for p in list {
            let rel = rel_path(&p)?;
            security::normalize_inside(&root_abs, &rel)?;
            args.push(rel);
        }
    } else if !head {
        args.push(".".into());
    }
    let out = run_git_owned(&state, &root_abs, &args)?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(AppError::new("GIT_UNSTAGE_FAILED", "取消暂存失败").with_detail(err));
    }
    Ok(())
}

/// 提交暂存区内容，返回新提交的短哈希。
///
/// 未配置 `user.name` / `user.email` 时使用临时身份提交（不写全局配置），
/// 避免首次使用 Git 的用户被身份检查卡住。
#[tauri::command]
pub fn git_commit(
    state: tauri::State<'_, AppState>,
    root: String,
    message: String,
) -> Result<String, AppError> {
    let root_abs = security::validate_project_root(&root)?;
    if !is_project_repo(&state, &root_abs) {
        return Err(AppError::new("GIT_NOT_REPO", "当前项目还不是 Git 仓库"));
    }
    let msg = message.trim();
    if msg.is_empty() {
        return Err(AppError::new("GIT_EMPTY_MESSAGE", "提交信息不能为空"));
    }
    // 暂存区为空时直接给出可读提示（git commit 的原始报错对用户不友好）
    let diff = run_git(&state, &root_abs, &["diff", "--cached", "--quiet"])?;
    if diff.status.success() {
        return Err(AppError::new(
            "GIT_NOTHING_STAGED",
            "暂存区没有改动，请先暂存要提交的文件",
        ));
    }

    let mut args: Vec<String> = Vec::new();
    let has_name = run_git(&state, &root_abs, &["config", "user.name"])
        .map(|o| o.status.success() && !String::from_utf8_lossy(&o.stdout).trim().is_empty())
        .unwrap_or(false);
    if !has_name {
        args.push("-c".into());
        args.push("user.name=WebToExe".into());
    }
    let has_email = run_git(&state, &root_abs, &["config", "user.email"])
        .map(|o| o.status.success() && !String::from_utf8_lossy(&o.stdout).trim().is_empty())
        .unwrap_or(false);
    if !has_email {
        args.push("-c".into());
        args.push("user.email=webtoexe@local".into());
    }
    args.push("commit".into());
    args.push("-m".into());
    args.push(msg.to_string());
    let out = run_git_owned(&state, &root_abs, &args)?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let detail = if err.is_empty() { stdout } else { err };
        return Err(AppError::new("GIT_COMMIT_FAILED", "提交失败").with_detail(detail));
    }
    run_ok(&state, &root_abs, &["rev-parse", "--short", "HEAD"]).map(|s| s.trim().to_string())
}

/// 分支列表与当前分支。
#[tauri::command]
pub fn git_branches(
    state: tauri::State<'_, AppState>,
    root: String,
) -> Result<GitBranches, AppError> {
    let root_abs = security::validate_project_root(&root)?;
    if !is_project_repo(&state, &root_abs) {
        return Ok(GitBranches {
            current: String::new(),
            branches: Vec::new(),
        });
    }
    let out = run_ok(
        &state,
        &root_abs,
        &["for-each-ref", "--format=%(refname:short)", "refs/heads"],
    )?;
    let branches: Vec<String> = out
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    Ok(GitBranches {
        current: current_branch(&state, &root_abs),
        branches,
    })
}

/// 最近提交日志（默认 30 条，最多 100 条）；空仓库返回空列表。
#[tauri::command]
pub fn git_log(
    state: tauri::State<'_, AppState>,
    root: String,
    limit: Option<u32>,
) -> Result<Vec<GitCommit>, AppError> {
    let root_abs = security::validate_project_root(&root)?;
    if !is_project_repo(&state, &root_abs) {
        return Ok(Vec::new());
    }
    if !has_head(&state, &root_abs) {
        return Ok(Vec::new());
    }
    let n = limit.unwrap_or(30).clamp(1, 100);
    let out = run_ok(
        &state,
        &root_abs,
        &[
            "log",
            "-n",
            &n.to_string(),
            "--pretty=format:%H%x1f%h%x1f%an%x1f%at%x1f%s",
        ],
    )?;
    Ok(parse_log(&out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_status_mixed_work_and_index() {
        let raw = " M src/main.cpp\nM  README.md\nA  src/new.rs\n?? notes.txt\n D old.txt\n";
        let got = parse_status(raw);
        assert_eq!(got.len(), 5);
        let by = |p: &str| got.iter().find(|f| f.path == p).cloned().unwrap();
        assert_eq!(by("src/main.cpp").index, " ");
        assert_eq!(by("src/main.cpp").worktree, "M");
        assert!(!by("src/main.cpp").staged);
        assert!(by("README.md").staged);
        assert!(by("src/new.rs").staged);
        assert!(by("notes.txt").untracked);
        assert_eq!(by("old.txt").worktree, "D");
    }

    #[test]
    fn parse_status_rename_takes_new_path() {
        let raw = "R  old/name.cpp -> new/name.cpp\n";
        let got = parse_status(raw);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].path, "new/name.cpp");
        assert!(got[0].staged);
    }

    #[test]
    fn parse_status_ignores_short_and_empty_lines() {
        let raw = "\n?? a\nXY \n";
        let got = parse_status(raw);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].path, "a");
    }

    #[test]
    fn parse_status_strips_quotes() {
        let got = parse_status("?? \"a b.txt\"\n");
        assert_eq!(got[0].path, "a b.txt");
    }

    #[test]
    fn parse_log_reads_fields() {
        let raw = "abc123\x1fab1\x1fAlice\x1f1700000000\x1ffeat: init\n\
                   def456\x1fdef\x1fBob\x1f1700000100\x1ffix: bug\n";
        let got = parse_log(raw);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].hash, "abc123");
        assert_eq!(got[0].short_hash, "ab1");
        assert_eq!(got[0].author, "Alice");
        assert_eq!(got[0].time_ms, 1_700_000_000_000);
        assert_eq!(got[0].subject, "feat: init");
        assert_eq!(got[1].subject, "fix: bug");
    }

    #[test]
    fn parse_log_skips_malformed_lines() {
        assert!(parse_log("").is_empty());
        assert!(parse_log("only-one-field").is_empty());
    }

    #[test]
    fn rel_path_rejects_escape() {
        assert!(rel_path("../a").is_err());
        assert!(rel_path("/abs").is_err());
        assert!(rel_path("C:/x").is_err());
        assert!(rel_path("a//b").is_err());
        assert_eq!(rel_path("src\\main.cpp").unwrap(), "src/main.cpp");
        assert_eq!(rel_path("src/main.cpp").unwrap(), "src/main.cpp");
    }
}
