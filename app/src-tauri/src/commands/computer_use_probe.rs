//! G02 桌面动作结果验证：动作前后各截一张图，按区域计算像素变化比例，
//! 给出「这一步真的生效了吗」的确定性结论（而不是发完 SendInput 就宣称成功）。
//!
//! 设计取舍：
//!   - 纯函数 `compare_rgba` 只接收解码后的 RGBA 像素，跨平台可单测；
//!   - 命令 `verify_desktop_action` 只负责读两张 PNG（截图仍由既有 capture_screen 产生），
//!     不修改 computer_use.rs（并行任务 B 的文件）；
//!   - 判定阈值默认 0.1%（1000 分之一），可用 `tolerance` 调整单像素颜色容差（默认 8）。

use crate::error::AppError;
use image::GenericImageView;
use serde::Serialize;

/// 比较区域（左上角 + 宽高），单位像素。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompareRect {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ActionVerdict {
    /// 区域是否发生了肉眼可见的变化
    pub changed: bool,
    /// 变化像素占采样像素的比例（0.0 ~ 1.0）
    pub ratio: f64,
    /// 一句话结论（可直接写日志 / 回传 AI）
    pub reason: String,
}

/// 变化比例低于该值视为「没有变化」（抗截图压缩噪声）。
pub const CHANGE_THRESHOLD: f64 = 0.001;
/// 单通道差值超过该值才算「这个像素变了」。
pub const DEFAULT_TOLERANCE: u8 = 8;

/// 比较两张 RGBA 图（可限定区域），返回 (变化比例, 尺寸是否变化)。
///
/// 采样步长 2（每 2 像素取 1），1080p 全屏约 50 万采样点，同步命令也足够快。
pub fn compare_rgba(
    before: &image::RgbaImage,
    after: &image::RgbaImage,
    rect: Option<CompareRect>,
    tolerance: u8,
) -> (f64, bool) {
    let size_changed = before.dimensions() != after.dimensions();
    let (bw, bh) = before.dimensions();
    let (aw, ah) = after.dimensions();
    let (x0, y0, w, h) = match rect {
        Some(r) => (r.x, r.y, r.w, r.h),
        None => (0, 0, bw.min(aw), bh.min(ah)),
    };
    if w == 0 || h == 0 {
        return (0.0, size_changed);
    }
    let max_w = bw.min(aw).saturating_sub(x0).min(w);
    let max_h = bh.min(ah).saturating_sub(y0).min(h);
    if max_w == 0 || max_h == 0 {
        return (0.0, size_changed);
    }
    let tol = tolerance as i32;
    let mut changed: u64 = 0;
    let mut samples: u64 = 0;
    for y in (y0..y0 + max_h).step_by(2) {
        for x in (x0..x0 + max_w).step_by(2) {
            let pb = before.get_pixel(x, y);
            let pa = after.get_pixel(x, y);
            let dr = (pb[0] as i32 - pa[0] as i32).abs();
            let dg = (pb[1] as i32 - pa[1] as i32).abs();
            let db = (pb[2] as i32 - pa[2] as i32).abs();
            if dr.max(dg).max(db) > tol {
                changed += 1;
            }
            samples += 1;
        }
    }
    if samples == 0 {
        return (0.0, size_changed);
    }
    (changed as f64 / samples as f64, size_changed)
}

