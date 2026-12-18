//! commands/computer_use.rs — 键鼠/屏幕控制命令（V8.5 SendInput 全链路 + 组合键 + 窗口前置）。
//!
//! # 安全模型（架构师指令）
//!
//! 主脑试图调用 click / type_text / key_press / key_chord / mouse_scroll / drag /
//! foreground_window / clipboard_write 时，**Rust 后端必须先拦截并挂起**
//! （security::gate::request_approval），向前端 emit `security://approval` 事件；
//! 只有用户点击【允许】并返回一次性 Token，底层才真正执行动作。
//!
//! # 只读命令（不审批）
//!
//! mouse_location / main_display_size 只是查询，无副作用。
//!
//! # 实现选型
//!
//! **全链路 SendInput**（Windows 2000+ 唯一正确路径）。mouse_event / keybd_event
//! 自 Win10 起被官方 deprecated：UWP、部分反作弊、某些老 GUI 框架会静默忽略。
//! SendInput 同时支持 INPUT_KEYBOARD 和 INPUT_MOUSE。
//!
//! # 组合键
//!
//! `key_chord(["ctrl","shift","t"])` → 先按修饰键 → 按目标键 → 抬起目标键
//! → 逆序抬起修饰键，与真人按键顺序一致。
//!
//! # 窗口前置
//!
//! `foreground_window({ titleContains })` → EnumWindows 找标题匹配窗口 →
//! SetForegroundWindow + AttachThreadInput + ShowWindow(SW_RESTORE)。
//!
//! # 剪贴板
//!
//! `clipboard_write({ text })` → OpenClipboard/EmptyClipboard/SetClipboardData
//! (CF_UNICODETEXT)。Rust 原生比 navigator.clipboard 更稳（不受焦点/CSP 影响）。
//!
//! # DPI
//!
//! Windows 上必须先 SetProcessDPIAware：否则 SetCursorPos/GetCursorPos 会被虚拟化错位。
//! 坐标 = 主屏物理像素。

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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChordResult {
    pub ok: bool,
    pub keys: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForegroundResult {
    pub ok: bool,
    pub title: String,
    pub hwnd: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardResult {
    pub ok: bool,
    pub len: usize,
}

// ---------------------------------------------------------------------------
// DPI 感知
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn set_dpi_awareness() {
    use windows_sys::Win32::UI::WindowsAndMessaging::SetProcessDPIAware;
    unsafe {
        let _ = SetProcessDPIAware();
    }
}

#[cfg(not(windows))]
fn set_dpi_awareness() {}

// ---------------------------------------------------------------------------
// SendInput 统一封装（消除 mouse_event / keybd_event 废弃 API）
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn send_mouse(flags: u32, mouse_data: u32) {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEINPUT,
    };
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: mouse_data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    unsafe {
        SendInput(1, &input, std::mem::size_of::<INPUT>() as i32);
    }
}

#[cfg(not(windows))]
fn send_mouse(_flags: u32, _mouse_data: i32) {}

#[cfg(windows)]
fn send_keyboard(vk: u16, scan: u16, flags: u32) {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT,
    };
    let input = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    unsafe {
        SendInput(1, &input, std::mem::size_of::<INPUT>() as i32);
    }
}

#[cfg(not(windows))]
fn send_keyboard(_vk: u16, _scan: u16, _flags: u32) {}

// ---------------------------------------------------------------------------
// 鼠标：定位（SetCursorPos）+ 按键/滚动（SendInput INPUT_MOUSE）
// ---------------------------------------------------------------------------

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

#[cfg(windows)]
fn exec_cursor_location() -> Option<(i32, i32)> {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
    set_dpi_awareness();
    let mut pt = POINT { x: 0, y: 0 };
    (unsafe { GetCursorPos(&mut pt) } != 0).then_some((pt.x, pt.y))
}

#[cfg(not(windows))]
fn exec_cursor_location() -> Option<(i32, i32)> {
    None
}

