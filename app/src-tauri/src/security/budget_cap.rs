//! 防线二 · 任务级 Budget Cap（挂起 + 人类确认）
//!
//! 与 `redline.rs`（不可饶恕红线，直接 `Err` 拒绝，不可协商）分工明确：
//! - `redline`：**不可饶恕**——资金支付 / 公网发布 / 改系统环境变量 / 删大量文件 → 绝不执行；
//! - `budget_cap`：**可协商资源红线（HITL）**——任务 Token 达上限时**挂起**并弹窗
//!   「老板，该任务已消耗 10 万 Token，是否继续？」，人类点「继续」→ 上调上限放行，
//!   点「停止」/ 超时 → 任务终止。
//!
//! 关键设计：达上限**不是静默停**，而是「等人类拍板」。这正是「人工终极接管」在
//! 资源维度的落地——AI 烧到预算线时没有权力自己加码，必须人类点头。
//!
//! 幂等性：同一时刻只允许一个挂起请求在途（`SUSPENDED` 原子互锁），避免并发任务
//! 各自弹窗互相覆盖。并发挂起请求直接按「停止」处理（安全默认：不烧钱）。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

/// 后台挂机单任务 Token 上限：10 万（架构师定调，与 `kernel::budget::DEFAULT_IDLE_BUDGET_CAP` 同值）。
pub const DEFAULT_IDLE_BUDGET_CAP: u64 = 100_000;
/// 人类确认等待超时：5 分钟不拍板视为「停止」（不烧钱是安全默认）。
pub const CAP_CONFIRM_TIMEOUT: Duration = Duration::from_secs(300);

/// 全局 AppHandle：`install_handle` 在 setup 时注入（emit 事件用）。
static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
/// 挂起请求是否在途（原子互锁，幂等防并发弹窗）。
static SUSPENDED: AtomicBool = AtomicBool::new(false);
/// 人类拍板通道：`suspend_and_await` 放 Sender，`resolve` 消费。
static PENDING: Mutex<Option<std::sync::mpsc::Sender<bool>>> = Mutex::new(None);

/// setup 时注入全局 AppHandle（幂等）。
pub fn install_handle(app: tauri::AppHandle) {
    let _ = APP.set(app);
}

/// 是否处于「等待人类拍板」状态（前端可据此禁用重复触发）。
pub fn suspended() -> bool {
    SUSPENDED.load(Ordering::SeqCst)
}

/// 任务 Token 达上限 → 挂起并等人类确认。
///
/// 返回 `true` = 继续（人类点「继续」），`false` = 停止（点「停止」或超时）。
///
/// 阻塞等待（有超时）。调用方应把本函数放在后台任务里；「挂起」本身就是暂停该任务，
/// 等待期间任务线程停在这个 gate 上，直到人类拍板或超时。
pub fn suspend_and_await(used_tokens: u64, cap: u64) -> bool {
    // 并发挂起请求直接按「停止」处理（不叠加弹窗，不烧钱）。
    if !SUSPENDED
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        return false;
    }
    let (tx, rx) = std::sync::mpsc::channel::<bool>();
    {
        let mut g = PENDING.lock().unwrap_or_else(|e| e.into_inner());
        *g = Some(tx);
    }
    // 前端 BudgetCapDialog 弹窗事件
    if let Some(app) = APP.get() {
        use tauri::Emitter;
        let _ = app.emit(
            "security://budget-cap",
            serde_json::json!({
                "usedTokens": used_tokens,
                "cap": cap,
                "hint": format!("老板，该任务已消耗 {} Token，是否继续？", cap),
            }),
        );
    }
    let approved = rx.recv_timeout(CAP_CONFIRM_TIMEOUT).unwrap_or(false);
    {
        let mut g = PENDING.lock().unwrap_or_else(|e| e.into_inner());
        *g = None;
    }
    SUSPENDED.store(false, Ordering::SeqCst);
    approved
}

/// 人类拍板（前端按钮回调）：`approved=true` 继续，`false` 停止。幂等：无挂起请求时静默忽略。
pub fn resolve(approved: bool) {
    let sender = {
        let mut g = PENDING.lock().unwrap_or_else(|e| e.into_inner());
        g.take()
    };
    if let Some(tx) = sender {
        let _ = tx.send(approved);
    }
}

/// Tauri 命令：`security_budget_cap_resolve(approved)`——人类对「是否继续」拍板。
#[tauri::command]
pub fn security_budget_cap_resolve(approved: bool) {
    resolve(approved);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试互斥：gate 是全局单例，并行测试共享 SUSPENDED/PENDING 会互相干扰，
    /// 必须串行跑，且每个用例开始前清理全局状态。
    static TEST_LOCK: Mutex<()> = Mutex::new(());

    /// 清空全局状态（仅测试用）：确保用例间不残留挂起标记 / 未消费拍板。
    fn reset_for_test() {
        *PENDING.lock().unwrap_or_else(|e| e.into_inner()) = None;
        SUSPENDED.store(false, Ordering::SeqCst);
    }

    /// 等 PENDING 真正就位再拍板（消除 50ms 竞态），带超时。
    fn resolve_when_ready(approved: bool) {
        let deadline = std::time::Instant::now() + Duration::from_millis(2000);
        while std::time::Instant::now() < deadline {
            {
                let g = PENDING.lock().unwrap_or_else(|e| e.into_inner());
                if g.is_some() {
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        resolve(approved);
    }

    #[test]
    fn resolve_without_pending_is_noop() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset_for_test();
        // 无挂起请求时 resolve 不 panic、不写任何状态
        resolve(true);
        resolve(false);
        assert!(!suspended());
        reset_for_test();
    }

    #[test]
    fn suspend_resolve_roundtrip() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset_for_test();
        // 用线程模拟人类拍板：PENDING 就位后发「继续」
        let handle = std::thread::spawn(|| resolve_when_ready(true));
        let approved = suspend_and_await(100_000, 100_000);
        assert!(approved, "拍板「继续」应返回 true");
        let _ = handle.join();
        assert!(!suspended(), "拍板后必须复位挂起状态");
        reset_for_test();
    }

    #[test]
    fn concurrent_suspend_second_is_rejected() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset_for_test();
        // 第一个挂起：resolve 线程 50ms 后拍板「停止」
        let resolver = std::thread::spawn(|| resolve_when_ready(false));
        let first = suspend_and_await(100, 100);
        assert!(!first, "拍板「停止」应返回 false");
        let _ = resolver.join();
        assert!(!suspended(), "拍板后必须复位挂起状态");
        reset_for_test();

        // 手动占用挂起状态模拟「第一个还没拍板」，第二个应立即拒绝
        assert!(
            SUSPENDED
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok(),
            "应能手动占住挂起状态"
        );
        assert!(!suspend_and_await(100, 100), "并发挂起请求必须按「停止」处理");
        SUSPENDED.store(false, Ordering::SeqCst);
        reset_for_test();
    }
}
