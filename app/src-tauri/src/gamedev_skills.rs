//! 游戏开发技能包（移植 awesome-gamedev-agent-skills v2.0.0，79 技能 + 路由器）。
//!
//! 定位：**知识层**，不是编排层。它把 12 个游戏引擎的版本锁定知识写成 SKILL.md，
//! 由 `gamedev_router`（内置散装技能）按「引擎指纹 → 任务分类」路由，只加载 2–3 个。
//!
//! 落盘约定（刻意与内置散装技能分开，避免污染主脑常驻清单）：
//! - 包体目录 `%APPDATA%\WebToExeLhm\skills\gamedev\<id>\SKILL.md`
//!   （`gamedev` 顶层目录没有 SKILL.md/manifest.json，`get_skills()` 扫不到它，
//!   所以这 79 个技能**不占主脑每轮的常驻 prompt**——这是本设计的关键取舍：
//!   80 个技能的 frontmatter 约 3.4 万字符，常驻会让每次请求都背上它）；
//! - 需要全文时走 `read_skill` / `load_tool`（skills.rs 里对 `gamedev/` 命名空间有回退）；
//! - 清单与路由表都在 `gamedev_router`（约 1.2 万字，命中游戏类任务才挂载）。
//!
//! 更新策略：`.pack-version` 记录包版本；版本变化时整包覆盖（包内容不含用户数据）。

use std::path::{Path, PathBuf};

/// 技能包版本：换新版技能包（上游 v2.x 更新）时 +1，启动会把旧包整包覆盖。
pub const PACK_VERSION: u32 = 1;

/// 路由技能 id（内置散装技能，正文在 resources/gamedev/_router.md）。
pub const ROUTER_ID: &str = "gamedev_router";

/// 包体根目录：`%APPDATA%\WebToExeLhm\skills\gamedev`。
pub fn pack_dir() -> PathBuf {
    crate::skills::skills_dir().join("gamedev")
}

