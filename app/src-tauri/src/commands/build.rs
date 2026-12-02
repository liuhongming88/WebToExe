//! 构建相关命令。

use crate::builder::{Cpp17Builder, PythonBuilder, WebExeBuilder};
use crate::error::AppError;
use crate::toolchain::ToolchainManager;
use crate::AppState;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::Manager;

/// 载体契约守卫（V9.0）：声明 Web 类构建（web_exe / html_apk），磁盘却只有 C/C++ 源码时，
/// fail-closed 返回 `DELIVERY_CONTRACT_VIOLATION`，杜绝"网页/大屏被洗成原生 exe"。
fn guard_web_carrier(
    declared_web: bool,
    has_html: bool,
    has_cpp: bool,
    has_py: bool,
) -> Result<(), (&'static str, &'static str)> {
    if declared_web && !has_html && has_cpp && !has_py {
        return Err((
            "DELIVERY_CONTRACT_VIOLATION",
            "交付契约要求 Web/H5 载体，但 src/ 只有 C/C++ 源码：请改用 index.html，不要以 C++ 冒充网页/大屏",
        ));
    }
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildStart {
    pub build_id: String,
}

#[derive(Debug, Serialize)]
pub struct SimpleOk {
    pub ok: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAsResult {
    pub saved: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub stdout: String,
    pub stderr: String,
    pub duration_ms: u64,
    /// 是否检测到交互提示（「请输入」「按 1」等）
    pub interactive: bool,
    /// 是否已自动写入预设输入 / 回车
    pub input_sent: bool,
    /// 异常秒退：退出码 0、运行不足 0.5 秒且没有任何 stdout（通常缺少主循环）
    pub instant_exit: bool,
    /// 子进程 pid（0 = 未能拿到）
    pub pid: u32,
    /// 模块四 · 深度探针：GUI 分支下在 Kill 之前抓一次窗口像素；未开启时为 None
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pixels: Option<crate::commands::gui_probe::WindowPixels>,
    /// G07 产物探活：超时驻留时在 Kill 之前读到的最大可见窗口标题（控制台程序为 None）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_title: Option<String>,
}

/// 读取管道分片并实时推给主循环（探针 / 测试用例共用）。
async fn probe_pump<R>(
    r: Option<R>,
    tag: &'static str,
    tx: tokio::sync::mpsc::UnboundedSender<(&'static str, String)>,
) where
    R: tokio::io::AsyncRead + Unpin,
{
    use tokio::io::AsyncReadExt;
    let Some(mut stream) = r else { return };
    let mut buf = [0u8; 4096];
    loop {
        match stream.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => {
                if tx
                    .send((tag, String::from_utf8_lossy(&buf[..n]).to_string()))
                    .is_err()
                {
                    break;
                }
            }
            Err(_) => break,
        }
    }
}

/// AI 自动测试用例（模块三）：由副大脑根据源码生成。
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestCase {
    pub input: String,
    pub expected_output: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaseResult {
    pub input: String,
    pub expected_output: String,
    pub actual_output: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub stderr: String,
    pub passed: bool,
    pub timed_out: bool,
    pub exit_code: Option<i32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestSuiteResult {
    pub total: usize,
    pub passed: usize,
    pub failed: usize,
    pub cases: Vec<CaseResult>,
}

/// 平台注入噪声剥离：`[SYS]` 会为防秒退在 main 结尾物理注入 `system("pause")` /
/// `cin.get()`，程序退出时会多打印一行「Press any key to continue . . .」。
/// 这行不是被测逻辑，`[AGENT]` 判题若把它当成输出差异就是平台自己跟自己打架
/// （左右互搏：SYS 加的好代码被 AGENT 判失败 → 无限重写）。判题前统一剥掉。
fn strip_blocking_noise(text: &str) -> String {
    text.lines()
        .filter(|l| {
            let low = l.to_lowercase();
            !(low.contains("press any key") || l.contains("按任意键") || l.contains("按任意键继续"))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 归一化输出：统一 CRLF、去掉每行尾空白与首尾空行。
fn normalize_output(text: &str) -> String {
    text.replace("\r\n", "\n")
        .lines()
        .map(|l| l.trim_end())
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

/// 判定输出是否符合期望：按行窗口比对（允许程序额外打印提示语），
/// 避免直接用 contains 造成「提示语里刚好出现数字」的误判。
///
/// 判题口径与 `[SYS]` 注入统一：
/// 1. 先剥离 `system("pause")` 产生的「Press any key / 按任意键继续」噪声；
/// 2. 允许交互程序带 `> ` 提示符——同一行去掉提示符前缀后再参与比对。
fn output_matches(actual: &str, expected: &str) -> bool {
    let actual_norm = strip_blocking_noise(&normalize_output(actual));
    let expected_norm = strip_blocking_noise(&normalize_output(expected));
    let a: Vec<String> = actual_norm
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .flat_map(|l| {
            let mut v = vec![l.to_string()];
            if let Some(rest) = l.strip_prefix('>') {
                let r = rest.trim_start_matches(|c: char| c == ' ' || c == '>');
                if !r.is_empty() {
                    v.push(r.to_string());
                }
            }
            v
        })
        .collect();
    let e: Vec<String> = expected_norm
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .map(|l| l.to_string())
        .collect();
    if e.is_empty() || a.len() < e.len() {
        return false;
    }
    a.windows(e.len()).any(|w| w == e.as_slice())
}

/// run_test_cases({ path, cases, timeoutMs? }) -> 逐条运行并比对 stdout
///
/// 每条用例独立启动进程，立即写入 stdin 后关闭（程序读到 EOF 自然退出），
/// 超时未退出时 Kill；stdout 与 expectedOutput 做归一化行比对。
#[tauri::command]
pub async fn run_test_cases(
    path: String,
    cases: Vec<TestCase>,
    timeout_ms: Option<u64>,
) -> Result<TestSuiteResult, AppError> {
    use std::os::windows::process::CommandExt;
    use tokio::io::AsyncWriteExt;

    const LIMIT: usize = 64 * 1024;

    let exe = std::path::PathBuf::from(&path);
    if !exe.is_file() || !path.to_ascii_lowercase().ends_with(".exe") {
        return Err(AppError::new("PROBE_INVALID", "产物不存在，无法运行测试"));
    }
    // PyInstaller 单文件模式首次启动要解压，默认给 8 秒
    let timeout_ms = timeout_ms.unwrap_or(8000).clamp(1000, 20000);

    let mut results: Vec<CaseResult> = Vec::new();
    for case in cases.iter().take(10) {
        let mut cmd = tokio::process::Command::new(&exe);
        cmd.stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        if let Some(dir) = exe.parent() {
            cmd.current_dir(dir);
        }
        cmd.as_std_mut().creation_flags(0x0800_0000);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                results.push(CaseResult {
                    input: case.input.clone(),
                    expected_output: case.expected_output.clone(),
                    actual_output: String::new(),
                    stderr: format!("启动失败：{e}"),
                    passed: false,
                    timed_out: false,
                    exit_code: None,
                });
                continue;
            }
        };

        // 写入测试输入并立刻关闭 stdin，避免程序一直等待
        let mut payload = case.input.clone();
        if !payload.ends_with('\n') {
            payload.push('\n');
        }
        if let Some(mut si) = child.stdin.take() {
            let _ = si.write_all(payload.as_bytes()).await;
            let _ = si.flush().await;
        }

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(&'static str, String)>();
        tokio::spawn(probe_pump(child.stdout.take(), "out", tx.clone()));
        tokio::spawn(probe_pump(child.stderr.take(), "err", tx.clone()));
        drop(tx);

        let mut stdout = String::new();
        let mut stderr = String::new();
        let mut exit_code: Option<i32> = None;
        let mut timed_out = false;
        let deadline = tokio::time::sleep(std::time::Duration::from_millis(timeout_ms));
        tokio::pin!(deadline);

        loop {
            tokio::select! {
                chunk = rx.recv() => {
                    if let Some((tag, text)) = chunk {
                        if tag == "out" {
                            if stdout.len() < LIMIT { stdout.push_str(&text); }
                        } else if stderr.len() < LIMIT {
                            stderr.push_str(&text);
                        }
                    }
                }
                status = child.wait() => {
                    if let Ok(s) = status { exit_code = s.code(); }
                    break;
                }
                _ = &mut deadline => {
                    let _ = child.kill().await;
                    timed_out = true;
                    break;
                }
            }
        }
        let _ = tokio::time::timeout(std::time::Duration::from_millis(200), async {
            while let Some((tag, text)) = rx.recv().await {
                if tag == "out" {
                    if stdout.len() < LIMIT {
                        stdout.push_str(&text);
                    }
                } else if stderr.len() < LIMIT {
                    stderr.push_str(&text);
                }
            }
        })
        .await;

        let passed = output_matches(&stdout, &case.expected_output);
        results.push(CaseResult {
            input: case.input.clone(),
            expected_output: case.expected_output.clone(),
            actual_output: stdout,
            stderr,
            passed,
            timed_out,
            exit_code,
        });
    }

    let total = results.len();
    let passed = results.iter().filter(|c| c.passed).count();
    Ok(TestSuiteResult {
        total,
        passed,
        failed: total - passed,
        cases: results,
    })
}

/// src/ 下是否存在指定后缀的源码（最多递归 3 层）
fn has_source_ext(dir: &std::path::Path, exts: &[&str]) -> bool {
    fn walk(dir: &std::path::Path, exts: &[&str], depth: u8) -> bool {
        let Ok(rd) = std::fs::read_dir(dir) else {
            return false;
        };
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                if depth < 3 && walk(&p, exts, depth + 1) {
                    return true;
                }
            } else if let Some(ext) = p.extension().and_then(|e| e.to_str()) {
                if exts.iter().any(|x| x.eq_ignore_ascii_case(ext)) {
                    return true;
                }
            }
        }
        false
    }
    walk(dir, exts, 0)
}

/// 清理前备份目录（相对项目根）：被清掉的旧源码/旧产物先移到这里，用户可随时找回。
const BACKUP_DIR: &str = ".wte-backup";

/// 生成本次清理的备份目录：`<root>/.wte-backup/<unix_ts>/`。
/// 同一秒内多次清理时追加序号，避免互相覆盖。
fn backup_dir_for(root: &std::path::Path) -> std::path::PathBuf {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let base = root.join(BACKUP_DIR);
    let mut target = base.join(ts.to_string());
    let mut n = 1;
    while target.exists() {
        target = base.join(format!("{ts}-{n}"));
        n += 1;
    }
    target
}

/// 把单个文件移入备份目录（保留相对 root 的路径）。
/// 同分区走 rename；跨分区或文件被占用时退化为「复制 + 删除」；
/// 复制也失败时返回 false 且**不动原文件**，宁可少清理也不误删。
fn move_to_backup(
    file: &std::path::Path,
    root: &std::path::Path,
    backup: &std::path::Path,
) -> bool {
    let rel = match file.strip_prefix(root) {
        Ok(r) => r,
        Err(_) => return false,
    };
    let dest = backup.join(rel);
    if let Some(parent) = dest.parent() {
        if std::fs::create_dir_all(parent).is_err() {
            return false;
        }
    }
    if std::fs::rename(file, &dest).is_ok() {
        return true;
    }
    if std::fs::copy(file, &dest).is_err() {
        return false;
    }
    std::fs::remove_file(file).is_ok()
}

/// 语言物理绝缘 + 入口源文件名跟随需求：写入新代码前清理 src/ 里其它语言的残留源码。
/// **清理前一律先备份**到 `.wte-backup/<时间戳>/`，绝不直接物理删除。
///
/// 【D8 修复】不再清空 dist/：旧逻辑在清语言残留时顺手把 dist 里的历史 exe 也搬走，
/// 真机实测用户上一轮的 `3d迷宫游戏.exe` 被平台自己删掉。产物是否属于本轮由构建返回的
/// output_path 决定（builder 用本轮 product_name 精确定位），不依赖「清空 dist」来防混淆。
///
/// `entry` 是需求点名的入口源文件名（如 `snake.cpp`，由「新建 src/snake.cpp」解析而来）：
/// 若它合法、尚不存在，而 src/main.cpp 存在，就把 main.cpp 改名为它 —— AI 之后就地写这个文件，
/// 磁盘结构与用户措辞一致，就不用再靠结论撒谎来「对齐」。
#[tauri::command]
pub async fn prepare_project_src(
    root: String,
    language: String,
    entry: Option<String>,
) -> Result<PrepareSrcResult, AppError> {
    let root_path = crate::security::validate_project_root(&root)?;
    // 【防误删】项目根是源码工程 / 安装目录时，直接跳过改名与清理，绝不动里面的任何文件。
    // 真机教训：项目根误设为源码工程本体或安装目录时，切语言会把 app/src 的源码整体搬进
    // .wte-backup，看起来像「代码被删了」。宁可少清理也不误删。
    if looks_like_source_tree_or_install(&root_path) {
        return Ok(PrepareSrcResult {
            removed: 0,
            entry: None,
        });
    }
    // 先改名再清理：清理会按语言把其它语言的源码移进备份，main.cpp 很可能就是被
    // 清走的那个（skills.language 残留 html 的历史问题），先改名能保住入口文件。
    let renamed = entry
        .as_deref()
        .and_then(|e| rename_entry_source(&root_path.join("src"), e));
    let removed = prepare_src_blocking(&root_path, &language)
        .map_err(|e| AppError::new("PREPARE_SRC_FAILED", format!("清理旧源码失败：{e}")))?;
    Ok(PrepareSrcResult {
        removed,
        entry: renamed,
    })
}

/// prepare_project_src 的返回值：清掉的残留数 + 真正改名成功的入口文件名（None=没改）。
#[derive(serde::Serialize)]
pub struct PrepareSrcResult {
    pub removed: usize,
    pub entry: Option<String>,
}

/// 把 src/main.cpp 改名成需求点名的名字。只接受单层、`*.cpp` 的纯文件名，
/// 拒绝路径分隔符与 `..`，避免需求里的怪字符串写到 src 外面去。
/// 返回真正落到的新文件名；任何前置条件不满足都返回 None（调用方不得据此宣称已改名）。
fn rename_entry_source(src: &std::path::Path, entry: &str) -> Option<String> {
    let name = entry.trim();
    if name.is_empty() || name.contains('/') || name.contains('\\') || name.contains("..") {
        return None;
    }
    if !name.to_ascii_lowercase().ends_with(".cpp") {
        return None;
    }
    if name.eq_ignore_ascii_case("main.cpp") {
        return None;
    }
    let want = src.join(name);
    if want.exists() {
        return None;
    }
    let cur = src.join("main.cpp");
    if !cur.is_file() {
        return None;
    }
    std::fs::rename(&cur, &want).ok()?;
    Some(name.to_string())
}

/// 判断 root 是否像「源码工程本体 / 安装目录」而非 AI 生成项目的空目录。
/// 命中即跳过语言清理，绝不把里面的源码搬进 .wte-backup（用户强调：切忌删除硬盘内容）。
fn looks_like_source_tree_or_install(root: &std::path::Path) -> bool {
    const MARKERS: &[&str] = &[
        ".git",
        "package.json",
        "Cargo.toml",
        "node_modules",
        "src-tauri",
        "web-to-exe.exe",
        "tauri.conf.json",
    ];
    if MARKERS.iter().any(|m| root.join(m).exists()) {
        return true;
    }
    // app/src 存在 = WebToExe 前端工程本体
    root.join("app").join("src").is_dir()
}

/// prepare_project_src 的同步实现（便于单测直接跑真实文件系统）。
fn prepare_src_blocking(root_path: &std::path::Path, language: &str) -> std::io::Result<usize> {
    // 【防误删】核心兜底：项目根是源码工程 / 安装目录时，什么都不清，也不新建 src。
    // 不管从哪个入口进来（异步命令或直接调本函数），都绝不把工程源码搬进 .wte-backup。
    if looks_like_source_tree_or_install(root_path) {
        return Ok(0);
    }
    let src = root_path.join("src");
    std::fs::create_dir_all(&src)?;
    let want: &[&str] = match language {
        "python" => &["py"],
        "html" => &["html", "htm", "css", "js"],
        _ => &[
            "cpp", "cc", "cxx", "c++", "c", "h", "hpp", "hxx", "hh", "inl", "ipp",
        ],
    };
    const SRC_EXTS: &[&str] = &[
        "cpp", "cc", "cxx", "c++", "c", "h", "hpp", "hxx", "hh", "inl", "py", "html", "htm", "css",
        "js", "ts",
    ];
    fn clean(
        dir: &std::path::Path,
        root: &std::path::Path,
        backup: &std::path::Path,
        want: &[&str],
        depth: u8,
        removed: &mut usize,
    ) {
        let Ok(rd) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                if depth < 3 {
                    clean(&p, root, backup, want, depth + 1, removed);
                }
            } else if let Some(ext) = p.extension().and_then(|e| e.to_str()) {
                let ext = ext.to_ascii_lowercase();
                let is_src = SRC_EXTS.iter().any(|x| x.eq_ignore_ascii_case(&ext));
                if is_src
                    && !want.iter().any(|x| x.eq_ignore_ascii_case(&ext))
                    && move_to_backup(&p, root, backup)
                {
                    *removed += 1;
                }
            }
        }
    }
    let mut removed = 0usize;
    // 延迟创建备份目录：没有需要清理的文件时不留空目录
    let backup = backup_dir_for(root_path);
    clean(&src, root_path, &backup, want, 0, &mut removed);
    // D8：dist/ 保留不动 —— 历史产物（用户之前编译成功的 exe）绝不因换语言/换需求被清走。
    Ok(removed)
}

#[cfg(test)]
mod rename_entry_tests {
    use super::rename_entry_source;

    #[test]
    fn renames_main_cpp_to_wanted_name() {
        let dir = std::env::temp_dir().join(format!("wte-rename-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let src = dir.join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("main.cpp"), "int main(){return 0;}").unwrap();
        let got = rename_entry_source(&src, "snake.cpp");
        assert_eq!(got.as_deref(), Some("snake.cpp"));
        assert!(src.join("snake.cpp").exists(), "入口文件应已改名");
        assert!(
            !src.join("main.cpp").exists(),
            "旧名不得残留，否则两个 main 冲突"
        );
        assert_eq!(
            std::fs::read_to_string(src.join("snake.cpp")).unwrap(),
            "int main(){return 0;}",
            "改名不得改内容"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_path_traversal_and_non_cpp() {
        let dir = std::env::temp_dir().join(format!("wte-rename-bad-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let src = dir.join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("main.cpp"), "int main(){}").unwrap();
        for bad in ["../evil.cpp", "a/b.cpp", "note.txt", "", "main.cpp"] {
            assert_eq!(rename_entry_source(&src, bad), None, "拒绝 {bad}");
        }
        assert!(src.join("main.cpp").exists(), "被拒绝时不得动原文件");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// start_build({ root, type: "cpp17", outputDir?, buildId? }) -> { buildId }
///
/// `buildId` 由前端生成并先行确定，保证事件到达时前端已能按 ID 过滤（P6）；
/// 省略时后端自行生成，作为兜底。
#[tauri::command]
pub async fn start_build(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    root: String,
    r#type: String,
    output_dir: Option<String>,
    build_id: Option<String>,
    mode: Option<String>,
    // 可选：直接打包本地已有的 HTML 文件（跳过 AI 生成代码的快速通道）。
    // 传入时 web_exe / html_apk 构建会从该绝对路径读取 HTML，不再依赖 src/index.html。
    source_html_path: Option<String>,
) -> Result<BuildStart, AppError> {
    // 构建模式：kid=儿童 / dev=开发者 / 其余（含缺省）一律 pro。决定注入的专属 Logo 与儿童标题 Emoji。
    let mode = match mode.as_deref() {
        Some("kid") => "kid",
        Some("dev") => "dev",
        _ => "pro",
    };
    if r#type != "cpp17" && r#type != "python" && r#type != "html_apk" && r#type != "web_exe" {
        return Err(AppError::new(
            "INTERNAL_ERROR",
            format!(
                "暂不支持构建类型: {}（支持 cpp17 / python / html_apk / web_exe）",
                r#type
            ),
        ));
    }

    // 输出目录校验：必须是项目目录内的绝对路径（防御 `..` 越界与任意路径写入）
    let root_path = crate::security::validate_project_root(&root)?;
    // 【路径污染红线】平台自身的源码/安装目录绝不能当构建根：
    // 默认输出是 `<root>/dist`，一旦 root 是平台自己的 app/，就会把用户产物写进
    // app/dist 并覆盖平台前端资源（2026-11-26 打地鼠真机事故）。
    // 这里 fail-closed，直接拒绝并给出可操作指引。
    if let Some(why) = crate::security::platform_source_reason(&root_path) {
        return Err(AppError::new(
            "PLATFORM_SOURCE_ROOT",
            format!(
                "{why}：已拒绝构建，避免覆盖平台自身前端资源。请用「＋ 新建项目」选择独立项目目录，产物会输出到 <项目>/dist"
            ),
        ));
    }
    let output_dir = match output_dir {
        Some(dir) => {
            let normalized = crate::security::normalize_abs(std::path::Path::new(&dir));
            if !normalized.starts_with(&root_path) {
                return Err(AppError::project_path_invalid()
                    .with_detail("输出目录必须是项目目录内的绝对路径"));
            }
            normalized
        }
        None => root_path.join("dist"),
    };

    // 前端传入的 ID 只作为任务键与事件标识，仍做格式校验避免脏值进入事件流
    let build_id = match build_id {
        Some(id)
            if id.len() <= 64
                && id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') =>
        {
            id
        }
        Some(_) => return Err(AppError::internal().with_detail("buildId 格式非法")),
        None => uuid::Uuid::new_v4().to_string(),
    };

    // 【硬断言】类型必须与磁盘源码一致：磁盘源码是唯一真相。
    // - src/ 里只有 .py → 强制 python（PyInstaller），绝不允许下载 MinGW、调用 g++
    // - 声明 cpp17 却没有任何 C/C++ 源码（main.cpp 不存在）→ 直接拒绝，禁止调用 g++
    let src_dir = root_path.join("src");
    let has_cpp = has_source_ext(&src_dir, &["cpp", "cc", "cxx", "c"]);
    let has_py = has_source_ext(&src_dir, &["py"]);
    let has_html = has_source_ext(&src_dir, &["html", "htm"]);
    let mut build_type = r#type.clone();
    if build_type == "cpp17" {
        if has_py && !has_cpp {
            // 技能状态残留曾把 Python 当 C++ 编译：这里硬改回 PyInstaller 流水线
            build_type = "python".to_string();
        } else if has_html && !has_cpp && !has_py {
            // 技术栈路由撕裂修复：Vue/H5 需求（src 有 .html）被误传 cpp17 时，
            // 绝不调用 MinGW / g++，强制改走 WebView2 web_exe 打包器（磁盘源码是唯一真相）
            build_type = "web_exe".to_string();
        } else if !has_cpp {
            return Err(AppError::new(
                "PROJECT_NO_SOURCE",
                "C++ 构建缺少源码：src/main.cpp 不存在，已拒绝调用 MinGW / g++",
            ));
        }
    }
    if build_type == "python" && !has_py {
        return Err(AppError::new(
            "PROJECT_NO_SOURCE",
            "Python 构建缺少 .py 源码，已拒绝调用 PyInstaller",
        ));
    }
    // Web 类构建（桌面 Web 套壳 / 安卓 APK）同样先做前置校验：
    // 有 source_html_path 时跳过 src/index.html 检查（快速通道直接打包本地文件）；
    // 无 source_html_path 时 src/index.html 不存在就直接拒绝调用打包器。
    let has_source_html_path = source_html_path
        .as_ref()
        .map(|p| !p.trim().is_empty())
        .unwrap_or(false);
    // 【V9.0 载体契约 · fail-closed】声明 Web 类流水线，磁盘里却只有 C/C++ 源码：
    // 不再"磁盘是唯一真相→自动改走 cpp17"——那是把错误合法化（2026-11-24 真机：
    // 要"数据大屏看板"，agent 写了 src/main.cpp，被自动洗成原生 exe 还成功出包）。
    // 现在直接失败并回写原因，让上游按交付契约补 index.html。
    if let Err((code, detail)) = guard_web_carrier(
        build_type == "web_exe" || build_type == "html_apk",
        has_html,
        has_cpp,
        has_py,
    ) {
        return Err(AppError::new(code, detail));
    }
    if (build_type == "web_exe" || build_type == "html_apk") && !has_html && !has_source_html_path {
        return Err(AppError::new(
            "PROJECT_NO_SOURCE",
            "Web 构建缺少源码：src/index.html 不存在，且未指定本地 HTML 文件路径",
        ));
    }

    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut builds = state.builds.lock().unwrap_or_else(|e| e.into_inner());
        if builds.contains_key(&build_id) {
            return Err(AppError::internal().with_detail("构建 ID 冲突"));
        }
        builds.insert(build_id.clone(), cancel.clone());
    }

    let manifest = state.manifest.clone();
    let mgr = ToolchainManager::new();
    let handle = app.clone();

    let bid = build_id.clone();
    tauri::async_runtime::spawn(async move {
        let started = std::time::Instant::now();
        // 产物去向必须显式可追溯：任何一次构建都能在日志里看到输出目录，
        // 防止再次出现「产物被悄悄写进平台自身目录」。
        crate::events::emit_build(
            &handle,
            &bid,
            "log",
            serde_json::json!({
                "stream": "stdout",
                "line": format!("产物输出目录：{}", output_dir.display()),
                "ts": std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0),
            }),
        );
        let result = match build_type.as_str() {
            "python" => {
                PythonBuilder::run(&handle, &bid, &root_path, &output_dir, cancel.clone(), mode)
                    .await
            }
            "html_apk" => {
                crate::builder::apk::ApkBuilder::run(
                    &handle,
                    &bid,
                    &root_path,
                    &output_dir,
                    cancel.clone(),
                )
                .await
            }
            "web_exe" => {
                let source_path = source_html_path
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .map(std::path::Path::new);
                WebExeBuilder::run(
                    &handle,
                    &bid,
                    &root_path,
                    &output_dir,
                    cancel.clone(),
                    &mgr,
                    &manifest,
                    mode,
                    source_path,
                )
                .await
            }
            _ => {
                Cpp17Builder::run(
                    &handle,
                    &bid,
                    &root_path,
                    &output_dir,
                    cancel.clone(),
                    &mgr,
                    &manifest,
                    mode,
                )
                .await
            }
        };

        match result {
            Ok(done) => {
                // 产物模式侧车元数据：<产物>.wte-meta.json = {"mode": kid|pro|dev}，
                // 供 list_artifacts 回传 mode，前端产物列表据此渲染三款专属 Logo。
                if let Some(path) = &done.output_path {
                    // 侧车同时记 title（中文展示名）：物理文件叫 snake.exe，
                    // 产物列表显示「贪吃蛇」——物理名与展示名解耦。
                    let display =
                        crate::builder::meta_display_name(std::path::Path::new(&root_path));
                    if let Ok(meta) = serde_json::to_string(
                        &serde_json::json!({ "mode": mode, "title": display }),
                    ) {
                        let _ = std::fs::write(format!("{path}.wte-meta.json"), meta);
                    }
                }
                crate::events::emit_build(
                    &handle,
                    &bid,
                    "done",
                    serde_json::to_value(&done).unwrap(),
                );
            }
            Err(e) => {
                // 编译错误绝不吞：只回传 `code: message` 会把真实原因（detail / g++ stderr）
                // 整个丢掉，AI 拿到 "INTERNAL_ERROR: 内部错误" 只能瞎改。
                // 这里把 detail 原样拼进 error，并单独打一条 stderr 日志，前端 collectErrors
                // 会直接把它当「完整报错」回喂网页 AI。
                let mut error = format!("{}: {}", e.code, e.message);
                let detail = e
                    .detail
                    .as_deref()
                    .map(str::trim)
                    .filter(|d| !d.is_empty())
                    .map(str::to_string);
                if let Some(d) = &detail {
                    error.push('\n');
                    error.push_str(d);
                }
                crate::events::emit_build(
                    &handle,
                    &bid,
                    "log",
                    serde_json::json!({
                        "stream": "stderr",
                        "line": format!(
                            "[BUILD] 构建阶段错误（{}）：{}{}",
                            e.code,
                            e.message,
                            detail
                                .as_deref()
                                .map(|d| format!("；真实原因：{d}"))
                                .unwrap_or_default()
                        ),
                        "ts": std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_millis() as u64)
                            .unwrap_or(0),
                    }),
                );
                crate::events::emit_build(
                    &handle,
                    &bid,
                    "done",
                    serde_json::json!({
                        "buildId": bid.clone(),
                        "ok": false,
                        "exitCode": null,
                        "code": e.code,
                        "error": error,
                        "detail": detail,
                        "durationMs": started.elapsed().as_millis() as u64,
                    }),
                );
            }
        }
        let builds = handle.state::<AppState>();
        builds
            .builds
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&bid);
    });

    Ok(BuildStart { build_id })
}

/// apk_ready() -> bool
///
/// 安卓 APK 打包环境是否可用（内置 WebView 壳模板能释放即 true）。
/// 前端据此决定 H5 走 APK 还是降级成 Windows 端 Web 桌面应用。
#[tauri::command]
pub async fn apk_ready() -> Result<bool, AppError> {
    Ok(crate::builder::apk::android_env_ready())
}

/// cancel_build({ buildId }) -> { ok }
#[tauri::command]
pub async fn cancel_build(
    state: tauri::State<'_, AppState>,
    build_id: String,
) -> Result<SimpleOk, AppError> {
    let builds = state.builds.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(flag) = builds.get(&build_id) {
        flag.store(true, Ordering::Relaxed);
        Ok(SimpleOk { ok: true })
    } else {
        Ok(SimpleOk { ok: false })
    }
}

/// M3-1 yield 构建会话：按 offset 增量拉取构建输出。
///
/// `get_build_output({ buildId, offset }) -> { lines, nextOffset, alive }`
/// - `offset`：调用方已看到的行数（首次传 0）；返回 `nextOffset` 供下次使用
/// - `alive`：构建是否仍存活（true=可继续拉；false=已结束）
/// - 回退开关 `build_yield_enabled=false` 时返回空增量（事件推送模型照常）
#[tauri::command]
pub async fn get_build_output(
    state: tauri::State<'_, AppState>,
    build_id: String,
    offset: usize,
) -> Result<crate::builder::yield_io::BuildOutputSlice, AppError> {
    // 格式校验（与 start_build 一致），避免脏值进入 store
    if build_id.len() > 64
        || !build_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(AppError::internal().with_detail("buildId 格式非法"));
    }
    Ok(state.build_output.pull(&build_id, offset))
}

/// open_output_dir({ path }) -> { ok }
#[tauri::command]
pub async fn open_output_dir(path: String) -> Result<SimpleOk, AppError> {
    use std::process::Command as StdCommand;
    let p = std::path::Path::new(&path);
    if !p.exists() {
        return Err(AppError::new("PROJECT_PATH_INVALID", "目录不存在"));
    }
    let res = StdCommand::new("explorer")
        .arg(p.to_string_lossy().to_string())
        .spawn();
    match res {
        Ok(_) => Ok(SimpleOk { ok: true }),
        Err(e) => Err(AppError::internal().with_detail(e.to_string())),
    }
}

/// set_project_product({ root, product }) -> { ok }
///
/// 把「本轮需求点名的产物名」写进 `<项目>/.wte/meta.json` 的 `product` 字段。
/// 需求「用 g++ 编译出 snake.exe」→ product="snake" → 物理产物 snake.exe；
/// 列表展示仍走 title（中文「贪吃蛇」）。product 传空串则删除该字段，回退 title。
#[tauri::command]
pub fn set_project_product(
    root: String,
    product: Option<String>,
    title: Option<String>,
) -> Result<SimpleOk, AppError> {
    let root = crate::security::validate_project_root(&root)?;
    let meta_path = root.join(".wte").join("meta.json");
    let mut v: serde_json::Value = std::fs::read_to_string(&meta_path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    if !v.is_object() {
        v = serde_json::json!({});
    }
    let name = product.unwrap_or_default().trim().to_string();
    // 本轮需求的中文展示名（「贪吃蛇」）：与 product（snake）配对，让列表显示中文、
    // 文件系统留英文/需求名。缺省不动（保留上一次指定的），避免需求换个说法就丢名字。
    let cn = title.unwrap_or_default().trim().to_string();
    let obj = v.as_object_mut().ok_or_else(|| AppError::internal())?;
    if name.is_empty() {
        obj.remove("product");
    } else {
        // 只保留 Windows 合法字符，防需求里的怪符号撑爆文件名
        let cleaned: String = name
            .chars()
            .filter(|c| {
                !matches!(
                    c,
                    '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'
                )
            })
            .take(120)
            .collect();
        let cleaned = cleaned.trim().trim_end_matches('.').trim().to_string();
        if cleaned.is_empty() {
            obj.remove("product");
        } else {
            obj.insert("product".into(), serde_json::Value::String(cleaned));
        }
    }
    if !cn.is_empty() {
        let cleaned: String = cn
            .chars()
            .filter(|c| {
                !matches!(
                    c,
                    '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'
                )
            })
            .take(60)
            .collect();
        let cleaned = cleaned.trim().to_string();
        if !cleaned.is_empty() {
            obj.insert("productTitle".into(), serde_json::Value::String(cleaned));
        }
    } else {
        // 本轮没抽中文名 → 清掉旧 productTitle，避免「上一轮贪吃蛇」一直压住本轮新名字
        obj.remove("productTitle");
    }
    std::fs::create_dir_all(root.join(".wte"))
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let text = serde_json::to_string_pretty(&v)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(&meta_path, text)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(SimpleOk { ok: true })
}

/// 构建产物条目（中栏「构建产物」面板用）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Artifact {
    pub name: String,
    pub path: String,
    pub bytes: u64,
    /// 文件修改时间（毫秒时间戳）
    pub modified_ms: u128,
    /// 中文展示名（读自同目录侧车 `<产物>.wte-meta.json` 的 title）。
    /// 物理文件名按需求走（snake.exe），列表里显示「贪吃蛇」；缺省时前端回退 name。
    pub display_name: Option<String>,
    /// 构建模式（kid/pro/dev）：构建成功时写入 <产物>.wte-meta.json 侧车，
    /// 前端产物列表据此渲染对应的专属 Logo；缺省/读取失败为 None（按专业版兜底）。
    pub mode: Option<String>,
}

/// 扫描项目产物：主目录 `<项目>/dist`，外加 `<项目>/.wte-tasks/*/out/` 兜底，
/// 按修改时间倒序返回。
///
/// 项目根允许中文等 Unicode 路径：`std::fs` 在 Windows 走 UTF-16 宽字符 API，
/// 中文目录同样能正常 `read_dir`。旧版这里对非 ASCII root 直接返回空，
/// 结果是「中文目录下构建成功却报 dist 无产物」，属于误判。
fn scan_project_artifacts(root: &std::path::Path) -> Vec<Artifact> {
    let mut out: Vec<Artifact> = Vec::new();
    // 主产物：<项目>/dist/（方案 A，stage_artifact 拷入）
    scan_artifact_dir(&root.join("dist"), &mut out);
    // 兜底：<项目>/.wte-tasks/<task_id>/out/ 残留产物（stage 失败/中间态）
    if let Ok(rd) = std::fs::read_dir(root.join(".wte-tasks")) {
        for entry in rd.flatten() {
            let task_out = entry.path().join("out");
            if task_out.is_dir() {
                scan_artifact_dir(&task_out, &mut out);
            }
        }
    }
    out.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms));
    out
}

/// 产物文件名是否可用于扫描/展示：允许中文等任意非控制字符，
/// 仅排除控制字符（含 NUL）与路径分隔（防穿越/编码问题）。
/// 产物名现可为中文（product_name 优先读 meta.title），不再强制纯 ASCII——
/// 否则中文命名的产物会被漏扫，列表里看不到「植物大战僵尸」这类产物。
fn file_name_sane(p: &std::path::Path) -> bool {
    let name = p.file_name().and_then(|x| x.to_str()).unwrap_or("");
    !name.is_empty()
        && !name.contains('/')
        && !name.contains('\\')
        && name.chars().all(|c| c != '\0' && !c.is_control())
}

/// 产物扩展名：可执行/安装包 + 可直接预览的图片
/// （图片产物在左侧列表悬停显示缩略图，点击用 Lightbox 放大）。
fn is_artifact_ext(ext: &str) -> bool {
    matches!(
        ext,
        "exe" | "dll" | "apk" | "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "svg" | "ico"
    )
}

/// 扫描单个目录下的 exe/dll/apk/图片产物，追加到 out（最终由调用方按修改时间倒序排序）。
/// 目录不存在时静默跳过（还没构建过，不算错误）。
fn scan_artifact_dir(dir: &std::path::Path, out: &mut Vec<Artifact>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        // 文件名清洗：允许中文（产物名可读 meta.title），仅排除控制字符/路径分隔
        if !file_name_sane(&p) {
            continue;
        }
        // 系统内置图标（模式 logo / favicon）会被构建流程拷进 dist，
        // 它们不是用户产物，不能污染「我的产物」列表。
        let fname = p
            .file_name()
            .and_then(|x| x.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if matches!(fname.as_str(), "kid_logo.png" | "logo.png" | "favicon.png") {
            continue;
        }
        let ext = p
            .extension()
            .and_then(|x| x.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !is_artifact_ext(&ext) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let (mode, display_name) = read_artifact_sidecar(&p);
        out.push(Artifact {
            name: p
                .file_name()
                .map(|x| x.to_string_lossy().to_string())
                .unwrap_or_else(|| "artifact".to_string()),
            path: p.to_string_lossy().to_string(),
            bytes: meta.len(),
            modified_ms,
            display_name,
            mode,
        });
    }
}

/// 读产物侧车 `<产物>.wte-meta.json`，返回 (mode, title)。
/// mode 供列表渲染专属 Logo；title 为中文展示名（缺省时前端回退物理文件名）。
fn read_artifact_sidecar(artifact: &std::path::Path) -> (Option<String>, Option<String>) {
    let meta_path = format!("{}.wte-meta.json", artifact.to_string_lossy());
    let Some(text) = std::fs::read_to_string(&meta_path).ok() else {
        return (None, None);
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
        return (None, None);
    };
    let mode = v
        .get("mode")
        .and_then(|x| x.as_str())
        .filter(|m| matches!(*m, "kid" | "pro" | "dev"))
        .map(|m| m.to_string());
    let title = v
        .get("title")
        .and_then(|x| x.as_str())
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty());
    (mode, title)
}

/// list_artifacts({ root }) -> Artifact[]
///
/// 扫描 `<项目>/dist` 下生成的 exe/dll，按修改时间倒序返回。
/// 目录不存在时返回空列表（还没构建过，不算错误）。
/// 兜底补扫 `<项目>/.wte-tasks/*/out/`：主脑流程产物先落 `task_root/out/`，
/// stage_artifact 拷到 dist/ 成功才删 task_root；若 stage 失败/中间态保留现场，
/// 这里仍能扫到，避免「编译成功但产物列表空」。dist 产物与 .wte-tasks 产物
/// 同名（都是中文需求名如「数字看板.exe」），成功态 task_root 已删、无重复；
/// 失败态可能同现（dist 已拷 + 现场保留），属可接受的兜底扫描。
#[tauri::command]
pub async fn list_artifacts(root: String) -> Result<Vec<Artifact>, AppError> {
    let root = crate::security::validate_project_root(&root)?;
    Ok(scan_project_artifacts(&root))
}

/// delete_artifact({ root, path }) -> { ok }
///
/// 删除 dist/ 下的构建产物（前端产物列表的垃圾桶按钮）。
/// 安全限制与 run_artifact 一致：只允许删除 `<项目>/dist` 目录下真实存在的文件，
/// 防止前端传来任意路径被删除。
#[tauri::command]
pub async fn delete_artifact(root: String, path: String) -> Result<SimpleOk, AppError> {
    let root = crate::security::validate_project_root(&root)?;
    let dist = dunce::canonicalize(root.join("dist")).map_err(|e| {
        AppError::new("ARTIFACT_INVALID", "dist/ 目录不存在").with_detail(e.to_string())
    })?;
    let target = dunce::canonicalize(&path)
        .map_err(|e| AppError::new("ARTIFACT_INVALID", "产物不存在").with_detail(e.to_string()))?;
    if !target.starts_with(&dist) || !target.is_file() {
        return Err(AppError::new(
            "ARTIFACT_INVALID",
            "只能删除 dist/ 目录下的构建产物",
        ));
    }
    let name = target
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    if let Err(first) = std::fs::remove_file(&target) {
        // 产物可能正被运行中的程序占用：先精确结束同名进程再重试，
        // 仍失败才回传明确 ARTIFACT_LOCKED（不再只报“删除产物失败”让人无从下手）。
        let killed = crate::builder::cpp17::kill_process_holding_exe(&name);
        if let Err(second) = std::fs::remove_file(&target) {
            let hint = if killed {
                "已自动结束占用进程但仍无法删除"
            } else {
                "无法自动结束占用进程（可能是系统关键进程或权限不足）"
            };
            return Err(AppError::new(
                "ARTIFACT_LOCKED",
                format!(
                    "产物「{name}」正被运行中的程序占用，{hint}。请手动关闭该程序后重试。[{first}；{second}]"
                ),
            ));
        }
    }
    Ok(SimpleOk { ok: true })
}

/// Windows 子进程环境兜底：保证 System32 在 PATH 里、PATHEXT 含 `.COM`。
///
/// 网页 AI 生成的 C++ 常用 `system("chcp 65001")` 修中文乱码；一旦宿主把 PATH / PATHEXT
/// 裁剪掉（精简环境、受限令牌等），`chcp.com` 就找不到，运行时报
/// 「'chcp' 不是内部或外部命令」，控制台停在 GBK → 中文全乱码。
/// 这里给子进程补齐系统目录，保证历史产物（已编译进 chcp 的）也能正常显示中文。
#[cfg(windows)]
fn ensure_system_env(cmd: &mut std::process::Command) {
    let sysroot = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    let system32 = std::path::PathBuf::from(&sysroot).join("System32");
    let mut dirs: Vec<std::path::PathBuf> =
        vec![system32.clone(), std::path::PathBuf::from(&sysroot)];
    if let Some(p) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&p));
    }
    if let Ok(joined) = std::env::join_paths(dirs) {
        cmd.env("PATH", joined);
    }
    let pathext = std::env::var("PATHEXT").unwrap_or_default();
    if !pathext.to_ascii_uppercase().contains(".COM") {
        cmd.env("PATHEXT", ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.WS;.MSC");
    }
    if std::env::var_os("COMSPEC").is_none() {
        cmd.env("COMSPEC", system32.join("cmd.exe"));
    }
}

#[cfg(not(windows))]
fn ensure_system_env(_cmd: &mut std::process::Command) {}

/// run_artifact({ root, path }) -> { ok }
///
/// 直接运行构建产物。安全限制：只允许运行 `<项目>/dist` 目录下真实的 exe，
/// 防止前端传来任意路径被执行。
#[tauri::command]
pub async fn run_artifact(root: String, path: String) -> Result<SimpleOk, AppError> {
    use std::process::Command as StdCommand;
    let root = crate::security::validate_project_root(&root)?;
    let dist = dunce::canonicalize(root.join("dist")).map_err(|e| {
        AppError::new("ARTIFACT_INVALID", "dist/ 目录不存在").with_detail(e.to_string())
    })?;
    let target = dunce::canonicalize(&path)
        .map_err(|e| AppError::new("ARTIFACT_INVALID", "产物不存在").with_detail(e.to_string()))?;
    if !target.starts_with(&dist) || !target.is_file() {
        return Err(AppError::new(
            "ARTIFACT_INVALID",
            "只能运行 dist/ 目录下的构建产物",
        ));
    }
    if target
        .extension()
        .and_then(|x| x.to_str())
        .map(|x| x.eq_ignore_ascii_case("exe"))
        != Some(true)
    {
        return Err(AppError::new("ARTIFACT_INVALID", "该产物不是可执行文件"));
    }
    let mut cmd = StdCommand::new(&target);
    if let Some(parent) = target.parent() {
        cmd.current_dir(parent);
    }
    ensure_system_env(&mut cmd);
    let child = cmd.spawn().map_err(|e| {
        AppError::new("ARTIFACT_RUN_FAILED", "启动产物失败").with_detail(e.to_string())
    })?;
    // D9：产物启动后把它的主窗口提到最前。真机实测：平台窗口仍在前面，
    // 用户以为「点了没反应」，必须手动切换窗口才看到产物。
    #[cfg(windows)]
    {
        let pid = child.id();
        std::thread::spawn(move || front_window_for_pid(pid));
    }
    Ok(SimpleOk { ok: true })
}

/// 轮询枚举顶层窗口，把属于 `pid` 的可见窗口 SetForegroundWindow 到最前。
/// 产物刚启动时窗口还没创建，所以最多等约 2.5 秒；控制台程序没有窗口则静默退出。
#[cfg(windows)]
fn front_window_for_pid(pid: u32) {
    use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowTextLengthW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
        SetForegroundWindow, ShowWindow, SW_RESTORE,
    };

    let state = std::sync::Mutex::new((pid, false));
    let state_ptr = &state as *const _ as isize;

    unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        unsafe {
            let state: &std::sync::Mutex<(u32, bool)> = &*(lparam as isize as *const _);
            let Ok(mut g) = state.lock() else { return 1 };
            if g.1 {
                return 0;
            }
            let mut win_pid = 0u32;
            GetWindowThreadProcessId(hwnd, &mut win_pid);
            if win_pid != g.0 || IsWindowVisible(hwnd) == 0 || GetWindowTextLengthW(hwnd) <= 0 {
                return 1;
            }
            if IsIconic(hwnd) != 0 {
                ShowWindow(hwnd, SW_RESTORE);
            }
            ShowWindow(hwnd, SW_RESTORE);
            SetForegroundWindow(hwnd);
            g.1 = true;
            0
        }
    }

    for _ in 0..10 {
        std::thread::sleep(std::time::Duration::from_millis(250));
        unsafe {
            EnumWindows(Some(cb), state_ptr);
        }
        if state.lock().map(|g| g.1).unwrap_or(false) {
            break;
        }
    }
}

