//! 安全基线：路径规范化、越界防护、命令白名单。

use crate::error::AppError;
use std::path::{Component, Path, PathBuf};

/// 规范化路径：合并 `.`、剥离 `..`（禁止越出 root）。
pub fn normalize_inside(root: &Path, rel: &str) -> Result<PathBuf, AppError> {
    let root_norm = normalize_abs(root);
    let candidate = normalize_abs(&root_norm.join(rel));
    if !candidate.starts_with(&root_norm) {
        return Err(AppError::project_path_invalid());
    }
    Ok(candidate)
}

/// 规范化绝对路径：逐组件处理，`. ..` 折叠；`..` 越出根则保留到根。
pub fn normalize_abs(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    // 已到根，忽略越界的 ..
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// 校验 root 是存在的绝对目录。
///
/// canonicalize 在 Windows 会返回 `\\?\` 长路径前缀，外部工具（g++、SetCurrentDirectory）
/// 不接受该形式；此处用 `dunce::simplified` 统一转为普通绝对路径（对 UNC 路径同样正确）。
pub fn validate_project_root(root: &str) -> Result<PathBuf, AppError> {
    // 空目录不是「路径非法」，而是用户还没选目录，单独给出可操作的错误码
    if root.trim().is_empty() {
        return Err(AppError::project_not_selected());
    }
    let p = Path::new(root);
    if !p.exists() {
        return Err(AppError::project_not_found());
    }
    if !p.is_dir() {
        return Err(AppError::project_path_invalid());
    }
    let abs = std::fs::canonicalize(p).map_err(|_| AppError::project_path_invalid())?;
    Ok(dunce::simplified(&abs).to_path_buf())
}

/// 收集 src/ 下的 C++ 源文件（第一版：src 目录内非递归之外的简单场景）。
pub fn collect_sources(root: &Path) -> Vec<PathBuf> {
    let src = root.join("src");
    let mut out = Vec::new();
    if !src.is_dir() {
        return out;
    }
    if let Ok(entries) = std::fs::read_dir(&src) {
        for entry in entries.flatten() {
            let path = entry.path();
            let is_cpp = matches!(
                path.extension().and_then(|x| x.to_str()),
                Some("cpp") | Some("cc") | Some("cxx")
            );
            if is_cpp && path.is_file() {
                out.push(path);
            }
        }
    }
    out.sort();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("webtoexe-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn empty_root_reports_not_selected() {
        for root in ["", "   ", "\t\r\n"] {
            let err = validate_project_root(root).unwrap_err();
            assert_eq!(err.code, "PROJECT_NOT_SELECTED", "root={root:?}");
            assert!(err.message.contains("选择目录"), "message={}", err.message);
        }
    }

    #[test]
    fn missing_root_reports_not_found() {
        let missing =
            std::env::temp_dir().join(format!("webtoexe-missing-{}", uuid::Uuid::new_v4()));
        let err = validate_project_root(missing.to_str().unwrap()).unwrap_err();
        assert_eq!(err.code, "PROJECT_NOT_FOUND");
    }

    #[test]
    fn file_as_root_reports_path_invalid() {
        let dir = tmp_dir("file-root");
        let file = dir.join("not-a-dir.txt");
        std::fs::write(&file, b"x").unwrap();
        let err = validate_project_root(file.to_str().unwrap()).unwrap_err();
        assert_eq!(err.code, "PROJECT_PATH_INVALID");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn valid_dir_is_accepted_without_long_path_prefix() {
        let dir = tmp_dir("valid-root");
        let root = validate_project_root(dir.to_str().unwrap()).unwrap();
        assert!(root.is_dir());
        // 外部工具（g++）不接受 \\?\ 形式，必须被 dunce 规整掉
        assert!(!root.to_string_lossy().starts_with(r"\\?\"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn collect_sources_only_counts_cpp_files() {
        let dir = tmp_dir("sources");
        std::fs::create_dir_all(dir.join("src")).unwrap();
        for name in ["main.cpp", "util.cc", "extra.cxx", "notes.txt"] {
            std::fs::write(dir.join("src").join(name), b"x").unwrap();
        }
        let found = collect_sources(&dir);
        let names: Vec<String> = found
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, vec!["extra.cxx", "main.cpp", "util.cc"]);
        std::fs::remove_dir_all(&dir).ok();
    }
}