/// 全部技能：(id, SKILL.md 全文)。编译期 include_str，安装包即自带，不依赖额外磁盘资源。
pub fn skills() -> [(&'static str, &'static str); 80] {
    [
        ("ai-behavior-trees-utility-ai", include_str!("../resources/gamedev/ai-behavior-trees-utility-ai/SKILL.md")),
        ("audio-design", include_str!("../resources/gamedev/audio-design/SKILL.md")),
        ("bevy-ecs", include_str!("../resources/gamedev/bevy-ecs/SKILL.md")),
        ("camera-systems", include_str!("../resources/gamedev/camera-systems/SKILL.md")),
        ("card-game", include_str!("../resources/gamedev/card-game/SKILL.md")),
        ("create-game-assets", include_str!("../resources/gamedev/create-game-assets/SKILL.md")),
        ("defold-core", include_str!("../resources/gamedev/defold-core/SKILL.md")),
        ("dialogue-systems", include_str!("../resources/gamedev/dialogue-systems/SKILL.md")),
        ("ebitengine-game", include_str!("../resources/gamedev/ebitengine-game/SKILL.md")),
        ("fps-shooter", include_str!("../resources/gamedev/fps-shooter/SKILL.md")),
        ("game-ai", include_str!("../resources/gamedev/game-ai/SKILL.md")),
        ("game-docs", include_str!("../resources/gamedev/game-docs/SKILL.md")),
        ("game-feel", include_str!("../resources/gamedev/game-feel/SKILL.md")),
        ("game-jam", include_str!("../resources/gamedev/game-jam/SKILL.md")),
        ("game-ui-ux", include_str!("../resources/gamedev/game-ui-ux/SKILL.md")),
        ("godot-2d-movement", include_str!("../resources/gamedev/godot-2d-movement/SKILL.md")),
        ("godot-3d-essentials", include_str!("../resources/gamedev/godot-3d-essentials/SKILL.md")),
        ("godot-animation", include_str!("../resources/gamedev/godot-animation/SKILL.md")),
        ("godot-audio", include_str!("../resources/gamedev/godot-audio/SKILL.md")),
        ("godot-csharp", include_str!("../resources/gamedev/godot-csharp/SKILL.md")),
        ("godot-export", include_str!("../resources/gamedev/godot-export/SKILL.md")),
        ("godot-gdscript", include_str!("../resources/gamedev/godot-gdscript/SKILL.md")),
        ("godot-gdscript-headless-testing", include_str!("../resources/gamedev/godot-gdscript-headless-testing/SKILL.md")),
        ("godot-multiplayer", include_str!("../resources/gamedev/godot-multiplayer/SKILL.md")),
        ("godot-nodes-scenes", include_str!("../resources/gamedev/godot-nodes-scenes/SKILL.md")),
        ("godot-physics", include_str!("../resources/gamedev/godot-physics/SKILL.md")),
        ("godot-resources", include_str!("../resources/gamedev/godot-resources/SKILL.md")),
        ("godot-shaders", include_str!("../resources/gamedev/godot-shaders/SKILL.md")),
        ("godot-signals-groups", include_str!("../resources/gamedev/godot-signals-groups/SKILL.md")),
        ("godot-tilemap", include_str!("../resources/gamedev/godot-tilemap/SKILL.md")),
        ("godot-ui-control", include_str!("../resources/gamedev/godot-ui-control/SKILL.md")),
        ("input-systems", include_str!("../resources/gamedev/input-systems/SKILL.md")),
        ("itch-publish", include_str!("../resources/gamedev/itch-publish/SKILL.md")),
        ("level-design", include_str!("../resources/gamedev/level-design/SKILL.md")),
        ("love2d-core", include_str!("../resources/gamedev/love2d-core/SKILL.md")),
        ("performance-optimization", include_str!("../resources/gamedev/performance-optimization/SKILL.md")),
        ("phaser-arcade-physics", include_str!("../resources/gamedev/phaser-arcade-physics/SKILL.md")),
        ("phaser-core", include_str!("../resources/gamedev/phaser-core/SKILL.md")),
        ("physics-tuning", include_str!("../resources/gamedev/physics-tuning/SKILL.md")),
        ("pixijs-rendering", include_str!("../resources/gamedev/pixijs-rendering/SKILL.md")),
        ("platformer", include_str!("../resources/gamedev/platformer/SKILL.md")),
        ("procedural-gen", include_str!("../resources/gamedev/procedural-gen/SKILL.md")),
        ("prototype-fast", include_str!("../resources/gamedev/prototype-fast/SKILL.md")),
        ("puzzle", include_str!("../resources/gamedev/puzzle/SKILL.md")),
        ("pygame-core", include_str!("../resources/gamedev/pygame-core/SKILL.md")),
        ("roblox-characters", include_str!("../resources/gamedev/roblox-characters/SKILL.md")),
        ("roblox-datastores", include_str!("../resources/gamedev/roblox-datastores/SKILL.md")),
        ("roblox-luau", include_str!("../resources/gamedev/roblox-luau/SKILL.md")),
        ("roblox-networking", include_str!("../resources/gamedev/roblox-networking/SKILL.md")),
        ("roblox-physics", include_str!("../resources/gamedev/roblox-physics/SKILL.md")),
        ("roblox-simulator-economy", include_str!("../resources/gamedev/roblox-simulator-economy/SKILL.md")),
        ("roblox-studio-workflow", include_str!("../resources/gamedev/roblox-studio-workflow/SKILL.md")),
        ("roblox-ui", include_str!("../resources/gamedev/roblox-ui/SKILL.md")),
        ("roguelike", include_str!("../resources/gamedev/roguelike/SKILL.md")),
        ("router", include_str!("../resources/gamedev/router/SKILL.md")),
        ("rpg", include_str!("../resources/gamedev/rpg/SKILL.md")),
        ("save-systems", include_str!("../resources/gamedev/save-systems/SKILL.md")),
        ("shader-programming", include_str!("../resources/gamedev/shader-programming/SKILL.md")),
        ("steam-publish", include_str!("../resources/gamedev/steam-publish/SKILL.md")),
        ("survival-crafting", include_str!("../resources/gamedev/survival-crafting/SKILL.md")),
        ("threejs-gltf-loading", include_str!("../resources/gamedev/threejs-gltf-loading/SKILL.md")),
        ("threejs-materials-lighting", include_str!("../resources/gamedev/threejs-materials-lighting/SKILL.md")),
        ("threejs-scene-setup", include_str!("../resources/gamedev/threejs-scene-setup/SKILL.md")),
        ("tower-defense", include_str!("../resources/gamedev/tower-defense/SKILL.md")),
        ("unity-animation", include_str!("../resources/gamedev/unity-animation/SKILL.md")),
        ("unity-build-pipeline", include_str!("../resources/gamedev/unity-build-pipeline/SKILL.md")),
        ("unity-build-size", include_str!("../resources/gamedev/unity-build-size/SKILL.md")),
        ("unity-csharp-scripting", include_str!("../resources/gamedev/unity-csharp-scripting/SKILL.md")),
        ("unity-input-system", include_str!("../resources/gamedev/unity-input-system/SKILL.md")),
        ("unity-navmesh", include_str!("../resources/gamedev/unity-navmesh/SKILL.md")),
        ("unity-physics", include_str!("../resources/gamedev/unity-physics/SKILL.md")),
        ("unity-scriptableobjects", include_str!("../resources/gamedev/unity-scriptableobjects/SKILL.md")),
        ("unity-tilemap-2d", include_str!("../resources/gamedev/unity-tilemap-2d/SKILL.md")),
        ("unreal-behavior-trees", include_str!("../resources/gamedev/unreal-behavior-trees/SKILL.md")),
        ("unreal-blueprints", include_str!("../resources/gamedev/unreal-blueprints/SKILL.md")),
        ("unreal-cpp-gameplay", include_str!("../resources/gamedev/unreal-cpp-gameplay/SKILL.md")),
        ("unreal-enhanced-input", include_str!("../resources/gamedev/unreal-enhanced-input/SKILL.md")),
        ("unreal-niagara", include_str!("../resources/gamedev/unreal-niagara/SKILL.md")),
        ("unreal-packaging", include_str!("../resources/gamedev/unreal-packaging/SKILL.md")),
        ("visual-novel", include_str!("../resources/gamedev/visual-novel/SKILL.md")),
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
    std::fs::create_dir_all(root).map_err(|e| format!("创建游戏技能包目录失败：{e}"))?;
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
        std::fs::write(&path, body).map_err(|e| format!("写入游戏技能失败（{id}）：{e}"))?;
        written += 1;
    }
    if written > 0 {
        let _ = std::fs::write(&stamp, PACK_VERSION.to_string());
    }
    Ok(written)
}

