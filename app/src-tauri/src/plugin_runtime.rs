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
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::{BufRead, BufReader, Write};
use std::path::{Component, Path};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Mutex, OnceLock};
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
        let mut g = busy().lock().unwrap();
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
            busy().lock().unwrap().remove(&self.plugin_id);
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

/// 按 runtime 构造启动命令（entry 为插件目录内相对路径）。
///
/// - `node`/`bun`：`<runtime> <entry>`
/// - `deno`：`deno run <entry>`
/// - `exe`：直接执行 `<entry>`
/// - `none`：纯配置包，不可拉起
pub fn spawn_command(runtime: &str, entry: &Path, plugin_dir: &Path) -> Result<Command, AppError> {
    let entry_str = entry
        .to_str()
        .ok_or_else(|| AppError::new("PLUGIN_ENTRY_MISSING", "入口路径含非 UTF-8 字符"))?;
    let mut cmd = match runtime {
        "node" => {
            let mut c = Command::new("node");
            c.arg(entry_str);
            c
        }
        "deno" => {
            let mut c = Command::new("deno");
            c.args(["run", entry_str]);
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
    cmd.current_dir(plugin_dir);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    // provider-dsh-free：注入网关环境变量（从 gateway.json 读 port/apiKey），
    // 网关未来加鉴权时插件仍能连上（防 401）；gateway.json 缺失则回退插件内默认 8787。
    if plugin_dir.file_name().and_then(|n| n.to_str()) == Some("provider-dsh-free") {
        if let Some((port, api_key)) = crate::commands::plugins::read_gateway_config() {
            cmd.env("DSH_FREE_BASE_URL", format!("http://127.0.0.1:{port}/v1"));
            cmd.env("DSH_FREE_API_KEY", api_key);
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
}

fn default_true() -> bool {
    true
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
    if !mf.enabled {
        return Err(AppError::new(
            "PLUGIN_DISABLED",
            format!("插件 {} 已被禁用", params.plugin_id),
        ));
    }
    validate_entry_rel(&mf.entry)?;
    let entry = plugin_dir.join(&mf.entry);
    if !entry.is_file() {
        return Err(AppError::new(
            "PLUGIN_ENTRY_MISSING",
            format!("入口文件缺失：{}", entry.display()),
        ));
    }

    emit_status(app, &params.plugin_id, "running", None);

    // 3. spawn 子进程
    let mut cmd = spawn_command(&mf.runtime, &entry, plugin_dir)?;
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

    // 4. 握手（5s）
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
        return Err(AppError::new("PLUGIN_PROCESS_SPAWN", format!("握手写入失败：{e}")));
    }

    match rx.recv_timeout(timings.handshake) {
        Ok(Ok(line)) => match parse_rpc_frame(&line) {
            RpcFrame::Result { .. } => {
                emit_status(app, &params.plugin_id, "ready", Some("handshake ok".into()));
            }
            RpcFrame::Error { message, .. } => {
                let _ = child.kill();
                let _ = child.wait();
                emit_status(app, &params.plugin_id, "load_failed", Some(message.clone()));
                return Err(AppError::new(
                    "PLUGIN_PROCESS_SPAWN",
                    format!("握手被拒绝：{message}"),
                ));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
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
            emit_status(app, &params.plugin_id, "load_failed", Some(e.to_string()));
            return Err(AppError::new(
                "PLUGIN_PROCESS_SPAWN",
                format!("握手读取失败：{e}"),
            ));
        }
        Err(RecvTimeoutError::Timeout) => {
            let _ = child.kill();
            let _ = child.wait();
            emit_status(app, &params.plugin_id, "load_failed", Some("握手超时".into()));
            return Err(AppError::new(
                "PLUGIN_PROCESS_SPAWN",
                "握手超时（5s 无响应）",
            ));
        }
        Err(RecvTimeoutError::Disconnected) => {
            let _ = child.kill();
            let _ = child.wait();
            emit_status(app, &params.plugin_id, "crashed", Some("插件启动即退出".into()));
            return Err(AppError::new("PLUGIN_RPC_INTERNAL", "插件进程提前退出，未回握手"));
        }
    }

    // 5. 方法调用
    let req_id = params.id.unwrap_or_else(next_rpc_id);
    let req = build_rpc_request(req_id, &params.method, &params.params);
    if let Err(e) = stdin.write_all(req.as_bytes()).and_then(|_| stdin.flush()) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(AppError::new("PLUGIN_RPC_INTERNAL", format!("请求写入失败：{e}")));
    }
    emit_status(app, &params.plugin_id, "busy", None);
    let stream_ev = params
        .stream_event
        .clone()
        .unwrap_or_else(|| "plugin://stream".to_string());

    // —— 插件沙盒看门狗：超时 30s / 内存 200MB → kill + PLUGIN_RESOURCE_EXCEEDED ——
    // 看门狗线程只做检测（时长/内存），通过 channel 通知本线程执行 kill，
    // 避免跨线程共享 Child 所有权。主线程收尾 drop(tx) 后看门狗自动退出。
    let wd_cfg = timings.watchdog;
    let (wd_tx, wd_rx) = mpsc::channel::<WatchdogEvent>();
    let wd_handle = start_watchdog(child.id(), wd_cfg, wd_tx.clone());
    // 检测节拍：取看门狗轮询间隔与增量间隔的较小者，保证既不漏熔断也不漏增量超时。
    let poll = wd_cfg.poll_interval.min(timings.increment);

    let start = Instant::now();
    let mut last_frame_at = Instant::now();
    let mut last_result: Option<Value> = None;
    let mut last_error: Option<PluginRpcError> = None;

    loop {
        // A) 看门狗熔断（最先检查：即使 stdout 阻塞也要先处理资源超限）
        if let Ok(ev) = wd_rx.try_recv() {
            if let WatchdogEvent::Tripped(cause) = ev {
                let _ = child.kill();
                let _ = child.wait();
                emit_status(app, &params.plugin_id, "crashed", Some("资源超限".into()));
                return Err(cause.to_error(&params.method));
            }
            // Exited：进程已退出，继续循环由 Disconnected 分支接管
        }
        // B) 总时长上限
        if start.elapsed() > timings.total {
            let _ = child.kill();
            let _ = child.wait();
            emit_status(app, &params.plugin_id, "crashed", Some("总时长超限".into()));
            return Err(AppError::new(
                "PLUGIN_RPC_TIMEOUT",
                format!("插件 {} 调用超时（总时长 > {:?}）", params.method, timings.total),
            ));
        }
        // C) 增量帧间隔上限
        if last_frame_at.elapsed() > timings.increment {
            let _ = child.kill();
            let _ = child.wait();
            emit_status(app, &params.plugin_id, "crashed", Some("增量间隔超时".into()));
            return Err(AppError::new(
                "PLUGIN_RPC_TIMEOUT",
                format!(
                    "插件 {} 增量间隔 > {:?}，已终止",
                    params.method, timings.increment
                ),
            ));
        }
        match rx.recv_timeout(poll) {
            Ok(Ok(line)) => {
                last_frame_at = Instant::now();
                match parse_rpc_frame(&line) {
                    RpcFrame::Delta { delta, .. } => {
                        emit_stream(
                            app,
                            &stream_ev,
                            &params.plugin_id,
                            req_id,
                            json!({ "delta": delta }),
                        );
                    }
                    RpcFrame::Done { result, .. } => {
                        emit_stream(
                            app,
                            &stream_ev,
                            &params.plugin_id,
                            req_id,
                            json!({ "done": true, "result": result }),
                        );
                        last_result = result;
                        break;
                    }
                    RpcFrame::Result { result, .. } => {
                        last_result = Some(result);
                        break;
                    }
                    RpcFrame::Error {
                        code, message, data, ..
                    } => {
                        last_error = Some(PluginRpcError {
                            code: map_rpc_error(code, &message),
                            message,
                            detail: data.map(|d| d.to_string()),
                        });
                        break;
                    }
                    RpcFrame::Malformed(_) => {
                        // 畸形帧跳过，继续等待有效帧
                        continue;
                    }
                }
            }
            Ok(Err(e)) => {
                let _ = child.kill();
                let _ = child.wait();
                emit_status(app, &params.plugin_id, "crashed", Some(e.to_string()));
                return Err(AppError::new(
                    "PLUGIN_RPC_INTERNAL",
                    format!("stdout 读取失败：{e}"),
                ));
            }
            Err(RecvTimeoutError::Timeout) => {
                // 无新帧：回到循环顶部检查看门狗 / 总时长 / 增量间隔
                continue;
            }
            Err(RecvTimeoutError::Disconnected) => {
                // stdout EOF 且未回终态 → 进程崩溃 / 提前退出
                let _ = child.kill();
                let _ = child.wait();
                emit_status(app, &params.plugin_id, "crashed", Some("stdout 提前关闭".into()));
                return Err(AppError::new(
                    "PLUGIN_RPC_INTERNAL",
                    "插件进程提前退出，未返回终态",
                ));
            }
        }
    }

    // 6. 收尾：kill 进程、停看门狗、join 读/stderr 线程
    let _ = child.kill();
    let _ = child.wait();
    // 停看门狗：drop 发送端 → 看门狗下一次 send 失败退出（≤ 1 个 poll_interval）。
    drop(wd_tx);
    let _ = wd_handle.join();
    let _ = stdout_join.join();
    let stderr = stderr_join.join().unwrap_or_default();

    // 非零 stderr 仅在失败时附加说明
    let mut detail = None;
    if !stderr.trim().is_empty() && last_error.is_some() {
        let tail: String = stderr.chars().rev().take(200).collect::<Vec<_>>().into_iter().rev().collect();
        detail = Some(format!("stderr: {}", tail.trim()));
    }

    emit_status(app, &params.plugin_id, "idle", None);

    Ok(match last_error {
        Some(e) => CallPluginResult::err(
            &params.plugin_id,
            req_id,
            &e.code,
            e.message,
            detail.or(e.detail),
        ),
        None => CallPluginResult::ok(&params.plugin_id, req_id, last_result),
    })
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
        if let Some(last) = *cooldown.lock().unwrap() {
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
        .unwrap();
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
pub fn load_external_skill_prompt(id: &str) -> Option<String> {
    load_external_skill_prompt_in(&crate::commands::plugins::plugins_dir(), id)
}

/// 可注入插件目录的版本（生产走公开版；单元测试传临时目录以隔离 %APPDATA%）。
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
            self.events.lock().unwrap().clone()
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
            self.events.lock().unwrap().push((event.to_string(), payload));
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
    fn spawn_command_none_runtime_errors() {
        let e = spawn_command("none", Path::new("x"), Path::new(".")).unwrap_err();
        assert_eq!(e.code, "PLUGIN_UNSUPPORTED_RUNTIME");
    }

    #[test]
    fn spawn_command_unknown_runtime_errors() {
        let e = spawn_command("perl", Path::new("x"), Path::new(".")).unwrap_err();
        assert_eq!(e.code, "PLUGIN_UNSUPPORTED_RUNTIME");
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

    fn call(params: CallPluginParams, dir: &Path) -> Result<CallPluginResult, AppError> {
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
    fn rpc_method_not_found() {
        if !node_available() {
            eprintln!("skip: node 不可用");
            return;
        }
        let dir = write_fake_plugin("mnotfound");
        let p = CallPluginParams {
            plugin_id: "fake-mnotfound".into(),
            method: "noSuchMethod".into(),
            params: json!({}),
            id: Some(9004),
            stream_event: None,
        };
        let r = call(p, &dir).expect("method not found 应正常返回");
        assert!(!r.ok);
        assert_eq!(r.id, 9004);
        assert_eq!(r.error.unwrap().code, "PLUGIN_RPC_METHOD_NOT_FOUND");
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
}
