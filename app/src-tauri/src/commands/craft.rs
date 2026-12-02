//! Craft 像素裁图（V6.2.0 模块七 · 优先级 3）
//!
//! 像素级截图 + 矩形裁切工具：对右侧已挂载的 `web-chat` 子 Webview 抓一张
//! **物理分辨率**像素图，前端在原图像素坐标上框选矩形 → canvas 精确裁切 →
//! `save_pixel_png` 保存。
//!
//! 抓取方式：对主窗口做 `PrintWindow(PW_RENDERFULLCONTENT)`（能抓 WebView2 合成内容、
//! 且不依赖窗口在前台），再把子 Webview 的物理矩形从客户区坐标换算到窗口坐标后裁切。
//! 子 Webview 的物理尺寸就是输出像素尺寸，天然像素级（无需 DPI 换算）。
//!
//! 非 Windows 目标直接返回 `ok=false`（与主程序平台一致）。

use crate::error::AppError;
use tauri::Manager;

/// 对 HWND 做 PrintWindow（PW_RENDERFULLCONTENT）→ GetDIBits → 返回整窗 RGBA（w×h）。
#[cfg(windows)]
fn capture_window_rgba(
    hwnd: windows_sys::Win32::Foundation::HWND,
    width: u32,
    height: u32,
) -> Result<Vec<u8>, AppError> {
    use windows_sys::Win32::Graphics::Gdi::{
        CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits, GetWindowDC,
        ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS, HBITMAP, HDC,
    };
    use windows_sys::Win32::Storage::Xps::PrintWindow;

    const PW_RENDERFULLCONTENT: u32 = 0x0000_0002;
    unsafe {
        let hdc_window: HDC = GetWindowDC(hwnd);
        if hdc_window.is_null() {
            return Err(AppError::new("CRAFT_CAPTURE", "获取窗口 DC 失败"));
        }
        let hdc_mem: HDC = CreateCompatibleDC(hdc_window);
        if hdc_mem.is_null() {
            ReleaseDC(hwnd, hdc_window);
            return Err(AppError::new("CRAFT_CAPTURE", "创建内存 DC 失败"));
        }
        let hbmp: HBITMAP = CreateCompatibleBitmap(hdc_window, width as i32, height as i32);
        if hbmp.is_null() {
            DeleteDC(hdc_mem);
            ReleaseDC(hwnd, hdc_window);
            return Err(AppError::new("CRAFT_CAPTURE", "创建位图失败"));
        }
        let old_obj = SelectObject(hdc_mem, hbmp as _);
        let printed = PrintWindow(hwnd, hdc_mem, PW_RENDERFULLCONTENT);
        if printed == 0 {
            SelectObject(hdc_mem, old_obj);
            DeleteObject(hbmp as _);
            DeleteDC(hdc_mem);
            ReleaseDC(hwnd, hdc_window);
            return Err(AppError::new(
                "CRAFT_CAPTURE",
                "PrintWindow 失败（窗口可能正在重绘，请稍后再试）",
            ));
        }
        let mut bmi: BITMAPINFO = std::mem::zeroed();
        bmi.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: -(height as i32), // 负数 = top-down
            biPlanes: 1,
            biBitCount: 32,
            biCompression: 0, // BI_RGB
            ..std::mem::zeroed()
        };
        let mut bgra = vec![0u8; (width as usize) * (height as usize) * 4];
        let got = GetDIBits(
            hdc_mem,
            hbmp,
            0,
            height,
            bgra.as_mut_ptr() as *mut core::ffi::c_void,
            &mut bmi,
            DIB_RGB_COLORS,
        );
        SelectObject(hdc_mem, old_obj);
        DeleteObject(hbmp as _);
        DeleteDC(hdc_mem);
        ReleaseDC(hwnd, hdc_window);
        if got != height as i32 {
            return Err(AppError::new("CRAFT_CAPTURE", "GetDIBits 未取到完整像素"));
        }
        Ok(bgra)
    }
}

/// 从整窗 BGRA 缓冲中裁出子矩形，转 RGBA（image crate 用 RGB(A) 字节序）。
///
/// 水平方向按 `avail_w = min(w, win_w - x)` 逐行取列（绝不跨行回绕）；
/// 垂直方向碰到窗口底边即停。输出 = 实际取到的像素，不越界。
#[cfg(windows)]
fn crop_bgra_to_rgba(
    bgra: &[u8],
    win_w: u32,
    win_h: u32,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
) -> Vec<u8> {
    // 每行实际可取的列数（裁到窗口右边界）
    let avail_w = (win_w.saturating_sub(x)).min(w);
    let mut rgba = Vec::with_capacity((avail_w as usize) * (h as usize) * 4);
    for row in 0..h {
        let src_row = (y + row) as usize;
        if src_row >= win_h as usize {
            break;
        }
        let mut i = (src_row * win_w as usize + x as usize) * 4;
        for _col in 0..avail_w {
            if i + 3 >= bgra.len() {
                break;
            }
            rgba.push(bgra[i + 2]); // R
            rgba.push(bgra[i + 1]); // G
            rgba.push(bgra[i]); // B
            rgba.push(255); // A（不透明）
            i += 4;
        }
    }
    rgba
}

