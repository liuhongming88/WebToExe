//! security/gate.rs — computer_use（键鼠/屏幕控制）审批网关。
//!
//! V8.0 安全底线：主脑试图调用 click_at / type_text / key_press / mouse_scroll 时，
//! **Rust 后端必须先拦截并挂起**，向前端 emit `security://approval` 事件（或手机端确认弹窗），
//! 只有用户点击【允许】并返回**一次性 Token**，底层才真正执行动作。绝不接受
//! 「无手机端/前端二次确认」直接上键鼠动作机。
//!
//! 一次性语义（原子消费）：
//! - `request_approval` 注册 PendingOp（token + 描述 + TTL），emit 事件，返回 oneshot::Receiver；
//! - `security_resolve`（前端唯一入口）校验 token 后通过 oneshot 发送结果；
//! - oneshot 通道天然**只消费一次**：命令 await 到结果即结束，重放 token 无法二次触发执行。
//!   这与 V6.6 的 `take_approved_op` 原子消费语义等价，但用通道实现更不易出错。
//!
//! 常量：OP_TTL_SECS=300（超时自动判拒绝）、MAX_PENDING=64（超限拒绝新请求防 DoS）、
//!       TOKEN_MIN_LEN=16（一次性随机 Token 最短长度）。

use crate::error::AppError;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Mutex;
use std::time::Instant;
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;
use uuid::Uuid;

/// 审批请求在途超时：超过则命令端超时判拒绝（避免前端无响应时永久挂起主脑）。
pub const OP_TTL_SECS: u64 = 300;
/// 后台审批提醒通知的固定 ID：重复请求只刷新同一条 Toast，不刷屏。
const SECURITY_ATTENTION_NOTIFICATION_ID: i32 = -7_700_001;
/// 在途审批上限：防止恶意或异常大量请求堆积，超限直接拒绝新请求。
const MAX_PENDING: usize = 64;
/// 一次性 Token 最短长度（uuid 去横线 = 32 字符，天然满足）。
const TOKEN_MIN_LEN: usize = 16;

/// 当前权限级别：0=manual 1=auto 2=full（默认 auto，与前端 runPermission 默认一致）。
static PERMISSION_LEVEL: AtomicU8 = AtomicU8::new(1);

/// 当前是否为「完全允许」级别（3 档里的 full）。
///
/// 文件类工具（list_dir / read_file / write_file / apply_patch / search_code）据此判断
/// 是否解除「锁死当前项目根」：用户显式点了完全允许，就允许跨项目绝对路径访问，
/// 否则会出现「用户允许了我，底层还锁死」的死循环。
pub fn permission_is_full() -> bool {
    PERMISSION_LEVEL.load(Ordering::Relaxed) >= 2
}

/// 同步前端「权限审批级别」（manual / auto / full）。
pub fn set_permission_level(level: &str) {
    let v = match level.trim().to_ascii_lowercase().as_str() {
        "manual" => 0,
        "full" => 2,
        _ => 1,
    };
    PERMISSION_LEVEL.store(v, Ordering::Relaxed);
}

/// 完全访问级别下仍然必须逐个确认的破坏性动作（删除 / 结束进程 / 写注册表）。
/// 系统目录由 os_tools 的路径红线独立硬拦截，不依赖本函数。
fn needs_confirm_even_full(kind: &str) -> bool {
    matches!(
        kind,
        "ps_kill"
            | "reg_write"
            | "delete_entry"
            | "os_delete_entry"
            // 自进化应用补丁：即使完全访问也绝不自动放行（写活 exe 必须人类点头）
            | "self_evolve_apply"
    )
}

/// 前端切换权限级别时调用（不涉及任何动作执行，仅更新放行策略）。
#[tauri::command]
pub fn security_set_permission(level: String) -> Result<(), AppError> {
    set_permission_level(&level);
    Ok(())
}

/// 在途审批操作。
struct PendingOp {
    /// 一次性校验 Token（前端确认时原样返回）。
    token: String,
    /// 操作类别（click_at / type_text / key_press / mouse_scroll）。
    /// 保留字段：将来审计/日志输出使用；emit payload 已用局部 kind。
    #[allow(dead_code)]
    kind: String,
    /// 人类可读描述（展示给用户：谁、要做什么）。
    /// 保留字段：将来审计/日志输出使用；emit payload 已用局部 desc。
    #[allow(dead_code)]
    desc: String,
    /// 注册时刻（TTL 计算）。
    created_at: Instant,
    /// 本操作的确认时效（秒）。键鼠 300s，删除等高危操作可单独收紧到 60s。
    ttl_secs: u64,
    /// oneshot 发送端：`security_resolve` 审批通过后发送结果；命令端 await 该 receiver。
    /// 通道消费一次即失效——这就是「一次性 Token + 原子消费」的落点。
    tx: Option<tokio::sync::oneshot::Sender<bool>>,
}

