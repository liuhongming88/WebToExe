//! 内置游戏产物目录（运行时自动创建）。
//!
//! 规则：平台自带的示例/内置游戏**绝不落到代码目录**（app/public、app/src-tauri/resources），
//! 安装后首次启动时在 `%APPDATA%\WebToExeLhm\games\` 自动建目录并把内置页面释放进去。
//! 这样：
//! 1. 代码目录不再混入产物，升级/重新构建不会覆盖孩子的存档；
//! 2. 用户想找游戏文件，直接打开这个独立目录即可；
//! 3. 内置内容随安装包走（include_str! 编进二进制），不依赖额外的磁盘资源。
//!
//! 更新策略：文件内容与内置版本不一致时覆盖（内置示例不承载用户数据）。

use std::path::{Path, PathBuf};

use base64::Engine as _;

/// 内置游戏文件名（前端按这个名字取路径）。
pub const MATH_KINGDOM_FILE: &str = "math-kingdom.html";
const MATH_KINGDOM_HTML: &str = include_str!("../resources/kid-games/math-kingdom.html");

/// 内置游戏清单：文件名 → 内容。新增内置游戏只需在这里加一行。
fn builtins() -> [(&'static str, &'static str); 1] {
    [(MATH_KINGDOM_FILE, MATH_KINGDOM_HTML)]
}

/// 运行时产物目录：`%APPDATA%\WebToExeLhm\games`（不在代码目录内）。
pub fn games_dir() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("games")
}

/// 在指定目录释放内置游戏（可注入目录，便于单测；不碰真实 APPDATA）。
pub fn ensure_in(root: &Path) -> Result<Vec<PathBuf>, String> {
    std::fs::create_dir_all(root).map_err(|e| format!("创建产物目录失败：{e}"))?;
    let mut written = Vec::new();
    for (name, content) in builtins() {
        let path = root.join(name);
        // 只在缺失或内容过期时写，避免每次启动都动磁盘
        let stale = match std::fs::read_to_string(&path) {
            Ok(old) => old != content,
            Err(_) => true,
        };
        if stale {
            let tmp = path.with_extension("tmp");
            std::fs::write(&tmp, content).map_err(|e| format!("写入内置游戏失败：{e}"))?;
            std::fs::rename(&tmp, &path).map_err(|e| format!("替换内置游戏失败：{e}"))?;
        }
        written.push(path);
    }
    Ok(written)
}

/// 启动时调用：确保运行时产物目录与内置游戏就绪。
pub fn ensure_builtin_games() -> Result<PathBuf, String> {
    let dir = games_dir();
    ensure_in(&dir)?;
    Ok(dir)
}

/// 返回产物目录的绝对路径（不存在则创建）。
#[tauri::command]
pub fn kid_games_dir() -> Result<String, String> {
    let dir = games_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建产物目录失败：{e}"))?;
    Ok(dir.to_string_lossy().to_string())
}