/// capture_web_pixels() -> { ok, mounted, hidden?, image, pixelWidth, pixelHeight, message? }
///
/// 抓取右侧已挂载 `web-chat` 子 Webview 的物理分辨率像素图，PNG 以 base64 data URI 返回
/// （完整分辨率，供前端在原图像素坐标上精确框选裁切）。网页未挂载时返回 `mounted=false`。
#[tauri::command]
pub async fn capture_web_pixels(app: tauri::AppHandle) -> Result<serde_json::Value, AppError> {
    let Some(web) = app.get_webview(crate::commands::app::WEB_CHAT_LABEL) else {
        return Ok(serde_json::json!({ "ok": false, "mounted": false }));
    };
    // 子 Webview 物理位置（客户区坐标）与物理尺寸 → 输出像素尺寸
    let pos = web
        .position()
        .map_err(|e| AppError::internal().with_detail(format!("读取 Webview 位置失败：{e}")))?;
    let size = web
        .size()
        .map_err(|e| AppError::internal().with_detail(format!("读取 Webview 尺寸失败：{e}")))?;
    let width = size.width.max(1);
    let height = size.height.max(1);

    #[cfg(not(windows))]
    {
        let _ = (pos, width, height);
        return Ok(
            serde_json::json!({ "ok": false, "mounted": true, "message": "像素裁图仅支持 Windows" }),
        );
    }

    #[cfg(windows)]
    {
        let window = web.window();
        let hwnd = window
            .hwnd()
            .map_err(|e| AppError::internal().with_detail(format!("取主窗口句柄失败：{e}")))?
            .0; // windows::Win32::Foundation::HWND(pub *mut c_void) → windows-sys HWND（= *mut c_void）
                // 客户区原点（窗口坐标）：用 Win32 直接算，避免依赖 tauri::Window 的位置 API
        let (origin_x, origin_y, win_w, win_h) = unsafe {
            use windows_sys::Win32::Foundation::POINT;
            use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
            use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowRect;
            let mut wr: windows_sys::Win32::Foundation::RECT = std::mem::zeroed();
            if GetWindowRect(hwnd, &mut wr) == 0 {
                return Err(AppError::new("CRAFT_CAPTURE", "GetWindowRect 失败"));
            }
            let mut pt: POINT = std::mem::zeroed();
            if ClientToScreen(hwnd, &mut pt) == 0 {
                return Err(AppError::new("CRAFT_CAPTURE", "ClientToScreen 失败"));
            }
            (
                (pt.x - wr.left).max(0) as u32,
                (pt.y - wr.top).max(0) as u32,
                (wr.right - wr.left).max(1) as u32,
                (wr.bottom - wr.top).max(1) as u32,
            )
        };

        // webview 在窗口位图中的矩形（物理像素，裁到窗口边界内）
        let crop_x = (origin_x + pos.x.max(0) as u32).min(win_w.saturating_sub(1));
        let crop_y = (origin_y + pos.y.max(0) as u32).min(win_h.saturating_sub(1));
        let crop_w = width.min(win_w.saturating_sub(crop_x));
        let crop_h = height.min(win_h.saturating_sub(crop_y));
        if crop_w == 0 || crop_h == 0 {
            return Ok(serde_json::json!({
                "ok": false, "mounted": true,
                "message": "网页区域超出窗口边界，请先展开右栏再截取"
            }));
        }

        let bgra = capture_window_rgba(hwnd, win_w, win_h)?;
        let rgba = crop_bgra_to_rgba(&bgra, win_w, win_h, crop_x, crop_y, crop_w, crop_h);

        let img = image::RgbaImage::from_raw(crop_w, crop_h, rgba)
            .ok_or_else(|| AppError::new("CRAFT_CAPTURE", "像素缓冲尺寸不匹配"))?;
        let mut png_buf = std::io::Cursor::new(Vec::new());
        img.write_to(&mut png_buf, image::ImageFormat::Png)
            .map_err(|e| AppError::internal().with_detail(format!("PNG 编码失败：{e}")))?;
        use base64::Engine as _;
        let b64 = base64::engine::general_purpose::STANDARD.encode(png_buf.into_inner());

        Ok(serde_json::json!({
            "ok": true,
            "mounted": true,
            "image": format!("data:image/png;base64,{b64}"),
            "pixelWidth": crop_w,
            "pixelHeight": crop_h,
        }))
    }
}

