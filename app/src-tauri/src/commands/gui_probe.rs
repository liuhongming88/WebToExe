// 模块四 · 深度 GUI 探针（Deep GUI Probe）
//
// 现状：runtime.ts 对 GUI 程序的判定是「3 秒没崩 + 无 stderr」→ 直接放行。
// 问题：Win32 主窗消息循环跑起来了，窗口一片白 / 一片黑 / 完全没建，全都算「正常」，
//      用户点开 exe 才发现啥都没有；AI 也拿不到报错去修。
//
// 本模块用 Win32 EnumWindows + PrintWindow + GetDIBits 抓一次窗口像素，
// 输出 avg / stddev / unique 三色统计，判定：
//   - 找不到窗口（GUI 却没建窗） → not_found；
//   - 全白 / 全黑 / 单色（stddev 极低）→ blank；
//   - 其余 → ok。
//
// analyze_pixels / judge_blank 是纯函数，跨平台都能跑单测；capture_pid_window 只在 Windows 生效，
// 非 Windows 目标下直接返回 found=false。

use serde::Serialize;

#[cfg(windows)]
use windows_sys::Win32::Foundation::{BOOL, HWND, RECT};
#[cfg(windows)]
use windows_sys::Win32::Graphics::Gdi::{
    CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits, GetWindowDC,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS, HBITMAP, HDC,
};
#[cfg(windows)]
use windows_sys::Win32::Storage::Xps::PrintWindow;
/// PrintWindow 的 flags：0x2 = PW_RENDERFULLCONTENT，Windows 8.1+ 才生效
#[cfg(windows)]
const PW_RENDERFULLCONTENT: u32 = 0x0000_0002;
#[cfg(windows)]
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowThreadProcessId, IsWindowVisible,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowPixels {
    /// 是否找到 pid 名下的可见窗口
    pub found: bool,
    /// 抓到的最大窗口尺寸（found=false 时全 0）
    pub width: u32,
    pub height: u32,
    /// 采样像素 RGB 均值
    pub avg_r: u8,
    pub avg_g: u8,
    pub avg_b: u8,
    /// 采样像素亮度标准差（0 = 纯色）
    pub stddev: f64,
    /// 采样到的不同颜色数（量化到 4bit/通道，避免噪声误判）
    pub unique_colors: u32,
    /// 白屏：avg ≥ 245 且 stddev < 6
    pub pure_white: bool,
    /// 黑屏：avg ≤ 10 且 stddev < 6
    pub pure_black: bool,
    /// 综合空白判定：!found 或 pure_white 或 pure_black 或 stddev < 3
    pub is_blank: bool,
    /// 实际参与统计的采样点数
    pub sample_count: u32,
    /// 采样时的窗口数量（诊断用：>1 说明 pid 名下多窗口，取第一个可见）
    pub candidate_windows: u32,
}

impl WindowPixels {
    fn not_found(candidates: u32) -> Self {
        Self {
            found: false,
            width: 0,
            height: 0,
            avg_r: 0,
            avg_g: 0,
            avg_b: 0,
            stddev: 0.0,
            unique_colors: 0,
            pure_white: false,
            pure_black: false,
            is_blank: true,
            sample_count: 0,
            candidate_windows: candidates,
        }
    }
}

/// 判定阈值（导出以便 runtime.ts 对齐；单测直接引用）
pub const BLANK_STDDEV_THRESHOLD: f64 = 6.0;
pub const WHITE_AVG_THRESHOLD: u32 = 245;
pub const BLACK_AVG_THRESHOLD: u32 = 10;

/// 单色 / 空白像素统计：输入是 32bpp BGRA（GetDIBits 的字节序），每像素 4 字节。
///
/// 步长：为了跑得快，只按 `sample_stride`（默认 4 像素）采样一次。
/// 这样 1920×1080 窗口只需处理 12 万个采样点而不是 200 万。
pub fn analyze_pixels(bgra: &[u8], width: u32, height: u32) -> WindowPixels {
    let px_count = (width as usize) * (height as usize);
    if px_count == 0 || bgra.len() < px_count * 4 {
        return WindowPixels::not_found(1);
    }
    let stride_px: usize = 4; // 每 4 像素取 1
    let mut sum_r: u64 = 0;
    let mut sum_g: u64 = 0;
    let mut sum_b: u64 = 0;
    let mut lum_sum: f64 = 0.0;
    let mut lum_sq_sum: f64 = 0.0;
    let mut samples: u32 = 0;
    let mut palette = [false; 4096]; // R4 G4 B4 量化到 12 bit
    for i in (0..px_count).step_by(stride_px) {
        let off = i * 4;
        let b = bgra[off] as u32;
        let g = bgra[off + 1] as u32;
        let r = bgra[off + 2] as u32;
        sum_r += r as u64;
        sum_g += g as u64;
        sum_b += b as u64;
        // ITU-R BT.601 亮度
        let lum = 0.299 * r as f64 + 0.587 * g as f64 + 0.114 * b as f64;
        lum_sum += lum;
        lum_sq_sum += lum * lum;
        let idx = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
        palette[idx as usize] = true;
        samples += 1;
    }
    if samples == 0 {
        return WindowPixels::not_found(1);
    }
    let n = samples as f64;
    let avg_r = (sum_r / samples as u64) as u8;
    let avg_g = (sum_g / samples as u64) as u8;
    let avg_b = (sum_b / samples as u64) as u8;
    let mean_lum = lum_sum / n;
    let variance = (lum_sq_sum / n - mean_lum * mean_lum).max(0.0);
    let stddev = variance.sqrt();
    let unique_colors = palette.iter().filter(|&&c| c).count() as u32;
    let avg_all = (avg_r as u32 + avg_g as u32 + avg_b as u32) / 3;
    let pure_white = avg_all >= WHITE_AVG_THRESHOLD && stddev < BLANK_STDDEV_THRESHOLD;
    let pure_black = avg_all <= BLACK_AVG_THRESHOLD && stddev < BLANK_STDDEV_THRESHOLD;
    let is_blank = pure_white || pure_black || stddev < 3.0 || unique_colors <= 2;
    WindowPixels {
        found: true,
        width,
        height,
        avg_r,
        avg_g,
        avg_b,
        stddev,
        unique_colors,
        pure_white,
        pure_black,
        is_blank,
        sample_count: samples,
        candidate_windows: 1,
    }
}

