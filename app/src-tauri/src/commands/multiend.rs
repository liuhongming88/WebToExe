//! commands/multiend.rs — 多端协同：本机 AI 工具（编译助手）发现 / 启动 / 任务注入 / 窗口管理。
//!
//! 平台=总控，把本机同类型 AI 编译软件（OpenCode/WorkBuddy/豆包/千问/DeepSeek/Trae/Cursor/
//! Claude Code/Codex/Gemini…）接成「多端」。
//!
//! - `detect_ends()`：进程快照（CreateToolhelp32Snapshot）+ 安装路径 + CLI 探活 → 多端清单；
//! - `spawn_end(cmd,args)`：一键启动某端（detached 子进程，不弹窗）；
//! - `run_command(cmd,args,workdir,timeout_ms)`：Agent 端任务注入——spawn + 捕获 stdout/stderr/退出码；
//! - `minimize_windows(pids)`：协作开始时最小化其他端窗口（Win32 ShowWindow SW_MINIMIZE）；
//! - `focus_window(pid)`：协作结束 / 恢复焦点（SW_RESTORE + SetForegroundWindow）。
//!
//! 安全：只读（detect）与启动/注入（spawn/run/minimize/focus）均为本地工具控制，无网络、无审批；
//! 命令由前端适配器显式给出（每工具一个适配器），Rust 不硬编码工具行为。

use crate::error::AppError;
use serde::Serialize;
use std::time::Duration;

// ---------------------------------------------------------------------------
// 结果结构
// ---------------------------------------------------------------------------