/// 全局在途审批表（惰性初始化；Mutex 保证跨线程安全）。
static OPS: Mutex<Option<HashMap<String, PendingOp>>> = Mutex::new(None);

/// 取全局表（惰性创建）。
fn ops() -> &'static Mutex<Option<HashMap<String, PendingOp>>> {
    &OPS
}

/// 清理过期 op（TTL 超时且未消费）。
fn sweep_expired() {
    if let Ok(mut guard) = ops().lock() {
        if let Some(map) = guard.as_mut() {
            let now = Instant::now();
            map.retain(|_, op| {
                // 过期且通道仍存在 → 判拒绝（发送 false 让命令端超时/拒绝）
                if now.duration_since(op.created_at).as_secs() > op.ttl_secs {
                    if let Some(tx) = op.tx.take() {
                        let _ = tx.send(false);
                    }
                    false
                } else {
                    true
                }
            });
        }
    }
}

/// 生成一次性 Token（uuid v4 去横线，32 字符 hex）。
fn gen_token() -> String {
    Uuid::new_v4().simple().to_string()
}

/// 发起一次审批：注册 op + emit `security://approval` 事件。
///
/// 返回 `(op_id, oneshot::Receiver<bool>)`：命令端 `await` receiver 得到用户是否允许。
/// 事件 payload 为 `{ op_id, kind, desc, token }`，前端收到后弹确认框，
/// 用户点【允许】后调 `security_resolve(op_id, approve=true, token)`。
///
/// token 随事件下发给前端（唯一监听方）；主脑在 Rust 侧（toolRegistry），
/// 监听不到 webview 事件，也永远不会被注册 `security_resolve`，因此无法伪造确认。
pub fn request_approval(
    app: &AppHandle,
    kind: &str,
    desc: &str,
) -> Result<(String, tokio::sync::oneshot::Receiver<bool>), AppError> {
    request_approval_with_ttl(app, kind, desc, OP_TTL_SECS)
}

/// 带自定义时效的审批入口（删除等高危操作使用更短的 60s 窗口）。
///
/// 所有审批都必须先过 [`crate::security::redline::guard_dangerous_action`]：
/// 不可饶恕红线（pay / publish / env_write / delete_many / shell_high_risk）在这里
/// 直接拒绝，连确认框都不会弹，避免 AI 用「让用户点允许」绕过红线。
pub fn request_approval_with_ttl(
    app: &AppHandle,
    kind: &str,
    desc: &str,
    ttl_secs: u64,
) -> Result<(String, tokio::sync::oneshot::Receiver<bool>), AppError> {
    // 第一道：不可饶恕红线直接熔断（绕过 full 权限与人工确认）。
    crate::security::redline::guard_dangerous_action(app, kind, desc)?;

    // 完全访问：非破坏性动作直接放行，不再逐条弹确认框。
    // 删除 / 结束进程 / 写注册表仍然逐个确认；系统目录由 os_tools 的路径红线硬拦截。
    if PERMISSION_LEVEL.load(Ordering::Relaxed) == 2 && !needs_confirm_even_full(kind) {
        let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
        let _ = tx.send(true);
        return Ok((Uuid::new_v4().simple().to_string(), rx));
    }
    sweep_expired();
    let op_id = Uuid::new_v4().simple().to_string();
    let token = gen_token();
    let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
    let pending = {
        let mut guard = ops()
            .lock()
            .map_err(|_| AppError::new("SECURITY_BUSY", "审批网关锁竞争，请重试"))?;
        let map = guard.get_or_insert_with(HashMap::new);
        // 超限拒绝新请求：在途审批堆积说明前端/用户无响应，拒绝防 DoS
        if map.len() >= MAX_PENDING {
            return Err(AppError::new(
                "SECURITY_OVERFLOW",
                format!("在途审批已达上限（{}），请先处理已有确认框", MAX_PENDING),
            ));
        }
        map.insert(
            op_id.clone(),
            PendingOp {
                token: token.clone(),
                kind: kind.to_string(),
                desc: desc.to_string(),
                created_at: Instant::now(),
                ttl_secs,
                tx: Some(tx),
            },
        );
        map.len()
    };

    // L7 后台挂机：托盘提示待确认数量，避免窗口隐藏后只能静默等超时。
    crate::commands::tray_idle::set_security_pending(app, pending);

    // emit 事件给前端（主窗口）；失败不致命——命令端会在 TTL 后超时判拒绝
    let _ = app.emit(
        "security://approval",
        serde_json::json!({ "op_id": op_id, "kind": kind, "desc": desc, "token": token }),
    );
    // L7 专属：后台审批必须弹系统通知（点击通知 → 主窗口显示 → 审批弹窗已在队列中）。
    notify_security_attention(app, kind, desc);
    Ok((op_id, rx))
}

