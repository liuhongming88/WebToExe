//! 本地截图工具（宣传素材用，非发布功能）。
//!
//! 用法：
//! - `wte_shot <输出.png>`                    抓整个主屏
//! - `wte_shot <输出.png> x y w h`            抓指定矩形（左上原点，像素）
//! - `wte_shot <输出.png> --win <标题子串>`    按窗口标题定位后抓该窗口区域
//!
//! 背景：本机 PowerShell 的 `Add-Type` / 反射加载 .NET 被安全策略拦截，
//! 无法用 System.Drawing / P/Invoke 抓屏或取窗口矩形，故复用项目已有的
//! `windows-sys`（BitBlt + EnumWindows）+ 依赖树缓存里的 `png`（0.18）编码。

use std::ffi::c_void;
use std::path::PathBuf;
use std::process::exit;

use windows_sys::Win32::Foundation::RECT;
use windows_sys::Win32::Graphics::Gdi::{
    CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    GetDeviceCaps, ReleaseDC, SelectObject, StretchBlt, BITMAPINFO, BITMAPINFOHEADER,
    DIB_RGB_COLORS, HORZRES, SRCCOPY, VERTRES,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowRect, GetWindowTextLengthW, GetWindowTextW, IsWindowVisible,
    SetForegroundWindow,
};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 {
        eprintln!("用法: wte_shot <输出.png> [x y w h | --win <标题子串>]");
        exit(2);
    }
    let out = PathBuf::from(&args[1]);

    let screen_dc = unsafe { GetDC(std::ptr::null_mut()) };
    if screen_dc == std::ptr::null_mut() {
        eprintln!("GetDC(NULL) 失败");
        exit(1);
    }

    // 抓屏区域（左上原点）：整屏 / 显式矩形 / 按窗口标题定位
    let (rx, ry, rw, rh): (i32, i32, i32, i32) = if args.len() >= 6 {
        let p: Vec<i32> = (2..=5)
            .map(|i| {
                args[i].parse::<i32>().unwrap_or_else(|e| {
                    eprintln!("区域参数 {i} 非法: {e}");
                    exit(2);
                })
            })
            .collect();
        (p[0], p[1], p[2], p[3])
    } else if args.len() >= 4 && args[2] == "--win" {
        match find_window_rect(&args[3]) {
            Some(r) => r,
            None => {
                eprintln!("未找到标题含「{}」的可见窗口", args[3]);
                exit(3);
            }
        }
    } else {
        (
            0,
            0,
            unsafe { GetDeviceCaps(screen_dc, HORZRES as i32) },
            unsafe { GetDeviceCaps(screen_dc, VERTRES as i32) },
        )
    };
    let w = rw.max(1) as u32;
    let h = rh.max(1) as u32;

    let mem_dc = unsafe { CreateCompatibleDC(screen_dc) };
    let hbm = unsafe { CreateCompatibleBitmap(screen_dc, rw, rh) };
    if hbm == std::ptr::null_mut() {
        eprintln!("CreateCompatibleBitmap 失败");
        exit(1);
    }
    unsafe {
        SelectObject(mem_dc, hbm);
        StretchBlt(
            mem_dc,
            0,
            0,
            rw,
            rh,
            screen_dc,
            rx,
            ry,
            rw,
            rh,
            SRCCOPY,
        );
    }

    // 提取 32 位 BGRA（负高度 = top-down，省一次翻转）
    let mut bi = unsafe { std::mem::zeroed::<BITMAPINFO>() };
    bi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
    bi.bmiHeader.biWidth = w as i32;
    bi.bmiHeader.biHeight = -(h as i32);
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    bi.bmiHeader.biCompression = 0; // BI_RGB

    let row_bytes = (w * 4 + 3) & !3u32;
    let mut buf = vec![0u8; row_bytes as usize * h as usize];
    let n = unsafe {
        GetDIBits(
            mem_dc,
            hbm,
            0,
            h,
            buf.as_mut_ptr() as *mut c_void,
            &mut bi,
            DIB_RGB_COLORS,
        )
    };
    if n == 0 {
        eprintln!("GetDIBits 失败");
        exit(1);
    }

    // BGRA → RGBA
    let mut rgba = Vec::with_capacity((w * h * 4) as usize);
    for px in buf.chunks_exact(row_bytes as usize) {
        for b in px.chunks_exact(4) {
            rgba.push(b[2]); // R
            rgba.push(b[1]); // G
            rgba.push(b[0]); // B
            rgba.push(b[3]); // A
        }
    }

    unsafe {
        DeleteObject(hbm);
        DeleteDC(mem_dc);
        ReleaseDC(std::ptr::null_mut(), screen_dc);
    }

    let mut f = std::fs::File::create(&out).expect("创建输出文件失败");
    let mut enc = png::Encoder::new(&mut f, w, h);
    enc.set_color(png::ColorType::Rgba);
    enc.set_compression(png::Compression::High);
    let mut writer = enc.write_header().expect("写入 PNG 头失败");
    writer.write_image_data(&rgba).expect("写入像素失败");
    writer.finish().expect("结束 PNG 流失败");
    println!("已保存 {}（{}x{}，区域 {} {} {} {}）", out.display(), w, h, rx, ry, rw, rh);
}

// ── 按窗口标题定位抓屏 ──
// 儿童模式 exe 的窗口宿主是 msedge（WebView2），PowerShell 的 Process.Bounds
// 取不到它的矩形，故在这里用 EnumWindows + GetWindowRect 精确取位。
type WinHit = (i32, i32, i32, i32); // (left, top, right, bottom)

struct WinScan {
    needle: String,
    found: std::sync::Mutex<Option<(usize, WinHit)>>,
}

static SCAN: std::sync::OnceLock<std::sync::Arc<WinScan>> = std::sync::OnceLock::new();

unsafe extern "system" fn enum_cb(hwnd: *mut c_void, _lparam: isize) -> i32 {
    let scan = match SCAN.get() {
        Some(s) => s,
        None => return 1,
    };
    let mut found = scan.found.lock().unwrap_or_else(|e| e.into_inner());
    if found.is_some() {
        return 0; // 已命中，停止枚举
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
    *found = Some((hwnd as usize, (r.left, r.top, r.right, r.bottom)));
    1
}

fn find_window_rect(needle: &str) -> Option<WinHit> {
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
    let hit = *scan.found.lock().unwrap_or_else(|e| e.into_inner());
    let (hwnd, rect) = hit?;
    // 提到最前，保证截图时窗口未被其他窗口遮挡
    unsafe {
        SetForegroundWindow(hwnd as *mut c_void);
    }
    Some(rect)
}
