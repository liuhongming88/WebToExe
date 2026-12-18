//! 插件运行时调用 —— JSON-RPC 2.0 over stdio（契约 §4）。
//!
//! 每次 `call_plugin_method` 拉起一个**新进程**：
//!   spawn → handshake(5s) → 方法调用 → 杀掉进程。
//! 每次调用都得到干净进程，无残留状态、无僵尸进程。
//!
//! 协议要点（docs/plugin-contract.md §4）：
//!   - NDJSON 单行帧（`\n` 结尾的 UTF-8 JSON），stdin=请求、stdout=响应、stderr=日志；
//!   - 插件启动后必须先回 `handshake`，5s 无响应视为 load_failed；
//!   - 流式方法（如 `chatStream`）：增量帧 `params.delta` → 转发 `plugin://stream`，
//!     终态帧 `params.done:true` 或 `error` 结束本次调用；
//!   - 非流式方法：单帧 `result`；
//!   - 同插件同一时刻仅一个请求（并发第二个直接 `PLUGIN_BUSY`）；
//!   - 增量间隔 >30s 或总时长 >600s → kill 进程 + `PLUGIN_RPC_TIMEOUT`；
//!   - 进程崩溃（stdout 提前 EOF 未回终态）→ `PLUGIN_RPC_INTERNAL`（crashed）。
//!
//! 安全红线：entry 必须是落在插件目录内的相对路径；stderr 只收集、绝不进协议；
//! 每次调用成功/失败都会释放 busy 标记（RAII），不会卡死后续调用。

use crate::error::AppError;
use crate::security::gate;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::{BufRead, BufReader, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

// ---------------------------------------------------------------------------
// 常量与默认时序
// ---------------------------------------------------------------------------

/// 握手超时（契约 §4.2：5s 无响应 → load_failed）。
pub const DEFAULT_HANDSHAKE: Duration = Duration::from_secs(5);
/// 流式增量帧间隔上限（契约 §4.6：>30s → PLUGIN_RPC_TIMEOUT）。
pub const DEFAULT_INCREMENT: Duration = Duration::from_secs(30);
/// 单次调用总时长上限（契约 §4.6：超过上限 → PLUGIN_RPC_TIMEOUT）。
pub const DEFAULT_TOTAL: Duration = Duration::from_secs(600);
/// 插件沙盒看门狗：单次方法调用硬超时（请求：>30s → kill + PLUGIN_RESOURCE_EXCEEDED）。
pub const DEFAULT_WATCHDOG_TIMEOUT: Duration = Duration::from_secs(30);
/// 插件沙盒看门狗：子进程内存硬上限（请求：>200MB → kill + PLUGIN_RESOURCE_EXCEEDED）。
pub const DEFAULT_MEMORY_LIMIT_BYTES: u64 = 200 * 1024 * 1024;
/// 看门狗轮询间隔（检测时长/内存的节拍）。
pub const DEFAULT_POLL_INTERVAL: Duration = Duration::from_millis(100);
/// stderr 收集上限（只作为错误信息，不参与协议）。
const MAX_STDERR: usize = 64 * 1024;
/// Windows 下隐藏子进程控制台窗口（不弹黑框）。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 看门狗配置（默认值面向生产；测试注入短超时以便快速验证）。
#[derive(Debug, Clone, Copy)]
pub struct WatchdogConfig {
    /// 单次方法调用硬超时（默认 30s）。
    pub timeout: Duration,
    /// 子进程工作集内存上限（默认 200MB）。
    pub memory_limit_bytes: u64,
    /// 检测轮询间隔（默认 100ms）。
    pub poll_interval: Duration,
}

impl Default for WatchdogConfig {
    fn default() -> Self {
        Self {
            timeout: DEFAULT_WATCHDOG_TIMEOUT,
            memory_limit_bytes: DEFAULT_MEMORY_LIMIT_BYTES,
            poll_interval: DEFAULT_POLL_INTERVAL,
        }
    }
}

/// 时序配置（默认值面向生产；测试注入短超时以便快速验证）。
#[derive(Debug, Clone, Copy)]
pub struct RpcTimings {
    pub handshake: Duration,
    pub increment: Duration,
    pub total: Duration,
    /// 插件沙盒看门狗（超时 / 内存熔断）。
    pub watchdog: WatchdogConfig,
}

impl Default for RpcTimings {
    fn default() -> Self {
        Self {
            handshake: DEFAULT_HANDSHAKE,
            increment: DEFAULT_INCREMENT,
            total: DEFAULT_TOTAL,
            watchdog: WatchdogConfig::default(),
        }
    }
}

// ---------------------------------------------------------------------------
// IPC 数据类型（契约 §3.2 / §3.3）
// ---------------------------------------------------------------------------

/// call_plugin_method 参数（前端 camelCase）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallPluginParams {
    pub plugin_id: String,
    pub method: String,
    /// 透传给插件的参数，宿主不解释。
    pub params: Value,
    /// 可选 JSON-RPC id（缺省由宿主生成）。
    #[serde(default)]
    pub id: Option<u64>,
    /// 可选流式回调事件名（缺省用 `plugin://stream`）。
    #[serde(default)]
    pub stream_event: Option<String>,
}

/// 插件侧错误（稳定错误码）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginRpcError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// call_plugin_method 返回（契约 §3.2）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallPluginResult {
    pub plugin_id: String,
    /// 回填请求 id。
    pub id: u64,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<PluginRpcError>,
}

impl CallPluginResult {
    fn ok(plugin_id: &str, id: u64, result: Option<Value>) -> Self {
        Self {
            plugin_id: plugin_id.to_string(),
            id,
            ok: true,
            result,
            error: None,
        }
    }
    fn err(plugin_id: &str, id: u64, code: &str, message: impl Into<String>, detail: Option<String>) -> Self {
        Self {
            plugin_id: plugin_id.to_string(),
            id,
            ok: false,
            result: None,
            error: Some(PluginRpcError {
                code: code.to_string(),
                message: message.into(),
                detail,
            }),
        }
    }
}

// ---------------------------------------------------------------------------
// 并发闸门：同插件同一时刻仅一个请求（契约 §4.6）
// ---------------------------------------------------------------------------

static BUSY: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn busy() -> &'static Mutex<HashSet<String>> {
    BUSY.get_or_init(|| Mutex::new(HashSet::new()))
}

/// RAII：调用结束（含 panic）自动释放 busy 标记。
#[derive(Debug)]
struct BusyGuard {
    plugin_id: String,
    armed: bool,
}

impl BusyGuard {
    fn acquire(plugin_id: &str) -> Result<Self, AppError> {
        let mut g = busy().lock().unwrap_or_else(|e| e.into_inner());
        if g.contains(plugin_id) {
            return Err(AppError::new(
                "PLUGIN_BUSY",
                format!("插件 {plugin_id} 正在处理其他请求，拒绝并发调用"),
            ));
        }
        g.insert(plugin_id.to_string());
        Ok(Self {
            plugin_id: plugin_id.to_string(),
            armed: true,
        })
    }
}

impl Drop for BusyGuard {
    fn drop(&mut self) {
        if self.armed {
            busy().lock().unwrap_or_else(|e| e.into_inner()).remove(&self.plugin_id);
        }
    }
}

// ---------------------------------------------------------------------------
// 纯函数：NDJSON 帧构造 / 解析 / 错误码映射 / 启动命令
// ---------------------------------------------------------------------------

static REQ_ID: AtomicU64 = AtomicU64::new(100);

/// 生成全局递增 JSON-RPC 请求 id。
pub fn next_rpc_id() -> u64 {
    REQ_ID.fetch_add(1, Ordering::Relaxed)
}

/// 构造一条 NDJSON 请求（单行 `\n` 结尾）。
pub fn build_rpc_request(id: u64, method: &str, params: &Value) -> String {
    let mut s = serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    }))
    .unwrap_or_else(|_| "{}".to_string());
    s.push('\n');
    s
}

/// 解析后的响应帧分类。
#[derive(Debug, Clone, PartialEq)]
pub enum RpcFrame {
    /// 流式增量：`params.delta`
    Delta { id: u64, delta: String },
    /// 流式终态：`params.done == true`
    Done { id: u64, result: Option<Value> },
    /// 非流式成功：顶层 `result`
    Result { id: u64, result: Value },
    /// 错误：顶层 `error`（JSON-RPC 标准码，负值）
    Error {
        id: u64,
        code: i32,
        message: String,
        data: Option<Value>,
    },
    /// 畸形帧（无法解析 / 缺 id），调用方应跳过并继续。
    Malformed(String),
}

/// 解析一行 stdout 为 RpcFrame。
///
/// 规则（契约 §4.3/§4.4）：
/// - 有 `params.delta`（非终态）→ Delta；
/// - `params.done == true` → Done；
/// - 有顶层 `error` → Error；
/// - 有顶层 `result` → Result；
/// - 其余 → Malformed。
pub fn parse_rpc_frame(line: &str) -> RpcFrame {
    let v: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(e) => return RpcFrame::Malformed(format!("JSON 解析失败: {e}")),
    };
    let Some(id) = v.get("id").and_then(|x| x.as_u64()) else {
        return RpcFrame::Malformed("缺少 id".to_string());
    };
    // 顶层 error
    if let Some(err) = v.get("error") {
        let code = err
            .get("code")
            .and_then(|x| x.as_i64())
            .map(|x| x as i32)
            .unwrap_or(-32603);
        let message = err
            .get("message")
            .and_then(|x| x.as_str())
            .unwrap_or("插件内部错误")
            .to_string();
        let data = err.get("data").cloned();
        return RpcFrame::Error {
            id,
            code,
            message,
            data,
        };
    }
    // 流式帧（有 params 对象）
    if let Some(params) = v.get("params").and_then(|x| x.as_object()) {
        // 终态：done == true
        if params.get("done").and_then(|x| x.as_bool()) == Some(true) {
            let result = params.get("result").cloned();
            return RpcFrame::Done { id, result };
        }
        // 增量：delta 字符串
        if let Some(delta) = params.get("delta").and_then(|x| x.as_str()) {
            return RpcFrame::Delta {
                id,
                delta: delta.to_string(),
            };
        }
    }
    // 非流式成功：顶层 result
    if let Some(result) = v.get("result") {
        return RpcFrame::Result {
            id,
            result: result.clone(),
        };
    }
    RpcFrame::Malformed("无法识别的响应帧".to_string())
}