/// reveal_artifact({ root, path }) -> { ok }
///
/// 在系统文件管理器中定位并选中构建产物（儿童模式产物卡片「打开」按钮）。
/// 安全限制与 run_artifact 一致：只允许定位 `<项目>/dist` 目录下真实存在的文件，
/// 防止前端传来任意路径被打开定位。
#[tauri::command]
pub async fn reveal_artifact(root: String, path: String) -> Result<SimpleOk, AppError> {
    use std::process::Command as StdCommand;
    let root = crate::security::validate_project_root(&root)?;
    let dist = dunce::canonicalize(root.join("dist")).map_err(|e| {
        AppError::new("ARTIFACT_INVALID", "dist/ 目录不存在").with_detail(e.to_string())
    })?;
    let target = dunce::canonicalize(&path)
        .map_err(|e| AppError::new("ARTIFACT_INVALID", "产物不存在").with_detail(e.to_string()))?;
    if !target.starts_with(&dist) || !target.is_file() {
        return Err(AppError::new(
            "ARTIFACT_INVALID",
            "只能定位 dist/ 目录下的构建产物",
        ));
    }
    let display = target.to_string_lossy().to_string();
    let spawned = if cfg!(windows) {
        // Windows：资源管理器「在文件夹中显示」，/select 选中目标文件
        StdCommand::new("explorer")
            .arg(format!("/select,{display}"))
            .spawn()
    } else if cfg!(target_os = "macos") {
        StdCommand::new("open").arg("-R").arg(&display).spawn()
    } else {
        match target.parent() {
            Some(parent) => StdCommand::new("xdg-open").arg(parent).spawn(),
            None => return Err(AppError::new("ARTIFACT_INVALID", "产物路径异常")),
        }
    };
    spawned.map_err(|e| {
        AppError::new("ARTIFACT_REVEAL_FAILED", "打开产物所在文件夹失败").with_detail(e.to_string())
    })?;
    Ok(SimpleOk { ok: true })
}

