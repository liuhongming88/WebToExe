//! skill_brain.rs —— 技能大脑的「子技能仓库」目录（V9.6）
//!
//! 定位：内置技能库（`skills/<id>.md`，40 个）之外的**子技能仓库**——这些技能
//! 刻意**不占主脑每轮常驻 prompt**（见 gamedev_skills.rs 的取舍），所以需要按需
//! 搜索。本模块只负责**列目录 + 解析 frontmatter**（打分在 TS 侧统一做，避免
//! Rust/TS 双份评分逻辑漂移），供前端 `skillBrain` store 把三个仓库（内置技能库 /
//! 子技能仓库 / 社区插件市场）合并排序。
//!
//! 扫描范围（本机随包，不联网）：
//! - `skills/gamedev/<id>/SKILL.md`：80 个游戏引擎/学科知识技能
//! - `skills/eng/<id>/SKILL.md`：11 个工程纪律知识技能
//! - `skills/shortdrama/<id>/SKILL.md`：短剧/漫剧功能技能（**预留**：当前无释放包、
//!   `resources/shortdrama` 不存在、无 `ensure_shortdrama_skills`，扫描为空；`read_skill`
//!   已有该命名空间回退，未来包落地即被大脑自动纳入，无需改本文件）

use std::path::Path;

use serde::Serialize;

use crate::skills::{parse_skill_frontmatter_meta, skills_dir};

/// 子技能仓库目录名（顶层目录没有 SKILL.md/manifest.json，get_skills() 不扫它们）。
pub const SUB_REPOS: [&str; 3] = ["gamedev", "eng", "shortdrama"];

/// 单个子技能的目录元数据（只列目录，不读全文；全文由 `read_skill` 按 id 精确读取）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SubSkillMeta {
    pub id: String,
    pub repo: String,
    pub title: String,
    pub description: String,
}

/// 列一个仓库下的全部子技能目录元数据。
fn scan_repo(root: &Path, repo: &str) -> Vec<SubSkillMeta> {
    let dir = root.join(repo);
    let Ok(rd) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in rd.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let id = entry.file_name().to_string_lossy().to_string();
        if id.is_empty() || id.starts_with('.') {
            continue;
        }
        let skill_md = path.join("SKILL.md");
        let Ok(body) = std::fs::read_to_string(&skill_md) else {
            continue;
        };
        let fm = parse_skill_frontmatter_meta(&body);
        out.push(SubSkillMeta {
            title: if !fm.display_name.is_empty() {
                fm.display_name
            } else if !fm.name.is_empty() {
                fm.name
            } else {
                id.clone()
            },
            id,
            repo: repo.to_string(),
            description: fm.description,
        });
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

/// 【技能大脑】列子技能仓库目录元数据（默认 gamedev + eng + shortdrama）。
#[tauri::command]
pub fn skill_brain_catalog(repos: Option<Vec<String>>) -> Result<Vec<SubSkillMeta>, crate::error::AppError> {
    let wanted: Vec<String> = repos
        .unwrap_or_else(|| SUB_REPOS.iter().map(|s| s.to_string()).collect())
        .into_iter()
        .filter(|r| SUB_REPOS.contains(&r.as_str()))
        .collect();
    let root = skills_dir();
    let mut out = Vec::new();
    for repo in wanted {
        out.extend(scan_repo(&root, &repo));
    }
    Ok(out)
}

/// 供单测注入临时根目录的纯函数。
#[cfg(test)]
fn scan_repo_in(root: &Path, repo: &str) -> Vec<SubSkillMeta> {
    scan_repo(root, repo)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_dir_returns_empty() {
        let dir = std::env::temp_dir().join(format!("wte-sb-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("gamedev")).unwrap();
        assert!(scan_repo_in(&dir, "gamedev").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_frontmatter_title_and_description() {
        let dir = std::env::temp_dir().join(format!("wte-sb-test2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let skill = dir.join("gamedev").join("godot-2d-movement");
        std::fs::create_dir_all(&skill).unwrap();
        std::fs::write(
            skill.join("SKILL.md"),
            "---\nname: godot-2d-movement\ndescription: Godot 2D 移动与物理\n---\n# 正文\n",
        )
        .unwrap();
        let hits = scan_repo_in(&dir, "gamedev");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "godot-2d-movement");
        assert_eq!(hits[0].title, "godot-2d-movement");
        assert_eq!(hits[0].description, "Godot 2D 移动与物理");
        assert_eq!(hits[0].repo, "gamedev");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn catalog_contains_real_repos() {
        // 本机子技能仓库必须已释放（gamedev/eng 至少非空），否则技能大脑没东西可搜
        let root = skills_dir();
        let gd = scan_repo_in(&root, "gamedev");
        let eng = scan_repo_in(&root, "eng");
        assert!(!gd.is_empty(), "gamedev 子技能仓库为空（先 ensure_gamedev_skills）");
        assert!(!eng.is_empty(), "eng 子技能仓库为空（先 ensure_eng_skills）");
        assert!(gd.iter().any(|s| s.id.contains("godot")));
    }

    /// 真实数据回归：gamedev 技能大量用 `description: >`（YAML 折叠），
    /// 旧解析器只认单行会把描述解析成 `>`，丢光真实文本（技能大脑评分靠它）。
    /// 这里直接扫本机真实仓库，断言 godot 技能拿到的是有意义的描述。
    #[test]
    fn real_gamedev_description_is_not_fold_indicator() {
        let root = skills_dir();
        let gd = scan_repo_in(&root, "gamedev");
        let godot = gd.iter().find(|s| s.id == "godot-2d-movement");
        let Some(godot) = godot else {
            // 仓库没释放时跳过（环境依赖型，非断言失败）
            eprintln!("[SKIP] 本机无 godot-2d-movement 子技能，跳过真实描述验证");
            return;
        };
        assert_ne!(godot.description.trim(), ">", "godot 描述不得是折叠指示符 `>`");
        assert!(godot.description.len() > 40, "godot 描述应有真实内容，实际 {} 字", godot.description.len());
        assert!(godot.description.contains("Godot"), "godot 描述应含引擎名，实际：{}", godot.description);
    }
}