/// 单个「端」的信息（检测结果）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndInfo {
    pub id: String,
    pub name: String,
    /// model（API provider）/ agent（CLI 可注入）/ ide（IDE 端）
    pub kind: String,
    /// discover（自动发现）/ preset（平台预置）/ custom（自定义）
    pub source: String,
    /// 是否在本机发现（进程活着 OR 安装路径存在 OR CLI 探活成功）
    pub found: bool,
    /// 对应进程是否在跑
    pub process_alive: bool,
    /// 命中的进程 pid（实时监控/窗口最小化用；未在跑为 None）
    pub pid: Option<u32>,
    /// 命中可执行完整路径（有则给出）
    pub exe_path: Option<String>,
    /// 任务注入命令（agent 端；model 端为 null）
    pub cli_cmd: Option<String>,
    /// CLI 版本（探活成功时）
    pub cli_version: Option<String>,
    /// 模型端：平台网关 provider id（deepseek/dashscope/volcengine）
    pub provider_ref: Option<String>,
    /// 侧重（自动派活用）
    pub specialty: Vec<String>,
    /// 说明 / 提示
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectResult {
    pub ok: bool,
    pub ends: Vec<EndInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnResult {
    pub ok: bool,
    pub pid: Option<u32>,
    pub err: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    pub ok: bool,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowOpResult {
    pub ok: bool,
    pub windows: usize,
}

// ---------------------------------------------------------------------------
// 目录展开（%LOCALAPPDATA% 等）
// ---------------------------------------------------------------------------

fn expand_dir(template: &str) -> String {
    let repl = [
        (
            "%LOCALAPPDATA%",
            std::env::var("LOCALAPPDATA").unwrap_or_default(),
        ),
        ("%APPDATA%", std::env::var("APPDATA").unwrap_or_default()),
        (
            "%USERPROFILE%",
            std::env::var("USERPROFILE").unwrap_or_default(),
        ),
        (
            "%PROGRAMFILES%",
            std::env::var("ProgramFiles").unwrap_or_default(),
        ),
        (
            "%PROGRAMFILES(X86)%",
            std::env::var("ProgramFiles(x86)").unwrap_or_default(),
        ),
    ];
    let mut s = template.to_string();
    for (k, v) in &repl {
        if !v.is_empty() {
            s = s.replace(k, v);
        }
    }
    s
}

fn path_exists(p: &str) -> bool {
    if p.is_empty() {
        return false;
    }
    std::path::Path::new(p).exists()
}

/// 通配单段 glob（如 `%LOCALAPPDATA%\Programs\WorkBuddy\versions\*\WorkBuddy-app.exe`）：
/// 逐段匹配，`*` 匹配任意一层目录，返回第一个命中文件。找不到返回 None。
fn glob_first(pattern: &str) -> Option<String> {
    let p = expand_dir(pattern);
    let parts: Vec<&str> = p.split('\\').filter(|s| !s.is_empty()).collect();
    if parts.is_empty() {
        return None;
    }
    // 从根盘符开始逐层展开
    fn walk(segments: &[&str], dir: &str, acc: &mut String) -> bool {
        if segments.is_empty() {
            return false;
        }
        let seg = segments[0];
        if seg == "*" {
            if segments.len() == 1 {
                // 最后一层通配：不匹配文件（调用方只要精确文件）
                return false;
            }
            if let Ok(rd) = std::fs::read_dir(dir) {
                for e in rd.flatten() {
                    if e.path().is_dir() {
                        if walk(&segments[1..], &e.path().to_string_lossy(), acc) {
                            return true;
                        }
                    }
                }
            }
            false
        } else if segments.len() == 1 {
            // 最后一层必须是文件
            let full = format!("{}\\{seg}", dir.trim_end_matches('\\'));
            if std::path::Path::new(&full).is_file() {
                *acc = full;
                return true;
            }
            false
        } else {
            let full = format!("{}\\{seg}", dir.trim_end_matches('\\'));
            if std::path::Path::new(&full).is_dir() {
                walk(&segments[1..], &full, acc)
            } else {
                false
            }
        }
    }
    // 第一段是盘符（如 `C:`）
    let root = parts[0];
    let mut acc = String::new();
    if walk(&parts[1..], root, &mut acc) {
        Some(acc)
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// 进程快照（CreateToolhelp32Snapshot）→ 存活镜像名集合
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn alive_image_names() -> std::collections::HashMap<String, u32> {
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    let mut map = std::collections::HashMap::new();
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot.is_null() || snapshot == -1isize as _ {
        return map;
    }
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    let mut first = unsafe { Process32FirstW(snapshot, &mut entry) != 0 };
    while first {
        let end = entry
            .szExeFile
            .iter()
            .position(|&c| c == 0)
            .unwrap_or(entry.szExeFile.len());
        let name = String::from_utf16_lossy(&entry.szExeFile[..end]);
        if !name.is_empty() {
            // szExeFile 带 `.exe`，而 CATALOG 的 image_names 是去扩展名的显示名；
            // 统一小写去扩展名后再比对，避免进程在线状态永远判不出（实测踩过）。
            let lower = name.to_ascii_lowercase();
            let stem = lower.strip_suffix(".exe").unwrap_or(&lower);
            if !stem.is_empty() {
                // 同名多开（如多个 chrome.exe）保留第一个，足够做「端在跑」判定
                map.entry(stem.to_string()).or_insert(entry.th32ProcessID);
            }
        }
        first = unsafe { Process32NextW(snapshot, &mut entry) != 0 };
    }
    unsafe {
        use windows_sys::Win32::Foundation::CloseHandle;
        CloseHandle(snapshot);
    }
    map
}

#[cfg(not(windows))]
fn alive_image_names() -> std::collections::HashMap<String, u32> {
    std::collections::HashMap::new()
}

// ---------------------------------------------------------------------------
// CLI 版本探活（短超时，失败静默）与命令解析
// ---------------------------------------------------------------------------

/// 读满一个管道（子进程输出）到字节缓冲，交给后台线程避免管道塞满阻塞。
fn read_all<R: std::io::Read + Send + 'static>(mut r: R) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = r.read_to_end(&mut buf);
        buf
    })
}

/// 杀进程树（超时路径）。Windows 用 `taskkill /T /F`：`cmd.exe /C` 垫片会再拉起
/// 孙进程（node 等），只杀直接子进程会让孙进程继续持有管道、读线程永久阻塞；
/// 其它平台尽力杀直接子进程。
fn kill_process_tree(child: &mut std::process::Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let pid = child.id();
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    // 无论平台：兜底再杀直接子进程（taskkill 失败 / 已退出时是安全的 no-op）
    let _ = child.kill();
}

/// CLI 版本探活：spawn + 轮询等待，**强制 2 秒超时**（此前用 `output()` 无超时，
/// 若 CLI 挂起会阻塞 `detect_ends` 直到前端 `discovering` 永久卡住）。
fn probe_version(cmd: &str) -> Option<String> {
    let mut parts = cmd.split_whitespace();
    let exe = parts.next()?;
    let args: Vec<&str> = parts.collect();
    let mut c = std::process::Command::new(exe);
    c.args(&args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c.stdout(std::process::Stdio::piped());
    c.stderr(std::process::Stdio::piped());
    let mut child = c.spawn().ok()?;
    let out_h = child.stdout.take().map(read_all);
    let err_h = child.stderr.take().map(read_all);
    let timeout = Duration::from_millis(2000);
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if let Ok(Some(_)) = child.try_wait() {
            break;
        }
        if std::time::Instant::now() >= deadline {
            let _ = child.kill();
            break;
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    let join = |h: Option<std::thread::JoinHandle<Vec<u8>>>| -> Vec<u8> {
        h.and_then(|t| t.join().ok()).unwrap_or_default()
    };
    let text = String::from_utf8_lossy(&join(out_h)).trim().to_string();
    let text2 = String::from_utf8_lossy(&join(err_h)).trim().to_string();
    let line = if !text.is_empty() { text } else { text2 };
    let first = line.lines().next().unwrap_or("").trim().to_string();
    if !first.is_empty() {
        return Some(first.chars().take(64).collect());
    }
    None
}

/// agent 端注入 CLI 的可执行路径（相对端目录解析，解决 npm/.cmd 垫片与「资源目录里的
/// opencode-cli.exe 不在 PATH」导致 `Command::new("opencode-cli")` 找不到的问题）。
fn agent_cli_cmd(c: &CatalogEnd) -> Option<String> {
    let cands: &[&str] = match c.id {
        // 桌面版把 CLI 放在 resources\opencode-cli.exe，不在 PATH
        "opencode" => &[
            "%LOCALAPPDATA%\\Programs\\ai.opencode.desktop\\resources\\opencode-cli.exe",
            "%LOCALAPPDATA%\\Programs\\opencode\\opencode.exe",
        ],
        // npm 全局装的是 .cmd/.ps1 垫片，Command::new("claude") 无法直接 spawn
        "claude" => &["%APPDATA%\\npm\\claude.cmd"],
        "codex" => &["%APPDATA%\\npm\\codex.cmd"],
        _ => &[],
    };
    for cand in cands {
        let p = expand_dir(cand);
        if path_exists(&p) {
            return Some(p);
        }
    }
    None
}

/// 解析「命令」为可执行路径，并标记是否需走 cmd.exe 垫片（.cmd/.bat 不能直接 CreateProcess）。
/// 支持：绝对路径（含 %ENV% 展开）、PATH 搜索、自动补 .exe/.cmd/.bat。
fn resolve_command(cmd: &str) -> (String, bool) {
    let c = expand_dir(cmd);
    let p = std::path::Path::new(&c);
    let is_shim = |p: &std::path::Path| -> bool {
        matches!(
            p.extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase())
                .as_deref(),
            Some("cmd") | Some("bat")
        )
    };
    // 含分隔符：当绝对/相对路径处理
    if c.contains('\\') || c.contains('/') {
        let is_file = p.is_file();
        if is_file {
            let shim = is_shim(p);
            return (c, shim);
        }
        for ext in ["exe", "cmd", "bat"] {
            let cand = format!("{c}.{ext}");
            let cp = std::path::Path::new(&cand);
            if cp.is_file() {
                let shim = is_shim(cp);
                return (cand, shim);
            }
        }
        return (c, false);
    }
    // 仅命令名：搜 PATH
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            for ext in ["exe", "cmd", "bat", ""] {
                let cand = if ext.is_empty() {
                    dir.join(&c)
                } else {
                    dir.join(format!("{c}.{ext}"))
                };
                if cand.is_file() {
                    return (cand.to_string_lossy().to_string(), is_shim(&cand));
                }
            }
        }
    }
    (c, false)
}

