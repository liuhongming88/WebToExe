//! 构建执行层：C++17 / Python / H5 套壳 APK / Windows Web 桌面应用流水线。

pub mod apk;
pub mod apk_sign;
pub mod audit;
pub mod cpp17;
pub mod dep_fetch;
pub mod local_patch;
pub mod python;
pub mod smoke;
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
    // 最高优先：`.wte/meta.json` 的 `product`（用户本轮点名要求的产物名）。
    // 场景：需求说「用 g++ 编译出 snake.exe」，物理产物就该是 snake.exe；
    // 展示名仍走 title（中文「贪吃蛇」）——物理名与展示名解耦，各自服务各自的用途。
    if let Some(p) = read_meta_field(root, "product") {
        if let Some(clean) = sanitize_file_name(&p) {
            return clean;
        }
    }
    // 次优先：`productTitle`（本轮需求的中文展示名，如「番茄钟」）。
    // 真机 11-20：番茄钟产物被命名成上一轮的 `3d迷宫游戏.exe`，因为旧逻辑只读建项目时
    // 写下的 title。productTitle 由每轮需求刷新，必须排在历史 title 之前。
    if let Some(cn) = read_meta_field(root, "productTitle") {
        if let Some(clean) = sanitize_file_name(&cn) {
            return clean;
        }
    }
    // 兜底：`.wte/meta.json` 的 title 字段（建项目时的中文名），剥离自动时间戳后缀后作产物名
    if let Some(title) = read_meta_title(root) {
        let stripped = strip_title_timestamp(&title);
        if let Some(clean) = sanitize_file_name(&stripped) {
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

/// 读 `<root>/.wte/meta.json` 的指定字符串字段（trim 后返回；空串视为不存在）。
pub fn read_meta_field(root: &std::path::Path, key: &str) -> Option<String> {
    let meta = root.join(".wte").join("meta.json");
    let text = std::fs::read_to_string(meta).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    let val = v.get(key)?.as_str()?.trim().to_string();
    if val.is_empty() {
        None
    } else {
        Some(val)
    }
}

/// 读 `<root>/.wte/meta.json` 的 title 字段（中文需求名，即「展示名」）。
///
/// 用途：产物列表的 display_name —— 物理文件叫 snake.exe，列表里显示「贪吃蛇」。
pub fn meta_display_name(root: &std::path::Path) -> Option<String> {
    // 优先本轮需求的中文名（productTitle，「贪吃蛇」），它和 product（snake）是配对的；
    // 没有时回退休建项目时的 title（「深色数据大屏」这类旧名字是错位的）。
    if let Some(cn) = read_meta_field(root, "productTitle") {
        if let Some(clean) = sanitize_file_name(&cn) {
            return Some(clean);
        }
    }
    let raw = read_meta_field(root, "title")?;
    let stripped = strip_title_timestamp(&raw);
    let clean = sanitize_file_name(&stripped)?;
    Some(clean)
}

/// 读 `<root>/.wte/meta.json` 的 title 字段（中文需求名）。
/// 无文件/解析失败/title 为空返回 None，调用方回退物理目录名逻辑。
fn read_meta_title(root: &std::path::Path) -> Option<String> {
    let meta = root.join(".wte").join("meta.json");
    let text = std::fs::read_to_string(meta).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    v.get("title")?.as_str().map(|s| s.trim().to_string())
}

/// 剥离需求标题末尾的自动时间戳后缀 `_YYYYMMDD_HHMM`（或 `_YYYYMMDD_HHMMSS`）。
///
/// 用户输入「数字大屏看板」落盘成 title「数字大屏看板_20261112_1544」（自动追加建项目时间），
/// 产物名应只反映需求本身——「数字看板/打地鼠游戏」，而非带英文数字尾缀。
/// 无匹配（如「贪吃蛇」「验收测试小游戏」）原样返回，绝不误伤。
fn strip_title_timestamp(raw: &str) -> String {
    let parts: Vec<&str> = raw.split('_').collect();
    if parts.len() < 2 {
        return raw.to_string();
    }
    let last = parts[parts.len() - 1];
    let is_time = (last.len() == 4 || last.len() == 6)
        && last.chars().all(|c| c.is_ascii_digit());
    if !is_time {
        return raw.to_string();
    }
    let prev = parts[parts.len() - 2];
    let is_date = prev.len() == 8 && prev.chars().all(|c| c.is_ascii_digit());
    if !is_date {
        return raw.to_string();
    }
    parts[..parts.len() - 2].join("_")
}

/// 清洗为 Windows 合法文件名：剔除路径分隔/非法字符（\/:*?"<>| 及 NUL）、
/// 首尾空格与点；剥离已知产物扩展名（.exe / .dll / .apk / .bin）防止
/// 用户把「snake.exe」整个塞进 product 字段后得到 snake.exe.exe。
/// 结果为空（或超长）返回 None。上限 120 字符防极端标题撑爆文件名。
pub fn sanitize_file_name(raw: &str) -> Option<String> {
    // 先剥已知产物扩展名（大小写不敏感）
    const KNOWN_EXT: &[&str] = &[".exe", ".dll", ".apk", ".bin"];
    let mut s = raw.trim().to_string();
    let lower = s.to_ascii_lowercase();
    for ext in KNOWN_EXT {
        if lower.ends_with(ext) {
            s.truncate(s.len() - ext.len());
            break;
        }
    }
    let cleaned: String = s
        .chars()
        .filter(|c| !matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'))
        .collect();
    let trimmed = cleaned.trim().trim_end_matches('.').trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut out: String = trimmed.chars().take(120).collect();
    // 截断后若以点/空格结尾，再清理一次
    out = out.trim_end_matches(['.', ' ']).to_string();
    if out.is_empty() {
        None
    } else {
        Some(out)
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

    /// 需求点名产物名（meta.product）优先级最高：
    /// 物理名 snake.exe，列表展示名仍是 title（贪吃蛇）——两者解耦。
    #[test]
    fn product_name_prefers_meta_product() {
        let root = tmp_root();
        write_meta(&root, "贪吃蛇");
        std::fs::write(
            root.join(".wte").join("meta.json"),
            r#"{"title":"贪吃蛇","product":"snake"}"#,
        )
        .unwrap();
        assert_eq!(product_name(&root), "snake");
        assert_eq!(meta_display_name(&root).as_deref(), Some("贪吃蛇"));
        std::fs::remove_dir_all(&root).ok();
    }

    /// 需求标题带自动时间戳后缀（数字看板_20261112_1544）→ 剥离，产物名=需求本身
    #[test]
    fn product_name_strips_title_timestamp() {        let root = tmp_root();
        write_meta(&root, "数字看板_20261112_1544");
        assert_eq!(product_name(&root), "数字看板");
        std::fs::remove_dir_all(&root).ok();
    }

    /// 需求标题带 _YYYYMMDD_HHMMSS 后缀 → 剥离
    #[test]
    fn product_name_strips_title_timestamp_seconds() {
        let root = tmp_root();
        write_meta(&root, "打地鼠游戏_20261112_210843");
        assert_eq!(product_name(&root), "打地鼠游戏");
        std::fs::remove_dir_all(&root).ok();
    }

    /// 无时间戳尾缀（贪吃蛇）→ 原样，绝不误伤
    #[test]
    fn product_name_keeps_title_without_timestamp() {
        let root = tmp_root();
        write_meta(&root, "贪吃蛇");
        assert_eq!(product_name(&root), "贪吃蛇");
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