/// 根据 pid 抓取窗口像素；Windows 下走 EnumWindows + PrintWindow。
///
/// 说明：EnumWindows 只能枚举桌面顶层窗口（不能枚举子窗），这符合 GUI 应用主窗口的定位。
/// PrintWindow 加 PW_RENDERFULLCONTENT 标志（Windows 8.1+），能穿透大部分第三方框架。
#[cfg(windows)]
pub fn capture_pid_window(pid: u32) -> WindowPixels {
    unsafe {
        let mut candidates = 0u32;
        let mut best: Option<HWND> = None;
        let mut best_area = 0i32;
        let mut ctx = EnumCtx {
            pid,
            candidates: &mut candidates,
            best: &mut best,
            best_area: &mut best_area,
        };
        EnumWindows(Some(enum_window_cb), &mut ctx as *mut EnumCtx as isize);
        let Some(hwnd) = best else {
            return WindowPixels::not_found(candidates);
        };
        let mut rect: RECT = std::mem::zeroed();
        if get_window_rect(hwnd, &mut rect) == 0 {
            return WindowPixels::not_found(candidates);
        }
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if w <= 0 || h <= 0 || w > 8192 || h > 8192 {
            return WindowPixels::not_found(candidates);
        }
        dump_window(hwnd, w as u32, h as u32, candidates)
    }
}

#[cfg(windows)]
struct EnumCtx<'a> {
    pid: u32,
    candidates: &'a mut u32,
    best: &'a mut Option<HWND>,
    best_area: &'a mut i32,
}

#[cfg(windows)]
unsafe extern "system" fn enum_window_cb(hwnd: HWND, lparam: isize) -> BOOL {
    let ctx = &mut *(lparam as *mut EnumCtx);
    let mut win_pid: u32 = 0;
    GetWindowThreadProcessId(hwnd, &mut win_pid);
    if win_pid != ctx.pid {
        return 1; // 继续枚举
    }
    if IsWindowVisible(hwnd) == 0 {
        return 1;
    }
    *ctx.candidates += 1;
    let mut rect: RECT = std::mem::zeroed();
    if get_window_rect(hwnd, &mut rect) == 0 {
        return 1;
    }
    let area = (rect.right - rect.left).max(0) * (rect.bottom - rect.top).max(0);
    if area > *ctx.best_area {
        *ctx.best_area = area;
        *ctx.best = Some(hwnd);
    }
    1
}

/// windows-sys 0.59 里 GetWindowRect 归到 Win32::Graphics::Gdi 之外的 WindowsAndMessaging 里；
/// 通过 shim 收敛引用位置，也便于未来切换 API 版本。
#[cfg(windows)]
#[inline]
unsafe fn get_window_rect(hwnd: HWND, rect: *mut RECT) -> BOOL {
    windows_sys::Win32::UI::WindowsAndMessaging::GetWindowRect(hwnd, rect)
}

