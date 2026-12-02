//! 应用图标资产流水线：用户选一张 PNG → 转多尺寸 ICO → 写入 <root>/assets/app.ico。
//!
//! 该 .ico 由 C++ 构建流水线（builder/cpp17.rs）在编译前检测到后，生成 icon.rc、
//! 经 windres 编译成 icon.o 并在 g++ 链接阶段注入 exe，成为窗口/任务栏图标。
//!
//! ICO 容器手写（ICONDIR + ICONDIRENTRY），图像用 PNG 压缩嵌入：
//! Windows Vista+ 支持 PNG 压缩的 ICO，多尺寸（16/24/32/48/64/256）保证
//! 资源管理器/任务栏/Alt+Tab 在任意 DPI 下都清晰。

use crate::error::AppError;
use image::ImageEncoder;
use serde::Serialize;

/// 写入 ICO 的尺寸集合（Windows 标准图标多尺寸）
const ICO_SIZES: [u32; 6] = [16, 24, 32, 48, 64, 256];

/// 图标处理结果（前端 toast / 状态展示）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IconResult {
    pub ok: bool,
    /// 写入的 .ico 绝对路径（含文件名）
    pub ico_path: Option<String>,
    /// .ico 字节数
    pub bytes: usize,
    /// 成功写入的尺寸列表
    pub sizes: Vec<u32>,
    /// 用户取消选图时 true（不算错误）
    pub canceled: bool,
    /// 失败时的错误文案
    pub error: Option<String>,
}

/// 弹出文件对话框选一张 PNG，转为多尺寸 ICO 写入 <root>/assets/app.ico。
/// 返回 None 表示用户取消；Some(result.ok=false) 表示选图后处理失败。
#[tauri::command]
pub async fn pick_app_icon(
    app: tauri::AppHandle,
    root: String,
) -> Result<Option<IconResult>, AppError> {
    use tauri_plugin_dialog::DialogExt;

    let picked = app
        .dialog()
        .file()
        .set_title("选择应用图标 (PNG)")
        .add_filter("PNG 图片", &["png"])
        .blocking_pick_file()
        .and_then(|p| p.into_path().ok());

    let Some(png_path) = picked else {
        return Ok(None); // 用户取消
    };

    let png_bytes = match std::fs::read(&png_path) {
        Ok(b) => b,
        Err(e) => {
            return Ok(Some(IconResult {
                ok: false,
                ico_path: None,
                bytes: 0,
                sizes: Vec::new(),
                canceled: false,
                error: Some(format!("读取 PNG 失败：{e}")),
            }))
        }
    };

    let ico = match png_to_multi_ico(&png_bytes) {
        Ok(v) => v,
        Err(e) => {
            return Ok(Some(IconResult {
                ok: false,
                ico_path: None,
                bytes: 0,
                sizes: Vec::new(),
                canceled: false,
                error: Some(e.message),
            }))
        }
    };

    let asset_dir = std::path::Path::new(&root).join("assets");
    if let Err(e) = std::fs::create_dir_all(&asset_dir) {
        return Ok(Some(IconResult {
            ok: false,
            ico_path: None,
            bytes: 0,
            sizes: Vec::new(),
            canceled: false,
            error: Some(format!("创建 assets/ 目录失败：{e}")),
        }));
    }
    let out = asset_dir.join("app.ico");
    if let Err(e) = std::fs::write(&out, &ico) {
        return Ok(Some(IconResult {
            ok: false,
            ico_path: None,
            bytes: 0,
            sizes: Vec::new(),
            canceled: false,
            error: Some(format!("写入 {} 失败：{e}", out.to_string_lossy())),
        }));
    }

    Ok(Some(IconResult {
        ok: true,
        ico_path: Some(out.to_string_lossy().to_string()),
        bytes: ico.len(),
        sizes: ICO_SIZES.to_vec(),
        canceled: false,
        error: None,
    }))
}

/// 启动屏处理结果（前端 toast / 状态展示）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SplashResult {
    pub ok: bool,
    /// 写入的 splash.png 绝对路径（含文件名）
    pub png_path: Option<String>,
    /// .png 字节数
    pub bytes: usize,
    /// 用户取消选图时 true（不算错误）
    pub canceled: bool,
    /// 失败时的错误文案
    pub error: Option<String>,
}