/// 从 handshake 响应里提取插件声明的 `methods` 数组（字符串列表）。
///
/// 契约预检（阶段 A1）依赖它判定插件是否裸暴露键鼠动作；提取失败返回空列表
/// （保守放行——无 methods 声明即无键鼠入口，交给后续具体调用时再拦截）。
pub fn extract_methods(result: &Value) -> Vec<String> {
    result
        .get("methods")
        .and_then(|m| m.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default()
}

/// JSON-RPC 错误码 → PLUGIN_* 错误码（契约 §3.5）。
pub fn map_rpc_error(code: i32, _message: &str) -> String {
    match code {
        -32601 => "PLUGIN_RPC_METHOD_NOT_FOUND".to_string(),
        -32600 | -32700 | -32602 => "PLUGIN_RPC_PARSE".to_string(),
        -32603 => "PLUGIN_RPC_INTERNAL".to_string(),
        _ => {
            // 非标准负值（如 -32000 上游超时）透传为内部错误，message 保留。
            if code < 0 {
                "PLUGIN_RPC_INTERNAL".to_string()
            } else {
                // 正值为插件自定义错误码：统一走 INTERNAL，保留 message。
                "PLUGIN_RPC_INTERNAL".to_string()
            }
        }
    }
}

/// 统一安全工作目录：`%APPDATA%/WebToExeLhm/work`。
///
/// 子进程绝不继承父进程的 cwd——发行版可能被从已断开的映射网络盘启动，
/// 此时 CreateProcess 会直接弹「找不到网络路径」的系统错误框。所有 npx/node
/// 相关拉起都显式落到这个绝对本地目录。
pub fn safe_workdir() -> PathBuf {
    let dir = crate::toolchain::manager::app_data_root().join("work");
    let _ = std::fs::create_dir_all(&dir);
    if dir.is_dir() {
        dir
    } else {
        std::env::temp_dir()
    }
}

/// 解析 `npx` 的绝对路径（优先级：显式环境变量 → 托管绿色 Node → 常见安装目录 → PATH）。
///
/// PATH 扫描会跳过 UNC 与不存在/已断开的网络盘目录，避免 Windows 在
/// CreateProcess 搜索 PATH 时撞上坏路径弹系统错误框。
pub fn resolve_npx() -> Option<PathBuf> {
    let candidates = ["npx.cmd", "npx.exe", "npx"];
    let probe = |dir: &Path| -> Option<PathBuf> {
        for name in candidates {
            let p = dir.join(name);
            if p.is_file() {
                return Some(p);
            }
        }
        None
    };

    // ① 用户/构建显式指定
    if let Ok(raw) = std::env::var("WTE_NPX") {
        let p = PathBuf::from(raw.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    // ② 平台托管的绿色 Node（npx.cmd 与 node.exe 同目录）
    if let Some(node) = crate::toolchain::preferred_node() {
        if let Some(dir) = node.parent() {
            if let Some(p) = probe(dir) {
                return Some(p);
            }
        }
    }
    // ③ 托管运行时目录（未登记但已解压的情况）
    let root = crate::toolchain::manager::app_data_root();
    for rel in ["runtimes/node-v22.14.0", "runtimes/node"] {
        if let Some(p) = probe(&root.join(rel)) {
            return Some(p);
        }
    }
    // ④ 系统 PATH：只认真实存在的本地目录
    if let Ok(path) = std::env::var("PATH") {
        for raw in path.split(if cfg!(windows) { ';' } else { ':' }) {
            let d = raw.trim();
            if d.is_empty() || d.starts_with("\\\\") {
                continue; // UNC 网络路径：跳过
            }
            let dir = Path::new(d);
            if !dir.is_dir() {
                continue; // 已断开/不存在的盘：跳过
            }
            if let Some(p) = probe(dir) {
                return Some(p);
            }
        }
    }
    // ⑤ 常见安装位置兜底
    for base in [
        r"C:\Program Files\nodejs",
        r"C:\Program Files (x86)\nodejs",
    ] {
        if let Some(p) = probe(Path::new(base)) {
            return Some(p);
        }
    }
    None
}

/// 清空宿主环境后只恢复运行必需项；随后重新应用本函数显式设置的 PATH/WTE_*。
/// API Key、签名私钥、代理凭据等不因“恰好存在于宿主环境”而泄漏给插件。
fn scrub_host_environment(cmd: &mut Command) {
    let explicit: Vec<(std::ffi::OsString, Option<std::ffi::OsString>)> = cmd
        .get_envs()
        .map(|(k, v)| (k.to_os_string(), v.map(|v| v.to_os_string())))
        .collect();
    cmd.env_clear();
    const SAFE: &[&str] = &[
        "PATH",
        "PATHEXT",
        "SYSTEMROOT",
        "SYSTEMDRIVE",
        "COMSPEC",
        "WINDIR",
        "OS",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "PROGRAMDATA",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "PROGRAMW6432",
        "HOME",
        "LANG",
        "LC_ALL",
        "TERM",
        "SHELL",
        "OLLAMA_BASE_URL",
        "OLLAMA_MODEL",
        "DSH_FREE_MODEL",
    ];
    for key in SAFE {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    for (key, value) in explicit {
        if let Some(value) = value {
            cmd.env(key, value);
        }
    }
}

/// Node 20-22 使用 --experimental-permission，新版本使用 --permission；以实际 --help 为准。
fn node_permission_args(
    program: &Path,
    entry: &Path,
    plugin_dir: &Path,
    p: &crate::commands::plugins::PluginPermissions,
) -> Result<Vec<std::ffi::OsString>, AppError> {
    let help = std::process::Command::new(program)
        .arg("--help")
        .output()
        .map_err(|e| AppError::new("PLUGIN_PROCESS_SPAWN", format!("探测 Node 权限模型失败：{e}")))?;
    let help = String::from_utf8_lossy(&help.stdout);
    let flag = if help.contains("--permission") {
        "--permission"
    } else if help.contains("--experimental-permission") {
        "--experimental-permission"
    } else {
        return Err(AppError::new(
            "PLUGIN_UNSUPPORTED_RUNTIME",
            "当前 Node 不支持权限模型；请使用 Node 20+，拒绝无沙箱启动",
        ));
    };
    let mut args = vec![std::ffi::OsString::from(flag)];
    let mut allow = |name: &str, path: &Path| {
        let mut value = std::ffi::OsString::from(name);
        value.push(path.as_os_str());
        args.push(value);
    };
    allow("--allow-fs-read=", entry);
    if p.fs.read {
        allow("--allow-fs-read=", Path::new("*"));
    } else if p.data.read {
        // Node 权限模型没有“目录内排除 data/”规则；声明包读取时覆盖入口依赖与 data/。
        allow("--allow-fs-read=", plugin_dir);
    }
    if p.fs.write {
        allow("--allow-fs-write=", Path::new("*"));
    } else if p.data.write {
        let data = plugin_dir.join("data");
        std::fs::create_dir_all(&data)
            .map_err(|e| AppError::new("PLUGIN_IO", format!("创建插件 data/ 失败：{e}")))?;
        allow("--allow-fs-write=", &data);
    }
    if p.spawn {
        args.push(std::ffi::OsString::from("--allow-child-process"));
    }
    Ok(args)
}

fn deno_permission_args(
    entry: &Path,
    plugin_dir: &Path,
    p: &crate::commands::plugins::PluginPermissions,
) -> Result<Vec<std::ffi::OsString>, AppError> {
    let mut args = Vec::new();
    let mut allow = |name: &str, path: &Path| {
        let mut value = std::ffi::OsString::from(name);
        value.push(path.as_os_str());
        args.push(value);
    };
    allow("--allow-read=", entry);
    if p.fs.read {
        allow("--allow-read=", Path::new("*"));
    } else if p.data.read {
        allow("--allow-read=", plugin_dir);
    }
    if p.fs.write {
        allow("--allow-write=", Path::new("*"));
    } else if p.data.write {
        let data = plugin_dir.join("data");
        std::fs::create_dir_all(&data)
            .map_err(|e| AppError::new("PLUGIN_IO", format!("创建插件 data/ 失败：{e}")))?;
        allow("--allow-write=", &data);
    }
    if p.network {
        args.push(std::ffi::OsString::from("--allow-net"));
    }
    if p.spawn {
        args.push(std::ffi::OsString::from("--allow-run"));
    }
    Ok(args)
}

/// 按 runtime 构造启动命令（entry 为插件目录内相对路径）。
///
/// - `node`/`bun`：`<runtime> <entry>`
/// - `deno`：`deno run <entry>`
/// - `exe`：直接执行 `<entry>`
/// - `none`：纯配置包，不可拉起
pub fn spawn_command(runtime: &str, entry: &Path, plugin_dir: &Path) -> Result<Command, AppError> {
    let permissions = match std::fs::read_to_string(plugin_dir.join("plugin.json")) {
        Ok(raw) => serde_json::from_str::<RuntimeManifest>(&raw)
            .map_err(|e| AppError::new("PLUGIN_JSON", format!("plugin.json 解析失败：{e}")))?
            .permissions,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Default::default(),
        Err(e) => return Err(AppError::new("PLUGIN_IO", format!("读取 plugin.json 失败：{e}"))),
    };
    crate::commands::plugins::validate_plugin_permissions(&permissions)?;
    let entry_str = entry
        .to_str()
        .ok_or_else(|| AppError::new("PLUGIN_ENTRY_MISSING", "入口路径含非 UTF-8 字符"))?;
    let mut cmd = match runtime {
        "node" => {
            // 平台优先用自己部署的托管 Node（绿色包，绝对路径 + 注入 bin 到局部 PATH，
            // 供插件内部 spawn('node') / npm 解析）；未安装则回退系统 PATH 的 node。
            // 同时下发 WTE_NPX（绝对 npx 路径）与 WTE_SAFE_CWD，适配器据此避免
            // 依赖 PATH 搜索和继承坏 cwd（否则 Windows 会弹「找不到网络路径」系统框）。
            let safe = safe_workdir();
            let npx = resolve_npx();
            let managed = crate::toolchain::preferred_node();
            let mut c = match managed.as_ref() {
                Some(m) => Command::new(m),
                None => Command::new("node"),
            };
            // PATH 前置 Node 所在目录：插件内部 spawn('node')/npm 能命中本地真实路径。
            let bin_dir = managed
                .as_ref()
                .and_then(|m| m.parent())
                .or_else(|| npx.as_ref().and_then(|p| p.parent()));
            if let Some(dir) = bin_dir {
                let mut parts: Vec<String> = vec![dir.display().to_string()];
                if let Ok(existing) = std::env::var("PATH") {
                    parts.push(existing);
                }
                let sep = if cfg!(windows) { ";" } else { ":" };
                c.env("PATH", parts.join(sep));
            }
            let permission_args = node_permission_args(
                managed.as_deref().unwrap_or_else(|| Path::new("node")),
                entry,
                plugin_dir,
                &permissions,
            )?;
            c.args(permission_args).arg(entry_str);
            c.env("WTE_SAFE_CWD", safe.display().to_string()).env(
                "WTE_NPX",
                npx.as_ref()
                    .map(|p| p.display().to_string())
                    .unwrap_or_else(|| "npx".to_string()),
            );
            c
        }
        "deno" => {
            let mut c = Command::new("deno");
            c.arg("run")
                .args(deno_permission_args(entry, plugin_dir, &permissions)?)
                .arg(entry_str);
            c
        }
        "bun" => {
            let mut c = Command::new("bun");
            c.arg(entry_str);
            c
        }
        "exe" => Command::new(entry_str),
        "none" => {
            return Err(AppError::new(
                "PLUGIN_UNSUPPORTED_RUNTIME",
                "runtime=none（纯配置包）不可执行方法调用",
            ));
        }
        "builtin" => {
            return Err(AppError::new(
                "PLUGIN_UNSUPPORTED_RUNTIME",
                "runtime=builtin（宿主内置插件）由宿主分支执行，不拉起子进程",
            ));
        }
        other => {
            return Err(AppError::new(
                "PLUGIN_UNSUPPORTED_RUNTIME",
                format!("不支持的 runtime：{other}（仅 node/deno/bun/exe/none）"),
            ));
        }
    };
    scrub_host_environment(&mut cmd);
    // 工作目录必须是真实存在的本地绝对路径：插件目录被清理/位于已断开的网络盘时，
    // 退回 %APPDATA%/WebToExeLhm/work，绝不让 Windows 自己猜（会弹「找不到网络路径」）。
    let cwd = if plugin_dir.is_dir() {
        plugin_dir.to_path_buf()
    } else {
        safe_workdir()
    };
    cmd.current_dir(&cwd).env("WTE_SAFE_CWD", cwd.display().to_string());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    // provider-dsh-free：注入网关环境变量（V6.2.0 网关原生化后不再读 gateway.json；
    // V6.3 安全加固：apiKey 用网关启动自签发的动态 token，不再写死 sk-free，
    // 插件进程经此拿到与网关强校验一致的凭据）。
    if plugin_dir.file_name().and_then(|n| n.to_str()) == Some("provider-dsh-free")
        && permissions.network
    {
        cmd.env("DSH_FREE_BASE_URL", crate::commands::plugins::GATEWAY_DEFAULT_BASE);
        cmd.env("DSH_FREE_API_KEY", crate::gateway::gateway_token());
    }
    // V8.0 Agent Reach：API / MCP 插件的密钥经 DPAPI 解密后仅注入本进程环境变量
    // （进程内存态），绝不落盘、绝不写日志；适配器从 WTE_PLUGIN_SECRET 读取。
    if let Some(meta) = std::fs::read_to_string(plugin_dir.join("plugin.json")).ok() {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&meta) {
            let api_kind = v.get("apiKind").and_then(|k| k.as_str()).unwrap_or("rest");
            let secret_allowed = match api_kind {
                "mcp" => permissions.spawn,
                "connector" => permissions.network || permissions.spawn,
                _ => permissions.network,
            };
            if v.get("type").and_then(|t| t.as_str()) == Some("api") && secret_allowed {
                if let Some(pid) = v.get("id").and_then(|i| i.as_str()) {
                    if let Some(key) = crate::commands::plugins::secret_load(pid) {
                        cmd.env("WTE_PLUGIN_SECRET", key);
                    }
                }
            }
            // V9.1 连接器：GitHub 动作需要 git，优先下发宿主内置运行时绝对路径
            // （找不到时适配器回退 PATH 上的 git，并如实报错）。
            if v.get("connectorKind").is_some() && permissions.spawn {
                if let Some(git) = crate::commands::connectors::git_exe() {
                    cmd.env("WTE_GIT", git.display().to_string());
                }
            }
        }
    }
    Ok(cmd)
}

/// entry 相对路径安全校验：无 `..` / 根 / 盘符组件（契约 §2.3 禁止穿越）。
pub fn validate_entry_rel(entry: &str) -> Result<(), AppError> {
    let p = Path::new(entry);
    let bad = p.components().any(|c| {
        matches!(
            c,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    });
    if bad {
        return Err(AppError::new(
            "PLUGIN_MANIFEST_INVALID",
            format!("entry 非法（禁止 .. / 绝对路径 / 盘符）：{entry}"),
        ));
    }
    if p.as_os_str().is_empty() {
        return Err(AppError::new("PLUGIN_ENTRY_MISSING", "entry 为空"));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 事件推送（plugin://status_changed / plugin://stream）
// ---------------------------------------------------------------------------

/// 事件总线抽象：生产路径由 `AppHandle`（tauri Emitter）承担，
/// 测试注入捕获型 sink 验证流式事件真实到达事件总线（UI 冒烟）。
pub trait PluginEventSink: Send + Sync {
    fn emit_event(&self, event: &str, payload: Value);
}

/// 生产实现：AppHandle 直接把事件交给 tauri 事件系统。
impl PluginEventSink for AppHandle {
    fn emit_event(&self, event: &str, payload: Value) {
        let _ = self.emit(event, payload);
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn emit_status(app: Option<&dyn PluginEventSink>, plugin_id: &str, status: &str, detail: Option<String>) {
    if let Some(a) = app {
        a.emit_event(
            "plugin://status_changed",
            json!({
                "pluginId": plugin_id,
                "status": status,
                "detail": detail,
                "ts": now_ms(),
            }),
        );
    }
}

fn emit_stream(app: Option<&dyn PluginEventSink>, ev: &str, plugin_id: &str, id: u64, payload: Value) {
    if let Some(a) = app {
        let mut obj = match payload.as_object() {
            Some(o) => o.clone(),
            None => serde_json::Map::new(),
        };
        obj.insert("pluginId".into(), json!(plugin_id));
        obj.insert("id".into(), json!(id));
        obj.insert("ts".into(), json!(now_ms()));
        a.emit_event(ev, Value::Object(obj));
    }
}

// ---------------------------------------------------------------------------
// 插件沙盒看门狗：超时 30s → kill + PLUGIN_RPC_TIMEOUT；内存 200MB → kill + PLUGIN_RESOURCE_EXCEEDED
// ---------------------------------------------------------------------------

/// 看门狗触发原因（决定错误详情文案）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchdogCause {
    /// 方法调用超过 timeout（默认 30s）。
    Timeout { limit_secs: u64 },
    /// 子进程内存超过 memory_limit_bytes（默认 200MB）。
    MemoryExceeded { bytes: u64 },
}

impl WatchdogCause {
    /// 归一化为 AppError（契约 §沙盒熔断）：
    ///   - `Timeout`（30s 硬超时，插件未按时响应）→ `PLUGIN_RPC_TIMEOUT`；
    ///   - `MemoryExceeded`（200MB 内存熔断，资源失控）→ `PLUGIN_RESOURCE_EXCEEDED`。
    pub fn to_error(&self, method: &str) -> AppError {
        match self {
            WatchdogCause::Timeout { limit_secs } => AppError::new(
                "PLUGIN_RPC_TIMEOUT",
                format!(
                    "插件方法 {method} 执行超过 {limit_secs}s 看门狗时限，已终止（防资源失控）"
                ),
            ),
            WatchdogCause::MemoryExceeded { bytes } => AppError::new(
                "PLUGIN_RESOURCE_EXCEEDED",
                format!(
                    "插件方法 {method} 内存超限（{:.1} MB > 上限），已终止（防内存熔断）",
                    *bytes as f64 / (1024.0 * 1024.0)
                ),
            ),
        }
    }
}

/// 看门狗事件（经 channel 通知主线程；主线程收到即 kill）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchdogEvent {
    /// 触发熔断。
    Tripped(WatchdogCause),
    /// 被监控进程已退出（看门狗提前结束，避免继续空转）。
    Exited,
}

/// 读取子进程当前工作集内存（字节）。
///
/// 跨平台：
///   - Windows：`OpenProcess` + `GetProcessMemoryInfo`（WorkingSetSize）；
///   - Linux：`/proc/<pid>/status` 的 `VmRSS`；
///   - 其它平台：返回 None（保守不熔断，仅超时看门狗生效）。
#[cfg(windows)]
fn process_memory_bytes(pid: u32) -> Option<u64> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_VM_READ,
    };
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut pmc: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
        let ok = GetProcessMemoryInfo(
            handle,
            &mut pmc,
            std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
        );
        CloseHandle(handle);
        if ok != 0 {
            Some(pmc.WorkingSetSize as u64)
        } else {
            None
        }
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn process_memory_bytes(pid: u32) -> Option<u64> {
    // Linux：/proc/<pid>/status → VmRSS: <kB>
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            let kb: u64 = rest
                .trim()
                .trim_end_matches("kB")
                .trim()
                .parse()
                .ok()?;
            return Some(kb.saturating_mul(1024));
        }
    }
    None
}

#[cfg(any(target_os = "macos", all(not(unix), not(windows))))]
fn process_memory_bytes(_pid: u32) -> Option<u64> {
    // macOS / wasm / 其它：暂不采样内存（保守不熔断，仅超时看门狗生效）。
    None
}

/// 启动看门狗线程：每 `poll_interval` 检查一次时长/内存，超限即发 `Tripped`。
///
/// 线程只做**检测**并通过 channel 通知主线程，由主线程执行 `child.kill()` ——
/// 避免跨线程共享 `Child` 的所有权竞态。退出机制：
///   - 触发熔断 → send `Tripped` 后结束；
///   - 主线程收尾 `drop(tx)` → 下一次 `send` 失败 → 结束（≤ 1 个 poll_interval 延迟）；
///   - 超时兜底（进程无法采样内存时，仅超时熔断生效）。
fn start_watchdog(
    pid: u32,
    config: WatchdogConfig,
    tx: mpsc::Sender<WatchdogEvent>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let start = Instant::now();
        loop {
            // 1) 时长超限
            if start.elapsed() >= config.timeout {
                let _ = tx.send(WatchdogEvent::Tripped(WatchdogCause::Timeout {
                    limit_secs: config.timeout.as_secs(),
                }));
                return;
            }
            // 2) 内存超限（采样失败视为未超限，仅超时兜底）
            if let Some(bytes) = process_memory_bytes(pid) {
                if bytes > config.memory_limit_bytes {
                    let _ = tx.send(WatchdogEvent::Tripped(WatchdogCause::MemoryExceeded {
                        bytes,
                    }));
                    return;
                }
            }
            // 3) 主线程已收尾（drop tx）→ send 失败 → 退出
            if tx
                .send(WatchdogEvent::Exited)
                .is_err()
            {
                return;
            }
            std::thread::sleep(config.poll_interval);
        }
    })
}

// ---------------------------------------------------------------------------
// 进程 I/O：stdout 读线程 + stderr 收集线程
// ---------------------------------------------------------------------------

/// 把 stdout 交给读线程，逐行经 channel 返回（EOF 时断开）。
fn spawn_stdout_reader(
    stdout: BufReader<std::process::ChildStdout>,
) -> (std::thread::JoinHandle<()>, mpsc::Receiver<Result<String, std::io::Error>>) {
    let (tx, rx) = mpsc::channel::<Result<String, std::io::Error>>();
    let h = std::thread::spawn(move || {
        for line in stdout.lines() {
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    (h, rx)
}

/// 收集 stderr（上限 MAX_STDERR），进程结束 join 取回。
fn collect_stderr(stderr: Option<std::process::ChildStderr>) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let Some(stderr) = stderr else {
            return String::new();
        };
        let mut buf = String::new();
        let mut reader = BufReader::new(stderr);
        loop {
            let mut chunk = String::new();
            match reader.read_line(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    buf.push_str(&chunk);
                    if buf.len() > MAX_STDERR {
                        buf.truncate(MAX_STDERR);
                        break;
                    }
                }
            }
        }
        buf
    })
}

