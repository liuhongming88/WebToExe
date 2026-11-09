//! 构建执行层：C++17 / Python / H5 套壳 APK / Windows Web 桌面应用流水线。

pub mod apk;
pub mod apk_sign;
pub mod audit;
pub mod cpp17;
pub mod dep_fetch;
pub mod python;
pub mod web_exe;
pub mod yield_io;

pub use cpp17::{BuildDone, Cpp17Builder};
pub use python::PythonBuilder;
pub use web_exe::WebExeBuilder;

/// 产物名：项目目录名去掉自动建项目追加的时间戳后缀。
///
/// 自动建目录的命名是「需求词_yyyyMMdd_HHmm」（重名再追加序号），
/// 但用户要的是需求里的名字（如「3d射击游戏」），而不是带时间戳的目录名。
pub fn product_name(root: &std::path::Path) -> String {
    let raw = root
        .file_name()
        .map(|x| x.to_string_lossy().to_string())
        .unwrap_or_else(|| "app".to_string());
    let is_digits = |s: &str, n: usize| s.len() == n && s.chars().all(|c| c.is_ascii_digit());
    let mut parts: Vec<&str> = raw.split('_').collect();
    let last = parts.len().checked_sub(1);
    // 末段可能是重名序号（纯数字，≤3 位）
    let has_index = last.filter(|&i| i >= 3).map_or(false, |i| {
        parts[i].len() <= 3
            && parts[i].chars().all(|c| c.is_ascii_digit())
            && is_digits(parts[i - 1], 4)
            && is_digits(parts[i - 2], 8)
    });
    if has_index {
        parts.truncate(parts.len() - 3);
    } else if last.filter(|&i| i >= 2).map_or(false, |i| {
        is_digits(parts[i], 4) && is_digits(parts[i - 1], 8)
    }) {
        parts.truncate(parts.len() - 2);
    }
    let name = parts.join("_");
    if name.trim().is_empty() {
        "app".to_string()
    } else {
        name
    }
}