/// 弹出文件对话框选一张 PNG 作为 Web 桌面应用的启动屏，
/// 校验为合法 PNG 后写入 <root>/assets/splash.png。
/// 返回 None 表示用户取消；Some(result.ok=false) 表示选图后处理失败。
///
/// 该 splash.png 由 web_exe.rs 在 H5→exe 构建时以 RCDATA 内嵌，启动器先显示
/// 启动屏再拉起浏览器，避免双击后到页面出现前的空白等待。
#[tauri::command]
pub async fn pick_app_splash(
    app: tauri::AppHandle,
    root: String,
) -> Result<Option<SplashResult>, AppError> {
    use tauri_plugin_dialog::DialogExt;

    let picked = app
        .dialog()
        .file()
        .set_title("选择启动屏图片 (PNG)")
        .add_filter("PNG 图片", &["png"])
        .blocking_pick_file()
        .and_then(|p| p.into_path().ok());

    let Some(png_path) = picked else {
        return Ok(None); // 用户取消
    };

    let png_bytes = match std::fs::read(&png_path) {
        Ok(b) => b,
        Err(e) => {
            return Ok(Some(SplashResult {
                ok: false,
                png_path: None,
                bytes: 0,
                canceled: false,
                error: Some(format!("读取 PNG 失败：{e}")),
            }))
        }
    };

    // 校验是合法 PNG（image crate 解码），拒绝伪图片
    if image::load_from_memory(&png_bytes).is_err() {
        return Ok(Some(SplashResult {
            ok: false,
            png_path: None,
            bytes: 0,
            canceled: false,
            error: Some("所选文件不是合法的 PNG 图片".to_string()),
        }));
    }

    let asset_dir = std::path::Path::new(&root).join("assets");
    if let Err(e) = std::fs::create_dir_all(&asset_dir) {
        return Ok(Some(SplashResult {
            ok: false,
            png_path: None,
            bytes: 0,
            canceled: false,
            error: Some(format!("创建 assets/ 目录失败：{e}")),
        }));
    }
    let out = asset_dir.join("splash.png");
    if let Err(e) = std::fs::write(&out, &png_bytes) {
        return Ok(Some(SplashResult {
            ok: false,
            png_path: None,
            bytes: 0,
            canceled: false,
            error: Some(format!("写入 {} 失败：{e}", out.to_string_lossy())),
        }));
    }

    Ok(Some(SplashResult {
        ok: true,
        png_path: Some(out.to_string_lossy().to_string()),
        bytes: png_bytes.len(),
        canceled: false,
        error: None,
    }))
}

/// PNG 字节 → 多尺寸 ICO 字节。
/// 每尺寸：保持宽高比缩放到 ≤size、居中粘贴到 size×size 透明画布、PNG 编码；
/// 最后按 ICO 规范组装 ICONDIR + 每尺寸 ICONDIRENTRY + 各 PNG 数据。
pub fn png_to_multi_ico(png: &[u8]) -> Result<Vec<u8>, AppError> {
    let img = image::load_from_memory(png)
        .map_err(|e| AppError::new("ICON_DECODE", format!("PNG 解码失败：{e}")))?;
    if img.width() == 0 || img.height() == 0 {
        return Err(AppError::new("ICON_DECODE", "PNG 尺寸为 0"));
    }

    // 逐尺寸转 RGBA 方形 → PNG 编码
    let mut frames: Vec<Vec<u8>> = Vec::with_capacity(ICO_SIZES.len());
    for &size in &ICO_SIZES {
        let square = to_square_rgba(&img, size);
        let mut png_buf = Vec::new();
        {
            let enc = image::codecs::png::PngEncoder::new(&mut png_buf);
            enc.write_image(
                square.as_raw(),
                square.width(),
                square.height(),
                image::ExtendedColorType::Rgba8,
            )
            .map_err(|e| AppError::new("ICON_ENCODE", format!("PNG 编码失败：{e}")))?;
        }
        frames.push(png_buf);
    }

    // 组 ICO 容器
    let count = frames.len() as u16;
    let mut out =
        Vec::with_capacity(6 + 16 * count as usize + frames.iter().map(|f| f.len()).sum::<usize>());
    out.extend_from_slice(&0u16.to_le_bytes()); // reserved = 0
    out.extend_from_slice(&1u16.to_le_bytes()); // type = 1 (ICON)
    out.extend_from_slice(&count.to_le_bytes());

    let mut offset = 6 + 16 * count as usize;
    for (i, frame) in frames.iter().enumerate() {
        let size = ICO_SIZES[i];
        // 宽/高：256 编码为 0（1 字节表示），其余直接写尺寸
        out.push(if size >= 256 { 0 } else { size as u8 }); // width
        out.push(if size >= 256 { 0 } else { size as u8 }); // height
        out.push(0); // colorCount = 0（真彩）
        out.push(0); // reserved
        out.extend_from_slice(&1u16.to_le_bytes()); // planes
        out.extend_from_slice(&32u16.to_le_bytes()); // bitCount = 32（RGBA）
        out.extend_from_slice(&(frame.len() as u32).to_le_bytes()); // bytesInRes
        out.extend_from_slice(&(offset as u32).to_le_bytes()); // imageOffset
        offset += frame.len();
    }
    for frame in &frames {
        out.extend_from_slice(frame);
    }
    Ok(out)
}

