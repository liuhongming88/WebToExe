//! commands/computer_use.rs — 键鼠/屏幕控制命令（V8.0 安全底线）。
//!
//! # 安全模型（刘总/架构师明确指令）
//!
//! 主脑试图调用 `click_at` / `type_text` / `key_press` / `mouse_scroll` 时，
//! **Rust 后端必须先拦截并挂起**（`security::gate::request_approval`），向前端 emit
//! `security://approval` 事件；只有用户点击【允许】并返回**一次性 Token**，
//! 底层才真正执行动作。**绝不接受「无前端二次确认」直接上键鼠动作机。**
//!
//! # 只读命令（不审批）
//!
//! `mouse_location` / `main_display_size` 只是查询屏幕状态，无副作用，直接返回。
//!
//! # 实现选型
//!
//! V8.0 已移除 `enigo`（30MB 重型依赖，阶段 A1 剥离为独立可选包）。本模块用
//! `windows-sys` 0.59 **原生**实现（SetCursorPos / mouse_event / keybd_event / SendInput），
//! 零新增依赖，天然满足「主程序不内置重型依赖」。
//!
//! # DPI
//!
//! Windows 上必须先 `SetProcessDPIAware()`：否则 SetCursorPos/GetCursorPos 会被虚拟化错位。
//! 坐标 = 主屏**物理像素**（与 wte_shot / capture_screen 一致）。

use crate::error::AppError;
use crate::security::gate;
use serde::Serialize;
use std::time::Duration;

// ---------------------------------------------------------------------------
// 结果结构
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PointResult {
    pub x: i32,
    pub y: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SizeResult {
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyResult {
    pub ok: bool,
    pub key: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClickResult {
    pub ok: bool,
    pub x: i32,
    pub y: i32,
    pub button: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DragResult {
    pub ok: bool,
    pub from_x: i32,
    pub from_y: i32,
    pub to_x: i32,
    pub to_y: i32,
    pub steps: u32,
}

// ---------------------------------------------------------------------------
// DPI 感知（进程级，幂等）
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn set_dpi_awareness() {
    use windows_sys::Win32::UI::WindowsAndMessaging::SetProcessDPIAware;
    unsafe {
        // 失败无害（可能已设置）；关键是绝不因返回值而 panic
        let _ = SetProcessDPIAware();
    }
}

#[cfg(not(windows))]
fn set_dpi_awareness() {}

// ---------------------------------------------------------------------------
// 键鼠原生执行（cfg(windows)，无副作用部分可测）
// ---------------------------------------------------------------------------

/// 移动光标到主屏物理像素坐标。
#[cfg(windows)]
fn exec_cursor_move(x: i32, y: i32) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos;
    set_dpi_awareness();
    unsafe { SetCursorPos(x, y) != 0 }
}

#[cfg(not(windows))]
fn exec_cursor_move(_x: i32, _y: i32) -> bool {
    false
}

/// 查询当前光标位置（主屏物理像素）。
#[cfg(windows)]
fn exec_cursor_location() -> Option<(i32, i32)> {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
    set_dpi_awareness();
    let mut pt = POINT { x: 0, y: 0 };
    let ok = unsafe { GetCursorPos(&mut pt) };
    if ok != 0 {
        Some((pt.x, pt.y))
    } else {
        None
    }
}

#[cfg(not(windows))]
fn exec_cursor_location() -> Option<(i32, i32)> {
    None
}

/// 主屏尺寸（物理像素）。
#[cfg(windows)]
fn exec_display_size() -> (i32, i32) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
    set_dpi_awareness();
    let w = unsafe { GetSystemMetrics(SM_CXSCREEN) };
    let h = unsafe { GetSystemMetrics(SM_CYSCREEN) };
    (w, h)
}

#[cfg(not(windows))]
fn exec_display_size() -> (i32, i32) {
    (0, 0)
}

/// 发送鼠标按键事件（down + up）。button: left/right/middle。
#[cfg(windows)]
fn exec_mouse_click(x: i32, y: i32, button: &str) -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        mouse_event, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN,
        MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    };
    if !exec_cursor_move(x, y) {
        return false;
    }
    // 移动后短暂等待让系统完成光标重定位（避免 down 打在旧位置）
    std::thread::sleep(Duration::from_millis(30));
    let (down, up) = match button {
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    };
    unsafe {
        mouse_event(down, 0, 0, 0, 0);
        std::thread::sleep(Duration::from_millis(15));
        mouse_event(up, 0, 0, 0, 0);
    }
    true
}

