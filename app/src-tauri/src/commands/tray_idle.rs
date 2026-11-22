//! 托盘挂机状态机（V9.0 蓝图功能① 完整版）。
//!
//! 零新增架构：依赖已注册的系统托盘 `main-tray`（lib.rs TrayIconBuilder）+ 已注册的
//! `tauri_plugin_notification` 通知插件。
//!
//! 状态机（`idle → queued → running → idle`，多任务按计数排队）：
//!
//! ```text
//!          tray_task_push        tray_task_begin
//!   idle ────────────────▶ queued ───────────────▶ running
//!     ▲                     ▲   │                    │
//!     │      finish         │   │ finish(队列还有)   │
//!     └─────────────────────┘   └────────────────────┘
//! ```
//!
//! - `tray_task_push(label)`：任务入队（还没开跑）→ queued，托盘提示「排队 N 个」
//! - `tray_task_begin(id, label)`：真正开跑 → running，托盘提示 label
//! - `tray_task_finish(id, ok, title, body, notify)`：收尾 → 完成通知 + 出队；队列空才回 idle
//! - `tray_state_get()`：读快照（phase / queued / running / label / finished），供前端看板与验收
//!
//! 兼容入口 `tray_set_busy` / `notify_done` 保留，内部走同一状态机，
//! devmode 既有调用点零返工。

use serde::Serialize;
use std::sync::Mutex;
use tauri::AppHandle;
use tauri_plugin_notification::NotificationExt;

/// 托盘基础文案（与 lib.rs `TrayIconBuilder::tooltip` 保持一致，避免状态切换后丢失品牌）。
const TRAY_TOOLTIP_BASE: &str = "WebToExeLhm AI 软件工厂";