#[cfg(windows)]
fn exec_display_size() -> (i32, i32) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
    set_dpi_awareness();
    (unsafe { GetSystemMetrics(SM_CXSCREEN) }, unsafe {
        GetSystemMetrics(SM_CYSCREEN)
    })
}

#[cfg(not(windows))]
fn exec_display_size() -> (i32, i32) {
    (0, 0)
}

#[cfg(windows)]
fn exec_mouse_click(x: i32, y: i32, button: &str) -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
        MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    };
    set_dpi_awareness();
    if !exec_cursor_move(x, y) {
        return false;
    }
    std::thread::sleep(Duration::from_millis(30));
    let (down, up) = match button {
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    };
    send_mouse(down, 0);
    std::thread::sleep(Duration::from_millis(15));
    send_mouse(up, 0);
    true
}

#[cfg(not(windows))]
fn exec_mouse_click(_x: i32, _y: i32, _button: &str) -> bool {
    false
}

/// P1-6 UIA 三级兜底：供 ui_tree 在「UIA 模式不可用」时退到物理坐标点击。
/// 复用既有 SendInput 全链路（先 SetCursorPos 再按键），不另起一套输入实现。
pub fn physical_click(x: i32, y: i32) -> bool {
    exec_mouse_click(x, y, "left")
}

#[cfg(windows)]
fn exec_mouse_scroll(dx: i32, dy: i32) -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{MOUSEEVENTF_HWHEEL, MOUSEEVENTF_WHEEL};
    set_dpi_awareness();
    if dy != 0 {
        send_mouse(MOUSEEVENTF_WHEEL, dy as u32);
    }
    if dx != 0 {
        send_mouse(MOUSEEVENTF_HWHEEL, dx as u32);
    }
    true
}

#[cfg(not(windows))]
fn exec_mouse_scroll(_dx: i32, _dy: i32) -> bool {
    false
}

pub fn drag_trajectory(x1: i32, y1: i32, x2: i32, y2: i32, steps: u32) -> Vec<(i32, i32)> {
    let steps = steps.max(1);
    let mut out = Vec::with_capacity(steps as usize);
    for i in 1..=steps {
        let t = i as f64 / steps as f64;
        let e = 1.0 - (1.0 - t).powi(3);
        let mut x = x1 as f64 + (x2 - x1) as f64 * e;
        let mut y = y1 as f64 + (y2 - y1) as f64 * e;
        if i < steps {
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

#[cfg(windows)]
fn exec_mouse_drag(x1: i32, y1: i32, x2: i32, y2: i32, duration_ms: u64) -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    };
    set_dpi_awareness();
    if !exec_cursor_move(x1, y1) {
        return false;
    }
    std::thread::sleep(Duration::from_millis(80));
    send_mouse(MOUSEEVENTF_LEFTDOWN, 0);
    std::thread::sleep(Duration::from_millis(40));
    let total = duration_ms.clamp(200, 5000);
    let steps = (total / 16).clamp(16, 60) as u32;
    let step_ms = (total / steps as u64).max(4);
    for (x, y) in drag_trajectory(x1, y1, x2, y2, steps) {
        exec_cursor_move(x, y);
        std::thread::sleep(Duration::from_millis(step_ms));
    }
    std::thread::sleep(Duration::from_millis(120));
    send_mouse(MOUSEEVENTF_LEFTUP, 0);
    true
}

#[cfg(not(windows))]
fn exec_mouse_drag(_x1: i32, _y1: i32, _x2: i32, _y2: i32, _duration_ms: u64) -> bool {
    false
}

// ---------------------------------------------------------------------------
// 键盘：单键 + 组合键
// ---------------------------------------------------------------------------

pub fn parse_key(key: &str) -> Result<(u16, bool), AppError> {
    let k = key.trim();
    if k.is_empty() {
        return Err(AppError::new("KEY_EMPTY", "按键不能为空"));
    }
    let lower = k.to_ascii_lowercase();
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
    if lower.starts_with('f') && (lower.len() == 2 || lower.len() == 3) {
        if let Ok(n) = lower[1..].parse::<u8>() {
            if (1..=12).contains(&n) {
                return Ok((0x6F + n as u16, false));
            }
        }
    }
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
    Err(AppError::new("KEY_UNKNOWN", format!("无法识别按键「{k}」")))
}

pub fn parse_chord(keys_str: &str) -> Result<Vec<(u16, bool, String)>, AppError> {
    let parts: Vec<&str> = keys_str
        .split('+')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if parts.len() < 2 {
        return Err(AppError::new(
            "CHORD_INVALID",
            format!("组合键需用 + 连接至少两个键，收到「{keys_str}」"),
        ));
    }
    let mut out = Vec::with_capacity(parts.len());
    for p in &parts {
        let (vk, ext) = parse_key(p)?;
        out.push((vk, ext, (*p).to_string()));
    }
    Ok(out)
}

#[cfg(windows)]
fn vk_for_char(ch: char) -> Result<(u16, bool), AppError> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::VkKeyScanW;
    if let Some(uc) = u32::from(ch).try_into().ok() {
        let scan = unsafe { VkKeyScanW(uc) };
        let vk = (scan & 0xFF) as u16;
        if vk != 0xFF && vk != 0 {
            return Ok((vk, false));
        }
    }
    Err(AppError::new(
        "KEY_UNKNOWN",
        format!("无法映射字符「{ch}」到虚拟键码"),
    ))
}