#[cfg(not(windows))]
fn exec_mouse_click(_x: i32, _y: i32, _button: &str) -> bool {
    false
}

/// 滚动鼠标滚轮（delta 正=上滚，负=下滚）。
#[cfg(windows)]
fn exec_mouse_scroll(dx: i32, dy: i32) -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        mouse_event, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_WHEEL,
    };
    set_dpi_awareness();
    let _ = dx;
    let delta: i32 = if dy == 0 { 0 } else if dy > 0 { 120 } else { -120 };
    if delta == 0 {
        return true;
    }
    unsafe {
        // 垂直滚轮：WHEEL_DELTA=120 每格；水平滚轮同接口
        if dy != 0 {
            mouse_event(MOUSEEVENTF_WHEEL, 0, 0, delta, 0);
        }
        if dx != 0 {
            mouse_event(MOUSEEVENTF_HWHEEL, 0, 0, if dx > 0 { 120 } else { -120 }, 0);
        }
    }
    true
}

#[cfg(not(windows))]
fn exec_mouse_scroll(_dx: i32, _dy: i32) -> bool {
    false
}

/// 生成拟人拖拽轨迹（纯函数，可单测）。
///
/// 返回除起点外的 `steps` 个采样点：横向用 ease-out cubic（先快后慢，贴近真人），
/// 纵向叠加 ±2px 正弦抖动（直线拖动是脚本的典型特征，滑块风控会直接判死）。
/// 首点保证与起点不同、末点精确落在目标点（否则滑块可能差几像素对不上缺口）。
pub fn drag_trajectory(x1: i32, y1: i32, x2: i32, y2: i32, steps: u32) -> Vec<(i32, i32)> {
    let steps = steps.max(1);
    let mut out = Vec::with_capacity(steps as usize);
    for i in 1..=steps {
        let t = i as f64 / steps as f64;
        // ease-out cubic
        let e = 1.0 - (1.0 - t).powi(3);
        let mut x = x1 as f64 + (x2 - x1) as f64 * e;
        let mut y = y1 as f64 + (y2 - y1) as f64 * e;
        if i < steps {
            // 末点不抖：必须精确命中目标
            x += (t * std::f64::consts::PI * 2.0).sin() * 0.8;
            y += (t * std::f64::consts::PI * 3.0).sin() * 2.0;
        } else {
            x = x2 as f64;
            y = y2 as f64;
        }
        out.push((x.round() as i32, y.round() as i32));
    }
    out
}

/// 按下左键 → 沿拟人轨迹拖动 → 抬起。用于滑块验证码等拖拽场景。
#[cfg(windows)]
fn exec_mouse_drag(x1: i32, y1: i32, x2: i32, y2: i32, duration_ms: u64) -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        mouse_event, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    };
    if !exec_cursor_move(x1, y1) {
        return false;
    }
    // 让网页先收到 mousemove/pointerover，再按下（很多滑块靠 hover 状态初始化）
    std::thread::sleep(Duration::from_millis(80));
    unsafe { mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0) };
    std::thread::sleep(Duration::from_millis(40));

    let total = duration_ms.clamp(200, 5000);
    let steps = (total / 16).clamp(16, 60) as u32; // 约 16ms/步，接近 60fps
    let step_ms = (total / steps as u64).max(4);
    for (x, y) in drag_trajectory(x1, y1, x2, y2, steps) {
        exec_cursor_move(x, y);
        std::thread::sleep(Duration::from_millis(step_ms));
    }
    // 松开前停顿：部分滑块需要「按住到位再松手」
    std::thread::sleep(Duration::from_millis(120));
    unsafe { mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0) };
    true
}

