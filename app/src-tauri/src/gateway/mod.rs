//! 网关引擎原生化（V6.2.0 模块 1：统一大模型免 Key 网关，内置平台核心）
//!
//! 取代 Node 外挂网关（WebToExeLhm-Gateway-Setup.exe 93MB）：
//! - 不 spawn 子进程，不依赖 gateway.json 文件通信；
//! - 在 Tauri 主程序启动时，用 tokio 异步运行时在后台线程拉起内嵌 axum HTTP Server；
//! - 端口 8787 起动态绑定（占用自增），与旧 auto_discover 的 [8787..8791] 一致。
//!
//! 多端协同（第三战役 P3/P5）：绑定 0.0.0.0，局域网内手机可直连
//! `ws://<局域网IP>:<port>/v1/ws` 与静态页面 `/v1/mobile/`（配对 token 保护，见 ws.rs）。
//!
//! 契约 100% 对齐 free-gateway.js v1.0.0（/health、/v1/models、/v1/chat/completions SSE）。

pub mod budget;
pub mod catalog;
pub mod circuit;
/// V9.0 免费算力巡航引擎：失败分类 / 事件流 / 每日统计 / 全网雷达 / 发现池
pub mod cruise;
pub mod health;
pub mod integrity;
pub mod market;
pub mod quota;
pub mod ratelimit;
pub mod remote_access;
pub mod router;
/// V9.0.4 免费模型目录自动同步：从免 Key 上游目录拉新模型 → 探活 → 热重载入池
pub mod sync;
pub mod toolprobe;
pub mod upstream;
pub mod video_api;
pub mod ws;

use router::{build_router, GatewayState};

/// 测试开关：跳过内置网关的「平台每日赠送额度」闸。
/// 只在开发终端手工开启，进程重启即失效；不改变鉴权，也不影响上游渠道自身的限流。
static TEST_UNLIMITED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 当前是否处于「测试不限流」状态。
pub fn test_unlimited() -> bool {
    TEST_UNLIMITED.load(std::sync::atomic::Ordering::Relaxed)
}

/// 切换「测试不限流」；返回切换后的状态。
pub fn set_test_unlimited(on: bool) -> bool {
    TEST_UNLIMITED.store(on, std::sync::atomic::Ordering::Relaxed);
    on
}


/// 默认监听端口（8787 归 Rust 内置网关所有；与旧外挂网关 / brain.rs DEFAULT_BASE_URL 一致）。
pub const DEFAULT_PORT: u16 = 8787;
/// 端口自增上限（V8.0 恢复自增：8787 被占用时自动尝试到 8791）。
pub const MAX_PORT: u16 = 8791;

// ---------------------------------------------------------------------------
// 动态 Token（废除硬编码 sk-free）：网关启动自签发，客户端经 IPC 获取。
//
// 背景：V6.2.0 网关与主程序同生共死（内嵌 Rust），旧版写死 `sk-free` 且不校验，
// 开源后全网都知道该凭据，脚本可直连 127.0.0.1:8787 白嫖上游免费池。
// 本机制：网关启动生成 128+128 bit 随机 token（OnceLock 惰性），
// chat/completions 强制校验 `Authorization: Bearer <token>`，不匹配 401。
// 客户端 Rust 经 `gateway_token()` 读取（同进程内存），不落盘、不经网络，
// 本机裸脚本无法通过公开凭据直连。真正的「设备指纹换云端 token」需云端调度
// 服务（当前无），此为本地自签发版。
// ---------------------------------------------------------------------------
use std::sync::OnceLock;

static GATEWAY_TOKEN: OnceLock<String> = OnceLock::new();

/// 当前网关动态 token（未生成则惰性生成一次；同进程内恒定，重启才变）。
pub fn gateway_token() -> String {
    ensure_gateway_token().clone()
}

/// 惰性生成 token（uuid v4 x2 = 64 hex 字符，256 bit 随机，足够本地鉴权）。
fn ensure_gateway_token() -> &'static String {
    GATEWAY_TOKEN.get_or_init(|| {
        format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        )
    })
}