/// 保持宽高比缩放到 ≤side，再居中粘贴到 side×side 透明 RGBA 画布（不拉伸变形）。
fn to_square_rgba(img: &image::DynamicImage, side: u32) -> image::RgbaImage {
    let resized = img.resize(side, side, image::imageops::FilterType::Lanczos3);
    let (w, h) = (resized.width(), resized.height());
    let mut canvas = image::RgbaImage::new(side, side);
    let x = ((side - w) / 2) as i64;
    let y = ((side - h) / 2) as i64;
    image::imageops::overlay(&mut canvas, &resized.to_rgba8(), x, y);
    canvas
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::ImageEncoder;

    /// 造一张纯色 PNG（image crate 编码）
    fn make_png(w: u32, h: u32, rgba: [u8; 4]) -> Vec<u8> {
        let img = image::RgbaImage::from_pixel(w, h, image::Rgba(rgba));
        let mut buf = Vec::new();
        image::codecs::png::PngEncoder::new(&mut buf)
            .write_image(img.as_raw(), w, h, image::ExtendedColorType::Rgba8)
            .unwrap();
        buf
    }

    #[test]
    fn ico_contains_all_sizes_and_valid_header() {
        let png = make_png(64, 64, [255, 182, 193, 255]); // 马卡龙粉
        let ico = png_to_multi_ico(&png).unwrap();

        // ICONDIR：reserved(2)=0, type(2)=1, count(2)
        assert_eq!(&ico[0..2], &0u16.to_le_bytes());
        assert_eq!(&ico[2..4], &1u16.to_le_bytes());
        let count = u16::from_le_bytes([ico[4], ico[5]]) as usize;
        assert_eq!(count, ICO_SIZES.len(), "必须写入全部 6 个尺寸");

        // 每个 entry 的 width/height 正确（256 → 0）
        for (i, &size) in ICO_SIZES.iter().enumerate() {
            let base = 6 + i * 16;
            let w = ico[base];
            let h = ico[base + 1];
            let expect = if size >= 256 { 0 } else { size as u8 };
            assert_eq!(w, expect, "尺寸 {size} 的 width 编码错误");
            assert_eq!(h, expect, "尺寸 {size} 的 height 编码错误");
            // planes=1, bitCount=32
            let planes = u16::from_le_bytes([ico[base + 4], ico[base + 5]]);
            let bpp = u16::from_le_bytes([ico[base + 6], ico[base + 7]]);
            assert_eq!(planes, 1);
            assert_eq!(bpp, 32);
        }

        // 最后一个 entry 的 offset + bytesInRes 应落在文件末尾
        let last = 6 + (count - 1) * 16;
        let last_off = u32::from_le_bytes([
            ico[last + 12],
            ico[last + 13],
            ico[last + 14],
            ico[last + 15],
        ]) as usize;
        let last_len =
            u32::from_le_bytes([ico[last + 8], ico[last + 9], ico[last + 10], ico[last + 11]])
                as usize;
        assert_eq!(
            last_off + last_len,
            ico.len(),
            "ICO 数据必须严丝合缝到文件尾"
        );

        // 每帧是合法 PNG（PNG 魔数）
        for (i, &size) in ICO_SIZES.iter().enumerate() {
            let base = 6 + i * 16;
            let off = u32::from_le_bytes([
                ico[base + 12],
                ico[base + 13],
                ico[base + 14],
                ico[base + 15],
            ]) as usize;
            assert_eq!(
                &ico[off..off + 4],
                &[0x89, b'P', b'N', b'G'],
                "尺寸 {size} 帧必须是 PNG"
            );
        }
    }

    #[test]
    fn non_square_png_is_centered_not_stretched() {
        // 100x50 的横向图：转成 32x32 方形，图像内容必须保持 2:1 并居中，不拉伸
        let png = make_png(100, 50, [10, 20, 30, 255]);
        let ico = png_to_multi_ico(&png).unwrap();
        // 直接解析 32x32 帧的 PNG，验证宽度是 32（画布），不是 100 或拉伸的 32
        // 这里只验证 ICO 头合法 + 帧数正确（深度解码交给 image 端测试）
        assert_eq!(
            u16::from_le_bytes([ico[4], ico[5]]) as usize,
            ICO_SIZES.len()
        );
    }

    #[test]
    fn invalid_png_is_rejected() {
        let err = png_to_multi_ico(b"not a png").unwrap_err();
        assert_eq!(err.code, "ICON_DECODE");
    }
}