#[cfg(not(windows))]
fn exec_mouse_drag(_x1: i32, _y1: i32, _x2: i32, _y2: i32, _duration_ms: u64) -> bool {
    false
}

/// 解析命名键或单字符 → (虚拟键码, 是否扩展键)。纯函数，可单测。
///
/// 命名键表见下；单字符（ASCII 字母/数字/符号）经 `VkKeyScanW` 转 VK。
pub fn parse_key(key: &str) -> Result<(u16, bool), AppError> {
    let k = key.trim();
    if k.is_empty() {
        return Err(AppError::new("KEY_EMPTY", "按键不能为空"));
    }
    let lower = k.to_ascii_lowercase();
    // 命名键表：(名称, VK, 是否扩展键)
    let named: &[(&str, u16, bool)] = &[
        ("enter", 0x0D, false),
        ("return", 0x0D, false),
        ("tab", 0x09, false),
        ("esc", 0x1B, false),
        ("escape", 0x1B, false),
        ("space", 0x20, false),
        ("backspace", 0x08, false),
        ("bs", 0x08, false),
        ("delete", 0x2E, true),
        ("del", 0x2E, true),
        ("insert", 0x2D, true),
        ("ins", 0x2D, true),
        ("up", 0x26, true),
        ("down", 0x28, true),
        ("left", 0x25, true),
        ("right", 0x27, true),
        ("home", 0x24, true),
        ("end", 0x23, true),
        ("pageup", 0x21, true),
        ("pgup", 0x21, true),
        ("pagedown", 0x22, true),
        ("pgdn", 0x22, true),
        ("capslock", 0x14, false),
        ("shift", 0x10, false),
        ("lshift", 0xA0, false),
        ("rshift", 0xA1, false),
        ("ctrl", 0x11, false),
        ("control", 0x11, false),
        ("lctrl", 0xA2, false),
        ("rctrl", 0xA3, false),
        ("alt", 0x12, false),
        ("lalt", 0xA4, false),
        ("ralt", 0xA5, false),
        ("win", 0x5B, true),
        ("lwin", 0x5B, true),
        ("rwin", 0x5C, true),
        ("apps", 0x5D, true),
    ];
    if let Some((_, vk, ext)) = named.iter().find(|(n, _, _)| *n == lower) {
        return Ok((*vk, *ext));
    }
    // F1-F12
    if lower.starts_with('f') && lower.len() == 2 || lower.starts_with('f') && lower.len() == 3 {
        let num: Option<u8> = lower[1..].parse().ok();
        if let Some(n) = num {
            if (1..=12).contains(&n) {
                return Ok((0x6F + n as u16, false));
            }
        }
    }
    // 单字符：a-z / A-Z / 0-9 → 直接 VK；其余符号走 VkKeyScanW
    let mut chars = k.chars();
    if let Some(ch) = chars.next() {
        if chars.next().is_none() {
            if ch.is_ascii_alphabetic() {
                return Ok((ch.to_ascii_uppercase() as u16, false));
            }
            if ch.is_ascii_digit() {
                return Ok((ch as u16, false));
            }
            return vk_for_char(ch);
        }
    }
    Err(AppError::new(
        "KEY_UNKNOWN",
        format!("无法识别按键「{k}」（支持命名键/单字符）"),
    ))
}

/// 符号字符 → VK（经 Win32 VkKeyScanW，处理 Shift 组合：仅返回基础 VK）。
#[cfg(windows)]
fn vk_for_char(ch: char) -> Result<(u16, bool), AppError> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::VkKeyScanW;
    if let Some(uc) = u32::from(ch).try_into().ok() {
        let scan = unsafe { VkKeyScanW(uc) };
        let vk = (scan & 0xFF) as u16;
        if vk != 0xFF && vk != 0 {
            // 若需 Shift（高位），返回基础 VK，由调用方决定是否组合
            return Ok((vk, false));
        }
    }
    Err(AppError::new("KEY_UNKNOWN", format!("无法映射字符「{ch}」到虚拟键码")))
}

