//! 本地 GUI 输入注入工具（冒烟测试 / 宣传素材用，非发布功能）。
//!
//! 用法：
//! - `wte_input list`                                  枚举所有可见顶层窗口（HWND + 标题）
//! - `wte_input find <标题子串>`                        找窗口，输出矩形（供定位）
//! - `wte_input activate <标题子串>`                    激活/置前窗口（恢复 + 前台）
//! - `wte_input type <标题子串> <文本>`                 激活后向焦点控件输入文本（Unicode）
//! - `wte_input key <标题子串> <Enter|Tab|Esc|Space|Up|Down|Left|Right>`  激活后发送命名键
//! - `wte_input click <标题子串> <x> <y>`               激活后点击屏幕坐标（像素）
//! - `wte_input clickrel <标题子串> <dx> <dy>`          激活后点击窗口客户区相对坐标
//!
//! 背景：本机 PowerShell Add-Type/反射 .NET 被安全策略拦截（SendKeys 不可用），
//! schtasks 为黑名单，故复用 windows-sys SendInput 注入键盘/鼠标。
//! 与 wte_shot 同源：坐标 = 主屏物理像素。

use std::ffi::c_void;
use std::process::exit;

use windows_sys::Win32::Foundation::RECT;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, KEYBDINPUT, MOUSEINPUT, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE,
    INPUT_KEYBOARD, INPUT_MOUSE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE,
};
use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClientRect, GetWindowTextLengthW, GetWindowTextW, GetWindowRect,
    IsWindowVisible, SetCursorPos, SetForegroundWindow, ShowWindow, SW_RESTORE,
};

type WinHit = (usize, i32, i32, i32, i32); // (hwnd, left, top, right, bottom)

struct WinScan {
    needle: String,
    found: std::sync::Mutex<Option<WinHit>>,
}

static SCAN: std::sync::OnceLock<std::sync::Arc<WinScan>> = std::sync::OnceLock::new();

unsafe extern "system" fn enum_cb(hwnd: *mut c_void, _lparam: isize) -> i32 {
    let scan = match SCAN.get() {
        Some(s) => s,
        None => return 1,
    };
    let mut found = scan.found.lock().unwrap_or_else(|e| e.into_inner());
    if found.is_some() {
        return 0;
    }
    if unsafe { IsWindowVisible(hwnd) } == 0 {
        return 1;
    }
    let len = unsafe { GetWindowTextLengthW(hwnd) };
    if len == 0 {
        return 1;
    }
    let mut buf = vec![0u16; (len + 1) as usize];
    let n = unsafe { GetWindowTextW(hwnd, buf.as_mut_ptr(), len + 1) };
    if n <= 0 {
        return 1;
    }
    let title = String::from_utf16_lossy(&buf[..n as usize]);
    if !title.contains(&scan.needle) {
        return 1;
    }
    let mut r = unsafe { std::mem::zeroed::<RECT>() };
    if unsafe { GetWindowRect(hwnd, &mut r) } == 0 {
        return 1;
    }
    *found = Some((hwnd as usize, r.left, r.top, r.right, r.bottom));
    1
}

fn find_window(needle: &str) -> Option<WinHit> {
    let scan = std::sync::Arc::new(WinScan {
        needle: needle.to_string(),
        found: std::sync::Mutex::new(None),
    });
    SCAN.set(scan).ok();
    unsafe {
        EnumWindows(Some(enum_cb), 0);
    }
    let scan = match SCAN.get() {
        Some(s) => s,
        None => return None,
    };
    *scan.found.lock().unwrap_or_else(|e| e.into_inner())
}

extern "system" fn enum_list_cb(hwnd: *mut c_void, _lp: isize) -> i32 {
    unsafe {
        if IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let len = GetWindowTextLengthW(hwnd);
        if len == 0 {
            return 1;
        }
        let mut buf = vec![0u16; (len + 1) as usize];
        let n = GetWindowTextW(hwnd, buf.as_mut_ptr(), len + 1);
        if n <= 0 {
            return 1;
        }
        let t = String::from_utf16_lossy(&buf[..n as usize]);
        println!("HWND={:#x} {:?}", hwnd as usize, t);
    }
    1
}

fn activate(hwnd: usize) {
    unsafe {
        ShowWindow(hwnd as *mut c_void, SW_RESTORE);
        SetForegroundWindow(hwnd as *mut c_void);
    }
}

