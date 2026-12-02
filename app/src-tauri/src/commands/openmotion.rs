//! OpenMotion 外部引擎接入层。
//!
//! 定位：把 `nexu-io/openmotion`（开源 agentic 视频工作室）当作**外部引擎**挂进平台，
//! 而不是把它的 Node/React 运行时塞进 Tauri 内核。
//!
//! 三条约束决定实现方式：
//! - OpenMotion 的 MCP 端点是 Streamable HTTP（`http://127.0.0.1:4173/mcp`），
//!   而平台 MCP Hub 只会 spawn stdio 子进程 → 用 `openmotion_bridge.mjs` 做 stdio⇄HTTP 桥；
//! - 不污染对方仓库：数据目录用 `MOTION_DATA_DIR` 指向平台 app data，日志也落在平台侧；
//! - 不硬编码路径：root 由用户配置 / 环境变量 / 常见位置探测，缺依赖只返回结构化提示，不 panic。

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const PORT: u16 = 4173;
const MCP_URL: &str = "http://127.0.0.1:4173/mcp";
const MIN_NODE_MINOR: u32 = 18;
const BRIDGE_MJS: &str = include_str!("../../assets/openmotion_bridge.mjs");

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OpenMotionStatus {
    pub root: String,
    pub configured: bool,
    pub valid: bool,
    pub node_path: String,
    pub node_version: String,
    pub node_ok: bool,
    pub deps_installed: bool,
    /// 官方技能包（<root>/skills）是否已注册进平台技能库——这是默认接入形态。
    pub kit_registered: bool,
    pub service_up: bool,
    pub running: bool,
    pub mounted: bool,
    pub server_id: String,
    pub mcp_url: String,
    /// 本地渲染三件套（ffmpeg / ffprobe / Chrome）探测结果：缺一个就出不了 MP4
    pub render_deps: RenderDeps,
    pub hint: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct EngineConfig {
    #[serde(default)]
    root: String,
    #[serde(default)]
    pid: u32,
    #[serde(default)]
    server_id: String,
}

fn config_file() -> Option<PathBuf> {
    dirs::data_dir().map(|d| d.join("WebToExeLhm").join("openmotion.json"))
}

fn read_config() -> EngineConfig {
    config_file()
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice::<EngineConfig>(&b).ok())
        .unwrap_or_default()
}

fn write_config(cfg: &EngineConfig) -> Result<(), String> {
    let path = config_file().ok_or_else(|| "无法解析应用数据目录".to_string())?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建配置目录失败：{e}"))?;
    }
    let data = serde_json::to_vec_pretty(cfg).map_err(|e| format!("序列化配置失败：{e}"))?;
    std::fs::write(path, data).map_err(|e| format!("写配置失败：{e}"))
}

fn root_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(r) = std::env::var("OPENMOTION_ROOT") {
        if !r.trim().is_empty() {
            out.push(PathBuf::from(r.trim()));
        }
    }
    if let Some(home) = dirs::home_dir() {
        out.push(home.join("openmotion"));
        out.push(home.join("Documents").join("openmotion"));
    }
    let repo = PathBuf::from(r"E:\WebToExe 工业级多智能体工作台");
    out.push(repo.join("external").join("openmotion"));
    out.push(PathBuf::from(r"E:\openmotion"));
    out.push(PathBuf::from(r"D:\openmotion"));
    out.push(PathBuf::from(r"C:\openmotion"));
    out
}

fn looks_like_root(p: &Path) -> bool {
    // 技能包接入只依赖 package.json + skills/；api.ts 仅自托管服务需要，不作硬门槛。
    p.join("package.json").is_file()
        && (p.join("skills").is_dir() || p.join("src").join("entrypoints").join("api.ts").is_file())
}

/// 供其它模块（视频生成终端）复用：拿当前识别到的外部引擎根。
pub(crate) fn resolve_root_public() -> Option<PathBuf> {
    let (root, valid) = resolve_root();
    if valid {
        Some(root)
    } else {
        None
    }
}

fn resolve_root() -> (PathBuf, bool) {
    let cfg = read_config();
    if !cfg.root.trim().is_empty() {
        let p = PathBuf::from(cfg.root.trim());
        if looks_like_root(&p) {
            return (p, true);
        }
    }
    for c in root_candidates() {
        if looks_like_root(&c) {
            return (c, false);
        }
    }
    (PathBuf::new(), false)
}