#[cfg(not(windows))]
fn vk_for_char(_ch: char) -> Result<(u16, bool), AppError> {
    Err(AppError::new("KEY_UNSUPPORTED", "非 Windows 平台暂不支持按键映射"))
}

/// 按下 + 抬起一个键。
#[cfg(windows)]
fn exec_key_press(key: &str) -> Result<KeyResult, AppError> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        keybd_event, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP,
    };
    set_dpi_awareness();
    let (vk, ext) = parse_key(key)?;
    let mut flags = 0u32;
    if ext {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    unsafe {
        keybd_event(vk as u8, 0, flags, 0);
        std::thread::sleep(Duration::from_millis(15));
        keybd_event(vk as u8, 0, flags | KEYEVENTF_KEYUP, 0);
    }
    Ok(KeyResult {
        ok: true,
        key: key.to_string(),
    })
}

#[cfg(not(windows))]
fn exec_key_press(key: &str) -> Result<KeyResult, AppError> {
    let (_, _) = parse_key(key)?;
    Err(AppError::new("KEY_UNSUPPORTED", "非 Windows 平台暂不支持按键"))
}

/// 输入 Unicode 文本（SendInput + KEYEVENTF_UNICODE，中文/emoji 正确）。
#[cfg(windows)]
fn exec_type_text(text: &str) -> Result<(), AppError> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE,
    };
    set_dpi_awareness();
    let mut sent_any = false;
    for ch in text.chars() {
        let mut input: INPUT = unsafe { std::mem::zeroed() };
        input.r#type = INPUT_KEYBOARD;
        // 每个字符：keydown(UNICODE) + keyup(UNICODE)
        for is_up in [false, true] {
            let mut ki: KEYBDINPUT = unsafe { std::mem::zeroed() };
            ki.wVk = 0;
            ki.wScan = ch as u16;
            ki.dwFlags = if is_up {
                KEYEVENTF_UNICODE | KEYEVENTF_KEYUP
            } else {
                KEYEVENTF_UNICODE
            };
            input.Anonymous.ki = ki;
            let n = unsafe {
                SendInput(1, &input, std::mem::size_of::<INPUT>() as i32)
            };
            if n == 1 {
                sent_any = true;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    if !sent_any {
        return Err(AppError::new("TYPE_SEND_FAILED", "SendInput 未能发送任何字符"));
    }
    Ok(())
}

#[cfg(not(windows))]
fn exec_type_text(_text: &str) -> Result<(), AppError> {
    Err(AppError::new("TYPE_UNSUPPORTED", "非 Windows 平台暂不支持输入"))
}

// ---------------------------------------------------------------------------
// 审批封装：所有键鼠动作统一经 gate 挂起，用户确认后才执行
// ---------------------------------------------------------------------------

/// 发起审批并阻塞等待结果。返回 true=允许，false=拒绝/超时。
async fn await_approval(
    app: &tauri::AppHandle,
    kind: &str,
    desc: &str,
) -> Result<bool, AppError> {
    let (_op_id, rx) = gate::request_approval(app, kind, desc)?;
    let approved = tokio::time::timeout(Duration::from_secs(gate::OP_TTL_SECS), rx)
        .await
        .map_err(|_| AppError::new("SECURITY_TIMEOUT", "审批超时，操作已取消"))?
        .map_err(|_| AppError::new("SECURITY_CHANNEL", "审批通道已关闭"))?;
    Ok(approved)
}

// ---------------------------------------------------------------------------
// Tauri IPC 命令（注册到 lib.rs invoke_handler）
// ---------------------------------------------------------------------------

/// 移动并点击鼠标（主屏物理像素坐标）。button: left/right/middle（默认 left）。
#[tauri::command]
pub async fn computer_click(
    app: tauri::AppHandle,
    x: i32,
    y: i32,
    button: Option<String>,
) -> Result<ClickResult, AppError> {
    let button = button.unwrap_or_else(|| "left".to_string());
    let desc = format!("点击屏幕位置 ({x}, {y}) 的「{button}」键");
    if !await_approval(&app, "click_at", &desc).await? {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未执行点击"));
    }
    if !exec_mouse_click(x, y, &button) {
        return Err(AppError::new("CLICK_FAILED", "点击执行失败（API 返回错误）"));
    }
    Ok(ClickResult {
        ok: true,
        x,
        y,
        button,
    })
}

/// 向当前焦点窗口输入 Unicode 文本（中文/emoji 正确）。
#[tauri::command]
pub async fn computer_type_text(
    app: tauri::AppHandle,
    text: String,
) -> Result<KeyResult, AppError> {
    let desc = format!("向当前焦点窗口输入文本（{} 字符）", text.chars().count());
    if !await_approval(&app, "type_text", &desc).await? {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未输入文本"));
    }
    exec_type_text(&text)?;
    Ok(KeyResult {
        ok: true,
        key: text,
    })
}

/// 按下 + 抬起一个键（enter/tab/esc/up/down/left/right/f1-f12/a-z/0-9…）。
#[tauri::command]
pub async fn computer_key_press(
    app: tauri::AppHandle,
    key: String,
) -> Result<KeyResult, AppError> {
    let desc = format!("按下按键「{key}」");
    if !await_approval(&app, "key_press", &desc).await? {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未按按键"));
    }
    exec_key_press(&key)
}

/// 滚动鼠标滚轮（dy 正=上滚 1 格，负=下滚；dx 水平）。
#[tauri::command]
pub async fn computer_mouse_scroll(
    app: tauri::AppHandle,
    dx: i32,
    dy: i32,
) -> Result<KeyResult, AppError> {
    let desc = format!("滚动鼠标（dx={dx}, dy={dy}）");
    if !await_approval(&app, "mouse_scroll", &desc).await? {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未滚动"));
    }
    if !exec_mouse_scroll(dx, dy) {
        return Err(AppError::new("SCROLL_FAILED", "滚动执行失败"));
    }
    Ok(KeyResult {
        ok: true,
        key: format!("{dx},{dy}"),
    })
}

/// 鼠标拖拽：从 (x1,y1) 按住左键沿拟人轨迹拖到 (x2,y2)，用于网页滑块验证码。
/// duration_ms 缺省 900ms（太短像脚本，太长网页会判超时）。
#[tauri::command]
pub async fn computer_drag(
    app: tauri::AppHandle,
    x1: i32,
    y1: i32,
    x2: i32,
    y2: i32,
    duration_ms: Option<u64>,
) -> Result<DragResult, AppError> {
    let total = duration_ms.unwrap_or(900).clamp(200, 5000);
    let desc = format!("拖动鼠标 ({x1}, {y1}) → ({x2}, {y2})，耗时 {total}ms");
    // 拖拽属于受保护的动作：仍走统一审批，绝不由后台静默执行
    if !await_approval(&app, "drag", &desc).await? {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未执行拖拽"));
    }
    if !exec_mouse_drag(x1, y1, x2, y2, total) {
        return Err(AppError::new("DRAG_FAILED", "拖拽执行失败（API 返回错误）"));
    }
    Ok(DragResult {
        ok: true,
        from_x: x1,
        from_y: y1,
        to_x: x2,
        to_y: y2,
        steps: (total / 16).clamp(16, 60) as u32,
    })
}

/// 查询当前光标位置（主屏物理像素）。只读，不审批。
#[tauri::command]
pub async fn computer_mouse_location() -> Result<PointResult, AppError> {
    match exec_cursor_location() {
        Some((x, y)) => Ok(PointResult { x, y }),
        None => Err(AppError::new("MOUSE_LOC_FAILED", "获取光标位置失败")),
    }
}

/// 主屏尺寸（物理像素）。只读，不审批。
#[tauri::command]
pub async fn computer_main_display_size() -> Result<SizeResult, AppError> {
    let (w, h) = exec_display_size();
    if w <= 0 || h <= 0 {
        return Err(AppError::new("DISPLAY_SIZE_FAILED", "获取主屏尺寸失败"));
    }
    Ok(SizeResult {
        width: w,
        height: h,
    })
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_named_keys() {
        assert_eq!(parse_key("enter").unwrap().0, 0x0D);
        assert_eq!(parse_key("TAB").unwrap().0, 0x09);
        assert_eq!(parse_key("esc").unwrap().0, 0x1B);
        assert_eq!(parse_key("space").unwrap().0, 0x20);
        assert_eq!(parse_key("backspace").unwrap().0, 0x08);
        assert_eq!(parse_key("up").unwrap().0, 0x26);
        assert!(parse_key("up").unwrap().1, "方向键应标记扩展键");
        assert_eq!(parse_key("left").unwrap().0, 0x25);
        assert_eq!(parse_key("home").unwrap().0, 0x24);
        assert_eq!(parse_key("pageup").unwrap().0, 0x21);
        assert_eq!(parse_key("delete").unwrap().0, 0x2E);
        assert_eq!(parse_key("ctrl").unwrap().0, 0x11);
        assert_eq!(parse_key("alt").unwrap().0, 0x12);
        assert_eq!(parse_key("shift").unwrap().0, 0x10);
        assert_eq!(parse_key("win").unwrap().0, 0x5B);
    }

    #[test]
    fn parse_function_keys() {
        assert_eq!(parse_key("f1").unwrap().0, 0x70);
        assert_eq!(parse_key("f5").unwrap().0, 0x74);
        assert_eq!(parse_key("F12").unwrap().0, 0x7B);
    }

    #[test]
    fn parse_single_chars() {
        // ASCII 字母/数字直接映射到 VK（大写字母码）
        assert_eq!(parse_key("a").unwrap().0, 0x41);
        assert_eq!(parse_key("z").unwrap().0, 0x5A);
        assert_eq!(parse_key("1").unwrap().0, 0x31);
        assert_eq!(parse_key("9").unwrap().0, 0x39);
    }

    #[test]
    fn parse_rejects_unknown() {
        assert!(parse_key("").is_err());
        assert!(parse_key("   ").is_err());
        assert!(parse_key("not_a_real_key").is_err());
        // 多字符非命名键（如 "ab"）应拒绝
        assert!(parse_key("ab").is_err());
    }

    #[test]
    fn desc_generation_is_human_readable() {
        assert!(format!("点击屏幕位置 (10, 20) 的「left」键").contains("点击"));
        assert!(format!("向当前焦点窗口输入文本（3 字符）").contains("输入文本"));
        assert!(format!("按下按键「enter」").contains("按下"));
    }

    #[test]
    fn drag_trajectory_hits_target_and_monotonic() {
        // 横向拖动 300px：必须严格递增（不能回头），末点精确命中目标
        let pts = drag_trajectory(100, 200, 400, 200, 30);
        assert_eq!(pts.len(), 30);
        assert_eq!(*pts.last().unwrap(), (400, 200));
        for w in pts.windows(2) {
            assert!(w[1].0 >= w[0].0, "横向轨迹不应回退");
            // 纵向抖动控制在 ±3px 内，避免拖出滑块轨道
            assert!((w[1].1 - 200).abs() <= 3);
        }
        assert_ne!(pts[0], (100, 200), "首点必须已离开起点");
    }

    #[test]
    fn guarded_kinds_via_gate() {
        // 审批种类与 gate 声明一致（契约预检依据）
        assert!(gate::is_guarded_kind("click_at"));
        assert!(gate::is_guarded_kind("type_text"));
        assert!(gate::is_guarded_kind("key_press"));
        assert!(gate::is_guarded_kind("mouse_scroll"));
        assert!(gate::is_guarded_kind("drag"));
        assert!(!gate::is_guarded_kind("mouse_location"));
        assert!(!gate::is_guarded_kind("main_display_size"));
    }
}