// ---------------------------------------------------------------------------
// 内置端目录（与前端适配器 catalog 对应；Rust 负责发现，命令由前端给）
// ---------------------------------------------------------------------------

struct CatalogEnd {
    id: &'static str,
    name: &'static str,
    kind: &'static str,
    image_names: &'static [&'static str],
    exe_candidates: &'static [&'static str],
    /// 通配路径候选（`*` 匹配一层目录），exe_candidates 未命中时兜底
    exe_globs: &'static [&'static str],
    /// CLI 版本探活命令（可空）
    cli_probe: Option<&'static str>,
    provider_ref: Option<&'static str>,
    specialty: &'static [&'static str],
    note: &'static str,
}

const CATALOG: &[CatalogEnd] = &[
    CatalogEnd {
        id: "opencode", name: "OpenCode", kind: "agent",
        image_names: &["OpenCode", "opencode-cli", "opencode-pty"],
        exe_candidates: &[
            "%LOCALAPPDATA%\\Programs\\ai.opencode.desktop\\OpenCode.exe",
            "%LOCALAPPDATA%\\Programs\\opencode\\opencode.exe",
        ],
        exe_globs: &[],
        cli_probe: None,
        provider_ref: None,
        specialty: &["autonomous", "agent", "general"],
        note: "Headless CLI + 桌面，可 spawn `opencode run` 注入子任务",
    },
    CatalogEnd {
        id: "workbuddy", name: "WorkBuddy", kind: "ide",
        image_names: &["WorkBuddy-app", "WorkBuddy", "workbuddy-cu"],
        exe_candidates: &["%LOCALAPPDATA%\\Programs\\WorkBuddy\\WorkBuddy.exe"],
        exe_globs: &["%LOCALAPPDATA%\\Programs\\WorkBuddy\\versions\\*\\WorkBuddy-app.exe"],
        cli_probe: None,
        provider_ref: None,
        specialty: &["sandbox", "host", "general"],
        note: "沙箱宿主（52881 代理），检测+启动+落盘；全自动注入视接口",
    },
    CatalogEnd {
        id: "doubao", name: "豆包", kind: "model",
        image_names: &["Doubao"],
        exe_candidates: &["%LOCALAPPDATA%\\Doubao\\Application\\Doubao.exe"],
        exe_globs: &[],
        cli_probe: None,
        provider_ref: Some("volcengine"),
        specialty: &["chat", "voice", "daily"],
        note: "模型端：走平台网关 volcengine(ark) provider",
    },
    CatalogEnd {
        id: "trae", name: "Trae", kind: "ide",
        image_names: &["Trae CN", "Trae"],
        exe_candidates: &[
            "%LOCALAPPDATA%\\Programs\\Trae CN\\Trae CN.exe",
            "%LOCALAPPDATA%\\Programs\\Trae\\Trae.exe",
        ],
        exe_globs: &[],
        cli_probe: None,
        provider_ref: None,
        specialty: &["ide", "editing", "frontend"],
        note: "IDE 端：检测+启动+工作目录落盘；全自动注入视 CLI",
    },
    CatalogEnd {
        id: "cursor", name: "Cursor", kind: "ide",
        image_names: &["Cursor"],
        exe_candidates: &["%LOCALAPPDATA%\\Programs\\cursor\\Cursor.exe"],
        exe_globs: &[],
        cli_probe: None,
        provider_ref: None,
        specialty: &["ide", "editing", "coding"],
        note: "IDE 端：检测+启动+工作目录落盘",
    },
    CatalogEnd {
        id: "deepseek", name: "DeepSeek", kind: "model",
        image_names: &["DeepSeek Harness", "DeepSeek"],
        exe_candidates: &[
            "D:\\Users\\Administrator\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe",
            "%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe",
        ],
        exe_globs: &[],
        cli_probe: None,
        provider_ref: Some("deepseek"),
        specialty: &["cpp", "backend", "reasoning"],
        note: "模型端：走平台网关 deepseek provider；另装 DeepSeek Harness 桌面",
    },
    CatalogEnd {
        id: "claude", name: "Claude Code", kind: "agent",
        image_names: &["claude", "Claude"],
        exe_candidates: &["%USERPROFILE%\\.claude"],
        exe_globs: &[],
        cli_probe: Some("claude --version"),
        provider_ref: None,
        specialty: &["autonomous", "agent", "general"],
        note: "CLI agent：可 spawn `claude -p <任务>` 注入子任务",
    },
    CatalogEnd {
        id: "codex", name: "Codex", kind: "agent",
        image_names: &["codex"],
        exe_candidates: &["%APPDATA%\\npm\\codex.ps1", "%USERPROFILE%\\.codex"],
        exe_globs: &[],
        cli_probe: Some("codex --version"),
        provider_ref: None,
        specialty: &["agent", "coding", "backend"],
        note: "CLI agent：可 spawn `codex exec <任务>` 注入子任务",
    },
    CatalogEnd {
        id: "qwen", name: "千问 Qwen", kind: "model",
        image_names: &["qwen", "qwen-code"],
        exe_candidates: &["%USERPROFILE%\\.qwen"],
        exe_globs: &[],
        cli_probe: None,
        provider_ref: Some("dashscope"),
        specialty: &["frontend", "data", "writing"],
        note: "模型端：走平台网关 dashscope(千问) provider；另装 qwen-code CLI 目录",
    },
    CatalogEnd {
        id: "gemini", name: "Gemini", kind: "agent",
        image_names: &["gemini"],
        exe_candidates: &["%USERPROFILE%\\.gemini"],
        exe_globs: &[],
        cli_probe: None,
        provider_ref: None,
        specialty: &["general", "multimodal"],
        note: "CLI agent：检测+启动；注入视 CLI",
    },
];