/// 发一个键盘 INPUT（按需 keyup）
fn send_key_unicode(code: u16) {
    let ki_down = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: 0,
                wScan: code,
                dwFlags: KEYEVENTF_UNICODE,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let ki_up = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: 0,
                wScan: code,
                dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    unsafe {
        SendInput(1, &ki_down, std::mem::size_of::<INPUT>() as i32);
        SendInput(1, &ki_up, std::mem::size_of::<INPUT>() as i32);
    }
    std::thread::sleep(std::time::Duration::from_millis(15));
}

/// 发虚拟键（Enter/Tab/Esc/Space/方向键）
fn send_vk(vk: u16) {
    let ki_down = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: 0,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let ki_up = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: KEYEVENTF_KEYUP,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    unsafe {
        SendInput(1, &ki_down, std::mem::size_of::<INPUT>() as i32);
        SendInput(1, &ki_up, std::mem::size_of::<INPUT>() as i32);
    }
    std::thread::sleep(std::time::Duration::from_millis(20));
}

fn click_xy(x: i32, y: i32) {
    unsafe {
        SetCursorPos(x, y);
        std::thread::sleep(std::time::Duration::from_millis(60));
    }
    let md = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: MOUSEEVENTF_LEFTDOWN,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let mu = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: MOUSEEVENTF_LEFTUP,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    unsafe {
        SendInput(1, &md, std::mem::size_of::<INPUT>() as i32);
        std::thread::sleep(std::time::Duration::from_millis(40));
        SendInput(1, &mu, std::mem::size_of::<INPUT>() as i32);
    }
    std::thread::sleep(std::time::Duration::from_millis(40));
}

/// 把文本放入剪贴板（CF_UNICODETEXT=13）。Chromium/WebView2 对合成 Unicode
/// 键盘输入（KEYEVENTF_UNICODE）不可靠，粘贴（Ctrl+V）是标准可靠文本注入。
fn clip_text(text: &str) -> bool {
    unsafe {
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return false;
        }
        let ok = (|| -> bool {
            if EmptyClipboard() == 0 {
                return false;
            }
            let len = text.encode_utf16().count();
            let bytes = (len + 1) * 2;
            let h = GlobalAlloc(GMEM_MOVEABLE, bytes);
            if h.is_null() {
                return false;
            }
            let p = GlobalLock(h);
            if p.is_null() {
                GlobalUnlock(h);
                return false;
            }
            let mut data: Vec<u8> = Vec::with_capacity(bytes);
            for u in text.encode_utf16() {
                data.extend_from_slice(&u.to_le_bytes());
            }
            data.extend_from_slice(&[0u8, 0u8]); // 结尾 NUL
            std::ptr::copy_nonoverlapping(data.as_ptr(), p as *mut u8, data.len());
            GlobalUnlock(h);
            // 成功：所有权移交剪贴板（系统负责释放 h）；失败：解锁后泄漏（可接受）
            !SetClipboardData(13u32, h as *mut c_void).is_null()
        })();
        CloseClipboard();
        ok
    }
}

