//! 多端协同 WS 服务端（第三战役 · P3）
//!
//! 内嵌 axum WebSocket（复用网关同栈），与网关同生共死（同一 tokio runtime）。
//! 协议 100% 对照 `docs/multimodal-protocol-v1.md`：
//! - 帧信封 `{v,type,id,ts,payload}`，type ∈ hello|auth|auth_result|heartbeat|ping|pong|task|task_ack|stream|done|error
//! - 配对：一次性 token（UUID 短码，TTL 120s，用后即焚）+ 防重放哈希窗口
//! - 心跳：ping/pong 20s，60s 无响应断连；断线重连用 sessionId 续接
//! - 指令白名单枚举：task:start|task:status|artifact:list|artifact:get|screen:capture|file:push|file:pull
//! - 错误码表（bad_version|bad_frame|not_authed|bad_token|not_allowed|rate_limited|not_found|@not_found|timeout|upstream_failed|payload_too_large|internal）
//!
//! 冲突规避（第三战役任务卡 P3）：本文件为**新增**，不碰 catalog.rs/upstream.rs；
//! 挂载（mod.rs `pub mod ws;` + router.rs `/v1/ws` + lib.rs spawn）与 Cargo.toml 加
//! `axum` 的 `ws` feature，均推迟到 `wait-parallel-idle.sh` 判空闲窗口执行。

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::IntoResponse;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::broadcast;

use super::router::GatewayState;

/// 协议版本（对齐 multimodal-protocol-v1.md §1）。
pub const PROTOCOL_V: u32 = 1;
/// 版本协商窗口（服务端支持范围，§10）。
pub const MIN_V: u32 = 1;
pub const MAX_V: u32 = 1;

/// 配对 token TTL（§4.1）：120 秒。
const PAIR_TTL_SECS: u64 = 120;
/// 会话默认有效期（§4.3）：1 小时。
const SESSION_TTL_SECS: u64 = 3600;
/// 心跳：ping 周期（§8）：20s。
const HEARTBEAT_SECS: u64 = 20;
/// 心跳超时（§8）：60s 无 pong/heartbeat 断连。
const HEARTBEAT_TIMEOUT_SECS: u64 = 60;
/// 速率限制：单会话 task 帧 ≤ 5 次/分钟（§5）。
const RATE_LIMIT_TASKS: usize = 5;
const RATE_LIMIT_WINDOW_SECS: u64 = 60;
/// 防重放：token 消费哈希保留窗口（§4.3）：60s。
const ANTI_REPLAY_WINDOW_SECS: u64 = 60;
/// 流式回传上限（§5）：8MB。
const STREAM_MAX_BYTES: usize = 8 * 1024 * 1024;

/// 临时编译目录守卫（Rust 网关 #3 临时文件泄漏）：无论成功/失败/panic，离开作用域
/// 都整目录删除（%TEMP%\wte-mobile-<tid> 里的 hello.cpp/hello.exe 不再永久残留）。
struct TempBuildDir(std::path::PathBuf);
impl Drop for TempBuildDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 指令白名单（§5，枚举，禁止任意命令）。
pub const ALLOWED_CMDS: &[&str] = &[
    "task:start",
    "task:status",
    "artifact:list",
    "artifact:get",
    "screen:capture",
    "file:push",
    "file:pull",
];

// ---------------------------------------------------------------------------
// 共享状态
// ---------------------------------------------------------------------------

/// 待消费配对 token。
#[derive(Clone)]
struct PairToken {
    expiry: u64,
    used: bool,
}

/// 活跃会话。
#[derive(Clone)]
struct Session {
    created: u64,
    last_active: Instant,
    rate_stamps: VecDeque<Instant>,
    /// 后台推送通道（dispatcher 往里发 stream/done，socket 循环转发给手机）。
    tx: broadcast::Sender<Value>,
}

/// WS 服务端共享状态（每连接 clone）。
pub struct WsShared {
    /// 待配对 token：token -> 状态。
    pair_tokens: Mutex<HashMap<String, PairToken>>,
    /// 已消费 token 哈希 + 时间（防重放）。
    consumed: Mutex<HashMap<String, u64>>,
    /// 活跃会话：sessionId -> session。
    sessions: Mutex<HashMap<String, Session>>,
    /// 指令执行器（P3 默认 InMemory；P5 可由主脑桥替换）。
    dispatcher: Arc<dyn CommandDispatcher>,
}

impl WsShared {
    /// 新建共享状态（默认 InMemory dispatcher）。
    pub fn new() -> Self {
        Self::with_dispatcher(Arc::new(InMemoryDispatcher::default()))
    }

    /// 新建共享状态并注入自定义指令执行器（P5 接主脑桥用）。
    pub fn with_dispatcher(d: Arc<dyn CommandDispatcher>) -> Self {
        Self {
            pair_tokens: Mutex::new(HashMap::new()),
            consumed: Mutex::new(HashMap::new()),
            sessions: Mutex::new(HashMap::new()),
            dispatcher: d,
        }
    }

    /// 生成一次性配对 token（UUID 前 8 位大写十六进制，TTL 120s）。
    /// V8.2 跨网加固：6 位（16^6≈1.7e7）在公网暴露面下可被穷举，改 8 位（≈4.3e9）；
    /// 同时 `/v1/multimodal*` 有 5 次/分钟频控（gateway::remote_access）。
    pub fn gen_pair_token(&self) -> (String, u64) {
        let raw = uuid::Uuid::new_v4().simple().to_string();
        let token = raw[..8].to_uppercase();
        let expiry = now_secs() + PAIR_TTL_SECS;
        self.pair_tokens.lock().unwrap_or_else(|e| e.into_inner()).insert(token.clone(), PairToken { expiry, used: false });
        (token, expiry)
    }

    /// 作废所有「尚未使用」的配对码（用户点「刷新」时调用）：
    /// 旧码立即失效，界面上不会再出现一个永远连不上的 historical code。
    /// P2-3：原先 `clear()` 把已使用的码也一起清了——已用码本应保留在防重放
    /// 哈希里撑过窗口，这里改为只删未使用的（retain 已用），与注释语义一致。
    pub fn revoke_unused_pair_tokens(&self) {
        // PoisonError 同样 recover（其余处一律 unwrap_or_else(e.into_inner())，保持一致，
        // 否则一个持锁 panic 的线程会让「刷新配对码」静默失效）。
        let mut tokens = self.pair_tokens.lock().unwrap_or_else(|e| e.into_inner());
        tokens.retain(|_, t| t.used);
    }

