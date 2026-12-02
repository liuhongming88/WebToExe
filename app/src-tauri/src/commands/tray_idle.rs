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

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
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

/// 最近完成的任务（设置页队列面板）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishedTask {
    pub label: String,
    pub ok: bool,
    /// 完成时刻（Unix 毫秒，前端格式化成「刚刚 / 3 分钟前」）
    pub at_ms: u64,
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
    /// 最近完成的任务（最多 12 条，新的在前）
    pub recent: Vec<FinishedTask>,
}

/// 落盘结构（`tray_queue.json`）。
///
/// 只持久化「最近完成 + 累计数」：排队中/运行中的任务在进程重启时已经不存在，
/// 把它们恢复成 queued/running 是假状态，会永远卡住 tooltip。
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PersistedQueue {
    recent: VecDeque<FinishedTask>,
    finished: usize,
}

/// 最近完成列表上限（够看板展示，又不会无限增长）。
const RECENT_LIMIT: usize = 12;

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 落盘路径：`%APPDATA%/WebToExeLhm/tray_queue.json`（与内核账本同目录）。
fn queue_file() -> Option<PathBuf> {
    dirs::data_dir().map(|d| d.join("WebToExeLhm").join("tray_queue.json"))
}

/// 系统通知点击后的产物定位信息。按通知 ID 保存，避免并发完成时误开最后一个任务。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactNotificationTarget {
    pub path: String,
    pub root: Option<String>,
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
    /// 等待人类确认的高危操作数量（security::gate 在途审批）。
    /// >0 时 tooltip 最高优先级显示，提醒用户窗口隐藏时也有待办。
    security_pending: usize,
    next_notification_id: i32,
    notification_targets: std::collections::HashMap<i32, ArtifactNotificationTarget>,
    /// 最近完成的任务（新的在前，最多 [`RECENT_LIMIT`] 条）
    recent: VecDeque<FinishedTask>,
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
        recent: m.recent.iter().cloned().collect(),
    }
}

/// 从状态机抽取可持久化部分。
fn persisted_of(m: &TrayMachine) -> PersistedQueue {
    PersistedQueue {
        recent: m.recent.clone(),
        finished: m.finished,
    }
}

fn write_persisted(path: &Path, p: &PersistedQueue) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let data = serde_json::to_vec_pretty(p)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    std::fs::write(path, data)
}

fn read_persisted(path: &Path) -> Option<PersistedQueue> {
    let data = std::fs::read(path).ok()?;
    serde_json::from_slice(&data).ok()
}

/// 把一次完成记入「最近完成」并落盘（新的在前）。
fn record_finished(label: Option<&str>, ok: bool) {
    let label = label
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .unwrap_or(if ok { "任务完成" } else { "任务失败" })
        .to_string();
    let persisted = with_machine(|m| {
        m.recent.push_front(FinishedTask {
            label,
            ok,
            at_ms: now_ms(),
        });
        while m.recent.len() > RECENT_LIMIT {
            m.recent.pop_back();
        }
        persisted_of(m)
    });
    if let Some(path) = queue_file() {
        if let Err(e) = write_persisted(&path, &persisted) {
            eprintln!("[tray_idle] 队列落盘失败（非致命）：{e}");
        }
    }
}

/// 启动加载：恢复「最近完成 + 累计通知数」。
///
/// 排队/运行中的任务**不恢复**——进程重启后它们已不存在，恢复成 queued/running
/// 只会让 tooltip 永远卡在「运行中」。真正的待执行任务由前端 taskQueue 自己恢复。
pub fn load_queue(app: &AppHandle) {
    let Some(path) = queue_file() else { return };
    let Some(p) = read_persisted(&path) else {
        return;
    };
    with_machine(|m| {
        m.recent = p.recent;
        m.finished = p.finished;
    });
    sync_tooltip(app);
}

