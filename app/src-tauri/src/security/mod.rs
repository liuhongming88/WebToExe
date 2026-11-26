//! 安全基线：路径规范化、越界防护、命令白名单。
//!
//! 子模块：
//! - [`gate`]：computer_use（键鼠/屏幕控制）审批网关——主脑调用 click/type_text/press_key
//!   必须先经用户二次确认（一次性 Token），绝不裸放键鼠动作机。
//! - [`redline`]：L7 安全红线全局拦截器——不可饶恕红线（资金/发布/环境变量/删大量文件）
//!   直接 `Err` 拒绝、绕过 AI 幻觉；连续拦截触发 `security://redline` 红色冻结。
//! - [`budget_cap`]：L7 防线二·任务级 Budget Cap——任务 Token 达上限**挂起**并弹窗等人类拍板
//!   （HITL），拍板「继续」才上调上限放行，否则终止。与 `redline` 的不可协商红线分工明确。

pub mod budget_cap;
pub mod gate;
pub mod redline;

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

/// 是否是**平台自身**的源码/安装目录（严禁当作构建项目根 / 产物输出目录）。
///
/// 2026-11-26 打地鼠真机事故：项目根被恢复成 `...\WebToExe 工业级多智能体工作台\app`，
/// 构建默认输出 `<root>/dist` 直接把用户 exe 写进了平台自己的前端产物目录
/// （`app/dist`），污染了 Vite 构建结果。这里用平台独有的 Tauri 标识精确识别，
/// 不误伤用户自己的任意 Tauri 工程。
pub fn platform_source_reason(root: &Path) -> Option<&'static str> {
    // 安装目录：目录里躺着平台自己的 exe
    if root.join("web-to-exe.exe").is_file() {
        return Some("这是 WebToExeLhm 安装目录");
    }
    // 平台前端源码目录 app/：Tauri 配置里带平台唯一标识
    let direct = root.join("src-tauri").join("tauri.conf.json");
    if is_platform_tauri_conf(&direct) {
        return Some("这是平台自身的前端源码目录（含平台 tauri.conf.json）");
    }
    // 整个平台仓库根：app/src-tauri/tauri.conf.json
    let nested = root
        .join("app")
        .join("src-tauri")
        .join("tauri.conf.json");
    if is_platform_tauri_conf(&nested) {
        return Some("这是平台仓库根（含 app/src-tauri/tauri.conf.json）");
    }
    None
}

/// 平台唯一标识：只认 WebToExeLhm，避免把用户的普通 Tauri 工程当成平台源码。
fn is_platform_tauri_conf(path: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(path) else {
        return false;
    };
    text.contains("com.liuhongming88.webtoexelhm") || text.contains("\"WebToExeLhm\"")
}

/// 是否为参与编译的 C++ 源文件（头文件不单独编译，靠 -I 解析）。
pub fn is_cpp_unit(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|x| x.to_str())
            .map(|e| e.to_ascii_lowercase())
            .as_deref(),
        Some("cpp") | Some("cc") | Some("cxx") | Some("c++")
    )
}

/// 递归遍历时需要跳过的目录名：版本库 / 构建产物 / 备份 / 依赖缓存 / 快照。
/// 这些目录里常有几千个 .cpp（node_modules、target），一旦被收进 g++ 命令行就会炸掉。
/// 兜底规则：任何以 `.` 开头的目录（.wte-snapshots、.git 等）一律不进编译。
/// `pub(crate)`：orchestrator 的感知动作 search_code 复用同一套跳过规则。
pub(crate) fn is_skipped_dir(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        ".git"
            | ".svn"
            | ".hg"
            | ".vscode"
            | ".idea"
            | ".wte-snapshots"
            | "node_modules"
            | "target"
            | "build"
            | "dist"
            | "out"
            | "obj"
            | "bin"
            | "cmake-build-debug"
            | "cmake-build-release"
            // 非代码目录：许可证 / 文档 / 示例 / 测试里没有可编译单元，
            // 混进来的 .txt / .lib 只会污染编译命令行。
            | "licenses"
            | "license"
            | "docs"
            | "doc"
            | "share"
            | "examples"
            | "example"
            | "samples"
            | "sample"
            | "tests"
            | "test"
    ) || name.starts_with('.')
}