// ---------------------------------------------------------------------------
// 核心调用
// ---------------------------------------------------------------------------

/// 插件清单（运行时调用所需字段）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeManifest {
    id: String,
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    runtime: String,
    #[serde(default)]
    entry: String,
    #[serde(default)]
    methods: Vec<String>,
    #[serde(default)]
    permissions: crate::commands::plugins::PluginPermissions,
    #[serde(default)]
    api_kind: Option<String>,
    #[serde(default, rename = "type")]
    plugin_type: String,
}

fn default_true() -> bool {
    true
}

// ---------------------------------------------------------------------------
// V6.3 插件进程池（LRU，最多常驻 MAX_POOLED_PROCESSES 个）
//
// 防炸内存：不再每次调用都 spawn+handshake+kill，而是把完成握手的进程
// 常驻复用。超上限时用 LRU（最近最少使用）淘汰——kill 掉最久未用的进程。
// 进程按 plugin_id 缓存；进程死亡（try_wait 返回 Some）即清理并重建。
// ---------------------------------------------------------------------------

/// 常驻插件进程上限（防炸内存阈值）。
const MAX_POOLED_PROCESSES: usize = 3;

/// 全局单调递增的进程使用序号（LRU 排序依据，避免 Instant 精度与完成顺序竞争）。
static POOL_USE_SEQ: AtomicU64 = AtomicU64::new(0);

/// 池化后的插件进程（已完成握手、常驻，等待下一次调用）。
struct PooledProcess {
    plugin_id: String,
    child: Child,
    stdin: ChildStdin,
    rx: Receiver<Result<String, std::io::Error>>,
    stdout_join: JoinHandle<()>,
    stderr_join: JoinHandle<String>,
    last_used: Instant,
    /// 单调递增的使用序号：LRU 按此排序，避免 Instant 精度/完成顺序导致的 flaky。
    last_used_seq: u64,
    /// 长任务保护：插件进程里有 runExeAsync 未完成的 job 时置位（到期自动失效）。
    /// 池满时优先淘汰未置位的进程，避免把正在跑的任务连进程一起 kill。
    busy_until: Option<Instant>,
}

/// 全局插件进程池（`OnceLock` + `Mutex`，与 TOOLCHAIN_QUERY_COOLDOWN 同款单例）。
static PLUGIN_PROCESS_POOL: OnceLock<Mutex<Vec<PooledProcess>>> = OnceLock::new();

fn plugin_pool() -> &'static Mutex<Vec<PooledProcess>> {
    PLUGIN_PROCESS_POOL.get_or_init(|| Mutex::new(Vec::new()))
}

impl PooledProcess {
    /// 进程是否仍在运行（try_wait 返回 None = 活着；Some = 已退出；Err 视为死）。
    fn alive(&mut self) -> bool {
        match self.child.try_wait() {
            Ok(None) => true,
            _ => false,
        }
    }
}

/// 清理一个池化进程（kill + wait + join 两个 I/O 线程，幂等安全）。
fn dispose_pooled(mut p: PooledProcess) {
    let _ = p.child.kill();
    let _ = p.child.wait();
    let _ = p.stdout_join.join();
    let _ = p.stderr_join.join();
}

/// 从池中取一个可复用的活进程；未命中 / 已死返回 None（死的顺手清理）。
fn take_pooled(id: &str) -> Option<PooledProcess> {
    let mut guard = plugin_pool().lock().ok()?;
    let idx = guard.iter().position(|p| p.plugin_id == id)?;
    let mut p = guard.remove(idx);
    if p.alive() {
        // 复用前清空残留帧（上一轮 done/result 已被消费，但可能有插件自打印的杂帧）
        while p.rx.try_recv().is_ok() {}
        Some(p)
    } else {
        dispose_pooled(p);
        None
    }
}

/// 放回池（LRU 淘汰）：超上限时 kill 掉最久未用的进程。
fn put_pooled(mut p: PooledProcess) {
    let Ok(mut guard) = plugin_pool().lock() else {
        dispose_pooled(p);
        return;
    };
    if !p.alive() {
        dispose_pooled(p);
        return;
    }
    guard.push(p);
    // LRU：超出上限，反复淘汰 last_used 最小的（最久没用）进程。
    // 正在跑后台任务的进程（busy_until 未到期）不参与淘汰；全部忙碌时允许暂时超限。
    while guard.len() > MAX_POOLED_PROCESSES {
        let now = Instant::now();
        let oldest = guard
            .iter()
            .enumerate()
            .filter(|(_, q)| q.busy_until.map_or(true, |t| t <= now))
            .min_by_key(|(_, q)| q.last_used_seq)
            .map(|(i, _)| i);
        match oldest {
            Some(i) => {
                let evicted = guard.remove(i);
                log::info!(
                    "插件进程池 LRU 淘汰：{}（常驻 {} -> {}）",
                    evicted.plugin_id,
                    guard.len() + 1,
                    guard.len()
                );
                dispose_pooled(evicted);
            }
            None => {
                log::info!(
                    "插件进程池已满但全部有后台任务，暂不淘汰（常驻 {}）",
                    guard.len()
                );
                break;
            }
        }
    }
}

/// 应用退出前清空进程池：kill 全部常驻插件进程，避免孤儿进程残留。
/// 由 lib.rs 在 `.run()` 返回后调用（幂等安全）。
pub fn kill_all_pooled_processes() {
    if let Some(pool) = PLUGIN_PROCESS_POOL.get() {
        let mut guard = pool.lock().unwrap_or_else(|e| e.into_inner());
        for p in guard.drain(..) {
            dispose_pooled(p);
        }
    }
}

/// 驱逐某个插件的全部常驻进程（卸载插件后调用）：kill + 移出进程池，
/// 防止已删除目录的插件进程被后续调用复用。幂等安全（未池化则无操作）。
pub fn evict_plugin_pooled(plugin_id: &str) {
    if let Some(pool) = PLUGIN_PROCESS_POOL.get() {
        let mut guard = pool.lock().unwrap_or_else(|e| e.into_inner());
        let mut i = 0;
        while i < guard.len() {
            if guard[i].plugin_id == plugin_id {
                let p = guard.remove(i);
                log::info!("插件进程池驱逐（卸载）：{plugin_id}");
                dispose_pooled(p);
            } else {
                i += 1;
            }
        }
    }
}

/// 测试用：清空进程池（避免单测互相污染 / 泄漏进程）。
#[cfg(test)]
fn clear_plugin_pool_for_test() {
    if let Some(pool) = PLUGIN_PROCESS_POOL.get() {
        let mut guard = pool.lock().unwrap_or_else(|e| e.into_inner());
        for p in guard.drain(..) {
            dispose_pooled(p);
        }
    }
}

/// 测试用：当前池中常驻进程数。
#[cfg(test)]
fn plugin_pool_len() -> usize {
    PLUGIN_PROCESS_POOL
        .get()
        .map(|p| p.lock().unwrap_or_else(|e| e.into_inner()).len())
        .unwrap_or(0)
}

/// 测试用：某插件是否仍在池中（供 LRU 淘汰断言）。
#[cfg(test)]
fn plugin_pool_has(id: &str) -> bool {
    PLUGIN_PROCESS_POOL
        .get()
        .map(|p| p.lock().unwrap_or_else(|e| e.into_inner()).iter().any(|q| q.plugin_id == id))
        .unwrap_or(false)
}

/// 测试用：池中全部插件 id（供失败断言输出池内容，定位跨测试污染）。
#[cfg(test)]
fn plugin_pool_ids() -> Vec<String> {
    PLUGIN_PROCESS_POOL
        .get()
        .map(|p| {
            p.lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .map(|q| q.plugin_id.clone())
                .collect()
        })
        .unwrap_or_default()
}

/// 测试用：池中某插件的进程数（供"同插件复用不重 spawn"断言）。
#[cfg(test)]
fn plugin_pool_entries(id: &str) -> usize {
    PLUGIN_PROCESS_POOL
        .get()
        .map(|p| {
            p.lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .filter(|q| q.plugin_id == id)
                .count()
        })
        .unwrap_or(0)
}

/// 为 `runExe` 计算单次调用的真实预算：优先 params.timeoutMs，其次 plugin.json.timeoutMs，
/// 默认 30s，硬上限 30 分钟。其他方法不延长（避免一个慢插件拖住整个宿主）。
fn runexe_timeout_budget(method: &str, manifest_raw: &str, params: &Value) -> Option<Duration> {
    if method != "runExe" {
        return None;
    }
    let from_params = params
        .as_object()
        .and_then(|o| o.get("timeoutMs"))
        .and_then(|v| v.as_u64());
    let from_manifest = serde_json::from_str::<Value>(manifest_raw)
        .ok()
        .and_then(|v| v.get("timeoutMs").and_then(|x| x.as_u64()));
    let ms = from_params.or(from_manifest).unwrap_or(30_000).clamp(1_000, 30 * 60 * 1000);
    Some(Duration::from_millis(ms))
}

/// 长任务需要同时放宽三个闸门：增量间隔（同步 runExe 中途没有帧）、
/// 看门狗硬超时（>30s 会 kill）、单次总时长（默认 600s）。统一加 10s 收尾余量。
fn extend_timings_for_long_call(timings: RpcTimings, budget: Duration) -> RpcTimings {
    let grace = Duration::from_secs(10);
    let needed = budget + grace;
    RpcTimings {
        increment: timings.increment.max(needed),
        watchdog: WatchdogConfig {
            timeout: timings.watchdog.timeout.max(needed),
            ..timings.watchdog
        },
        total: timings.total.max(needed + Duration::from_secs(5)),
        ..timings
    }
}