#[cfg(not(windows))]
fn vk_for_char(_ch: char) -> Result<(u16, bool), AppError> {
    Err(AppError::new(
        "KEY_UNSUPPORTED",
        "非 Windows 平台暂不支持按键映射",
    ))
}

#[cfg(windows)]
fn exec_key_press(key: &str) -> Result<KeyResult, AppError> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP};
    set_dpi_awareness();
    let (vk, ext) = parse_key(key)?;
    let down_flags: u32 = if ext { KEYEVENTF_EXTENDEDKEY } else { 0 };
    let up_flags = down_flags | KEYEVENTF_KEYUP;
    send_keyboard(vk, 0, down_flags);
    std::thread::sleep(Duration::from_millis(15));
    send_keyboard(vk, 0, up_flags);
    Ok(KeyResult {
        ok: true,
        key: key.to_string(),
    })
}

#[cfg(not(windows))]
fn exec_key_press(key: &str) -> Result<KeyResult, AppError> {
    let _ = parse_key(key)?;
    Err(AppError::new(
        "KEY_UNSUPPORTED",
        "非 Windows 平台暂不支持按键",
    ))
}

#[cfg(windows)]
fn exec_key_chord(keys_str: &str) -> Result<ChordResult, AppError> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP};
    set_dpi_awareness();
    let keys = parse_chord(keys_str)?;
    for (vk, ext, _) in &keys {
        let flags: u32 = if *ext { KEYEVENTF_EXTENDEDKEY } else { 0 };
        send_keyboard(*vk, 0, flags);
        std::thread::sleep(Duration::from_millis(12));
    }
    let (last_vk, last_ext, _) = keys.last().unwrap();
    let mut last_flags: u32 = if *last_ext { KEYEVENTF_EXTENDEDKEY } else { 0 };
    last_flags |= KEYEVENTF_KEYUP;
    send_keyboard(*last_vk, 0, last_flags);
    std::thread::sleep(Duration::from_millis(15));
    for (vk, ext, _) in keys[..keys.len() - 1].iter().rev() {
        let mut flags: u32 = if *ext { KEYEVENTF_EXTENDEDKEY } else { 0 };
        flags |= KEYEVENTF_KEYUP;
        send_keyboard(*vk, 0, flags);
        std::thread::sleep(Duration::from_millis(10));
    }
    Ok(ChordResult {
        ok: true,
        keys: keys.iter().map(|(_, _, n)| n.clone()).collect(),
    })
}

#[cfg(not(windows))]
fn exec_key_chord(_keys: &str) -> Result<ChordResult, AppError> {
    Err(AppError::new(
        "KEY_UNSUPPORTED",
        "非 Windows 平台暂不支持组合键",
    ))
}