/// save_output_as({ path }) -> { saved, path? }
///
/// 编译产物固定输出在 `<项目>/dist/<项目名>.exe`，这里弹出系统「另存为」对话框，
/// 把该 exe 复制到用户选择的位置；用户取消时 `saved=false`。
#[tauri::command]
pub async fn save_output_as(app: tauri::AppHandle, path: String) -> Result<SaveAsResult, AppError> {
    use tauri_plugin_dialog::DialogExt;

    let src = std::path::PathBuf::from(&path);
    if !src.is_file() {
        return Err(AppError::new(
            "SAVE_INPUT_INVALID",
            "产物不存在，请先重新构建",
        ));
    }
    let file_name = src
        .file_name()
        .map(|f| f.to_string_lossy().to_string())
        .filter(|n| n.to_ascii_lowercase().ends_with(".exe"))
        .unwrap_or_else(|| "app.exe".to_string());

    // blocking_save_file 是同步阻塞调用：放进阻塞线程池执行，
    // 避免占用 tokio worker 线程导致其它异步任务（日志泵/探针）被卡住
    let dialog_app = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        dialog_app
            .dialog()
            .file()
            .set_file_name(&file_name)
            .add_filter("可执行文件 (*.exe)", &["exe"])
            .blocking_save_file()
            .and_then(|p| p.into_path().ok())
    })
    .await
    .map_err(|e| AppError::internal().with_detail(e.to_string()))?;

    let Some(dst) = picked else {
        return Ok(SaveAsResult {
            saved: false,
            path: None,
        });
    };
    if dst != src {
        std::fs::copy(&src, &dst)
            .map_err(|e| AppError::new("SAVE_FAILED", "另存为失败").with_detail(e.to_string()))?;
    }
    Ok(SaveAsResult {
        saved: true,
        path: Some(dst.to_string_lossy().to_string()),
    })
}