/// save_pixel_png({ dataUri, defaultName? }) -> { saved, path? }
///
/// 弹系统「另存为」对话框，把前端 canvas 裁切得到的 PNG（base64 data URI）写盘。
#[tauri::command]
pub async fn save_pixel_png(
    app: tauri::AppHandle,
    data_uri: String,
    default_name: Option<String>,
) -> Result<serde_json::Value, AppError> {
    use tauri_plugin_dialog::DialogExt;

    let payload = data_uri
        .split_once("base64,")
        .map(|(_, p)| p)
        .unwrap_or(data_uri.as_str());
    let bytes = {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD
            .decode(payload.trim())
            .map_err(|e| {
                AppError::new("CRAFT_SAVE_INVALID", "PNG base64 解码失败")
                    .with_detail(e.to_string())
            })?
    };
    if bytes.is_empty() {
        return Err(AppError::new("CRAFT_SAVE_INVALID", "裁切结果为空"));
    }

    let name = default_name
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "craft-pixel.png".to_string());
    // blocking_save_file 是同步阻塞调用：放进阻塞线程池，避免卡 tokio worker
    let dialog_app = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        dialog_app
            .dialog()
            .file()
            .set_file_name(&name)
            .add_filter("PNG 图片 (*.png)", &["png"])
            .blocking_save_file()
            .and_then(|p| p.into_path().ok())
    })
    .await
    .map_err(|e| AppError::internal().with_detail(e.to_string()))?;

    let Some(dst) = picked else {
        return Ok(serde_json::json!({ "saved": false }));
    };
    std::fs::write(&dst, &bytes).map_err(|e| {
        AppError::new("CRAFT_SAVE_FAILED", "写入文件失败").with_detail(e.to_string())
    })?;
    Ok(serde_json::json!({
        "saved": true,
        "path": dst.to_string_lossy().to_string(),
    }))
}

/// web_view_geometry() -> { ok, mounted, screenX, screenY, pixelWidth, pixelHeight }
///
/// 返回右侧 `web-chat` 子 Webview 在**屏幕物理像素**下的左上角原点与尺寸。
/// 滑块验证码自动化要用它把网页视口 CSS 坐标换算成 OS 光标坐标
/// （capture_web_pixels 只给像素图，不给屏幕位置）。
#[tauri::command]
pub async fn web_view_geometry(app: tauri::AppHandle) -> Result<serde_json::Value, AppError> {
    let Some(web) = app.get_webview(crate::commands::app::WEB_CHAT_LABEL) else {
        return Ok(serde_json::json!({ "ok": false, "mounted": false }));
    };
    let pos = web
        .position()
        .map_err(|e| AppError::internal().with_detail(format!("读取 Webview 位置失败：{e}")))?;
    let size = web
        .size()
        .map_err(|e| AppError::internal().with_detail(format!("读取 Webview 尺寸失败：{e}")))?;
    let pixel_width = size.width.max(1);
    let pixel_height = size.height.max(1);

    #[cfg(not(windows))]
    {
        let _ = (pos, pixel_width, pixel_height);
        return Ok(serde_json::json!({
            "ok": false, "mounted": true, "message": "屏幕几何仅支持 Windows"
        }));
    }

    #[cfg(windows)]
    {
        let window = web.window();
        let hwnd = window
            .hwnd()
            .map_err(|e| AppError::internal().with_detail(format!("取主窗口句柄失败：{e}")))?
            .0;
        // 客户区原点（屏幕物理像素）：webview.position() 是相对客户区的偏移
        let (client_x, client_y) = unsafe {
            use windows_sys::Win32::Foundation::POINT;
            use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
            let mut pt: POINT = std::mem::zeroed();
            if ClientToScreen(hwnd, &mut pt) == 0 {
                return Err(AppError::new("WEB_GEOMETRY", "ClientToScreen 失败"));
            }
            (pt.x, pt.y)
        };
        Ok(serde_json::json!({
            "ok": true,
            "mounted": true,
            "screenX": client_x + pos.x,
            "screenY": client_y + pos.y,
            "pixelWidth": pixel_width,
            "pixelHeight": pixel_height,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 构造 w×h 的 BGRA 缓冲，每像素颜色由 (col, row) 唯一决定。
    fn bgra(w: u32, h: u32, color: impl Fn(u32, u32) -> (u8, u8, u8)) -> Vec<u8> {
        let mut v = Vec::with_capacity((w * h * 4) as usize);
        for row in 0..h {
            for col in 0..w {
                let (r, g, b) = color(col, row);
                v.extend_from_slice(&[b, g, r, 255]);
            }
        }
        v
    }

    #[test]
    fn crop_bgra_swaps_channels_and_clips() {
        // 4×4：R = col, G = row, B = 0
        let buf = bgra(4, 4, |col, row| (col as u8, row as u8, 0));
        // 裁 2×2 子矩形（x=1, y=2）
        let rgba = crop_bgra_to_rgba(&buf, 4, 4, 1, 2, 2, 2);
        assert_eq!(rgba.len(), 2 * 2 * 4);
        // 首像素 = (col=1,row=2) → R=1, G=2, B=0
        assert_eq!(&rgba[0..4], &[1, 2, 0, 255]);
        // 第二行首像素 = (col=1,row=3) → R=1, G=3, B=0
        assert_eq!(&rgba[8..12], &[1, 3, 0, 255]);
    }

    #[test]
    fn crop_clamps_to_window_bounds() {
        let buf = bgra(3, 3, |col, row| (col as u8, row as u8, 0));
        // 请求超出窗口（x=2, w=3 → 实际只取 1 列）
        let rgba = crop_bgra_to_rgba(&buf, 3, 3, 2, 0, 3, 3);
        assert_eq!(rgba.len(), 3 * 1 * 4); // 3 行 × 1 列
    }
}
