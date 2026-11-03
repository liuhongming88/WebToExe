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
use std::sync::atomic::{AtomicBool, Ordering};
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

        // ---- compiling ----
        stage("compiling", "调用 g++ 编译");
        let project_name = root
            .file_name()
            .map(|x| x.to_string_lossy().to_string())
            .unwrap_or_else(|| "app".to_string());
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

        let mut cmd = Command::new(&gpp);
        // Qt 工程是动态链接：全局 -static 与 Qt 动态库冲突，仅保留 libgcc/libstdc++ 静态化
        if qt_root.is_some() {
            cmd.args(["-std=c++17", "-O2", "-static-libgcc", "-static-libstdc++"]);
        } else {
            cmd.args(["-std=c++17", "-O2", "-static", "-static-libgcc", "-static-libstdc++"]);
        }
        cmd.arg("-I")
            .arg(dunce::simplified(&root.join("src")));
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

        let mut child = cmd
            .spawn()
            .map_err(|e| AppError::spawn_failed().with_detail(e.to_string()))?;
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        // 日志泵：两路并行读，逐行 emit（app 克隆进 spawn，保证 Send）
        let app_so = app.clone();
        let bid_so = build_id.to_string();
        let so = tokio::spawn(async move {
            if let Some(mut r) = stdout {
                let mut line = String::new();
                use tokio::io::AsyncBufReadExt;
                let mut buf = tokio::io::BufReader::new(&mut r);
                while let Ok(n) = buf.read_line(&mut line).await {
                    if n == 0 {
                        break;
                    }
                    let trimmed = line.trim_end().to_string();
                    if !trimmed.is_empty() {
                        crate::events::emit_build(
                            &app_so,
                            &bid_so,
                            "log",
                            serde_json::json!({
                                "stream": "stdout",
                                "line": trimmed,
                                "ts": chrono_ms(),
                            }),
                        );
                    }
                    line.clear();
                }
            }
        });
        let app_se = app.clone();
        let bid_se = build_id.to_string();
        let se = tokio::spawn(async move {
            if let Some(mut r) = stderr {
                let mut line = String::new();
                use tokio::io::AsyncBufReadExt;
                let mut buf = tokio::io::BufReader::new(&mut r);
                while let Ok(n) = buf.read_line(&mut line).await {
                    if n == 0 {
                        break;
                    }
                    let trimmed = line.trim_end().to_string();
                    if !trimmed.is_empty() {
                        crate::events::emit_build(
                            &app_se,
                            &bid_se,
                            "log",
                            serde_json::json!({
                                "stream": "stderr",
                                "line": trimmed,
                                "ts": chrono_ms(),
                            }),
                        );
                    }
                    line.clear();
                }
            }
        });

        // 等待完成（超时 5 分钟，可取消）
        let timeout = Duration::from_secs(300);
        let status = tokio::select! {
            _ = tokio::time::sleep(timeout) => {
                let _ = child.kill().await;
                return Err(AppError::build_timeout());
            }
            _ = wait_cancel(&cancel) => {
                let _ = child.kill().await;
                return Err(AppError::build_canceled());
            }
            st = child.wait() => st.map_err(|e| AppError::internal().with_detail(e.to_string()))?,
        };
        let _ = so.await;
        let _ = se.await;

        if cancel.load(Ordering::Relaxed) {
            return Err(AppError::build_canceled());
        }

        // ---- collecting ----
        stage("collecting", "检查产物");
        let duration_ms = started.elapsed().as_millis() as u64;
        if !status.success() {
            return Ok(BuildDone {
                build_id: build_id.to_string(),
                ok: false,
                output_path: None,
                exit_code: status.code(),
                error: Some("编译失败，请查看错误日志".to_string()),
                duration_ms,
                gui,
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
            VALUE "FileVersion", "4.0.0.0\0"
            VALUE "InternalName", "{safe_name}\0"
            VALUE "LegalCopyright", "Copyright (C) 2024 WebToExeLhm. All rights reserved.\0"
            VALUE "OriginalFilename", "{safe_name}.exe\0"
            VALUE "ProductName", "WebToExe Generated App\0"
            VALUE "ProductVersion", "4.0.0.0\0"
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
}