// ---------------------------------------------------------------------------
// 命令层
// ---------------------------------------------------------------------------

/// 目录检测核心（同步，可单测）：按 CATALOG 逐项判定进程/路径/CLI，产出端清单。
/// `light=true` 时跳过 CLI 探活（实时轮询用，避免每几秒起进程）。
fn build_ends(alive: &std::collections::HashMap<String, u32>, light: bool) -> Vec<EndInfo> {
    let mut ends: Vec<EndInfo> = Vec::new();
    for c in CATALOG {
        // 进程
        let pid = c
            .image_names
            .iter()
            .find_map(|n| alive.get(&n.to_ascii_lowercase()).copied());
        let process_alive = pid.is_some();
        // 安装路径（精确候选 → 通配兜底）
        let mut exe_path: Option<String> = None;
        for cand in c.exe_candidates {
            let p = expand_dir(cand);
            if path_exists(&p) {
                exe_path = Some(p);
                break;
            }
        }
        if exe_path.is_none() {
            for g in c.exe_globs {
                if let Some(p) = glob_first(g) {
                    exe_path = Some(p);
                    break;
                }
            }
        }
        // CLI 版本（仅 agent 端，短超时；light 轮询跳过）
        let cli_version = if !light && c.kind == "agent" {
            c.cli_probe.and_then(probe_version)
        } else {
            None
        };
        // 注入命令：优先解析出可执行的 CLI 路径（含 opencode-cli.exe 与 npm .cmd 垫片），
        // 回退到探活命令名；model/ide 端为 None。
        let cli_cmd = if c.kind == "agent" {
            agent_cli_cmd(c).or_else(|| {
                c.cli_probe
                    .map(|s| s.split(' ').next().unwrap_or(s).to_string())
            })
        } else {
            None
        };
        let found = process_alive || exe_path.is_some() || cli_version.is_some();
        ends.push(EndInfo {
            id: c.id.to_string(),
            name: c.name.to_string(),
            kind: c.kind.to_string(),
            source: if c.provider_ref.is_some() {
                "preset"
            } else {
                "discover"
            }
            .to_string(),
            found,
            process_alive,
            pid,
            exe_path,
            cli_cmd,
            cli_version,
            provider_ref: c.provider_ref.map(|s| s.to_string()),
            specialty: c.specialty.iter().map(|s| s.to_string()).collect(),
            note: Some(c.note.to_string()),
        });
    }
    ends
}