/// 收集 src/ 下所有 C++ 源文件（**递归**，含多级子目录）。
///
/// 多文件工程（main.cpp + math_utils.cpp，甚至 src/core/math.cpp）必须全部进 g++ 命令行，
/// 漏一个就是 `undefined reference to ...`，AI 改到天荒地老也修不好。
/// 目录深度上限 16 层、单次最多 512 个文件，防御异常工程把命令撑爆。
pub fn collect_sources(root: &Path) -> Vec<PathBuf> {
    let src = root.join("src");
    let mut out = Vec::new();
    if !src.is_dir() {
        return out;
    }
    walk_cpp(&src, 0, &mut out);
    out.sort();
    out.dedup();
    out
}

/// 递归主体：先收本层 .cpp，再进子目录。
fn walk_cpp(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    const MAX_DEPTH: usize = 16;
    const MAX_FILES: usize = 512;
    if depth > MAX_DEPTH || out.len() >= MAX_FILES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut subdirs: Vec<PathBuf> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if path.is_dir() {
            if !is_skipped_dir(&name) {
                subdirs.push(path);
            }
            continue;
        }
        if !path.is_file() || !is_cpp_unit(&path) {
            continue;
        }
        // 备份/临时文件（main.cpp.bak、math_utils.cpp.orig）不参与编译
        let lower = name.to_ascii_lowercase();
        if lower.contains(".bak") || lower.contains(".orig") || lower.contains(".tmp") {
            continue;
        }
        out.push(path);
        if out.len() >= MAX_FILES {
            return;
        }
    }
    // 子目录排序后再递归：保证同一工程每次构建的文件顺序稳定（可复现）
    subdirs.sort();
    for d in subdirs {
        walk_cpp(&d, depth + 1, out);
    }
}