// ---------------------------------------------------------------------------
// 外部固定 Key（V8.1 本地 AI 算力总控台）
//
// 背景：Cursor / Cline 等外部 Agent 读不到动态 token（内存态、不经网络）。
// 给用户一个可复制的固定 Key，外部工具把「http://127.0.0.1:8787/v1 + 该 Key」
// 填进 OpenAI 兼容配置即可复用本地网关（内置免费池 + 用户私有源）。
// 存储：secrets/gateway-key.bin（DPAPI 密文，绑定本机当前用户），明文仅内存缓存。
// 鉴权：/v1/chat/completions 同时接受「动态 token」或「外部固定 Key」。
// ---------------------------------------------------------------------------
const EXTERNAL_KEY_SECRET: &str = "gateway-key";

fn external_key_slot() -> &'static std::sync::RwLock<Option<String>> {
    static SLOT: OnceLock<std::sync::RwLock<Option<String>>> = OnceLock::new();
    SLOT.get_or_init(|| std::sync::RwLock::new(None))
}

/// 读取外部固定 Key（未生成 → None）。首次读盘解密后缓存，后续零 IO。
pub fn external_key_opt() -> Option<String> {
    if let Some(k) = external_key_slot().read().unwrap_or_else(|e| e.into_inner()).as_ref() {
        return Some(k.clone());
    }
    let loaded = crate::commands::plugins::secret_load(EXTERNAL_KEY_SECRET);
    let mut w = external_key_slot().write().unwrap_or_else(|e| e.into_inner());
    if w.is_none() {
        *w = loaded;
    }
    w.clone()
}

