//! 语法预检门禁：AI 代码落盘后、全量 g++ 构建前，先逐文件 `g++ -fsyntax-only` 快检。
//!
//! 设计原则（finish 后强制验证）：**门禁只拦「确定的语法错误」**。
//! 任何工具链异常（找不到 g++、单文件超时、进程启动失败）一律放行 ok=true，
//! 绝不能让门禁本身卡死编译流水线——它拦下的每一轮全量构建都是净省的。
//!
//! 与 builder::cpp17 复用同一套解析与参数约定：
//! - g++ 来源：ToolchainManager（内置安装记录 → 系统 MinGW 探测），兜底直连
//!   %APPDATA%/WebToExeLhm/toolchains/<install_dir>/bin/g++.exe，最后扫 PATH；
//! - 字符集：与编译流水线一致带 `-finput-charset=UTF-8`（UTF-8 中文注释不误报），
//!   语法检查不产出可执行文件，无需 -fexec-charset；
//! - -I：src/ 本身 + 所有含头文件的子目录（security::collect_include_dirs）。

use crate::error::AppError;
use crate::security;
use crate::toolchain::{Manifest, ToolchainManager};
use crate::AppState;
use serde::Serialize;
use std::path::{Path, PathBuf};
use tokio::time::Duration;

/// 工具链 id（与构建流水线同源，manifest 中的 mingw64-cpp17）
const TOOLCHAIN_ID: &str = "mingw64-cpp17";
/// 单文件语法检查超时：超时放行（ok=true、errors 空），不阻塞主流程
const PER_FILE_TIMEOUT: Duration = Duration::from_secs(10);
/// 并发上限：同时最多 8 个 g++ 进程，避免门禁把 CPU 吃满
const MAX_CONCURRENCY: usize = 8;
/// 每文件返回的错误行上限（g++ 的 note/caret 行很啰嗦，只回 error: 行也要封顶）
const MAX_ERROR_LINES: usize = 30;

/// 单文件语法检查结果。`file` 为相对项目根的正斜杠路径（如 `src/main.cpp`）。
#[derive(Debug, Clone, Serialize)]
pub struct SyntaxFileReport {
    pub file: String,
    pub ok: bool,
    /// stderr 中含 `error:` 的原始行（保留行号），每文件最多 30 行
    pub errors: Vec<String>,
}

/// 整体语法检查报告。`ok=false` 表示存在确定的语法错误，应当拦截全量构建。
#[derive(Debug, Clone, Serialize)]
pub struct SyntaxReport {
    pub ok: bool,
    pub files: Vec<SyntaxFileReport>,
    pub duration_ms: u64,
    /// 实际参与检查的文件数；0 = 没跑（无源文件或 g++ 不可用，前端据此区分放行原因）
    pub checked: u32,
}

/// syntax_check({ root, file? }) -> SyntaxReport
///
/// AI 代码落盘后的第一道门禁：逐文件 `g++ -fsyntax-only` 快检（10s 超时/文件，
/// 8 并发），拦截明显语法错误，避免浪费整轮完整构建。门禁自身任何异常都放行。
///
/// `file`（可选）为相对项目根的单文件路径：传入时只检查这一个文件（写后增量验证用，
/// 避免每次落盘都触发全项目 8 并发 g++）。缺省则扫全部源文件。
#[tauri::command]
pub async fn syntax_check(
    state: tauri::State<'_, AppState>,
    root: String,
    file: Option<String>,
) -> Result<SyntaxReport, AppError> {
    let root = security::validate_project_root(&root)?;
    let gpp = find_gpp(&state.manifest);
    Ok(run_syntax_check(&root, gpp, file).await)
}

/// 解析 g++.exe：与构建流水线同源（ToolchainManager），外加两级兜底。
/// 找不到返回 None（调用方放行，绝不因工具链缺失把门禁变成拦路虎）。
fn find_gpp(manifest: &Manifest) -> Option<PathBuf> {
    // 1. 完整解析链：installed.json 安装记录 → 系统 MinGW（PATH / 常见目录）探测
    if let Ok(p) = ToolchainManager::new().gpp_path(TOOLCHAIN_ID, manifest) {
        if p.is_file() {
            return Some(p);
        }
    }
    // 2. 直连内置安装目录（installed.json 损坏 / 记录丢失但文件还在）
    if let Some(spec) = manifest.toolchains.get(TOOLCHAIN_ID) {
        if let Some(exes) = &spec.executables {
            let p = crate::toolchain::manager::app_data_root()
                .join(&spec.install_dir)
                .join(&exes.gpp);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    // 3. 扫 PATH
    if let Some(path_env) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_env) {
            let g = dir.join("g++.exe");
            if g.is_file() {
                return Some(g);
            }
        }
    }
    None
}