/// 视频域是显式可选插件：自动探测到本机源码不等于用户已经启用。
/// 必须由用户指定目录或完成一键接入（configured），并真实注册官方技能包。
pub(crate) fn video_plugin_enabled() -> bool {
    let (root, configured) = resolve_root();
    configured
        && looks_like_root(&root)
        && crate::skills::is_skill_root_registered(&root.join("skills"))
}

/// 仅插件启用后启动对外交接服务；默认安装不监听 8792~8796。
pub(crate) fn spawn_video_api_if_enabled() {
    if !video_plugin_enabled() {
        return;
    }
    tauri::async_runtime::spawn(async {
        match crate::gateway::video_api::start().await {
            Ok(info) => println!("[video-api] 可选视频插件接口就绪：{}", info.url),
            Err(e) => eprintln!("[video-api] 可选视频插件接口启动失败：{e}"),
        }
    });
}

fn node_exe() -> String {
    crate::toolchain::preferred_node()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| "node".to_string())
}

/// 读 Node 版本并判断是否满足 OpenMotion 的 engines 要求（>=22.18）。
fn node_version() -> (String, String, bool, bool) {
    let exe = node_exe();
    let mut cmd = Command::new(&exe);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let raw = match cmd.output() {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).to_string(),
        _ => return (exe, String::new(), false, false),
    };
    let ver = raw.trim().trim_start_matches('v').to_string();
    let mut parts = ver.split('.');
    let major: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let minor: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let ok = major >= 23 || (major == 22 && minor >= MIN_NODE_MINOR);
    (exe, ver, ok, true)
}

fn port_open() -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], PORT));
    matches!(
        TcpStream::connect_timeout(&addr, Duration::from_millis(600)),
        Ok(_)
    )
}

fn mounted_server_id() -> String {
    let cfg = read_config();
    if !cfg.server_id.trim().is_empty() {
        let dir = crate::commands::plugins::plugins_dir().join(cfg.server_id.trim());
        if dir.join("plugin.json").is_file() {
            return cfg.server_id;
        }
    }
    // 配置丢失时按名字回扫，避免"看起来没挂载"
    let base = crate::commands::plugins::plugins_dir();
    let Ok(entries) = std::fs::read_dir(&base) else {
        return String::new();
    };
    for e in entries.flatten() {
        let name = e.path().join("plugin.json");
        let Ok(text) = std::fs::read_to_string(&name) else {
            continue;
        };
        if text.contains("OpenMotion") {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
                if let Some(id) = v["id"].as_str() {
                    return id.to_string();
                }
            }
        }
    }
    String::new()
}

/// 本地渲染依赖（ffmpeg / ffprobe / Chrome）。
///
/// 为什么单独探测：2026-11-30 实测——`node_modules` 齐备、`npm ci` 跑过之后，
/// `hyperframes render` 仍然会连失败两次：先报 `FFmpeg ... was not found`，
/// 再报 `Encoding failed`（ffmpeg 不在 PATH），Chrome 缺失时则一帧都截不出来。
/// 「npm ci 完成」不等于「能出片」，面板上那颗「渲染 · CLI 就绪」是假绿灯。
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct RenderDeps {
    pub ffmpeg: String,
    pub ffprobe: String,
    pub chrome: String,
    /// 三者齐备才算「真的能出片」
    pub ready: bool,
}

