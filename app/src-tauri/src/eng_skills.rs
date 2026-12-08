//! 工程流程技能包（源自 fusion-core Agent 内核的 11 个工程纪律技能，转平台原生）。
//!
//! 定位：**纪律层**，不是编排层。它把 TDD / 调试 / 评审 / 安全 / 架构 / 验收 / C++ 规范等
//! "怎么干活"的纪律写成 SKILL.md，由 `eng_router`（内置散装技能）按「任务类型」路由，
//! 只加载 1–3 个。
//!
//! 落盘约定（刻意与内置散装技能分开，避免污染主脑常驻清单）：
//! - 包体目录 `%APPDATA%\WebToExeLhm\skills\eng\<id>\SKILL.md`
//!   （`eng` 顶层目录没有 SKILL.md/manifest.json，`get_skills()` 扫不到它，
//!   所以这 11 个技能**不占主脑每轮的常驻 prompt**——与 gamedev/shortdrama 同一取舍：
//!   全量 frontmatter 常驻会让每次请求都背上它）；
//! - 需要全文时走 `read_skill` / `load_tool`（skills.rs 里对 `eng/` 命名空间有回退）；
//! - 清单与路由表都在 `eng_router`（命中工程流程类任务才挂载）。
//!
//! 更新策略：`.pack-version` 记录包版本；版本变化时整包覆盖（包内容不含用户数据）。

use std::path::{Path, PathBuf};

/// 技能包版本：换新版技能包（上游 fusion-core 技能更新）时 +1，启动会把旧包整包覆盖。
pub const PACK_VERSION: u32 = 2;

/// 路由技能 id（内置散装技能，正文在 resources/eng/_router.md）。
pub const ROUTER_ID: &str = "eng_router";

/// 包体根目录：`%APPDATA%\WebToExeLhm\skills\eng`。
pub fn pack_dir() -> PathBuf {
    crate::skills::skills_dir().join("eng")
}

/// 全部技能：(id, SKILL.md 全文)。编译期 include_str，安装包即自带，不依赖额外磁盘资源。
pub fn skills() -> [(&'static str, &'static str); 12] {
    [
        ("code-review", include_str!("../resources/eng/code-review/SKILL.md")),
        ("codebase-design", include_str!("../resources/eng/codebase-design/SKILL.md")),
        // 代码库级工程 Issue 解决器：自主索引十万行 + 深度重构 + 端到端 Issue 闭环（平台自研，本地化技能）
        ("codebase-issue-solver", include_str!("../resources/eng/codebase-issue-solver/SKILL.md")),
        ("cpp-coding-standards", include_str!("../resources/eng/cpp-coding-standards/SKILL.md")),
        ("debugger", include_str!("../resources/eng/debugger/SKILL.md")),
        ("domain-modeling", include_str!("../resources/eng/domain-modeling/SKILL.md")),
        ("grilling", include_str!("../resources/eng/grilling/SKILL.md")),
        ("improve-codebase-architecture", include_str!("../resources/eng/improve-codebase-architecture/SKILL.md")),
        ("qt-cpp-split-tu", include_str!("../resources/eng/qt-cpp-split-tu/SKILL.md")),
        ("security-review", include_str!("../resources/eng/security-review/SKILL.md")),
        ("tdd", include_str!("../resources/eng/tdd/SKILL.md")),
        ("verification-loop", include_str!("../resources/eng/verification-loop/SKILL.md")),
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
    std::fs::create_dir_all(root).map_err(|e| format!("创建工程技能包目录失败：{e}"))?;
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
        std::fs::write(&path, body).map_err(|e| format!("写入工程技能失败（{id}）：{e}"))?;
        written += 1;
    }
    if written > 0 {
        let _ = std::fs::write(&stamp, PACK_VERSION.to_string());
    }
    Ok(written)
}