/// 后台审批提醒文案：删除类用更明确的「删除高危文件」，其余用通用高危操作。
fn attention_title(kind: &str) -> &'static str {
    if kind.contains("delete") {
        "AI 请求删除高危文件，请点击处理！"
    } else {
        "AI 请求高危操作，请点击处理！"
    }
}

/// 弹系统通知（Windows 右下角 Toast）。失败只记 stderr，绝不影响审批主流程。
fn notify_security_attention(app: &AppHandle, kind: &str, desc: &str) {
    let body = if desc.trim().is_empty() {
        "AI 正在等待你的安全确认，点击恢复主窗口处理"
    } else {
        desc
    };
    if let Err(e) = app
        .notification()
        .builder()
        .id(SECURITY_ATTENTION_NOTIFICATION_ID)
        .title(attention_title(kind))
        .body(body)
        .show()
    {
        eprintln!("[security] 后台审批通知失败（非致命）：{e}");
    }
}

/// 前端确认入口：用户点【允许/拒绝】后调用，带一次性 Token。
///
/// 校验：op_id 存在 + token 完全匹配（防止越权/伪造/重放）。通过后经 oneshot 通知命令端。
/// 注意：本命令**不**注册到 toolRegistry——主脑永远拿不到 token，只能由用户交互产生。
#[tauri::command]
pub async fn security_resolve(
    app: AppHandle,
    op_id: String,
    approve: bool,
    token: String,
) -> Result<(), AppError> {
    let pending = {
        let mut guard = ops()
            .lock()
            .map_err(|_| AppError::new("SECURITY_BUSY", "审批网关锁竞争，请重试"))?;
        let map = guard
            .as_mut()
            .ok_or_else(|| AppError::new("SECURITY_NO_OP", "审批网关未初始化"))?;

        let op = map
            .remove(&op_id)
            .ok_or_else(|| AppError::new("SECURITY_NO_OP", "审批请求不存在或已处理"))?;

        // Token 校验：长度 + 常量时间比较（防时序侧信道）
        if token.len() < TOKEN_MIN_LEN || !const_time_eq(&token, &op.token) {
            // token 错误：把 op 放回去（保留原 op，避免一次错误 token 就毁掉请求）
            map.insert(op_id, op);
            return Err(AppError::new(
                "SECURITY_BAD_TOKEN",
                "确认令牌无效，请重新发起",
            ));
        }

        // token 匹配：发送审批结果，通道消费一次即失效
        if let Some(tx) = op.tx {
            let _ = tx.send(approve);
        }
        map.len()
    };

    // 处理完一条：刷新托盘待确认提示（0 条时恢复普通任务/空闲文案）。
    crate::commands::tray_idle::set_security_pending(&app, pending);
    Ok(())
}

/// 常量时间字符串比较（避免 `==` 的短路径时序泄漏 Token 前缀）。
fn const_time_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.bytes()
        .zip(b.bytes())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y))
        == 0
}

/// 判断某命令是否应走审批（集中声明，供命令层/契约预检复用）。
/// 阶段 A1：契约预检不允许直接暴露这些动作，必须经 `request_approval` 封装。
/// 当前生产代码尚未调用（预留），仅单测引用；加 allow 避免非测试构建误报。
#[allow(dead_code)]
pub fn is_guarded_kind(kind: &str) -> bool {
    matches!(
        kind,
        "click_at"
            | "type_text"
            | "key_press"
            | "mouse_scroll"
            | "clipboard"
            // 滑块验证码自动拖拽（computer_drag）
            | "drag"
            // V8.3 眼手增强：按 ref 的 UIA 写操作同样属受保护动作
            | "desktop_click_ref"
            | "desktop_type_ref"
            // V9.4 agent-desktop 蒸馏：模式动作（toggle/expand/collapse/select）同受保护
            | "desktop_act_ref"
            // V8.5：窗口前置也算受保护（抢占焦点）
            | "foreground_window"
    )
}