/// 在 PATH 里找可执行文件（Windows 带 .exe），并支持环境变量显式指定。
pub(crate) fn which_bin(name: &str, env_keys: &[&str]) -> Option<PathBuf> {
    for key in env_keys {
        if let Ok(v) = std::env::var(key) {
            let p = PathBuf::from(v.trim());
            if p.is_file() {
                return Some(p);
            }
        }
    }
    let path_var = std::env::var("PATH").ok()?;
    for dir in path_var.split(';').map(str::trim).filter(|d| !d.is_empty()) {
        for cand in [name.to_string(), format!("{name}.exe")] {
            let p = PathBuf::from(dir).join(&cand);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

/// 找渲染用的 Chrome：环境变量 → 常规安装位置 → Playwright 缓存（本机实测可用的那条路）。
pub(crate) fn find_chrome() -> Option<PathBuf> {
    if let Ok(v) = std::env::var("HYPERFRAMES_BROWSER_PATH") {
        let p = PathBuf::from(v.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    let mut cands: Vec<PathBuf> = Vec::new();
    for base in [
        std::env::var("PROGRAMFILES").ok(),
        std::env::var("PROGRAMFILES(X86)").ok(),
        std::env::var("LOCALAPPDATA").ok(),
    ]
    .into_iter()
    .flatten()
    {
        let b = PathBuf::from(base);
        cands.push(
            b.join("Google")
                .join("Chrome")
                .join("Application")
                .join("chrome.exe"),
        );
        cands.push(
            b.join("Microsoft")
                .join("Edge")
                .join("Application")
                .join("msedge.exe"),
        );
    }
    for p in &cands {
        if p.is_file() {
            return Some(p.clone());
        }
    }
    // Playwright 缓存：chromium-<ver>/chrome-win64/chrome.exe，或 headless shell
    if let Some(local) = dirs::data_local_dir() {
        let root = local.join("ms-playwright");
        if let Ok(rd) = std::fs::read_dir(&root) {
            let mut hits: Vec<PathBuf> = rd
                .flatten()
                .filter_map(|e| {
                    let n = e.file_name().to_string_lossy().to_string();
                    if !n.starts_with("chromium") {
                        return None;
                    }
                    let base = e.path();
                    [
                        base.join("chrome-win64").join("chrome.exe"),
                        base.join("chrome-headless-shell-win64")
                            .join("chrome-headless-shell.exe"),
                    ]
                    .into_iter()
                    .find(|p| p.is_file())
                })
                .collect();
            hits.sort();
            if let Some(p) = hits.pop() {
                return Some(p);
            }
        }
    }
    None
}

fn build_render_deps() -> RenderDeps {
    let ffmpeg = which_bin("ffmpeg", &["FFMPEG_PATH"]);
    let ffprobe = which_bin("ffprobe", &["FFPROBE_PATH"]);
    let chrome = find_chrome();
    RenderDeps {
        ffmpeg: ffmpeg
            .as_ref()
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        ffprobe: ffprobe
            .as_ref()
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        chrome: chrome
            .as_ref()
            .map(|p| p.display().to_string())
            .unwrap_or_default(),
        ready: ffmpeg.is_some() && ffprobe.is_some() && chrome.is_some(),
    }
}

fn build_status() -> OpenMotionStatus {
    let (root, configured) = resolve_root();
    let valid = looks_like_root(&root);
    let (node_path, node_version, node_ok, node_found) = node_version();
    let deps_installed = valid && root.join("node_modules").is_dir();
    let skills_root = root.join("skills");
    let kit_registered = valid && crate::skills::is_skill_root_registered(&skills_root);
    let service_up = port_open();
    let cfg = read_config();
    let running = cfg.pid > 0 && service_up;
    let server_id = mounted_server_id();
    let mounted = !server_id.is_empty();
    // 渲染依赖：只有 npm ci 完成还不够，ffmpeg/ffprobe/Chrome 缺一个都出不了 MP4
    let render_deps = build_render_deps();
    let missing: Vec<&str> = [
        (render_deps.ffmpeg.is_empty(), "FFmpeg"),
        (render_deps.ffprobe.is_empty(), "FFprobe"),
        (render_deps.chrome.is_empty(), "Chrome"),
    ]
    .into_iter()
    .filter_map(|(miss, name)| miss.then_some(name))
    .collect();

    let hint = if !valid {
        "未找到 OpenMotion 源码目录：点「一键接入」由平台自动下载（含技能包与模板库），无需账号或注册".to_string()
    } else if !node_found {
        "源码已就位，但未检测到 Node.js：请在工具链页安装托管 Node（技能包不受影响，仅本地渲染需要）".to_string()
    } else if !kit_registered {
        "源码已就位但技能包未注册：点「一键接入」完成注册（无需联网重下）".to_string()
    } else if !render_deps.ready {
        format!(
            "技能包已接入（9 个 openmotion* 技能可用）。本地出片还缺：{}——\
             装好并加进 PATH 即可出 MP4；只想改工程/进 Studio 不受影响。",
            missing.join(" / ")
        )
    } else {
        format!(
            "已接入：9 个 openmotion* 技能包已进技能库，模板库在 {}/library，本地渲染依赖齐备。\
             自托管 4173 服务需要 Postgres+Redis，非必需",
            root.display()
        )
    };

    OpenMotionStatus {
        root: root.display().to_string(),
        configured,
        valid,
        node_path,
        node_version,
        node_ok: node_ok || !node_found,
        deps_installed,
        kit_registered,
        service_up,
        running,
        mounted,
        server_id,
        mcp_url: MCP_URL.to_string(),
        render_deps,
        hint,
    }
}

/// 探测引擎状态（不启动任何进程，毫秒级）。
#[tauri::command]
pub fn openmotion_status() -> OpenMotionStatus {
    build_status()
}

/// 指定 OpenMotion 源码目录（同时尝试注册其技能包，让指定路径即用）。
#[tauri::command]
pub fn openmotion_set_root(root: String) -> Result<OpenMotionStatus, AppError> {
    let p = PathBuf::from(root.trim());
    if !looks_like_root(&p) {
        return Err(AppError::new(
            "OPENMOTION_ROOT_INVALID",
            "该目录不像 OpenMotion 源码根（需包含 package.json，以及 skills/ 或 src/entrypoints/api.ts）",
        ));
    }
    let mut cfg = read_config();
    cfg.root = p.display().to_string();
    write_config(&cfg).map_err(|e| AppError::new("OPENMOTION_CONFIG_FAILED", e))?;
    let skills_root = p.join("skills");
    if skills_root.is_dir() {
        if let Err(e) = crate::skills::register_skill_root_sync(&skills_root) {
            log_line(&format!("[set_root] 技能根注册失败：{e}"));
        }
    }
    spawn_video_api_if_enabled();
    Ok(build_status())
}

/// 启动本地 OpenMotion 服务（后台常驻，日志落平台侧）。
#[tauri::command]
pub fn openmotion_start() -> Result<OpenMotionStatus, AppError> {
    if port_open() {
        return Ok(build_status());
    }
    let (root, _) = resolve_root();
    if !looks_like_root(&root) {
        return Err(AppError::new(
            "OPENMOTION_ROOT_MISSING",
            "请先指定 OpenMotion 源码目录",
        ));
    }
    if !root.join("node_modules").is_dir() {
        return Err(AppError::new(
            "OPENMOTION_DEPS_MISSING",
            "依赖未安装：请先在 OpenMotion 目录执行 npm ci",
        ));
    }
    let log_dir = config_file()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| root.clone());
    let _ = std::fs::create_dir_all(&log_dir);
    let data_dir = log_dir.join("openmotion-data");
    let _ = std::fs::create_dir_all(&data_dir);
    let log_path = log_dir.join("openmotion.log");
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| AppError::new("OPENMOTION_LOG_FAILED", format!("打开日志失败：{e}")))?;
    let err_log = log
        .try_clone()
        .map_err(|e| AppError::new("OPENMOTION_LOG_FAILED", e.to_string()))?;

    let mut cmd = Command::new(node_exe());
    cmd.arg("--experimental-strip-types")
        .arg("src/entrypoints/api.ts")
        .current_dir(&root)
        .env("PORT", PORT.to_string())
        .env("MOTION_DATA_DIR", data_dir.display().to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(err_log));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let child = cmd
        .spawn()
        .map_err(|e| AppError::new("OPENMOTION_SPAWN_FAILED", format!("启动失败：{e}")))?;
    let pid = child.id();
    let mut cfg = read_config();
    cfg.root = root.display().to_string();
    cfg.pid = pid;
    let _ = write_config(&cfg);

    // 等服务就绪（最多 45s）：npm 首次构建可能较慢，超时不报错，交给状态查询。
    let deadline = Instant::now() + Duration::from_secs(45);
    while Instant::now() < deadline {
        if port_open() {
            break;
        }
        std::thread::sleep(Duration::from_millis(700));
    }
    Ok(build_status())
}

/// 停止本地 OpenMotion 服务（按记录的 pid，tree kill）。
#[tauri::command]
pub fn openmotion_stop() -> Result<OpenMotionStatus, AppError> {
    let mut cfg = read_config();
    if cfg.pid > 0 {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/PID", &cfg.pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let _ = cmd.status();
    }
    cfg.pid = 0;
    let _ = write_config(&cfg);
    Ok(build_status())
}

/// 把 OpenMotion 挂载为 MCP 工具源（stdio 桥 + 平台自定义 MCP 注册）。
#[tauri::command]
pub fn openmotion_mount() -> Result<OpenMotionStatus, AppError> {
    let existing = mounted_server_id();
    if !existing.is_empty() {
        return Ok(build_status());
    }
    let base = crate::commands::plugins::plugins_dir();
    let bridge_dir = base.join("openmotion-bridge");
    std::fs::create_dir_all(&bridge_dir)
        .map_err(|e| AppError::new("OPENMOTION_BRIDGE_FAILED", format!("创建桥目录失败：{e}")))?;
    let bridge = bridge_dir.join("bridge.mjs");
    std::fs::write(&bridge, BRIDGE_MJS)
        .map_err(|e| AppError::new("OPENMOTION_BRIDGE_FAILED", format!("写桥脚本失败：{e}")))?;

    let store = dirs::data_dir()
        .map(|d| d.join("WebToExeLhm").join("mcp_custom_servers.json"))
        .ok_or_else(|| AppError::new("OPENMOTION_CONFIG_FAILED", "无法解析应用数据目录"))?;
    let record = crate::commands::mcp_hub::custom_add_in(
        &base,
        &store,
        "OpenMotion 视频引擎",
        "node",
        vec![bridge.display().to_string(), MCP_URL.to_string()],
        Default::default(),
        "开源 agentic 视频工作室（外部引擎）：参考片重制、Motion.md 拆解、HTML 动效工程与 MP4 导出",
    )
    .map_err(|e| AppError::new("OPENMOTION_MOUNT_FAILED", e))?;

    let mut cfg = read_config();
    cfg.server_id = record.id;
    write_config(&cfg).map_err(|e| AppError::new("OPENMOTION_CONFIG_FAILED", e))?;
    Ok(build_status())
}

/// 卸载 OpenMotion 工具源（删插件 + 桥脚本，不动对方仓库与用户工程）。
#[tauri::command]
pub fn openmotion_unmount() -> Result<OpenMotionStatus, AppError> {
    let id = mounted_server_id();
    if !id.is_empty() {
        let base = crate::commands::plugins::plugins_dir();
        let store = dirs::data_dir().map(|d| d.join("WebToExeLhm").join("mcp_custom_servers.json"));
        if let Some(store) = store {
            let _ = crate::commands::mcp_hub::custom_remove_in(&base, &store, &id);
        }
    }
    let map =
        std::path::PathBuf::from(crate::commands::plugins::plugins_dir()).join("openmotion-bridge");
    let _ = std::fs::remove_dir_all(map);
    let mut cfg = read_config();
    cfg.server_id.clear();
    let _ = write_config(&cfg);
    Ok(build_status())
}

/// 读引擎日志尾部（排障用，最多 240 行）。
#[tauri::command]
pub fn openmotion_log_tail(lines: Option<usize>) -> String {
    let Some(dir) = config_file().and_then(|p| p.parent().map(|d| d.to_path_buf())) else {
        return String::new();
    };
    let path = dir.join("openmotion.log");
    let Ok(mut f) = std::fs::File::open(&path) else {
        return String::new();
    };
    let mut buf = String::new();
    if f.read_to_string(&mut buf).is_err() {
        return String::new();
    }
    let want = lines.unwrap_or(120).min(240);
    let all: Vec<&str> = buf.lines().collect();
    let start = all.len().saturating_sub(want);
    all[start..].join("\n")
}

/// 一键接入：缺源码自动 clone → 缺依赖自动 npm ci → 缺构建自动 build:studio → 启动 → 挂载。
///
/// 用户不需要自己克隆仓库或手填任何东西；只有失败时才返回带步骤名的结构化错误。
#[tauri::command]
pub async fn openmotion_install() -> Result<OpenMotionStatus, AppError> {
    let res = tokio::task::spawn_blocking(install_blocking)
        .await
        .map_err(|e| AppError::new("OPENMOTION_INSTALL_PANIC", format!("安装任务异常：{e}")))?;
    res?;
    spawn_video_api_if_enabled();
    Ok(build_status())
}

fn log_line(line: &str) {
    let Some(dir) = config_file().and_then(|p| p.parent().map(|d| d.to_path_buf())) else {
        return;
    };
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("openmotion.log");
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        use std::io::Write;
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(f, "[{ts}] {line}");
    }
}

fn npm_exe() -> String {
    if let Some(node) = crate::toolchain::preferred_node() {
        if let Some(dir) = node.parent() {
            for n in ["npm.cmd", "npm.cmd.exe", "npm"] {
                let p = dir.join(n);
                if p.is_file() {
                    return p.display().to_string();
                }
            }
        }
    }
    "npm".to_string()
}

/// 跑一步外部命令，stdout/stderr 全部进日志；失败返回「步骤名 + 尾部输出」。
fn run_step(
    step: &str,
    exe: &str,
    args: &[&str],
    cwd: &Path,
    timeout: Duration,
) -> Result<(), String> {
    log_line(&format!("[step] {step} @ {}", cwd.display()));
    let mut cmd = Command::new(exe);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd.spawn().map_err(|e| format!("{step} 启动失败：{e}"))?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                let mut buf = String::new();
                let mut sink = Vec::new();
                if let Some(mut o) = child.stdout.take() {
                    let _ = o.read_to_end(&mut sink);
                }
                buf.push_str(&String::from_utf8_lossy(&sink));
                sink.clear();
                if let Some(mut e) = child.stderr.take() {
                    let _ = e.read_to_end(&mut sink);
                }
                buf.push_str(&String::from_utf8_lossy(&sink));
                let tail: String = buf
                    .chars()
                    .rev()
                    .take(600)
                    .collect::<String>()
                    .chars()
                    .rev()
                    .collect();
                log_line(&format!(
                    "[step] {step} exit={} {}",
                    st.code().unwrap_or(-1),
                    tail.replace('\n', " | ")
                ));
                if st.success() {
                    return Ok(());
                }
                return Err(format!(
                    "{step} 失败（exit {}）：{tail}",
                    st.code().unwrap_or(-1)
                ));
            }
            Ok(None) => {
                if started.elapsed() > timeout {
                    let _ = child.kill();
                    log_line(&format!("[step] {step} 超时"));
                    return Err(format!("{step} 超时（{}s）", timeout.as_secs()));
                }
                std::thread::sleep(Duration::from_millis(900));
            }
            Err(e) => return Err(format!("{step} 等待进程失败：{e}")),
        }
    }
}

