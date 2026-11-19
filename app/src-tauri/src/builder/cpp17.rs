//! C++17 构建流水线。
//!
//! 状态机：idle → validating → checking_toolchain → installing_toolchain
//!       → compiling → collecting → done / failed / canceled
//!
//! 固定编译命令（spawn 数组参数，不拼 shell，不执行项目内脚本）：
//! g++.exe -std=c++17 -O2 -static -static-libgcc -static-libstdc++ -I src <源文件...> -o <输出exe>

use crate::error::AppError;
use crate::security;
use crate::toolchain::{ToolchainManager, ToolchainState};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tauri::Manager;
use tokio::process::Command;
use tokio::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildDone {
    pub build_id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub duration_ms: u64,
    /// 是否按 Winsock GUI 子系统构建（源码里含 WinMain / CreateWindow，自动追加 -mwindows）
    pub gui: bool,
    /// 终止归因："exit" = g++ 自身退出（退出码可归因编译错误）；
    /// "cancelled" = 被用户取消（kill，此时 error 是降级文案，不能当编译失败回传修复模型）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_reason: Option<String>,
    /// 审计目录（%APPDATA%/WebToExeLhm/builds/<build_id>/，含 meta.json 等四件套）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audit_dir: Option<String>,
    /// 结构化错误码（取消路径带 BUILD_CANCELED，保持前端 settleStage 终态判定不回退）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

pub struct Cpp17Builder;

/// GUI 工程判定：源码出现 WinMain / wWinMain（含子串）或 CreateWindow(CreateWindowEx) 即视为窗口程序。
/// 只读源码前 2 MiB，避免异常大文件拖慢构建。
fn detect_gui(sources: &[PathBuf]) -> bool {
    const MARKERS: [&str; 2] = ["WinMain", "CreateWindow"];
    const MAX_SCAN: usize = 2 * 1024 * 1024;
    for path in sources {
        let Ok(raw) = std::fs::read_to_string(path) else {
            continue;
        };
        let text: &str = if raw.len() > MAX_SCAN {
            raw.get(..MAX_SCAN).unwrap_or(&raw)
        } else {
            &raw
        };
        if MARKERS.iter().any(|m| text.contains(m)) {
            return true;
        }
    }
    false
}

/// Win32 SDK / CRT 里允许直接出现的系统头（不算第三方依赖）。
const SYSTEM_HEADERS: &[&str] = &[
    "windows.h",
    "winsock2.h",
    "winsock.h",
    "ws2tcpip.h",
    "mmsystem.h",
    "mmdeviceapi.h",
    "audioclient.h",
    "audiopolicy.h",
    "avrt.h",
    "ksmedia.h",
    "d3d11.h",
    "dxgi.h",
    "d3dcompiler.h",
    "shellapi.h",
    "shlobj.h",
    "tchar.h",
    "conio.h",
    "io.h",
    "direct.h",
    "process.h",
    "unistd.h",
    "objbase.h",
    "winbase.h",
    "winuser.h",
    "commctrl.h",
    "commdlg.h",
    "gdiplus.h",
    "uxtheme.h",
    "dwmapi.h",
    "psapi.h",
    "tlhelp32.h",
    "winhttp.h",
];

/// 读取源码里所有 `#include` 的头文件名（小写）。
fn included_headers(sources: &[PathBuf]) -> Vec<String> {
    let mut out = Vec::new();
    for path in sources {
        let Ok(text) = std::fs::read_to_string(path) else {
            continue;
        };
        for line in text.lines() {
            let t = line.trim_start();
            if !t.starts_with('#') {
                continue;
            }
            let Some(pos) = t.find("include") else {
                continue;
            };
            let rest = t[pos + "include".len()..].trim_start();
            let mut chars = rest.chars();
            let Some(open) = chars.next() else { continue };
            if open != '<' && open != '"' {
                continue;
            }
            let close_ch = if open == '<' { '>' } else { '"' };
            let Some(end) = rest[1..].find(close_ch) else {
                continue;
            };
            let name = rest[1..1 + end].trim().to_ascii_lowercase();
            if !name.is_empty() {
                out.push(name);
            }
        }
    }
    out
}

/// 是否引用了第三方头文件（决定要不要扫描已部署库）。
///
/// 判定：头文件名带 `.` 或 `/`，且不在 Win32 SDK 白名单、也不是 `sys/` `arpa/`
/// `netinet/` 这些系统路径，就算第三方（`whisper.h`、`opencv2/opencv.hpp`、`SDL2/SDL.h`）。
/// 纯标准库 + Win32 的 Hello World 返回 false → 完全跳过 -I/-L/-l 依赖注入。
fn has_third_party_include(sources: &[PathBuf]) -> bool {
    included_headers(sources).iter().any(|h| {
        let is_system_path = h.starts_with("sys/")
            || h.starts_with("arpa/")
            || h.starts_with("netinet/")
            || h.starts_with("winsock")
            || SYSTEM_HEADERS.contains(&h.as_str());
        (h.contains('.') || h.contains('/')) && !is_system_path
    })
}

/// 源码里是否用到了 Winsock（决定要不要 -lws2_32）。
fn uses_winsock(sources: &[PathBuf]) -> bool {
    sources.iter().any(|p| {
        std::fs::read_to_string(p)
            .map(|t| {
                let l = t.to_ascii_lowercase();
                l.contains("winsock")
                    || l.contains("ws2_32")
                    || l.contains("ws2tcpip")
                    || l.contains("socket")
                    || l.contains("getaddrinfo")
                    || l.contains("inet_")
            })
            .unwrap_or(false)
    })
}

/// 源码里是否用到了 winmm（决定要不要 -lwinmm）。
fn uses_winmm(sources: &[PathBuf]) -> bool {
    sources.iter().any(|p| {
        std::fs::read_to_string(p)
            .map(|t| {
                let l = t.to_ascii_lowercase();
                l.contains("mmsystem")
                    || l.contains("playsound")
                    || l.contains("timebeginperiod")
                    || l.contains("timeendperiod")
                    || l.contains("waveout")
                    || l.contains("wavein")
                    || l.contains("midiout")
                    || l.contains("mcisend")
                    || l.contains("joyget")
            })
            .unwrap_or(false)
    })
}

/// 运行探针可见性补丁：只有在 stdout 被重定向（管道/文件）时，才把 C 层 stdout/stderr
/// 设成无缓冲。交互式控制台程序（贪吃蛇、菜单选择等）启动后先画第一帧再等按键，
/// 而 pipe 下 stdout 是**全缓冲**的，首帧会一直留在缓冲区里 → 平台 3 秒探针拿不到任何
/// 输出，误判「死循环/卡死」并把错误回传给网页 AI，白白烧掉一整轮重写。
/// 直接双击运行时 stdout 是控制台（isatty=1），行为完全不变。
const PROBE_UNBUFFER_CPP: &str = r#"// 平台注入（每个控制台工程都会编译进来，不依赖 AI 是否写对）：
// ① 输出被重定向时让 stdout/stderr 变成无缓冲，运行探针才能看到首帧；
// ② 进程一启动就把控制台代码页切成 UTF-8 —— 源码/可执行字符集都是 UTF-8，
//    控制台默认却是 GBK(936)，不切就会满屏「鎺у埗鍙?」乱码。
//    这里直接用 Win32 API，不走 system("chcp")：PATH/PATHEXT 被裁剪时
//    外部命令会报「'chcp' 不是内部或外部命令」，代码页也就没切成。
#include <cstdio>
#include <io.h>
#ifdef _WIN32
#include <windows.h>
#endif

__attribute__((constructor(101))) void wte_prepare_stdio() {
#ifdef _WIN32
    SetConsoleOutputCP(CP_UTF8);
    SetConsoleCP(CP_UTF8);
#endif
    int fd = _fileno(stdout);
    if (fd >= 0 && _isatty(fd) == 0) {
        setvbuf(stdout, nullptr, _IONBF, 0);
    }
    int fde = _fileno(stderr);
    if (fde >= 0 && _isatty(fde) == 0) {
        setvbuf(stderr, nullptr, _IONBF, 0);
    }
}
"#;

/// 落盘探针补丁编译单元（放在项目 .wte/ 下，不进 src/，因此不会被重复收集）
fn probe_unbuffer_tu(root: &Path) -> Option<PathBuf> {
    let dir = root.join(".wte");
    std::fs::create_dir_all(&dir).ok()?;
    let p = dir.join("probe_unbuffer.cpp");
    if std::fs::read_to_string(&p).ok().as_deref() != Some(PROBE_UNBUFFER_CPP) {
        std::fs::write(&p, PROBE_UNBUFFER_CPP).ok()?;
    }
    Some(p)
}

/// 收集参与编译的源文件。没有任何源文件时直接拒绝构建，
/// 不再自动创建占位 main()：空目录绝不能编译出一个「秒退的假程序」还报构建成功。
fn ensure_sources(root: &Path) -> Result<Vec<PathBuf>, AppError> {
    let mut sources = security::collect_sources(root);
    if sources.is_empty() {
        return Err(AppError::new(
            "PROJECT_NO_SOURCE",
            "本地无源码，且未从网页捕获到代码",
        ));
    }
    sources.sort();
    Ok(sources)
}

/// 在最后一个 `#include` 行之后插入 `#include <windows.h>`；没有 include 就放文件开头。
fn add_windows_include(code: &str) -> String {
    if code.to_ascii_lowercase().contains("#include <windows.h>") {
        return code.to_string();
    }
    let lines: Vec<&str> = code.split_inclusive('\n').collect();
    match lines.iter().rposition(|l| l.trim_start().starts_with("#include")) {
        Some(i) => {
            let mut out = String::new();
            for (j, l) in lines.iter().enumerate() {
                out.push_str(l);
                if j == i {
                    if !l.ends_with('\n') {
                        out.push('\n');
                    }
                    out.push_str("#include <windows.h>\n");
                }
            }
            out
        }
        None => format!("#include <windows.h>\n{code}"),
    }
}

/// 本地物理拦截：源码含中文、却没有切控制台代码页时，
/// 直接补上 `#include <windows.h>`，并在 `main` 首行注入
/// `SetConsoleOutputCP(CP_UTF8); SetConsoleCP(CP_UTF8);`。
///
/// 乱码根因是「源码 / 可执行字符集 UTF-8 + 控制台默认 GBK(936)」；直接调 Win32 API
/// 切代码页，不依赖外部 `chcp.exe`（PATH/PATHEXT 被裁剪时会报
/// 「'chcp' 不是内部或外部命令」，代码页没切成 → 中文全乱码）。
/// 纯语法漏洞不必再丢给 AI 重写一轮——省一次往返、省 Token。
/// Win32 GUI 程序没有控制台，跳过。
fn patch_console_utf8(sources: &[PathBuf]) -> Vec<String> {
    let mut patched = Vec::new();
    for path in sources {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !matches!(ext.as_str(), "c" | "cpp" | "cc" | "cxx" | "c++") {
            continue;
        }
        let Ok(src) = std::fs::read_to_string(path) else {
            continue;
        };
        let has_cjk = src.chars().any(|c| {
            matches!(c as u32, 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF)
        });
        // 已经是 API 写法的（或老版本注入过 chcp 的）不再重复注入
        if !has_cjk || src.contains("SetConsoleOutputCP") || src.contains("chcp 65001") {
            continue;
        }
        let lower = src.to_ascii_lowercase();
        if lower.contains("winmain") || lower.contains("createwindow") {
            continue;
        }
        let out = add_windows_include(&src);
        // system() 声明在 <cstdlib>，漏了会直接编译失败
        let mut out = out;
        let lower_out_pre = out.to_ascii_lowercase();
        if !(lower_out_pre.contains("<cstdlib>") || lower_out_pre.contains("<stdlib.h>")) {
            out = format!("#include <cstdlib>\n{out}");
        }
        let lower_out = out.to_ascii_lowercase();
        // 只在能找到 int main 的编译单元里注入代码页；utils.cpp 之类只需要补齐头文件
        let Some(main_pos) = lower_out.find("int main") else {
            if out != src && std::fs::write(path, &out).is_ok() {
                patched.push(
                    path.file_name().unwrap_or_default().to_string_lossy().to_string(),
                );
            }
            continue;
        };
        let Some(brace_rel) = out[main_pos..].find('{') else {
            continue;
        };
        let brace = main_pos + brace_rel;
        let mut fixed = out;
        fixed.insert_str(
            brace + 1,
            "\n    SetConsoleOutputCP(CP_UTF8); // WebToExeLhm 本地注入：控制台切 UTF-8，消除中文乱码\n    SetConsoleCP(CP_UTF8);\n",
        );
        if std::fs::write(path, &fixed).is_ok() {
            patched.push(
                path.file_name().unwrap_or_default().to_string_lossy().to_string(),
            );
        }
    }
    patched
}

impl Cpp17Builder {
    /// 执行完整构建。事件直接通过 app 发射（build://progress / build://log / build://done）。
    pub async fn run(
        app: &tauri::AppHandle,
        build_id: &str,
        root: &Path,
        output_dir: &Path,
        cancel: Arc<AtomicBool>,
        toolchain: &ToolchainManager,
        manifest: &crate::toolchain::Manifest,
        mode: &str,
    ) -> Result<BuildDone, AppError> {
        let started = Instant::now();
        let stage = |name: &str, msg: &str| {
            crate::events::emit_build(
                app,
                build_id,
                "progress",
                serde_json::json!({ "stage": name, "message": msg }),
            );
        };

        // ---- validating ----
        stage("validating", "校验项目目录");
        let root = security::validate_project_root(root.to_str().unwrap_or(""))?;
        // 目录本身合法即可选中，但没有任何 .cpp 时不允许构建：
        // 必须先从网页抓到代码并写盘，否则只会编译出一个空程序。
        let sources = ensure_sources(&root)?;
        let mut gui = detect_gui(&sources);
        if gui {
            // GUI 工程（cpp_gui 技能 / WinMain）：自动隐藏控制台黑框
            crate::events::emit_build(
                app,
                build_id,
                "log",
                serde_json::json!({
                    "stream": "stdout",
                    "line": "识别到 GUI 工程（WinMain / CreateWindow），自动追加 -mwindows 参数",
                    "ts": chrono_ms(),
                }),
            );
        }

        // ---- Qt 依赖嗅探：源码含 #include <Q...> 时必须有已配置的 Qt 环境 ----
        let qt_root = if crate::qt::detect_qt(&sources) {
            gui = true; // Qt 程序是 GUI 子系统，隐藏控制台黑框
            match crate::qt::load_qt_env() {
                Some(p) => {
                    crate::events::emit_build(
                        app,
                        build_id,
                        "log",
                        serde_json::json!({
                            "stream": "stdout",
                            "line": format!("检测到 Qt 工程，使用已配置环境：{}", p.to_string_lossy()),
                            "ts": chrono_ms(),
                        }),
                    );
                    Some(p)
                }
                None => {
                    crate::events::emit_build(
                        app,
                        build_id,
                        "log",
                        serde_json::json!({
                            "stream": "stderr",
                            "line": "检测到代码使用了 Qt 框架，但当前未配置 Qt 环境",
                            "ts": chrono_ms(),
                        }),
                    );
                    return Err(AppError::new(
                        "MISSING_QT_ENV",
                        "检测到代码使用了 Qt 框架，但当前未配置 Qt 环境",
                    ));
                }
            }
        } else {
            None
        };

        // ---- 扩展环境嗅探：OpenCV / FFmpeg 源码引用但未配置则中断，前端弹配置向导 ----
        let mut opencv_root: Option<PathBuf> = None;
        let mut ffmpeg_root: Option<PathBuf> = None;
        for lib in crate::ext_env::detect_ext_libs(&sources) {
            let configured = crate::ext_env::load_ext_env(lib);
            match configured {
                Some(p) => {
                    crate::events::emit_build(
                        app,
                        build_id,
                        "log",
                        serde_json::json!({
                            "stream": "stdout",
                            "line": format!("检测到 {lib} 工程，使用已配置环境：{}", p.to_string_lossy()),
                            "ts": chrono_ms(),
                        }),
                    );
                    if lib == "opencv" {
                        opencv_root = Some(p);
                    } else if lib == "ffmpeg" {
                        ffmpeg_root = Some(p);
                    }
                }
                None => {
                    crate::events::emit_build(
                        app,
                        build_id,
                        "log",
                        serde_json::json!({
                            "stream": "stderr",
                            "line": format!("检测到代码使用了 {lib}，但当前未配置该环境"),
                            "ts": chrono_ms(),
                        }),
                    );
                    // 通知前端弹「环境自治部署」窗：用户授权后即可自动下载部署
                    crate::commands::env::notify_missing_env(app, build_id, &lib);
                    return Err(AppError::new(
                        "MISSING_EXT_ENV",
                        format!("检测到代码使用了 {lib}，但当前未配置环境"),
                    ));
                }
            }
        }

        // ---- checking_toolchain ----
        stage("checking_toolchain", "检查 MinGW 工具链");
        let st = toolchain.status("mingw64-cpp17", manifest);
        if st.state != ToolchainState::Ready {
            // ---- installing_toolchain ----
            stage("installing_toolchain", "安装 MinGW 工具链（首次约 40-50MB）");
            toolchain
                .install("mingw64-cpp17", manifest, cancel.clone(), app)
                .await?;
        }
        let gpp = toolchain.gpp_path("mingw64-cpp17", manifest)?;
        // 把 MinGW 的 bin/ 目录 prepend 到 PATH：cc1plus/ld/as 等子进程依赖它找自身 DLL，
        // 尤其使用系统已装 MinGW（Qt/WinLibs）时不设置会报 "cc1plus not found" 或 DLL 缺失。
        let mingw_bin = gpp.parent().unwrap().to_path_buf();
        let mut path_list = vec![mingw_bin.clone()];
        if let Some(p) = std::env::var_os("PATH") {
            path_list.extend(std::env::split_paths(&p));
        }
        let path_env = std::env::join_paths(path_list).unwrap_or_default();

        // ---- compiling ----
        stage("compiling", "调用 g++ 编译");
        // 产物名 = 需求词（目录名去掉自动生成的时间戳），如 3d射击游戏_20261107_1934 → 3d射击游戏
        let project_name = crate::builder::product_name(&root);
        let out_exe = output_dir.join(format!("{}.exe", project_name));
        fs_remove_output(output_dir, &out_exe)?;

        // ---- 创作者署名：生成 version.rc → windres 编译为 .o → 链接进 exe ----
        // 右键产物属性可见 CompanyName / LegalCopyright（WebToExeLhm）。
        // windres 与 g++ 同目录（MinGW bin/），失败不阻断构建（仅记日志降级）。
        let ver_obj = match write_version_rc(&root, &project_name) {
            Ok(rc) => {
                let windres = gpp.with_file_name("windres.exe");
                let obj = root.join("version.o");
                let r = Command::new(&windres)
                    .arg(dunce::simplified(&rc))
                    .arg("-o")
                    .arg(dunce::simplified(&obj))
                    .env("PATH", &path_env)
                    .output()
                    .await;
                match r {
                    Ok(o) if o.status.success() && obj.exists() => {
                        crate::events::emit_build(
                            app,
                            build_id,
                            "log",
                            serde_json::json!({
                                "stream": "stdout",
                                "line": "已注入创作者版本信息（WebToExeLhm）",
                                "ts": chrono_ms(),
                            }),
                        );
                        Some(obj)
                    }
                    Ok(o) => {
                        crate::events::emit_build(
                            app,
                            build_id,
                            "log",
                            serde_json::json!({
                                "stream": "stderr",
                                "line": format!("windres 编译 version.rc 失败（忽略，不影响编译）：{}", String::from_utf8_lossy(&o.stderr).trim()),
                                "ts": chrono_ms(),
                            }),
                        );
                        None
                    }
                    Err(e) => {
                        crate::events::emit_build(
                            app,
                            build_id,
                            "log",
                            serde_json::json!({
                                "stream": "stderr",
                                "line": format!("windres 启动失败（忽略，不影响编译）：{e}"),
                                "ts": chrono_ms(),
                            }),
                        );
                        None
                    }
                }
            }
            Err(e) => {
                crate::events::emit_build(
                    app,
                    build_id,
                    "log",
                    serde_json::json!({
                        "stream": "stderr",
                        "line": format!("生成 version.rc 失败（忽略，不影响编译）：{}", e.message),
                        "ts": chrono_ms(),
                    }),
                );
                None
            }
        };

        // ---- 应用图标注入：assets/app.ico 存在时生成 icon.rc → windres 编译 → 链接进 exe ----
        // 与 version.rc 同一套降级策略：失败仅记日志，绝不阻断构建。
        // windres 设 current_dir=项目根，让 icon.rc 里的相对路径 assets\app.ico 可解析。
        let icon_obj = match write_icon_rc(&root, mode) {
            Ok(Some(rc)) => {
                let windres = gpp.with_file_name("windres.exe");
                let obj = root.join("icon.o");
                let r = Command::new(&windres)
                    .arg(dunce::simplified(&rc))
                    .arg("-o")
                    .arg(dunce::simplified(&obj))
                    .current_dir(dunce::simplified(&root))
                    .env("PATH", &path_env)
                    .output()
                    .await;
                match r {
                    Ok(o) if o.status.success() && obj.exists() => {
                        crate::events::emit_build(
                            app,
                            build_id,
                            "log",
                            serde_json::json!({
                                "stream": "stdout",
                                "line": "已注入应用图标（assets/app.ico → 整数资源 ID 1）",
                                "ts": chrono_ms(),
                            }),
                        );
                        Some(obj)
                    }
                    Ok(o) => {
                        crate::events::emit_build(
                            app,
                            build_id,
                            "log",
                            serde_json::json!({
                                "stream": "stderr",
                                "line": format!("windres 编译 icon.rc 失败（忽略，不影响编译）：{}", String::from_utf8_lossy(&o.stderr).trim()),
                                "ts": chrono_ms(),
                            }),
                        );
                        None
                    }
                    Err(e) => {
                        crate::events::emit_build(
                            app,
                            build_id,
                            "log",
                            serde_json::json!({
                                "stream": "stderr",
                                "line": format!("windres 启动失败（忽略，不影响编译）：{e}"),
                                "ts": chrono_ms(),
                            }),
                        );
                        None
                    }
                }
            }
            Ok(None) => None,
            Err(e) => {
                crate::events::emit_build(
                    app,
                    build_id,
                    "log",
                    serde_json::json!({
                        "stream": "stderr",
                        "line": format!("生成 icon.rc 失败（忽略，不影响编译）：{}", e.message),
                        "ts": chrono_ms(),
                    }),
                );
                None
            }
        };

        // ---- 本地物理拦截：中文控制台程序漏了 SetConsoleOutputCP，平台直接补齐，不问 AI ----
        let patched_console = patch_console_utf8(&sources);
        if !patched_console.is_empty() {
            crate::events::emit_build(
                app,
                build_id,
                "log",
                serde_json::json!({
                    "stream": "stdout",
                    "line": format!(
                        "[SYS] 已本地补全控制台 UTF-8 设置（无需 AI 重写）：{}",
                        patched_console.join("、")
                    ),
                    "ts": chrono_ms(),
                }),
            );
        }

        // ---- 编译文件清单：多文件工程必须让用户看见「到底编了哪几个文件」 ----
        // 漏编译 math_utils.cpp 时的表现是 undefined reference，光看报错根本猜不到是漏文件。
        let source_list: Vec<String> = sources
            .iter()
            .map(|s| {
                s.strip_prefix(&root)
                    .unwrap_or(s)
                    .to_string_lossy()
                    .replace('\\', "/")
            })
            .collect();
        crate::events::emit_build(
            app,
            build_id,
            "log",
            serde_json::json!({
                "stream": "stdout",
                "line": format!(
                    "参与编译的源文件 {} 个：{}",
                    sources.len(),
                    source_list.join("、")
                ),
                "ts": chrono_ms(),
            }),
        );

        // ---- 智能重试循环（全能编译引擎）：编译失败不直接判死 ----
        // ① undefined reference → Windows 符号→系统库映射表自动补 -l 重试（纯本地，零 AI 成本）
        // ② fatal error: xxx.h: No such file → 依赖自寻址（bootstrap_ask_ai 要直链 → 白名单下载
        //    → 解压到 toolchains/ → -I 注入）重试
        // 最多 MAX_AUTO_FIX_ROUNDS 轮自愈；仍失败才按普通编译错误回传 AI 修复闭环。
        const MAX_AUTO_FIX_ROUNDS: u32 = 3;
        // 源码级预置：检测到 WASAPI / COM 音频代码时，首轮就带上系统导入库，
        // 不用等 undefined reference 再补一轮（Win10+ MinGW 都已提供这些 .a）。
        let mut extra_libs: Vec<String> = wasapi_libs_if_needed(&sources);
        if !extra_libs.is_empty() {
            crate::events::emit_build(
                app,
                build_id,
                "log",
                serde_json::json!({
                    "stream": "stdout",
                    "line": format!(
                        "[SYS] 检测到 WASAPI/COM 音频代码，已预置系统库：{}",
                        extra_libs.iter().map(|l| format!("-l{l}")).collect::<Vec<_>>().join(" ")
                    ),
                    "ts": chrono_ms(),
                }),
            );
        }
        let mut extra_includes: Vec<PathBuf> = Vec::new();
        // 链接期编译宏（目前只有 INITGUID：让 DEFINE_GUID 在源码内实例化，
        // 解决 MinGW 缺少 IID_IAudioClient / IID_IMMDeviceEnumerator 等符号的问题）
        let mut extra_defines: Vec<String> = Vec::new();
        // 已部署第三方库的 -L 目录（环境索引主动注入，首发即带，不必等 undefined reference 再补）
        let mut extra_link_dirs: Vec<PathBuf> = Vec::new();
        let mut resolved_headers: Vec<String> = Vec::new();
        let mut auto_round: u32 = 0;
        // ---- 环境索引：项目引用了「已部署第三方库」→ 首发即注入其 -I / -L / -l ----
        // 复用 dep_fetch 的已部署库扫描（工具链缓存 %APPDATA%/WebToExeLhm/toolchains 下含头/库的目录）。
        // 这样 Whisper 等绿色包只要部署过，g++ 第一轮就能过，无需先编译失败再自愈。
        // 纯净编译闸门：源码没有任何第三方 #include 时，完全跳过依赖扫描，
        // 保证 Hello World 的命令行里不会出现任何额外的 -I / -L / -l。
        if !has_third_party_include(&sources) {
            crate::events::emit_build(
                app,
                build_id,
                "log",
                serde_json::json!({
                    "stream": "stdout",
                    "line": "[SYS] 未检测到第三方 #include，跳过依赖扫描（纯净编译）",
                    "ts": chrono_ms(),
                }),
            );
        } else {
            let deployed_root = crate::builder::dep_fetch::toolchains_root();
            let dep_includes = crate::builder::dep_fetch::deployed_include_dirs(&deployed_root, &sources);
            let dep_links = crate::builder::dep_fetch::deployed_link_args(&deployed_root, &sources);
            if !dep_includes.is_empty() || !dep_links.is_empty() {
                for inc in dep_includes {
                    if !extra_includes.iter().any(|x| x == &inc) {
                        extra_includes.push(inc);
                    }
                }
                for (dir, names) in dep_links {
                    if !extra_link_dirs.iter().any(|x| x == &dir) {
                        extra_link_dirs.push(dir);
                    }
                    for n in names {
                        // 白名单校验：非法库名（含路径/许可证文件名）绝不进 -l
                        if is_clean_lib_name(&n) && !extra_libs.iter().any(|x| x == &n) {
                            extra_libs.push(n);
                        }
                    }
                }
                crate::events::emit_build(
                    app,
                    build_id,
                    "log",
                    serde_json::json!({
                        "stream": "stdout",
                        "line": format!(
                            "[SYS] 环境索引命中已部署第三方库，首发注入 -I x{} / -L x{} / -l [{}]",
                            extra_includes.len(),
                            extra_link_dirs.len(),
                            extra_libs.join(" ")
                        ),
                        "ts": chrono_ms(),
                    }),
                );
            }
        }
        // 成功路径产物（循环外继续使用；首次赋值在循环内，初始 None 仅为消除未初始化告警）
        #[allow(unused_assignments)]
        let mut audit_dir_done: Option<String> = None;
        #[allow(unused_assignments)]
        let mut final_exit_code: Option<i32> = None;
        // yield 增量缓冲：循环外声明 + 开启（open 已存在则复用，重试轮无缝续写）
        let yield_store = app.state::<crate::AppState>().build_output.clone();
        yield_store.open(build_id);

        'attempt: loop {
        let mut cmd = Command::new(&gpp);
        cmd.env("PATH", &path_env);
        // Qt 工程是动态链接：全局 -static 与 Qt 动态库冲突，仅保留 libgcc/libstdc++ 静态化
        if qt_root.is_some() {
            cmd.args(["-std=c++17", "-O2", "-static-libgcc", "-static-libstdc++"]);
            // Qt6 的 QString(const char*) 默认 fromUtf8，字符串字面量必须是 UTF-8
            cmd.args(["-finput-charset=UTF-8", "-fexec-charset=UTF-8"]);
        } else {
            cmd.args(["-std=c++17", "-O2", "-static", "-static-libgcc", "-static-libstdc++"]);
            // 编码闭环：源码按 UTF-8 读入，可执行文件里的字面量也按 UTF-8 生成。
            // 配合平台注入的控制台代码页（SetConsoleOutputCP(CP_UTF8)，编译前自动注入），
            // 中文输出不再乱码；不再依赖外部 chcp.exe。
            //
            // 例外：Win32 GUI（-mwindows）走 ANSI API（MessageBoxA / TextOutA 等），
            // 按系统 ANSI 代码页（GBK）解析，所以 GUI 工程保留 GBK 执行字符集。
            if gui {
                cmd.args(["-finput-charset=UTF-8", "-fexec-charset=GBK"]);
            } else {
                cmd.args(["-finput-charset=UTF-8", "-fexec-charset=UTF-8"]);
            }
        }
        // -I src 是底线；带头文件的子目录（src/core/math_utils.h）也要进 -I，
        // 否则 main.cpp 里的 #include "math_utils.h" 直接 fatal error。
        for inc in crate::security::collect_include_dirs(&root) {
            cmd.arg("-I").arg(dunce::simplified(&inc));
        }
        // ② 依赖自寻址补齐的 -I（AI 绿色包解压后定位到的头文件目录）
        for inc in &extra_includes {
            cmd.arg("-I").arg(dunce::simplified(inc));
        }
        // 全部源文件（递归收集的结果）一次性拼进命令行：单次 g++ 调用完成编译 + 链接
        for s in &sources {
            cmd.arg(dunce::simplified(s));
        }
        // 控制台工程追加探针补丁（Qt 动态库工程不掺入，避免影响其符号环境）
        if !gui && qt_root.is_none() {
            if let Some(p) = probe_unbuffer_tu(&root) {
                cmd.arg(dunce::simplified(&p));
            }
        }
        // Qt 工程：追加 Include/Lib 路径与 Qt6 核心库（-l 必须在源文件之后）
        if let Some(qt) = &qt_root {
            for a in crate::qt::qt_compile_args(qt) {
                cmd.arg(a);
            }
        }
        // OpenCV / FFmpeg：追加对应 Include/Lib 与导入库（-l 必须在源文件之后）
        if let Some(ocv) = &opencv_root {
            for a in crate::ext_env::opencv_compile_args(ocv) {
                cmd.arg(a);
            }
        }
        if let Some(ff) = &ffmpeg_root {
            for a in crate::ext_env::ffmpeg_compile_args(ff) {
                cmd.arg(a);
            }
        }
        // 版本信息对象（windres 产物）
        if let Some(obj) = &ver_obj {
            cmd.arg(dunce::simplified(obj));
        }
        // 应用图标对象（icon.rc → windres → icon.o）：注入整数资源 ID 1
        if let Some(obj) = &icon_obj {
            cmd.arg(dunce::simplified(obj));
        }
        // Win32 GUI 工程：-mwindows 隐藏控制台黑框，并自动链接 user32/gdi32 等系统库
        if gui {
            cmd.arg("-mwindows");
        }
        // 线程安全运行时是编译选项（不是库）；系统库只在源码真的用到时才链接，
        // 纯标准库的 Hello World 一个 -l 都不加。
        cmd.arg("-mthreads");
        if uses_winsock(&sources) {
            cmd.arg("-lws2_32");
        }
        if uses_winmm(&sources) {
            cmd.arg("-lwinmm");
        }
        // 链接期宏（INITGUID 等，自愈轮生效）
        for d in &extra_defines {
            cmd.arg(format!("-D{d}"));
        }
        // ① 链接库智能补齐产物（undefined reference → -l 自动寻址，重试轮生效）
        for l in &extra_libs {
            cmd.arg(format!("-l{l}"));
        }
        // ①.5 已部署第三方库的 -L 目录（环境索引主动注入）
        for d in &extra_link_dirs {
            cmd.arg("-L").arg(dunce::simplified(d));
        }
        cmd.arg("-o").arg(dunce::simplified(&out_exe));
        cmd.current_dir(dunce::simplified(&root));
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::piped());

        // 防御断言：dunce 已规范化，若仍有 \\?\ 前缀则说明路径来源异常，挡在 spawn 之前
        for a in cmd.as_std().get_args() {
            if a.to_string_lossy().starts_with(r"\\?\") {
                return Err(AppError::internal().with_detail(format!(
                    "路径仍含 \\\\?\\ 前缀: {}",
                    a.to_string_lossy()
                )));
            }
        }

        // ---- 审计落盘准备：完整命令行 + 起始时间戳（对标 execution.json 退出码归因）----
        let audit_started_ms = chrono_ms();
        let cmdline = {
            let mut parts = vec![format!("\"{}\"", gpp.to_string_lossy())];
            for a in cmd.as_std().get_args() {
                let s = a.to_string_lossy().to_string();
                if s.contains(' ') {
                    parts.push(format!("\"{s}\""));
                } else {
                    parts.push(s);
                }
            }
            parts.join(" ")
        };

        // ---- 参数白名单校验 + 完整命令行打印 ----
        // 用户要求「底层到底给 g++ 传了什么」可见；一旦出现 .lib / licenses / COPYING
        // 这类非代码文件，说明参数被污染，必须在 spawn 之前拦下来。
        for a in cmd.as_std().get_args() {
            let s = a.to_string_lossy();
            let lower = s.replace('\\', "/").to_ascii_lowercase();
            if lower.ends_with(".lib")
                || lower.contains("/licenses/")
                || lower.contains("copying")
            {
                return Err(AppError::internal().with_detail(format!(
                    "编译参数被污染：{s}（已拦截，非代码文件禁止进入 g++ 命令行）"
                )));
            }
        }
        crate::events::emit_build(
            app,
            build_id,
            "log",
            serde_json::json!({
                "stream": "stdout",
                "line": format!("[SYS] g++ 命令行：{cmdline}"),
                "ts": chrono_ms(),
            }),
        );

        let mut child = cmd
            .spawn()
            .map_err(|e| AppError::spawn_failed().with_detail(e.to_string()))?;
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        // 审计旁路：日志泵转发给前端的同时，把 stdout/stderr 原始字节各留一份完整副本
        //（events.rs 的 LineSink 只有 stderr 且有 400 行上限，这里独立 tee，不动日志泵）
        let so_buf: crate::builder::audit::TeeBuf = Arc::new(std::sync::Mutex::new(Vec::new()));
        let se_buf: crate::builder::audit::TeeBuf = Arc::new(std::sync::Mutex::new(Vec::new()));
        let first_output_ms = Arc::new(AtomicU64::new(0));

        // 日志泵：两路并行读，攒批 emit（每 100ms 或 20 行一条事件，防 IPC 打爆 CPU）
        // yield_store 已在循环外声明开启，这里只把句柄 clone 进两个泵闭包。
        let yield_so = {
            let store = yield_store.clone();
            let bid = build_id.to_string();
            Some(Box::new(move |s: &str, l: &str| store.push_line(&bid, s, l)) as Box<dyn Fn(&str, &str) + Send + Sync>)
        };
        let yield_se = {
            let store = yield_store.clone();
            let bid = build_id.to_string();
            Some(Box::new(move |s: &str, l: &str| store.push_line(&bid, s, l)) as Box<dyn Fn(&str, &str) + Send + Sync>)
        };
        let app_so = app.clone();
        let bid_so = build_id.to_string();
        let so_tee_buf = so_buf.clone();
        let so_first = first_output_ms.clone();
        let so = tokio::spawn(async move {
            if let Some(r) = stdout {
                let tee = crate::builder::audit::Tee::new(r, so_tee_buf, so_first);
                crate::events::batched_log_pump_to(app_so, bid_so, "stdout", tee, None, yield_so)
                    .await;
            }
        });
        let app_se = app.clone();
        let bid_se = build_id.to_string();
        // 旁路收集 g++ 的原始 stderr：前端日志有 300 行上限，超了就把红字裁掉，
        // 这里留一份完整的，构建失败时原样透传给 AI（否则它只能看到「编译失败」四个字）。
        let err_sink: crate::events::LineSink = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink_for_pump = err_sink.clone();
        let se_tee_buf = se_buf.clone();
        let se_first = first_output_ms.clone();
        let se = tokio::spawn(async move {
            if let Some(r) = stderr {
                let tee = crate::builder::audit::Tee::new(r, se_tee_buf, se_first);
                crate::events::batched_log_pump_to(app_se, bid_se, "stderr", tee, Some(sink_for_pump), yield_se)
                    .await;
            }
        });

        // 审计收口：成功 / 失败 / 取消三条结束路径统一调用，写四件套 + prune
        let audit_path = crate::builder::audit::audit_dir(app, build_id);
        let audit_dir_str = audit_path.to_string_lossy().to_string();
        let builds_root = audit_path.parent().map(|p| p.to_path_buf());
        let audit_cmd = gpp.to_string_lossy().to_string();
        let audit_sources = source_list.clone();
        let finalize_audit = move |ok: bool,
                                   exit_code: Option<i32>,
                                   terminal_reason: &str,
                                   output_path: Option<String>|
              -> Option<String> {
            let stdout_text = so_buf
                .lock()
                .map(|b| String::from_utf8_lossy(&b).to_string())
                .unwrap_or_default();
            let stderr_text = se_buf
                .lock()
                .map(|b| String::from_utf8_lossy(&b).to_string())
                .unwrap_or_default();
            let first = first_output_ms.load(Ordering::Relaxed);
            let meta = crate::builder::audit::AuditMeta {
                cmd: audit_cmd,
                sources: audit_sources,
                ok,
                exit_code,
                terminal_reason: terminal_reason.to_string(),
                started_ms: audit_started_ms,
                first_output_ms: (first > 0).then_some(first),
                ended_ms: Some(chrono_ms()),
                stdout_bytes: stdout_text.len() as u64,
                stderr_bytes: stderr_text.len() as u64,
                output_path,
            };
            match crate::builder::audit::write_audit(&audit_path, &meta, &stdout_text, &stderr_text, &cmdline) {
                Ok(()) => {
                    if let Some(root) = &builds_root {
                        crate::builder::audit::prune_builds(root, 50);
                    }
                    Some(audit_dir_str)
                }
                Err(e) => {
                    eprintln!("[WebToExeLhm] 构建审计落盘失败：{e}");
                    None
                }
            }
        };

        // 等待完成（超时 5 分钟，可取消）
        let timeout = Duration::from_secs(300);
        // terminal_reason：exit = g++ 自身退出；cancelled = 被 kill，退出码无归因意义
        let mut cancelled = false;
        let status = tokio::select! {
            _ = tokio::time::sleep(timeout) => {
                let _ = child.kill().await;
                return Err(AppError::build_timeout());
            }
            _ = wait_cancel(&cancel) => {
                let _ = child.kill().await;
                cancelled = true;
                None
            }
            st = child.wait() => Some(st.map_err(|e| AppError::internal().with_detail(e.to_string()))?),
        };
        // 等日志泵读干净管道（kill 后 EOF）——审计落盘需要完整输出
        let _ = so.await;
        let _ = se.await;

        // ---- 取消路径：写审计（reason=cancelled）+ 降级文案，不当编译错误回传修复模型 ----
        if cancelled || cancel.load(Ordering::Relaxed) {
            let audit = finalize_audit(false, None, "cancelled", None);
            let duration_ms = started.elapsed().as_millis() as u64;
            yield_store.close(build_id);
            return Ok(BuildDone {
                build_id: build_id.to_string(),
                ok: false,
                output_path: None,
                exit_code: None,
                error: Some(
                    "进程异常终止（reason=cancelled），无法归因为编译错误，本轮构建已取消".to_string(),
                ),
                duration_ms,
                gui,
                terminal_reason: Some("cancelled".to_string()),
                audit_dir: audit,
                code: Some("BUILD_CANCELED".to_string()),
            });
        }
        let status = status.expect("非取消路径必有退出状态");

        if !status.success() {
            // ---- 本轮失败：先走平台自愈（① 补 -l ② 补 -I），自愈不了再判死 ----
            let raw_err = err_sink
                .lock()
                .map(|v| v.join("\n"))
                .unwrap_or_default();
            if auto_round < MAX_AUTO_FIX_ROUNDS {
                // ① 链接库智能补齐：undefined reference → Windows 系统库映射表
                let mut current_libs: Vec<String> = cmd
                    .as_std()
                    .get_args()
                    .filter_map(|a| {
                        a.to_str()
                            .and_then(|s| s.strip_prefix("-l"))
                            .map(|s| s.to_string())
                    })
                    .collect();
                if gui {
                    // -mwindows 由 MinGW spec 自动带上这批系统库，不必重复补
                    for l in ["user32", "gdi32", "comdlg32", "winspool"] {
                        current_libs.push(l.to_string());
                    }
                }
                let libs = missing_link_libs(&raw_err, &current_libs);
                // WASAPI / COM：MinGW 的 libuuid 并不包含 IID_IAudioClient 等 GUID，
                // 用 -DINITGUID 让 DEFINE_GUID 在源码内实例化，比继续找 .a 更可靠。
                // 仅当只有一个翻译单元包含相关头文件时启用，避免多 TU 重复定义 GUID。
                let add_initguid = !extra_defines.iter().any(|d| d == "INITGUID")
                    && needs_initguid(&raw_err)
                    && can_initguid(&sources);
                if !libs.is_empty() || add_initguid {
                    auto_round += 1;
                    let mut parts: Vec<String> = Vec::new();
                    if add_initguid {
                        extra_defines.push("INITGUID".to_string());
                        parts.push("-DINITGUID".to_string());
                    }
                    if !libs.is_empty() {
                        parts.extend(libs.iter().map(|l| format!("-l{l}")));
                    }
                    let reason = if libs.is_empty() {
                        "COM 接口 IID".to_string()
                    } else {
                        libs.join("、")
                    };
                    crate::events::emit_build(
                        app,
                        build_id,
                        "log",
                        serde_json::json!({
                            "stream": "stdout",
                            "line": format!(
                                "[SYS] 链接自愈：undefined reference 命中 {}，追加 {} 后重试编译（自愈第 {auto_round} 轮）",
                                reason,
                                parts.join(" ")
                            ),
                            "ts": chrono_ms(),
                        }),
                    );
                    extra_libs.extend(libs);
                    continue 'attempt;
                }
                // ② 依赖自寻址：缺头文件 → AI 给 MinGW 绿色包直链 → 白名单下载 → -I 注入
                let headers: Vec<String> =
                    crate::builder::dep_fetch::parse_missing_headers(&raw_err)
                        .into_iter()
                        .filter(|h| !resolved_headers.contains(h))
                        .collect();
                if let Some(header) = headers.first() {
                    auto_round += 1;
                    crate::events::emit_build(
                        app,
                        build_id,
                        "log",
                        serde_json::json!({
                            "stream": "stdout",
                            "line": format!(
                                "[SYS] 缺头文件 {header}，触发依赖自寻址：向 AI 请求 MinGW 兼容绿色包直链（自愈第 {auto_round} 轮）"
                            ),
                            "ts": chrono_ms(),
                        }),
                    );
                    match crate::builder::dep_fetch::resolve_dep(header, None).await {
                        Ok(dep) => {
                            crate::events::emit_build(
                                app,
                                build_id,
                                "log",
                                serde_json::json!({
                                    "stream": "stdout",
                                    "line": format!(
                                        "[SYS] 依赖自寻址成功：已定位 {}，自动追加 -I {}，重试编译",
                                        dep.header_path.to_string_lossy(),
                                        dep.include_dir.to_string_lossy()
                                    ),
                                    "ts": chrono_ms(),
                                }),
                            );
                            resolved_headers.push(header.clone());
                            extra_includes.push(dep.include_dir);
                            continue 'attempt;
                        }
                        Err(e) => {
                            crate::events::emit_build(
                                app,
                                build_id,
                                "log",
                                serde_json::json!({
                                    "stream": "stderr",
                                    "line": format!(
                                        "[SYS] 依赖自寻址失败（{}）：{}，按普通编译失败回传 AI 修复",
                                        e.code, e.message
                                    ),
                                    "ts": chrono_ms(),
                                }),
                            );
                        }
                    }
                }
            }
            // ---- 无法自愈：完整 stderr 透传（AI 修复必须看到真实红字，
            //      undefined reference / 缺头文件 / 语法错一行不筛）----
            let detail = format_build_error(&raw_err, status.code());
            crate::events::emit_build(
                app,
                build_id,
                "log",
                serde_json::json!({
                    "stream": "stderr",
                    "line": format!("编译失败（退出码 {}），完整报错已随构建结果回传给 AI", status.code().unwrap_or(-1)),
                    "ts": chrono_ms(),
                }),
            );
            let audit = finalize_audit(false, status.code(), "exit", None);
            yield_store.close(build_id);
            return Ok(BuildDone {
                build_id: build_id.to_string(),
                ok: false,
                output_path: None,
                exit_code: status.code(),
                error: Some(detail),
                duration_ms: started.elapsed().as_millis() as u64,
                gui,
                terminal_reason: Some("exit".to_string()),
                audit_dir: audit,
                code: None,
            });
        }

        // ---- 本轮成功：写审计四件套，跳出循环走 collecting ----
        final_exit_code = status.code();
        audit_dir_done = finalize_audit(
            true,
            status.code(),
            "exit",
            Some(out_exe.to_string_lossy().to_string()),
        );
        break 'attempt;
        } // 'attempt：智能重试循环结束

        // ---- collecting ----
        stage("collecting", "检查产物");
        let duration_ms = started.elapsed().as_millis() as u64;
        if !out_exe.exists() {
            yield_store.close(build_id);
            return Ok(BuildDone {
                build_id: build_id.to_string(),
                ok: false,
                output_path: None,
                exit_code: final_exit_code,
                error: Some("编译成功但未找到产物".to_string()),
                duration_ms,
                gui,
                terminal_reason: Some("exit".to_string()),
                audit_dir: audit_dir_done.clone(),
                code: None,
            });
        }

        // ---- OpenCV / FFmpeg：DLL 不固定，不自动拷贝，日志指路 ----
        if opencv_root.is_some() || ffmpeg_root.is_some() {
            let mut tips: Vec<String> = Vec::new();
            if let Some(ocv) = &opencv_root {
                tips.push(format!(
                    "OpenCV：请把 {}\\x64\\mingw\\bin 下的 DLL 拷贝到 dist/（或把该目录加入 PATH）",
                    ocv.to_string_lossy()
                ));
            }
            if let Some(ff) = &ffmpeg_root {
                tips.push(format!(
                    "FFmpeg：请把 {}\\bin 下的 DLL 拷贝到 dist/（如 avcodec-61.dll）",
                    ff.to_string_lossy()
                ));
            }
            for t in tips {
                crate::events::emit_build(
                    app,
                    build_id,
                    "log",
                    serde_json::json!({
                        "stream": "stderr",
                        "line": format!("依赖提示：{t}"),
                        "ts": chrono_ms(),
                    }),
                );
            }
        }

        // ---- Qt 工程：windeployqt 自动拷贝运行所需 DLL 到 dist/ ----
        if let Some(qt) = &qt_root {
            stage("collecting", "windeployqt 打包 Qt 依赖");
            let windeployqt = qt.join("bin").join("windeployqt.exe");
            let deploy = tokio::time::timeout(
                Duration::from_secs(120),
                Command::new(&windeployqt)
                    .args(["--release", "--no-translations"])
                    .arg(dunce::simplified(&out_exe))
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped())
                    .output(),
            )
            .await;
            match deploy {
                Ok(Ok(out)) => {
                    let text = format!(
                        "{}{}",
                        String::from_utf8_lossy(&out.stdout),
                        String::from_utf8_lossy(&out.stderr)
                    );
                    for line in text.lines().take(200) {
                        let line = line.trim();
                        if !line.is_empty() {
                            crate::events::emit_build(
                                app,
                                build_id,
                                "log",
                                serde_json::json!({
                                    "stream": "stdout",
                                    "line": format!("[windeployqt] {line}"),
                                    "ts": chrono_ms(),
                                }),
                            );
                        }
                    }
                    if !out.status.success() {
                        return Ok(BuildDone {
                            build_id: build_id.to_string(),
                            ok: false,
                            output_path: Some(out_exe.to_string_lossy().to_string()),
                            exit_code: Some(0),
                            error: Some(
                                "windeployqt 依赖打包失败，产物可能无法独立运行（详见日志）".to_string(),
                            ),
                            duration_ms,
                            gui,
                            terminal_reason: Some("exit".to_string()),
                            audit_dir: audit_dir_done.clone(),
                            code: None,
                        });
                    }
                }
                Ok(Err(e)) => {
                    return Err(
                        AppError::new("DEPLOY_FAILED", format!("windeployqt 启动失败：{e}"))
                    )
                }
                Err(_) => {
                    return Err(AppError::new(
                        "DEPLOY_FAILED",
                        "windeployqt 执行超时（120s），产物可能无法独立运行",
                    ))
                }
            }
        }

        yield_store.close(build_id);
        Ok(BuildDone {
            build_id: build_id.to_string(),
            ok: true,
            output_path: Some(out_exe.to_string_lossy().to_string()),
            exit_code: Some(0),
            error: None,
            duration_ms,
            gui,
            terminal_reason: Some("exit".to_string()),
            audit_dir: audit_dir_done,
            code: None,
        })
    }
}

