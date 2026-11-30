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
use serde_json::json;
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
    pub service_up: bool,
    pub running: bool,
    pub mounted: bool,
    pub server_id: String,
    pub mcp_url: String,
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
    p.join("package.json").is_file() && p.join("src").join("entrypoints").join("api.ts").is_file()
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
    matches!(TcpStream::connect_timeout(&addr, Duration::from_millis(600)), Ok(_))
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
        let Ok(text) = std::fs::read_to_string(&name) else { continue };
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

fn build_status() -> OpenMotionStatus {
    let (root, configured) = resolve_root();
    let valid = looks_like_root(&root);
    let (node_path, node_version, node_ok, node_found) = node_version();
    let deps_installed = valid && root.join("node_modules").is_dir();
    let service_up = port_open();
    let cfg = read_config();
    let running = cfg.pid > 0 && service_up;
    let server_id = mounted_server_id();
    let mounted = !server_id.is_empty();

    let hint = if !valid {
        "未找到 OpenMotion 源码目录：请 git clone https://github.com/nexu-io/openmotion 后在此处指定路径（或设 OPENMOTION_ROOT）".to_string()
    } else if !node_found {
        "未检测到 Node.js：请在工具链页安装托管 Node".to_string()
    } else if !node_ok {
        format!("Node {node_version} 低于 OpenMotion 要求（>=22.18），请升级托管 Node")
    } else if !deps_installed {
        format!("依赖未安装：在 {} 执行 npm ci（首次较重，需联网）", root.display())
    } else if !service_up {
        "依赖已就绪，点「启动引擎」拉起本地服务（约 10-30 秒）".to_string()
    } else if !mounted {
        "服务在线，点「挂载为工具」把 openmotion_* 工具注册进主脑工具池".to_string()
    } else {
        "已接入：主脑可直接调用 openmotion_* 工具".to_string()
    };

    OpenMotionStatus {
        root: root.display().to_string(),
        configured,
        valid,
        node_path,
        node_version,
        node_ok: node_ok || !node_found,
        deps_installed,
        service_up,
        running,
        mounted,
        server_id,
        mcp_url: MCP_URL.to_string(),
        hint,
    }
}

/// 探测引擎状态（不启动任何进程，毫秒级）。
#[tauri::command]
pub fn openmotion_status() -> OpenMotionStatus {
    build_status()
}

/// 指定 OpenMotion 源码目录。
#[tauri::command]
pub fn openmotion_set_root(root: String) -> Result<OpenMotionStatus, AppError> {
    let p = PathBuf::from(root.trim());
    if !looks_like_root(&p) {
        return Err(AppError::new(
            "OPENMOTION_ROOT_INVALID",
            "该目录不像 OpenMotion 源码根（需包含 package.json 与 src/entrypoints/api.ts）",
        ));
    }
    let mut cfg = read_config();
    cfg.root = p.display().to_string();
    write_config(&cfg).map_err(|e| AppError::new("OPENMOTION_CONFIG_FAILED", e))?;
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
        return Err(AppError::new("OPENMOTION_ROOT_MISSING", "请先指定 OpenMotion 源码目录"));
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
    let err_log = log.try_clone().map_err(|e| AppError::new("OPENMOTION_LOG_FAILED", e.to_string()))?;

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
        vec![
            bridge.display().to_string(),
            MCP_URL.to_string(),
        ],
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
    let map = std::path::PathBuf::from(crate::commands::plugins::plugins_dir()).join("openmotion-bridge");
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

#[allow(dead_code)]
fn _json_shape() -> serde_json::Value {
    json!({ "port": PORT })
}