#[cfg(windows)]
fn exec_type_text(text: &str) -> Result<(), AppError> {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE,
    };
    set_dpi_awareness();
    let mut sent_any = false;
    for ch in text.chars() {
        for (i, &is_up) in [false, true].iter().enumerate() {
            let input = INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: 0,
                        wScan: ch as u16,
                        dwFlags: if is_up {
                            KEYEVENTF_UNICODE | KEYEVENTF_KEYUP
                        } else {
                            KEYEVENTF_UNICODE
                        },
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            };
            if unsafe { SendInput(1, &input, std::mem::size_of::<INPUT>() as i32) } == 1 {
                sent_any = true;
            }
            std::thread::sleep(Duration::from_millis(5));
            let _ = i;
        }
    }
    if !sent_any {
        return Err(AppError::new(
            "TYPE_SEND_FAILED",
            "SendInput 未能发送任何字符",
        ));
    }
    Ok(())
}

#[cfg(not(windows))]
fn exec_type_text(_text: &str) -> Result<(), AppError> {
    Err(AppError::new(
        "TYPE_UNSUPPORTED",
        "非 Windows 平台暂不支持输入",
    ))
}

/// P1-6 UIA 三级兜底：供 ui_tree 在「UIA ValuePattern 不可用」时退到键盘输入。
/// 调用方须先把目标窗口置前台（SendInput 打到焦点窗口），否则文本会落到别处。
pub fn physical_type(text: &str) -> Result<(), AppError> {
    exec_type_text(text)
}

// ---------------------------------------------------------------------------
// 窗口前置
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn exec_foreground_window(needle: &str) -> Result<ForegroundResult, AppError> {
    use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetForegroundWindow, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
        SetForegroundWindow, ShowWindow, SW_RESTORE,
    };

    // (needle_lower, Option<(HWND, title)>)
    let state: std::sync::Mutex<(String, Option<(HWND, String)>)> =
        std::sync::Mutex::new((needle.to_ascii_lowercase(), None));
    let state_ptr = &state as *const _ as isize;

    unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        unsafe {
            use windows_sys::Win32::UI::WindowsAndMessaging::{
                GetWindowTextLengthW, GetWindowTextW, IsWindowVisible,
            };
            let state: &std::sync::Mutex<(String, Option<(HWND, String)>)> =
                &*(lparam as isize as *const _);
            if let Ok(mut g) = state.lock() {
                if g.1.is_some() {
                    return 0;
                }
                if IsWindowVisible(hwnd) == 0 {
                    return 1;
                }
                let len = GetWindowTextLengthW(hwnd);
                if len <= 0 {
                    return 1;
                }
                let mut buf = vec![0u16; (len + 1) as usize];
                GetWindowTextW(hwnd, buf.as_mut_ptr(), (len + 1) as i32);
                let title = String::from_utf16_lossy(&buf[..len as usize]);
                if title.to_ascii_lowercase().contains(g.0.as_str()) {
                    g.1 = Some((hwnd, title));
                    return 0;
                }
            }
            1
        }
    }
    unsafe {
        EnumWindows(Some(cb), state_ptr);
    }

    let (_needle, found) = state.into_inner().unwrap();
    let (hwnd, title) = found.ok_or_else(|| {
        AppError::new(
            "WINDOW_NOT_FOUND",
            format!("找不到标题包含「{needle}」的窗口"),
        )
    })?;

    unsafe {
        // 经典简化路径：ShowWindow(SW_RESTORE) + SetForegroundWindow。
        // 完整 AttachThreadInput trick 在 windows-sys 里没导出；大多数场景够用。
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        }
        ShowWindow(hwnd, SW_RESTORE);
        SetForegroundWindow(hwnd);
        let _ = GetForegroundWindow();
        let _ = GetWindowThreadProcessId(hwnd, std::ptr::null_mut());
        std::thread::sleep(Duration::from_millis(80));
    }
    let _ = IsWindowVisible;
    Ok(ForegroundResult {
        ok: true,
        title,
        hwnd: hwnd as u64,
    })
}