async fn wait_cancel(cancel: &Arc<AtomicBool>) {
    while !cancel.load(Ordering::Relaxed) {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn fs_remove_output(output_dir: &Path, out: &Path) -> Result<(), AppError> {
    std::fs::create_dir_all(output_dir)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    if out.exists() {
        std::fs::remove_file(out)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    Ok(())
}

/// 生成 version.rc（Windows 版本资源）：把创作者署名刻进产物 exe 的属性页。
/// 文件名固定 version.rc，放在项目根目录（不覆盖用户代码，构建后保留以便复用）。
fn write_version_rc(root: &Path, project_name: &str) -> Result<PathBuf, AppError> {
    let rc = root.join("version.rc");
    let safe_name = project_name.replace('"', "'");
    let body = format!(
        r#"1 VERSIONINFO
FILEVERSION 4,0,0,0
PRODUCTVERSION 4,0,0,0
FILEFLAGSMASK 0x3fL
FILEFLAGS 0x0L
FILEOS 0x40004L
FILETYPE 0x1L
FILESUBTYPE 0x0L
BEGIN
    BLOCK "StringFileInfo"
    BEGIN
        BLOCK "080404b0"
        BEGIN
            VALUE "CompanyName", "WebToExeLhm\0"
            VALUE "FileDescription", "{safe_name}\0"
            VALUE "FileVersion", "4.6.2.0\0"
            VALUE "InternalName", "{safe_name}\0"
            VALUE "LegalCopyright", "Copyright (C) 2026 WebToExeLhm. All rights reserved.\0"
            VALUE "OriginalFilename", "{safe_name}.exe\0"
            VALUE "ProductName", "WebToExeLhm Generated App\0"
            VALUE "ProductVersion", "4.6.2.0\0"
        END
    END
    BLOCK "VarFileInfo"
    BEGIN
        VALUE "Translation", 0x804, 1200
    END
END
"#
    );
    std::fs::write(&rc, body).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(rc)
}

/// 生成 icon.rc（应用图标资源）：写入
/// `1 ICON "assets\\app.ico"`，供 windres 编译并在 g++ 链接时注入 exe，
/// 成为窗口/任务栏/Alt+Tab 图标。
///
/// 资源名必须是整数 ID 1（与加载端 `LoadIcon(hInstance, MAKEINTRESOURCE(1))`
/// 及 skills.rs 里约定的资源 ID 完全一致）。若写成符号名 `IDI_ICON1`，
/// windres 会把它当字符串资源名注册，导致 RT_GROUP_ICON 以 "IDI_ICON1"
/// 而非整数 1 存在，加载端按整数 ID 1 查不到 → 图标缺失。
///
/// 图标来源：项目根 assets/app.ico（用户经 [🎨 设置图标] 选的）优先；
/// **项目没选时按当前模式注入专属图标**（kid/pro/dev，编译期内嵌），
/// 保证生成的软件总是带图标、且模式差异化可见，无需用户手动配置。
/// 写默认图标失败时返回 Ok(None)，保持无图标（不阻断构建）。
///
/// 路径用相对路径 + windres 工作目录=项目根：即使项目根含中文，.rc 内容也不含路径，
/// windres 通过 OS 层的 Unicode 工作目录解析，避免 .rc 文本编码问题。
fn write_icon_rc(root: &Path, mode: &str) -> Result<Option<PathBuf>, AppError> {
    let ico = root.join("assets").join("app.ico");
    if !ico.is_file() {
        // 模式专属图标兜底：首次编译时落盘 assets/app.ico，后续编译直接复用。
        // 写失败（只读目录/磁盘满等）静默降级为无图标，绝不阻断构建。
        if let Some(parent) = ico.parent() {
            if !parent.exists() {
                if std::fs::create_dir_all(parent).is_err() {
                    return Ok(None);
                }
            }
        }
        let bytes: &[u8] = match mode {
            "kid" => include_bytes!("../../icons/kid.ico"),
            "dev" => include_bytes!("../../icons/dev.ico"),
            _ => include_bytes!("../../icons/pro.ico"),
        };
        if std::fs::write(&ico, bytes).is_err() {
            return Ok(None);
        }
    }
    let rc = root.join("icon.rc");
    // 资源名必须用整数 ID 1（而非符号名 IDI_ICON1）：windres 会把未定义的符号名
    // 当成「字符串资源名」，导致 RT_GROUP_ICON 以字符串 "IDI_ICON1" 注册，
    // 而 LoadImageW/LoadIconW(MAKEINTRESOURCEW(1)) 按整数 ID 1 查找时返回 NULL，
    // 任务栏/资源管理器图标将缺失。用整数 1 与加载端约定完全一致。
    // 实测：IDI_ICON1 → group name="IDI_ICON1"(字符串), LoadImageW(1)=NULL；
    //       1      → group name=1(整数),    LoadImageW(1)=OK, LoadIconW(1)=OK。
    // 路径用**正斜杠**：windres（RC 语法）里 `\\` 会被当转义序列解析，
    // 真机实测 `"assets\\app.ico"` 在第 1 行报 ICON 打不开、compilation terminated，
    // 图标静默丢失。正斜杠在 Windows/windres 都能正确解析，且无转义歧义。
    let body = "1 ICON \"assets/app.ico\"\n";
    std::fs::write(&rc, body).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(Some(rc))
}

fn chrono_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 回传给 AI 的报错文本长度上限（字符）。超出后保留**尾部**：
/// g++ 的 `undefined reference` / `collect2: error` 都在最后，头部多是#include 展开噪音。
const MAX_ERROR_CHARS: usize = 12_000;

/// 把 g++ 的完整 stderr 整理成 BuildDone.error。
/// 原则：一行都不筛（`undefined reference`、`note:`、caret 定位行全部保留），
/// 只在超长时从头部裁剪，并在开头标注退出码，便于 AI 判断是语法错还是链接错。
fn format_build_error(raw: &str, exit: Option<i32>) -> String {
    let code = exit
        .map(|c| c.to_string())
        .unwrap_or_else(|| "未知".to_string());
    let head = format!("g++ 编译失败（退出码 {code}）");
    let body = raw.trim();
    if body.is_empty() {
        return format!("{head}：g++ 未输出任何错误信息（可能是工具链缺失或源文件无法读取）");
    }
    let total = body.chars().count();
    if total <= MAX_ERROR_CHARS {
        return format!("{head}：\n{body}");
    }
    let tail: String = body.chars().skip(total - MAX_ERROR_CHARS).collect();
    format!("{head}：\n…（更早的报错已省略，以下为最后 {MAX_ERROR_CHARS} 字）\n{tail}")
}

/// Windows 常用 API 符号 → MinGW 链接库映射（全能编译引擎·能力①：编译参数自动寻址）。
///
/// g++ 报 `undefined reference to 'Symbol'` 时按前缀匹配自动补 `-l` 重试，
/// 不必丢给 AI 重写一轮——省一次往返、省 Token。这是本地物理修复：
/// CoCreateInstance 缺 -lole32、ShellExecute 缺 -lshell32、Dwm* 缺 -ldwmapi 等
/// 全部一次命中。
///
/// 顺序敏感：精确/具体的条目在前（如 `CryptAcquireContext` 属 advapi32，
/// 必须排在泛化的 `"Crypt"` → crypt32 之前），第一个命中前缀生效。
/// user32/gdi32/advapi32/shell32 在 MinGW 默认库集里通常已链接，
/// 保留映射做兜底（已链接的库会被 already_linked 排除，不会重复补参）。
const SYMBOL_LIBS: &[(&str, &str)] = &[
    // ole32（COM 基础设施）
    ("CoInitialize", "ole32"),
    ("CoUninitialize", "ole32"),
    ("CoCreateInstance", "ole32"),
    ("CoCreateGuid", "ole32"),
    ("CoGetClassObject", "ole32"),
    ("CoTaskMem", "ole32"),
    ("CLSIDFrom", "ole32"),
    ("ProgIDFrom", "ole32"),
    ("IIDFromString", "ole32"),
    ("StringFromCLSID", "ole32"),
    ("StringFromGUID2", "ole32"),
    ("PropVariantClear", "ole32"),
    // oleaut32（BSTR / Variant / SafeArray 自动化）
    ("SysAllocString", "oleaut32"),
    ("SysFreeString", "oleaut32"),
    ("SysStringLen", "oleaut32"),
    ("VariantInit", "oleaut32"),
    ("VariantClear", "oleaut32"),
    ("VariantChangeType", "oleaut32"),
    ("SafeArrayCreate", "oleaut32"),
    ("SafeArrayDestroy", "oleaut32"),
    ("SafeArrayGet", "oleaut32"),
    ("SafeArrayPut", "oleaut32"),
    // shell32（外壳 / 文件对话框 / 托盘图标）
    ("ShellExecute", "shell32"),
    ("Shell_NotifyIcon", "shell32"),
    ("SHGet", "shell32"),
    ("SHBrowseForFolder", "shell32"),
    ("SHGetPathFromIDList", "shell32"),
    ("SHCreateDirectory", "shell32"),
    ("DragAcceptFiles", "shell32"),
    ("DragQueryFile", "shell32"),
    ("DragFinish", "shell32"),
    // shlwapi（路径与字符串工具）
    ("PathFileExists", "shlwapi"),
    ("PathAppend", "shlwapi"),
    ("PathRemoveFileSpec", "shlwapi"),
    ("PathFindFileName", "shlwapi"),
    ("PathCombine", "shlwapi"),
    ("PathIsDirectory", "shlwapi"),
    ("StrStr", "shlwapi"),
    // advapi32（注册表 / 服务 / 令牌；CryptAcquireContext 也在这里，精确条目在前）
    ("RegOpenKey", "advapi32"),
    ("RegQueryValue", "advapi32"),
    ("RegSetValue", "advapi32"),
    ("RegCreateKey", "advapi32"),
    ("RegDeleteKey", "advapi32"),
    ("RegDeleteValue", "advapi32"),
    ("RegCloseKey", "advapi32"),
    ("RegEnumKey", "advapi32"),
    ("RegEnumValue", "advapi32"),
    ("OpenProcessToken", "advapi32"),
    ("AdjustTokenPrivileges", "advapi32"),
    ("LookupAccountSid", "advapi32"),
    ("GetUserName", "advapi32"),
    ("OpenSCManager", "advapi32"),
    ("StartService", "advapi32"),
    ("ControlService", "advapi32"),
    ("DeleteService", "advapi32"),
    ("QueryServiceStatus", "advapi32"),
    ("CreateService", "advapi32"),
    ("CryptAcquireContext", "advapi32"),
    // crypt32（证书；泛化前缀放在 advapi32 精确条目之后）
    ("Crypt", "crypt32"),
    ("Cert", "crypt32"),
    // comdlg32（通用对话框）
    ("GetOpenFileName", "comdlg32"),
    ("GetSaveFileName", "comdlg32"),
    ("ChooseColor", "comdlg32"),
    ("ChooseFont", "comdlg32"),
    ("PrintDlg", "comdlg32"),
    ("PageSetupDlg", "comdlg32"),
    ("FindText", "comdlg32"),
    ("ReplaceText", "comdlg32"),
    // comctl32（通用控件 / 图像列表）
    ("InitCommonControls", "comctl32"),
    ("ImageList_", "comctl32"),
    ("CreateToolbarEx", "comctl32"),
    ("CreateStatusWindow", "comctl32"),
    ("CreateUpDownControl", "comctl32"),
    ("_TrackMouseEvent", "comctl32"),
    // dwmapi（桌面窗口管理器：毛玻璃 / 圆角 / 暗色标题栏）
    ("Dwm", "dwmapi"),
    // uxtheme（视觉主题）
    ("OpenThemeData", "uxtheme"),
    ("CloseThemeData", "uxtheme"),
    ("DrawTheme", "uxtheme"),
    ("GetThemePartSize", "uxtheme"),
    ("GetThemeColor", "uxtheme"),
    ("SetWindowTheme", "uxtheme"),
    ("IsThemeActive", "uxtheme"),
    // gdiplus（平面 API 全部 Gdip 前缀）
    ("Gdip", "gdiplus"),
    // wininet
    ("InternetOpen", "wininet"),
    ("InternetConnect", "wininet"),
    ("InternetCloseHandle", "wininet"),
    ("InternetReadFile", "wininet"),
    ("InternetSetOption", "wininet"),
    ("HttpOpenRequest", "wininet"),
    ("HttpSendRequest", "wininet"),
    ("HttpQueryInfo", "wininet"),
    ("HttpAddRequestHeaders", "wininet"),
    ("FtpPutFile", "wininet"),
    ("FtpGetFile", "wininet"),
    // winhttp
    ("WinHttp", "winhttp"),
    // winmm（平台默认已 -lwinmm，映射保留作兜底）
    ("timeBeginPeriod", "winmm"),
    ("timeEndPeriod", "winmm"),
    ("timeGetTime", "winmm"),
    ("PlaySound", "winmm"),
    ("mciSend", "winmm"),
    ("waveOut", "winmm"),
    ("waveIn", "winmm"),
    ("midiOut", "winmm"),
    ("joyGet", "winmm"),
    // msimg32
    ("AlphaBlend", "msimg32"),
    ("GradientFill", "msimg32"),
    ("TransparentBlt", "msimg32"),
    // opengl32 / glu32
    ("wgl", "opengl32"),
    ("gluPerspective", "glu32"),
    ("gluLookAt", "glu32"),
    ("gluProject", "glu32"),
    ("gluNewQuadric", "glu32"),
    ("gluQuadric", "glu32"),
    ("gluCylinder", "glu32"),
    ("gluSphere", "glu32"),
    // version（文件版本信息）
    ("GetFileVersionInfo", "version"),
    ("VerQueryValue", "version"),
    // setupapi（设备枚举）
    ("SetupDi", "setupapi"),
    // wintrust（签名校验）
    ("WinVerifyTrust", "wintrust"),
    // imm32（输入法）
    ("ImmGet", "imm32"),
    ("ImmSet", "imm32"),
    ("ImmRelease", "imm32"),
    ("ImmAssociate", "imm32"),
    ("ImmIs", "imm32"),
    // ole32 补充：COM 安全 / 对象流 / 代理（WASAPI、WMI、Shell 扩展常用）
    ("CoSetProxyBlanket", "ole32"),
    ("CoInitializeSecurity", "ole32"),
    ("CoGetMalloc", "ole32"),
    ("CoCreateFreeThreadedMarshaler", "ole32"),
    ("CreateStreamOnHGlobal", "ole32"),
    ("GetHGlobalFromStream", "ole32"),
    ("CoGetObject", "ole32"),
    ("MkParseDisplayName", "ole32"),
    ("CoImpersonateClient", "ole32"),
    ("CoRevertToSelf", "ole32"),
    ("DllGetClassObject", "ole32"),
    // rpcrt4（UUID / RPC 字符串）
    ("UuidCreate", "rpcrt4"),
    ("UuidFromString", "rpcrt4"),
    ("UuidToString", "rpcrt4"),
    ("RpcStringFree", "rpcrt4"),
    ("RpcStringBindingCompose", "rpcrt4"),
    ("RpcBindingFromStringBinding", "rpcrt4"),
    // avrt（WASAPI 音频线程优先级）
    ("AvSetMmThreadCharacteristics", "avrt"),
    ("AvRevertMmThreadCharacteristics", "avrt"),
    ("AvGetCurrentThreadId", "avrt"),
    // shcore（Win8.1+ DPI）
    ("SetProcessDpiAwareness", "shcore"),
    ("GetDpiForMonitor", "shcore"),
    ("GetScaleFactorForMonitor", "shcore"),
    // wlanapi（无线网卡）
    ("WlanOpenHandle", "wlanapi"),
    ("WlanCloseHandle", "wlanapi"),
    ("WlanEnumInterfaces", "wlanapi"),
    ("WlanGetAvailableNetworkList", "wlanapi"),
    ("WlanConnect", "wlanapi"),
    // bcrypt / ncrypt（现代加解密）
    ("BCrypt", "bcrypt"),
    ("NCrypt", "ncrypt"),
    // d3d11 / d3d12 / dxgi / d3dcompiler（硬件加速渲染）
    ("D3D11CreateDevice", "d3d11"),
    ("D3D12CreateDevice", "d3d12"),
    ("CreateDXGIFactory", "dxgi"),
    ("D3DCompile", "d3dcompiler"),
    // pathcch（Win8+ 安全路径拼接）
    ("PathCch", "pathcch"),
    // iphlpapi / dnsapi / userenv / wtsapi32
    ("GetAdaptersInfo", "iphlpapi"),
    ("GetIfTable", "iphlpapi"),
    ("GetTcpTable", "iphlpapi"),
    ("GetIpAddrTable", "iphlpapi"),
    ("DnsQuery", "dnsapi"),
    ("DnsFree", "dnsapi"),
    ("GetUserProfileDirectory", "userenv"),
    ("WTSGet", "wtsapi32"),
    ("WTSQuery", "wtsapi32"),
    // user32 / gdi32（控制台程序借用窗口/GDI API 时；GUI 工程经 -mwindows 已链接）
    ("MessageBox", "user32"),
    ("CreateWindowEx", "user32"),
    ("GetDlgItem", "user32"),
    ("SetWindowText", "user32"),
    ("FindWindow", "user32"),
    ("SendMessage", "user32"),
    ("PostMessage", "user32"),
    ("GetWindowText", "user32"),
    ("SetTimer", "user32"),
    ("KillTimer", "user32"),
    ("InvalidateRect", "user32"),
    ("UpdateWindow", "user32"),
    ("ShowWindow", "user32"),
    ("CreateFont", "gdi32"),
    ("CreateSolidBrush", "gdi32"),
    ("TextOut", "gdi32"),
    ("BitBlt", "gdi32"),
    ("StretchBlt", "gdi32"),
    ("SelectObject", "gdi32"),
    ("DeleteObject", "gdi32"),
    ("SetBkMode", "gdi32"),
    ("SetTextColor", "gdi32"),
    ("GetDeviceCaps", "gdi32"),
    ("CreateCompatibleDC", "gdi32"),
    ("RoundRect", "gdi32"),
];

/// 从 `undefined reference to` 之后的文本提取符号名。
/// 兼容反引号格式 `` `CoCreateInstance' ``、单引号格式 `'ShellExecuteA'`
/// 以及无引号变体（取首个 [A-Za-z0-9_] 标识符）。
fn extract_undefined_symbol(rest: &str) -> Option<String> {
    let trimmed = rest.trim_start();
    if let Some(open) = trimmed.find(|c| c == '\'' || c == '`') {
        let after = &trimmed[open + 1..];
        let close = after.find('\'')?;
        let sym = &after[..close];
        if sym.is_empty() {
            return None;
        }
        return Some(sym.to_string());
    }
    let sym: String = trimmed
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    (!sym.is_empty()).then_some(sym)
}

/// 解析 g++ 链接错误，返回应自动追加的 -l 库名（去重、排除已链接库）。
/// 空结果 = 报错不在映射能力内（用户自己的未定义函数等），走 AI 修复闭环，不瞎补参。
fn missing_link_libs(stderr: &str, already_linked: &[String]) -> Vec<String> {
    let mut libs: Vec<String> = Vec::new();
    for line in stderr.lines() {
        let Some(idx) = line.find("undefined reference to") else {
            continue;
        };
        let Some(sym) = extract_undefined_symbol(&line[idx + "undefined reference to".len()..])
        else {
            continue;
        };
        if let Some((_, lib)) = SYMBOL_LIBS.iter().find(|(p, _)| sym.starts_with(p)) {
            if !already_linked.iter().any(|a| a == lib) && !libs.iter().any(|l| l == lib) {
                libs.push(lib.to_string());
            }
        }
    }
    libs
}

/// WASAPI / COM 音频工程首轮预置的系统库（MinGW-w64 全部自带 .a）。
const WASAPI_PRELOAD_LIBS: &[&str] = &["ole32", "uuid", "mmdevapi", "ksuser", "avrt"];

fn source_has_audio_com(path: &std::path::Path) -> bool {
    std::fs::read_to_string(path)
        .map(|s| {
            s.contains("mmdeviceapi.h")
                || s.contains("audioclient.h")
                || s.contains("endpointvolume.h")
        })
        .unwrap_or(false)
}

/// -l 参数白名单：库名只允许 ASCII 字母数字与 `_ - . +`，且不能含路径分隔符。
/// 任何来自目录扫描 / 缓存 / 历史配置的脏名字（如 `direct-x-COPYING`）都在这里被挡掉。
/// 纵深防御：`bz2`（libbz2.a 被误扫的经典污染，绝不让 `-lbz2` 进 g++ 命令行）。
fn is_clean_lib_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with('.')
        && !name.contains("..")
        && !lower.contains("copying")
        && !lower.contains("license")
        && !lower.contains("licence")
        && !lower.contains("bz2")
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '+'))
}