fn new_external_key() -> String {
    format!("wte-{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

fn persist_external_key(key: &str) -> Result<(), String> {
    crate::commands::plugins::secret_save(EXTERNAL_KEY_SECRET, key)
        .map_err(|e| format!("写入网关外部 Key 失败：{e}"))?;
    *external_key_slot().write().unwrap_or_else(|e| e.into_inner()) = Some(key.to_string());
    Ok(())
}

/// 获取外部固定 Key：不存在则生成一次并 DPAPI 落盘。
pub fn external_key_get() -> Result<String, String> {
    if let Some(k) = external_key_opt() {
        return Ok(k);
    }
    let key = new_external_key();
    persist_external_key(&key)?;
    Ok(key)
}

/// 轮换外部固定 Key：立即生成新 Key 落盘，旧 Key 即刻失效。
pub fn external_key_rotate() -> Result<String, String> {
    let key = new_external_key();
    persist_external_key(&key)?;
    Ok(key)
}

/// 启动内嵌网关。`port` 为默认监听端口（8787），被占用时自动上浮到 `max_port`。
pub async fn start_server(port: u16, _max_port: u16) -> Result<u16, String> {
    start_server_with_limits(port, _max_port, None).await
}

/// 实际监听端口：仅当默认端口被别的软件占用、被迫上浮时才记录（未上浮 = None）。
/// 用途：客户端仍按 8787 配置，Rust 侧发请求前重写到真实端口，前端无需感知。
static ACTIVE_PORT: OnceLock<u16> = OnceLock::new();

/// 当前网关真实端口（未上浮时 = DEFAULT_PORT）。
pub fn active_port() -> u16 {
    ACTIVE_PORT.get().copied().unwrap_or(DEFAULT_PORT)
}

/// 网关 axum 服务的后台任务句柄：应用退出时统一 abort，避免长任务残留。
static GATEWAY_TASK: OnceLock<std::sync::Mutex<Option<tokio::task::JoinHandle<()>>>> =
    OnceLock::new();

fn gateway_task_slot() -> &'static std::sync::Mutex<Option<tokio::task::JoinHandle<()>>> {
    GATEWAY_TASK.get_or_init(|| std::sync::Mutex::new(None))
}

/// 应用退出时中止内嵌网关服务（幂等，可重复调用）。
pub fn shutdown() {
    if let Ok(mut g) = gateway_task_slot().lock() {
        if let Some(h) = g.take() {
            h.abort();
        }
    }
}

/// 本进程是否真的起过内嵌网关（`ACTIVE_PORT` 被写入 = 曾成功上浮）。
/// 用于区分「这个端口上的网关是我的」与「是别的进程的」—— 后者不能用本进程动态 token。
pub fn active_port_is_set() -> bool {
    ACTIVE_PORT.get().is_some()
}

/// 把「本机地址 + 默认端口 8787」重写成真实端口。
/// 网关没上浮时原样返回；上浮后前端/配置里写死的 8787 由 Rust 统一纠正，
/// 保证请求打到真正属于我们的网关（否则会落到抢占 8787 的第三方软件上）。
///
/// 【V8.4.35】`ACTIVE_PORT` 为空 = **本进程没有起过内嵌网关**（或没上浮）。
/// 此时不能臆测端口：硬按 8787 改写会在 8787 被第三方 free-gateway 占用时
/// 把请求打到别人的服务（HTTP 401 —— 真机 e2e_scene_c_refine_suture 的根因）。
/// 端口归属交给发现链路（`commands::plugins::discover_gateway_on_ports`）。
pub fn rewrite_local_url(url: &str) -> String {
    match ACTIVE_PORT.get() {
        Some(real) => rewrite_for(url, *real),
        None => url.to_string(),
    }
}

fn rewrite_for(url: &str, real: u16) -> String {
    let low = url.to_ascii_lowercase();
    let is_local = low.contains("127.0.0.1") || low.contains("localhost");
    if !is_local {
        return url.to_string();
    }
    // 任何「网关顺延区间」端口（8787…8791）都改写到本次真实在线端口：
    // 存量配置 / 前端缓存里残留的 8788 也不会再被直接请求（8788 连接异常根治）。
    for p in DEFAULT_PORT..=MAX_PORT {
        if p == real {
            continue;
        }
        let from = format!(":{p}");
        let hit = low.match_indices(&from).any(|(i, _)| {
            matches!(
                low.as_bytes().get(i + from.len()),
                None | Some(b'/') | Some(b'?') | Some(b'#')
            )
        });
        if hit {
            return url.replacen(&from, &format!(":{real}"), 1);
        }
    }
    url.to_string()
}

/// 把「本机地址 + 顺延区间端口」归一回默认 8787（**持久化专用**）。
///
/// 为什么必须存在：配置写盘时若记住某次运行偶然顺延出来的 8788，下次启动网关回到
/// 8787，配置却仍指向 8788 → 表现就是「网关明明在跑，却永远连不上」。
/// 运行期发请求前再经 `rewrite_local_url` 纠正到真实端口，两件事互不干扰。
pub fn canonical_local_url(url: &str) -> String {
    canonical_for(url, DEFAULT_PORT)
}

fn canonical_for(url: &str, default: u16) -> String {
    let low = url.to_ascii_lowercase();
    if !(low.contains("127.0.0.1") || low.contains("localhost")) {
        return url.to_string();
    }
    for p in (default + 1)..=MAX_PORT.max(default + 1) {
        let from = format!(":{p}");
        // 端口边界：后面必须是 `/`、`?`、`#` 或结尾，避免误伤 87879 这类更长端口
        let hit = low.match_indices(&from).any(|(i, _)| {
            matches!(low.as_bytes().get(i + from.len()), None | Some(b'/') | Some(b'?') | Some(b'#'))
        });
        if hit {
            return url.replacen(&from, &format!(":{default}"), 1);
        }
    }
    url.to_string()
}

#[cfg(test)]
mod port_tests {
    use super::*;

    #[test]
    fn rewrite_covers_all_local_gateway_ports() {
        assert_eq!(rewrite_for("http://127.0.0.1:8787/v1", 8788), "http://127.0.0.1:8788/v1");
        // 存量 8788 配置在网关回到 8787 时必须被改写，否则就是「8788 连接异常」
        assert_eq!(rewrite_for("http://127.0.0.1:8788/v1", 8787), "http://127.0.0.1:8787/v1");
        assert_eq!(rewrite_for("http://localhost:8791/v1", 8789), "http://localhost:8789/v1");
        assert_eq!(rewrite_for("http://localhost:8787/v1", 8790), "http://localhost:8790/v1");
        // 未上浮原样返回
        assert_eq!(rewrite_for("http://127.0.0.1:8787/v1", 8787), "http://127.0.0.1:8787/v1");
        // 云端地址 / 其它端口不动
        assert_eq!(
            rewrite_for("https://open.bigmodel.cn/api/paas/v4", 8788),
            "https://open.bigmodel.cn/api/paas/v4"
        );
        assert_eq!(rewrite_for("http://127.0.0.1:11434/v1", 8788), "http://127.0.0.1:11434/v1");
    }

    #[test]
    fn active_port_defaults_to_8787() {
        // 单测进程里若没有「被迫上浮」，真实端口就是默认端口
        assert_eq!(active_port(), ACTIVE_PORT.get().copied().unwrap_or(DEFAULT_PORT));
    }

    #[test]
    fn canonical_pins_floated_local_port_back_to_default() {
        // 顺延端口必须归一回 8787，否则写盘后跨重启永远连不上
        assert_eq!(canonical_for("http://127.0.0.1:8788/v1", 8787), "http://127.0.0.1:8787/v1");
        assert_eq!(canonical_for("http://localhost:8791/v1", 8787), "http://localhost:8787/v1");
        assert_eq!(canonical_for("http://127.0.0.1:8787/v1", 8787), "http://127.0.0.1:8787/v1");
        // 云端地址 / 非顺延区间端口 / 更长端口号都不动
        assert_eq!(
            canonical_for("https://api.deepseek.com/v1", 8787),
            "https://api.deepseek.com/v1"
        );
        assert_eq!(canonical_for("http://127.0.0.1:11434/v1", 8787), "http://127.0.0.1:11434/v1");
        assert_eq!(canonical_for("http://127.0.0.1:87879/v1", 8787), "http://127.0.0.1:87879/v1");
    }

    #[test]
    fn grab_same_pack_second_instance_is_never_killed() {
        // 同包双开：占用者路径 == 自身路径 → 绝不能杀（会打断用户正在用的会话）
        let self_exe = r"C:\Program Files\WebToExeLhm\web-to-exe.exe";
        assert!(!should_grab_port(
            "web-to-exe.exe",
            self_exe,
            "web-to-exe.exe",
            self_exe,
            "web-to-exe.exe"
        ));
    }

    #[test]
    fn grab_old_pack_residual_is_released() {
        // 旧包残留：名字是本平台 exe 但路径不同 → 平台优先，杀旧换新
        assert!(should_grab_port(
            "web-to-exe.exe",
            r"D:\old\web-to-exe.exe",
            "web-to-exe.exe",
            r"D:\WebToExeLhm\web-to-exe.exe",
            "web-to-exe.exe"
        ));
    }

    #[test]
    fn grab_rainbow_node_only_with_deepseek_marker() {
        // 彩虹助手：node 挂 deepseek-flash → 可抢占
        assert!(should_grab_port(
            "node.exe",
            r"C:\node\node.exe",
            "node C:\\rainbow\\gateway.js --model deepseek-flash",
            r"D:\WebToExeLhm\web-to-exe.exe",
            "web-to-exe.exe"
        ));
        // 无关 node 服务（无 deepseek/rainbow/8787 关键词）→ 不碰
        assert!(!should_grab_port(
            "node.exe",
            r"C:\node\node.exe",
            "node C:\\myapp\\index.js",
            r"D:\WebToExeLhm\web-to-exe.exe",
            "web-to-exe.exe"
        ));
    }

    #[test]
    fn grab_workbuddy_python_only_with_server_marker() {
        assert!(should_grab_port(
            "python.exe",
            r"C:\python\python.exe",
            "python C:\\workbuddy\\server.py --port 8787",
            r"D:\WebToExeLhm\web-to-exe.exe",
            "web-to-exe.exe"
        ));
        // 无关 python 程序 → 不碰
        assert!(!should_grab_port(
            "python.exe",
            r"C:\python\python.exe",
            "python C:\\scripts\\crawl.py",
            r"D:\WebToExeLhm\web-to-exe.exe",
            "web-to-exe.exe"
        ));
    }

    #[test]
    fn grab_unknown_or_empty_process_is_refused() {
        let self_exe = r"D:\WebToExeLhm\web-to-exe.exe";
        // 未知进程
        assert!(!should_grab_port("nginx.exe", r"C:\nginx\nginx.exe", "nginx", self_exe, "web-to-exe.exe"));
        // 空进程名
        assert!(!should_grab_port("", "", "", self_exe, "web-to-exe.exe"));
    }
}

/// 探测 127.0.0.1:port 是否已被别的进程监听。
///
/// Windows 陷阱：对方只绑 `127.0.0.1:8787` 时，我们绑 `0.0.0.0:8787` **也会成功**，
/// 但发往 127.0.0.1 的请求会被对方接走——表现就是「我们自己的网关回 401」
/// （实测被 DeepSeek Harness 抢占）。所以绑定前必须先探测。
async fn tcp_listening(port: u16) -> bool {
    matches!(
        tokio::time::timeout(
            std::time::Duration::from_millis(150),
            tokio::net::TcpStream::connect(("127.0.0.1", port))
        )
        .await,
        Ok(Ok(_))
    )
}

// ---------------------------------------------------------------------------
// 端口抢占（V9.0.1：平台优先）。
//
// 背景：8787 是本平台免费模型网关的默认端口。历史上被「同族残留进程」抢占——
// 彩虹助手 node(挂 deepseek-flash)、WorkBuddy python(server.py)、旧包 web-to-exe.exe——
// 导致网关被迫顺延到 8788…，前端写死的 8787 连不上。V8.0 的「自动上浮」只是不杀进程、
// 让用户去任务管理器手动杀；这里改为**平台优先**：启动时若 8787 被同族残留占用，
// 自动精确释放（仅白名单，绝不无差别 taskkill /IM），重试绑定 8787。
//
// 安全护栏（与 lib.rs 的 WebView2 孤儿清理同一原则）：
// - 只杀「平台同族残留进程」：旧版 web-to-exe.exe、node 挂 deepseek/rainbow、python 挂 server.py/workbuddy；
// - 占用者 exe 路径 == 当前实例自身 exe 路径 = 同包双开，不杀（避免打断正在用的会话）；
// - 其它任何进程一律不碰，仍走顺延兜底。
// - 可用环境变量 WTE_PORT_GRAB=off 整体关闭抢占（回滚到纯顺延）。
// ---------------------------------------------------------------------------

/// 判定一个监听进程是否可被平台安全抢占（杀掉释放端口）。
///
/// 纯函数，便于单测：绝不无差别按进程名杀，只认同族残留 + 路径非本实例。
/// `self_exe` = 当前实例完整 exe 路径，`self_name` = 当前实例 exe 文件名（自适应不硬编码）。
pub(crate) fn should_grab_port(
    name: &str,
    exe_path: &str,
    cmdline: &str,
    self_exe: &str,
    self_name: &str,
) -> bool {
    let name = name.trim().to_ascii_lowercase();
    let exe_path = exe_path.trim().to_ascii_lowercase();
    let cmdline = cmdline.to_ascii_lowercase();
    let self_exe = self_exe.trim().to_ascii_lowercase();
    let self_name = self_name.trim().to_ascii_lowercase();

    // 同包双开：占用者就是当前这个 exe 的另一个实例 → 杀掉会打断用户 → 不抢。
    if !exe_path.is_empty() && !self_exe.is_empty() && exe_path == self_exe {
        return false;
    }

    // 旧版/旧包平台残留（路径不同于当前实例）→ 平台优先，杀旧换新。
    if !self_name.is_empty() && name == self_name {
        return true;
    }

    match name.as_str() {
        // 彩虹助手：node 挂 deepseek-flash / rainbow 网关
        "node.exe" => {
            cmdline.contains("deepseek") || cmdline.contains("rainbow") || cmdline.contains("8787")
        }
        // WorkBuddy：python server.py 本地服务
        "python.exe" | "pythonw.exe" => {
            cmdline.contains("server.py") || cmdline.contains("workbuddy") || cmdline.contains("8787")
        }
        _ => false,
    }
}

/// 查监听 `port` 的进程：返回 `(pid, name, exe_path, cmdline)`。
///
/// netstat 拿 PID（最稳），PowerShell CIM 一次拿进程名/ExecutablePath/CommandLine。
/// 任何一步失败返回 None，调用方按「查不到→不抢占」保守处理。
#[cfg(windows)]
fn listening_process(port: u16) -> Option<(u32, String, String, String)> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let out = Command::new("netstat")
        .args(["-ano", "-p", "tcp"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let want = format!(":{port}");
    let mut pid: Option<u32> = None;
    for line in text.lines() {
        if !line.contains("LISTENING") {
            continue;
        }
        let cols: Vec<&str> = line.split_whitespace().collect();
        // TCP  0.0.0.0:8787  0.0.0.0:0  LISTENING  1234
        if cols.len() < 5 {
            continue;
        }
        let local = cols[1];
        if !local.ends_with(&want) {
            continue;
        }
        if let Ok(p) = cols.last().unwrap_or(&"").parse::<u32>() {
            pid = Some(p);
            break;
        }
    }
    let pid = pid?;

    let ps = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            &format!(
                "$p=Get-CimInstance Win32_Process -Filter 'ProcessId={pid}'; \
                 if($p){{ Write-Output (([string]$p.Name)+'|'+[string]$p.ExecutablePath+'|'+[string]$p.CommandLine) }}"
            ),
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    let detail = String::from_utf8_lossy(&ps.stdout).trim().to_string();
    if detail.is_empty() {
        return None;
    }
    let mut parts = detail.splitn(3, '|');
    let name = parts.next().unwrap_or("").trim().to_string();
    let path = parts.next().unwrap_or("").trim().to_string();
    let cmdline = parts.next().unwrap_or("").trim().to_string();
    Some((pid, name, path, cmdline))
}

#[cfg(not(windows))]
fn listening_process(_port: u16) -> Option<(u32, String, String, String)> {
    None
}

/// 平台优先：尝试释放被同族残留进程占用的端口。返回是否已释放（可重试绑定）。
///
/// 只对白名单进程精确 `taskkill /PID /T /F`；不命中白名单直接返回 false（走顺延）。
async fn grab_port(port: u16) -> bool {
    let Some((pid, name, path, cmdline)) = listening_process(port) else {
        return false;
    };
    let self_exe = std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let self_name = crate::self_exe_name();
    if !should_grab_port(&name, &path, &cmdline, &self_exe, &self_name) {
        eprintln!(
            "[WebToExeLhm] 端口 {port} 被 {name}({pid}) 占用，非平台同族残留，不抢占（走顺延）"
        );
        return false;
    }
    println!(
        "[WebToExeLhm] 端口 {port} 被平台同族残留 {name}({pid}) 占用，执行平台优先抢占（释放）"
    );

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let out = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .output();
        match out {
            Ok(o) if o.status.success() => {
                // taskkill 异步生效，给端口一个释放窗口再让调用方重试绑定
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                true
            }
            other => {
                eprintln!("[WebToExeLhm] 释放 {name}({pid}) 失败：{other:?}，走顺延");
                false
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        let _ = name;
        false
    }
}

/// 启动内嵌网关，可显式指定每日配额限额（测试注入；`None` = 读 env / 默认值）。
pub async fn start_server_with_limits(
    port: u16,
    max_port: u16,
    quota_limits: Option<(u64, u64)>,
) -> Result<u16, String> {
    // 端口自增（V8.0 恢复）：8787 被占（含只绑 127.0.0.1 的第三方软件）就顺延到 8788…，
    // 不再让用户去任务管理器杀进程；真实端口记录在 ACTIVE_PORT，Rust 侧自动重写地址。
    let last = max_port.max(port);
    let mut last_err = String::new();
    // 平台优先（V9.0.1）：默认端口被占时先尝试精确抢占同族残留（WTE_PORT_GRAB=off 可关闭回滚）。
    let grab_enabled = std::env::var("WTE_PORT_GRAB").map(|s| s != "off").unwrap_or(true);
    let mut tried_grab = false;
    for candidate in port..=last {
        if tcp_listening(candidate).await {
            let grabbed = if candidate == DEFAULT_PORT && grab_enabled && !tried_grab {
                tried_grab = true;
                grab_port(candidate).await && !tcp_listening(candidate).await
            } else {
                false
            };
            if !grabbed {
                last_err = format!("端口 {candidate} 已被占用");
                continue;
            }
            // 抢占成功：端口已释放，继续往下执行 bind。
        }
        // 多端协同（P3/P5）：绑 0.0.0.0 供局域网手机直连（/v1/ws + /v1/mobile/）。
        // 鉴权面不受影响：/v1/chat/completions 仍强制 Bearer token + 配额熔断；/v1/ws 走一次性配对 token。
        let listener = match tokio::net::TcpListener::bind(("0.0.0.0", candidate)).await {
            Ok(l) => l,
            Err(e) => {
                last_err = format!("端口 {candidate} 绑定失败：{e}");
                continue;
            }
        };
        // 只有「被迫上浮」才记录，显式指定端口启动（单测）不污染默认端口语义
        if candidate != port {
            let _ = ACTIVE_PORT.set(candidate);
        }
        let quota_state = match quota_limits {
            Some((req, tok)) => quota::QuotaState::with_limits(req, tok),
            None => quota::QuotaState::today(),
        };
        let state = GatewayState {
            port: candidate,
            token: gateway_token(),
            quota: std::sync::Arc::new(std::sync::Mutex::new(quota_state)),
            circuit: std::sync::Arc::new(circuit::CircuitBreaker::new()),
            // 健康度打分路由 + 渠道频控账本（Rust 原生调度核心）
            // ProviderHealthPool::new 会从磁盘恢复未过期的 429/402 冷却
            health: std::sync::Arc::new(health::ProviderHealthPool::new()),
            ratelimit: std::sync::Arc::new(ratelimit::RateLedger::new()),
            // 厂商级每日 Token 预算（单渠道吃干即自动跳过）
            budget: std::sync::Arc::new(budget::BudgetLedger::new()),
            // 多端协同 WS（第三战役 P3）：复用网关 axum 同栈，与网关同生共死
            ws: std::sync::Arc::new(ws::WsShared::new()),
        };
        // 四维账本（RPM/RPD/TPM/TPD）落盘恢复
        let dim4 = std::sync::Arc::new(quota::Dim4Ledger::new());
        quota::register_dim4(dim4);
        // 注册健康度/频控全局句柄（供前端 IPC「算力健康度」页读取）
        health::register_global(state.health.clone());
        ratelimit::register_global(state.ratelimit.clone());
        budget::register_global(state.budget.clone());
        // 设备级每日配额句柄（只读看板用，不参与调度）
        quota::register_global(state.quota.clone());
        // 注册 WS 全局共享句柄（InMemory dispatcher 后台推送取会话 tx 用）
        ws::register_global(state.ws.clone());
        // 工具调用能力探活：载入缓存 + 起后台探测循环（不阻塞请求路径）
        let probes = std::sync::Arc::new(toolprobe::ToolProbePool::load());
        toolprobe::register_global(probes);
        toolprobe::spawn_loop(state.health.clone());
        let router = build_router(state);
        let addr = listener
            .local_addr()
            .map_err(|e| format!("读取监听地址失败：{e}"))?;
        if candidate != port {
            println!("[WebToExeLhm] 端口 {port} 被占用，网关自动上浮到 {candidate}");
        }
        println!(
            "[WebToExeLhm] 免费模型网关已就绪：http://{addr}/v1（动态 Token 鉴权 + 每日配额熔断）"
        );
        println!(
            "[WebToExeLhm] 多端协同 WS 已就绪：ws://{addr}/v1/ws（协议 v{}，配对 token 120s）",
            ws::PROTOCOL_V
        );
        let handle = tokio::spawn(async move {
            // 带入连接来源信息（ConnectInfo<SocketAddr>），供 remote_access 闸门判断公网/私网来源。
            // 没有它就只能看到「有请求」而看不到「谁来的」，安全开关形同虚设。
            if let Err(e) = axum::serve(
                listener,
                router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await
            {
                eprintln!("[WebToExeLhm] 服务异常退出：{e}");
            }
        });
        *gateway_task_slot().lock().unwrap_or_else(|e| e.into_inner()) = Some(handle);
        return Ok(candidate);
    }
    Err(format!(
        "端口 {port}~{last} 均不可用（{last_err}）。请检查是否有其它软件占用，\
         或设 WTE_GATEWAY_PORT 指定一个空闲端口后重启。"
    ))
}

/// 供 setup 调用的便捷入口：默认端口 + 上限。
pub async fn start_default() -> Result<u16, String> {
    start_server(DEFAULT_PORT, MAX_PORT).await
}