/// 启动时调用：确保游戏技能包就绪。失败只打印，绝不阻断启动。
pub fn ensure_gamedev_skills() -> Result<PathBuf, String> {
    let dir = pack_dir();
    let written = ensure_in(&dir)?;
    if written > 0 {
        println!("[WebToExeLhm] 游戏技能包就绪：{} 个（v{PACK_VERSION}）", written);
    }
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("wte_gd_{}_{}", std::process::id(), name))
    }

    #[test]
    fn pack_has_all_engines() {
        let all = skills();
        assert_eq!(all.len(), 80);
        for prefix in [
            "godot-",
            "unity-",
            "unreal-",
            "phaser-",
            "pixijs-",
            "threejs-",
            "bevy-",
            "pygame-",
            "love2d-",
            "defold-",
            "roblox-",
            "ebitengine-",
            "game-feel",
            "save-systems",
            "platformer",
        ] {
            assert!(
                all.iter().any(|(id, _)| id.starts_with(prefix) || *id == prefix),
                "技能包缺少 {prefix} 相关技能"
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
        assert!(first >= 80, "首轮应写入全部技能，实际 {first}");
        assert!(root.join("godot-2d-movement").join("SKILL.md").is_file());
        let second = ensure_in(&root).unwrap();
        assert_eq!(second, 0, "版本未变且文件齐全时不应重复写盘");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn is_pack_id_separates_router_and_unknown() {
        assert!(is_pack_id("godot-2d-movement"));
        assert!(!is_pack_id(ROUTER_ID));
        assert!(!is_pack_id("cpp_console"));
        assert!(!is_pack_id("../../etc/passwd"));
    }
}