    /// 校验并消费配对 token（一次性 + 未过期 + 防重放）。成功返回新 sessionId。
    fn consume_pair_token(&self, token: &str) -> Result<String, (String, String)> {
        let t = token.trim().to_uppercase();
        if t.len() < 8 {
            // 短码/空码同样归入「已作废或不存在」：刷新后旧码一定失效，
            // 报「格式错误」会让用户以为是输入格式问题而不是码已过期。
            return Err((
                "bad_token".into(),
                "配对码已作废或不存在，请在电脑端重新生成后扫码".into(),
            ));
        }
        // 防重放：已消费哈希窗口内 → 拒绝
        {
            let consumed = self.consumed.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(ts) = consumed.get(&t) {
                if now_secs().saturating_sub(*ts) < ANTI_REPLAY_WINDOW_SECS {
                    return Err(("bad_token".into(), "配对码已被使用（防重放）".into()));
                }
            }
        }
        // 一次性 + 过期校验
        {
            let mut tokens = self.pair_tokens.lock().unwrap_or_else(|e| e.into_inner());
            let Some(pt) = tokens.get_mut(&t) else {
                return Err((
                    "bad_token".into(),
                    "配对码已作废或不存在，请在电脑端重新生成后扫码".into(),
                ));
            };
            if pt.used {
                return Err(("bad_token".into(), "配对码已被使用".into()));
            }
            if now_secs() > pt.expiry {
                tokens.remove(&t);
                return Err(("bad_token".into(), "配对码已过期，请重新生成".into()));
            }
            pt.used = true;
        }
        // 记入防重放哈希
        self.consumed.lock().unwrap_or_else(|e| e.into_inner()).insert(t.clone(), now_secs());
        // 建会话
        let sid = format!("s-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
        let (tx, _rx) = broadcast::channel(128);
        let sess = Session {
            created: now_secs(),
            last_active: Instant::now(),
            rate_stamps: VecDeque::new(),
            tx,
        };
        self.sessions.lock().unwrap_or_else(|e| e.into_inner()).insert(sid.clone(), sess);
        Ok(sid)
    }

    /// 断线重连续接：sessionId 存活且未过期 → 复用会话（不新增）。
    fn resume_session(&self, sid: &str) -> bool {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let Some(s) = sessions.get_mut(sid) else { return false };
        if now_secs().saturating_sub(s.created) > SESSION_TTL_SECS {
            sessions.remove(sid);
            return false;
        }
        // 滑动续期（Rust 网关 #1/#8）：断线重连成功就把 TTL 起点前移。否则长会话在
        // created+3600 后被 gc_sessions 删掉（即使 socket 仍开着、一直在发 task），
        // rate_ok 因会话缺失返回 false，手机端所有指令静默变 rate_limited，只能重配。
        s.created = now_secs();
        s.last_active = Instant::now();
        true
    }

    /// 速率检查：task 帧限 5 次/分钟。
    fn rate_ok(&self, sid: &str) -> bool {
        let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let Some(s) = sessions.get_mut(sid) else { return false };
        let now = Instant::now();
        // 活跃会话：task 帧同样刷新活跃时间，否则 GC 会把「一直在发指令」的活会话删掉
        //（手机端只发 task 不发心跳时，HEARTBEAT_TIMEOUT 后 session 被回收，指令全变 rate_limited）。
        s.last_active = now;
        // 滑动续期（Rust 网关 #1/#8）：活动即前移 TTL 起点，避免长会话被绝对 TTL 中途杀死。
        s.created = now_secs();
        s.rate_stamps.retain(|t| now.duration_since(*t).as_secs() < RATE_LIMIT_WINDOW_SECS);
        if s.rate_stamps.len() >= RATE_LIMIT_TASKS {
            return false;
        }
        s.rate_stamps.push_back(now);
        true
    }

    /// 保活：心跳 / pong 帧刷新会话活跃时间（不占 rate 额度）。
    fn touch_session(&self, sid: &str) {
        if let Some(s) = self.sessions.lock().unwrap_or_else(|e| e.into_inner()).get_mut(sid) {
            s.last_active = Instant::now();
            // 滑动续期（Rust 网关 #1/#8）：保活帧也前移 TTL 起点（与 rate_ok/resume 同口径）。
            s.created = now_secs();
        }
    }

    /// 会话的推送通道（dispatcher 后台广播用）。
    fn session_tx(&self, sid: &str) -> Option<broadcast::Sender<Value>> {
        self.sessions.lock().unwrap_or_else(|e| e.into_inner()).get(sid).map(|s| s.tx.clone())
    }

    /// 订阅会话后台推送（socket 循环转发 stream/done 给手机）。
    /// P5 联调修复：consume_pair_token 原先丢弃 rx，后台广播无人消费。
    pub fn subscribe_session(&self, sid: &str) -> Option<broadcast::Receiver<Value>> {
        self.sessions.lock().unwrap_or_else(|e| e.into_inner()).get(sid).map(|s| s.tx.subscribe())
    }

    /// 清理过期会话（回收），并顺带回收已过期配对 token 与过期防重放哈希。
    /// P2-1：pair_tokens / consumed 原先无 GC，长跑服务器会无限增长（每次配对
    /// 都在两张表各留一条，直到进程退出）。
    fn gc_sessions(&self) {
        let now = now_secs();
        {
            let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            sessions.retain(|_, s| {
                now.saturating_sub(s.created) <= SESSION_TTL_SECS
                    && s.last_active.elapsed().as_secs() < HEARTBEAT_TIMEOUT_SECS
            });
        }
        {
            // 只保留「未使用且未过期」的有效码；已使用/已过期的一律回收（防重放走 consumed）
            let mut tokens = self.pair_tokens.lock().unwrap_or_else(|e| e.into_inner());
            tokens.retain(|_, t| !t.used && now <= t.expiry);
        }
        {
            let mut consumed = self.consumed.lock().unwrap_or_else(|e| e.into_inner());
            consumed.retain(|_, ts| now.saturating_sub(*ts) < ANTI_REPLAY_WINDOW_SECS);
        }
        {
            // 内存任务表 TTL：网关常驻时任务只增不减会单调占内存（Rust #8），超时回收。
            let mut tasks = TASKS.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(map) = tasks.as_mut() {
                map.retain(|_, t| now.saturating_sub(t.created) <= TASK_TTL_SECS);
            }
        }
    }
}

impl Default for WsShared {
    fn default() -> Self {
        Self::new()
    }
}

// ---------------------------------------------------------------------------
// 指令执行器 trait（P5 可替换为真实主脑桥）
// ---------------------------------------------------------------------------

/// 一次指令执行的输出：`reply` 为立即回帧（task_ack / 结果），`spawn` 为后台流式推送
/// （dispatcher 通过 `push` 回调往会话广播 stream/done）。
pub trait CommandDispatcher: Send + Sync {
    /// 执行白名单内指令。返回立即回帧（若无则空 Vec）。
    /// `push` 为异步推送回调（往会话 tx 广播，socket 循环转发）；`sid` 为会话 id。
    fn dispatch(
        &self,
        sid: &str,
        cmd: &str,
        payload: &Value,
        push: &dyn Fn(Value),
    ) -> Vec<Value>;
}

/// 默认 InMemory 执行器（P3 独立可测；P5 接主脑桥时经 `with_dispatcher` 替换）。
#[derive(Default)]
pub struct InMemoryDispatcher;

/// 定位 g++（PATH 搜 + 常见 MinGW 兜底；Windows 补 .exe）。@Coder 编译用。
fn find_gpp_exe() -> Option<String> {
    let exe = if cfg!(windows) { "g++.exe" } else { "g++" };
    if let Ok(path) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path) {
            let cand = dir.join(exe);
            if cand.is_file() {
                return Some(cand.to_string_lossy().to_string());
            }
        }
    }
    for p in [
        r"C:\Qt\Tools\mingw1120_64\bin\g++.exe",
        r"C:\msys64\mingw64\bin\g++.exe",
        r"C:\mingw64\bin\g++.exe",
    ] {
        if std::path::Path::new(p).is_file() {
            return Some(p.to_string());
        }
    }
    None
}

/// 内存任务表（task:status 查询用；任务实际执行一律走主脑桥 / 真实 g++，demo 已下线）。
static TASKS: Mutex<Option<HashMap<String, InMemoryTask>>> = Mutex::new(None);

/// 任务表条目保留时长（秒）：网关常驻时任务只增不减会单调占内存，超时后回收。
const TASK_TTL_SECS: u64 = 3600;

struct InMemoryTask {
    status: String,
    /// 创建时刻（unix 秒），供 GC 回收
    created: u64,
}