/// 收集 src/ 下所有头文件所在目录（含 src/ 本身），用于给 g++ 追加 -I。
/// 子目录里的 `#include "math_utils.h"` 能否解析，全靠这些 -I。
pub fn collect_include_dirs(root: &Path) -> Vec<PathBuf> {
    const HEADER_EXT: [&str; 6] = ["h", "hpp", "hxx", "hh", "inl", "ipp"];
    let src = root.join("src");
    let mut dirs: Vec<PathBuf> = vec![src.clone()];
    if !src.is_dir() {
        return dirs;
    }
    fn walk(dir: &Path, depth: usize, dirs: &mut Vec<PathBuf>) {
        if depth > 16 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut subdirs: Vec<PathBuf> = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if path.is_dir() {
                if !is_skipped_dir(&name) {
                    subdirs.push(path);
                }
            } else if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
                if HEADER_EXT.iter().any(|h| ext.eq_ignore_ascii_case(h)) {
                    if !dirs.iter().any(|d| d == dir) {
                        dirs.push(dir.to_path_buf());
                    }
                }
            }
        }
        subdirs.sort();
        for d in subdirs {
            walk(&d, depth + 1, dirs);
        }
    }
    walk(&src, 0, &mut dirs);
    dirs.sort();
    dirs.dedup();
    dirs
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

    /// 多文件工程：src/ 子目录里的 .cpp 必须被递归收进来（math_utils.cpp 漏掉就是 undefined reference）。
    #[test]
    fn collect_sources_walks_subdirectories() {
        let dir = tmp_dir("sources-nested");
        std::fs::create_dir_all(dir.join("src").join("core")).unwrap();
        std::fs::create_dir_all(dir.join("src").join("util").join("math")).unwrap();
        std::fs::write(dir.join("src").join("main.cpp"), b"x").unwrap();
        std::fs::write(dir.join("src").join("core").join("math_utils.cpp"), b"x").unwrap();
        std::fs::write(dir.join("src").join("util").join("math").join("vec.cxx"), b"x").unwrap();
        std::fs::write(dir.join("src").join("core").join("math_utils.h"), b"x").unwrap();

        let names: Vec<String> = collect_sources(&dir)
            .iter()
            .map(|p| {
                p.strip_prefix(dir.join("src"))
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/")
            })
            .collect();
        assert_eq!(
            names,
            vec!["core/math_utils.cpp", "main.cpp", "util/math/vec.cxx"],
            "必须递归收集全部 .cpp，且 .h 不单独参与编译"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 构建产物 / 依赖目录 / 备份文件绝不能进编译命令行
    #[test]
    fn collect_sources_skips_build_dirs_and_backups() {
        let dir = tmp_dir("sources-skip");
        for sub in ["src", "src/node_modules", "src/build", "src/target", "src/.git"] {
            std::fs::create_dir_all(dir.join(sub)).unwrap();
        }
        std::fs::write(dir.join("src").join("main.cpp"), b"x").unwrap();
        std::fs::write(dir.join("src").join("main.cpp.bak"), b"x").unwrap();
        std::fs::write(dir.join("src").join("node_modules").join("dep.cpp"), b"x").unwrap();
        std::fs::write(dir.join("src").join("build").join("gen.cpp"), b"x").unwrap();
        std::fs::write(dir.join("src").join("target").join("t.cpp"), b"x").unwrap();
        std::fs::write(dir.join("src").join(".git").join("g.cpp"), b"x").unwrap();

        let names: Vec<String> = collect_sources(&dir)
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, vec!["main.cpp"]);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 头文件所在目录要进 -I 列表，否则子目录里的 #include "math_utils.h" 解析不到
    #[test]
    fn include_dirs_cover_header_subdirectories() {
        let dir = tmp_dir("include-dirs");
        std::fs::create_dir_all(dir.join("src").join("core")).unwrap();
        std::fs::write(dir.join("src").join("core").join("math_utils.h"), b"x").unwrap();
        std::fs::write(dir.join("src").join("main.cpp"), b"x").unwrap();

        let dirs = collect_include_dirs(&dir);
        assert!(dirs.contains(&dir.join("src")), "src/ 本身必须在 -I 里");
        assert!(
            dirs.contains(&dir.join("src").join("core")),
            "含头文件的子目录必须在 -I 里"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 平台自身源码目录必须被识别：否则构建默认输出 <root>/dist 会污染 app/dist。
    #[test]
    fn platform_source_reason_hits_own_tauri_source() {
        let dir = tmp_dir("platform-source");
        std::fs::create_dir_all(dir.join("src-tauri")).unwrap();
        std::fs::write(
            dir.join("src-tauri").join("tauri.conf.json"),
            br#"{"productName":"WebToExeLhm","identifier":"com.liuhongming88.webtoexelhm"}"#,
        )
        .unwrap();
        assert!(
            platform_source_reason(&dir).is_some(),
            "带平台标识的 src-tauri/tauri.conf.json 必须判为平台源码目录"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 平台仓库根（app/src-tauri）同样要识别。
    #[test]
    fn platform_source_reason_hits_repo_root() {
        let dir = tmp_dir("platform-repo");
        std::fs::create_dir_all(dir.join("app").join("src-tauri")).unwrap();
        std::fs::write(
            dir.join("app").join("src-tauri").join("tauri.conf.json"),
            br#"{"identifier":"com.liuhongming88.webtoexelhm"}"#,
        )
        .unwrap();
        assert!(platform_source_reason(&dir).is_some());
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 用户自己的普通 Tauri 工程不能被误判成平台源码。
    #[test]
    fn platform_source_reason_ignores_user_tauri_project() {
        let dir = tmp_dir("user-tauri");
        std::fs::create_dir_all(dir.join("src-tauri")).unwrap();
        std::fs::write(
            dir.join("src-tauri").join("tauri.conf.json"),
            br#"{"productName":"MyApp","identifier":"com.example.myapp"}"#,
        )
        .unwrap();
        assert!(platform_source_reason(&dir).is_none());
        std::fs::remove_dir_all(&dir).ok();
    }
}
