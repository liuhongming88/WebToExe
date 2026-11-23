//! Skill 天梯热榜 · 一键译中文（L7 工具生态 · 环境反馈接入）
//!
//! 数据源（GitHub / Gitee / SkillsMP 三源）的技能名与描述多为英文，中文用户读着费劲。
//! 本命令把榜单条目一次性交给免 Key 免费池批量翻译成简体中文，返回 `[{key,name,desc}]`；
//! 任何失败（模型不可达 / 格式异常 / 超时）**原样回退**英文——翻译是增强，绝不让它
//! 阻塞或破坏榜单展示（宁可保持英文，也不给用户看半截中文）。
//!
//! 走 `brain::chat_free_pool_with_timeout`：复用 CHAT_GATE 闸门 + 额度账本 reserve 铁律，
//! 不会因为连点「译中文」把免费池打爆或撞 429。

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::error::AppError;

/// 一条待翻译/已翻译的榜单条目（key 唯一标识：`{source}:{owner}/{repo}`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransPair {
    pub key: String,
    pub name: String,
    pub desc: String,
}

/// 批量翻译（一次 IPC、一次免费池请求）。失败回退原文。
#[tauri::command]
pub async fn skill_translate(items: Vec<TransPair>) -> Result<Vec<TransPair>, AppError> {
    if items.is_empty() {
        return Ok(items);
    }
    let system = "你是中英技术翻译助手，只做翻译，不解释、不评论、不省略。\
                  把输入的英文技能名与描述翻译成地道简体中文，保持原字段结构。";
    // 让模型一次处理全部条目：省请求、省时间；JSON 结构让解析可靠。
    let user = serde_json::to_string(&items).unwrap_or_default();
    match crate::brain::chat_free_pool_with_timeout(system, &user, 4096, 15_000).await {
        Ok(raw) => Ok(parse_translated(&raw, items)),
        // 失败/超时：原样回退，前端保持英文，绝不阻塞榜单
        Err(_) => Ok(items),
    }
}

/// 从模型返回文本里宽松提取 JSON 数组并按 key 合并回原始顺序。
/// 任何形状不符都回退原文（翻译是增强，不破坏展示）。
fn parse_translated(raw: &str, orig: Vec<TransPair>) -> Vec<TransPair> {
    let Some(slice) = json_array_slice(raw) else {
        return orig;
    };
    let Ok(list) = serde_json::from_str::<Vec<TransPair>>(slice) else {
        return orig;
    };
    let mut map: HashMap<String, TransPair> =
        list.into_iter().map(|t| (t.key.clone(), t)).collect();
    orig.into_iter()
        .map(|o| map.remove(&o.key).unwrap_or(o))
        .collect()
}

/// 截取第一个 `[` 到最后一个 `]` 之间的子串（容忍模型在 JSON 前后夹带解释文字）。
fn json_array_slice(s: &str) -> Option<&str> {
    let start = s.find('[')?;
    let end = s.rfind(']')?;
    if end <= start {
        return None;
    }
    Some(&s[start..=end])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(key: &str, name: &str, desc: &str) -> TransPair {
        TransPair {
            key: key.into(),
            name: name.into(),
            desc: desc.into(),
        }
    }

    #[test]
    fn parses_clean_json_array() {
        let raw = r#"[{"key":"gh:a/b","name":"代码图谱","desc":"分析依赖"}]"#;
        let out = parse_translated(raw, vec![item("gh:a/b", "CodeGraph", "analyze deps")]);
        assert_eq!(out[0].name, "代码图谱");
        assert_eq!(out[0].desc, "分析依赖");
    }

    #[test]
    fn tolerates_model_padding_text() {
        // 模型在 JSON 前后夹了说明文字，也要能取出来
        let raw = "好的，翻译如下：\n[{\"key\":\"gh:a/b\",\"name\":\"代码图谱\",\"desc\":\"分析依赖\"}]\n希望有帮助";
        let out = parse_translated(raw, vec![item("gh:a/b", "CodeGraph", "analyze deps")]);
        assert_eq!(out[0].name, "代码图谱");
    }

    #[test]
    fn unknown_key_falls_back_to_original() {
        let raw = r#"[{"key":"gh:zzz/yyy","name":"无关","desc":"无关"}]"#;
        let out = parse_translated(raw, vec![item("gh:a/b", "CodeGraph", "analyze deps")]);
        assert_eq!(out[0].name, "CodeGraph", "key 不匹配必须保留原文");
    }

    #[test]
    fn garbage_returns_original() {
        let raw = "抱歉，我无法翻译";
        let out = parse_translated(raw, vec![item("gh:a/b", "CodeGraph", "analyze deps")]);
        assert_eq!(out[0].name, "CodeGraph");
        assert_eq!(out[0].desc, "analyze deps");
    }

    #[test]
    fn missing_fields_in_json_are_tolerated() {
        // 模型漏了 desc 字段 → 该项保留原文（serde 缺字段报错 → 整体回退，安全）
        let raw = r#"[{"key":"gh:a/b","name":"代码图谱"}]"#;
        let out = parse_translated(raw, vec![item("gh:a/b", "CodeGraph", "analyze deps")]);
        assert_eq!(out[0].name, "CodeGraph");
    }
}