/// 长任务期间给插件进程打「勿淘汰」标记：runExeAsync 按声明的 timeout 置位，
/// pollExe 未完成就续期、完成即解除，killExe 立即解除。
fn apply_long_job_pin(p: &mut PooledProcess, method: &str, result: &Option<Value>) {
    let now = Instant::now();
    match method {
        "runExeAsync" => {
            let budget = result
                .as_ref()
                .and_then(|v| v.get("timeoutMs"))
                .and_then(|v| v.as_u64())
                .unwrap_or(30_000)
                .clamp(1_000, 30 * 60 * 1000);
            p.busy_until = Some(
                now + Duration::from_millis(budget) + Duration::from_secs(30),
            );
        }
        "pollExe" => {
            let done = result
                .as_ref()
                .and_then(|v| v.get("done"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if done {
                p.busy_until = None;
            } else {
                // 两次 poll 间隔通常 5~15s；留 90s 容忍模型临时去做别的事
                let base = p.busy_until.map_or(now, |t| t.max(now));
                p.busy_until = Some(base + Duration::from_secs(90));
            }
        }
        "killExe" => p.busy_until = None,
        _ => {}
    }
}

/// 宿主可实际拦截的能力门：只覆盖经过 RPC 暴露的高危操作，不冒充 OS 级文件/网络沙箱。
fn check_invocation_permissions(mf: &RuntimeManifest, method: &str) -> Result<(), AppError> {
    let spawn_method = matches!(
        method,
        "runExe" | "runExeAsync" | "pollExe" | "killExe" | "openTool"
    );
    let api_call = method == "callApi" && mf.plugin_type == "api";
    let mcp_call = api_call && mf.api_kind.as_deref() == Some("mcp");
    let connector_call = api_call && mf.api_kind.as_deref() == Some("connector");
    if (spawn_method || mcp_call || connector_call || mf.runtime == "exe") && !mf.permissions.spawn {
        return Err(AppError::new(
            "PLUGIN_PERMISSION_DENIED",
            format!("插件 {} 调用 {method} 需要显式声明 permissions.spawn", mf.id),
        ));
    }
    if (api_call && !mcp_call) && !mf.permissions.network {
        return Err(AppError::new(
            "PLUGIN_PERMISSION_DENIED",
            format!("插件 {} 调用外部 API 需要显式声明 permissions.network", mf.id),
        ));
    }
    Ok(())
}

/// 核心调用：spawn → handshake → 方法调用 → kill。
///
/// `plugin_dir` 是插件目录（含 plugin.json），`app` 用于推送状态/流式事件（测试传 None）。
pub fn call_plugin_method_impl(
    params: &CallPluginParams,
    plugin_dir: &Path,
    app: Option<&dyn PluginEventSink>,
    timings: RpcTimings,
) -> Result<CallPluginResult, AppError> {
    // 1. 并发闸门（RAII 自动释放）
    let _guard = BusyGuard::acquire(&params.plugin_id)?;

    // 2. 读 manifest，校验 enabled / runtime / entry
    let manifest_path = plugin_dir.join("plugin.json");
    let raw = std::fs::read_to_string(&manifest_path)
        .map_err(|e| AppError::new("PLUGIN_IO", format!("读取 plugin.json 失败：{e}")))?;
    let mf: RuntimeManifest = serde_json::from_str(&raw)
        .map_err(|e| AppError::new("PLUGIN_JSON", format!("plugin.json 解析失败：{e}")))?;
    // V8.6 长任务：runExe 的插件侧超时（默认 30s / 可声明 / params 可覆盖）必须同步放宽
    // 宿主的增量间隔、看门狗与总时长，否则 30s 一到宿主先把进程 kill 了。
    let mut timings = timings;
    if let Some(budget) = runexe_timeout_budget(&params.method, &raw, &params.params) {
        timings = extend_timings_for_long_call(timings, budget);
    }
    if !mf.enabled {
        return Err(AppError::new(
            "PLUGIN_DISABLED",
            format!("插件 {} 已被禁用", params.plugin_id),
        ));
    }
    if !mf.methods.iter().any(|m| m == &params.method) {
        return Err(AppError::new(
            "PLUGIN_PERMISSION_DENIED",
            format!("插件 {} 未声明方法 {}", params.plugin_id, params.method),
        ));
    }
    crate::commands::plugins::validate_plugin_permissions(&mf.permissions)?;
    check_invocation_permissions(&mf, &params.method)?;
    validate_entry_rel(&mf.entry)?;
    let entry = plugin_dir.join(&mf.entry);
    if !entry.is_file() {
        return Err(AppError::new(
            "PLUGIN_ENTRY_MISSING",
            format!("入口文件缺失：{}", entry.display()),
        ));
    }

    // V6.3 进程池：优先复用已握手常驻进程；未命中才 spawn+handshake 新进程。
    let mut pooled = match take_pooled(&params.plugin_id) {
        Some(p) => p,
        None => spawn_handshake(&mf, plugin_dir, params, app, timings)?,
    };
    pooled.last_used = Instant::now();
    pooled.last_used_seq = POOL_USE_SEQ.fetch_add(1, Ordering::Relaxed);

    // 方法调用：成功放回池（进程常驻复用），失败进程已死（run_method_loop 内部清理）。
    match run_method_loop(pooled, params, app, timings) {
        Ok((result, mut p)) => {
            // 长任务保护：有未完成 job 的进程不参与 LRU 淘汰
            apply_long_job_pin(&mut p, &params.method, &result.result);
            emit_status(app, &params.plugin_id, "idle", None);
            put_pooled(p);
            Ok(result)
        }
        Err(e) => Err(e),
    }
}

/// 冷启动路径：spawn 子进程 + 握手，返回已就绪的 `PooledProcess`（进程常驻，交给池复用）。
/// 任何失败都 kill+wait+join 清理干净后返回 Err，不泄漏进程/线程。
fn spawn_handshake(
    mf: &RuntimeManifest,
    plugin_dir: &Path,
    params: &CallPluginParams,
    app: Option<&dyn PluginEventSink>,
    timings: RpcTimings,
) -> Result<PooledProcess, AppError> {
    emit_status(app, &params.plugin_id, "running", None);

    let mut cmd = spawn_command(&mf.runtime, &plugin_dir.join(&mf.entry), plugin_dir)?;
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            emit_status(app, &params.plugin_id, "load_failed", Some(e.to_string()));
            return Err(AppError::new(
                "PLUGIN_PROCESS_SPAWN",
                format!("进程拉起失败（runtime={}）：{e}", mf.runtime),
            ));
        }
    };

    let mut stdin = match child.stdin.take() {
        Some(s) => s,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(AppError::new("PLUGIN_PROCESS_SPAWN", "无法获取 stdin"));
        }
    };
    let stdout = match child.stdout.take() {
        Some(s) => s,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(AppError::new("PLUGIN_PROCESS_SPAWN", "无法获取 stdout"));
        }
    };
    let stderr_join = collect_stderr(child.stderr.take());
    let (stdout_join, rx) = spawn_stdout_reader(BufReader::new(stdout));

    // 握手（5s）
    let hs_id = next_rpc_id();
    let hs_req = build_rpc_request(
        hs_id,
        "handshake",
        &json!({
            "contractVersion": "0.1.0",
            "hostVersion": "6.0.0",
            "pluginId": mf.id,
            "capabilities": { "stream": true, "batch": false, "cancel": true },
        }),
    );
    if let Err(e) = stdin.write_all(hs_req.as_bytes()).and_then(|_| stdin.flush()) {
        let _ = child.kill();
        let _ = child.wait();
        let _ = stdout_join.join();
        let _ = stderr_join.join();
        return Err(AppError::new("PLUGIN_PROCESS_SPAWN", format!("握手写入失败：{e}")));
    }

    match rx.recv_timeout(timings.handshake) {
        Ok(Ok(line)) => match parse_rpc_frame(&line) {
            RpcFrame::Result { result, .. } => {
                // 阶段 A1 契约预检：插件 handshake 声明的 methods 里，
                // 绝对不允许裸暴露 click_at / type_text / key_press / mouse_scroll
                // （须声明 approval_gateway 且提供 *_approved 入口，走统一审批封装）。
                let declared = extract_methods(&result);
                if let Err(e) = gate::contract_check(&declared) {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_join.join();
                    let _ = stderr_join.join();
                    emit_status(app, &params.plugin_id, "load_failed", Some(e.message.clone()));
                    return Err(e);
                }
                emit_status(app, &params.plugin_id, "ready", Some("handshake ok".into()));
            }
            RpcFrame::Error { message, .. } => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_join.join();
                let _ = stderr_join.join();
                emit_status(app, &params.plugin_id, "load_failed", Some(message.clone()));
                return Err(AppError::new(
                    "PLUGIN_PROCESS_SPAWN",
                    format!("握手被拒绝：{message}"),
                ));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_join.join();
                let _ = stderr_join.join();
                emit_status(app, &params.plugin_id, "load_failed", Some("握手响应无效".into()));
                return Err(AppError::new(
                    "PLUGIN_PROCESS_SPAWN",
                    "握手未收到有效 result 响应",
                ));
            }
        },
        Ok(Err(e)) => {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout_join.join();
            let _ = stderr_join.join();
            emit_status(app, &params.plugin_id, "load_failed", Some(e.to_string()));
            return Err(AppError::new(
                "PLUGIN_PROCESS_SPAWN",
                format!("握手读取失败：{e}"),
            ));
        }
        Err(RecvTimeoutError::Timeout) => {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout_join.join();
            let _ = stderr_join.join();
            emit_status(app, &params.plugin_id, "load_failed", Some("握手超时".into()));
            return Err(AppError::new(
                "PLUGIN_PROCESS_SPAWN",
                "握手超时（5s 无响应）",
            ));
        }
        Err(RecvTimeoutError::Disconnected) => {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout_join.join();
            // 【V6.3 修复】此前 `let _ = stderr_join.join()` 丢弃 stderr：插件启动即崩
            // （Node SyntaxError / 缺模块 / 路径问题）时只报「未回握手」，看不到崩溃原因。
            // 现在把 stderr 尾部（200 字符）拼进错误信息，如「未回握手；stderr: SyntaxError...」。
            let stderr = stderr_join.join().unwrap_or_default();
            let detail = if stderr.trim().is_empty() {
                "插件进程提前退出，未回握手".to_string()
            } else {
                let tail: String = stderr
                    .chars()
                    .rev()
                    .take(200)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect();
                format!("插件进程提前退出，未回握手；stderr: {}", tail.trim())
            };
            emit_status(app, &params.plugin_id, "crashed", Some("插件启动即退出".into()));
            return Err(AppError::new("PLUGIN_RPC_INTERNAL", detail));
        }
    }

    Ok(PooledProcess {
        plugin_id: mf.id.clone(),
        child,
        stdin,
        rx,
        stdout_join,
        stderr_join,
        last_used: Instant::now(),
        last_used_seq: POOL_USE_SEQ.fetch_add(1, Ordering::Relaxed),
        busy_until: None,
    })
}

/// 方法调用：向（已握手）进程写请求，读响应（流式/看门狗）。
/// 成功返回 `(结果, 进程)`——进程仍存活，交还池复用；
/// 失败则进程已死（kill+wait+join 线程），返回 `Err`（不泄漏进程/线程）。
fn run_method_loop(
    mut pooled: PooledProcess,
    params: &CallPluginParams,
    app: Option<&dyn PluginEventSink>,
    timings: RpcTimings,
) -> Result<(CallPluginResult, PooledProcess), AppError> {
    let plugin_id = params.plugin_id.clone();
    let method = params.method.clone();

    // 复用前清空残留帧，避免读到上一轮遗留的非终端帧
    while pooled.rx.try_recv().is_ok() {}

    let req_id = params.id.unwrap_or_else(next_rpc_id);
    let req = build_rpc_request(req_id, &method, &params.params);
    if let Err(e) = pooled.stdin.write_all(req.as_bytes()).and_then(|_| pooled.stdin.flush()) {
        let _ = pooled.child.kill();
        let _ = pooled.child.wait();
        let _ = pooled.stdout_join.join();
        let _ = pooled.stderr_join.join();
        return Err(AppError::new("PLUGIN_RPC_INTERNAL", format!("请求写入失败：{e}")));
    }
    emit_status(app, &plugin_id, "busy", None);
    let stream_ev = params
        .stream_event
        .clone()
        .unwrap_or_else(|| "plugin://stream".to_string());

    // —— 插件沙盒看门狗：超时 / 内存超限 → kill + PLUGIN_RESOURCE_EXCEEDED ——
    let wd_cfg = timings.watchdog;
    let (wd_tx, wd_rx) = mpsc::channel::<WatchdogEvent>();
    let wd_handle = start_watchdog(pooled.child.id(), wd_cfg, wd_tx.clone());
    let poll = wd_cfg.poll_interval.min(timings.increment);

    let start = Instant::now();
    let mut last_frame_at = Instant::now();
    let mut last_result: Option<Value> = None;
    let mut last_error: Option<PluginRpcError> = None;
    let mut call_err: Option<AppError> = None;

    'call: loop {
        // A) 看门狗熔断（最先检查：即使 stdout 阻塞也要先处理资源超限）
        if let Ok(ev) = wd_rx.try_recv() {
            if let WatchdogEvent::Tripped(cause) = ev {
                call_err = Some(cause.to_error(&method));
                break 'call;
            }
            // Exited：进程已退出，继续循环由 Disconnected 分支接管
        }
        // B) 总时长上限
        if start.elapsed() > timings.total {
            call_err = Some(AppError::new(
                "PLUGIN_RPC_TIMEOUT",
                format!("插件 {method} 调用超时（总时长 > {:?}）", timings.total),
            ));
            break 'call;
        }
        // C) 增量帧间隔上限
        if last_frame_at.elapsed() > timings.increment {
            call_err = Some(AppError::new(
                "PLUGIN_RPC_TIMEOUT",
                format!("插件 {method} 增量间隔 > {:?}，已终止", timings.increment),
            ));
            break 'call;
        }
        match pooled.rx.recv_timeout(poll) {
            Ok(Ok(line)) => {
                last_frame_at = Instant::now();
                match parse_rpc_frame(&line) {
                    RpcFrame::Delta { delta, .. } => {
                        emit_stream(
                            app,
                            &stream_ev,
                            &plugin_id,
                            req_id,
                            json!({ "delta": delta }),
                        );
                    }
                    RpcFrame::Done { result, .. } => {
                        emit_stream(
                            app,
                            &stream_ev,
                            &plugin_id,
                            req_id,
                            json!({ "done": true, "result": result }),
                        );
                        last_result = result;
                        break 'call;
                    }
                    RpcFrame::Result { result, .. } => {
                        last_result = Some(result);
                        break 'call;
                    }
                    RpcFrame::Error {
                        code, message, data, ..
                    } => {
                        last_error = Some(PluginRpcError {
                            code: map_rpc_error(code, &message),
                            message,
                            detail: data.map(|d| d.to_string()),
                        });
                        break 'call;
                    }
                    RpcFrame::Malformed(_) => continue 'call,
                }
            }
            Ok(Err(e)) => {
                call_err = Some(AppError::new(
                    "PLUGIN_RPC_INTERNAL",
                    format!("stdout 读取失败：{e}"),
                ));
                break 'call;
            }
            Err(RecvTimeoutError::Timeout) => continue 'call,
            Err(RecvTimeoutError::Disconnected) => {
                call_err = Some(AppError::new(
                    "PLUGIN_RPC_INTERNAL",
                    "插件进程提前退出，未返回终态",
                ));
                break 'call;
            }
        }
    }

    // 停看门狗：必须同时 drop 发送端与**接收端**，看门狗线程下一次
    // `tx.send(Exited)` 因 rx 已关闭而立即失败 → 线程退出 → join 快速返回。
    // 此前只 drop(wd_tx)（发送端），但看门狗线程持有自己的 tx clone，且
    // wd_rx（接收端）仍在作用域，send 恒成功 → 线程一直循环到 config.timeout
    // 触发 Tripped 才退出 → `wd_handle.join()` 白白阻塞整个 timeout（默认 30s），
    // 导致每次插件方法调用额外白等 30s（含生产环境 UI 调用）。
    drop(wd_tx);
    drop(wd_rx);
    let _ = wd_handle.join();

    match call_err {
        None => {
            // 进程存活，交还池复用
            pooled.last_used = Instant::now();
            pooled.last_used_seq = POOL_USE_SEQ.fetch_add(1, Ordering::Relaxed);
            let result = match last_error {
                Some(e) => CallPluginResult::err(
                    &plugin_id,
                    req_id,
                    &e.code,
                    e.message,
                    e.detail,
                ),
                None => CallPluginResult::ok(&plugin_id, req_id, last_result),
            };
            Ok((result, pooled))
        }
        Some(mut err) => {
            // 失败：kill + wait + join 两个 I/O 线程，不泄漏进程/线程
            let _ = pooled.child.kill();
            let _ = pooled.child.wait();
            let _ = pooled.stdout_join.join();
            let stderr = pooled.stderr_join.join().unwrap_or_default();
            if !stderr.trim().is_empty() {
                let tail: String = stderr
                    .chars()
                    .rev()
                    .take(200)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect();
                err = err.with_detail(format!("stderr: {}", tail.trim()));
            }
            emit_status(app, &plugin_id, "crashed", Some("调用失败".into()));
            Err(err)
        }
    }
}

