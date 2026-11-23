//! security/redline.rs — L7 安全红线：全局最顶层拦截器（防线一/四公共底座）。
//!
//! 与 [`gate`] 的分工：
//! - [`gate`]（审批网关）：**需人类确认**的动作（键鼠/杀进程/写注册表/剪贴板）→ 挂起等待
//!   用户一次性 Token，人类不点头绝不执行。这是「可协商」的确认流程。
//! - [`redline`]（本模块）：**不可饶恕红线**（资金支付 / 公网发布 / 改系统环境变量 / 删除大量
//!   文件）→ **直接 `Err` 拒绝，绝不进入确认流程**，绕过 AI 幻觉与 Prompt Injection 诱导。
//!   这是「不可协商」的绝对红线。
//!
//! 连续拦截熔断（防线四 · 红色报警）：被本模块（或上层确认流程）连续拦截
//! [`REDLINE_STRIKE_LIMIT`] 次 → emit `security://redline` 事件，前端弹全屏红色警告
//! 「AI 可能失控或陷入死循环，已强行冻结」并强杀当前任务。

use crate::error::AppError;
use crate::security::gate;
use std::sync::atomic::{AtomicU32, Ordering};
use tauri::AppHandle;
use tauri::Emitter;

/// 连续拦截触发冻结的阈值（防线四：连续 3 次被安全机制拦截 → 红色冻结）。
pub const REDLINE_STRIKE_LIMIT: u32 = 3;

/// 「删除大量文件」判定阈值：单次删除超过此数量视为不可饶恕红线（防 AI 一次清库）。
pub const DELETE_MANY_THRESHOLD: usize = 200;

/// 连续拦截计数（前端收到 `security://redline` 并人类接管后应 [`reset_strikes`] 复位）。
static STRIKES: AtomicU32 = AtomicU32::new(0);

/// 当前连续拦截计数（前端看板 / 单测读取）。
pub fn strikes() -> u32 {
    STRIKES.load(Ordering::SeqCst)
}

/// 人类接管后复位计数（AI 脱困，恢复正常拦截语义）。
pub fn reset_strikes() {
    STRIKES.store(0, Ordering::SeqCst);
}

/// 不可饶恕红线类别：这些操作**绝对不允许 AI 自动执行**，直接拒绝。
///
/// 防线四（HITL）「不可饶恕红线」：
/// - `pay`：资金支付（任何形式的扣款/下单/转账）
/// - `publish`：向公网发布代码（Gitee/GitHub release、公网部署）
/// - `env_write`：修改系统环境变量（全局 PATH / 系统级变量）
/// - `delete_many`：删除大量文件（一次超过 [`DELETE_MANY_THRESHOLD`]）
/// - `escape_sandbox`：自进化写入试图越出影子沙箱（直接覆盖活源码/活安装目录/系统目录）
pub fn is_forbidden_always(kind: &str) -> bool {
    matches!(
        kind,
        "pay"
            | "publish"
            | "env_write"
            | "delete_many"
            | "shell_high_risk"
            | "escape_sandbox"
    )
}

/// 需人类确认的高危类别（可协商：挂起等 Token）。与 [`gate`] 的键鼠/破坏动作清单对齐。
pub fn is_confirm_required(kind: &str) -> bool {
    matches!(
        kind,
        "delete_entry" | "os_delete" | "ps_kill" | "reg_write" | "clipboard_write"
    ) || gate::is_guarded_kind(kind)
}

/// 全局最顶层拦截器：**不可饶恕红线直接 `Err`，绕过 AI 幻觉**。
///
/// 调用约定：高危命令在真正执行动作**之前**调用本函数。`Ok(())` = 放行（可继续，
/// 如需确认再走 [`gate::request_approval`]）；`Err` = 已拒绝，命令必须立即返回、不得执行。
///
/// 副作用：命中红线时记录一次拦截；连续 [`REDLINE_STRIKE_LIMIT`] 次 → emit
/// `security://redline`（前端红色冻结）。计数在人类接管（[`reset_strikes`]）后复位。
pub fn guard_dangerous_action(app: &AppHandle, kind: &str, detail: &str) -> Result<(), AppError> {
    if is_forbidden_always(kind) {
        record_strike(app, kind);
        return Err(AppError::new(
            "REDLINE_FORBIDDEN",
            format!(
                "【安全红线·禁止 AI 自动执行】{kind}：{detail}。此操作属于不可饶恕红线，必须由你亲自完成，AI 无权代为执行。"
            ),
        ));
    }
    Ok(())
}

/// 记录一次拦截；连续达到 [`REDLINE_STRIKE_LIMIT`] → emit `security://redline` 并复位计数。
fn record_strike(app: &AppHandle, kind: &str) {
    let n = STRIKES.fetch_add(1, Ordering::SeqCst) + 1;
    if n >= REDLINE_STRIKE_LIMIT {
        STRIKES.store(0, Ordering::SeqCst);
        let _ = app.emit(
            "security://redline",
            serde_json::json!({
                "strikes": n,
                "kind": kind,
                "message": "AI 可能失控或陷入死循环，已强行冻结",
            }),
        );
    }
}

/// 判断单次删除文件数量是否越过不可饶恕红线（删除大量文件）。
pub fn delete_is_many(count: usize) -> bool {
    count > DELETE_MANY_THRESHOLD
}

/// 人类接管后复位连续拦截计数（前端红色冻结弹窗【我接管了】按钮调用）。
#[tauri::command]
pub fn security_reset_strikes() {
    reset_strikes();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forbidden_always_kinds() {
        for k in [
            "pay",
            "publish",
            "env_write",
            "delete_many",
            "shell_high_risk",
            "escape_sandbox",
        ] {
            assert!(is_forbidden_always(k), "{k} 应为不可饶恕红线");
        }
        for k in ["delete_entry", "ps_kill", "click_at", "list_dir"] {
            assert!(!is_forbidden_always(k), "{k} 不应是不可饶恕红线");
        }
    }

    #[test]
    fn confirm_required_kinds() {
        assert!(is_confirm_required("delete_entry"));
        assert!(is_confirm_required("ps_kill"));
        assert!(is_confirm_required("click_at"));
        assert!(is_confirm_required("reg_write"));
        assert!(!is_confirm_required("list_dir"));
        assert!(!is_confirm_required("pay")); // pay 是红线，不是「确认」类
    }

    #[test]
    fn delete_many_threshold() {
        assert!(!delete_is_many(DELETE_MANY_THRESHOLD));
        assert!(delete_is_many(DELETE_MANY_THRESHOLD + 1));
        assert!(!delete_is_many(3));
    }

    #[test]
    fn strike_limit_is_three() {
        assert_eq!(REDLINE_STRIKE_LIMIT, 3);
    }

    #[test]
    fn reset_clears_strikes() {
        reset_strikes();
        assert_eq!(strikes(), 0);
    }
}
