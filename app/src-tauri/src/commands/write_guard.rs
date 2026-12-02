//! 命门文件写入守卫（A 级保护）：
//!
//! L6 真机测试事故：开发者模式的智能体直接把项目入口 `src/main.cpp` 整份覆盖，
//! 只留一个 `main.cpp.bak`，用户完全无感知。这里在落盘层加一道硬校验：
//!
//! 1. 凡是「命门文件」（入口源码 / 入口页面 / 清单）：`src/main.*`、`src/index.html`、
//!    根 `index.html`、`package.json`、`Cargo.toml`、`src-tauri/tauri.conf.json`；
//! 2. 目标文件**已存在**（= 覆盖，不是首次生成）时，调用方必须声明「本轮已经读过它」
//!    （`read_file` 成功后由前端记账并随写入参数传下来）；
//! 3. 没读过 → 直接拒绝落盘，返回结构化错误 `GUARDED_NEEDS_READ`，让模型先 read_file；
//! 4. 读过 → 允许写入，但必须先落一份 `<文件名>.bak`（同日备份，用户可回退）。
//!
//! 这一层不依赖前端自律：前端漏传 readPaths 时一律按「没读过」拦下，宁可误拦也不静默覆盖。

use std::collections::HashSet;

/// 是否为命门文件（相对项目根的路径，统一用 `/` 分隔、不带 `./` 前缀）
pub fn is_guard_file(rel: &str) -> bool {
    let rel = normalize_rel(rel);
    // 入口源码：src/main.cpp / src/main.c / src/main.py / src/main.ts …
    if let Some(rest) = rel.strip_prefix("src/main.") {
        let ext = rest.rsplit('.').next().unwrap_or(rest);
        // 允许「main.xxx」这种入口命名，但排除 main.cpp.bak 这类备份文件
        return !ext.contains("bak") && !rest.contains('.');
    }
    matches!(
        rel.as_str(),
        "src/index.html"
            | "index.html"
            | "package.json"
            | "Cargo.toml"
            | "src-tauri/Cargo.toml"
            | "src-tauri/tauri.conf.json"
            | "vite.config.ts"
            | "vite.config.js"
    )
}

/// 归一化：去 `./`、反斜杠转 `/`、去首尾空白
fn normalize_rel(rel: &str) -> String {
    rel.trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_start_matches('/')
        .to_string()
}

/// 本轮已读文件集合（前端传来的 readPaths）
pub fn read_set(paths: Option<&Vec<String>>) -> HashSet<String> {
    paths
        .map(|v| v.iter().map(|p| normalize_rel(p)).collect())
        .unwrap_or_default()
}

/// 覆盖前的守卫判定结果
pub enum GuardVerdict {
    /// 非命门文件，或目标尚不存在（首次生成）：放行
    Pass,
    /// 命门文件被覆盖且本轮已读：放行，但调用方必须先备份，并打一条醒目警告
    AllowedWithBackup,
    /// 命门文件被覆盖但本轮没读：拦下，要求先 read_file
    NeedsRead,
}

pub fn judge(rel: &str, existed: bool, reads: &HashSet<String>) -> GuardVerdict {
    if !existed || !is_guard_file(rel) {
        return GuardVerdict::Pass;
    }
    if reads.contains(&normalize_rel(rel)) {
        GuardVerdict::AllowedWithBackup
    } else {
        GuardVerdict::NeedsRead
    }
}

/// 被拦截时的统一错误文案（模型可直接读懂该怎么做）
pub fn needs_read_message(rel: &str) -> String {
    format!(
        "[GUARD] 拒绝写入：{rel} 是命门文件（项目入口/清单），覆盖前必须先 read_file 确认现状。\
         请先 read_file 读取 {rel} 再重试写入；本次未落盘，磁盘内容保持原样。"
    )
}

/// 放行但已覆盖时打的警告（走 stderr，前端另有一行红字进终端）
pub fn overwritten_warning(rel: &str, backup: &str) -> String {
    format!("[GUARD] 覆盖命门文件 {rel} 已放行（本轮已 read_file 确认），原文件已备份：{backup}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(items: &[&str]) -> HashSet<String> {
        items.iter().map(|s| normalize_rel(s)).collect()
    }

    #[test]
    fn recognises_entry_and_manifest_files() {
        for p in [
            "src/main.cpp",
            "src/main.c",
            "src/main.py",
            "./src/main.cpp",
            "src\\main.cpp",
            "src/index.html",
            "index.html",
            "package.json",
            "Cargo.toml",
            "src-tauri/tauri.conf.json",
        ] {
            assert!(is_guard_file(p), "{p} 应判为命门文件");
        }
        for p in [
            "src/main.cpp.bak",
            "src/utils.cpp",
            "src/snake.cpp",
            "docs/package.json.md",
            "src/index.html.bak",
        ] {
            assert!(!is_guard_file(p), "{p} 不应判为命门文件");
        }
    }

    #[test]
    fn first_time_write_passes_but_overwrite_needs_read() {
        let none = set(&[]);
        assert!(matches!(
            judge("src/main.cpp", false, &none),
            GuardVerdict::Pass
        ));
        assert!(matches!(
            judge("src/main.cpp", true, &none),
            GuardVerdict::NeedsRead
        ));
        assert!(matches!(
            judge("src/main.cpp", true, &set(&["src/main.cpp"])),
            GuardVerdict::AllowedWithBackup
        ));
        // 非命门文件覆盖不拦
        assert!(matches!(
            judge("src/utils.cpp", true, &none),
            GuardVerdict::Pass
        ));
    }

    #[test]
    fn read_set_normalises_paths() {
        let s = set(&["./src\\main.cpp"]);
        assert!(s.contains("src/main.cpp"));
        assert!(matches!(
            judge("src/main.cpp", true, &s),
            GuardVerdict::AllowedWithBackup
        ));
    }
}