// ---------------------------------------------------------------------------
// Toolchain 插件：查询编译参数（契约 §toolchain）
// ---------------------------------------------------------------------------

/// Toolchain 插件声明的编译参数（结构化，插件不拼命令行；字段全可选，缺省走兜底）。
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CompileArgsSpec {
    /// C++ 标准，如 "c++17"（缺省走宿主默认）。
    pub std: Option<String>,
    /// 优化级别，如 "O2"（缺省走宿主默认）。
    pub opt_level: Option<String>,
    /// 是否静态链接（缺省走宿主默认）。
    pub static_link: Option<bool>,
    /// 额外参数（缺省空）。
    #[serde(default)]
    pub extra_args: Vec<String>,
}

/// 查询编译参数的短超时：2s 不响应即回落，不让编译等插件卡死。
const TOOLCHAIN_QUERY_TIMEOUT: Duration = Duration::from_secs(2);

/// 查询失败后的冷却时长：插件故障时 30s 内不再查询、直接回落硬编码，
/// 避免每次编译都等 2s 超时（用户每编一次多等 2s）。
const TOOLCHAIN_QUERY_COOLDOWN_DURATION: Duration = Duration::from_secs(30);

/// 上次 toolchain 查询失败的时间（冷却状态；有插件但调用失败时记录）。
static TOOLCHAIN_QUERY_COOLDOWN: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();

/// 查询已启用的 toolchain 插件（`type=toolchain` 且 methods 含 `getCompileArgs`）。
///
/// 失败降级不报错：插件缺失/禁用/超时/畸形返回一律 `warn` 后返回 None，
/// 编译回落硬编码参数——编译绝不能被 toolchain 插件故障拖死。
pub fn query_toolchain_compile_args(target: &str) -> Option<CompileArgsSpec> {
    query_toolchain_compile_args_in(&crate::commands::plugins::plugins_dir(), target)
}

/// 可注入插件目录的版本（生产走公开版；单元测试传临时目录以隔离 %APPDATA%）。
pub fn query_toolchain_compile_args_in(base: &Path, target: &str) -> Option<CompileArgsSpec> {
    // 冷却：上次查询失败（有插件但调用失败）后 30s 内直接回落，不反复等超时。
    {
        let cooldown = TOOLCHAIN_QUERY_COOLDOWN.get_or_init(|| Mutex::new(None));
        if let Some(last) = *cooldown.lock().unwrap_or_else(|e| e.into_inner()) {
            if last.elapsed() < TOOLCHAIN_QUERY_COOLDOWN_DURATION {
                return None;
            }
        }
    }
    let plugins = crate::commands::plugins::scan_plugins(base);
    let candidates: Vec<_> = plugins
        .iter()
        .filter(|p| {
            p.enabled
                && p.plugin_type == "toolchain"
                && p.methods.iter().any(|m| m == "getCompileArgs")
        })
        .collect();
    if candidates.is_empty() {
        return None; // 无 toolchain 插件 → 走硬编码
    }
    for p in candidates {
        let Some(dir) = crate::commands::plugins::find_plugin_dir(base, &p.id) else {
            continue;
        };
        let params = CallPluginParams {
            plugin_id: p.id.clone(),
            method: "getCompileArgs".to_string(),
            params: json!({ "target": target }),
            id: None,
            stream_event: None,
        };
        // 两层超时**语义不同，值不共用**（勿再压成同一个 2s）：
        //   - handshake 5s（DEFAULT_HANDSHAKE）：管「进程能不能起来」——冷启动 node（首次拉取、杀软扫描、
        //     大 require 链）可能 1.5-3s，若用 2s 会误杀，导致「首次编译插件参数不生效、30s 冷却后再试才生效」；
        //   - 方法调用 2s（TOOLCHAIN_QUERY_TIMEOUT）：管「插件响应快不快」——进程已起来，2s 不回即降级硬编码。
        let timings = RpcTimings {
            handshake: DEFAULT_HANDSHAKE,
            increment: TOOLCHAIN_QUERY_TIMEOUT,
            total: TOOLCHAIN_QUERY_TIMEOUT,
            watchdog: WatchdogConfig {
                timeout: TOOLCHAIN_QUERY_TIMEOUT,
                ..WatchdogConfig::default()
            },
        };
        match call_plugin_method_impl(&params, &dir, None, timings) {
            Ok(r) if r.ok => {
                if let Some(v) = r.result {
                    match serde_json::from_value::<CompileArgsSpec>(v) {
                        Ok(spec) => return Some(spec),
                        Err(e) => {
                            log::warn!("toolchain 插件 {} 返回畸形编译参数：{e}", p.id)
                        }
                    }
                }
            }
            Ok(r) => {
                log::warn!(
                    "toolchain 插件 {} getCompileArgs 失败：{}",
                    p.id,
                    r.error
                        .as_ref()
                        .map(|e| e.message.as_str())
                        .unwrap_or("未知错误")
                );
            }
            Err(e) => {
                log::warn!("toolchain 插件 {} 调用异常：{}", p.id, e.message);
            }
        }
    }
    // 有 toolchain 插件但全部失败 → 记录冷却时间，避免后续编译反复等超时。
    let mut cooldown = TOOLCHAIN_QUERY_COOLDOWN
        .get_or_init(|| Mutex::new(None))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    *cooldown = Some(Instant::now());
    None
}

// ---------------------------------------------------------------------------
// Skill 插件：清单元数据 + 按需加载全文（契约 §skill，lazy load）
// ---------------------------------------------------------------------------

/// 外部 Skill 插件返回的 systemPrompt 单条上限：超长截断，防止上下文爆炸
/// （主脑系统提示被单个插件撑爆，挤掉后续轮次可用窗口）。
pub const MAX_EXTERNAL_SKILL_PROMPT_CHARS: usize = 10_000;

/// 加载 Skill 插件全文的短超时：与 toolchain 同档（2s 不响应即降级，不让主脑等插件）。
const SKILL_QUERY_TIMEOUT: Duration = Duration::from_secs(2);

/// 主脑一轮引用多个技能时，批量按需加载的整体预算：超了用已拿到的部分，
/// 剩余插件本轮回退（下一轮主脑再引用时重试）——防止 N×7s 串行累加拖死主脑。
const SKILL_LOAD_TOTAL_BUDGET: Duration = Duration::from_secs(8);

/// 外部 Skill 插件的清单元数据（**不注入全文**；主脑按需引用 `[技能:id]` 后才加载全文）。
#[derive(Debug, Clone)]
pub struct SkillPluginMeta {
    pub id: String,
    pub name: String,
    pub description: String,
}

/// 列出已启用的 skill 插件元数据（`type=skill` 且 methods 含 `get_system_prompt`）。
///
/// 纯本地 `scan_plugins`，**不 RPC、不 spawn 子进程**——聚合器常驻清单零延迟，
/// 从根上消除「串行扫插件 7s×N 延迟累加」（点 3 的失败模式在此不存在）。
pub fn query_external_skills() -> Vec<SkillPluginMeta> {
    query_external_skills_in(&crate::commands::plugins::plugins_dir())
}

/// 可注入插件目录的版本（生产走公开版；单元测试传临时目录以隔离 %APPDATA%）。
pub fn query_external_skills_in(base: &Path) -> Vec<SkillPluginMeta> {
    let plugins = crate::commands::plugins::scan_plugins(base);
    plugins
        .iter()
        .filter(|p| {
            p.enabled
                && p.plugin_type == "skill"
                && p.methods.iter().any(|m| m == "get_system_prompt")
        })
        .map(|p| SkillPluginMeta {
            id: p.id.clone(),
            name: p.name.clone(),
            description: p.description.clone().unwrap_or_default(),
        })
        .collect()
}

/// 加载单个 skill 插件的 systemPrompt 全文（**按需**，RPC）。
///
/// 失败降级不报错：缺失/禁用/超时/畸形返回 `None`——主脑本轮回退该插件，绝不停摆。
/// 可注入插件目录：生产由 brain.rs 传入 plugins_dir，单元测试传临时目录隔离 %APPDATA%。
pub fn load_external_skill_prompt_in(base: &Path, id: &str) -> Option<String> {
    let dir = crate::commands::plugins::find_plugin_dir(base, id)?;
    let params = CallPluginParams {
        plugin_id: id.to_string(),
        method: "get_system_prompt".to_string(),
        params: json!({}),
        id: None,
        stream_event: None,
    };
    // 两层超时语义同 toolchain：handshake 5s 管进程能不能起来，方法 2s 管响应快慢。
    let timings = RpcTimings {
        handshake: DEFAULT_HANDSHAKE,
        increment: SKILL_QUERY_TIMEOUT,
        total: SKILL_QUERY_TIMEOUT,
        watchdog: WatchdogConfig {
            timeout: SKILL_QUERY_TIMEOUT,
            ..WatchdogConfig::default()
        },
    };
    match call_plugin_method_impl(&params, &dir, None, timings) {
        Ok(r) if r.ok => {
            let v = r.result?;
            // 契约：get_system_prompt 直接返回字符串，或 { systemPrompt: "..." }（两者都收）。
            let text = v
                .as_str()
                .map(|s| s.to_string())
                .or_else(|| {
                    v.get("systemPrompt")
                        .and_then(|x| x.as_str())
                        .map(|s| s.to_string())
                });
            text.filter(|t| !t.trim().is_empty())
                .map(|t| truncate_chars(&t, MAX_EXTERNAL_SKILL_PROMPT_CHARS))
        }
        Ok(r) => {
            log::warn!(
                "skill 插件 {id} get_system_prompt 失败：{}",
                r.error
                    .as_ref()
                    .map(|e| e.message.as_str())
                    .unwrap_or("未知错误")
            );
            None
        }
        Err(e) => {
            log::warn!("skill 插件 {id} 调用异常：{}", e.message);
            None
        }
    }
}

/// 批量加载多个 skill 插件全文（主脑一轮引用多技能时用）。
/// 整体预算 `SKILL_LOAD_TOTAL_BUDGET`：超了停止、用已拿到的，剩余本轮回退。
/// 返回 (插件 id, 全文) 列表（已按 `MAX_EXTERNAL_SKILL_PROMPT_CHARS` 截断）。
pub fn load_external_skill_prompts_in(base: &Path, ids: &[String]) -> Vec<(String, String)> {
    let deadline = Instant::now() + SKILL_LOAD_TOTAL_BUDGET;
    let mut out: Vec<(String, String)> = Vec::new();
    for id in ids {
        if Instant::now() >= deadline {
            log::warn!(
                "skill 批量加载超预算（8s），剩余 {} 个插件本轮回退",
                ids.len() - out.len()
            );
            break;
        }
        if let Some(text) = load_external_skill_prompt_in(base, id) {
            out.push((id.clone(), text));
        }
    }
    out
}

/// 字符级截断（UTF-8 安全，绝不在多字节字符中间切断）：超长取 `max-1` 字符 + "…"。
pub fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max.saturating_sub(1)).collect();
        out.push('…');
        out
    }
}

/// 测试级串行锁：进程池是全局静态，并行测试会互相污染池内容。
///
/// 放在模块级（而非 `mod tests` 内）是为了让**其他模块**的真实 spawn 测试
/// （如 `orchestrator::tests::toolchain_plugin_rpc_real_compile` 走
/// `query_toolchain_compile_args_in` → `call_plugin_method_impl` → `put_pooled`）
/// 也能共用同一把锁——否则它们会在 LRU 断言前塞入额外条目，把被淘汰对象挤错位。
#[cfg(test)]
static POOL_TEST_LOCK: Mutex<()> = Mutex::new(());

/// 测试用：进程池串行锁（跨模块共用，见 `POOL_TEST_LOCK`）。
///
/// 同时持有 node 锁：池里全是 node 子进程，`commands::abort` 的用例会按白名单
/// 强杀 `node.exe`，不互斥就会把池内进程打死。加锁顺序固定 `node → pool`。
#[cfg(test)]
pub(crate) struct PoolTestGuard {
    _node: std::sync::MutexGuard<'static, ()>,
    _pool: std::sync::MutexGuard<'static, ()>,
}

/// 测试用：取进程池串行锁（含 node 互斥，见 `PoolTestGuard`）。
#[cfg(test)]
pub(crate) fn pool_test_guard() -> PoolTestGuard {
    let node = crate::test_guard::node();
    let pool = POOL_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    PoolTestGuard {
        _node: node,
        _pool: pool,
    }
}