#[cfg(windows)]
unsafe fn dump_window(hwnd: HWND, width: u32, height: u32, candidates: u32) -> WindowPixels {
    let hdc_window: HDC = GetWindowDC(hwnd);
    if hdc_window.is_null() {
        return WindowPixels::not_found(candidates);
    }
    let hdc_mem: HDC = CreateCompatibleDC(hdc_window);
    if hdc_mem.is_null() {
        ReleaseDC(hwnd, hdc_window);
        return WindowPixels::not_found(candidates);
    }
    let hbmp: HBITMAP = CreateCompatibleBitmap(hdc_window, width as i32, height as i32);
    if hbmp.is_null() {
        DeleteDC(hdc_mem);
        ReleaseDC(hwnd, hdc_window);
        return WindowPixels::not_found(candidates);
    }
    let old_obj = SelectObject(hdc_mem, hbmp as _);
    let printed = PrintWindow(hwnd, hdc_mem, PW_RENDERFULLCONTENT);
    let mut result = WindowPixels::not_found(candidates);
    if printed != 0 {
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
        let mut buffer = vec![0u8; (width as usize) * (height as usize) * 4];
        let got = GetDIBits(
            hdc_mem,
            hbmp,
            0,
            height,
            buffer.as_mut_ptr() as *mut core::ffi::c_void,
            &mut bmi,
            DIB_RGB_COLORS,
        );
        if got == height as i32 {
            result = analyze_pixels(&buffer, width, height);
            result.candidate_windows = candidates;
        }
    }
    SelectObject(hdc_mem, old_obj);
    DeleteObject(hbmp as _);
    DeleteDC(hdc_mem);
    ReleaseDC(hwnd, hdc_window);
    result
}

/// 非 Windows 目标：直接返回未找到，让上层保持旧行为（不做深度判定）
#[cfg(not(windows))]
pub fn capture_pid_window(_pid: u32) -> WindowPixels {
    WindowPixels::not_found(0)
}

/// Tauri IPC：前端拿到子进程 pid 之后调用本命令抓一次窗口像素。
/// pid=0 或未找到窗口都返回 found=false / is_blank=true；由前端决定要不要判失败。
#[tauri::command]
pub async fn capture_window_pixels(pid: u32) -> Result<WindowPixels, String> {
    if pid == 0 {
        return Ok(WindowPixels::not_found(0));
    }
    Ok(capture_pid_window(pid))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid(color: [u8; 3], w: u32, h: u32) -> Vec<u8> {
        let mut v = Vec::with_capacity((w as usize) * (h as usize) * 4);
        for _ in 0..(w * h) {
            v.extend_from_slice(&[color[2], color[1], color[0], 255]);
        }
        v
    }

    fn noisy(w: u32, h: u32) -> Vec<u8> {
        let mut v = Vec::with_capacity((w as usize) * (h as usize) * 4);
        for y in 0..h {
            for x in 0..w {
                let r = ((x * 7 + y * 3) % 256) as u8;
                let g = ((x * 5 + y * 11) % 256) as u8;
                let b = ((x * 13 + y * 2) % 256) as u8;
                v.extend_from_slice(&[b, g, r, 255]);
            }
        }
        v
    }

    #[test]
    fn pure_white_buffer_flagged_blank() {
        let p = analyze_pixels(&solid([255, 255, 255], 200, 200), 200, 200);
        assert!(p.found);
        assert!(p.pure_white);
        assert!(!p.pure_black);
        assert!(p.is_blank);
        assert!(p.unique_colors <= 1);
    }

    #[test]
    fn pure_black_buffer_flagged_blank() {
        let p = analyze_pixels(&solid([0, 0, 0], 200, 200), 200, 200);
        assert!(p.pure_black);
        assert!(p.is_blank);
    }

    #[test]
    fn noisy_buffer_passes() {
        let p = analyze_pixels(&noisy(200, 200), 200, 200);
        assert!(p.found);
        assert!(!p.pure_white);
        assert!(!p.pure_black);
        assert!(
            !p.is_blank,
            "stddev={} unique={}",
            p.stddev, p.unique_colors
        );
    }

    #[test]
    fn two_color_pattern_flagged_blank() {
        // 只有两种颜色 → unique_colors ≤ 2 → 视为空白
        let mut v = Vec::new();
        for i in 0..(100 * 100) {
            let c = if i % 2 == 0 {
                [255, 255, 255]
            } else {
                [0, 0, 0]
            };
            v.extend_from_slice(&[c[2], c[1], c[0], 255]);
        }
        let p = analyze_pixels(&v, 100, 100);
        assert!(p.unique_colors <= 3);
        assert!(p.is_blank);
    }

    #[test]
    fn empty_buffer_not_found() {
        let p = analyze_pixels(&[], 0, 0);
        assert!(!p.found);
        assert!(p.is_blank);
    }

    #[test]
    fn truncated_buffer_returns_not_found() {
        // buffer 长度不足 w*h*4 → 不匹配
        let p = analyze_pixels(&[0u8; 100], 100, 100);
        assert!(!p.found);
    }

    #[test]
    fn sampling_reduces_work() {
        // 每 4 像素采 1 → 100x100 = 10000 px 应采约 2500 点
        let p = analyze_pixels(&solid([10, 20, 30], 100, 100), 100, 100);
        assert!(p.sample_count >= 2400 && p.sample_count <= 2600);
    }

    #[test]
    fn rgb_channel_averages_correct() {
        // 全红：R=255 G=0 B=0 → avg_r ≈ 255、avg_g/b ≈ 0
        let p = analyze_pixels(&solid([255, 0, 0], 64, 64), 64, 64);
        assert!(p.avg_r > 250);
        assert!(p.avg_g < 5);
        assert!(p.avg_b < 5);
    }
}