/// verify_desktop_action(before, after, rect?, tolerance?) -> ActionVerdict
///
/// `rect` 形如 `[x, y, w, h]`；缺省比较整图重合区域。任一路径读不出来都返回 Err。
#[tauri::command]
pub fn verify_desktop_action(
    before: String,
    after: String,
    rect: Option<Vec<u32>>,
    tolerance: Option<u8>,
) -> Result<ActionVerdict, AppError> {
    let rect = match rect {
        Some(v) => {
            if v.len() != 4 {
                return Err(AppError::new(
                    "ACTION_RECT_INVALID",
                    "rect 必须是 [x, y, w, h] 四个整数",
                ));
            }
            Some(CompareRect {
                x: v[0],
                y: v[1],
                w: v[2],
                h: v[3],
            })
        }
        None => None,
    };
    let b = image::open(&before)
        .map_err(|e| AppError::new("ACTION_IMAGE_INVALID", format!("动作前截图无法读取：{e}")))?
        .to_rgba8();
    let a = image::open(&after)
        .map_err(|e| AppError::new("ACTION_IMAGE_INVALID", format!("动作后截图无法读取：{e}")))?
        .to_rgba8();
    let (ratio, size_changed) = compare_rgba(&b, &a, rect, tolerance.unwrap_or(DEFAULT_TOLERANCE));
    let changed = size_changed || ratio >= CHANGE_THRESHOLD;
    let reason = if size_changed {
        "截图尺寸发生变化（窗口可能被缩放 / 切换），判定动作已生效".to_string()
    } else if changed {
        format!("动作已生效：{:.2}% 像素发生变化", ratio * 100.0)
    } else {
        format!(
            "动作后画面无变化（变化 {:.3}%，阈值 {:.2}%）——点击/输入可能未命中目标",
            ratio * 100.0,
            CHANGE_THRESHOLD * 100.0
        )
    };
    Ok(ActionVerdict {
        changed,
        ratio,
        reason,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgba, RgbaImage};

    fn solid(w: u32, h: u32, color: [u8; 4]) -> RgbaImage {
        RgbaImage::from_pixel(w, h, Rgba(color))
    }

    fn stamp(img: &mut RgbaImage, x: u32, y: u32, w: u32, h: u32, color: [u8; 4]) {
        for py in y..y + h {
            for px in x..x + w {
                img.put_pixel(px, py, Rgba(color));
            }
        }
    }

    #[test]
    fn identical_images_have_no_change() {
        let a = solid(80, 60, [20, 20, 20, 255]);
        let b = a.clone();
        let (ratio, resized) = compare_rgba(&a, &b, None, DEFAULT_TOLERANCE);
        assert_eq!(ratio, 0.0);
        assert!(!resized);
    }

    #[test]
    fn small_region_change_exceeds_threshold() {
        let a = solid(100, 100, [0, 0, 0, 255]);
        let mut b = a.clone();
        // 10x10 按钮区域变色 = 1% 像素
        stamp(&mut b, 10, 10, 10, 10, [255, 255, 255, 255]);
        let (ratio, resized) = compare_rgba(&a, &b, None, DEFAULT_TOLERANCE);
        assert!(!resized);
        assert!(ratio > CHANGE_THRESHOLD, "ratio={ratio}");
        assert!((ratio - 0.01).abs() < 0.005, "ratio={ratio}");
    }

    #[test]
    fn rect_ignores_changes_outside_region() {
        let a = solid(100, 100, [0, 0, 0, 255]);
        let mut b = a.clone();
        stamp(&mut b, 60, 60, 10, 10, [255, 0, 0, 255]);
        let rect = Some(CompareRect {
            x: 0,
            y: 0,
            w: 40,
            h: 40,
        });
        let (ratio, _) = compare_rgba(&a, &b, rect, DEFAULT_TOLERANCE);
        assert_eq!(ratio, 0.0);
    }

    #[test]
    fn tolerance_absorbs_small_noise() {
        let a = solid(60, 60, [100, 100, 100, 255]);
        let b = solid(60, 60, [104, 104, 104, 255]); // 差值 4 < 默认容差 8
        let (ratio, _) = compare_rgba(&a, &b, None, DEFAULT_TOLERANCE);
        assert_eq!(ratio, 0.0);
    }

    #[test]
    fn size_change_is_reported() {
        let a = solid(50, 50, [0, 0, 0, 255]);
        let b = solid(60, 50, [0, 0, 0, 255]);
        let (_, resized) = compare_rgba(&a, &b, None, DEFAULT_TOLERANCE);
        assert!(resized);
    }

    #[test]
    fn rect_out_of_bounds_safely_zero() {
        let a = solid(20, 20, [0, 0, 0, 255]);
        let rect = Some(CompareRect {
            x: 100,
            y: 100,
            w: 10,
            h: 10,
        });
        let (ratio, resized) = compare_rgba(&a, &a, rect, DEFAULT_TOLERANCE);
        assert_eq!(ratio, 0.0);
        assert!(!resized);
    }

    #[test]
    fn command_writes_and_compares_real_pngs() {
        let dir = std::env::temp_dir().join(format!(
            "wte_action_probe_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let before = dir.join("before.png");
        let after = dir.join("after.png");
        let a = solid(40, 40, [0, 0, 0, 255]);
        let mut b = a.clone();
        stamp(&mut b, 0, 0, 20, 40, [255, 255, 255, 255]);
        a.save(&before).unwrap();
        b.save(&after).unwrap();

        let v = verify_desktop_action(
            before.to_string_lossy().to_string(),
            after.to_string_lossy().to_string(),
            None,
            None,
        )
        .unwrap();
        assert!(v.changed, "{}", v.reason);
        assert!(v.ratio > 0.4, "ratio={}", v.ratio);

        // rect 只框左上 10x10（有变化）
        let v2 = verify_desktop_action(
            before.to_string_lossy().to_string(),
            after.to_string_lossy().to_string(),
            Some(vec![0, 0, 10, 10]),
            None,
        )
        .unwrap();
        assert!(v2.changed, "{}", v2.reason);

        // 非法 rect 长度 → 明确报错
        assert!(verify_desktop_action(
            before.to_string_lossy().to_string(),
            after.to_string_lossy().to_string(),
            Some(vec![0, 0, 10]),
            None,
        )
        .is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