// ---------------------------------------------------------------------------
// 单元测试：纯函数
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// 字符级截断：短文本原样返回；超长取 max-1 字符 + "…"，且绝不切断 UTF-8 多字节字符。
    #[test]
    fn truncate_chars_is_utf8_safe() {
        assert_eq!(truncate_chars("hello", 10), "hello");
        assert_eq!(truncate_chars("你好世界", 10), "你好世界");
        // 超长：取 4 字符（max-1）+ "…" = 共 5 字符
        let t = truncate_chars("你好世界abc", 5);
        assert_eq!(t, "你好世界…");
        assert_eq!(t.chars().count(), 5);
        // 多字节边界：max=1 取 0 字符 + "…"，不 panic、不产生非法 UTF-8
        let t = truncate_chars("你好世界abc", 1);
        assert_eq!(t, "…");
        assert!(t.is_char_boundary(0));
    }

    /// 捕获型事件总线（UI 冒烟）：记录 (event, payload)，验证流式事件真实到达。
    struct CaptureSink {
        events: std::sync::Mutex<Vec<(String, Value)>>,
    }

    impl CaptureSink {
        fn new() -> Self {
            Self {
                events: std::sync::Mutex::new(Vec::new()),
            }
        }
        fn all(&self) -> Vec<(String, Value)> {
            self.events.lock().unwrap_or_else(|e| e.into_inner()).clone()
        }
        fn stream_deltas(&self, plugin_id: &str) -> Vec<String> {
            self.all()
                .into_iter()
                .filter(|(ev, p)| ev == "plugin://stream" && p["pluginId"] == plugin_id)
                .filter_map(|(_, p)| p["delta"].as_str().map(|s| s.to_string()))
                .collect()
        }
        fn stream_done(&self, plugin_id: &str) -> bool {
            self.all()
                .into_iter()
                .any(|(ev, p)| ev == "plugin://stream" && p["pluginId"] == plugin_id && p["done"] == true)
        }
        fn statuses(&self, plugin_id: &str) -> Vec<String> {
            self.all()
                .into_iter()
                .filter(|(ev, p)| ev == "plugin://status_changed" && p["pluginId"] == plugin_id)
                .map(|(_, p)| p["status"].as_str().unwrap_or("?").to_string())
                .collect()
        }
    }

    impl PluginEventSink for CaptureSink {
        fn emit_event(&self, event: &str, payload: Value) {
            self.events.lock().unwrap_or_else(|e| e.into_inner()).push((event.to_string(), payload));
        }
    }

    fn frame_delta() -> RpcFrame {
        RpcFrame::Delta {
            id: 42,
            delta: "你好".into(),
        }
    }

    #[test]
    fn build_rpc_request_is_single_line_json() {
        let s = build_rpc_request(7, "listModels", &json!({}));
        assert!(s.ends_with('\n'), "NDJSON 必须以 \\n 结尾");
        assert_eq!(s.matches('\n').count(), 1, "单行帧，不得含内部换行");
        let v: Value = serde_json::from_str(s.trim_end()).unwrap();
        assert_eq!(v["jsonrpc"], "2.0");
        assert_eq!(v["id"], 7);
        assert_eq!(v["method"], "listModels");
    }

    #[test]
    fn parse_delta_frame() {
        let line = r#"{"jsonrpc":"2.0","id":42,"method":"chatStream","params":{"delta":"你好"}}"#;
        assert_eq!(parse_rpc_frame(line), frame_delta());
    }

    #[test]
    fn parse_done_frame() {
        let line = r#"{"jsonrpc":"2.0","id":42,"params":{"done":true,"result":{"fullText":"你好"}}}"#;
        match parse_rpc_frame(line) {
            RpcFrame::Done { id, result } => {
                assert_eq!(id, 42);
                assert_eq!(result.unwrap()["fullText"], "你好");
            }
            other => panic!("应为 Done，得到 {other:?}"),
        }
    }

    #[test]
    fn parse_result_frame() {
        let line = r#"{"jsonrpc":"2.0","id":7,"result":{"models":["gpt-4o"]}}"#;
        match parse_rpc_frame(line) {
            RpcFrame::Result { id, result } => {
                assert_eq!(id, 7);
                assert_eq!(result["models"][0], "gpt-4o");
            }
            other => panic!("应为 Result，得到 {other:?}"),
        }
    }

    #[test]
    fn parse_error_frame() {
        let line = r#"{"jsonrpc":"2.0","id":7,"error":{"code":-32601,"message":"method not found"}}"#;
        match parse_rpc_frame(line) {
            RpcFrame::Error { id, code, message, .. } => {
                assert_eq!(id, 7);
                assert_eq!(code, -32601);
                assert_eq!(message, "method not found");
            }
            other => panic!("应为 Error，得到 {other:?}"),
        }
    }

    #[test]
    fn parse_malformed_returns_malformed() {
        assert!(matches!(
            parse_rpc_frame("not json"),
            RpcFrame::Malformed(_)
        ));
        assert!(matches!(
            parse_rpc_frame(r#"{"jsonrpc":"2.0","result":1}"#), // 缺 id
            RpcFrame::Malformed(_)
        ));
    }

    #[test]
    fn map_rpc_error_codes() {
        assert_eq!(map_rpc_error(-32601, "x"), "PLUGIN_RPC_METHOD_NOT_FOUND");
        assert_eq!(map_rpc_error(-32700, "x"), "PLUGIN_RPC_PARSE");
        assert_eq!(map_rpc_error(-32603, "x"), "PLUGIN_RPC_INTERNAL");
        assert_eq!(map_rpc_error(-32000, "上游超时"), "PLUGIN_RPC_INTERNAL");
    }

    #[test]
    fn validate_entry_rel_rejects_traversal() {
        assert!(validate_entry_rel("index.mjs").is_ok());
        assert!(validate_entry_rel("assets/run.cjs").is_ok());
        assert!(validate_entry_rel("../evil.js").is_err());
        assert!(validate_entry_rel("C:/evil.js").is_err());
        assert!(validate_entry_rel("/abs.js").is_err());
        assert!(validate_entry_rel("").is_err());
    }

    #[test]
    fn runexe_timeout_budget_prefers_params_then_manifest() {
        let manifest = r#"{"timeoutMs": 120000}"#;
        // 非 runExe 不延长
        assert!(runexe_timeout_budget("get_system_prompt", manifest, &Value::Null).is_none());
        // 无任何声明 → 默认 30s
        assert_eq!(
            runexe_timeout_budget("runExe", "{}", &Value::Null),
            Some(Duration::from_millis(30_000))
        );
        // 插件声明优先于默认
        assert_eq!(
            runexe_timeout_budget("runExe", manifest, &Value::Null),
            Some(Duration::from_millis(120_000))
        );
        // 单次 params 覆盖插件声明
        assert_eq!(
            runexe_timeout_budget("runExe", manifest, &serde_json::json!({"timeoutMs": 900000})),
            Some(Duration::from_millis(900_000))
        );
        // 硬上限 30 分钟，避免恶意参数无限占资源
        assert_eq!(
            runexe_timeout_budget("runExe", "{}", &serde_json::json!({"timeoutMs": 99_000_000})),
            Some(Duration::from_millis(30 * 60 * 1000))
        );
    }

    #[test]
    fn long_call_extends_all_three_gates() {
        let t = extend_timings_for_long_call(RpcTimings::default(), Duration::from_secs(900));
        // 15 分钟预算 + 10s 余量：增量间隔、看门狗、总时长都必须覆盖
        assert!(t.increment >= Duration::from_secs(910));
        assert!(t.watchdog.timeout >= Duration::from_secs(910));
        assert!(t.total >= Duration::from_secs(915));
        // 30s 预算也要留 10s 余量（避免插件侧刚超时、宿主先杀），且绝不缩短默认闸门
        let short = extend_timings_for_long_call(RpcTimings::default(), Duration::from_secs(30));
        assert_eq!(short.watchdog.timeout, Duration::from_secs(40));
        assert_eq!(short.total, RpcTimings::default().total);
        assert_eq!(short.increment, Duration::from_secs(40));
    }

    #[test]
    fn spawn_command_none_runtime_errors() {
        let e = spawn_command("none", Path::new("x"), Path::new(".")).unwrap_err();
        assert_eq!(e.code, "PLUGIN_UNSUPPORTED_RUNTIME");
    }

    #[test]
    fn spawn_command_unknown_runtime_errors() {
        let e = spawn_command("perl", Path::new("x"), Path::new(".")).unwrap_err();
        assert_eq!(e.code, "PLUGIN_UNSUPPORTED_RUNTIME");
    }

    #[test]
    fn deno_runtime_maps_manifest_permissions_to_native_flags() {
        let dir = std::env::temp_dir().join(format!("wte-deno-perm-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("index.ts"), "// deno test").unwrap();
        std::fs::write(
            dir.join("plugin.json"),
            r#"{"id":"deno-perm","permissions":{"network":true,"spawn":true,"data":{"write":true}}}"#,
        )
        .unwrap();
        let cmd = spawn_command("deno", &dir.join("index.ts"), &dir).unwrap();
        let args: Vec<String> = cmd
            .get_args()
            .map(|s| s.to_string_lossy().to_string())
            .collect();
        assert!(args.iter().any(|a| a == "--allow-net"));
        assert!(args.iter().any(|a| a == "--allow-run"));
        assert!(!args.iter().any(|a| a.starts_with("--allow-fs-")), "不得混入 Node 参数");
        let expected_write = format!("--allow-write={}", dir.join("data").display());
        assert!(args.iter().any(|a| a == &expected_write), "args={args:?}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn plugin_process_does_not_inherit_host_secrets() {
        if !node_available() {
            eprintln!("node 不可用，跳过环境隔离实测");
            return;
        }
        let dir = std::env::temp_dir().join(format!("wte-env-scrub-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("index.mjs"),
            "process.stdout.write(process.env.WTE_TEST_HOST_SECRET || '')",
        )
        .unwrap();
        std::fs::write(dir.join("plugin.json"), r#"{"id":"env-scrub"}"#).unwrap();
        std::env::set_var("WTE_TEST_HOST_SECRET", "must-not-leak");
        let output = spawn_command("node", &dir.join("index.mjs"), &dir)
            .and_then(|mut c| {
                c.output()
                    .map_err(|e| AppError::new("PLUGIN_PROCESS_SPAWN", e.to_string()))
            });
        std::env::remove_var("WTE_TEST_HOST_SECRET");
        let output = output.expect("node 子进程应运行");
        assert!(output.status.success());
        assert!(
            !String::from_utf8_lossy(&output.stdout).contains("must-not-leak"),
            "宿主秘密不得出现在插件环境"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn node_runtime_enforces_data_write_and_spawn_boundaries() {
        if !node_available() {
            eprintln!("node 不可用，跳过 Node 权限模型实测");
            return;
        }
        let dir = std::env::temp_dir().join(format!("wte-node-perm-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("data")).unwrap();
        std::fs::write(
            dir.join("index.mjs"),
            r#"
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
fs.writeFileSync(new URL('./data/ok.txt', import.meta.url), 'ok');
try { fs.writeFileSync(new URL('./outside.txt', import.meta.url), 'bad'); } catch (e) { console.log(e.code); }
const child = spawnSync(process.execPath, ['-e', '']);
console.log(child.error?.code || 'spawned');
"#,
        )
        .unwrap();
        std::fs::write(
            dir.join("plugin.json"),
            r#"{"id":"node-perm","permissions":{"data":{"write":true}}}"#,
        )
        .unwrap();
        let output = spawn_command("node", &dir.join("index.mjs"), &dir)
            .and_then(|mut c| {
                c.output()
                    .map_err(|e| AppError::new("PLUGIN_PROCESS_SPAWN", e.to_string()))
            })
            .expect("Node 权限模型应能启动");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(dir.join("data/ok.txt").is_file(), "data.write 应允许写 data/");
        assert!(!dir.join("outside.txt").exists(), "data.write 不得扩成任意目录写");
        assert!(stdout.contains("ERR_ACCESS_DENIED"), "应拦截越权写与子进程：{stdout}");
        assert!(!stdout.contains("spawned"), "未声明 spawn 不得拉起子进程");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn runtime_rejects_undeclared_method_before_spawn() {
        let dir = std::env::temp_dir().join(format!("wte-method-gate-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("index.mjs"), "// 不应被执行").unwrap();
        std::fs::write(
            dir.join("plugin.json"),
            serde_json::to_string(&json!({
                "id": "method-gate",
                "enabled": true,
                "runtime": "node",
                "entry": "index.mjs",
                "methods": ["listModels"]
            }))
            .unwrap(),
        )
        .unwrap();
        let params = CallPluginParams {
            plugin_id: "method-gate".into(),
            method: "runExe".into(),
            params: Value::Null,
            id: None,
            stream_event: None,
        };
        let err = call_plugin_method_impl(&params, &dir, None, RpcTimings::default())
            .expect_err("未声明方法必须在拉进程前拒绝");
        assert_eq!(err.code, "PLUGIN_PERMISSION_DENIED");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn runtime_requires_spawn_permission_for_runexe() {
        let dir = std::env::temp_dir().join(format!("wte-spawn-gate-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("index.mjs"), "// 不应被执行").unwrap();
        std::fs::write(
            dir.join("plugin.json"),
            serde_json::to_string(&json!({
                "id": "spawn-gate",
                "enabled": true,
                "runtime": "node",
                "entry": "index.mjs",
                "methods": ["runExe"]
            }))
            .unwrap(),
        )
        .unwrap();
        let params = CallPluginParams {
            plugin_id: "spawn-gate".into(),
            method: "runExe".into(),
            params: Value::Null,
            id: None,
            stream_event: None,
        };
        let err = call_plugin_method_impl(&params, &dir, None, RpcTimings::default())
            .expect_err("未声明 spawn 的 runExe 必须拒绝");
        assert_eq!(err.code, "PLUGIN_PERMISSION_DENIED");
        assert!(err.message.contains("spawn"));
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- BusyGuard：同插件串行 ----
    #[test]
    fn busy_guard_serializes_same_plugin() {
        let g1 = BusyGuard::acquire("p1").unwrap();
        let e = BusyGuard::acquire("p1").unwrap_err();
        assert_eq!(e.code, "PLUGIN_BUSY", "同插件并发应拒绝");
        drop(g1);
        let _g2 = BusyGuard::acquire("p1").expect("释放后可再次获取");
    }

    // ---- 集成测试：真实 node 假插件（node 不可用时跳过） ----
    fn node_available() -> bool {
        std::process::Command::new("node")
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    /// 写一个假 node 插件目录（handshake + listModels/chatStream/boom/hang）。
    /// 插件 id 唯一化：`fake-<tag>`，避免并行测试共享全局 BUSY / 握手 id。
    fn write_fake_plugin(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "wte-rpc-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let manifest = json!({
            "id": format!("fake-{tag}"),
            "name": "假 Provider",
            "version": "1.0.0",
            "type": "provider",
            "entry": "index.mjs",
            "runtime": "node",
            "enabled": true,
            "methods": ["listModels", "chatStream", "boom", "hang"],
        });
        std::fs::write(dir.join("plugin.json"), serde_json::to_string_pretty(&manifest).unwrap()).unwrap();
        let script = r#"
import readline from 'readline';
const rl = readline.createInterface({ input: process.stdin, terminal: false });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'handshake') {
    send({ jsonrpc:'2.0', id: msg.id, result:{ contractVersion:'0.1.0', runtime:'node', methods:['listModels','chatStream','boom','hang'] } });
  } else if (msg.method === 'listModels') {
    send({ jsonrpc:'2.0', id: msg.id, result:{ models:['gpt-4o','qwen-max'] } });
  } else if (msg.method === 'chatStream') {
    send({ jsonrpc:'2.0', id: msg.id, method:'chatStream', params:{ delta:'写一个' } });
    send({ jsonrpc:'2.0', id: msg.id, method:'chatStream', params:{ delta:'C++ 贪吃蛇' } });
    send({ jsonrpc:'2.0', id: msg.id, method:'chatStream', params:{ done:true, result:{ fullText:'写一个C++ 贪吃蛇' } } });
  } else if (msg.method === 'boom') {
    send({ jsonrpc:'2.0', id: msg.id, error:{ code:-32000, message:'上游超时', data:{ retryable:true } } });
  } else if (msg.method === 'hang') {
    // 故意不响应 → 触发超时
  } else {
    send({ jsonrpc:'2.0', id: msg.id, error:{ code:-32601, message:'method not found' } });
  }
});
"#;
        std::fs::write(dir.join("index.mjs"), script).unwrap();
        dir
    }

    /// 写一个 type=skill 的假 node 插件（handshake + get_system_prompt 返回指定手册）。
    /// 返回**父目录**，插件位于 `<父>/fake-<tag>/`——`load_external_skill_prompt_in`
    /// 用 `find_plugin_dir`（扫 base 子目录）定位，结构须与生产一致。
    fn write_fake_skill_plugin(tag: &str, prompt: &str) -> PathBuf {
        let parent = std::env::temp_dir().join(format!(
            "wte-skill-{tag}-{}",
            uuid::Uuid::new_v4()
        ));
        let dir = parent.join(format!("fake-{tag}"));
        std::fs::create_dir_all(&dir).unwrap();
        let manifest = json!({
            "id": format!("fake-{tag}"),
            "name": "假技能",
            "version": "1.0.0",
            "type": "skill",
            "entry": "index.mjs",
            "runtime": "node",
            "enabled": true,
            "methods": ["get_system_prompt"],
        });
        std::fs::write(
            dir.join("plugin.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
        let prompt_json = serde_json::to_string(prompt).unwrap();
        let script = format!(
            r#"
import readline from 'readline';
const rl = readline.createInterface({{ input: process.stdin, terminal: false }});
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const PROMPT = {prompt_json};
rl.on('line', (line) => {{
  let msg; try {{ msg = JSON.parse(line); }} catch {{ return; }}
  if (msg.method === 'handshake') {{
    send({{ jsonrpc:'2.0', id: msg.id, result:{{ contractVersion:'0.1.0', runtime:'node', methods:['get_system_prompt'] }} }});
  }} else if (msg.method === 'get_system_prompt') {{
    send({{ jsonrpc:'2.0', id: msg.id, result:{{ systemPrompt: PROMPT }} }});
  }} else {{
    send({{ jsonrpc:'2.0', id: msg.id, error:{{ code:-32601, message:'method not found' }} }});
  }}
}});
"#
        );
        std::fs::write(dir.join("index.mjs"), script).unwrap();
        parent
    }

    /// 测试入口：串行化所有触碰进程池的调用（见 `POOL_TEST_LOCK`）。
    fn call(params: CallPluginParams, dir: &Path) -> Result<CallPluginResult, AppError> {
        let _g = pool_test_guard();
        call_impl(params, dir)
    }

    /// 真正调用（调用方须已持有 `POOL_TEST_LOCK`）。
    fn call_impl(params: CallPluginParams, dir: &Path) -> Result<CallPluginResult, AppError> {
        call_plugin_method_impl(
            &params,
            dir,
            None,
            RpcTimings {
                handshake: Duration::from_secs(2),
                increment: Duration::from_millis(800),
                total: Duration::from_secs(5),
                watchdog: WatchdogConfig {
                    timeout: Duration::from_secs(5),
                    memory_limit_bytes: 200 * 1024 * 1024,
                    poll_interval: Duration::from_millis(50),
                },
            },
        )
    }

    // ---- V6.3 进程池：同插件复用 + LRU 淘汰 ----

    #[test]
    fn process_pool_reuses_same_process() {
        if !node_available() {
            eprintln!("skip: node 不可用");
            return;
        }
        let _g = pool_test_guard();
        clear_plugin_pool_for_test();
        let dir = write_fake_plugin("reuse");
        let p = CallPluginParams {
            plugin_id: "fake-reuse".into(),
            method: "listModels".into(),
            params: json!({}),
            id: None,
            stream_event: None,
        };
        call_impl(p.clone(), &dir).expect("第一次调用应成功");
        call_impl(p.clone(), &dir).expect("第二次调用应成功（复用进程）");
        // 复用生效：池中"fake-reuse"只应有 1 个进程（若每次重 spawn 会是 2 个）
        let reuse_count = plugin_pool_entries("fake-reuse");
        assert_eq!(reuse_count, 1, "同一插件两次调用应复用同一进程，池中只应有 1 个，实际 {reuse_count}");
        std::fs::remove_dir_all(&dir).ok();
        clear_plugin_pool_for_test();
    }

    #[test]
    fn process_pool_lru_evicts_oldest_at_cap() {
        if !node_available() {
            eprintln!("skip: node 不可用");
            return;
        }
        let _g = pool_test_guard();
        clear_plugin_pool_for_test();
        let mut dirs = Vec::new();
        // 依次调用 4 个不同插件：池上限 3 → 第 4 个应淘汰最久未用的 poolA。
        // LRU 按 last_used（run_method_loop 成功返回时写入）排序，而 node 子进程
        // 的握手/响应是异步的：高负载下后调用的进程可能先完成、先入池，导致
        // last_used 与调用顺序错位，A 反而比 B 新 → 误淘汰 B（flaky）。
        // 每次调用后显式等待，让 last_used 严格按调用顺序递增，消除完成顺序竞争。
        for tag in ["poolA", "poolB", "poolC", "poolD"] {
            let dir = write_fake_plugin(tag);
            dirs.push(dir.clone());
            let p = CallPluginParams {
                plugin_id: format!("fake-{tag}"),
                method: "listModels".into(),
                params: json!({}),
                id: None,
                stream_event: None,
            };
            call_impl(p, &dir).expect("调用应成功");
            std::thread::sleep(std::time::Duration::from_millis(30));
        }
        let ids = plugin_pool_ids();
        assert_eq!(plugin_pool_len(), 3, "池应保持上限 3（防炸内存），实际池内容 {ids:?}");
        assert!(
            !plugin_pool_has("fake-poolA"),
            "最久未用的 poolA 应被 LRU 淘汰，实际池内容 {ids:?}"
        );
        assert!(plugin_pool_has("fake-poolB"), "poolB 应留存，实际池内容 {ids:?}");
        assert!(plugin_pool_has("fake-poolC"), "poolC 应留存，实际池内容 {ids:?}");
        assert!(plugin_pool_has("fake-poolD"), "poolD 应留存，实际池内容 {ids:?}");
        for d in dirs {
            std::fs::remove_dir_all(&d).ok();
        }
        clear_plugin_pool_for_test();
    }

    // ---- V6.3 load_tool：外部 skill 插件 get_system_prompt 全文按需加载 ----

    #[test]
    fn load_external_skill_prompt_returns_full_manual() {
        if !node_available() {
            eprintln!("skip: node 不可用");
            return;
        }
        let _g = pool_test_guard();
        clear_plugin_pool_for_test();
        let dir = write_fake_skill_plugin(
            "skillprobe",
            "FFmpeg：本地视频处理工具\n用法：ffmpeg -i input.mp4 -c:v libx264 output.mp4",
        );
        // load_tool 的外部插件通道：RPC 拉 get_system_prompt 全文（2s 超时降级）
        let got = load_external_skill_prompt_in(&dir, "fake-skillprobe");
        let got = got.expect("skill 插件 get_system_prompt 应返回全文");
        assert!(got.contains("FFmpeg：本地视频处理工具"), "应含手册标题");
        assert!(got.contains("ffmpeg -i"), "应含用法说明");
        std::fs::remove_dir_all(&dir).ok();
        clear_plugin_pool_for_test();
    }

    #[test]
    fn builtin_toolknit_skill_query_and_load_prompt() {
        if !node_available() {
            eprintln!("skip: node 不可用");
            return;
        }
        let _g = pool_test_guard();
        clear_plugin_pool_for_test();
        // 把真实内置 toolknit 插件复制到临时目录（隔离 %APPDATA%，结构同生产）
        let parent = std::env::temp_dir().join(format!("wte-toolknit-{}", uuid::Uuid::new_v4()));
        let src = concat!(env!("CARGO_MANIFEST_DIR"), "/plugins/web-tool-toolknit");
        let dir = parent.join("web-tool-toolknit");
        std::fs::create_dir_all(&dir).unwrap();
        for f in ["plugin.json", "index.mjs"] {
            std::fs::copy(format!("{src}/{f}"), dir.join(f)).unwrap();
        }
        // ① query_external_skills 应列出（type=skill + methods 含 get_system_prompt）
        let metas = query_external_skills_in(&parent);
        assert!(
            metas.iter().any(|m| m.id == "web-tool-toolknit"),
            "内置 toolknit 应被 query_external_skills 列出，实际 {metas:?}"
        );
        // ② load get_system_prompt 全文（RPC 拉起 index.mjs）
        let got = load_external_skill_prompt_in(&parent, "web-tool-toolknit");
        let got = got.expect("toolknit get_system_prompt 应返回全文");
        assert!(got.contains("ToolKnit"), "应含 ToolKnit 标题");
        assert!(got.contains("openTool"), "应含 openTool 调用方式");
        assert!(got.contains("pdf-to-word"), "应含工具 URL 映射");
        std::fs::remove_dir_all(&parent).ok();
        clear_plugin_pool_for_test();
    }

    #[test]
    fn load_external_skill_prompt_missing_plugin_is_none() {
        if !node_available() {
            eprintln!("skip: node 不可用");
            return;
        }
        let _g = pool_test_guard();
        clear_plugin_pool_for_test();
        let dir = write_fake_skill_plugin("skillmissing", "某手册");
        // 不存在的插件 id → 回退 None，绝不停摆主脑
        assert!(load_external_skill_prompt_in(&dir, "fake-no-such").is_none());
        std::fs::remove_dir_all(&dir).ok();
        clear_plugin_pool_for_test();
    }

    #[test]
    fn rpc_nonstream_list_models() {
        if !node_available() {
            eprintln!("skip: node 不可用");
            return;
        }
        let dir = write_fake_plugin("nonstream");
        let p = CallPluginParams {
            plugin_id: "fake-nonstream".into(),
            method: "listModels".into(),
            params: json!({}),
            id: Some(9001),
            stream_event: None,
        };
        let r = call(p, &dir).expect("非流式调用应成功");
        assert!(r.ok);
        assert_eq!(r.id, 9001);
        assert_eq!(r.result.unwrap()["models"][0], "gpt-4o");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn rpc_stream_chatstream() {
        if !node_available() {
            eprintln!("skip: node 不可用");
            return;
        }
        let dir = write_fake_plugin("stream");
        let p = CallPluginParams {
            plugin_id: "fake-stream".into(),
            method: "chatStream".into(),
            params: json!({ "messages": [{ "role": "user", "content": "写一个 C++ 贪吃蛇" }], "stream": true }),
            id: Some(9002),
            stream_event: None,
        };
        let r = call(p, &dir).expect("流式调用应成功");
        assert!(r.ok);
        assert_eq!(r.id, 9002);
        assert_eq!(r.result.unwrap()["fullText"], "写一个C++ 贪吃蛇");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn rpc_error_is_forwarded() {
        if !node_available() {
            eprintln!("skip: node 不可用");
            return;
        }
        let dir = write_fake_plugin("error");
        let p = CallPluginParams {
            plugin_id: "fake-error".into(),
            method: "boom".into(),
            params: json!({}),
            id: Some(9003),
            stream_event: None,
        };
        let r = call(p, &dir).expect("错误也应正常返回（ok=false）");
        assert!(!r.ok);
        assert_eq!(r.id, 9003);
        let err = r.error.unwrap();
        assert_eq!(err.code, "PLUGIN_RPC_INTERNAL");
        assert_eq!(err.message, "上游超时");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn runtime_undeclared_method_denied_before_rpc() {
        let dir = write_fake_plugin("mnotfound");
        let p = CallPluginParams {
            plugin_id: "fake-mnotfound".into(),
            method: "noSuchMethod".into(),
            params: json!({}),
            id: Some(9004),
            stream_event: None,
        };
        let err = call(p, &dir).expect_err("未声明方法应由宿主在拉进程前拒绝");
        assert_eq!(err.code, "PLUGIN_PERMISSION_DENIED");
        assert!(err.message.contains("noSuchMethod"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn rpc_timeout_kills_process() {
        if !node_available() {
            eprintln!("skip: node 不可用");
            return;
        }
        let dir = write_fake_plugin("hang");
        let p = CallPluginParams {
            plugin_id: "fake-hang".into(),
            method: "hang".into(),
            params: json!({}),
            id: Some(9005),
            stream_event: None,
        };
        let e = call(p, &dir).expect_err("hang 无响应应超时报错");
        assert_eq!(e.code, "PLUGIN_RPC_TIMEOUT");
        std::fs::remove_dir_all(&dir).ok();
    }

    // ---- 看门狗：超时 → PLUGIN_RPC_TIMEOUT；内存熔断 → PLUGIN_RESOURCE_EXCEEDED ----

    #[test]
    fn watchdog_timeout_cause_maps_to_rpc_timeout() {
        let e = WatchdogCause::Timeout { limit_secs: 30 }.to_error("listModels");
        assert_eq!(e.code, "PLUGIN_RPC_TIMEOUT", "超时熔断错误码");
        assert!(
            e.message.contains("listModels") && e.message.contains("30"),
            "错误详情应含方法名与时限，得到：{}",
            e.message
        );
    }

    #[test]
    fn watchdog_memory_cause_maps_to_exceeded() {
        let e = WatchdogCause::MemoryExceeded { bytes: 250 * 1024 * 1024 }.to_error("chat");
        assert_eq!(e.code, "PLUGIN_RESOURCE_EXCEEDED", "内存熔断错误码");
        assert!(
            e.message.contains("250.0 MB"),
            "错误详情应含实测内存，得到：{}",
            e.message
        );
    }

    #[test]
    fn watchdog_defaults_are_30s_and_200mb() {
        let wd = WatchdogConfig::default();
        assert_eq!(wd.timeout, Duration::from_secs(30));
        assert_eq!(wd.memory_limit_bytes, 200 * 1024 * 1024);
    }

    #[test]
    fn rpc_watchdog_timeout_kills_process() {
        if !node_available() {
            eprintln!("skip: node 不可用");
            return;
        }
        // 进程池是全局静态：本测试直调 call_plugin_method_impl（不经会加锁的 `call()`），
        // 若不持锁就会与 LRU 淘汰等测试并行互踩——多塞一个条目进池，池上限淘汰对象就错位。
        let _g = pool_test_guard();
        let dir = write_fake_plugin("wdhang");
        let p = CallPluginParams {
            plugin_id: "fake-wdhang".into(),
            method: "hang".into(),
            params: json!({}),
            id: Some(9105),
            stream_event: None,
        };
        // 看门狗 1s 超时 < 增量 5s / 总时长 10s → 看门狗应先熔断
        let e = call_plugin_method_impl(
            &p,
            &dir,
            None,
            RpcTimings {
                handshake: Duration::from_secs(2),
                increment: Duration::from_secs(5),
                total: Duration::from_secs(10),
                watchdog: WatchdogConfig {
                    timeout: Duration::from_secs(1),
                    memory_limit_bytes: 200 * 1024 * 1024,
                    poll_interval: Duration::from_millis(50),
                },
            },
        )
        .expect_err("看门狗应先于增量超时熔断");
        assert_eq!(
            e.code, "PLUGIN_RPC_TIMEOUT",
            "看门狗超时熔断应为 RPC 超时，得到：{} {}",
            e.code, e.message
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 超时熔断后绝不再发 done 终态事件（契约 §4.6 红线）。
    /// 用一个「先吐一个 delta、随后永久挂起」的插件：流式已激活，看门狗 kill 后
    /// 必须只回 PLUGIN_RPC_TIMEOUT，且 `plugin://stream` 上不得出现 `done:true` 终态帧。
    #[test]
    fn watchdog_timeout_emits_no_done_terminal() {
        if !node_available() {
            eprintln!("skip: node 不可用");
            return;
        }
        // 同上：直调 impl 会污染全局进程池，须持 POOL_TEST_LOCK 串行化。
        let _g = pool_test_guard();
        // 内联插件：handshake + hang（先发 delta，再永久挂起）
        let dir = std::env::temp_dir().join(format!(
            "wte-rpc-wdnodone-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let manifest = json!({
            "id": "fake-wdnodone",
            "name": "挂起后无终态 Provider",
            "version": "1.0.0",
            "type": "provider",
            "entry": "index.mjs",
            "runtime": "node",
            "enabled": true,
            "methods": ["handshake", "hang"],
        });
        std::fs::write(
            dir.join("plugin.json"),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();
        let script = r#"
import readline from 'readline';
const rl = readline.createInterface({ input: process.stdin, terminal: false });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
rl.on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'handshake') {
    send({ jsonrpc:'2.0', id: msg.id, result:{ contractVersion:'0.1.0', runtime:'node', methods:['handshake','hang'] } });
  } else if (msg.method === 'hang') {
    // 先吐一个增量（证明流式已激活），随后永久挂起、绝不回 done
    send({ jsonrpc:'2.0', id: msg.id, method:'hang', params:{ delta:'开始挂起' } });
  }
});
setInterval(() => {}, 1 << 30); // 保持进程存活，永不退出
"#;
        std::fs::write(dir.join("index.mjs"), script).unwrap();

        let sink = CaptureSink::new();
        let p = CallPluginParams {
            plugin_id: "fake-wdnodone".into(),
            method: "hang".into(),
            params: json!({}),
            id: Some(9107),
            stream_event: Some("plugin://stream".into()),
        };
        // 看门狗 1s 超时 < 增量 5s / 总时长 10s → 看门狗先熔断
        let e = call_plugin_method_impl(
            &p,
            &dir,
            Some(&sink),
            RpcTimings {
                handshake: Duration::from_secs(2),
                increment: Duration::from_secs(5),
                total: Duration::from_secs(10),
                watchdog: WatchdogConfig {
                    timeout: Duration::from_secs(1),
                    memory_limit_bytes: 200 * 1024 * 1024,
                    poll_interval: Duration::from_millis(50),
                },
            },
        )
        .expect_err("看门狗应熔断");
        assert_eq!(e.code, "PLUGIN_RPC_TIMEOUT", "超时熔断应为 RPC 超时");
        // 流式确实激活过（delta 已发出），证明挂起发生在流中
        let deltas = sink.stream_deltas("fake-wdnodone");
        assert!(
            deltas.iter().any(|d| d.contains("开始挂起")),
            "应已发出增量帧，得到：{deltas:?}"
        );
        // 红线：kill 后绝不再发 done 终态事件
        assert!(
            !sink.stream_done("fake-wdnodone"),
            "超时熔断后不得发射 done 终态事件，全部事件：{:?}",
            sink.all()
        );
        // 状态机应走到 crashed（kill 路径）
        assert!(
            sink.statuses("fake-wdnodone").contains(&"crashed".to_string()),
            "kill 后状态应为 crashed，得到：{:?}",
            sink.statuses("fake-wdnodone")
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn rpc_disabled_plugin_rejected() {
        let dir = write_fake_plugin("disabled");
        // 改为禁用
        let mf_path = dir.join("plugin.json");
        let mut v: Value = serde_json::from_str(&std::fs::read_to_string(&mf_path).unwrap()).unwrap();
        v["enabled"] = json!(false);
        std::fs::write(&mf_path, serde_json::to_string(&v).unwrap()).unwrap();
        let p = CallPluginParams {
            plugin_id: "fake-disabled".into(),
            method: "listModels".into(),
            params: json!({}),
            id: Some(9006),
            stream_event: None,
        };
        let e = call(p, &dir).expect_err("禁用插件应拒绝调用");
        assert_eq!(e.code, "PLUGIN_DISABLED");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn rpc_missing_entry_rejected() {
        if !node_available() {
            eprintln!("skip: node 不可用");
            return;
        }
        let dir = write_fake_plugin("noentry");
        std::fs::remove_file(dir.join("index.mjs")).unwrap();
        let p = CallPluginParams {
            plugin_id: "fake-noentry".into(),
            method: "listModels".into(),
            params: json!({}),
            id: Some(9007),
            stream_event: None,
        };
        let e = call(p, &dir).expect_err("缺入口应报错");
        assert_eq!(e.code, "PLUGIN_ENTRY_MISSING");
        std::fs::remove_dir_all(&dir).ok();
    }

    // -----------------------------------------------------------------------
    // UI 冒烟：真实 node 插件进程 → plugin://stream 流式增量 → 事件总线捕获
    // -----------------------------------------------------------------------

    #[test]
    fn smoke_stream_events_reach_bus() {
        if !node_available() {
            eprintln!("skip: node 不可用");
            return;
        }
        // 进程池是全局静态：直调 impl 须持锁，否则会污染 LRU 淘汰等并行测试的池状态。
        let _g = pool_test_guard();
        let dir = write_fake_plugin("smoke");
        let sink = CaptureSink::new();
        let p = CallPluginParams {
            plugin_id: "fake-smoke".into(),
            method: "chatStream".into(),
            params: json!({ "messages": [{ "role": "user", "content": "写一个 C++ 贪吃蛇" }], "stream": true }),
            id: Some(9101),
            stream_event: None,
        };
        let r = call_plugin_method_impl(
            &p,
            &dir,
            Some(&sink),
            RpcTimings {
                handshake: Duration::from_secs(2),
                increment: Duration::from_millis(800),
                total: Duration::from_secs(5),
                watchdog: WatchdogConfig {
                    timeout: Duration::from_secs(5),
                    memory_limit_bytes: 200 * 1024 * 1024,
                    poll_interval: Duration::from_millis(50),
                },
            },
        )
        .expect("流式调用应成功");

        // 1) 返回结果正确
        assert!(r.ok);
        assert_eq!(r.result.unwrap()["fullText"], "写一个C++ 贪吃蛇");

        // 2) 流式增量逐帧到达事件总线（delta 顺序保持）
        let deltas = sink.stream_deltas("fake-smoke");
        assert_eq!(deltas, vec!["写一个", "C++ 贪吃蛇"]);

        // 3) done 终态到达
        assert!(sink.stream_done("fake-smoke"));

        // 4) 状态机完整：running → ready → busy → idle（契约 §4.7）
        let statuses = sink.statuses("fake-smoke");
        assert!(
            statuses.contains(&"running".to_string()),
            "应发射 running 状态，实际 {statuses:?}"
        );
        assert!(
            statuses.contains(&"ready".to_string()),
            "应发射 ready 状态，实际 {statuses:?}"
        );
        assert!(
            statuses.contains(&"busy".to_string()),
            "应发射 busy 状态，实际 {statuses:?}"
        );
        assert!(
            statuses.contains(&"idle".to_string()),
            "应发射 idle 状态，实际 {statuses:?}"
        );

        // 5) 流式事件带宿主注入字段（pluginId / id / ts）
        let stream_frames = sink
            .all()
            .into_iter()
            .filter(|(ev, _)| ev == "plugin://stream")
            .collect::<Vec<_>>();
        assert!(!stream_frames.is_empty());
        let (_, first) = &stream_frames[0];
        assert_eq!(first["id"], 9101, "事件应回填请求 id");
        assert!(first["ts"].as_u64().unwrap_or(0) > 0, "事件应带时间戳");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn smoke_nonstream_status_machine() {
        if !node_available() {
            eprintln!("skip: node 不可用");
            return;
        }
        // 同上：本测试成功调用的插件进程会入池，必须持锁串行化。
        let _g = pool_test_guard();
        let dir = write_fake_plugin("smoke2");
        let sink = CaptureSink::new();
        let p = CallPluginParams {
            plugin_id: "fake-smoke2".into(),
            method: "listModels".into(),
            params: json!({}),
            id: Some(9102),
            stream_event: None,
        };
        let r = call_plugin_method_impl(
            &p,
            &dir,
            Some(&sink),
            RpcTimings {
                handshake: Duration::from_secs(2),
                increment: Duration::from_millis(800),
                total: Duration::from_secs(5),
                watchdog: WatchdogConfig {
                    timeout: Duration::from_secs(5),
                    memory_limit_bytes: 200 * 1024 * 1024,
                    poll_interval: Duration::from_millis(50),
                },
            },
        )
        .expect("非流式调用应成功");
        assert!(r.ok);
        assert_eq!(r.result.unwrap()["models"][0], "gpt-4o");
        // 非流式方法不发 stream 事件
        assert_eq!(sink.stream_deltas("fake-smoke2").len(), 0);
        let statuses = sink.statuses("fake-smoke2");
        assert!(
            statuses.contains(&"busy".to_string()) && statuses.contains(&"idle".to_string()),
            "状态机应含 busy/idle，实际 {statuses:?}"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 真实调用已安装的 `linter-win32` 插件（enabled、lint、纯数据交互、无系统命令）：
    /// 拉起 node 子进程走 JSON-RPC over stdio，验证「插件能完美生成、调用」。
    /// 插件目录不存在（未安装/非本机）时打印警告跳过，不硬断。
    /// 真实调用已安装的 `linter-win32` 插件（enabled、lint、纯数据交互、无系统命令）：
    /// 拉起 node 子进程走 JSON-RPC over stdio，验证「插件能完美生成、调用」。
    /// 依赖本地 node + 已安装插件（%APPDATA%/WebToExeLhm/plugins），在 CI 上大概率
    /// 无法复现 → 标 `#[ignore]` 只在本地手动跑（`cargo test -- --ignored`），
    /// 不进入核心测试套件。插件目录不存在时打印警告跳过，不硬断。
    #[test]
    #[ignore = "requires-toolchain: 依赖本地 node + 已安装 linter-win32 插件"]
    fn linter_win32_real_call() {
        let Some(base) = std::env::var_os("APPDATA") else {
            eprintln!("[SKIP] 无 APPDATA，跳过 linter-win32 真实调用");
            return;
        };
        let dir = std::path::PathBuf::from(base)
            .join("WebToExeLhm")
            .join("plugins")
            .join("linter-win32");
        if !dir.join("plugin.json").is_file() {
            eprintln!("[SKIP] linter-win32 插件未安装（{dir:?} 不存在），跳过真实调用验证");
            return;
        }
        // 进程池是全局静态：与其他 spawn 插件的测试串行化，避免并行竞争污染池状态。
        let _g = pool_test_guard();
        clear_plugin_pool_for_test();

        // 1) 坏代码：窗口代码却缺 CreateRoundRectRgn → 应报 error
        let bad = r#"#include <windows.h>
LRESULT CALLBACK WndProc(HWND h, UINT m, WPARAM w, LPARAM l) {
  switch (m) { case WM_PAINT: break; }
  return DefWindowProc(h, m, w, l);
}
int WINAPI WinMain(HINSTANCE i, HINSTANCE, LPSTR, int) {
  WNDCLASSEX wc = { sizeof(wc) };
  RegisterClassEx(&wc);
  CreateWindowEx(0, L"W", L"t", WS_POPUP, 0, 0, 800, 600, 0, 0, i, 0);
  return 0;
}"#;
        let params = CallPluginParams {
            plugin_id: "linter-win32".into(),
            method: "lint".into(),
            params: serde_json::json!({ "code": bad }),
            id: None,
            stream_event: None,
        };
        let res = call_plugin_method_impl(&params, &dir, None, RpcTimings::default())
            .expect("linter-win32 lint 调用应成功");
        assert!(res.ok, "lint 调用本身应成功（诊断在 result 里）");
        let result = res.result.expect("lint 应有 result");
        assert_eq!(result["ok"], serde_json::json!(false), "坏代码应 lint 失败");
        let diags = result["diagnostics"].as_array().expect("diagnostics 应为数组");
        assert!(
            diags.iter().any(|d| {
                d["severity"] == "error" && d["code"] == "missing-create-round-rect-rgn"
            }),
            "坏代码应含 missing-create-round-rect-rgn 错误诊断，实际：{diags:?}"
        );
        eprintln!(
            "[plugin-lint] ✅ 坏代码被正确拦截：{} 条诊断（{} error）",
            diags.len(),
            result["summary"]["errors"]
        );

        // 2) 好代码：含 CreateRoundRectRgn → 通过
        let good = r#"#include <windows.h>
int main() {
  HRGN r = CreateRoundRectRgn(0, 0, 800, 600, 40, 40);
  SetWindowRgn(0, r, TRUE);
  return 0;
}"#;
        let params2 = CallPluginParams {
            plugin_id: "linter-win32".into(),
            method: "lint".into(),
            params: serde_json::json!({ "code": good }),
            id: None,
            stream_event: None,
        };
        let res2 = call_plugin_method_impl(&params2, &dir, None, RpcTimings::default())
            .expect("第二次 lint 调用应成功");
        let result2 = res2.result.expect("lint 应有 result");
        assert_eq!(result2["ok"], serde_json::json!(true), "好代码应通过");
        assert_eq!(
            result2["diagnostics"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(0),
            0,
            "好代码应无诊断"
        );
        eprintln!("[plugin-lint] ✅ 好代码通过（ok=true，无诊断）");

        // 3) 进程池复用：连调 3 次应稳定（常驻进程复用不泄漏/不崩）
        for i in 0..3 {
            let p = CallPluginParams {
                plugin_id: "linter-win32".into(),
                method: "lint".into(),
                params: serde_json::json!({ "code": bad }),
                id: None,
                stream_event: None,
            };
            let r = call_plugin_method_impl(&p, &dir, None, RpcTimings::default()).unwrap();
            let rj = r.result.unwrap();
            assert_eq!(rj["ok"], serde_json::json!(false), "第 {i} 次连调应稳定返回 lint 失败");
        }
        eprintln!("[plugin-lint] ✅ 进程池复用 3 次连调稳定，无泄漏");
        // 测试结束清理进程池，避免残留真实插件进程影响其他测试。
        clear_plugin_pool_for_test();
    }
}
