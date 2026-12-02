//! 文件树 CRUD：新建目录 / 删除 / 重命名（移动）。
//!
//! 与已超 256 KiB 的 `project.rs` 分离成独立模块。所有入口统一走
//! `validate_project_root` + `normalize_inside` 做路径安全防护，并禁止
//! 直接删/改名受保护的顶层目录（`src`/`.wte`/`.git`/`.wte-snapshots`）——
//! 它们**内部**的文件仍可正常操作。新建空文件复用 `write_text_file`，此处不重复实现。

use crate::error::AppError;
use crate::security;
use serde::Serialize;

/// CRUD 结果：返回规范化后的相对路径与类型（"file" | "dir"）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathOpResult {
    pub path: String,
    pub kind: String,
}

/// 受保护的顶层目录：本身不允许删除/改名，避免一键毁掉源码树与快照
const PROTECTED_TOP: [&str; 4] = ["src", ".wte", ".git", ".wte-snapshots"];

/// 规范化前端传来的相对路径：统一 `/`、拒绝绝对路径/盘符/空片段/`.`/`..`
fn sanitize_rel_path(raw: &str) -> Result<String, AppError> {
    let s = raw.trim().replace('\\', "/");
    if s.is_empty() {
        return Err(AppError::new("PATH_EMPTY", "路径不能为空"));
    }
    if s.starts_with('/') || s.contains(':') {
        return Err(AppError::new("PATH_ABSOLUTE", "只接受项目内的相对路径"));
    }
    let mut parts: Vec<&str> = Vec::new();
    for seg in s.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(AppError::new("PATH_INVALID_SEGMENT", "路径中包含非法片段"));
        }
        parts.push(seg);
    }
    Ok(parts.join("/"))
}

/// 是否为受保护的顶层目录本身（大小写不敏感）。只保护顶层，其子路径不受限。
fn is_protected_rel(rel: &str) -> bool {
    if rel.contains('/') {
        return false;
    }
    PROTECTED_TOP.iter().any(|p| p.eq_ignore_ascii_case(rel))
}

#[tauri::command]
pub async fn create_project_dir(root: String, path: String) -> Result<PathOpResult, AppError> {
    let root_abs = security::validate_project_root(&root)?;
    let rel = sanitize_rel_path(&path)?;
    let abs = security::normalize_inside(&root_abs, &rel)?;
    if abs.exists() {
        return Err(AppError::new("PATH_EXISTS", format!("已存在：{rel}")));
    }
    std::fs::create_dir_all(&abs).map_err(|e| {
        AppError::new("DIR_CREATE_FAILED", "创建目录失败").with_detail(e.to_string())
    })?;
    Ok(PathOpResult {
        path: rel,
        kind: "dir".into(),
    })
}

#[tauri::command]
pub async fn delete_project_path(root: String, path: String) -> Result<PathOpResult, AppError> {
    let root_abs = security::validate_project_root(&root)?;
    let rel = sanitize_rel_path(&path)?;
    if is_protected_rel(&rel) {
        return Err(AppError::new(
            "PATH_PROTECTED",
            format!("{rel} 是受保护的目录，禁止删除"),
        ));
    }
    let abs = security::normalize_inside(&root_abs, &rel)?;
    let meta = std::fs::symlink_metadata(&abs)
        .map_err(|_| AppError::new("PATH_NOT_FOUND", format!("不存在：{rel}")))?;
    let is_dir = meta.is_dir();
    let res = if is_dir {
        std::fs::remove_dir_all(&abs)
    } else {
        std::fs::remove_file(&abs)
    };
    res.map_err(|e| AppError::new("PATH_DELETE_FAILED", "删除失败").with_detail(e.to_string()))?;
    Ok(PathOpResult {
        path: rel,
        kind: if is_dir { "dir" } else { "file" }.into(),
    })
}

#[tauri::command]
pub async fn rename_project_path(
    root: String,
    from: String,
    to: String,
) -> Result<PathOpResult, AppError> {
    let root_abs = security::validate_project_root(&root)?;
    let from_rel = sanitize_rel_path(&from)?;
    let to_rel = sanitize_rel_path(&to)?;
    if from_rel.eq_ignore_ascii_case(&to_rel) {
        return Err(AppError::new("PATH_SAME", "源路径与目标路径相同"));
    }
    if is_protected_rel(&from_rel) {
        return Err(AppError::new(
            "PATH_PROTECTED",
            format!("{from_rel} 是受保护的目录，禁止改名/移动"),
        ));
    }
    // 禁止把目录移进自身子目录
    let from_lower = from_rel.to_ascii_lowercase();
    if to_rel
        .to_ascii_lowercase()
        .starts_with(&format!("{from_lower}/"))
    {
        return Err(AppError::new(
            "PATH_INTO_SELF",
            "不能把目录移动到它自己的子目录",
        ));
    }
    let from_abs = security::normalize_inside(&root_abs, &from_rel)?;
    let to_abs = security::normalize_inside(&root_abs, &to_rel)?;
    let from_meta = std::fs::symlink_metadata(&from_abs)
        .map_err(|_| AppError::new("PATH_NOT_FOUND", format!("源路径不存在：{from_rel}")))?;
    if to_abs.exists() {
        return Err(AppError::new(
            "PATH_EXISTS",
            format!("目标已存在：{to_rel}"),
        ));
    }
    if let Some(parent) = to_abs.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            AppError::new("DIR_CREATE_FAILED", "创建目标目录失败").with_detail(e.to_string())
        })?;
    }
    std::fs::rename(&from_abs, &to_abs).map_err(|e| {
        AppError::new("PATH_RENAME_FAILED", "重命名失败").with_detail(e.to_string())
    })?;
    Ok(PathOpResult {
        path: to_rel,
        kind: if from_meta.is_dir() { "dir" } else { "file" }.into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_root() -> PathBuf {
        let mut p = std::env::temp_dir();
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        p.push(format!("wte-fileops-{}-{}", std::process::id(), nanos));
        std::fs::create_dir_all(&p).expect("创建临时目录失败");
        p
    }

    #[tokio::test]
    async fn project_path_crud_creates_renames_and_deletes() {
        let root = temp_root();
        let root_s = root.to_string_lossy().to_string();

        create_project_dir(root_s.clone(), "src/utils".into())
            .await
            .expect("建目录");
        assert!(root.join("src/utils").is_dir());

        std::fs::write(root.join("src/utils/a.cpp"), "int main(){}").unwrap();
        rename_project_path(root_s.clone(), "src/utils/a.cpp".into(), "src/b.cpp".into())
            .await
            .expect("重命名");
        assert!(root.join("src/b.cpp").is_file());
        assert!(!root.join("src/utils/a.cpp").exists());

        delete_project_path(root_s.clone(), "src/utils".into())
            .await
            .expect("删目录");
        assert!(!root.join("src/utils").exists());

        assert!(delete_project_path(root_s.clone(), "src".into())
            .await
            .is_err());
        assert!(delete_project_path(root_s.clone(), "../evil".into())
            .await
            .is_err());
        assert!(
            rename_project_path(root_s.clone(), "src/b.cpp".into(), "src/b.cpp".into())
                .await
                .is_err()
        );
        std::fs::write(root.join("src/c.cpp"), "").unwrap();
        assert!(
            rename_project_path(root_s.clone(), "src/b.cpp".into(), "src/c.cpp".into())
                .await
                .is_err()
        );

        let _ = std::fs::remove_dir_all(&root);
    }
}