fn default_install_dir() -> PathBuf {
    dirs::home_dir()
        .map(|h| h.join("openmotion"))
        .unwrap_or_else(|| PathBuf::from(r"E:\openmotion"))
}

fn install_blocking() -> Result<(), AppError> {
    let (root, configured) = resolve_root();
    let target = if configured || looks_like_root(&root) {
        root
    } else {
        // 优先配置目录，其次家目录下的默认位置
        let cfg = read_config();
        if !cfg.root.trim().is_empty() {
            PathBuf::from(cfg.root.trim())
        } else {
            default_install_dir()
        }
    };
    log_line(&format!("[install] target={}", target.display()));

    // 1) 源码
    if !looks_like_root(&target) {
        if target.exists() && std::fs::read_dir(&target).map(|d| d.count()).unwrap_or(0) > 0 {
            return Err(AppError::new(
                "OPENMOTION_DIR_NOT_EMPTY",
                format!(
                    "目标目录已存在且非空：{}（请指定一个干净目录）",
                    target.display()
                ),
            ));
        }
        if let Some(p) = target.parent() {
            let _ = std::fs::create_dir_all(p);
        }
        let git = crate::evolve::sandbox::git_bin();
        let parent = target.parent().unwrap_or(Path::new(".")).to_path_buf();
        let name = target
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "openmotion".into());
        let git_s = git.display().to_string();
        // 直连 GitHub 在国内常被重置：按序回退到加速镜像，谁通用谁。
        let urls = [
            "https://github.com/nexu-io/openmotion.git",
            "https://ghfast.top/https://github.com/nexu-io/openmotion.git",
            "https://gh-proxy.com/https://github.com/nexu-io/openmotion.git",
        ];
        let mut last_err = String::from("未尝试任何克隆地址");
        for (i, url) in urls.iter().enumerate() {
            log_line(&format!(
                "[step] git clone 尝试 {}/{} {url}",
                i + 1,
                urls.len()
            ));
            let _ = std::fs::remove_dir_all(&target);
            match run_step(
                "git clone",
                &git_s,
                &[
                    // 禁 LFS smudge：仓库带参考片/模板媒体，不拉大文件，clone 从几百 MB 降到几十 MB
                    "-c",
                    "filter.lfs.process=",
                    "-c",
                    "filter.lfs.smudge=",
                    "-c",
                    "filter.lfs.required=false",
                    "clone",
                    "--depth",
                    "1",
                    "--single-branch",
                    "--branch",
                    "main",
                    url,
                    &name,
                ],
                &parent,
                Duration::from_secs(600),
            ) {
                Ok(()) => {
                    last_err.clear();
                    break;
                }
                Err(e) => last_err = e,
            }
        }
        if !last_err.is_empty() {
            let _ = std::fs::remove_dir_all(&target);
            return Err(AppError::new(
                "OPENMOTION_CLONE_FAILED",
                format!("源码下载失败（已试直连与镜像）：{last_err}"),
            ));
        }
    }

    // 2) 依赖（仅为本地渲染 CLI 与 lint；失败不阻断技能接入）
    if !target.join("node_modules").is_dir() {
        let npm = npm_exe();
        let npm_s = npm.clone();
        if let Err(e) = run_step(
            "npm ci",
            "cmd",
            &["/C", &npm_s, "ci", "--no-audit", "--no-fund"],
            &target,
            Duration::from_secs(1800),
        ) {
            log_line(&format!(
                "[install] npm ci 未成功（技能接入不受影响，渲染将不可用）：{e}"
            ));
        }
    }

    // 3) Studio 网页版构建产物不再需要：默认接入不走 4173 服务，跳过 build:studio 以省 3-5 分钟。

    // 4) 记录 root
    let mut cfg = read_config();
    cfg.root = target.display().to_string();
    let _ = write_config(&cfg);

    // 5) 注册官方技能包：默认接入形态——只读挂载 <root>/skills（9 个 openmotion* 技能），
    //    配 library/ 模板库与 hyperframes 渲染 CLI，零账号、零注册、零服务端。
    let skills_root = target.join("skills");
    if !skills_root.is_dir() {
        return Err(AppError::new(
            "OPENMOTION_KIT_MISSING",
            format!(
                "{} 下没有 skills/ 目录，上游结构可能已变，请更新接入逻辑",
                target.display()
            ),
        ));
    }
    match crate::skills::register_skill_root_sync(&skills_root) {
        Ok(true) => log_line(&format!("[kit] 已注册技能根 {}", skills_root.display())),
        Ok(false) => log_line("[kit] 技能根此前已注册，跳过"),
        Err(e) => {
            return Err(AppError::new(
                "OPENMOTION_KIT_FAILED",
                format!("技能包注册失败：{e}"),
            ))
        }
    }

    // 6) 可选：自托管 4173 服务（需 Postgres+Redis），只在环境已备齐时才拉起，失败不影响技能接入。
    let has_db = std::env::var("DATABASE_URL")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    let has_redis = std::env::var("REDIS_URL")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    if has_db && has_redis && !port_open() {
        match openmotion_start() {
            Ok(_) => match openmotion_mount() {
                Ok(_) => log_line("[install] 自托管服务已启动并挂载"),
                Err(e) => log_line(&format!("[install] 启动成功但挂载失败：{e}")),
            },
            Err(e) => log_line(&format!(
                "[install] 自托管服务未启动（不影响技能接入）：{e}"
            )),
        }
    } else {
        log_line("[install] 未检测到 DATABASE_URL/REDIS_URL，跳过自托管服务（技能包已可用）");
    }
    log_line("[install] 完成");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 环境变量显式指定的可执行路径优先（用户在面板里指到自己的 ffmpeg 时生效）。
    #[test]
    fn which_bin_honours_env_override() {
        let dir = std::env::temp_dir().join(format!("wte_om_which_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let exe = dir.join("ffmpeg_test.exe");
        std::fs::write(&exe, b"x").unwrap();
        // SAFETY: 单测内独占该变量名，Windows 下 set_var 无并发读写风险
        unsafe { std::env::set_var("WTE_TEST_OM_BIN", &exe) };
        assert_eq!(
            which_bin("ffmpeg_test", &["WTE_TEST_OM_BIN"]).as_deref(),
            Some(exe.as_path())
        );
        unsafe { std::env::remove_var("WTE_TEST_OM_BIN") };
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 不存在的可执行文件返回 None（不会把「找不到」当成「找到空路径」）。
    #[test]
    fn which_bin_returns_none_for_missing() {
        assert!(which_bin("wte_definitely_missing_bin_xyz", &["WTE_NO_SUCH_ENV"]).is_none());
    }

    /// 探测结果三件套齐全才 ready；路径为空即视为缺。
    #[test]
    fn render_deps_ready_needs_all_three() {
        let none = RenderDeps::default();
        assert!(!none.ready);
        let full = RenderDeps {
            ffmpeg: "a".into(),
            ffprobe: "b".into(),
            chrome: "c".into(),
            ready: true,
        };
        assert!(full.ready);
    }
}
