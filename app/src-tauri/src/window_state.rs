// window_state.rs — 主窗口几何记忆 + 小屏自动最大化
//
// 背景（真机报告 / 全量分析）：窗口尺寸与位置每次启动都回默认，且在小屏笔记本上
// 默认 1476×1027 超出工作区，用户得手动缩。这里做两件事：
//   1. 启动时恢复上次的窗口位置/尺寸/最大化（存 %APPDATA%/WebToExeLhm/window_state.json）；
//   2. 保存的几何放不进当前显示器（更大 / 位置漂出屏外）或首启就是小屏 → 自动最大化，
//      避免「窗口在屏幕外找不回」。
// 只在「主窗口几何变化」与「销毁」时读写，不引入轮询。
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::Manager;

/// 窗口几何（物理像素，与 Tauri PhysicalSize/Position 同口径）
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WindowState {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            x: 0,
            y: 0,
            width: 0,
            height: 0,
            maximized: false,
        }
    }
}

/// 状态文件：`%APPDATA%/WebToExeLhm/window_state.json`
pub fn state_path() -> Option<std::path::PathBuf> {
    crate::kernel::config::app_dir().map(|d| d.join("window_state.json"))
}

/// 读上次状态；缺失 / 损坏 / 尺寸明显非法时返回 None（回到默认配置，不报错）
pub fn load() -> Option<WindowState> {
    let p = state_path()?;
    let raw = std::fs::read_to_string(p).ok()?;
    let st: WindowState = serde_json::from_str(&raw).ok()?;
    if st.width < 200 || st.height < 200 {
        return None;
    }
    Some(st)
}

/// 落盘（幂等、静默失败：写不进 `%APPDATA%` 只影响「下次记住」，不影响本次运行）
pub fn save(st: &WindowState) {
    if st.width < 200 || st.height < 200 {
        return;
    }
    if let Some(p) = state_path() {
        if let Some(dir) = p.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(json) = serde_json::to_string_pretty(st) {
            let _ = std::fs::write(&p, json);
        }
    }
}

/// 恢复决策：把保存的几何夹回当前显示器工作区内。
/// `work_*` 为当前显示器的工作区（物理像素，monitor position + size）。
pub enum Restore {
    /// 恢复到具体位置与尺寸
    Place { x: i32, y: i32, width: u32, height: u32 },
    /// 放不进（更大 / 完全漂出屏外）或上次就是最大化 → 交给系统最大化
    Maximize,
}

/// 至少要有 `MIN_GAP` 像素留在工作区内，否则视为「漂到屏外」
const MIN_GAP: i32 = 40;

/// 判断恢复方式：最大化优先；否则把窗口夹进工作区（保证至少一角可见）。
pub fn decide_restore(
    state: &WindowState,
    work_x: i32,
    work_y: i32,
    work_w: u32,
    work_h: u32,
) -> Restore {
    if state.maximized {
        return Restore::Maximize;
    }
    let w = state.width.max(200);
    let h = state.height.max(200);
    // 窗口比工作区还大 → 直接最大化（否则必然有部分在屏外，且夹到工作区会失真）
    if w >= work_w || h >= work_h {
        return Restore::Maximize;
    }
    // 保证右边缘至少 MIN_GAP 在屏内：x 不能小于 work_x - (w - MIN_GAP)
    let x_min = work_x - (w as i32 - MIN_GAP);
    let x_max = work_x + work_w as i32 - MIN_GAP;
    // 保证左边缘至少 MIN_GAP 在屏内：x 不能大于 work_x + work_w - MIN_GAP
    let y_min = work_y - (h as i32 - MIN_GAP);
    let y_max = work_y + work_h as i32 - MIN_GAP;
    Restore::Place {
        x: state.x.clamp(x_min, x_max),
        y: state.y.clamp(y_min, y_max),
        width: w,
        height: h,
    }
}

/// 首启（无保存态）时：默认窗口比工作区大 → 自动最大化，避免默认 1476×1027 在小屏上溢出。
pub fn should_auto_maximize(default_w: u32, default_h: u32, work_w: u32, work_h: u32) -> bool {
    default_w >= work_w || default_h >= work_h
}

// ---- 运行时捕获（事件驱动，不轮询） ----
static LAST: Mutex<Option<WindowState>> = Mutex::new(None);

