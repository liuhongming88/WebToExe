//! 开发专家技能包（dev-expert-pro，MIT）。
//!
//! 定位：**多文件知识包**。入口 `SKILL.md` 只是路由表，真正知识在 `references/`
//! 的几十份资料里（架构决策 / 代码生成 / 调试 / 鸿蒙 / 微信小程序 …）。
//! 平台的 `@PM / @Architect / @Coder / @QA / @Healer` 角色链（`skillMount.ts`）
//! 与 `list_skill_assets` / `read_skill_asset` 都读这个目录。
//!
//! 为什么内置：此前它只能由用户在技能市场手动装 zip，全新机器上角色链会挂空
//! （读不到就跳过，不阻断任务，但角色资料质量归零）。现在编译期把
//! `resources/dev-expert-pro/` 打成 zip 内嵌，首启解压到
//! `%APPDATA%\WebToExeLhm\skills\dev-expert-pro\`。
//!
//! 更新策略：`.pack-version` 记录包版本；版本变化时整包覆盖（包内无用户数据）。
//! 用户自行安装（无版本戳）时只补戳、不覆盖，避免把用户副本降级。

use std::path::{Path, PathBuf};

/// 技能包版本：上游 dev-expert-pro 更新（SKILL.md / references 变化）时 +1。
pub const PACK_VERSION: u32 = 1;

/// 技能 id（与 `skillMount.ts` 的 `EXPERT_SKILL` 一致）。
pub const SKILL_ID: &str = "dev-expert-pro";

/// 编译期内嵌的 zip（build.rs 生成；目录缺失时为空 zip）。
static DEV_EXPERT_ZIP: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/dev-expert-pro.zip"));

/// 包体根目录：`%APPDATA%\WebToExeLhm\skills\dev-expert-pro`。
pub fn pack_dir() -> PathBuf {
    crate::skills::skills_dir().join(SKILL_ID)
}

/// zip 相对路径白名单：拒绝对路径、`..`、盘符 / ADS 冒号、控制字符。
fn safe_rel(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('/')
        && !name.contains("..")
        && !name.chars().any(|c| c == '\0' || c == ':' || c.is_control())
}

/// 把内嵌 zip 解压到 root，返回写入文件数。
fn extract_zip(zip_bytes: &[u8], root: &Path) -> Result<usize, String> {
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(zip_bytes))
        .map_err(|e| format!("内置开发专家技能包损坏：{e}"))?;
    let mut written = 0usize;
    for i in 0..zip.len() {
        let mut entry = zip
            .by_index(i)
            .map_err(|e| format!("读取技能包条目失败：{e}"))?;
        let name = entry.name().replace('\\', "/");
        if name.ends_with('/') || !safe_rel(&name) {
            continue;
        }
        let out = root.join(&name);
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建技能包目录失败（{name}）：{e}"))?;
        }
        let mut file = std::fs::File::create(&out)
            .map_err(|e| format!("写入技能包文件失败（{name}）：{e}"))?;
        std::io::copy(&mut entry, &mut file)
            .map_err(|e| format!("写入技能包文件失败（{name}）：{e}"))?;
        written += 1;
    }
    Ok(written)
}

/// 确保 root 就绪；返回本次写入文件数（0 表示已是当前版或保留用户副本）。
pub fn ensure_in(root: &Path) -> Result<usize, String> {
    let stamp = root.join(".pack-version");
    let current = std::fs::read_to_string(&stamp).unwrap_or_default();
    if current.trim() == PACK_VERSION.to_string() {
        return Ok(0);
    }
    // 用户自行安装（无版本戳）时只补戳，不覆盖用户副本。
    if current.trim().is_empty() && root.join("SKILL.md").is_file() {
        let _ = std::fs::write(&stamp, PACK_VERSION.to_string());
        return Ok(0);
    }
    std::fs::create_dir_all(root)
        .map_err(|e| format!("创建开发专家技能包目录失败：{e}"))?;
    let written = extract_zip(DEV_EXPERT_ZIP, root)?;
    let _ = std::fs::write(&stamp, PACK_VERSION.to_string());
    Ok(written)
}

/// 启动时调用：确保开发专家技能包就绪。失败只打印，绝不阻断启动。
pub fn ensure_dev_expert() -> Result<PathBuf, String> {
    let dir = pack_dir();
    let written = ensure_in(&dir)?;
    if written > 0 {
        println!("[WebToExeLhm] 开发专家技能包就绪：{written} 个文件（v{PACK_VERSION}）");
    }
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("wte_devexp_{}_{}", std::process::id(), name))
    }

    fn zip_names(bytes: &[u8]) -> Vec<String> {
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        (0..zip.len())
            .map(|i| zip.by_index(i).unwrap().name().to_string())
            .collect()
    }

    #[test]
    fn embedded_zip_has_skill_and_references() {
        let names = zip_names(DEV_EXPERT_ZIP);
        assert!(
            names.iter().any(|n| n == "SKILL.md"),
            "缺少入口 SKILL.md"
        );
        assert!(
            names
                .iter()
                .any(|n| n == "references/karpathy-coding-guidelines.md"),
            "缺少 karpathy 角色资料"
        );
        assert!(
            names.iter().any(|n| n == "references/frontend-design.md"),
            "缺少 frontend-design 角色资料"
        );
        assert!(names.len() >= 100, "技能包文件过少：{}", names.len());
    }

    #[test]
    fn ensure_writes_then_skips() {
        let root = tmp("write");
        let _ = std::fs::remove_dir_all(&root);
        let first = ensure_in(&root).unwrap();
        assert!(first >= 100, "首启应解压全部文件，实际 {first}");
        assert!(root.join("SKILL.md").is_file());
        assert_eq!(
            std::fs::read_to_string(root.join(".pack-version"))
                .unwrap()
                .trim(),
            "1"
        );
        assert_eq!(ensure_in(&root).unwrap(), 0, "已是当前版不应重复解压");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn ensure_preserves_user_install_without_stamp() {
        let root = tmp("user");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("SKILL.md"), "用户自定义内容").unwrap();
        assert_eq!(ensure_in(&root).unwrap(), 0, "用户副本不应被覆盖");
        assert_eq!(
            std::fs::read_to_string(root.join("SKILL.md")).unwrap(),
            "用户自定义内容"
        );
        assert!(root.join(".pack-version").is_file(), "应补写版本戳");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn extract_skips_unsafe_entries() {
        use std::io::Write;
        let mut zw = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default();
        zw.start_file("ok.md", opts).unwrap();
        zw.write_all(b"ok").unwrap();
        zw.start_file("../evil.md", opts).unwrap();
        zw.write_all(b"evil").unwrap();
        zw.start_file("/abs.md", opts).unwrap();
        zw.write_all(b"abs").unwrap();
        zw.start_file("C:/drive.md", opts).unwrap();
        zw.write_all(b"drive").unwrap();
        let buf = zw.finish().unwrap().into_inner();
        let root = tmp("unsafe");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        assert_eq!(extract_zip(&buf, &root).unwrap(), 1, "只应写入安全条目");
        assert!(root.join("ok.md").is_file());
        assert!(!root.join("evil.md").exists());
        assert!(!root.join("abs.md").exists());
        assert!(!root.join("drive.md").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn safe_rel_rejects_traversal_and_drive() {
        assert!(safe_rel("references/a.md"));
        assert!(!safe_rel("../a.md"));
        assert!(!safe_rel("a/../../b.md"));
        assert!(!safe_rel("/a.md"));
        assert!(!safe_rel("C:/a.md"));
        assert!(!safe_rel("a:b.md"));
        assert!(!safe_rel(""));
    }
}