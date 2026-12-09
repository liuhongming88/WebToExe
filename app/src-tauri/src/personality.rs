//! 人格文件化（对照 OpenClaw SOUL.md / USER.md）：人格由本地纯文本文件决定，改写文件即改人格。
//!
//! 落地位置：`%APPDATA%/WebToExeLhm/personality/<role_id>.md`
//!   - 每个角色 id（岗位 req_advisor/coder/fixer/reviewer、专家 id、协作成员 id）对应一个 `.md`。
//!   - 文件是纯文本，可在系统里直接改写；也可以把文件拷进拷出。
//!
//! 注入语义：**文件优先、配置兜底**。
//!   - [`resolve_persona`]：先看人格文件，有内容就用文件内容；没有文件/文件为空才用调用方
//!     配置的 persona（岗位人设 / 专家人设）。用户改文件即可覆盖任何面板配置的人格。
//!   - 文件缺失或损坏**绝不阻断**注入：人格注入是增强，记忆/人设缺失不能影响主脑。
//!
//! 与 `memory.rs`（记忆文件）同款建模：`app_data_root` 下开子目录、按 id 落地、损坏当空。

use crate::error::AppError;
use serde::Serialize;
use std::path::PathBuf;

/// 人格文件扩展名（Markdown，但内容当作纯文本；用户写什么就是什么）。
const EXT: &str = "md";

/// 人格文件目录：`%APPDATA%/WebToExeLhm/personality`。
fn personality_dir() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("personality")
}

/// 单个人格文件的完整路径。
fn personality_file(role_id: &str) -> PathBuf {
    personality_dir().join(format!("{}.{}", sanitize_id(role_id), EXT))
}

/// 角色 id 清洗：只保留文件名字符，防路径穿越（`../`、`\`、空串都进不了路径）。
fn sanitize_id(role_id: &str) -> String {
    let mut out = String::new();
    let mut has_valid = false;
    for c in role_id.trim().chars() {
        if c.is_alphanumeric() || c == '_' || c == '-' || c == '.' {
            out.push(c);
            has_valid = true;
        } else {
            out.push('_');
        }
    }
    // 原始串里没有任何合法字符（如 `///`）→ 归 default，避免出现 `___` 这类无意义文件名
    if !has_valid {
        out.clear();
        out.push_str("default");
    }
    out
}

/// 读取人格文件：文件不存在 / 读失败 / 全空白 → None（兜底配置）。
fn load_file(role_id: &str) -> Option<String> {
    let raw = std::fs::read_to_string(personality_file(role_id)).ok()?;
    let t = raw.trim().to_string();
    if t.is_empty() {
        None
    } else {
        Some(t)
    }
}

/// 纯选择逻辑：文件有内容 → 用文件；文件缺失或全空白 → 用配置（可为空串）。
///
/// 独立成纯函数（不触盘）供单测直接喂样本，断言「文件优先、配置兜底」语义。
/// 与 [`load_file`] 的「全空白 → None」双保险：直接喂空串也按「无文件」处理。
fn choose(file: Option<String>, config: Option<&str>) -> String {
    if let Some(f) = file {
        let t = f.trim().to_string();
        if !t.is_empty() {
            return t;
        }
    }
    config.unwrap_or("").to_string()
}

/// 核心：文件优先、配置兜底。返回注入用的最终 persona（可为空串 = 不注入）。
pub fn resolve_persona(role_id: &str, config: Option<&str>) -> String {
    choose(load_file(role_id), config)
}

/// 人格文件列表项。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalityFile {
    /// 角色 id（文件名去掉扩展名）
    pub role_id: String,
    /// 展示名（同 role_id；前端可显示为 `<role_id>.md`）
    pub name: String,
    /// 内容长度（字符数，供列表页显示大小）
    pub chars: usize,
}

/// personality_list() -> Vec<PersonalityFile>：列出人格文件（按文件名排序）。
#[tauri::command]
pub async fn personality_list() -> Result<Vec<PersonalityFile>, AppError> {
    let dir = personality_dir();
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Ok(out); // 目录不存在 = 还没有任何人格文件
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some(EXT) {
            continue;
        }
        let role_id = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        if role_id.is_empty() {
            continue;
        }
        let chars = std::fs::read_to_string(&path).map(|s| s.trim().chars().count()).unwrap_or(0);
        out.push(PersonalityFile { role_id: role_id.clone(), name: role_id, chars });
    }
    out.sort_by(|a, b| a.role_id.cmp(&b.role_id));
    Ok(out)
}

/// personality_load(role_id) -> Option<String>：读取单个人格文件全文。
#[tauri::command]
pub async fn personality_load(role_id: String) -> Result<Option<String>, AppError> {
    Ok(load_file(&role_id))
}

/// personality_save(role_id, content)：写/覆盖人格文件（纯文本）。content 可空串 = 清空文件。
#[tauri::command]
pub async fn personality_save(role_id: String, content: String) -> Result<(), AppError> {
    let dir = personality_dir();
    std::fs::create_dir_all(&dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(personality_file(&role_id), content)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))
}

/// personality_delete(role_id)：删除人格文件；不存在视为成功（幂等）。
#[tauri::command]
pub async fn personality_delete(role_id: String) -> Result<(), AppError> {
    let path = personality_file(&role_id);
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    Ok(())
}

/// personality_resolve(role_id, config)：注入点统一入口——文件优先、配置兜底。
#[tauri::command]
pub async fn personality_resolve(role_id: String, config: Option<String>) -> Result<String, AppError> {
    Ok(resolve_persona(&role_id, config.as_deref()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_id_blocks_path_traversal() {
        // 目录穿越字符一律替换成下划线，且不会产生空 id
        assert_eq!(sanitize_id("../etc/passwd"), ".._etc_passwd");
        assert_eq!(sanitize_id("a\\b"), "a_b");
        assert_eq!(sanitize_id(".."), "..");
        // 全非法字符 → default
        assert_eq!(sanitize_id("///"), "default");
        // 正常 id 原样保留
        assert_eq!(sanitize_id("req_advisor"), "req_advisor");
    }

    #[test]
    fn choose_prefers_file_over_config() {
        // 文件有内容 → 用文件（即使配置也有值）
        assert_eq!(
            choose(Some("文件人格".into()), Some("配置人格")),
            "文件人格"
        );
        // 文件为空 → 用配置
        assert_eq!(choose(Some("".into()), Some("配置人格")), "配置人格");
        // 文件不存在（None）→ 用配置
        assert_eq!(choose(None, Some("配置人格")), "配置人格");
        // 文件与配置都为空 → 空串（不注入）
        assert_eq!(choose(None, None), "");
        assert_eq!(choose(Some("".into()), None), "");
    }

    #[test]
    fn personality_file_uses_sanitized_id() {
        // 路径永远落在 personality 目录下、以 .md 结尾，且不含原始非法字符
        let p = personality_file("req_advisor");
        assert_eq!(p.extension().and_then(|e| e.to_str()), Some("md"));
        assert!(p.to_string_lossy().ends_with("req_advisor.md"));
        let p2 = personality_file("../x");
        assert!(p2.to_string_lossy().ends_with(".._x.md"));
    }
}