/// 运行探针：编译产物启动后最多等待 `timeout_ms`，捕获前 64 KB 的标准输出/错误。
///
/// 智能探针（P4）：不再预置回车，也不关闭 stdin，让程序保持「等待输入」的原生状态；
/// 3 秒超时时只要有正常 stdout 就判定为等待交互（正常），静默 Kill 放行。
/// 完全无输出（疑似死循环/卡死）或退出码非 0 / 乱码由前端分级判定为失败。
#[tauri::command]
pub async fn run_exe_probe(
    path: String,
    timeout_ms: Option<u64>,
    input: Option<String>,
    deep_probe: Option<bool>,
    launcher: Option<bool>,
) -> Result<ProbeResult, AppError> {
    use std::os::windows::process::CommandExt;
    use tokio::io::AsyncWriteExt;

    const LIMIT: usize = 64 * 1024;
    // H5 套壳 exe 是「启动器」：释放页面后交给浏览器，自身按设计立刻退出，
    // 不能套用「0.5 秒内无声退出 = 异常秒退」的判据（否则每次构建都被误判失败）。
    let is_launcher = launcher.unwrap_or(false);

    let exe = std::path::Path::new(&path);
    if !exe.is_file() {
        return Err(AppError::new("PROBE_INVALID", "产物不存在，无法运行测试"));
    }
    if !path.to_ascii_lowercase().ends_with(".exe") {
        return Err(AppError::new("PROBE_INVALID", "只能运行 .exe 产物"));
    }
    let timeout_ms = timeout_ms.unwrap_or(3000).clamp(500, 15000);
    let started = std::time::Instant::now();

    let mut cmd = tokio::process::Command::new(exe);
    cmd.stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    if let Some(dir) = exe.parent() {
        cmd.current_dir(dir);
    }
    // CREATE_NO_WINDOW：控制台程序不弹出黑框
    cmd.as_std_mut().creation_flags(0x0800_0000);
    ensure_system_env(cmd.as_std_mut());

    let mut child = cmd
        .spawn()
        .map_err(|e| AppError::spawn_failed().with_detail(e.to_string()))?;
    let child_pid = child.id().unwrap_or(0);
    let deep_probe = deep_probe.unwrap_or(false);

    // 智能探针：保持 stdin 打开；检测到交互提示语时自动写入预设输入（缺省为回车）。
    let mut stdin = child.stdin.take();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(&'static str, String)>();
    tokio::spawn(probe_pump(child.stdout.take(), "out", tx.clone()));
    tokio::spawn(probe_pump(child.stderr.take(), "err", tx.clone()));
    drop(tx);

    let mut stdout = String::new();
    let mut stderr = String::new();
    let mut interactive = false;
    let mut input_sent = false;
    let mut exit_code: Option<i32> = None;
    let mut timed_out = false;
    let mut pixels: Option<crate::commands::gui_probe::WindowPixels> = None;
    let mut window_title: Option<String> = None;

    let deadline = tokio::time::sleep(std::time::Duration::from_millis(timeout_ms));
    tokio::pin!(deadline);

    loop {
        tokio::select! {
            chunk = rx.recv() => {
                if let Some((tag, text)) = chunk {
                    if tag == "out" {
                        if stdout.len() < LIMIT {
                            stdout.push_str(&text);
                        }
                        // 判「是否在等输入」前先剥掉 system("pause") 的退出提示，
                        // 否则防秒退那行会被误当作交互请求（同样是 SYS/AGENT 口径打架）。
                        if !input_sent && wants_input(&strip_blocking_noise(&stdout)) {
                            input_sent = true;
                            interactive = true;
                            if let Some(si) = stdin.as_mut() {
                                let mut payload = input.clone().unwrap_or_default();
                                if payload.trim().is_empty() {
                                    payload = "\r\n".to_string();
                                }
                                if !payload.ends_with('\n') {
                                    payload.push_str("\r\n");
                                }
                                let _ = si.write_all(payload.as_bytes()).await;
                                let _ = si.flush().await;
                            }
                        }
                    } else if stderr.len() < LIMIT {
                        stderr.push_str(&text);
                    }
                }
            }
            status = child.wait() => {
                match status {
                    Ok(s) => exit_code = s.code(),
                    Err(e) => {
                        return Err(AppError::internal().with_detail(e.to_string()));
                    }
                }
                break;
            }
            _ = &mut deadline => {
                // 模块四 · 深度 GUI 探针：Kill 之前抓一次窗口像素。
                // Win32 GDI 走 SendMessage/Synchronise 通道，最坏可达数秒；必须在
                // spawn_blocking 里跑，否则会阻塞 tokio worker，把并发的 dev-stream
                // SSE / build-log 事件一起拖住。
                if deep_probe && child_pid > 0 {
                    let pid = child_pid;
                    let captured = tokio::task::spawn_blocking(move || {
                        crate::commands::gui_probe::capture_pid_window(pid)
                    })
                    .await
                    .ok();
                    pixels = captured;
                }
                // G07：超时前再读一次窗口标题——进程 Kill 之后就再也拿不到了。
                // GetWindowTextW 走窗口消息，最坏可能阻塞数秒，放到 blocking 线程 + 500ms 超时兜底。
                if child_pid > 0 {
                    let pid = child_pid;
                    window_title = tokio::time::timeout(
                        std::time::Duration::from_millis(500),
                        tokio::task::spawn_blocking(move || {
                            crate::builder::smoke::window_title_for_pid(pid)
                        }),
                    )
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .flatten();
                }
                let _ = child.kill().await;
                timed_out = true;
                break;
            }
        }
    }

    // 进程结束后把残余输出读干净（最多再等 300ms）
    let _ = tokio::time::timeout(std::time::Duration::from_millis(300), async {
        while let Some((tag, text)) = rx.recv().await {
            if tag == "out" {
                if stdout.len() < LIMIT {
                    stdout.push_str(&text);
                }
            } else if stderr.len() < LIMIT {
                stderr.push_str(&text);
            }
        }
    })
    .await;
    drop(stdin);

    let duration_ms = started.elapsed().as_millis() as u64;
    // 秒退瞒报：程序 0.5 秒内结束、退出码 0 且没有任何标准输出，
    // 典型的「没有主循环/初始化后直接 return」，绝不能算运行成功。
    // 启动器（H5 套壳）例外：它把页面交给浏览器后本来就该立刻退出。
    let instant_exit = !is_launcher
        && exit_code == Some(0)
        && !timed_out
        && duration_ms < 500
        && stdout.trim().is_empty();

    Ok(ProbeResult {
        exit_code,
        timed_out,
        stdout,
        stderr,
        duration_ms,
        interactive,
        input_sent,
        instant_exit,
        pid: child_pid,
        pixels,
        window_title,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 清理前备份：旧语言源码不能直接消失，必须能在 .wte-backup/<ts>/ 下找回。
    #[test]
    fn prepare_src_backs_up_removed_sources_instead_of_deleting() {
        let base = std::env::temp_dir().join(format!("wte_prepare_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let src = base.join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("old.py"), "print('old')").unwrap();
        std::fs::write(src.join("main.cpp"), "int main(){return 0;}").unwrap();

        // 切到 cpp：old.py 属于「其它语言残留」，应被移入备份而不是删除
        let removed = prepare_src_blocking(&base, "cpp").unwrap();
        assert_eq!(removed, 1);
        assert!(!src.join("old.py").exists(), "残留源码应已从 src 移走");
        assert!(src.join("main.cpp").exists(), "目标语言源码必须保留");

        let backup_root = base.join(BACKUP_DIR);
        let mut hits = Vec::new();
        if let Ok(rd) = std::fs::read_dir(&backup_root) {
            for e in rd.flatten() {
                let p = e.path().join("src").join("old.py");
                if p.exists() {
                    hits.push(p);
                }
            }
        }
        assert_eq!(hits.len(), 1, "被清理的源码必须能在备份目录找回");
        assert_eq!(std::fs::read_to_string(&hits[0]).unwrap(), "print('old')");

        let _ = std::fs::remove_dir_all(&base);
    }

    /// 没有残留时不留空备份目录（避免污染项目根）。
    #[test]
    fn prepare_src_leaves_no_backup_dir_when_nothing_removed() {
        let base = std::env::temp_dir().join(format!("wte_prepare_clean_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let src = base.join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("main.cpp"), "int main(){return 0;}").unwrap();

        let removed = prepare_src_blocking(&base, "cpp").unwrap();
        assert_eq!(removed, 0);
        assert!(
            !base.join(BACKUP_DIR).exists(),
            "无需清理时不应创建备份目录"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 防误删：项目根若像源码工程 / 安装目录，切语言时绝不动里面的源码。
    #[test]
    fn prepare_src_skips_when_root_looks_like_source_tree_or_install() {
        let base = std::env::temp_dir().join(format!("wte_prepare_guard_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let src = base.join("src");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join("main.ts"), "export const x = 1").unwrap();
        // 放一个工程标志（package.json），模拟项目根被误设成源码工程本体
        std::fs::write(base.join("package.json"), "{}").unwrap();

        assert!(looks_like_source_tree_or_install(&base));
        let removed = prepare_src_blocking(&base, "cpp").unwrap();
        assert_eq!(removed, 0, "源码工程根下不得清理任何文件");
        assert!(src.join("main.ts").exists(), "工程源码必须原样保留");
        assert!(!base.join(BACKUP_DIR).exists(), "不应产生备份目录");

        let _ = std::fs::remove_dir_all(&base);
    }

    /// 清理旧源码时同步把 dist 旧产物也备份走（避免误当本轮产物）。
    #[test]
    fn prepare_src_moves_stale_dist_artifacts_to_backup() {
        let base = std::env::temp_dir().join(format!("wte_prepare_dist_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("src")).unwrap();
        std::fs::create_dir_all(base.join("dist")).unwrap();
        std::fs::write(base.join("src").join("old.py"), "print(1)").unwrap();
        std::fs::write(base.join("dist").join("app.exe"), b"OLD").unwrap();

        let removed = prepare_src_blocking(&base, "cpp").unwrap();
        assert_eq!(removed, 1);
        // D8：dist 旧产物保留不动 —— 历史 exe 绝不因换语言/换需求被清走（真机 3d迷宫游戏.exe 误删）
        assert!(
            base.join("dist").join("app.exe").exists(),
            "D8：dist 旧产物应保留不动（用户历史 exe 绝不误删）"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn expected_output_matches_with_prompts() {
        assert!(output_matches("请输入两个数字：\n3\n", "3"));
        assert!(output_matches("3\r\n", "3"));
        assert!(!output_matches("请输入两个数字：\n5\n", "3"));
        // 提示语里出现相同数字不能误判为通过
        assert!(!output_matches("请输入3个数字：\n", "3"));
        // 多行期望值整体匹配
        assert!(output_matches("提示\n1\n2\n", "1\n2"));
    }

    /// 左右互搏回归：`[SYS]` 注入的 system("pause") 会多打一行退出提示，
    /// `[AGENT]` 判题必须忽略它，绝不能再判失败并触发无限重写。
    #[test]
    fn pause_noise_is_ignored_by_judge() {
        assert!(output_matches(
            "12*3\n36\nPress any key to continue . . .",
            "36"
        ));
        assert!(output_matches("36\n请按任意键继续. . .", "36"));
        assert!(output_matches(
            "12*3\n36\r\nPress any key to continue . . .\r\n",
            "36"
        ));
        // 噪声剥离不影响真实差异判定
        assert!(!output_matches("5\nPress any key to continue . . .", "36"));
    }

    /// 交互提示符不算结果：同一行 `> 36` 应等价于 `36`。
    #[test]
    fn prompt_prefix_is_tolerated_by_judge() {
        assert!(output_matches("请输入表达式\n> 36\n", "36"));
        assert!(!output_matches("> 35\n", "36"));
    }

    #[test]
    fn scan_artifact_dir_finds_exe_skips_others_and_missing_dir() {
        let base = std::env::temp_dir().join(format!("wte_scan_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let dir = base.join("out");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("app.exe"), b"FAKE").unwrap();
        std::fs::write(dir.join("lib.dll"), b"FAKE").unwrap();
        std::fs::write(dir.join("readme.txt"), b"skip").unwrap();
        let mut out = Vec::new();
        scan_artifact_dir(&dir, &mut out);
        // 只扫 exe/dll（跳过 txt）；list_artifacts 的 .wte-tasks/*/out 兜底扫描依赖此行为
        assert_eq!(out.len(), 2);
        let names: Vec<&str> = out.iter().map(|a| a.name.as_str()).collect();
        assert!(names.contains(&"app.exe"));
        assert!(names.contains(&"lib.dll"));
        assert!(!names.contains(&"readme.txt"));
        // 目录不存在 → 静默空（不是错误）
        let mut empty = Vec::new();
        scan_artifact_dir(&base.join("nope"), &mut empty);
        assert!(empty.is_empty());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 图片产物（截图 / 生成图）也要进列表：左侧悬停显示缩略图、点击放大预览。
    #[test]
    fn scan_artifact_dir_includes_image_artifacts() {
        let base = std::env::temp_dir().join(format!("wte_scan_img_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let dir = base.join("out");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("海报.png"), b"FAKE").unwrap();
        std::fs::write(dir.join("封面.webp"), b"FAKE").unwrap();
        std::fs::write(dir.join("notes.txt"), b"skip").unwrap();
        let mut out = Vec::new();
        scan_artifact_dir(&dir, &mut out);
        assert_eq!(out.len(), 2);
        let names: Vec<&str> = out.iter().map(|a| a.name.as_str()).collect();
        assert!(names.contains(&"海报.png"));
        assert!(names.contains(&"封面.webp"));
        assert!(!names.contains(&"notes.txt"));
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 系统内置图标（kid_logo / logo / favicon）不能被当成「我的产物」展示。
    #[test]
    fn scan_artifact_dir_skips_system_icons() {
        let base = std::env::temp_dir().join(format!("wte_scan_sysimg_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let dir = base.join("out");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("kid_logo.png"), b"FAKE").unwrap();
        std::fs::write(dir.join("logo.png"), b"FAKE").unwrap();
        std::fs::write(dir.join("favicon.png"), b"FAKE").unwrap();
        std::fs::write(dir.join("game.png"), b"FAKE").unwrap();
        let mut out = Vec::new();
        scan_artifact_dir(&dir, &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].name, "game.png");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 中文命名的产物必须能扫到（product_name 读 meta.title 产出中文名，
    /// 若仍强制纯 ASCII 会漏扫——用户看不到「植物大战僵尸.exe」这类产物）。
    #[test]
    fn scan_artifact_dir_accepts_chinese_filename() {
        let base = std::env::temp_dir().join(format!("wte_scan_cn_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let dir = base.join("out");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("植物大战僵尸.exe"), b"FAKE").unwrap();
        std::fs::write(dir.join("贪吃蛇.html"), b"FAKE").unwrap(); // 非产物扩展名仍应跳过
        let mut out = Vec::new();
        scan_artifact_dir(&dir, &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].name, "植物大战僵尸.exe");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 项目根目录含中文时必须照常扫描产物。
    /// 回归背景：旧版 list_artifacts 对非 ASCII root 直接返回空，
    /// 导致「中文目录下构建成功却报 dist 下找不到任何产物」。
    #[test]
    fn scan_project_artifacts_handles_chinese_project_root() {
        let base = std::env::temp_dir().join(format!("wte_cn_root_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root = base.join("工业级多智能体工作台");
        let dist = root.join("dist");
        std::fs::create_dir_all(&dist).unwrap();
        std::fs::write(dist.join("数据大屏.exe"), b"FAKE").unwrap();
        let out = scan_project_artifacts(&root);
        assert_eq!(out.len(), 1, "中文项目根下的 dist 产物必须能被扫到");
        assert_eq!(out[0].name, "数据大屏.exe");
        assert!(out[0].path.contains("工业级多智能体工作台"));
        let _ = std::fs::remove_dir_all(&base);
    }

    /// V9.0 真机回归：声明 Web 构建、磁盘只有 C/C++ 源码 → 必须失败，禁止自动改走 cpp17。
    #[test]
    fn web_declared_but_only_cpp_is_fail_closed() {
        assert!(super::guard_web_carrier(true, false, true, false).is_err());
    }

    /// 正常 Web 构建（有 html）放行。
    #[test]
    fn web_declared_with_html_passes() {
        assert!(super::guard_web_carrier(true, true, false, false).is_ok());
        assert!(super::guard_web_carrier(true, true, true, false).is_ok());
    }

    /// 声明原生 cpp17 不受 Web 守卫影响。
    #[test]
    fn cpp_declared_is_not_guarded() {
        assert!(super::guard_web_carrier(false, false, true, false).is_ok());
    }

    /// 有 Python 源码时不按"只有 C/C++"处理（避免误伤混合工程）。
    #[test]
    fn web_with_python_is_not_auto_denied() {
        assert!(super::guard_web_carrier(true, false, true, true).is_ok());
    }
}

/// 交互提示语特征：出现任意一个就认为程序在等待输入。
fn wants_input(text: &str) -> bool {
    const KEYS: &[&str] = &[
        "请输入",
        "请选择",
        "按 1",
        "按1",
        "按任意键",
        "输入选项",
        "选择操作",
        "press any key",
        "enter your",
        "input:",
    ];
    let lower = text.to_lowercase();
    KEYS.iter().any(|k| lower.contains(&k.to_lowercase()))
}