/// 门禁主体：收集 src/ 全部 .cpp，8 并发逐文件语法检查。
/// `file`（可选）传入时只检查该单文件（写后增量验证），并做目录逃逸防护。
pub async fn run_syntax_check(root: &Path, gpp: Option<PathBuf>, file: Option<String>) -> SyntaxReport {
    let started = std::time::Instant::now();
    let pass_all = |files: Vec<SyntaxFileReport>, checked: u32| SyntaxReport {
        ok: true,
        files,
        duration_ms: started.elapsed().as_millis() as u64,
        checked,
    };

    // 工具链不可用 / 没有源文件：放行（ok=true、checked=0，前端拿到 0 就知道没跑）
    let Some(gpp) = gpp else {
        return pass_all(Vec::new(), 0);
    };

    // 单文件模式：只检查指定文件。路径规范化后必须仍落在 root 内，否则放行（不拦）。
    let sources = match file {
        Some(f) => {
            let rel = Path::new(&f);
            if rel.is_absolute() {
                return pass_all(Vec::new(), 0);
            }
            let joined = root.join(rel);
            // 规范化根与目标，防 `../` 逃逸；任何失败都按工具链异常放行
            let (Ok(root_c), Ok(target_c)) = (dunce::canonicalize(root), dunce::canonicalize(&joined))
            else {
                return pass_all(Vec::new(), 0);
            };
            if !target_c.starts_with(&root_c) || !target_c.is_file() {
                return pass_all(Vec::new(), 0);
            }
            vec![joined]
        }
        None => {
            let s = security::collect_sources(root);
            if s.is_empty() {
                return pass_all(Vec::new(), 0);
            }
            s
        }
    };

    let includes = security::collect_include_dirs(root);
    let path_env = mingw_path_env(&gpp);
    let checked = sources.len() as u32;

    use futures_util::StreamExt;
    let mut reports: Vec<SyntaxFileReport> = futures_util::stream::iter(sources)
        .map(|file| check_file(&gpp, &path_env, root, file, &includes))
        .buffer_unordered(MAX_CONCURRENCY)
        .collect()
        .await;
    // buffer_unordered 返回完成序，按文件名排序保证报告稳定可复现
    reports.sort_by(|a, b| a.file.cmp(&b.file));

    let ok = reports.iter().all(|r| r.ok);
    SyntaxReport {
        ok,
        files: reports,
        duration_ms: started.elapsed().as_millis() as u64,
        checked,
    }
}

/// 单文件检查：`g++ -fsyntax-only -std=c++17 -finput-charset=UTF-8 -I ... <file>`。
/// 超时 / 启动失败 / 非语法类退出（stderr 无 error: 行）一律 ok=true 放行。
async fn check_file(
    gpp: &Path,
    path_env: &std::ffi::OsStr,
    root: &Path,
    file: PathBuf,
    includes: &[PathBuf],
) -> SyntaxFileReport {
    let rel = display_path(root, &file);
    let report = |ok: bool, errors: Vec<String>| SyntaxFileReport {
        file: rel,
        ok,
        errors,
    };

    let mut cmd = tokio::process::Command::new(gpp);
    // 与编译流水线一致：源码按 UTF-8 读入（中文注释不误报）；
    // 语法检查不生成可执行文件，统一不带 -fexec-charset。
    cmd.args(["-fsyntax-only", "-std=c++17", "-finput-charset=UTF-8"]);
    // -I src 是底线；含头文件的子目录也要进 -I，否则 #include "math_utils.h" 误报
    for inc in includes {
        cmd.arg("-I").arg(dunce::simplified(inc));
    }
    cmd.arg(dunce::simplified(&file));
    cmd.env("PATH", path_env);
    cmd.current_dir(dunce::simplified(root));
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());
    // 超时取消 future 时杀掉 g++，不留孤儿进程
    cmd.kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：语法检查不该闪控制台黑框

    match tokio::time::timeout(PER_FILE_TIMEOUT, cmd.output()).await {
        // 超时：工具链异常，放行不阻塞
        Err(_) => report(true, Vec::new()),
        // 启动失败：工具链异常，放行
        Ok(Err(_)) => report(true, Vec::new()),
        Ok(Ok(out)) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            let errors = extract_error_lines(&stderr);
            // 只拦「确定的语法错误」：stderr 有 error: 行才算失败。
            // 退出码非零但没有 error: 行（DLL 缺失 / cc1plus 崩溃等）视为工具链异常，放行。
            report(errors.is_empty(), errors)
        }
    }
}