/// 挂机状态机相位
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TrayPhase {
    #[default]
    Idle,
    Queued,
    Running,
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraySnapshot {
    pub phase: TrayPhase,
    /// 排队等待的任务数（不含正在跑的）
    pub queued: usize,
    /// 正在跑的任务数
    pub running: usize,
    /// 当前正在跑的任务标签
    pub label: Option<String>,
    /// 已弹完成通知的累计条数（前端看板计数用）
    pub finished: usize,
}

#[derive(Debug, Default)]
struct TrayMachine {
    queued: usize,
    running: usize,
    label: Option<String>,
    finished: usize,
    /// 已 begin 未 finish 的任务 id → 标签（支持多任务并行挂机）
    live: std::collections::HashMap<String, String>,
    /// 前台「当前任务」文案（主脑写码 / 对话 / 操作桌面等未走队列的长任务）。
    /// 只影响 tooltip，不改变 phase/queued/running，避免把 UI 的挂机 chip 误点亮。
    ambient: Option<String>,
}

static MACHINE: Mutex<Option<TrayMachine>> = Mutex::new(None);

fn with_machine<T>(f: impl FnOnce(&mut TrayMachine) -> T) -> T {
    let mut guard = MACHINE.lock().unwrap_or_else(|e| e.into_inner());
    let m = guard.get_or_insert_with(TrayMachine::default);
    f(m)
}

fn snapshot_of(m: &TrayMachine) -> TraySnapshot {
    TraySnapshot {
        phase: phase_of(m),
        queued: m.queued,
        running: m.running,
        label: m.label.clone(),
        finished: m.finished,
    }
}

fn phase_of(m: &TrayMachine) -> TrayPhase {
    if m.running > 0 {
        TrayPhase::Running
    } else if m.queued > 0 {
        TrayPhase::Queued
    } else {
        TrayPhase::Idle
    }
}

fn tooltip_of(m: &TrayMachine) -> String {
    match phase_of(m) {
        TrayPhase::Idle => match m.ambient.as_deref() {
            Some(task) if !task.trim().is_empty() => {
                format!("{TRAY_TOOLTIP_BASE} · 当前任务：{task}")
            }
            _ => format!("{TRAY_TOOLTIP_BASE} · 空闲"),
        },
        TrayPhase::Queued => format!("{TRAY_TOOLTIP_BASE} · 排队 {} 个任务", m.queued),
        TrayPhase::Running => {
            let label = m.label.clone().unwrap_or_else(|| "任务执行中".into());
            if m.queued > 0 {
                format!("{TRAY_TOOLTIP_BASE} · {label}（另排队 {} 个）", m.queued)
            } else {
                format!("{TRAY_TOOLTIP_BASE} · {label}")
            }
        }
    }
}

/// 初始 tooltip（lib.rs 建托盘时用，保证「空闲」也带品牌与状态，而不是裸品牌名）。
pub(crate) fn initial_tooltip() -> String {
    tooltip_of(&TrayMachine::default())
}

/// 托盘提示同步：失败只记 stderr，绝不让状态机把任务拖挂。
fn sync_tooltip(app: &AppHandle) {
    let tip = with_machine(|m| tooltip_of(m));
    match app.tray_by_id("main-tray") {
        Some(tray) => {
            if let Err(e) = tray.set_tooltip(Some(&tip)) {
                eprintln!("[tray_idle] tooltip 更新失败（非致命）：{e}");
            }
        }
        None => eprintln!("[tray_idle] 系统托盘未就绪（main-tray），跳过 tooltip"),
    }
}

/// 状态快照（前端看板 / 验收脚本读）。
#[tauri::command]
pub fn tray_state_get() -> TraySnapshot {
    with_machine(|m| snapshot_of(m))
}

/// 设置「当前任务」文案（只影响托盘 tooltip，不改变排队/运行相位）。
///
/// 主脑写码 / 纯对话 / 桌面操作这类长任务没有走 `tray_task_push` 队列，
/// 但用户把窗口关到托盘后仍需从 tooltip 看到「现在在干什么」。前端在
/// `dev.busy` 翻转时调用：开始传任务摘要，结束传 None 清空。
#[tauri::command]
pub fn tray_set_task(app: AppHandle, label: Option<String>) -> TraySnapshot {
    let snap = with_machine(|m| {
        m.ambient = label.and_then(|l| {
            let t = l.trim().to_string();
            if t.is_empty() {
                None
            } else {
                // tooltip 过长会被 Windows 截断：统一收敛到 60 字。
                Some(t.chars().take(60).collect())
            }
        });
        snapshot_of(m)
    });
    sync_tooltip(&app);
    snap
}

/// 任务入队（还没开跑）。返回最新快照。
#[tauri::command]
pub fn tray_task_push(app: AppHandle, label: Option<String>) -> TraySnapshot {
    let snap = with_machine(|m| {
        m.queued += 1;
        if m.label.is_none() {
            m.label = label;
        }
        snapshot_of(m)
    });
    sync_tooltip(&app);
    snap
}

/// 任务真正开跑。`id` 用于配对 finish（重复 begin 幂等，不会多算 running）。
#[tauri::command]
pub fn tray_task_begin(app: AppHandle, id: String, label: Option<String>) -> TraySnapshot {
    let snap = with_machine(|m| {
        m.queued = m.queued.saturating_sub(1);
        let lab = label.unwrap_or_else(|| "任务执行中".into());
        if m.live.insert(id, lab.clone()).is_none() {
            m.running += 1;
        }
        m.label = Some(lab);
        snapshot_of(m)
    });
    sync_tooltip(&app);
    snap
}

/// 任务收尾：出队 + 完成通知。`notify=false` 时只出队不弹通知。
#[tauri::command]
pub fn tray_task_finish(
    app: AppHandle,
    id: String,
    ok: bool,
    title: Option<String>,
    body: Option<String>,
    notify: Option<bool>,
) -> TraySnapshot {
    let (snap, should_notify, label) = with_machine(|m| {
        let label = m.live.remove(&id);
        if label.is_some() {
            m.running = m.running.saturating_sub(1);
        }
        // 还在跑的任务优先显示；没有跑的就保留排队标签，全空则清空
        m.label = m
            .live
            .values()
            .next()
            .cloned()
            .or_else(|| if m.queued > 0 { m.label.clone() } else { None });
        let should_notify = notify.unwrap_or(true);
        if should_notify {
            m.finished += 1;
        }
        (snapshot_of(m), should_notify, label)
    });
    sync_tooltip(&app);
    if should_notify {
        let t = title.unwrap_or_else(|| if ok { "任务完成".into() } else { "任务失败".into() });
        let b = body.unwrap_or_else(|| {
            label
                .map(|l| format!("{l} 已结束"))
                .unwrap_or_else(|| "挂机任务已结束".into())
        });
        if let Err(e) = app.notification().builder().title(&t).body(&b).show() {
            eprintln!("[tray_idle] 完成通知失败（非致命）：{e}");
        }
    }
    snap
}

/// 兼容入口（devmode 既有"编译打包中"调用）：等价于 begin/finish 一个匿名任务。
#[tauri::command]
pub fn tray_set_busy(app: AppHandle, busy: bool, label: Option<String>) -> Result<(), String> {
    const COMPAT_ID: &str = "__tray_legacy__";
    if busy {
        let _ = tray_task_begin(app, COMPAT_ID.into(), label);
    } else {
        let _ = tray_task_finish(app, COMPAT_ID.into(), true, None, None, Some(false));
    }
    Ok(())
}

/// 兼容入口：任务完成通知（不改状态机相位，只弹通知）。
#[tauri::command]
pub fn notify_done(app: AppHandle, title: String, body: String) -> Result<(), String> {
    app.notification()
        .builder()
        .title(&title)
        .body(&body)
        .show()
        .map_err(|e| {
            eprintln!("[tray_idle] notify_done 失败（非致命）：{e}");
            e.to_string()
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn phase(queued: usize, running: usize) -> TrayPhase {
        let m = TrayMachine {
            queued,
            running,
            ..Default::default()
        };
        phase_of(&m)
    }

    #[test]
    fn phase_transitions_are_monotonic() {
        assert_eq!(phase(0, 0), TrayPhase::Idle);
        assert_eq!(phase(1, 0), TrayPhase::Queued);
        assert_eq!(phase(0, 1), TrayPhase::Running);
        // 有任务在跑时，排队数不能把相位盖成 queued
        assert_eq!(phase(2, 1), TrayPhase::Running);
    }

    #[test]
    fn tooltip_reflects_queue_depth() {
        let running = TrayMachine {
            queued: 2,
            running: 1,
            label: Some("编译打包中".into()),
            ..Default::default()
        };
        let tip = tooltip_of(&running);
        assert!(tip.contains("编译打包中"), "running 标签要出现在 tooltip");
        assert!(tip.contains("另排队 2 个"), "排队深度要出现在 tooltip");

        let idle = tooltip_of(&TrayMachine::default());
        assert_eq!(idle, "WebToExeLhm AI 软件工厂 · 空闲");
    }

    #[test]
    fn ambient_tooltip_shows_current_task_but_yields_to_running() {
        let idle = TrayMachine {
            ambient: Some("主脑写代码：贪吃蛇".into()),
            ..Default::default()
        };
        let tip = tooltip_of(&idle);
        assert!(tip.contains("当前任务"), "空闲时也要显示当前任务：{tip}");
        assert!(tip.contains("贪吃蛇"), "任务摘要要出现在 tooltip：{tip}");

        let running = TrayMachine {
            running: 1,
            label: Some("编译打包中".into()),
            ambient: Some("主脑写代码：贪吃蛇".into()),
            ..Default::default()
        };
        let tip = tooltip_of(&running);
        assert!(tip.contains("编译打包中"), "运行中的队列任务优先展示：{tip}");
        assert!(!tip.contains("当前任务"), "有运行任务时不再重复 ambient：{tip}");
    }
}
