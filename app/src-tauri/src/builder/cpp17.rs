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
    /// 审计目录（%APPDATA%/WebToExe/builds/<build_id>/，含 meta.json 等四件套）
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
/// 直接补上 `#include <windows.h>` / `#include <cstdlib>`，并在 `main` 首行注入
/// `system("chcp 65001 > nul");`。
///
/// 乱码根因是「源码 UTF-8 + 控制台默认 GBK」；这条 chcp 配合
/// `-fexec-charset=UTF-8` 才能自洽。纯语法漏洞不必再丢给 AI 重写一轮——
/// 省一次往返、省 Token。Win32 GUI 程序没有控制台，跳过。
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
        if !has_cjk || src.contains("chcp 65001") {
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
            "\n    system(\"chcp 65001 > nul\"); // WebToExe 本地注入：控制台切 UTF-8，消除中文乱码\n",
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
            // 配合 main 首行的 chcp 65001（落盘/编译前自动注入），中文输出不再乱码。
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
        // 全部源文件（递归收集的结果）一次性拼进命令行：单次 g++ 调用完成编译 + 链接
        for s in &sources {
            cmd.arg(dunce::simplified(s));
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
        // Win32 GUI 工程：-mwindows 隐藏控制台黑框，并自动链接 user32/gdi32 等系统库
        if gui {
            cmd.arg("-mwindows");
        }
        // MinGW 系统库：空程序不会链接，但只要代码里用了 socket/thread，
        // 不需要 AI 再额外写 -lws2_32，这里统一兜底。
        cmd.args(["-lws2_32", "-mthreads", "-lwinmm"]);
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
        let app_so = app.clone();
        let bid_so = build_id.to_string();
        let so_tee_buf = so_buf.clone();
        let so_first = first_output_ms.clone();
        let so = tokio::spawn(async move {
            if let Some(r) = stdout {
                let tee = crate::builder::audit::Tee::new(r, so_tee_buf, so_first);
                crate::events::batched_log_pump(app_so, bid_so, "stdout", tee).await;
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
                crate::events::batched_log_pump_to(app_se, bid_se, "stderr", tee, Some(sink_for_pump))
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
                    eprintln!("[WebToExe] 构建审计落盘失败：{e}");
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

        // ---- collecting ----
        stage("collecting", "检查产物");
        let duration_ms = started.elapsed().as_millis() as u64;
        // g++ 正常退出（terminal_reason=exit）：成功/失败都写审计四件套，失败时 exit_code 供归因
        let audit_dir_done = finalize_audit(
            status.success(),
            status.code(),
            "exit",
            status.success().then(|| out_exe.to_string_lossy().to_string()),
        );
        if !status.success() {
            // 完整 stderr 透传：AI 修复必须看到真实红字（undefined reference / 缺头文件 / 语法错），
            // 绝不能只丢一句笼统的「编译失败」。
            let raw_err = err_sink
                .lock()
                .map(|v| v.join("\n"))
                .unwrap_or_default();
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
            return Ok(BuildDone {
                build_id: build_id.to_string(),
                ok: false,
                output_path: None,
                exit_code: status.code(),
                error: Some(detail),
                duration_ms,
                gui,
                terminal_reason: Some("exit".to_string()),
                audit_dir: audit_dir_done.clone(),
                code: None,
            });
        }
        if !out_exe.exists() {
            return Ok(BuildDone {
                build_id: build_id.to_string(),
                ok: false,
                output_path: None,
                exit_code: status.code(),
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
            VALUE "LegalCopyright", "Copyright (C) 2024 WebToExeLhm. All rights reserved.\0"
            VALUE "OriginalFilename", "{safe_name}.exe\0"
            VALUE "ProductName", "WebToExe Generated App\0"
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

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("webtoexe-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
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

    /// 中文控制台程序漏了 SetConsoleOutputCP：平台本地补齐 windows.h + main 首行代码页设置。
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
        assert!(out.contains("chcp 65001 > nul"), "out={out}");
        // 注入点必须在 int main 的左大括号之后
        let main_pos = out.find("int main").unwrap();
        let brace = main_pos + out[main_pos..].find('{').unwrap();
        let cp_pos = out.find("chcp 65001 > nul").unwrap();
        assert!(cp_pos > brace, "代码页设置必须在 main 体内");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// 已手写 chcp 的代码不再重复注入（幂等）；旧的 SetConsoleOutputCP 代码也会补一条 chcp。
    #[test]
    fn patch_console_utf8_is_idempotent() {
        let dir = tmp_dir("cjk-already");
        let path = dir.join("main.cpp");
        let chcp = "#include <cstdlib>\n#include <windows.h>\nint main(){\n    system(\"chcp 65001 > nul\");\n    printf(\"中文\");\n}\n";
        std::fs::write(&path, chcp).unwrap();
        assert!(patch_console_utf8(std::slice::from_ref(&path)).is_empty());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), chcp);

        let legacy = dir.join("legacy.cpp");
        std::fs::write(
            &legacy,
            "#include <windows.h>\nint main(){\n    SetConsoleOutputCP(65001);\n    printf(\"中文\");\n}\n",
        )
        .unwrap();
        let patched = patch_console_utf8(std::slice::from_ref(&legacy));
        assert_eq!(patched, vec!["legacy.cpp".to_string()]);
        assert!(std::fs::read_to_string(&legacy).unwrap().contains("chcp 65001 > nul"));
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
        assert!(!std::fs::read_to_string(&gui).unwrap().contains("chcp 65001"));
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