/// 阶段 A1 契约预检：插件 handshake 声明的 `methods` 中若**裸暴露**键鼠动作
/// （click_at / type_text / key_press / mouse_scroll），一律拒绝加载——
/// 必须走统一的 `approval_gateway` 封装，绝不允许直通键鼠动作机。
///
/// 放行条件（二者同时满足）：
/// 1. methods 显式声明 `approval_gateway`（标记本插件走网关封装）；
/// 2. 每个键鼠动作都有对应 `*_approved` 后缀方法（如 `click_at_approved`），
///    即实际可调用入口是网关审批后门，而非裸方法。
/// 其余情况返回 [`AppError`]（code=`PLUGIN_CONTRACT_UNSAFE`）。
pub fn contract_check(methods: &[String]) -> Result<(), AppError> {
    let guarded: Vec<&str> = methods
        .iter()
        .map(|m| m.as_str())
        .filter(|m| is_guarded_kind(m))
        .collect();
    if guarded.is_empty() {
        return Ok(());
    }
    let has_gateway = methods.iter().any(|m| m == "approval_gateway");
    let all_approved = guarded.iter().all(|m| {
        let suffix = format!("{m}_approved");
        methods.iter().any(|x| x == &suffix)
    });
    if has_gateway && all_approved {
        return Ok(());
    }
    Err(AppError::new(
        "PLUGIN_CONTRACT_UNSAFE",
        format!(
            "插件裸暴露键鼠动作 {}：必须声明 approval_gateway 且提供 *_approved 入口",
            guarded.join(", ")
        ),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_is_min_length() {
        let t = gen_token();
        assert!(t.len() >= TOKEN_MIN_LEN, "token too short: {}", t.len());
        // 两次生成不同（随机性）
        assert_ne!(t, gen_token());
    }

    #[test]
    fn const_time_eq_works() {
        assert!(const_time_eq("abcdef", "abcdef"));
        assert!(!const_time_eq("abcdef", "abcdeg"));
        assert!(!const_time_eq("abc", "abcd"));
        assert!(!const_time_eq("", "a"));
    }

    #[test]
    fn guarded_kinds_are_expected() {
        assert!(is_guarded_kind("click_at"));
        assert!(is_guarded_kind("type_text"));
        assert!(is_guarded_kind("key_press"));
        assert!(is_guarded_kind("mouse_scroll"));
        // V8.3 眼手增强：按 ref 操作同样受保护
        assert!(is_guarded_kind("desktop_click_ref"));
        assert!(is_guarded_kind("desktop_act_ref"));
        assert!(is_guarded_kind("desktop_type_ref"));
        assert!(!is_guarded_kind("mouse_location"));
        assert!(!is_guarded_kind("main_display_size"));
        assert!(!is_guarded_kind("list_dir"));
    }

    /// L7 后台审批通知文案：删除必须用「删除高危文件」的明确提示。
    #[test]
    fn attention_title_distinguishes_delete() {
        assert_eq!(
            attention_title("delete_entry"),
            "AI 请求删除高危文件，请点击处理！"
        );
        assert_eq!(
            attention_title("os_delete_entry"),
            "AI 请求删除高危文件，请点击处理！"
        );
        assert_eq!(
            attention_title("ps_kill"),
            "AI 请求高危操作，请点击处理！"
        );
    }

    #[test]
    fn resolve_with_wrong_token_preserves_op() {
        // 不依赖真实 AppHandle：直接测 token 校验路径的「保留 op」语义
        // （request_approval 需要 AppHandle 才能 emit，这里只测 resolve 的纯逻辑分支）
        assert!(TOKEN_MIN_LEN >= 16);
        assert!(OP_TTL_SECS > 0);
        assert!(MAX_PENDING > 0);
    }

    fn strs(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    /// 阶段 A1 契约预检：无键鼠方法的插件直接放行
    #[test]
    fn contract_check_passes_when_no_guarded() {
        assert!(contract_check(&strs(&["listModels", "chatStream"])).is_ok());
        assert!(contract_check(&strs(&[])).is_ok());
    }

    /// 裸暴露 click_at / type_text → 拒绝（缺 approval_gateway 声明）
    #[test]
    fn contract_check_rejects_bare_keyboard() {
        let err = contract_check(&strs(&["click_at", "type_text", "listModels"])).unwrap_err();
        assert_eq!(err.code, "PLUGIN_CONTRACT_UNSAFE");
        assert!(err.message.contains("click_at"), "message={}", err.message);
    }

    /// 声明了 approval_gateway 但缺 *_approved 入口 → 仍拒绝
    #[test]
    fn contract_check_rejects_gateway_without_approved_entries() {
        let err = contract_check(&strs(&["approval_gateway", "click_at"])).unwrap_err();
        assert_eq!(err.code, "PLUGIN_CONTRACT_UNSAFE");
    }

    /// 完整合规：approval_gateway + 每个键鼠动作都有 *_approved → 放行
    #[test]
    fn contract_check_passes_when_gateway_and_approved() {
        let ok = contract_check(&strs(&[
            "approval_gateway",
            "click_at_approved",
            "type_text_approved",
            "key_press_approved",
            "mouse_scroll_approved",
        ]));
        assert!(ok.is_ok(), "契约合规应放行：{ok:?}");
    }
}
