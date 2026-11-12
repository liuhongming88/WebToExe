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

/// 产物名：优先取项目 `.wte/meta.json` 的 title（中文需求名，如「植物大战僵尸」），
/// 让产物文件/列表直接显示用户看得懂的中文名；无 meta 或 title 为空时回退到
/// 物理目录名逻辑（去掉自动建项目追加的时间戳后缀）。
///
/// 物理目录名（proj_{秒}）是纯英文的，但用户要的是需求里的中文名——meta.title
/// 落盘时已记录原始需求标题，这里读回来作为产物名，避免产物列表全是 proj_xxx。
pub fn product_name(root: &std::path::Path) -> String {
    // 优先：`.wte/meta.json` 的 title 字段（中文需求名），清洗非法字符后作产物名
    if let Some(title) = read_meta_title(root) {
        if let Some(clean) = sanitize_file_name(&title) {
            return clean;
        }
    }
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

/// 读 `<root>/.wte/meta.json` 的 title 字段（中文需求名）。
/// 无文件/解析失败/title 为空返回 None，调用方回退物理目录名逻辑。
fn read_meta_title(root: &std::path::Path) -> Option<String> {
    let meta = root.join(".wte").join("meta.json");
    let text = std::fs::read_to_string(meta).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    v.get("title")?.as_str().map(|s| s.trim().to_string())
}

/// 清洗为 Windows 合法文件名：剔除路径分隔/非法字符（\/:*?"<>| 及 NUL）、
/// 首尾空格与点；结果为空（或超长）返回 None。上限 120 字符防极端标题撑爆文件名。
fn sanitize_file_name(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| !matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'))
        .collect();
    let trimmed = cleaned.trim().trim_end_matches('.').trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut s: String = trimmed.chars().take(120).collect();
    // 截断后若以点/空格结尾，再清理一次
    s = s.trim_end_matches(['.', ' ']).to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// 临时目录：<temp>/wte_prod_name_test_<pid>_<nanos>
    fn tmp_root() -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "wte_prod_name_test_{}_{}",
            std::process::id(),
            nanos
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_meta(root: &std::path::Path, title: &str) {
        std::fs::create_dir_all(root.join(".wte")).unwrap();
        let json = format!(r#"{{"projectId":"t","name":"{title}","title":"{title}","dir":"proj_1","template":"cpp","version":"v0.1.0","createdAt":0,"entryFile":"main.cpp","root":""}}"#);
        std::fs::write(root.join(".wte").join("meta.json"), json).unwrap();
    }

    /// 中文需求名 → 产物名取 meta.title（用户能看懂的「植物大战僵尸」）
    #[test]
    fn product_name_reads_meta_title() {
        let root = tmp_root();
        write_meta(&root, "植物大战僵尸");
        assert_eq!(product_name(&root), "植物大战僵尸");
        std::fs::remove_dir_all(&root).ok();
    }

    /// 无 meta.json → 回退物理目录名（proj_xxx 纯英文）
    #[test]
    fn product_name_falls_back_without_meta() {
        let root = tmp_root();
        // 目录名 proj_123456：旧时间戳截断不适用，应原样返回
        assert_eq!(product_name(&root), root.file_name().unwrap().to_string_lossy());
        std::fs::remove_dir_all(&root).ok();
    }

    /// title 含 Windows 非法字符 → 清洗后作产物名
    #[test]
    fn product_name_sanitizes_illegal_chars() {
        let root = tmp_root();
        write_meta(&root, "植物:大战/僵尸?");
        assert_eq!(product_name(&root), "植物大战僵尸");
        std::fs::remove_dir_all(&root).ok();
    }

    /// 空/纯非法字符 title → 回退物理目录名
    #[test]
    fn product_name_falls_back_on_blank_title() {
        let root = tmp_root();
        write_meta(&root, "  ");
        assert_eq!(product_name(&root), root.file_name().unwrap().to_string_lossy());
        std::fs::remove_dir_all(&root).ok();
    }
}