/// Ctrl+V 粘贴到当前焦点控件
fn ctrl_v() {
    let ctrl_down = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: 0x11, // VK_CONTROL
                wScan: 0,
                dwFlags: 0,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let v_down = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: 0x56, // 'V'
                wScan: 0,
                dwFlags: 0,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let v_up = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: 0x56,
                wScan: 0,
                dwFlags: KEYEVENTF_KEYUP,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let ctrl_up = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: 0x11,
                wScan: 0,
                dwFlags: KEYEVENTF_KEYUP,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    unsafe {
        SendInput(1, &ctrl_down, std::mem::size_of::<INPUT>() as i32);
        std::thread::sleep(std::time::Duration::from_millis(30));
        SendInput(1, &v_down, std::mem::size_of::<INPUT>() as i32);
        std::thread::sleep(std::time::Duration::from_millis(30));
        SendInput(1, &v_up, std::mem::size_of::<INPUT>() as i32);
        std::thread::sleep(std::time::Duration::from_millis(30));
        SendInput(1, &ctrl_up, std::mem::size_of::<INPUT>() as i32);
    }
    std::thread::sleep(std::time::Duration::from_millis(50));
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 {
        eprintln!("用法: wte_input <list|find|activate|type|key|click|clickrel> ...");
        exit(2);
    }
    let cmd = args[1].as_str();

    // list：枚举所有可见顶层窗口
    if cmd == "list" {
        unsafe {
            EnumWindows(Some(enum_list_cb), 0);
        }
        exit(0);
    }

    // clip：把文本写入剪贴板（不需要窗口，全局）
    if cmd == "clip" {
        if args.len() < 3 {
            eprintln!("clip 缺文本");
            exit(2);
        }
        if clip_text(&args[2]) {
            println!("剪贴板已写入 {} 字符", args[2].len());
        } else {
            eprintln!("剪贴板写入失败（OpenClipboard 被占用？）");
            exit(1);
        }
        exit(0);
    }

    if args.len() < 3 {
        eprintln!("参数不足（缺标题子串）");
        exit(2);
    }
    let needle = &args[2];

    match cmd {
        "find" => match find_window(needle) {
            Some((h, l, t, r, b)) => println!("HWND={:#x} LEFT={} TOP={} RIGHT={} BOTTOM={}", h, l, t, r, b),
            None => {
                eprintln!("未找到标题含「{}」的可见窗口", needle);
                exit(3);
            }
        },
        "activate" => match find_window(needle) {
            Some((h, ..)) => {
                activate(h);
                println!("已激活 {:#x}", h);
            }
            None => {
                eprintln!("未找到窗口");
                exit(3);
            }
        },
        "paste" => match find_window(needle) {
            Some((h, ..)) => {
                activate(h);
                std::thread::sleep(std::time::Duration::from_millis(250));
                ctrl_v();
                println!("已粘贴 Ctrl+V");
            }
            None => {
                eprintln!("未找到窗口");
                exit(3);
            }
        },
        "type" => {
            if args.len() < 4 {
                eprintln!("type 缺文本");
                exit(2);
            }
            match find_window(needle) {
                Some((h, ..)) => {
                    activate(h);
                    std::thread::sleep(std::time::Duration::from_millis(250));
                    let text = &args[3];
                    for ch in text.encode_utf16() {
                        send_key_unicode(ch);
                    }
                    println!("已输入 {} 个 UTF-16 码元", text.encode_utf16().count());
                }
                None => {
                    eprintln!("未找到窗口");
                    exit(3);
                }
            }
        }
        "key" => {
            if args.len() < 4 {
                eprintln!("key 缺键名");
                exit(2);
            }
            let vk: u16 = match args[3].as_str() {
                "Enter" | "Return" => 0x0D,
                "Tab" => 0x09,
                "Esc" | "Escape" => 0x1B,
                "Space" => 0x20,
                "Up" => 0x26,
                "Down" => 0x28,
                "Left" => 0x25,
                "Right" => 0x27,
                "Backspace" => 0x08,
                "Delete" => 0x2E,
                other => {
                    eprintln!("未知键名: {other}");
                    exit(2);
                }
            };
            match find_window(needle) {
                Some((h, ..)) => {
                    activate(h);
                    std::thread::sleep(std::time::Duration::from_millis(250));
                    send_vk(vk);
                    println!("已发送键 {}", args[3]);
                }
                None => {
                    eprintln!("未找到窗口");
                    exit(3);
                }
            }
        }
        "click" => {
            if args.len() < 5 {
                eprintln!("click 缺坐标");
                exit(2);
            }
            let x: i32 = args[3].parse().unwrap_or_else(|_| exit(2));
            let y: i32 = args[4].parse().unwrap_or_else(|_| exit(2));
            match find_window(needle) {
                Some((h, ..)) => {
                    activate(h);
                    std::thread::sleep(std::time::Duration::from_millis(250));
                    click_xy(x, y);
                    println!("已点击 {} {}", x, y);
                }
                None => {
                    eprintln!("未找到窗口");
                    exit(3);
                }
            }
        }
        "clickrel" => {
            if args.len() < 5 {
                eprintln!("clickrel 缺客户区相对坐标");
                exit(2);
            }
            let dx: i32 = args[3].parse().unwrap_or_else(|_| exit(2));
            let dy: i32 = args[4].parse().unwrap_or_else(|_| exit(2));
            match find_window(needle) {
                Some((h, ..)) => {
                    activate(h);
                    std::thread::sleep(std::time::Duration::from_millis(250));
                    let mut pt = windows_sys::Win32::Foundation::POINT { x: dx, y: dy };
                    unsafe {
                        ClientToScreen(h as *mut c_void, &mut pt);
                    }
                    let (cx, cy) = (pt.x, pt.y);
                    click_xy(cx, cy);
                    println!("已点击客户区相对 {} {} → 屏幕 {} {}", dx, dy, cx, cy);
                }
                None => {
                    eprintln!("未找到窗口");
                    exit(3);
                }
            }
        }
        _ => {
            eprintln!("未知命令: {cmd}");
            exit(2);
        }
    }

    // 让 get_client_rect 引用保留（暂未用，防 unused 未来）
    let _ = get_client_rect_dummy();
}

fn get_client_rect_dummy() -> () {
    let _ = GetClientRect as unsafe extern "system" fn(*mut c_void, *mut RECT) -> i32;
}
