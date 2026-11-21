//! 最小挂机（P0 底座确认 / 蓝图功能① 极简起步）。
//!
//! 零新增架构：依赖已注册的系统托盘 `main-tray`（lib.rs TrayIconBuilder）+ 已注册的
//! `tauri_plugin_notification` 通知插件。前端在长任务生命周期调用：
//!   - 任务开始 → `tray_set_busy(true, Some("编译打包中"))`
//!   - 任务结束 → `tray_set_busy(false, None)` + `notify_done("构建完成", "产物已生成")`
//!
//! 说明：这是「真·后台长时任务」的最小闭环（托盘忙/闲状态 + 优雅完成通知），
//! 不引入独立挂机队列（队列与断点恢复属 P1 挂机模式完整实现，见 V9.0 蓝图功能① P2）。

use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;

/// 托盘基础文案（与 lib.rs `TrayIconBuilder::tooltip` 保持一致，避免状态切换后丢失品牌）。
const TRAY_TOOLTIP_BASE: &str = "WebToExeLhm AI 软件工厂";

/// 托盘忙/闲状态：动态更新 tooltip。
///
/// - `busy=true`：`<基础> · <label 或「忙碌中」>`（后台有长任务在跑）
/// - `busy=false`：`<基础> · 空闲`
///
/// 用 tooltip 而非图标：图标需额外资源文件，tooltip 零资源依赖、可即时切换，
/// 符合「极简起步」红线；图标态变化留给 P1（挂机模式完整版）。
#[tauri::command]
pub fn tray_set_busy(app: AppHandle, busy: bool, label: Option<String>) -> Result<(), String> {
    let Some(tray) = app.tray_by_id("main-tray") else {
        return Err("系统托盘未就绪（main-tray）".into());
    };
    let tip = if busy {
        let verb = label.unwrap_or_else(|| "忙碌中".into());
        format!("{TRAY_TOOLTIP_BASE} · {verb}")
    } else {
        format!("{TRAY_TOOLTIP_BASE} · 空闲")
    };
    tray.set_tooltip(Some(&tip)).map_err(|e| e.to_string())
}

/// 任务完成通知：系统通知（点击唤起主窗口由 P1 打磨阶段接 `on_notification_event`）。
///
/// 非关键路径：通知失败不阻塞调用方（返回 Ok，仅日志），保证挂机通知永远不拖累主流程。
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