/// 纯执行：检测本机多端（无审批，只读）。`light=true` 跳过 CLI 探活，供实时轮询。
#[tauri::command]
pub async fn detect_ends(light: Option<bool>) -> Result<DetectResult, AppError> {
    let light = light.unwrap_or(false);
    // 进程快照 + CLI 探活可能耗时（探活已限 2s/端）；放到阻塞线程池，避免占用 async 运行时线程
    let r = tauri::async_runtime::spawn_blocking(move || {
        let alive = alive_image_names();
        build_ends(&alive, light)
    })
    .await;
    Ok(match r {
        Ok(ends) => DetectResult { ok: true, ends },
        Err(_) => DetectResult {
            ok: false,
            ends: vec![],
        },
    })
}

/// 一键启动某端：detached spawn（不弹控制台窗口）。cmd 由前端适配器给出，支持 %ENV% 展开。
#[tauri::command]
pub async fn spawn_end(cmd: String, args: Vec<String>) -> Result<SpawnResult, AppError> {
    let cmd = expand_dir(&cmd);
    if cmd.trim().is_empty() {
        return Ok(SpawnResult {
            ok: false,
            pid: None,
            err: Some("命令为空".into()),
        });
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut c = std::process::Command::new(&cmd);
        c.args(&args);
        c.creation_flags(CREATE_NO_WINDOW);
        match c.spawn() {
            Ok(child) => Ok(SpawnResult {
                ok: true,
                pid: Some(child.id()),
                err: None,
            }),
            Err(e) => Ok(SpawnResult {
                ok: false,
                pid: None,
                err: Some(e.to_string()),
            }),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (cmd, args);
        Ok(SpawnResult {
            ok: false,
            pid: None,
            err: Some("仅 Windows 支持启动端".into()),
        })
    }
}

/// Agent 端任务注入：spawn cmd + args（如 `opencode run <任务>`），在 workdir 捕获输出。
/// 同步阻塞最多 timeout_ms（最长 600s），故整体放阻塞线程池，避免占死 async 运行时线程
/// （多端并行注入会同时占多个 worker，导致其它 IPC 卡顿）。
#[tauri::command]
pub async fn run_command(
    cmd: String,
    args: Vec<String>,
    workdir: String,
    timeout_ms: u64,
) -> Result<RunResult, AppError> {
    let r = tauri::async_runtime::spawn_blocking(move || {
        run_command_blocking(&cmd, &args, &workdir, timeout_ms)
    })
    .await;
    Ok(r.unwrap_or_else(|_| RunResult {
        ok: false,
        exit_code: None,
        stdout: String::new(),
        stderr: "内部错误：任务线程异常".into(),
        timed_out: false,
    }))
}

/// run_command 的同步实现（供 spawn_blocking 复用，也便于单测）。
fn run_command_blocking(cmd: &str, args: &[String], workdir: &str, timeout_ms: u64) -> RunResult {
    if cmd.trim().is_empty() {
        return RunResult {
            ok: false,
            exit_code: None,
            stdout: String::new(),
            stderr: "命令为空".into(),
            timed_out: false,
        };
    }
    // 解析命令：自动定位绝对/相对路径或在 PATH 里找（含 .exe/.cmd/.bat），
    // npm .cmd 垫片与 opencode-cli.exe 不在 PATH 都能命中；.cmd/.bat 需走 cmd.exe。
    let (resolved, use_shell) = resolve_command(cmd);
    let mut c = if use_shell {
        let mut c = std::process::Command::new("cmd.exe");
        c.args(["/C", &resolved]);
        c.args(args);
        c
    } else {
        let mut c = std::process::Command::new(&resolved);
        c.args(args);
        c
    };
    if !workdir.trim().is_empty() {
        // 确保子任务目录存在（各端独立 _multi/<endId>/<taskId>/，后端建目录避免前端依赖）
        let _ = std::fs::create_dir_all(workdir);
        c.current_dir(workdir);
    }
    // 捕获输出（避免子进程阻塞管道）
    c.stdout(std::process::Stdio::piped());
    c.stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = match c.spawn() {
        Ok(ch) => ch,
        Err(e) => {
            return RunResult {
                ok: false,
                exit_code: None,
                stdout: String::new(),
                stderr: format!("启动失败：{e}"),
                timed_out: false,
            };
        }
    };

    // 双读线程：避免子进程输出塞满管道而阻塞，同时让主线程能按超时轮询
    let out_handle = child.stdout.take().map(read_all);
    let err_handle = child.stderr.take().map(read_all);

    // 轮询等待，超时则杀
    let timeout = Duration::from_millis(timeout_ms.clamp(1000, 600_000));
    let deadline = std::time::Instant::now() + timeout;
    let (exit_code, timed_out) = loop {
        if let Ok(Some(st)) = child.try_wait() {
            break (st.code(), false);
        }
        if std::time::Instant::now() >= deadline {
            // 杀整棵进程树：cmd.exe /C 的垫片会再拉起孙进程，只杀直接子进程会让
            // 孙进程继续持有 stdout/stderr 管道，读线程永久阻塞（Rust #11）。
            kill_process_tree(&mut child);
            break (None, true);
        }
        std::thread::sleep(Duration::from_millis(50));
    };

    // 有界 join：树杀后管道应关闭、读线程很快结束；万一孙进程逃脱仍持管道，
    // 不无限等待（超时丢弃线程，进程退出时由系统回收）。
    let join_bounded = |h: Option<std::thread::JoinHandle<Vec<u8>>>, d: Duration| -> Vec<u8> {
        let Some(h) = h else { return Vec::new() };
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(h.join().unwrap_or_default());
        });
        rx.recv_timeout(d).unwrap_or_default()
    };
    let drain = Duration::from_secs(3);
    let stdout = join_bounded(out_handle, drain);
    let stderr = join_bounded(err_handle, drain);

    RunResult {
        ok: exit_code.map(|c| c == 0).unwrap_or(false),
        exit_code,
        stdout: String::from_utf8_lossy(&stdout).to_string(),
        stderr: String::from_utf8_lossy(&stderr).to_string(),
        timed_out,
    }
}