/// 从 stderr 提取含 `error:` 的原始行（保留 g++ 的文件名与行号），封顶 30 行。
fn extract_error_lines(stderr: &str) -> Vec<String> {
    stderr
        .lines()
        .map(str::trim)
        .filter(|l| l.contains("error:"))
        .take(MAX_ERROR_LINES)
        .map(|l| l.to_string())
        .collect()
}

/// 相对项目根的正斜杠路径（前端展示 / 测试断言用），strip 失败退回绝对路径。
fn display_path(root: &Path, file: &Path) -> String {
    file.strip_prefix(root)
        .unwrap_or(file)
        .to_string_lossy()
        .replace('\\', "/")
}

/// 把 MinGW 的 bin/ prepend 到 PATH（cc1plus 等子进程依赖它找自身 DLL），与 cpp17 构建一致。
fn mingw_path_env(gpp: &Path) -> std::ffi::OsString {
    let mut list = vec![gpp.parent().unwrap_or(Path::new("")).to_path_buf()];
    if let Some(p) = std::env::var_os("PATH") {
        list.extend(std::env::split_paths(&p));
    }
    std::env::join_paths(list).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("webtoexe-syntax-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 测试依赖真实 g++（内置安装 %APPDATA%/WebToExeLhm/toolchains/mingw64-13.2.0 或系统 PATH）
    fn test_gpp() -> PathBuf {
        let manifest = crate::toolchain::Manifest::builtin().expect("内置清单必须有效");
        find_gpp(&manifest).expect("测试机必须装有 MinGW（内置安装或系统 PATH）")
    }

    /// 好文件（#include <iostream> + int main）→ ok=true
    #[tokio::test]
    async fn good_file_passes() {
        // 真起 g++：必须与 abort 用例（按白名单强杀 g++）互斥，否则并行时被强杀（stderr 空）
        let _guard = crate::test_guard::toolchain();
        let dir = tmp_dir("good");
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(
            dir.join("src").join("main.cpp"),
            "#include <iostream>\nint main() { std::cout << \"ok\" << std::endl; return 0; }\n",
        )
        .unwrap();

        let report = run_syntax_check(&dir, Some(test_gpp()), None).await;
        assert!(report.ok, "files={:?}", report.files);
        assert_eq!(report.checked, 1);
        assert_eq!(report.files.len(), 1);
        assert!(report.files[0].ok);
        assert!(report.files[0].errors.is_empty());
        assert_eq!(report.files[0].file, "src/main.cpp");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 坏文件（int main( {）→ ok=false，errors 含 "error:"
    #[tokio::test]
    async fn bad_file_fails_with_error_lines() {
        let _guard = crate::test_guard::toolchain();
        let dir = tmp_dir("bad");
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src").join("main.cpp"), "int main( {\n").unwrap();

        let report = run_syntax_check(&dir, Some(test_gpp()), None).await;
        assert!(!report.ok);
        assert!(!report.files[0].errors.is_empty(), "必须带回 error: 行");
        assert!(
            report.files[0].errors.iter().all(|e| e.contains("error:")),
            "errors={:?}",
            report.files[0].errors
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 多文件一好一坏 → 整体 ok=false，好文件自身 ok=true
    #[tokio::test]
    async fn mixed_files_report_per_file_result() {
        let _guard = crate::test_guard::toolchain();
        let dir = tmp_dir("mixed");
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(
            dir.join("src").join("good.cpp"),
            "#include <iostream>\nint main() { std::cout << 1 << std::endl; }\n",
        )
        .unwrap();
        std::fs::write(dir.join("src").join("bad.cpp"), "int main( {\n").unwrap();

        let report = run_syntax_check(&dir, Some(test_gpp()), None).await;
        assert!(!report.ok);
        assert_eq!(report.checked, 2);
        let good = report
            .files
            .iter()
            .find(|f| f.file == "src/good.cpp")
            .unwrap();
        let bad = report
            .files
            .iter()
            .find(|f| f.file == "src/bad.cpp")
            .unwrap();
        assert!(good.ok);
        assert!(good.errors.is_empty());
        assert!(!bad.ok);
        assert!(bad.errors.iter().any(|e| e.contains("error:")));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 单文件模式（P1-6）：file=Some 只检查该文件，不扫全项目；逃逸路径放行
    #[tokio::test]
    async fn single_file_mode_checks_only_that_file() {
        let _guard = crate::test_guard::toolchain();
        let dir = tmp_dir("single");
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src").join("good.cpp"), "#include <iostream>\nint main() { std::cout << 1; }\n").unwrap();
        std::fs::write(dir.join("src").join("bad.cpp"), "int main( {\n").unwrap();

        // 只查 good.cpp → ok=true，checked=1
        let report = run_syntax_check(&dir, Some(test_gpp()), Some("src/good.cpp".into())).await;
        assert!(report.ok);
        assert_eq!(report.checked, 1);
        assert_eq!(report.files.len(), 1);
        assert_eq!(report.files[0].file, "src/good.cpp");
        assert!(report.files[0].ok);

        // 只查 bad.cpp → ok=false，且只报 bad.cpp
        let report = run_syntax_check(&dir, Some(test_gpp()), Some("src/bad.cpp".into())).await;
        assert!(!report.ok);
        assert_eq!(report.checked, 1);
        assert_eq!(report.files[0].file, "src/bad.cpp");

        // 逃逸路径（../outside.cpp）→ 放行 checked=0，不越界
        let report = run_syntax_check(&dir, Some(test_gpp()), Some("../outside.cpp".into())).await;
        assert!(report.ok);
        assert_eq!(report.checked, 0);

        std::fs::remove_dir_all(&dir).ok();
    }

    /// src 为空 → ok=true, checked=0
    #[tokio::test]
    async fn empty_src_is_ok_with_zero_checked() {        let dir = tmp_dir("empty");
        std::fs::create_dir_all(&dir).unwrap();

        let report = run_syntax_check(&dir, Some(test_gpp()), None).await;
        assert!(report.ok);
        assert_eq!(report.checked, 0);
        assert!(report.files.is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 找不到 g++ → ok=true、files 空、checked=0（放行，门禁不当拦路虎）
    #[tokio::test]
    async fn missing_gpp_passes_through() {
        let dir = tmp_dir("nogpp");
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src").join("main.cpp"), "int main( {\n").unwrap();

        let report = run_syntax_check(&dir, None, None).await;
        assert!(report.ok);
        assert_eq!(report.checked, 0);
        assert!(report.files.is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    /// UTF-8 中文注释/字符串不误报（-finput-charset=UTF-8 的直接回归）
    #[tokio::test]
    async fn utf8_chinese_comment_does_not_false_fail() {
        let _guard = crate::test_guard::toolchain();
        let dir = tmp_dir("cjk");
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(
            dir.join("src").join("main.cpp"),
            "// 中文注释：计算器\n#include <iostream>\nint main() {\n    int 结果 = 1 + 2; // 加法\n    std::cout << \"你好，世界\" << 结果 << std::endl;\n    return 0;\n}\n",
        )
        .unwrap();

        let report = run_syntax_check(&dir, Some(test_gpp()), None).await;
        assert!(report.ok, "files={:?}", report.files);
        assert!(report.files[0].ok, "errors={:?}", report.files[0].errors);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// error 行过滤器：只留含 error: 的行，封顶 30
    #[test]
    fn error_line_filter_keeps_error_lines_capped_at_30() {
        let mut stderr = String::new();
        for i in 0..40 {
            stderr.push_str(&format!("main.cpp:{i}:5: error: fake error {i}\n"));
            stderr.push_str(&format!("main.cpp:{i}: note: noise {i}\n"));
        }
        let lines = extract_error_lines(&stderr);
        assert_eq!(lines.len(), 30, "封顶 30 行");
        assert!(lines.iter().all(|l| l.contains("error:")));
        assert!(!lines.iter().any(|l| l.contains("note:")));

        // 纯 note / 空输出：不算确定错误
        assert!(extract_error_lines("main.cpp:1:2: note: something\n").is_empty());
        assert!(extract_error_lines("").is_empty());
    }
}