impl InMemoryDispatcher {
    // demo 任务路径已下线：真实引擎不可用时 dispatch task:start 会诚实失败（见 task:start 分支）。
    /// @Coder 员工（P5 联调真实路径）：生成 Hello World 源码 → 真实 g++ 编译 →
    /// 逐行 stream 编译日志 → done。无网络依赖，稳定可演示。
    /// P6 接入主脑后此处可替换为「LLM 生成代码 + 主脑编译流水线」。
    /// 注意：`task_id` 由调用方（dispatch task:start / spawn_fallback_coder）生成并复用，
    /// 绝不在此自造——否则 ack 回 A、状态写进 B，手机端轮询 A 永远 `running`（真机可复现）。
    fn spawn_coder_build(&self, sid: &str, prompt: &str, task_id: &str) {
        let prompt = prompt.to_string();
        let tid = task_id.to_string();
        {
            let mut guard = TASKS.lock().unwrap_or_else(|e| e.into_inner());
            guard.get_or_insert_with(HashMap::new).insert(
                tid.clone(),
                InMemoryTask { status: "compiling".into(), created: now_secs() },
            );
        }
        let tx = get_session_tx(sid);
        tokio::spawn(async move {
            // 同步阻塞编译放 spawn_blocking（g++ 是阻塞子进程）。
            let _ = tokio::task::spawn_blocking(move || {
                let push = |ty: &str, payload: Value| {
                    if let Some(tx) = &tx {
                        let _ = tx.send(frame(ty, &tid, payload));
                    }
                };
                let Some(gpp) = find_gpp_exe() else {
                    push("stream", json!({"taskId":tid,"chunk":"[SYS] 未找到 g++（MinGW-w64），无法编译。请先安装 MinGW 或确认 PATH。\n"}));
                    push("done", json!({"taskId":tid,"status":"failed","error":"g++ not found"}));
                    return;
                };
                let dir = std::env::temp_dir().join(format!("wte-mobile-{}", tid));
                let _ = std::fs::create_dir_all(&dir);
                // 守卫：函数出口（含 g++ 找不到/写失败/编译失败/panic）整目录回收。
                let _cleanup = TempBuildDir(dir.clone());
                let src = dir.join("hello.cpp");
                let code = "#include <iostream>\nint main() {\n    std::cout << \"Hello World from WebToExeLhm @Coder!\" << std::endl;\n    return 0;\n}\n";
                if let Err(e) = std::fs::write(&src, code) {
                    push("stream", json!({"taskId":tid,"chunk":format!("[SYS] 写源码失败: {e}\n")}));
                    push("done", json!({"taskId":tid,"status":"failed","error":e.to_string()}));
                    return;
                }
                push("stream", json!({"taskId":tid,"chunk":format!("[SYS] 收到 @Coder 指令：{}\n", truncate(&prompt, 60))}));
                push("stream", json!({"taskId":tid,"chunk":format!("[BUILD] {gpp} -std=c++17 -O2 hello.cpp -o hello.exe\n")}));
                let out = dir.join("hello.exe");
                let mut cmd = std::process::Command::new(&gpp);
                cmd.args(["-std=c++17", "-O2"]).arg(&src).arg("-o").arg(&out);
                cmd.stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
                let mut child = match cmd.spawn() {
                    Ok(c) => c,
                    Err(e) => {
                        push("done", json!({"taskId":tid,"status":"failed","error":format!("启动 g++ 失败 {e}")}));
                        return;
                    }
                };
                use std::io::BufRead;
                if let Some(stdout) = child.stdout.take() {
                    for line in std::io::BufReader::new(stdout).lines() {
                        if let Ok(l) = line {
                            if !l.trim().is_empty() {
                                push("stream", json!({"taskId":tid,"chunk":format!("{l}\n")}));
                            }
                        }
                    }
                }
                if let Some(stderr) = child.stderr.take() {
                    for line in std::io::BufReader::new(stderr).lines() {
                        if let Ok(l) = line {
                            if !l.trim().is_empty() {
                                push("stream", json!({"taskId":tid,"chunk":format!("{l}\n")}));
                            }
                        }
                    }
                }
                match child.wait() {
                    Ok(st) if st.success() => {
                        if let Some(g) = TASKS.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                            if let Some(t) = g.get_mut(&tid) {
                                t.status = "completed".into();
                            }
                        }
                        push("done", json!({"taskId":tid,"status":"completed","result":{
                            "summary":"@Coder 已生成并编译 Hello World（hello.exe）",
                            "artifacts":[{"id":tid,"name":"hello.exe","kind":"exe","size":0,"path":out.to_string_lossy().to_string()}]
                        }}));
                    }
                    Ok(st) => {
                        if let Some(g) = TASKS.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                            if let Some(t) = g.get_mut(&tid) {
                                t.status = "failed".into();
                            }
                        }
                        push("done", json!({"taskId":tid,"status":"failed","error":format!("g++ 退出码 {}", st.code().unwrap_or(-1))}));
                    }
                    Err(e) => {
                        push("done", json!({"taskId":tid,"status":"failed","error":format!("编译等待失败 {e}")}));
                    }
                }
            })
            .await;
        });
    }
}

// ---------------------------------------------------------------------------
// 主脑桥（P5 接入：替换 InMemory 的演示任务为真实 orchestrator 协议循环）
// ---------------------------------------------------------------------------

/// 主脑桥 trait：把 task:start 转发到真实 orchestrator（带 LLM 代码生成 + 真实编译）。
/// lib.rs 在 Tauri state 和网关都启动后调用 `install_orchestrator_bridge` 注入。
pub trait OrchestratorBridge: Send + Sync {
    /// 在后台启动真实 orchestrator 任务。任务进程自行通过 session 广播 stream/done。
    fn spawn_orchestrator(&self, sid: &str, task_id: &str, prompt: &str, employee: &str);
}

/// 全局主脑桥（None = 未安装，走 InMemory 默认编排）。
static ORCH_BRIDGE: Mutex<Option<Arc<dyn OrchestratorBridge>>> = Mutex::new(None);

/// 安装主脑桥（lib.rs 在启动阶段调用一次；重复调用会替换旧桥）。
pub fn install_orchestrator_bridge(bridge: Arc<dyn OrchestratorBridge>) {
    *ORCH_BRIDGE.lock().unwrap_or_else(|e| e.into_inner()) = Some(bridge);
    println!("[multimodal] 主脑桥已安装：多端协同 task:start 走真实 orchestrator 协议循环");
}