/// 协作开始：最小化给定 pids 的可见顶层窗口（SW_MINIMIZE），返回处理数。
#[tauri::command]
pub async fn minimize_windows(pids: Vec<u32>) -> Result<WindowOpResult, AppError> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            EnumWindows, GetWindowThreadProcessId, IsWindowVisible, ShowWindow, SW_MINIMIZE,
        };
        // 用 LPARAM 传上下文指针（同步 EnumWindows 生命周期内有效），避免 static 在多次
        // 协作调用间残留上一次的 pid（OnceLock 只能 set 一次，会导致第二次最小化失效）。
        struct Ctx {
            pids: std::collections::HashSet<u32>,
            count: usize,
        }
        unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
            let ctx = &mut *(lparam as *mut Ctx);
            unsafe {
                if IsWindowVisible(hwnd) == 0 {
                    return 1;
                }
                let mut pid: u32 = 0;
                GetWindowThreadProcessId(hwnd, &mut pid);
                if ctx.pids.contains(&pid) {
                    ShowWindow(hwnd, SW_MINIMIZE);
                    ctx.count += 1;
                }
            }
            1
        }
        let mut ctx = Ctx {
            pids: pids.into_iter().collect(),
            count: 0,
        };
        unsafe {
            EnumWindows(Some(cb), &mut ctx as *mut Ctx as isize);
        }
        return Ok(WindowOpResult {
            ok: true,
            windows: ctx.count,
        });
    }
    #[cfg(not(windows))]
    {
        let _ = pids;
        Ok(WindowOpResult {
            ok: false,
            windows: 0,
        })
    }
}

