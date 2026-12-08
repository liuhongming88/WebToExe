//! 测试专用：真实工具链 / 真实 node 子进程的互斥锁。
//!
//! 背景（`cargo test` 默认并行门禁 2 红的真因）：
//! - `commands::abort` 的用例会真的调用「终止任务」脚本，按白名单**强杀**
//!   本进程派生的 g++ / cc1plus / as / ld / rustc；
//! - `orchestrator` 的真实编译用例同时在跑 `g++`。
//! 两者并发时，前者的强杀会把后者的 g++ 打死 → 子进程退出码缺失、stderr 为空、
//! 测试看到「g++ 失败但 stderr 为空（退出码 -1）」，于是串行跑全绿、并行跑必红。
//!
//! 同一脚本的白名单里还有 `node.exe`：所以凡是真的 spawn node 子进程的用例
//! （`commands::connectors` 的 GitHub/S3 适配器、`plugin_runtime` 的插件进程池用例）
//! 也必须与 abort 用例互斥，否则 node 会在半途被强杀，表现为
//! 「适配器提前退出，stderr 为空」。
//!
//! 修复口径：凡是「真的起工具链」「真的起 node」「真的强杀进程」的用例，一律先拿对应的
//! 全局锁；加锁顺序固定为 `toolchain → node → pool`，避免锁顺序倒置导致死锁。
//! 目标：默认并行 `cargo test` 也全绿（等价于 `#[serial]`，不额外引依赖）。

use std::sync::{Mutex, MutexGuard, OnceLock};

static TOOLCHAIN_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static NODE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

/// 取工具链测试锁。前一个用例 panic 污染了锁时用 `into_inner` 继续，避免一次失败连坐后续。
pub fn toolchain() -> MutexGuard<'static, ()> {
    TOOLCHAIN_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// 取 node 子进程测试锁。凡 spawn node 的用例都先拿它，避开 abort 用例的 `node.exe` 强杀。
pub fn node() -> MutexGuard<'static, ()> {
    NODE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}