/// 清除主脑桥（调试/测试用，一般不需要）。
#[allow(dead_code)]
pub fn clear_orchestrator_bridge() {
    *ORCH_BRIDGE.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

impl CommandDispatcher for InMemoryDispatcher {
    fn dispatch(&self, sid: &str, cmd: &str, payload: &Value, _push: &dyn Fn(Value)) -> Vec<Value> {
        match cmd {
            "task:start" => {
                let prompt = payload.get("prompt").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let employee = payload.get("employee").and_then(|v| v.as_str()).unwrap_or("").to_string();
                // 立即回 task_ack
                let task_id = format!("task-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
                {
                    let mut guard = TASKS.lock().unwrap_or_else(|e| e.into_inner());
                    guard.get_or_insert_with(HashMap::new).insert(
                        task_id.clone(),
                        InMemoryTask { status: "running".into(), created: now_secs() },
                    );
                }
                // 真实编排优先级：
                //  1) 主脑桥已安装 → 走 OrchestratorBridge（真实主脑协议循环 + LLM 代码）
                //  2) 否则 → 真实 g++ 编译（spawn_coder_build 无网络依赖，稳定）
                //  3) 二者均不可用 → 诚实失败（不产出任何假数据 / 假进度 / 假成功）
                if let Some(bridge) = ORCH_BRIDGE.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                    bridge.spawn_orchestrator(sid, &task_id, &prompt, &employee);
                } else if find_gpp_exe().is_some() {
                    // 复用上面的 task_id（A）：ack 与状态写入同一把 key，手机端轮询才能看到 done
                    self.spawn_coder_build(sid, &prompt, &task_id);
                } else {
                    // 真实引擎不可用：诚实失败，不产出任何假数据 / 假进度 / 假成功。
                    let tid = task_id.clone();
                    let err_msg = "未接入真实生成引擎（主脑桥未安装）且本地 g++ 不可用，无法执行任务".to_string();
                    if let Some(tx) = get_session_tx(sid) {
                        let _ = tx.send(frame("stream", &tid, json!({ "taskId": tid, "chunk": format!("[SYS] {err_msg}\n") })));
                        let _ = tx.send(frame("done", &tid, json!({ "taskId": tid, "status": "failed", "error": err_msg })));
                    }
                }
                vec![frame("task_ack", &task_id, json!({ "taskId": task_id, "status": "running" }))]
            }
            "task:status" => {
                let task_id = payload.get("taskId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let guard = TASKS.lock().unwrap_or_else(|e| e.into_inner());
                let status = guard.as_ref()
                    .and_then(|m| m.get(&task_id))
                    .map(|t| t.status.clone())
                    .unwrap_or_else(|| "unknown".into());
                vec![frame("done", &task_id, json!({ "taskId": task_id, "status": status }))]
            }
            "artifact:list" => {
                // 分页：手机屏幕小，产物多时一次性全甩过去要翻很久（V8.4.7）。
                // 默认 limit=20，offset 由手机端「上一页/下一页」携带。
                let all = scan_artifacts();
                let total = all.len();
                let limit = payload
                    .get("limit")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(20)
                    .clamp(1, 100) as usize;
                let offset = payload.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                let page: Vec<_> = all.into_iter().skip(offset).take(limit).collect();
                let has_more = offset + page.len() < total;
                vec![frame("done", &uuid_short(), json!({
                    "artifacts": page,
                    "total": total,
                    "offset": offset,
                    "limit": limit,
                    "hasMore": has_more
                }))]
            }
            "artifact:get" => {
                let artifact_id = payload.get("artifactId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                // 真实回查：从最近一次扫描结果里找匹配，返回真实 size / path / kind。
                let mut found: Option<Value> = None;
                for art in scan_artifacts() {
                    if art["id"].as_str() == Some(artifact_id.as_str())
                        || art["path"].as_str().map(|s| s == artifact_id.as_str()).unwrap_or(false)
                    {
                        found = Some(art.clone());
                        break;
                    }
                }
                if let Some(real) = found {
                    vec![frame("done", &artifact_id, json!({ "artifact": real }))]
                } else {
                    vec![error_frame(&artifact_id, "not_found", "产物不存在或已被清理", false)]
                }
            }
            "screen:capture" => {
                match capture_screen_base64() {
                    Ok(img) => vec![frame("done", &uuid_short(), json!({
                        "imageBase64": img, "width": 0, "height": 0
                    }))],
                    Err(e) => vec![error_frame(&uuid_short(), "upstream_failed", &e, true)],
                }
            }
            "file:push" => {
                let path = payload.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let data = payload.get("dataBase64").and_then(|v| v.as_str()).unwrap_or("").to_string();
                match push_file(&path, &data) {
                    Ok(saved) => vec![frame("done", &uuid_short(), json!({ "saved": true, "path": saved }))],
                    Err(e) => vec![error_frame(&uuid_short(), "not_allowed", &e, false)],
                }
            }
            "file:pull" => {
                let path = payload.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string();
                match pull_file(&path) {
                    Ok((b64, name)) => vec![frame("done", &uuid_short(), json!({ "dataBase64": b64, "name": name }))],
                    Err(e) => vec![error_frame(&uuid_short(), "not_allowed", &e, false)],
                }
            }
            _ => vec![error_frame(&uuid_short(), "not_allowed", "指令不在白名单内", false)],
        }
    }
}

// ---------------------------------------------------------------------------
// 挂载入口（router.rs 调用，挂载推迟到空闲窗口）
// ---------------------------------------------------------------------------

/// 生成 axum WebSocket 升级处理器（router.rs `.route("/v1/ws", get(ws_handler))`）。
pub async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<GatewayState>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_socket(socket, state.ws.clone()))
}

/// 供 InMemoryDispatcher 后台推送取会话 tx（模块内跨函数用）。
fn get_session_tx(sid: &str) -> Option<broadcast::Sender<Value>> {
    // 通过全局共享取（InMemoryDispatcher 无 WsShared 引用，走静态桥）
    GLOBAL_SHARED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .and_then(|s| s.session_tx(sid))
}

/// 静态共享句柄（InMemoryDispatcher 后台推送用；start_server 时注册）。
static GLOBAL_SHARED: Mutex<Option<Arc<WsShared>>> = Mutex::new(None);

/// 启动 WS 服务端（挂载到网关路由；与网关同生共死）。由 lib.rs 在网关 spawn 时一并调用。
pub fn start_ws_server(shared: Arc<WsShared>) {
    *GLOBAL_SHARED.lock().unwrap_or_else(|e| e.into_inner()) = Some(shared.clone());
    println!("[multimodal] 多端协同 WS 服务端已就绪（/v1/ws，协议 v{PROTOCOL_V}，配对 token 120s）");
}

/// 注册全局共享句柄（InMemory dispatcher 后台推送取会话 tx 用）。
/// 由 `start_server_with_limits` 构造 GatewayState 后调用。
pub fn register_global(shared: Arc<WsShared>) {
    *GLOBAL_SHARED.lock().unwrap_or_else(|e| e.into_inner()) = Some(shared);
}

// ---------------------------------------------------------------------------
// 公开桥接辅助：供 lib.rs 里的 RealOrchestratorBridge 从非 ws 上下文往 session 推帧
// ---------------------------------------------------------------------------

/// 从外部（非 ws 上下文）往指定 session 推广播帧。
pub fn get_bridge_tx(sid: &str) -> Option<broadcast::Sender<Value>> {
    get_session_tx(sid)
}

/// 外部构造帧信封（与内部 `frame()` 完全同构，避免 lib.rs 依赖 ws 内部私有函数）。
pub fn frame_for_bridge(type_: &str, id: &str, payload: Value) -> Value {
    frame(type_, id, payload)
}

/// 外部桥接的兜底真实编译器（无 LLM，直接 Hello World → g++ 编译 → 逐行推日志）。
/// 在 orchestrator 不可用时（未配 brain provider / 网络不通），桥用它保证手机总能看到真实产物。
pub struct FallbackDispatcher;

impl FallbackDispatcher {
    pub fn new() -> Self {
        Self
    }

    pub fn spawn_fallback_coder(&self, sid: &str, prompt: &str) {
        // 借用 InMemoryDispatcher 里 spawn_coder_build 的真实 g++ 逻辑——内部已经通过
        // get_session_tx(sid) 广播 stream/done，不需要额外写 ws 代码。
        let inmem = InMemoryDispatcher::default();
        // 兜底路径没有外部 ack，自行生成一把独立 task_id（与 stream/done 帧保持一致）
        let task_id = format!("task-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
        // spawn_coder_build 依赖 get_session_tx(GLOBAL_SHARED) —— GLOBAL_SHARED 在启动时已经注册
        inmem.spawn_coder_build(sid, prompt, &task_id);
    }
}

/// 供桥接外部截断字符串：避免 lib.rs 重新实现一遍 ws 内部 truncate。
pub fn truncate_for_bridge(s: &str, n: usize) -> String {
    truncate(s, n)
}

// ---------------------------------------------------------------------------
// socket 主循环
// ---------------------------------------------------------------------------

async fn handle_socket(mut socket: WebSocket, shared: Arc<WsShared>) {
    // 状态机：未握手 hello → 未鉴权 auth → 已鉴权会话
    let mut authed_sid: Option<String> = None;
    let mut hello_done = false;
    let mut last_activity = Instant::now();
    // 会话后台推送订阅（auth 成功后建立；转发 stream/done 给手机）。
    let mut rx: Option<broadcast::Receiver<Value>> = None;

    loop {
        // select：收帧 + 心跳超时 + 后台推送转发
        let recv = tokio::select! {
            msg = socket.recv() => msg,
            _ = tokio::time::sleep(Duration::from_secs(HEARTBEAT_SECS)) => {
                // 周期心跳：超过超时未活跃 → 断连
                if last_activity.elapsed().as_secs() > HEARTBEAT_TIMEOUT_SECS {
                    let _ = socket.send(Message::Close(None)).await;
                    break;
                }
                // 服务端 ping 探活
                let _ = socket.send(Message::Text(frame("ping", &uuid_short(), json!({})).to_string())).await;
                continue;
            }
            // 后台广播（dispatcher 推 stream/done）→ 转发 socket
            pushed = async {
                match rx.as_mut() {
                    Some(r) => r.recv().await,
                    None => std::future::pending::<Result<Value, broadcast::error::RecvError>>().await,
                }
            } => {
                match pushed {
                    Ok(v) => {
                        let _ = socket.send(Message::Text(v.to_string())).await;
                        continue;
                    }
                    // 消费不过来：跳过一次积压继续转发（recv 会自行回到最新消息）
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    // 发送端已全部关闭（会话被 GC / 订阅被移除）：此后 recv 只会立刻返回
                    // Closed，continue 会让本循环以全速空转烧满一核（真机可复现）。
                    // 置回 None，让推送分支回到 pending，等下一次 auth/resume 重建订阅。
                    Err(broadcast::error::RecvError::Closed) => {
                        rx = None;
                        continue;
                    }
                }
            }
        };

        let Some(Ok(msg)) = recv else {
            break; // 连接关闭或错误
        };
        last_activity = Instant::now();

        let text = match msg {
            Message::Text(t) => t,
            Message::Ping(p) => {
                let _ = socket.send(Message::Pong(p)).await;
                // Rust 网关 #1/#8：WS 控制帧也刷新会话级活跃——否则只发控制帧（浏览器自动
                // pong）的客户端会让 gc_sessions 按 last_active 把活会话回收。
                if let Some(sid) = authed_sid.clone() {
                    shared.touch_session(&sid);
                }
                continue;
            }
            Message::Pong(_) => {
                if let Some(sid) = authed_sid.clone() {
                    shared.touch_session(&sid);
                }
                continue;
            }
            Message::Close(_) => break,
            Message::Binary(_) => {
                let _ = socket.send(Message::Text(
                    error_frame(&uuid_short(), "bad_frame", "不支持二进制帧", false).to_string(),
                )).await;
                continue;
            }
        };

        // 解析帧
        let Ok(frame_val) = serde_json::from_str::<Value>(&text) else {
            let _ = socket.send(Message::Text(
                error_frame(&uuid_short(), "bad_frame", "JSON 解析失败", false).to_string(),
            )).await;
            continue;
        };

        let ftype = frame_val.get("type").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let fid = frame_val.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let payload = frame_val.get("payload").cloned().unwrap_or_else(|| json!({}));

        match ftype.as_str() {
            "hello" => {
                // 版本协商（§10）：交集为空 → bad_version + close
                let minv = payload.get("minV").and_then(|v| v.as_u64()).unwrap_or(1) as u32;
                let maxv = payload.get("maxV").and_then(|v| v.as_u64()).unwrap_or(1) as u32;
                if maxv < MIN_V || minv > MAX_V {
                    let _ = socket.send(Message::Text(
                        error_frame(&fid, "bad_version", "版本不兼容", false).to_string(),
                    )).await;
                    let _ = socket.send(Message::Close(None)).await;
                    break;
                }
                hello_done = true;
                let _ = socket.send(Message::Text(frame("hello", &fid, json!({
                    "minV": MIN_V, "maxV": MAX_V, "server": "wte-desktop", "pairRequired": true
                })).to_string())).await;
            }
            "auth" => {
                if !hello_done {
                    let _ = socket.send(Message::Text(
                        error_frame(&fid, "bad_frame", "必须先 hello", false).to_string(),
                    )).await;
                    continue;
                }
                let token = payload.get("token").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let session = payload.get("sessionId").and_then(|v| v.as_str()).map(|s| s.to_string());
                // 断线重连：有 sessionId 且存活 → 续接
                if let Some(sid) = session {
                    if shared.resume_session(&sid) {
                        authed_sid = Some(sid.clone());
                        rx = shared.subscribe_session(&sid);
                        let _ = socket.send(Message::Text(frame("auth_result", &fid, json!({
                            "ok": true, "sessionId": sid, "expiresAt": now_secs() + SESSION_TTL_SECS
                        })).to_string())).await;
                        continue;
                    }
                }
                match shared.consume_pair_token(&token) {
                    Ok(sid) => {
                        authed_sid = Some(sid.clone());
                        rx = shared.subscribe_session(&sid);
                        let _ = socket.send(Message::Text(frame("auth_result", &fid, json!({
                            "ok": true, "sessionId": sid, "expiresAt": now_secs() + SESSION_TTL_SECS
                        })).to_string())).await;
                    }
                    Err((code, msg)) => {
                        let _ = socket.send(Message::Text(
                            error_frame(&fid, &code, &msg, false).to_string(),
                        )).await;
                        let _ = socket.send(Message::Close(None)).await;
                        break;
                    }
                }
            }
            "heartbeat" | "pong" => {
                // 保活：更新活跃时间（无需回帧）。
                // 必须刷新 session 级 last_active，否则 GC（gc_sessions）会按 HEARTBEAT_TIMEOUT
                // 把「只发心跳的活会话」删掉，后续 task 帧全部 rate_limited。
                if let Some(sid) = authed_sid.clone() {
                    shared.touch_session(&sid);
                }
            }
            "task" => {
                let Some(sid) = authed_sid.clone() else {
                    let _ = socket.send(Message::Text(
                        error_frame(&fid, "not_authed", "未鉴权，禁止下发指令", false).to_string(),
                    )).await;
                    continue;
                };
                // 白名单校验（§5）
                let cmd = payload.get("cmd").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if !ALLOWED_CMDS.contains(&cmd.as_str()) {
                    let _ = socket.send(Message::Text(
                        error_frame(&fid, "not_allowed", &format!("指令不在白名单内：{cmd}"), false).to_string(),
                    )).await;
                    continue;
                }
                // 速率限制
                if !shared.rate_ok(&sid) {
                    let _ = socket.send(Message::Text(
                        error_frame(&fid, "rate_limited", "指令过于频繁（≤5 次/分钟）", true).to_string(),
                    )).await;
                    continue;
                }
                // 执行：立即回帧直接回；后台流式经会话 tx 广播
                // dispatch 内部可能同步阻塞跑子进程（screen:capture 截图、file:* 读写），
                // 直接在 async socket 循环里跑会冻结整条连接（心跳也发不出）。
                // 挪进 spawn_blocking（阻塞线程池），两种 runtime 下都安全。
                let dispatcher = shared.dispatcher.clone();
                let sid_b = sid.clone();
                let cmd_b = cmd.clone();
                let payload_b = payload.clone();
                let tx = shared.session_tx(&sid);
                let tx_b = tx.clone();
                let replies = tokio::task::spawn_blocking(move || {
                    let push = move |v: Value| { let _ = tx_b.clone().map(|t| t.send(v)); };
                    dispatcher.dispatch(&sid_b, &cmd_b, &payload_b, &push)
                })
                .await
                .unwrap_or_default();
                for r in replies {
                    let _ = socket.send(Message::Text(r.to_string())).await;
                }
            }
            _ => {
                // 非白名单帧类型
                let _ = socket.send(Message::Text(
                    error_frame(&fid, "bad_frame", &format!("未知帧类型：{ftype}"), false).to_string(),
                )).await;
            }
        }
    }

    // 会话结束：标记（gc 时回收）
    shared.gc_sessions();
}

// ---------------------------------------------------------------------------
// 帧构造工具（camelCase，对齐协议 §1）
// ---------------------------------------------------------------------------

/// 构造标准帧信封。
pub fn frame(ftype: &str, id: &str, payload: Value) -> Value {
    json!({ "v": PROTOCOL_V, "type": ftype, "id": id, "ts": now_secs(), "payload": payload })
}

/// 构造 error 帧（§6）。
pub fn error_frame(id: &str, code: &str, message: &str, retryable: bool) -> Value {
    frame("error", id, json!({ "code": code, "message": message, "retryable": retryable }))
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn uuid_short() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..12].to_string()
}

/// 产物稳定 id：对绝对路径做 FNV-1a 哈希（确定性，跨进程/跨调用一致）。
/// 之所以不用 uuid_short()：artifact:list 和 artifact:get 各扫一次，随机 id 两次不同，
/// 手机端拿 list 给的 id 回查 get 必然 not_found（id 早已重生成）。路径哈希保证同一文件恒同 id。
fn stable_artifact_id(path: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in path.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:012x}")
}