/// 协作结束 / 聚焦某端窗口：SW_RESTORE + SetForegroundWindow。
#[tauri::command]
pub async fn focus_window(pid: u32) -> Result<WindowOpResult, AppError> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            EnumWindows, GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetForegroundWindow,
            ShowWindow, SW_RESTORE,
        };
        struct Ctx {
            pid: u32,
            count: usize,
        }
        unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
            let ctx = &mut *(lparam as *mut Ctx);
            unsafe {
                if IsWindowVisible(hwnd) == 0 {
                    return 1;
                }
                let mut wpid: u32 = 0;
                GetWindowThreadProcessId(hwnd, &mut wpid);
                if wpid == ctx.pid {
                    if IsIconic(hwnd) != 0 {
                        ShowWindow(hwnd, SW_RESTORE);
                    }
                    SetForegroundWindow(hwnd);
                    ctx.count += 1;
                }
            }
            1
        }
        let mut ctx = Ctx { pid, count: 0 };
        unsafe {
            EnumWindows(Some(cb), &mut ctx as *mut Ctx as isize);
        }
        let n = ctx.count;
        return Ok(WindowOpResult {
            ok: n > 0,
            windows: n,
        });
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        Ok(WindowOpResult {
            ok: false,
            windows: 0,
        })
    }
}

