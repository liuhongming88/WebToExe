#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// 进程 DPI 感知必须**在创建任何窗口之前**声明为 PerMonitorV2。
///
/// 不声明就会被 Windows 做坐标虚拟化：`innerSize()` 报 1476×1027、`devicePixelRatio` 报 1，
/// 真实窗口却是 1963×1366（133% 缩放）。于是同一套数字在「CSS 视口 / 原生窗口 / WebView2
/// 子窗口」三处各按各的理解换算，子 Webview 就会既偏位又缩水——正是
/// 「网页不随窗口自适应、压住左右两栏」的根因。声明后再无虚拟化，三者口径一致。
#[cfg(windows)]
fn enable_per_monitor_dpi() {
    #[link(name = "user32")]
    extern "system" {
        fn SetProcessDpiAwarenessContext(ctx: isize) -> i32;
    }
    #[link(name = "shcore")]
    extern "system" {
        fn SetProcessDpiAwareness(v: i32) -> i32;
    }
    const PER_MONITOR_AWARE_V2: isize = -4;
    const PER_MONITOR_AWARE: isize = -3;
    unsafe {
        // 先试 V2（Win10 1703+），失败退 V1，再退 shcore
        if SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2) == 0 {
            if SetProcessDpiAwarenessContext(PER_MONITOR_AWARE) == 0 {
                let _ = SetProcessDpiAwareness(2);
            }
        }
    }
}

fn main() {
    #[cfg(windows)]
    enable_per_monitor_dpi();
    web_to_exe_lib::run()
}