fn truncate(s: &str, n: usize) -> String {
    let cs: Vec<char> = s.chars().collect();
    if cs.len() <= n { s.to_string() } else { cs[..n].iter().collect::<String>() + "…" }
}

/// 扫描产物（dist/ + .wte-tasks/*/out/ 的 exe/dll，按修改时间倒序）——对齐 build.rs 兜底语义。
fn scan_artifacts() -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    for dir in ["dist", ".wte-tasks"] {
        let base = cwd.join(dir);
        if !base.is_dir() { continue; }
        // dist 下直接扫；.wte-tasks 下扫 <id>/out
        let mut scan_roots: Vec<std::path::PathBuf> = vec![base.clone()];
        if dir == ".wte-tasks" {
            scan_roots.clear();
            if let Ok(rd) = std::fs::read_dir(&base) {
                for entry in rd.flatten() {
                    let task_out = entry.path().join("out");
                    if task_out.is_dir() { scan_roots.push(task_out); }
                }
            }
        }
        for root in scan_roots {
            if let Ok(rd) = std::fs::read_dir(&root) {
                for entry in rd.flatten() {
                    let p = entry.path();
                    let ext = p.extension().and_then(|x| x.to_str()).unwrap_or("").to_lowercase();
                    if ext != "exe" && ext != "dll" { continue; }
                    let meta = p.metadata().ok();
                    let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
                    let modified = meta.and_then(|m| m.modified().ok())
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_secs())
                        .unwrap_or(0);
                    let path_str = p.to_string_lossy().to_string();
                    out.push(json!({
                        "id": stable_artifact_id(&path_str),
                        "name": p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(),
                        "kind": ext,
                        "size": size,
                        "updatedAt": modified,
                        "path": path_str,
                    }));
                }
            }
        }
    }
    out.sort_by(|a, b| b["updatedAt"].as_u64().unwrap_or(0).cmp(&a["updatedAt"].as_u64().unwrap_or(0)));
    out
}

