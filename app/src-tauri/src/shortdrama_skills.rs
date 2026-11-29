//! 短剧 / 漫剧技能包（移植 zenstory-ai/drama-skills，MIT，12 技能）。
//!
//! 定位：**知识层**，不是编排层。覆盖「小说拆解 → 改编方案 → 分集剧本 → 审稿 →
//! 视觉资产 → 分镜 → 图/视频提示词 → 剪辑」全链路，由 `shortdrama_router` 按任务阶段路由。
//! 提示词知识喂给模型，真正的图/视频生成仍走平台现有 Seedance / 剪映 connector。
//!
//! 落盘约定（与 gamedev 一致，不进主脑常驻清单，避免污染每轮常驻 prompt）：
//! - 包体目录 `%APPDATA%\WebToExeLhm\skills\shortdrama\<id>\SKILL.md`
//! - 需要全文时走 `read_skill` / `load_tool`（skills.rs 对 `shortdrama/` 命名空间有回退）
//!
//! 注：上游 drama-skills 每个技能还带 references/（138 个深度知识文档，约 1.7MB）。
//! 平台 read_skill 当前只读单文件 SKILL.md，references 暂未打包；
//! SKILL.md 的「轻量 / 草稿模式」不依赖 references 即可独立工作，正式项目模式再补。

use std::path::{Path, PathBuf};

/// 技能包版本：换新版技能包（上游更新）时 +1，启动会把旧包整包覆盖。
pub const PACK_VERSION: u32 = 1;

/// 路由技能 id（内置散装技能，正文在 skills.rs 的 SHORTDRAMA_ROUTER_MD）。
pub const ROUTER_ID: &str = "shortdrama_router";

/// 包体根目录：`%APPDATA%\WebToExeLhm\skills\shortdrama`。
pub fn pack_dir() -> PathBuf {
    crate::skills::skills_dir().join("shortdrama")
}

/// 全部技能：(id, SKILL.md 全文)。编译期 include_str，安装包即自带，不依赖额外磁盘资源。
pub fn skills() -> [(&'static str, &'static str); 12] {
    [
        ("short-drama", include_str!("../resources/shortdrama/short-drama/SKILL.md")),
        ("short-drama-assets", include_str!("../resources/shortdrama/short-drama-assets/SKILL.md")),
        ("short-drama-breakdown", include_str!("../resources/shortdrama/short-drama-breakdown/SKILL.md")),
        ("short-drama-develop", include_str!("../resources/shortdrama/short-drama-develop/SKILL.md")),
        ("short-drama-edit", include_str!("../resources/shortdrama/short-drama-edit/SKILL.md")),
        ("short-drama-image-prompts", include_str!("../resources/shortdrama/short-drama-image-prompts/SKILL.md")),
        ("short-drama-novel-analyze", include_str!("../resources/shortdrama/short-drama-novel-analyze/SKILL.md")),
        ("short-drama-produce", include_str!("../resources/shortdrama/short-drama-produce/SKILL.md")),
        ("short-drama-review", include_str!("../resources/shortdrama/short-drama-review/SKILL.md")),
        ("short-drama-storyboard", include_str!("../resources/shortdrama/short-drama-storyboard/SKILL.md")),
        ("short-drama-video-prompts", include_str!("../resources/shortdrama/short-drama-video-prompts/SKILL.md")),
        ("short-drama-write", include_str!("../resources/shortdrama/short-drama-write/SKILL.md")),
    ]
}

/// 是否是本包技能 id（供 read_skill / load_tool 放宽读取上限与命名空间回退）。
pub fn is_pack_id(id: &str) -> bool {
    let id = id.trim();
    id != ROUTER_ID && skills().iter().any(|(k, _)| *k == id)
}

/// 把技能包释放到指定目录（可注入 root，便于单测；不碰真实 APPDATA）。
/// 返回本次写入的文件数；版本未变且文件齐全时返回 0（不动磁盘）。
pub fn ensure_in(root: &Path) -> Result<usize, String> {
    std::fs::create_dir_all(root).map_err(|e| format!("创建短剧技能包目录失败：{e}"))?;
    let stamp = root.join(".pack-version");
    let current = std::fs::read_to_string(&stamp).unwrap_or_default();
    let fresh = current.trim() == PACK_VERSION.to_string();
    let mut written = 0usize;
    for (id, body) in skills() {
        let dir = root.join(id);
        let path = dir.join("SKILL.md");
        let stale = !fresh || !path.is_file();
        if !stale {
            continue;
        }
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建技能目录失败：{e}"))?;
        std::fs::write(&path, body).map_err(|e| format!("写入短剧技能失败（{id}）：{e}"))?;
        written += 1;
    }
    if written > 0 {
        let _ = std::fs::write(&stamp, PACK_VERSION.to_string());
    }
    Ok(written)
}

/// 启动时调用：确保短剧技能包就绪。失败只打印，绝不阻断启动。
pub fn ensure_shortdrama_skills() -> Result<PathBuf, String> {
    let dir = pack_dir();
    let written = ensure_in(&dir)?;
    if written > 0 {
        println!("[WebToExeLhm] 短剧技能包就绪：{} 个（v{PACK_VERSION}）", written);
    }
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("wte_sd_{}_{}", std::process::id(), name))
    }

    #[test]
    fn pack_has_full_pipeline() {
        let all = skills();
        assert_eq!(all.len(), 12);
        for id in [
            "short-drama",
            "short-drama-novel-analyze",
            "short-drama-develop",
            "short-drama-write",
            "short-drama-review",
            "short-drama-assets",
            "short-drama-storyboard",
            "short-drama-image-prompts",
            "short-drama-video-prompts",
            "short-drama-produce",
            "short-drama-edit",
            "short-drama-breakdown",
        ] {
            assert!(all.iter().any(|(k, _)| *k == id), "技能包缺少 {id}");
        }
    }

    #[test]
    fn every_skill_has_frontmatter_and_body() {
        for (id, body) in skills() {
            assert!(body.starts_with("---"), "{id} 缺少 frontmatter");
            assert!(body.contains("name:"), "{id} frontmatter 缺少 name");
            assert!(body.len() > 800, "{id} 正文过短，疑似截断");
        }
    }

    #[test]
    fn ensure_writes_then_skips() {
        let root = tmp("ensure");
        let _ = std::fs::remove_dir_all(&root);
        let first = ensure_in(&root).unwrap();
        assert_eq!(first, 12, "首轮应写入全部技能，实际 {first}");
        assert!(root.join("short-drama-storyboard").join("SKILL.md").is_file());
        let second = ensure_in(&root).unwrap();
        assert_eq!(second, 0, "版本未变且文件齐全时不应重复写盘");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn is_pack_id_separates_router_and_unknown() {
        assert!(is_pack_id("short-drama-storyboard"));
        assert!(!is_pack_id(ROUTER_ID));
        assert!(!is_pack_id("cpp_console"));
        assert!(!is_pack_id("../../etc/passwd"));
    }
}
