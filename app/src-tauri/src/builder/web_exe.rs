//! H5 → Windows 桌面 Web 应用（安卓打包环境不可用时的降级流水线）。
//!
//! 不依赖 WebView2 SDK：用 MinGW 编一个极小的 Win32 启动器，把 src/index.html 以
//! RCDATA 资源嵌进单文件 exe；运行时释放到 exe 同目录，再用 Edge 的应用窗口打开
//! （没有 Edge 时交给系统默认浏览器）。产物 `<项目>/dist/<项目名>.exe`，双击即用。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use tauri::AppHandle;
use tokio::process::Command;

use crate::builder::cpp17::BuildDone;
use crate::error::AppError;
use crate::toolchain::{Manifest, ToolchainManager, ToolchainState};

/// 启动器源码：编译期内嵌，构建时写到临时目录
const LOADER_CPP: &str = include_str!("web_exe_loader.cpp");
/// 资源脚本：把 index.html 以 RCDATA 嵌进 exe
const APP_RC: &str = "APP_HTML RCDATA \"index.html\"\n";

fn chrono_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn log_line(app: &AppHandle, build_id: &str, stream: &str, msg: impl Into<String>) {
    crate::events::emit_build(
        app,
        build_id,
        "log",
        serde_json::json!({
            "stream": stream, "line": msg.into(), "ts": chrono_ms(),
        }),
    );
}

pub struct WebExeBuilder;

impl WebExeBuilder {
    pub async fn run(
        app: &AppHandle,
        build_id: &str,
        root: &Path,
        output_dir: &Path,
        cancel: Arc<AtomicBool>,
        toolchain: &ToolchainManager,
        manifest: &Manifest,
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

        stage("validating", "检查 H5 页面");
        let index = root.join("src").join("index.html");
        if !index.is_file() {
            return Err(AppError::new(
                "COMPILE_FAILED",
                "未找到 src/index.html：请先在右侧网页让 AI 生成 H5 页面（```html 代码块）",
            ));
        }
        let html = std::fs::read(&index)
            .map_err(|e| AppError::new("COMPILE_FAILED", "读取 src/index.html 失败").with_detail(e.to_string()))?;
        if html.is_empty() {
            return Err(AppError::new("COMPILE_FAILED", "src/index.html 内容为空"));
        }
        if cancel.load(Ordering::SeqCst) {
            return Err(AppError::new("BUILD_CANCELED", "构建已取消"));
        }

        stage("checking_toolchain", "检查 MinGW 工具链");
        let st = toolchain.status("mingw64-cpp17", manifest);
        if st.state != ToolchainState::Ready {
            stage("installing_toolchain", "安装 MinGW 工具链（首次约 40-50MB）");
            toolchain
                .install("mingw64-cpp17", manifest, cancel.clone(), app)
                .await?;
        }
        let gpp = toolchain.gpp_path("mingw64-cpp17", manifest)?;
        // 把 MinGW 的 bin/ 目录 prepend 到 PATH（cc1plus/ld/as 依赖自身 DLL，系统 MinGW 尤为需要）
        let mingw_bin = gpp.parent().unwrap().to_path_buf();
        let mut path_list = vec![mingw_bin.clone()];
        if let Some(p) = std::env::var_os("PATH") {
            path_list.extend(std::env::split_paths(&p));
        }
        let path_env = std::env::join_paths(path_list).unwrap_or_default();

        stage("compiling", "编译 Windows Web 桌面应用");
        let project_name = root
            .file_name()
            .map(|x| x.to_string_lossy().to_string())
            .unwrap_or_else(|| "app".to_string());
        std::fs::create_dir_all(output_dir)
            .map_err(|e| AppError::new("COMPILE_FAILED", "创建输出目录失败").with_detail(e.to_string()))?;
        let out_exe = output_dir.join(format!("{}.exe", project_name));
        if out_exe.is_file() {
            std::fs::remove_file(&out_exe)
                .map_err(|e| AppError::new("COMPILE_FAILED", "删除旧产物失败").with_detail(e.to_string()))?;
        }

        // 构建目录放临时目录：避开中文项目路径对 windres/g++ 的影响
        let work = work_dir(build_id);
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work)
            .map_err(|e| AppError::new("COMPILE_FAILED", "创建临时构建目录失败").with_detail(e.to_string()))?;
        std::fs::write(work.join("index.html"), &html)
            .map_err(|e| AppError::new("COMPILE_FAILED", "写入页面资源失败").with_detail(e.to_string()))?;
        std::fs::write(work.join("app.rc"), APP_RC)
            .map_err(|e| AppError::new("COMPILE_FAILED", "写入资源脚本失败").with_detail(e.to_string()))?;
        std::fs::write(work.join("loader.cpp"), LOADER_CPP)
            .map_err(|e| AppError::new("COMPILE_FAILED", "写入启动器源码失败").with_detail(e.to_string()))?;

        // ---- windres：把 index.html 编成 RCDATA 资源 ----
        let windres = gpp.with_file_name("windres.exe");
        let rc_out = Command::new(&windres)
            .current_dir(&work)
            .env("PATH", &path_env)
            .args(["app.rc", "-o", "app_res.o"])
            .output()
            .await
            .map_err(|e| AppError::new("COMPILE_FAILED", "启动 windres 失败").with_detail(e.to_string()))?;
        if !rc_out.status.success() {
            let _ = std::fs::remove_dir_all(&work);
            return Err(AppError::new("COMPILE_FAILED", "资源编译失败（windres）")
                .with_detail(String::from_utf8_lossy(&rc_out.stderr).trim().to_string()));
        }

        // ---- g++：链接成 GUI 子系统程序（-municode 让 wWinMain 生效）----
        let cc_out = Command::new(&gpp)
            .current_dir(&work)
            .env("PATH", &path_env)
            .args([
                "-std=c++17",
                "-O2",
                "-static",
                "-static-libgcc",
                "-static-libstdc++",
                "-municode",
                "-mwindows",
                "loader.cpp",
                "app_res.o",
                "-lshell32",
                "-o",
            ])
            .arg(out_exe.to_string_lossy().to_string())
            .output()
            .await
            .map_err(|e| AppError::new("COMPILE_FAILED", "启动 g++ 失败").with_detail(e.to_string()))?;

        let stderr = String::from_utf8_lossy(&cc_out.stderr).to_string();
        let ok = cc_out.status.success() && out_exe.is_file();
        if !ok {
            let _ = std::fs::remove_dir_all(&work);
            let detail = if stderr.trim().is_empty() {
                "构建目录保留失败，未生成 exe".to_string()
            } else {
                stderr
            };
            return Err(AppError::new("COMPILE_FAILED", "Windows Web 桌面应用编译失败").with_detail(detail));
        }
        let _ = std::fs::remove_dir_all(&work);

        log_line(
            app,
            build_id,
            "stdout",
            format!(
                "已生成 Windows Web 桌面应用：{}（页面已内嵌，双击即用；窗口由 Edge 应用模式承载）",
                out_exe.display()
            ),
        );
        stage("done", "Windows Web 桌面应用已生成");

        Ok(BuildDone {
            build_id: build_id.to_string(),
            ok: true,
            output_path: Some(out_exe.to_string_lossy().to_string()),
            exit_code: Some(0),
            error: None,
            duration_ms: started.elapsed().as_millis() as u64,
            gui: true,
        })
    }
}

/// 临时构建目录（按构建 ID 隔离，互不干扰）
fn work_dir(build_id: &str) -> PathBuf {
    std::env::temp_dir().join(format!("wte-webexe-{build_id}"))
}