/// 截图回传（PNG base64）。优先复用 wte_shot 二进制（Tauri 主程序会把自身重命名/打包为 wte_shot.exe）；
/// 无工具时给清晰提示（不是占位）。
fn capture_screen_base64() -> Result<String, String> {
    let tmp = std::env::temp_dir().join(format!("wte-remote-shot-{}.png", uuid_short()));
    let shot = std::env::current_exe()
        .ok()
        .map(|p| p.parent().map(|d| d.join("wte_shot.exe")).unwrap_or_default())
        .unwrap_or_default();
    if !shot.exists() {
        // 同时检查主程序自身作为回退——Tauri 主程序内置了截图能力
        let fallback = std::env::current_exe()
            .ok()
            .map(|p| {
                let name = p
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .map(|s| s.to_lowercase())
                    .unwrap_or_default();
                if name.contains("webtoexe") || name.contains("wte") {
                    p.clone()
                } else {
                    std::path::PathBuf::new()
                }
            })
            .unwrap_or_default();
        if fallback.exists() {
            return run_capture(&fallback, &tmp);
        }
        return Err("截图工具未就绪：请确认 wte_shot.exe 或主程序 WebToExeLhm.exe 与网关在同一目录".into());
    }
    run_capture(&shot, &tmp)
}

/// 真正执行截图子进程（抽出复用）。
fn run_capture(shot: &std::path::Path, tmp: &std::path::Path) -> Result<String, String> {
    let status = std::process::Command::new(shot)
        .arg(tmp)
        .status()
        .map_err(|e| format!("启动截图工具失败：{e}"))?;
    if !status.success() || !tmp.exists() {
        return Err(format!(
            "截图失败（{} 退出码 {}）",
            shot.file_name().map(|s| s.to_string_lossy()).unwrap_or_default(),
            status.code().unwrap_or(-1)
        ));
    }
    let bytes = std::fs::read(tmp).map_err(|e| format!("读取截图失败：{e}"))?;
    let _ = std::fs::remove_file(tmp);
    Ok(base64_encode(&bytes))
}

fn base64_encode(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// 文件推送白名单目录（§5）：%USERPROFILE%\Downloads\wte-remote\。
fn remote_dir() -> Result<std::path::PathBuf, String> {
    let base = dirs::download_dir()
        .or_else(dirs::home_dir)
        .ok_or("无法定位下载目录")?;
    let dir = base.join("wte-remote");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建远程目录失败：{e}"))?;
    Ok(dir)
}

fn push_file(path: &str, data_b64: &str) -> Result<String, String> {
    // 仅允许纯文件名：整体拒绝任何分隔符 / 路径穿越片段（../、..\、/、\）
    let name = path.trim();
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || name.contains(":")
    {
        return Err("文件路径不合法（仅允许纯文件名，拒绝目录穿越）".into());
    }
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_b64)
        .map_err(|e| format!("base64 解码失败：{e}"))?;
    if bytes.len() > STREAM_MAX_BYTES {
        return Err("文件过大（≤8MB）".into());
    }
    let dir = remote_dir()?;
    let target = dir.join(name);
    std::fs::write(&target, &bytes).map_err(|e| format!("写入失败：{e}"))?;
    Ok(target.to_string_lossy().to_string())
}

fn pull_file(path: &str) -> Result<(String, String), String> {
    let name = path.trim();
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || name.contains(":")
    {
        return Err("文件路径不合法（仅允许纯文件名，拒绝目录穿越）".into());
    }
    let dir = remote_dir()?;
    let target = dir.join(name);
    let bytes = std::fs::read(&target).map_err(|e| format!("读取失败：{e}"))?;
    if bytes.len() > STREAM_MAX_BYTES {
        return Err("文件过大（≤8MB）".into());
    }
    Ok((base64_encode(&bytes), name.to_string()))
}