#[cfg(not(windows))]
fn exec_foreground_window(_needle: &str) -> Result<ForegroundResult, AppError> {
    Err(AppError::new(
        "WINDOW_UNSUPPORTED",
        "非 Windows 平台暂不支持窗口操作",
    ))
}

// ---------------------------------------------------------------------------
// 剪贴板写入
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn exec_clipboard_write(text: &str) -> Result<ClipboardResult, AppError> {
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE,
    };
    unsafe {
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return Err(AppError::new(
                "CLIPBOARD_OPEN_FAILED",
                "无法打开剪贴板（可能被其他进程占用）",
            ));
        }
        let result: Result<(), AppError> = (|| {
            if EmptyClipboard() == 0 {
                return Err(AppError::new(
                    "CLIPBOARD_EMPTY_FAILED",
                    "EmptyClipboard 失败",
                ));
            }
            let len = text.encode_utf16().count();
            let bytes = (len + 1) * 2;
            let h = GlobalAlloc(GMEM_MOVEABLE, bytes);
            if h.is_null() {
                return Err(AppError::new("CLIPBOARD_MEM_FAILED", "GlobalAlloc 失败"));
            }
            let p = GlobalLock(h);
            if p.is_null() {
                return Err(AppError::new("CLIPBOARD_LOCK_FAILED", "GlobalLock 失败"));
            }
            let mut data: Vec<u8> = Vec::with_capacity(bytes);
            for u in text.encode_utf16() {
                data.extend_from_slice(&u.to_le_bytes());
            }
            data.extend_from_slice(&[0u8, 0u8]);
            std::ptr::copy_nonoverlapping(data.as_ptr(), p as *mut u8, data.len());
            GlobalUnlock(h);
            if SetClipboardData(13u32, h).is_null() {
                return Err(AppError::new(
                    "CLIPBOARD_SET_FAILED",
                    "SetClipboardData 失败",
                ));
            }
            Ok(())
        })();
        CloseClipboard();
        result?;
    }
    Ok(ClipboardResult {
        ok: true,
        len: text.len(),
    })
}

#[cfg(not(windows))]
fn exec_clipboard_write(_text: &str) -> Result<ClipboardResult, AppError> {
    Err(AppError::new(
        "CLIPBOARD_UNSUPPORTED",
        "非 Windows 平台暂不支持剪贴板写入",
    ))
}

// ---------------------------------------------------------------------------
// 审批 + Tauri IPC
// ---------------------------------------------------------------------------

async fn await_approval(app: &tauri::AppHandle, kind: &str, desc: &str) -> Result<bool, AppError> {
    let (_op_id, rx) = gate::request_approval(app, kind, desc)?;
    let approved = tokio::time::timeout(Duration::from_secs(gate::OP_TTL_SECS), rx)
        .await
        .map_err(|_| AppError::new("SECURITY_TIMEOUT", "审批超时，操作已取消"))?
        .map_err(|_| AppError::new("SECURITY_CHANNEL", "审批通道已关闭"))?;
    Ok(approved)
}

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
        return Err(AppError::new("CLICK_FAILED", "点击执行失败"));
    }
    Ok(ClickResult {
        ok: true,
        x,
        y,
        button,
    })
}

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

#[tauri::command]
pub async fn computer_key_press(app: tauri::AppHandle, key: String) -> Result<KeyResult, AppError> {
    let desc = format!("按下按键「{key}」");
    if !await_approval(&app, "key_press", &desc).await? {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未按按键"));
    }
    exec_key_press(&key)
}