/// 启动时调用：确保工程流程技能包就绪。失败只打印，绝不阻断启动。
pub fn ensure_eng_skills() -> Result<PathBuf, String> {
    let dir = pack_dir();
    let written = ensure_in(&dir)?;
    if written > 0 {
        println!("[WebToExeLhm] 工程流程技能包就绪：{} 个（v{PACK_VERSION}）", written);
    }
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("wte_eng_{}_{}", std::process::id(), name))
    }

    #[test]
    fn pack_has_all_disciplines() {
        let all = skills();
        assert_eq!(all.len(), 12);
        for id in [
            "tdd",
            "debugger",
            "code-review",
            "security-review",
            "codebase-design",
            "codebase-issue-solver",
            "domain-modeling",
            "improve-codebase-architecture",
            "verification-loop",
            "grilling",
            "cpp-coding-standards",
            "qt-cpp-split-tu",
        ] {
            assert!(
                all.iter().any(|(k, _)| *k == id),
                "技能包缺少 {id}"
            );
        }
    }

    #[test]
    fn every_skill_has_frontmatter_and_body() {
        for (id, body) in skills() {
            assert!(body.starts_with("---"), "{id} 缺少 frontmatter");
            assert!(body.contains("name:"), "{id} frontmatter 缺少 name");
            assert!(body.len() > 1000, "{id} 正文过短，疑似截断");
        }
    }

    #[test]
    fn ensure_writes_then_skips() {
        let root = tmp("ensure");
        let _ = std::fs::remove_dir_all(&root);
        let first = ensure_in(&root).unwrap();
        assert!(first >= 11, "首轮应写入全部技能，实际 {first}");
        assert!(root.join("tdd").join("SKILL.md").is_file());
        let second = ensure_in(&root).unwrap();
        assert_eq!(second, 0, "版本未变且文件齐全时不应重复写盘");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn is_pack_id_separates_router_and_unknown() {
        assert!(is_pack_id("tdd"));
        assert!(is_pack_id("cpp-coding-standards"));
        assert!(!is_pack_id(ROUTER_ID));
        assert!(!is_pack_id("cpp_console"));
        assert!(!is_pack_id("../../etc/passwd"));
    }

    /// 上游单一来源：`agents/fusion-core/skills/<id>/SKILL.md`。
    ///
    /// 打包用的是 `resources/eng/<id>/SKILL.md`（`include_str!` 编译期内置）。
    /// 这两份过去靠手工复制，`cpp-coding-standards` 就漂移过（资源 5.1KB / 上游 15.6KB）。
    /// 除刻意本地化的技能外，其余必须逐字节一致；不一致时构建期测试直接失败，
    /// 逼开发者先跑 `app/scripts/sync-eng-skills.mjs`，避免安装包里悄悄带着旧纪律。
    const LOCALIZED_SKILLS: &[&str] = &["cpp-coding-standards", "codebase-issue-solver"];

    fn upstream_dir() -> PathBuf {
        // CARGO_MANIFEST_DIR = app/src-tauri；上游在仓库根的 agents/fusion-core/skills
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../agents/fusion-core/skills")
    }

    #[test]
    fn resources_match_upstream_instead_of_silent_drift() {
        let upstream = upstream_dir();
        if !upstream.is_dir() {
            // 只发布 app/ 子目录时上游不存在：不把「无法比较」当成失败
            eprintln!("跳过：未找到上游技能目录 {}", upstream.display());
            return;
        }
        let mut checked = 0usize;
        for (id, body) in skills() {
            if LOCALIZED_SKILLS.contains(&id) {
                continue;
            }
            let path = upstream.join(id).join("SKILL.md");
            let Ok(src) = std::fs::read_to_string(&path) else {
                panic!("上游技能缺失：{}（id={id}）", path.display());
            };
            assert_eq!(
                body,
                src,
                "{id} 与上游不一致：请运行 app/scripts/sync-eng-skills.mjs 同步资源包"
            );
            checked += 1;
        }
        assert!(checked >= 10, "应至少校验 10 个未本地化技能，实际 {checked}");
    }
}