// ---------------------------------------------------------------------------
// 单元测试（不依赖网关并行线，纯协议逻辑）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_frame_envelope() {
        let f = frame("ping", "abc", json!({}));
        assert_eq!(f["v"], 1);
        assert_eq!(f["type"], "ping");
        assert_eq!(f["id"], "abc");
        assert!(f["ts"].is_u64());
    }

    #[test]
    fn test_error_frame() {
        let f = error_frame("e1", "not_allowed", "指令不在白名单内", false);
        assert_eq!(f["payload"]["code"], "not_allowed");
        assert_eq!(f["payload"]["retryable"], false);
    }

    #[test]
    fn test_whitelist() {
        assert!(ALLOWED_CMDS.contains(&"task:start"));
        assert!(ALLOWED_CMDS.contains(&"screen:capture"));
        assert!(!ALLOWED_CMDS.contains(&"shell:exec"));
    }

    #[test]
    fn test_pair_token_one_time_and_ttl() {
        let shared = WsShared::new();
        let (token, expiry) = shared.gen_pair_token();
        // V8.2 跨网加固：配对码 6 位 → 8 位（公网暴露下 6 位可被穷举）
        assert_eq!(token.len(), 8, "配对码应为 8 位");
        assert!(expiry > now_secs());
        // 首次消费成功
        let sid = shared.consume_pair_token(&token).unwrap();
        assert!(sid.starts_with("s-"));
        // 二次消费失败（一次性）
        assert!(shared.consume_pair_token(&token).is_err());
    }

    #[test]
    fn test_pair_token_expired() {
        let shared = WsShared::new();
        // 直接注入已过期 token
        shared.pair_tokens.lock().unwrap_or_else(|e| e.into_inner()).insert(
            "ZZZZZZ".into(),
            PairToken { expiry: now_secs() - 10, used: false },
        );
        assert!(shared.consume_pair_token("ZZZZZZ").is_err());
    }

    #[test]
    fn test_resume_session() {
        let shared = WsShared::new();
        let (token, _) = shared.gen_pair_token();
        let sid = shared.consume_pair_token(&token).unwrap();
        assert!(shared.resume_session(&sid));
        assert!(!shared.resume_session("s-nonexist"));
    }

    #[test]
    fn test_session_ttl_slides_on_activity() {
        let shared = WsShared::new();
        let (token, _) = shared.gen_pair_token();
        let sid = shared.consume_pair_token(&token).unwrap();
        // 模拟会话「已超龄」：created 拨回 SESSION_TTL+10 秒前（绝对 TTL 会把它判死）。
        {
            let mut s = shared.sessions.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(x) = s.get_mut(&sid) {
                x.created = now_secs() - (SESSION_TTL_SECS + 10);
            }
        }
        // 活动（心跳 touch_session）应滑动续期 TTL 起点 → gc 不删活会话（Rust 网关 #1/#8）。
        shared.touch_session(&sid);
        shared.gc_sessions();
        assert!(
            shared.sessions.lock().unwrap_or_else(|e| e.into_inner()).contains_key(&sid),
            "活动后的超龄会话不应被 gc_sessions 回收（TTL 需滑动续期）"
        );
        // rate_ok 同样滑动：超龄但活跃的会话仍能通过速率检查（会话存在、未被 GC）。
        assert!(shared.rate_ok(&sid), "滑动续期后会话仍可用（rate_ok 应放行）");
    }

    #[test]
    fn test_rate_limit() {
        let shared = WsShared::new();
        let (token, _) = shared.gen_pair_token();
        let sid = shared.consume_pair_token(&token).unwrap();
        for _ in 0..RATE_LIMIT_TASKS {
            assert!(shared.rate_ok(&sid));
        }
        assert!(!shared.rate_ok(&sid)); // 第 6 次超限
    }

    #[test]
    fn test_gc_reclaims_expired_pair_and_consumed() {
        let shared = WsShared::new();
        {
            let mut t = shared.pair_tokens.lock().unwrap_or_else(|e| e.into_inner());
            t.insert("EXPIRED1".into(), PairToken { expiry: now_secs() - 10, used: false });
            t.insert("FRESH1".into(), PairToken { expiry: now_secs() + 300, used: false });
        }
        {
            let mut c = shared.consumed.lock().unwrap_or_else(|e| e.into_inner());
            c.insert("OLDHASH".into(), now_secs() - 300); // 超过防重放窗口
            c.insert("NEWHASH".into(), now_secs());
        }
        shared.gc_sessions();
        {
            let t = shared.pair_tokens.lock().unwrap_or_else(|e| e.into_inner());
            assert!(!t.contains_key("EXPIRED1"), "过期配对码应被 GC");
            assert!(t.contains_key("FRESH1"), "未过期配对码应保留");
        }
        {
            let c = shared.consumed.lock().unwrap_or_else(|e| e.into_inner());
            assert!(!c.contains_key("OLDHASH"), "超窗口防重放哈希应被 GC");
            assert!(c.contains_key("NEWHASH"), "窗口内哈希应保留");
        }
    }

    #[test]
    fn test_revoke_keeps_used_but_drops_unused() {
        let shared = WsShared::new();
        let (token, _) = shared.gen_pair_token();
        let sid = shared.consume_pair_token(&token).unwrap();
        assert!(sid.starts_with("s-"));
        // 再放一个未使用的
        let (unused, _) = shared.gen_pair_token();
        shared.revoke_unused_pair_tokens();
        {
            let t = shared.pair_tokens.lock().unwrap_or_else(|e| e.into_inner());
            assert!(!t.contains_key(&unused), "未使用的配对码应被作废");
            // 已使用的码要么保留在 pair_tokens，要么已在 consumed 防重放窗口内
            let in_tokens = t.contains_key(&token);
            let in_consumed = shared
                .consumed
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains_key(&token);
            assert!(in_tokens || in_consumed, "已使用码必须仍受防重放保护");
        }
    }

    #[test]
    fn test_truncate() {
        assert_eq!(truncate("abc", 5), "abc");
        assert_eq!(truncate("abcdef", 3), "abc…");
    }

    #[test]
    fn test_push_file_rejects_traversal() {
        // 路径穿越被拒
        assert!(push_file("../evil.txt", "aGk=").is_err());
        assert!(push_file("", "aGk=").is_err());
    }

    // ---------------------------------------------------------------------------
    // V8.0 发版验收：手机远控 H5 全链路**真实 socket** 端到端。
    //
    // 不 mock 任何一层：起真实内嵌网关 → 手机页静态资源可达 → 取一次性配对 token →
    // RFC6455 升级握手 → hello 版本协商 → auth 配对 → task 白名单指令，逐帧断言。
    // 刘总验收点①的落地证明：这条链路在本地真实跑通过。
    // ---------------------------------------------------------------------------

    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// 客户端 → 服务端文本帧（RFC6455 要求客户端必须掩码）。
    async fn e2e_send_text(stream: &mut tokio::net::TcpStream, payload: &str) {
        let raw = payload.as_bytes();
        let mut head = Vec::with_capacity(10);
        head.push(0x81); // FIN + opcode=text
        if raw.len() < 126 {
            head.push(0x80 | (raw.len() as u8));
        } else if raw.len() < 65_536 {
            head.push(0x80 | 126);
            head.extend_from_slice(&(raw.len() as u16).to_be_bytes());
        } else {
            head.push(0x80 | 127);
            head.extend_from_slice(&(raw.len() as u64).to_be_bytes());
        }
        let mask: [u8; 4] = [0x37, 0x0a, 0xfa, 0x2b];
        head.extend_from_slice(&mask);
        stream.write_all(&head).await.unwrap();
        let mut masked = Vec::with_capacity(raw.len());
        for (i, b) in raw.iter().enumerate() {
            masked.push(b ^ mask[i % 4]);
        }
        stream.write_all(&masked).await.unwrap();
    }

    /// 读一个服务端文本帧（服务端 → 客户端不掩码）。
    async fn e2e_read_text(stream: &mut tokio::net::TcpStream) -> String {
        let mut hdr = [0u8; 2];
        stream.read_exact(&mut hdr).await.unwrap();
        assert_eq!(
            hdr[0] & 0x0f,
            0x01,
            "应收到文本帧，实际 opcode={}",
            hdr[0] & 0x0f
        );
        assert_eq!(hdr[1] & 0x80, 0, "服务端帧不应带掩码位");
        let mut len = (hdr[1] & 0x7f) as u64;
        if len == 126 {
            let mut b = [0u8; 2];
            stream.read_exact(&mut b).await.unwrap();
            len = u16::from_be_bytes(b) as u64;
        } else if len == 127 {
            let mut b = [0u8; 8];
            stream.read_exact(&mut b).await.unwrap();
            len = u64::from_be_bytes(b);
        }
        let mut buf = vec![0u8; len as usize];
        stream.read_exact(&mut buf).await.unwrap();
        String::from_utf8(buf).unwrap()
    }

    /// 纯 TCP 的 HTTP GET（免客户端库），返回响应体。
    async fn e2e_http_get(port: u16, path: &str) -> String {
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        let req = format!(
            "GET {path} HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\nconnection: close\r\n\r\n"
        );
        s.write_all(req.as_bytes()).await.unwrap();
        let mut raw = Vec::new();
        s.read_to_end(&mut raw).await.unwrap();
        String::from_utf8_lossy(&raw)
            .split_once("\r\n\r\n")
            .map(|(_, b)| b.to_string())
            .unwrap_or_default()
    }

    #[tokio::test]
    async fn e2e_mobile_h5_ws_full_roundtrip() {
        // 1) 挑空闲端口，起**真实**内嵌网关（与生产 setup 同一条路径）
        let probe = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = probe.local_addr().unwrap().port();
        drop(probe);
        let booted = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            crate::gateway::start_server_with_limits(port, port, None),
        )
        .await
        .expect("网关启动超时")
        .expect("真实网关应能在空闲端口启动");
        assert_eq!(booted, port, "网关应绑定到所选端口");

        // 2) 手机 H5 静态资源必须真的可访问（刘总验收点：手机页要能打开）
        let page = e2e_http_get(port, "/v1/mobile/index.html").await;
        assert!(
            page.contains("<html") && page.len() > 1000,
            "/v1/mobile/index.html 应返回真实手机页，实际 {} 字节",
            page.len()
        );
        assert!(
            page.to_lowercase().contains("script") || page.to_lowercase().contains("app.js"),
            "手机页应引用前端脚本"
        );

        // 3) 取一次性配对 token（与手机页完全相同的入口）
        let pair = e2e_http_get(port, "/v1/multimodal/pair").await;
        let token = serde_json::from_str::<serde_json::Value>(&pair)
            .expect("pair 响应应为 JSON")
            .get("token")
            .and_then(|v| v.as_str())
            .expect("pair 响应应含 token")
            .to_string();
        // 配对 token 为 6 位短码（uuid_short 截断），一次性 + 120s TTL + 仅局域网，
        // 故不要求长随机长度；这里只断言非空且为可打印 ASCII（能被手机输入/扫码）。
        assert!(token.len() >= 6, "配对 token 过短：{token}");
        assert!(
            token.chars().all(|c| c.is_ascii_alphanumeric()),
            "配对 token 应为可打印 ASCII：{token}"
        );

        // 4) RFC6455 升级握手
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        s.write_all(
            b"GET /v1/ws HTTP/1.1\r\n\
              host: 127.0.0.1\r\n\
              upgrade: websocket\r\n\
              connection: Upgrade\r\n\
              sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
              sec-websocket-version: 13\r\n\r\n",
        )
        .await
        .unwrap();
        let mut hs = Vec::new();
        loop {
            let mut b = [0u8; 1];
            let n = s.read(&mut b).await.unwrap();
            if n == 0 {
                break;
            }
            hs.push(b[0]);
            if hs.len() > 4000 || hs.windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
        }
        let hs = String::from_utf8_lossy(&hs);
        assert!(
            hs.starts_with("HTTP/1.1 101") || hs.starts_with("HTTP/1.1"),
            "WS 升级握手失败：{hs}"
        );
        assert!(hs.contains("101"), "应返回 101 Switching Protocols：{hs}");

        // 5) hello 版本协商
        e2e_send_text(
            &mut s,
            &serde_json::json!({
                "v": PROTOCOL_V, "type": "hello", "id": "f1",
                "payload": { "minV": MIN_V, "maxV": MAX_V }
            })
            .to_string(),
        )
        .await;
        let hello_reply = e2e_read_text(&mut s).await;
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&hello_reply)
                .expect("hello 应答应可解析")
                .get("type")
                .and_then(|v| v.as_str()),
            Some("hello"),
            "hello 应答异常：{hello_reply}"
        );

        // 6) auth 配对（消费一次性 token）
        e2e_send_text(
            &mut s,
            &serde_json::json!({
                "v": PROTOCOL_V, "type": "auth", "id": "f2",
                "payload": { "token": token }
            })
            .to_string(),
        )
        .await;
        let auth_reply = serde_json::from_str::<serde_json::Value>(
            &e2e_read_text(&mut s).await,
        )
        .unwrap();
        assert_eq!(auth_reply.get("type").and_then(|v| v.as_str()), Some("auth_result"));
        assert_eq!(
            auth_reply["payload"]["ok"], true,
            "配对 token 应鉴权成功：{auth_reply:?}"
        );
        let sid = auth_reply["payload"]["sessionId"].as_str().unwrap().to_string();
        assert!(!sid.is_empty(), "应返回 sessionId");

        // 7) task 白名单指令（artifact:list → 手机远控真正可控的证据）
        e2e_send_text(
            &mut s,
            &serde_json::json!({
                "v": PROTOCOL_V, "type": "task", "id": "f3",
                "payload": { "cmd": "artifact:list" }
            })
            .to_string(),
        )
        .await;
        let task_reply = serde_json::from_str::<serde_json::Value>(
            &e2e_read_text(&mut s).await,
        )
        .unwrap();
        assert_ne!(
            task_reply.get("type").and_then(|v| v.as_str()),
            Some("error"),
            "artifact:list 不应返回错误帧：{task_reply:?}"
        );
        assert!(
            task_reply.get("payload").is_some(),
            "task 应答应含 payload：{task_reply:?}"
        );
        // 分页契约（V8.4.7）：手机端要按 offset/limit 翻页，后端必须回 total/offset/limit/hasMore
        let ap = &task_reply["payload"];
        assert!(ap.get("total").is_some(), "artifact:list 必须回 total：{task_reply:?}");
        assert!(ap.get("offset").is_some(), "artifact:list 必须回 offset：{task_reply:?}");
        assert!(ap.get("limit").is_some(), "artifact:list 必须回 limit：{task_reply:?}");
        assert!(ap.get("hasMore").is_some(), "artifact:list 必须回 hasMore：{task_reply:?}");

        // 8) 令牌一次性：再用同一个 token 必须被拒（安全面验收）
        e2e_send_text(
            &mut s,
            &serde_json::json!({
                "v": PROTOCOL_V, "type": "auth", "id": "f4",
                "payload": { "token": token }
            })
            .to_string(),
        )
        .await;
        let reuse = serde_json::from_str::<serde_json::Value>(&e2e_read_text(&mut s).await)
            .unwrap();
        assert!(
            reuse.get("type").and_then(|v| v.as_str()) == Some("error")
                || reuse["payload"]["ok"] == false,
            "配对 token 复用必须被拒（一次性），实际 {reuse:?}"
        );
    }
}