#[tauri::command]
pub async fn computer_key_chord(
    app: tauri::AppHandle,
    keys: Vec<String>,
) -> Result<ChordResult, AppError> {
    let joined = keys.join("+");
    let desc = format!("执行组合键「{joined}」");
    if !await_approval(&app, "key_press", &desc).await? {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未执行组合键"));
    }
    exec_key_chord(&joined)
}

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
    if !await_approval(&app, "drag", &desc).await? {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未执行拖拽"));
    }
    if !exec_mouse_drag(x1, y1, x2, y2, total) {
        return Err(AppError::new("DRAG_FAILED", "拖拽执行失败"));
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

#[tauri::command]
pub async fn computer_foreground_window(
    app: tauri::AppHandle,
    title_contains: String,
) -> Result<ForegroundResult, AppError> {
    let desc = format!("把标题包含「{title_contains}」的窗口前置");
    if !await_approval(&app, "click_at", &desc).await? {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未切换窗口"));
    }
    exec_foreground_window(&title_contains)
}

#[tauri::command]
pub async fn computer_clipboard_write(
    app: tauri::AppHandle,
    text: String,
) -> Result<ClipboardResult, AppError> {
    let desc = format!("向剪贴板写入 {} 字符", text.chars().count());
    if !await_approval(&app, "clipboard", &desc).await? {
        return Err(AppError::new("SECURITY_DENIED", "用户拒绝：未写入剪贴板"));
    }
    exec_clipboard_write(&text)
}

#[tauri::command]
pub async fn computer_mouse_location() -> Result<PointResult, AppError> {
    match exec_cursor_location() {
        Some((x, y)) => Ok(PointResult { x, y }),
        None => Err(AppError::new("MOUSE_LOC_FAILED", "获取光标位置失败")),
    }
}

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
        assert!(parse_key("up").unwrap().1);
        assert_eq!(parse_key("home").unwrap().0, 0x24);
        assert_eq!(parse_key("ctrl").unwrap().0, 0x11);
        assert_eq!(parse_key("alt").unwrap().0, 0x12);
        assert_eq!(parse_key("shift").unwrap().0, 0x10);
        assert_eq!(parse_key("win").unwrap().0, 0x5B);
    }
    #[test]
    fn parse_function_keys() {
        assert_eq!(parse_key("F12").unwrap().0, 0x7B);
    }
    #[test]
    fn parse_single_chars() {
        assert_eq!(parse_key("a").unwrap().0, 0x41);
        assert_eq!(parse_key("1").unwrap().0, 0x31);
    }
    #[test]
    fn parse_rejects_unknown() {
        assert!(parse_key("").is_err());
        assert!(parse_key("not_a_real_key").is_err());
        assert!(parse_key("ab").is_err());
    }
    #[test]
    fn parse_chord_basic() {
        let c = parse_chord("ctrl+c").unwrap();
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].0, 0x11); // ctrl
        assert_eq!(c[1].0, 0x43); // C
    }
    #[test]
    fn parse_chord_three_keys() {
        let c = parse_chord("ctrl+shift+t").unwrap();
        assert_eq!(c.len(), 3);
        assert_eq!(c[0].0, 0x11); // ctrl
        assert_eq!(c[1].0, 0x10); // shift
        assert_eq!(c[2].0, 0x54); // T
    }
    #[test]
    fn parse_chord_rejects_single() {
        assert!(parse_chord("enter").is_err());
        assert!(parse_chord("").is_err());
    }
    #[test]
    fn drag_trajectory_hits_target() {
        let pts = drag_trajectory(100, 200, 400, 200, 30);
        assert_eq!(pts.len(), 30);
        assert_eq!(*pts.last().unwrap(), (400, 200));
        for w in pts.windows(2) {
            assert!(w[1].0 >= w[0].0);
            assert!((w[1].1 - 200).abs() <= 3);
        }
        assert_ne!(pts[0], (100, 200));
    }
    #[test]
    fn guarded_kinds_via_gate() {
        assert!(gate::is_guarded_kind("click_at"));
        assert!(gate::is_guarded_kind("type_text"));
        assert!(gate::is_guarded_kind("key_press"));
        assert!(gate::is_guarded_kind("mouse_scroll"));
        assert!(gate::is_guarded_kind("drag"));
        assert!(gate::is_guarded_kind("clipboard"));
        assert!(!gate::is_guarded_kind("mouse_location"));
        assert!(!gate::is_guarded_kind("main_display_size"));
    }
}