/// 源码里出现 WASAPI 头文件时，首轮就带上 `-lole32 -luuid -lmmdevapi -lksuser -lavrt`，
/// 不必等第一轮 undefined reference 再补。
fn wasapi_libs_if_needed(sources: &[PathBuf]) -> Vec<String> {
    if sources.iter().any(|p| source_has_audio_com(p)) {
        WASAPI_PRELOAD_LIBS.iter().map(|s| s.to_string()).collect()
    } else {
        Vec::new()
    }
}

/// 链接错误里是否缺 COM 的 IID/CLSID 常量（MinGW 的 libuuid 并未包含全部 Microsoft GUID）。
fn needs_initguid(stderr: &str) -> bool {
    for line in stderr.lines() {
        let Some(idx) = line.find("undefined reference to") else {
            continue;
        };
        let Some(sym) = extract_undefined_symbol(&line[idx + "undefined reference to".len()..])
        else {
            continue;
        };
        let sym = sym.trim_start_matches('_');
        if sym.starts_with("IID_") || sym.starts_with("CLSID_") {
            return true;
        }
    }
    false
}

/// -DINITGUID 会让头文件里的 DEFINE_GUID 变成真实定义：
/// 单 TU 安全；多 TU 时只有「恰好一个文件包含音频 COM 头」才安全，否则会重复定义。
fn can_initguid(sources: &[PathBuf]) -> bool {
    if sources.len() <= 1 {
        return true;
    }
    sources.iter().filter(|p| source_has_audio_com(p)).count() == 1
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("webtoexe-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 纯净闸门：纯标准库 / Win32 的 Hello World 必须判定为「无第三方依赖」。
    #[test]
    fn pure_hello_world_has_no_third_party_include() {
        let dir = tmp_dir("pure-hello");
        let plain = dir.join("main.cpp");
        std::fs::write(
            &plain,
            "#include <iostream>\n#include <vector>\nint main(){return 0;}\n",
        )
        .unwrap();
        assert!(!has_third_party_include(&[plain.clone()]));
        assert!(!uses_winsock(&[plain.clone()]));
        assert!(!uses_winmm(&[plain]));

        let win = dir.join("win.cpp");
        std::fs::write(
            &win,
            "#include <windows.h>\nint main(){return 0;}\n",
        )
        .unwrap();
        assert!(!has_third_party_include(&[win.clone()]), "windows.h 是系统头");

        let dep = dir.join("dep.cpp");
        std::fs::write(&dep, "#include <whisper.h>\nint main(){return 0;}\n").unwrap();
        assert!(has_third_party_include(&[dep]), "第三方头必须触发依赖扫描");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 库名白名单纵深防御：`bz2`（libbz2.a 误扫污染）与许可证伪库必须被挡，
    /// 绝不让 `-lbz2` 进 g++ 命令行；正常系统库名放行。
    #[test]
    fn is_clean_lib_name_rejects_bz2_and_pseudo_libs() {
        assert!(!is_clean_lib_name("bz2"), "libbz2.a 误扫 → -lbz2 必须被挡");
        assert!(!is_clean_lib_name("libbz2"));
        assert!(!is_clean_lib_name("direct-x-COPYING"));
        assert!(!is_clean_lib_name("COPYING"));
        assert!(!is_clean_lib_name("zlib-license"));
        assert!(is_clean_lib_name("kernel32"));
        assert!(is_clean_lib_name("ws2_32"));
        assert!(is_clean_lib_name("opencv_world"));
        assert!(is_clean_lib_name("whisper"));
    }

    /// 应用图标的 .rc 必须用整数资源 ID 1（与加载端 LoadIcon(hInstance, MAKEINTRESOURCE(1))
    /// 完全一致）。若用符号名 IDI_ICON1，windres 会注册成字符串名 "IDI_ICON1"，
    /// 加载端按整数 ID 1 查不到 → 窗口/任务栏图标缺失。此测试钉死该约定，防止回退。
    ///
    /// 路径分隔符按 write_icon_rc 约定用正斜杠（`\\` 在 RC 语法里是转义序列，真机实测会被
    /// 当反斜杠字符字面解析，导致 windres 报路径找不到）—— 断言只钉整数 ID，不钉分隔符。
    #[test]
    fn icon_rc_uses_integer_id_one() {
        let dir = tmp_dir("icon-rc");
        std::fs::create_dir_all(dir.join("assets")).unwrap();
        // 提供 assets/app.ico，使 write_icon_rc 走「用户已选图标」分支
        std::fs::write(dir.join("assets").join("app.ico"), b"\x00\x00\x01\x00\x01\x00").unwrap();

        let rc = write_icon_rc(&dir, "pro").unwrap().expect("应生成 icon.rc");
        let body = std::fs::read_to_string(&rc).unwrap();
        // 只钉整数资源 ID 1 + icon 文件名，不钉路径分隔符（write_icon_rc 内部已统一正斜杠）
        assert!(
            body.contains("1 ICON") && body.contains("app.ico"),
            "icon.rc 必须用整数 ID 1 指向 app.ico，实际内容：{body:?}"
        );
        assert!(
            !body.contains("IDI_ICON1"),
            "icon.rc 不得使用符号名 IDI_ICON1（会被 windres 当字符串资源名），实际内容：{body:?}"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn empty_project_is_rejected_instead_of_fake_success() {
        let dir = tmp_dir("empty-proj");
        let err = ensure_sources(&dir).unwrap_err();

        assert_eq!(err.code, "PROJECT_NO_SOURCE");
        assert!(!dir.join("src").join("main.cpp").exists(), "不得自动生成占位源文件");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn project_with_sources_keeps_them_and_writes_no_placeholder() {
        let dir = tmp_dir("with-src");
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src").join("game.cpp"), "int main(){}").unwrap();

        let sources = ensure_sources(&dir).unwrap();
        assert_eq!(sources, vec![dir.join("src").join("game.cpp")]);
        assert!(!dir.join("src").join("main.cpp").exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 多文件工程：math_utils.cpp 必须出现在编译清单里，否则必然 undefined reference。
    #[test]
    fn multi_file_project_lists_every_translation_unit() {
        let dir = tmp_dir("multi-file");
        std::fs::create_dir_all(dir.join("src").join("core")).unwrap();
        std::fs::write(
            dir.join("src").join("main.cpp"),
            "#include \"math_utils.h\"\nint main(){return add(1,2);}",
        )
        .unwrap();
        std::fs::write(dir.join("src").join("math_utils.cpp"), "int add(int a,int b){return a+b;}").unwrap();
        std::fs::write(dir.join("src").join("core").join("vec.cpp"), "int vec(){return 0;}").unwrap();
        std::fs::write(dir.join("src").join("math_utils.h"), "int add(int,int);").unwrap();

        let sources = ensure_sources(&dir).unwrap();
        let names: Vec<String> = sources
            .iter()
            .map(|p| {
                p.strip_prefix(&dir)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/")
            })
            .collect();
        assert_eq!(
            names,
            vec!["src/core/vec.cpp", "src/main.cpp", "src/math_utils.cpp"],
            "三个 .cpp 全部要进 g++ 命令行，.h 不参与编译"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 完整 stderr 必须原样透传：链接错误、note、caret 行一个都不能丢。
    #[test]
    fn build_error_keeps_full_stderr() {
        let raw = "C:\\p\\src\\main.cpp: In function 'int main()':\n\
                   C:\\p\\src\\main.cpp:5:10: error: 'add' was not declared in this scope\n\
                       5 |     add(1,2);\n\
                         |     ^~~\n\
                   collect2.exe: error: ld returned 1 exit status\n\
                   undefined reference to `add(int, int)'";
        let msg = format_build_error(raw, Some(1));
        assert!(msg.contains("退出码 1"));
        assert!(msg.contains("undefined reference to `add(int, int)'"), "链接错误不能丢");
        assert!(msg.contains("not declared in this scope"));
        assert!(msg.contains("^~~"), "定位行不能丢");
        assert!(msg.contains("ld returned 1 exit status"));
    }

    #[test]
    fn build_error_without_output_is_explicit() {
        let msg = format_build_error("   ", None);
        assert!(msg.contains("未输出任何错误信息"), "msg={msg}");
    }

    /// 超长报错从头部裁剪，保留尾部（真正的错误总结在最后）。
    #[test]
    fn build_error_truncates_head_and_keeps_tail() {
        let raw = format!("{}\nFINAL_LINE: undefined reference", "x".repeat(MAX_ERROR_CHARS + 500));
        let msg = format_build_error(&raw, Some(1));
        assert!(msg.contains("更早的报错已省略"));
        assert!(msg.contains("FINAL_LINE: undefined reference"), "尾部错误必须保留");
        assert!(msg.chars().count() < MAX_ERROR_CHARS + 200);
    }

    /// 链接库智能补齐（能力①）：经典 undefined reference → 自动补 -lole32。
    #[test]
    fn missing_link_libs_maps_com_symbols() {
        let raw = "C:\\p\\src\\main.cpp:34: undefined reference to `CoCreateInstance'\n\
                   collect2.exe: error: ld returned 1 exit status";
        assert_eq!(missing_link_libs(raw, &[]), vec!["ole32".to_string()]);
    }

    /// 多符号去重 + 已链接库排除：ShellExecuteA/W 去重为 shell32，
    /// timeGetTime 命中 winmm 但平台默认已链接，应被排除。
    #[test]
    fn missing_link_libs_multi_symbol_dedup_and_exclusion() {
        let raw = "undefined reference to `ShellExecuteA'\n\
                   undefined reference to `ShellExecuteW'\n\
                   undefined reference to `RegOpenKeyExA'\n\
                   undefined reference to `timeGetTime'";
        let libs = missing_link_libs(raw, &["winmm".to_string()]);
        assert_eq!(
            libs,
            vec!["shell32".to_string(), "advapi32".to_string()]
        );
    }

    /// 前缀家族：Gdip* → gdiplus、Dwm* → dwmapi、wgl* → opengl32、WinHttp* → winhttp。
    #[test]
    fn missing_link_libs_prefix_families() {
        let raw = "undefined reference to `GdipCreateSolidFill'\n\
                   undefined reference to `DwmSetWindowAttribute'\n\
                   undefined reference to `wglCreateContext'\n\
                   undefined reference to `WinHttpOpen'";
        assert_eq!(
            missing_link_libs(raw, &[]),
            vec![
                "gdiplus".to_string(),
                "dwmapi".to_string(),
                "opengl32".to_string(),
                "winhttp".to_string(),
            ]
        );
    }

    /// 精确条目优先于泛化前缀：CryptAcquireContext 是 advapi32，不是 crypt32。
    #[test]
    fn missing_link_libs_exact_beats_prefix() {
        let raw = "undefined reference to `CryptAcquireContextA'";
        assert_eq!(missing_link_libs(raw, &[]), vec!["advapi32".to_string()]);

        let raw2 = "undefined reference to `CryptStringToBinaryA'";
        assert_eq!(missing_link_libs(raw2, &[]), vec!["crypt32".to_string()]);
    }

    /// 用户自己的未定义函数 / C++ 类符号不在映射表 → 返回空，走 AI 修复闭环，不瞎补参。
    #[test]
    fn missing_link_libs_ignores_user_symbols() {
        let raw = "undefined reference to `my_game_logic(int, int)'\n\
                   undefined reference to `ZoneRunner::tick()'\n\
                   undefined reference to `main'";
        assert!(missing_link_libs(raw, &[]).is_empty());
    }

    /// WASAPI / COM：缺 IID 常量时启用 -DINITGUID（libuuid 不包含这些 Microsoft GUID），
    /// 同时 CoCreateInstance 仍走 ole32 映射。
    #[test]
    fn initguid_fixes_com_iid_undefined_reference() {
        let raw = "undefined reference to `IID_IMMDeviceEnumerator'\n\
                   undefined reference to `CoCreateInstance'";
        assert!(needs_initguid(raw));
        assert_eq!(missing_link_libs(raw, &[]), vec!["ole32".to_string()]);
        // 用户自己写的 IID_ 变量名不应误触发
        assert!(!needs_initguid("undefined reference to `my_IID_value'"));
    }

    /// 源码含 WASAPI 头文件时首轮预置系统库；普通工程不预置。
    #[test]
    fn wasapi_source_preloads_system_libs() {
        let dir = tmp_dir("wasapi-preload");
        let audio = dir.join("main.cpp");
        std::fs::write(&audio, "#include <mmdeviceapi.h>\nint main(){}").unwrap();
        let plain = dir.join("plain.cpp");
        std::fs::write(&plain, "int main(){}").unwrap();

        let libs = wasapi_libs_if_needed(&[audio.clone()]);
        assert_eq!(
            libs,
            vec![
                "ole32".to_string(),
                "uuid".to_string(),
                "mmdevapi".to_string(),
                "ksuser".to_string(),
                "avrt".to_string(),
            ]
        );
        assert!(wasapi_libs_if_needed(&[plain]).is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 多 TU 时只有「恰好一个文件包含音频 COM 头」才允许 -DINITGUID，避免 GUID 重复定义。
    #[test]
    fn initguid_is_safe_only_for_single_audio_tu() {
        let dir = tmp_dir("initguid-tu");
        let a = dir.join("a.cpp");
        let b = dir.join("b.cpp");
        std::fs::write(&a, "#include <audioclient.h>\nint main(){}").unwrap();
        std::fs::write(&b, "int helper(){}").unwrap();
        assert!(can_initguid(&[a.clone()])); // 单 TU
        assert!(can_initguid(&[a.clone(), b.clone()])); // 多 TU 但只有一个音频 TU
        std::fs::write(&b, "#include <mmdeviceapi.h>\nint helper(){}").unwrap();
        assert!(!can_initguid(&[a, b])); // 两个音频 TU → 禁用，交给 AI 修复
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 单引号变体（部分 ld 输出格式）同样能解析。
    #[test]
    fn missing_link_libs_quoted_variant() {
        let raw = "undefined reference to 'GetOpenFileNameA'";
        assert_eq!(
            missing_link_libs(raw, &[]),
            vec!["comdlg32".to_string()]
        );
    }

    /// 中文控制台程序漏了代码页设置：平台本地补齐 windows.h + main 首行 SetConsoleOutputCP。
    #[test]
    fn patch_console_utf8_injects_utf8_for_chinese_console() {
        let dir = tmp_dir("cjk-console");
        let path = dir.join("main.cpp");
        std::fs::write(
            &path,
            "#include <iostream>\nusing namespace std;\n\nint main() {\n    cout << \"你好，世界\" << endl;\n    return 0;\n}\n",
        )
        .unwrap();

        let patched = patch_console_utf8(std::slice::from_ref(&path));
        assert_eq!(patched, vec!["main.cpp".to_string()]);

        let out = std::fs::read_to_string(&path).unwrap();
        assert!(out.contains("#include <windows.h>"), "out={out}");
        assert!(out.contains("#include <cstdlib>"), "out={out}");
        assert!(out.contains("SetConsoleOutputCP(CP_UTF8)"), "out={out}");
        assert!(out.contains("SetConsoleCP(CP_UTF8)"), "out={out}");
        // 不能再依赖外部 chcp（PATH 被裁剪时会找不到）
        assert!(!out.contains("system(\"chcp"), "out={out}");
        // 注入点必须在 int main 的左大括号之后
        let main_pos = out.find("int main").unwrap();
        let brace = main_pos + out[main_pos..].find('{').unwrap();
        let cp_pos = out.find("SetConsoleOutputCP(CP_UTF8)").unwrap();
        assert!(cp_pos > brace, "代码页设置必须在 main 体内");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 已手写代码页设置的（新写法或旧版注入的 chcp）不再重复注入（幂等）。
    #[test]
    fn patch_console_utf8_is_idempotent() {
        let dir = tmp_dir("cjk-already");
        let path = dir.join("main.cpp");
        let done = "#include <windows.h>\nint main(){\n    SetConsoleOutputCP(CP_UTF8);\n    SetConsoleCP(CP_UTF8);\n    printf(\"中文\");\n}\n";
        std::fs::write(&path, done).unwrap();
        assert!(patch_console_utf8(std::slice::from_ref(&path)).is_empty());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), done);

        let legacy = dir.join("legacy.cpp");
        let chcp = "#include <cstdlib>\n#include <windows.h>\nint main(){\n    system(\"chcp 65001 > nul\");\n    printf(\"中文\");\n}\n";
        std::fs::write(&legacy, chcp).unwrap();
        assert!(patch_console_utf8(std::slice::from_ref(&legacy)).is_empty());
        assert_eq!(std::fs::read_to_string(&legacy).unwrap(), chcp);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 纯英文程序 / Win32 GUI 程序不注入（GUI 没有控制台）。
    #[test]
    fn patch_console_utf8_skips_ascii_and_gui() {
        let dir = tmp_dir("no-cjk");
        let ascii = dir.join("ascii.cpp");
        std::fs::write(&ascii, "int main(){return 0;}\n").unwrap();
        let gui = dir.join("gui.cpp");
        std::fs::write(
            &gui,
            "#include <windows.h>\nint WINAPI WinMain(HINSTANCE,HINSTANCE,LPSTR,int){MessageBoxA(0,\"中文\",\"标题\",0);return 0;}\n",
        )
        .unwrap();

        let patched = patch_console_utf8(&[ascii.clone(), gui.clone()]);
        assert!(patched.is_empty(), "patched={patched:?}");
        assert_eq!(std::fs::read_to_string(&ascii).unwrap(), "int main(){return 0;}\n");
        assert!(!std::fs::read_to_string(&gui).unwrap().contains("SetConsoleOutputCP"));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 没有 #include 时 windows.h 放文件开头；有 include 时插在最后一条之后。
    #[test]
    fn add_windows_include_positioning() {
        let no_inc = add_windows_include("int main(){return 0;}\n");
        assert!(no_inc.starts_with("#include <windows.h>\n"));

        let with_inc = add_windows_include("#include <iostream>\n#include <string>\nint main(){}\n");
        assert_eq!(
            with_inc,
            "#include <iostream>\n#include <string>\n#include <windows.h>\nint main(){}\n"
        );

        let already = add_windows_include("#include <Windows.h>\nint main(){}\n");
        assert_eq!(already, "#include <Windows.h>\nint main(){}\n", "已包含时不重复添加");
    }
}