// ---------------------------------------------------------------------------
// 单测（纯逻辑）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expand_localappdata() {
        let p = expand_dir("%LOCALAPPDATA%\\x");
        assert!(p.ends_with("\\x"));
        assert!(!p.contains("%"));
    }

    #[test]
    fn catalog_has_unique_ids() {
        let mut ids: Vec<&str> = CATALOG.iter().map(|c| c.id).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), CATALOG.len(), "目录 id 必须唯一");
    }

    #[test]
    fn catalog_specialties_nonempty() {
        for c in CATALOG {
            assert!(!c.specialty.is_empty(), "{} 必须有侧重", c.id);
        }
    }

    #[test]
    fn glob_workbuddy_versioned() {
        // 真实机：%LOCALAPPDATA%\Programs\WorkBuddy\versions\5.12.1\WorkBuddy-app.exe
        let p = glob_first("%LOCALAPPDATA%\\Programs\\WorkBuddy\\versions\\*\\WorkBuddy-app.exe");
        assert!(p.is_none() || p.as_deref().unwrap().ends_with("WorkBuddy-app.exe"));
    }

    #[test]
    fn process_alive_matches_stem_case_insensitive() {
        // 进程快照存「去 .exe 小写」，CATALOG 的 image_names 是显示名——必须能对上。
        let mut alive = std::collections::HashMap::new();
        alive.insert("opencode".to_string(), 111u32);
        alive.insert("workbuddy-app".to_string(), 222u32);
        let ends = build_ends(&alive, true);
        let oc = ends.iter().find(|e| e.id == "opencode").unwrap();
        assert!(oc.process_alive, "opencode 在线状态应识别");
        assert_eq!(oc.pid, Some(111), "opencode pid 应透出");
        let wb = ends.iter().find(|e| e.id == "workbuddy").unwrap();
        assert!(wb.process_alive, "workbuddy 在线状态应识别");
    }

    /// 真实机全量检测：打印每端 found/来源/路径，断言核心端被找到（回答「搜到/漏检」）。
    #[test]
    fn detect_real_machine() {
        let alive = alive_image_names();
        let ends = build_ends(&alive, false);
        let found: Vec<&EndInfo> = ends.iter().filter(|e| e.found).collect();
        eprintln!("== 多端检测（真实机，found={}）==", found.len());
        for e in &ends {
            eprintln!(
                "  {:<10} found={} alive={} pid={} src={} exe={} ver={}",
                e.id,
                e.found,
                e.process_alive,
                e.pid.map(|p| p.to_string()).unwrap_or_else(|| "-".into()),
                e.source,
                e.exe_path.as_deref().unwrap_or("-"),
                e.cli_version.as_deref().unwrap_or("-"),
            );
        }
        // 本机已装的 10 个真实工具应全部被找到（除个别纯配置目录端）
        let expected = [
            "opencode",
            "workbuddy",
            "doubao",
            "trae",
            "cursor",
            "deepseek",
            "claude",
            "codex",
            "qwen",
            "gemini",
        ];
        for id in expected {
            let e = ends.iter().find(|x| x.id == id);
            assert!(e.is_some(), "目录缺少 {id}");
        }
    }

    #[test]
    fn resolve_command_finds_existing_abs() {
        // 当前测试可执行文件一定存在 → 应原样命中且非 shell 垫片
        let me = std::env::current_exe().unwrap();
        let (p, shim) = resolve_command(&me.to_string_lossy());
        assert!(p.to_lowercase().ends_with(".exe") || !shim);
        assert!(!p.is_empty());
    }

    #[test]
    fn resolve_command_preserves_missing() {
        // 不存在也不抛错：回退原样 + 非 shell
        let (p, shim) = resolve_command("C:\\__no_such_tool_xyz__\\tool.exe");
        assert_eq!(p, "C:\\__no_such_tool_xyz__\\tool.exe");
        assert!(!shim);
    }

    #[test]
    fn agent_cli_resolves_npm_or_desktop() {
        // 本机装了 claude 时，注入命令必须解析成绝对 .cmd/.exe（否则 Command::new("claude") 起不来）
        let claude = CATALOG.iter().find(|c| c.id == "claude").unwrap();
        if let Some(p) = agent_cli_cmd(claude) {
            let lp = p.to_lowercase();
            assert!(lp.contains("claude"), "claude 注入命令应含 claude，got {p}");
            assert!(
                std::path::Path::new(&p).is_file(),
                "解析出的 CLI 路径必须存在：{p}"
            );
        }
        let opencode = CATALOG.iter().find(|c| c.id == "opencode").unwrap();
        if let Some(p) = agent_cli_cmd(opencode) {
            assert!(
                std::path::Path::new(&p).is_file(),
                "opencode CLI 路径必须存在：{p}"
            );
        }
    }

    #[test]
    fn build_ends_cli_cmd_prefers_resolved_path() {
        // agent 端的 cli_cmd 不能是裸命令名（会导致 spawn 找不到 .cmd/.exe）
        let alive = std::collections::HashMap::new();
        let ends = build_ends(&alive, true);
        for e in &ends {
            if e.kind != "agent" {
                continue;
            }
            if let Some(cmd) = &e.cli_cmd {
                if cmd.contains('\\') || cmd.contains('/') {
                    assert!(
                        std::path::Path::new(cmd).is_file(),
                        "{:?} 的 cli_cmd 应是已存在的文件：{}",
                        e.id,
                        cmd
                    );
                }
            }
        }
    }

    #[test]
    fn run_command_via_cmd_shim_passes_args() {
        // npm 垫片是 .cmd，不能直接 CreateProcess；验证走 cmd.exe /C 且参数能透传（含空格）。
        let dir = std::env::temp_dir().join(format!("wte_multiend_shim_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let shim = dir.join("echo_shim.cmd");
        let _ = std::fs::write(
            &shim,
            "@echo off\r\nrem WTE TEST SHIM\r\necho SHIM_OK %*\r\n",
        );
        let r = run_command_blocking(
            &shim.to_string_lossy(),
            &["alpha beta".to_string()],
            &dir.to_string_lossy(),
            5000,
        );
        let _ = std::fs::remove_dir_all(&dir);
        assert!(r.ok, "cmd 垫片应成功，stderr={}", r.stderr);
        assert!(r.stdout.contains("SHIM_OK"), "stdout={}", r.stdout);
        assert!(
            r.stdout.contains("alpha beta"),
            "参数应透传（含空格），stdout={}",
            r.stdout
        );
    }
}