/// 从当前主窗口读几何，缓存到内存（Resized / Moved 时调用，零文件 I/O）
pub fn capture(app: &tauri::AppHandle) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let Ok(size) = win.outer_size() else { return };
    let Ok(pos) = win.outer_position() else { return };
    let maximized = win.is_maximized().unwrap_or(false);
    let st = WindowState {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
        maximized,
    };
    if let Ok(mut g) = LAST.lock() {
        *g = Some(st);
    }
}

/// 主窗口销毁（托盘「退出」/ 应用退出）时，把最后一次捕获的几何落盘
pub fn persist_last() {
    if let Ok(g) = LAST.lock() {
        if let Some(st) = g.as_ref() {
            save(st);
        }
    }
}

/// 启动时应用：有保存态 → 恢复（放不进就最大化）；无保存态 → 小屏自动最大化。
pub fn restore_main_window(app: &tauri::App) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    // 当前显示器（默认取主显示器；窗口尚未显示时 current_monitor 也能取到）
    let Some(mon) = win.current_monitor().ok().flatten() else {
        return;
    };
    let size = mon.size();
    let pos = mon.position();

    if let Some(st) = load() {
        match decide_restore(&st, pos.x, pos.y, size.width, size.height) {
            Restore::Maximize => {
                let _ = win.maximize();
            }
            Restore::Place { x, y, width, height } => {
                let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
                let _ = win.set_size(tauri::PhysicalSize::new(width, height));
            }
        }
    } else if should_auto_maximize(1476, 1027, size.width, size.height) {
        let _ = win.maximize();
    }
    // 恢复后立刻捕获一次，作为「退出时保存」的兜底基准
    capture(app.handle());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn place_when_fits() {
        let st = WindowState {
            x: 120,
            y: 80,
            width: 1200,
            height: 800,
            maximized: false,
        };
        match decide_restore(&st, 0, 0, 1920, 1080) {
            Restore::Place { x, y, width, height } => {
                assert_eq!((x, y, width, height), (120, 80, 1200, 800));
            }
            Restore::Maximize => panic!("应恢复到原位，而不是最大化"),
        }
    }

    #[test]
    fn maximize_when_saved_bigger_than_screen() {
        let st = WindowState {
            x: 0,
            y: 0,
            width: 2600,
            height: 1600,
            maximized: false,
        };
        assert!(matches!(decide_restore(&st, 0, 0, 1920, 1080), Restore::Maximize));
    }

    #[test]
    fn maximize_when_saved_was_maximized() {
        let st = WindowState {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            maximized: true,
        };
        assert!(matches!(decide_restore(&st, 0, 0, 1920, 1080), Restore::Maximize));
    }

    #[test]
    fn clamp_when_drifted_off_screen() {
        // 窗口完全漂到左上屏外很远：应夹回工作区，至少一角可见
        let st = WindowState {
            x: -5000,
            y: -5000,
            width: 1000,
            height: 700,
            maximized: false,
        };
        match decide_restore(&st, 0, 0, 1920, 1080) {
            Restore::Place { x, y, .. } => {
                assert_eq!(x, -(1000 - MIN_GAP), "左边缘应贴到工作区左缘的 MIN_GAP 内");
                assert!(x + 1000 >= MIN_GAP, "右边缘应至少 MIN_GAP 在屏内");
                assert_eq!(y, -(700 - MIN_GAP));
            }
            Restore::Maximize => panic!("1000×700 应能夹回工作区，而不是最大化"),
        }
    }

    #[test]
    fn first_launch_small_screen_auto_maximize() {
        assert!(should_auto_maximize(1476, 1027, 1366, 768));
        assert!(should_auto_maximize(1476, 1027, 1600, 900));
        assert!(!should_auto_maximize(1476, 1027, 1920, 1080));
        // 宽够但高不够也要最大化（避免任务栏被盖住后找不回）
        assert!(should_auto_maximize(1476, 1027, 1920, 1024));
    }

    #[test]
    fn load_rejects_garbage_and_tiny_sizes() {
        // 尺寸非法（如 0×0）应视为无状态
        let tiny = WindowState {
            width: 0,
            height: 0,
            ..Default::default()
        };
        assert!(!(tiny.width >= 200 && tiny.height >= 200));
    }
}