/// 清空设置页「最近完成」记录（不动正在跑/排队的任务，避免面板与实际状态不一致）。
#[tauri::command]
pub fn tray_queue_clear(app: AppHandle) -> TraySnapshot {
    let snap = with_machine(|m| {
        m.recent.clear();
        m.finished = 0;
        snapshot_of(m)
    });
    if let Some(path) = queue_file() {
        let _ = write_persisted(&path, &PersistedQueue::default());
    }
    sync_tooltip(&app);
    snap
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
    // L7 安全优先：有待确认的高危操作时，任何挂机状态都让位给「请处理」提示。
    if m.security_pending > 0 {
        return format!(
            "{TRAY_TOOLTIP_BASE} · 等待 {} 项安全确认（点击恢复窗口）",
            m.security_pending
        );
    }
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

/// 同步「在途安全审批数」到托盘 tooltip（security::gate 在请求 / 处理审批时调用）。
///
/// 窗口关到托盘后，用户仍能从 tooltip 看到「等待 N 项安全确认」，
/// 配合系统 Toast 解决「后台审批静默到超时」的问题。
pub(crate) fn set_security_pending(app: &AppHandle, pending: usize) {
    with_machine(|m| m.security_pending = pending);
    sync_tooltip(app);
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

/// 通知点击回调按平台回传的通知 ID 取产物目标；取不到时仍只恢复主窗口。
pub(crate) fn artifact_notification_target(id: i32) -> Option<ArtifactNotificationTarget> {
    with_machine(|m| m.notification_targets.get(&id).cloned())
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
    artifact_path: Option<String>,
    project_root: Option<String>,
) -> TraySnapshot {
    let target = if ok {
        artifact_path
            .filter(|p| !p.trim().is_empty())
            .map(|path| ArtifactNotificationTarget {
                path,
                root: project_root,
            })
    } else {
        None
    };
    let (snap, _, label, notification_id) = with_machine(|m| {
        let label = m.live.remove(&id);
        if label.is_some() {
            m.running = m.running.saturating_sub(1);
        }
        // 还在跑的任务优先显示；没有跑的就保留排队标签，全空则清空
        m.label = m.live.values().next().cloned().or_else(|| {
            if m.queued > 0 {
                m.label.clone()
            } else {
                None
            }
        });
        let should_notify = notify.unwrap_or(true);
        let notification_id = if should_notify {
            m.finished += 1;
            m.next_notification_id = m.next_notification_id.wrapping_add(1).max(1);
            let notification_id = m.next_notification_id;
            if let Some(target) = target {
                m.notification_targets.insert(notification_id, target);
            }
            // 通知中心可能保留很久，但内存映射只需覆盖近期任务，防止无限增长。
            if m.notification_targets.len() > 128 {
                if let Some(oldest) = m
                    .notification_targets
                    .keys()
                    .find(|key| **key != notification_id)
                    .copied()
                {
                    m.notification_targets.remove(&oldest);
                }
            }
            Some(notification_id)
        } else {
            None
        };
        (snapshot_of(m), should_notify, label, notification_id)
    });
    // 最近完成记录：无论是否弹通知都记（设置页队列面板的事实来源），并立即落盘。
    let finished_label = label.clone().or_else(|| title.clone());
    record_finished(finished_label.as_deref(), ok);
    sync_tooltip(&app);
    if let Some(notification_id) = notification_id {
        let t = title.unwrap_or_else(|| {
            if ok {
                "任务完成".into()
            } else {
                "任务失败".into()
            }
        });
        let b = body.unwrap_or_else(|| {
            label
                .map(|l| format!("{l} 已结束"))
                .unwrap_or_else(|| "挂机任务已结束".into())
        });
        if let Err(e) = app
            .notification()
            .builder()
            .id(notification_id)
            .title(&t)
            .body(&b)
            .show()
        {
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
        let _ = tray_task_finish(
            app,
            COMPAT_ID.into(),
            true,
            None,
            None,
            Some(false),
            None,
            None,
        );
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
        assert!(
            tip.contains("编译打包中"),
            "运行中的队列任务优先展示：{tip}"
        );
        assert!(
            !tip.contains("当前任务"),
            "有运行任务时不再重复 ambient：{tip}"
        );
    }

    /// L7：待安全确认 >0 时，tooltip 必须压过运行中/空闲文案，明确提示用户处理。
    #[test]
    fn security_pending_overrides_other_tooltip_states() {
        let running = TrayMachine {
            running: 1,
            label: Some("主脑写代码".into()),
            security_pending: 2,
            ..Default::default()
        };
        let tip = tooltip_of(&running);
        assert!(
            tip.contains("等待 2 项安全确认"),
            "待审批提示必须优先：{tip}"
        );
        assert!(
            !tip.contains("主脑写代码"),
            "有待审批时不再展示普通任务：{tip}"
        );

        let idle = TrayMachine {
            security_pending: 1,
            ..Default::default()
        };
        assert!(tooltip_of(&idle).contains("等待 1 项安全确认"));
        // 清零后恢复普通空闲文案
        assert_eq!(
            tooltip_of(&TrayMachine::default()),
            "WebToExeLhm AI 软件工厂 · 空闲"
        );
    }

    /// V9.0：队列落盘 round-trip（最近完成 + 累计数），以及 recent 上限裁剪。
    #[test]
    fn persisted_queue_round_trip_and_recent_cap() {
        let path =
            std::env::temp_dir().join(format!("wte-tray-queue-test-{}.json", std::process::id()));
        let mut p = PersistedQueue::default();
        p.finished = 7;
        p.recent.push_front(FinishedTask {
            label: "编译打包中".into(),
            ok: true,
            at_ms: 1_700_000_000_000,
        });
        write_persisted(&path, &p).expect("落盘应成功");
        let back = read_persisted(&path).expect("读回应成功");
        assert_eq!(back.finished, 7);
        assert_eq!(back.recent.len(), 1);
        assert!(back.recent[0].ok);
        assert_eq!(back.recent[0].label, "编译打包中");
        let _ = std::fs::remove_file(&path);

        // 超过上限只保留最近 RECENT_LIMIT 条（新的在前）
        let mut m = TrayMachine::default();
        for i in 0..(RECENT_LIMIT + 5) {
            m.recent.push_front(FinishedTask {
                label: format!("t{i}"),
                ok: i % 2 == 0,
                at_ms: i as u64,
            });
            while m.recent.len() > RECENT_LIMIT {
                m.recent.pop_back();
            }
        }
        let snap = snapshot_of(&m);
        assert_eq!(snap.recent.len(), RECENT_LIMIT);
        assert_eq!(snap.recent[0].label, format!("t{}", RECENT_LIMIT + 4));
    }

    #[test]
    fn notification_targets_stay_bound_to_their_own_ids() {
        let first = ArtifactNotificationTarget {
            path: r"D:\one\shop.exe".into(),
            root: Some(r"D:\one".into()),
        };
        let second = ArtifactNotificationTarget {
            path: r"D:\two\pay.exe".into(),
            root: Some(r"D:\two".into()),
        };
        with_machine(|m| {
            m.notification_targets.insert(910_001, first);
            m.notification_targets.insert(910_002, second);
        });
        let target = artifact_notification_target(910_001).expect("first target");
        assert_eq!(target.path, r"D:\one\shop.exe");
        assert_eq!(target.root.as_deref(), Some(r"D:\one"));
        let other = artifact_notification_target(910_002).expect("second target");
        assert_eq!(other.path, r"D:\two\pay.exe");
        with_machine(|m| {
            m.notification_targets.remove(&910_001);
            m.notification_targets.remove(&910_002);
        });
    }
}