/// 返回某个内置游戏的绝对路径（先确保已释放到产物目录）。
/// `name` 只允许内置清单里的文件名，杜绝 `../` 之类的路径穿越。
#[tauri::command]
pub fn kid_game_path(name: Option<String>) -> Result<String, String> {
    let wanted = name
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| MATH_KINGDOM_FILE.to_string());
    if !builtins().iter().any(|(n, _)| *n == wanted) {
        return Err(format!("未知的内置游戏：{wanted}"));
    }
    let files = ensure_in(&games_dir())?;
    let hit = files
        .into_iter()
        .find(|p| p.file_name().and_then(|s| s.to_str()) == Some(wanted.as_str()))
        .ok_or_else(|| "内置游戏释放失败".to_string())?;
    Ok(hit.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("wte_games_{}_{}", std::process::id(), name))
    }

    #[test]
    fn ensures_builtin_game_into_runtime_dir() {
        let dir = tmp("create");
        let _ = std::fs::remove_dir_all(&dir);
        let files = ensure_in(&dir).expect("释放内置游戏失败");
        assert_eq!(files.len(), 1);
        let p = &files[0];
        assert!(p.is_file());
        let html = std::fs::read_to_string(p).unwrap();
        assert!(html.contains("数学王国大冒险"), "内置游戏内容不对");
        assert!(html.contains("精灵导师"));
        // 再跑一次不报错（幂等）
        let again = ensure_in(&dir).expect("重复释放失败");
        assert_eq!(again.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn refreshes_stale_builtin_game() {
        let dir = tmp("stale");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join(MATH_KINGDOM_FILE);
        std::fs::write(&p, "旧版本内容").unwrap();
        ensure_in(&dir).unwrap();
        let html = std::fs::read_to_string(&p).unwrap();
        assert!(html.contains("数学王国大冒险"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn runtime_dir_is_not_the_source_tree() {
        // 产物目录必须在用户数据区（APPDATA/XDG 下），不能落在代码仓库
        if std::env::var_os("APPDATA").is_none() {
            return; // 非 Windows / 精简环境跳过
        }
        let dir = games_dir();
        let s = dir.to_string_lossy().replace('/', "\\").to_lowercase();
        assert!(s.ends_with("\\webtoexelhm\\games"), "产物目录不符合预期：{s}");
        assert!(!s.contains("src-tauri"), "产物目录不能落在源码目录：{s}");
        assert!(!s.contains("\\app\\public"), "产物目录不能落在前端资源目录：{s}");
    }

    #[test]
    fn rejects_unknown_game_name() {
        assert!(kid_game_path(Some("../../evil.html".into())).is_err());
        assert!(kid_game_path(Some("nope.html".into())).is_err());
    }
}

// ==================== 🧩 物品拆解：直连识图模型（不经网页） ====================

/// 拆解默认提问：要求同时给文字说明和一张 3D 立体爆炸分解图（零件立体、爆炸展开、带明暗面）。
pub const DISASM_ASK: &str = "请把这个物品拆开给孩子看，画成一张 3D 立体爆炸图：\
先用一句话说它是干什么的，再逐个说明里面有哪些零件、每个零件有什么用（每个零件不超过 20 字）。\
最后输出一张 3D 立体爆炸分解图 SVG：<svg viewBox=\"0 0 800 600\">…</svg>，\
要求：① 零件从中心向外爆炸式散开，像拆开的玩具一样；\
② 每个零件画成立体块——有厚度、有受光面和背光面（高光+阴影），不是平面果冻色块；\
③ 用等轴测/透视视角，近大远小，有纵深；\
④ 外壳半透明，能看见里面的零件；\
⑤ 每个零件带中文标签和引线，连回它在物品里的原位置。\
只输出说明文字和这一段 SVG，不要输出 markdown 代码围栏以外的多余内容。";

fn guess_mime(p: &Path) -> &'static str {
    match p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase()
        .as_str()
    {
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        _ => "image/png",
    }
}

/// 🧩 物品拆解：读本地图片 → data URL → 直接问识图模型（走 API 通道，不进网页 AI）。
/// 返回模型原始文本（含 SVG 图解），前端负责渲染。
#[tauri::command]
pub async fn kid_disassemble(image_path: String, prompt: Option<String>) -> Result<String, String> {
    let path = Path::new(image_path.trim());
    if !path.is_file() {
        return Err("找不到这张照片，请重新选一张".to_string());
    }
    let data = std::fs::read(path).map_err(|e| format!("读取照片失败：{e}"))?;
    if data.len() > 10 * 1024 * 1024 {
        return Err("照片太大了（超过 10MB），换一张小一点的".to_string());
    }
    let b64 = base64::engine::general_purpose::STANDARD.encode(&data);
    let data_url = format!("data:{};base64,{}", guess_mime(path), b64);
    let ask = prompt
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .unwrap_or_else(|| DISASM_ASK.to_string());
    let system = "你是儿童科普图解老师：用孩子能懂的话讲清物品的内部结构，短句、亲切。\
回答最开头先单独写一行物品类别标签：【物品】名称（2-4个字，如【物品】闹钟），\
然后回答里必须包含一段完整的 3D 立体爆炸分解图 SVG——零件要立体（有厚度、有明暗面）、\
从中心爆炸式散开、等轴测/透视视角有纵深，绝不能是平面果冻色块图。";
    crate::brain::chat_vision(&data_url, &ask, system, 2400)
        .await
        .map_err(|e| e.message)
}

#[cfg(test)]
mod disasm_tests {
    use super::*;

    #[test]
    fn guesses_image_mime_by_extension() {
        assert_eq!(guess_mime(Path::new("a.JPG")), "image/jpeg");
        assert_eq!(guess_mime(Path::new("a.webp")), "image/webp");
        assert_eq!(guess_mime(Path::new("noext")), "image/png");
    }

    #[test]
    fn disasm_ask_asks_for_svg() {
        assert!(DISASM_ASK.contains("<svg"));
        assert!(DISASM_ASK.contains("零件"));
    }
}
