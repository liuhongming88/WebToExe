//! Python 构建流水线：检测 Python 环境 → 确保 PyInstaller → 打包成 exe。
//!
//! 与 C++ 流水线共用同一套 build 事件（progress / log / done），
//! 因此前端的状态机、探针、产物面板无需任何改动。

use crate::error::AppError;
use crate::security;
use super::BuildDone;
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::process::Command;
use tokio::time::{Duration, Instant};

/// 子进程不弹黑框
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub struct PythonBuilder;

fn chrono_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn log_line(app: &tauri::AppHandle, build_id: &str, stream: &str, line: &str) {
    crate::events::emit_build(
        app,
        build_id,
        "log",
        serde_json::json!({
            "stream": stream,
            "line": line,
            "ts": chrono_ms(),
        }),
    );
}

fn stage(app: &tauri::AppHandle, build_id: &str, name: &str, msg: &str) {
    crate::events::emit_build(
        app,
        build_id,
        "progress",
        serde_json::json!({ "stage": name, "message": msg }),
    );
}

/// 探测可用的 Python 解释器：依次尝试 python / python3 / py。
async fn find_python() -> Option<String> {
    use std::os::windows::process::CommandExt;
    for candidate in ["python", "python3", "py"] {
        let mut cmd = Command::new(candidate);
        cmd.arg("--version");
        cmd.as_std_mut().creation_flags(CREATE_NO_WINDOW);
        if let Ok(out) = cmd.output().await {
            if out.status.success() {
                return Some(candidate.to_string());
            }
        }
    }
    None
}

/// 检查某个 Python 模块是否已安装（`python -m <module> --version`）。
async fn module_available(python: &str, module: &str) -> bool {
    use std::os::windows::process::CommandExt;
    let mut cmd = Command::new(python);
    cmd.args(["-m", module, "--version"]);
    cmd.as_std_mut().creation_flags(CREATE_NO_WINDOW);
    cmd.output()
        .await
        .map(|o| o.status.success())
        .unwrap_or(false)
}

impl PythonBuilder {
    /// 执行完整 Python 构建。事件通过 app 发射，与 C++ 构建完全一致。
    pub async fn run(
        app: &tauri::AppHandle,
        build_id: &str,
        root: &Path,
        output_dir: &Path,
        cancel: Arc<AtomicBool>,
        mode: &str,
    ) -> Result<BuildDone, AppError> {
        let started = Instant::now();

        // ---- validating ----
        stage(app, build_id, "validating", "校验 Python 项目");
        let root = security::validate_project_root(root.to_str().unwrap_or(""))?;
        let entry = root.join("src").join("main.py");
        if !entry.is_file() {
            return Err(AppError::new(
                "PROJECT_NO_SOURCE",
                "未找到 src/main.py：请先切换到 Python 技能并从网页捕获代码",
            ));
        }

        // ---- checking_toolchain ----
        stage(app, build_id, "checking_toolchain", "检查 Python 环境");
        // 1) 系统 Python（PATH 上的 python/python3/py）
        let mut python: Option<String> = find_python().await;
        // 2) 无系统 Python → 静默部署托管 Python 运行时（绿色包，自动下载解压，无需手动安装）
        if python.is_none() {
            stage(
                app,
                build_id,
                "checking_toolchain",
                "未检测到系统 Python，正在静默部署内置 Python 运行时…",
            );
            match crate::toolchain::ensure_and_bin("python", app).await {
                Ok(p) => {
                    let p = p.to_string_lossy().to_string();
                    log_line(
                        app,
                        build_id,
                        "stdout",
                        &format!("已部署内置 Python 运行时：{p}"),
                    );
                    python = Some(p);
                }
                Err(e) => {
                    log_line(
                        app,
                        build_id,
                        "stderr",
                        &format!("内置 Python 运行时部署失败：{}", e.message),
                    );
                }
            }
        }
        let Some(python) = python else {
            return Err(AppError::new(
                "PYTHON_NOT_FOUND",
                "未检测到 Python 环境，且内置 Python 运行时部署失败。请检查网络后重试（平台会自动静默部署，无需手动安装）",
            ));
        };
        log_line(app, build_id, "stdout", &format!("Python 环境：{python}"));

        if cancel.load(Ordering::Relaxed) {
            return Err(AppError::new("BUILD_CANCELED", "构建已取消"));
        }

        // ---- PyInstaller（缺失则自动 pip install） ----
        if !module_available(&python, "PyInstaller").await {
            stage(
                app,
                build_id,
                "installing_toolchain",
                "未找到 PyInstaller，正在自动安装（pip install pyinstaller，首次约 20-40MB）",
            );
            let mut cmd = Command::new(&python);
            cmd.args(["-m", "pip", "install", "--upgrade", "pyinstaller"])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            cmd.as_std_mut().creation_flags(CREATE_NO_WINDOW);
            let out = tokio::time::timeout(Duration::from_secs(300), cmd.output())
                .await
                .map_err(|_| {
                    AppError::new("PYINSTALLER_INSTALL_FAILED", "PyInstaller 安装超时（5 分钟）")
                })?
                .map_err(|e| {
                    AppError::new("PYINSTALLER_INSTALL_FAILED", "无法执行 pip")
                        .with_detail(e.to_string())
                })?;
            if !out.status.success() {
                let detail = String::from_utf8_lossy(&out.stderr);
                return Err(AppError::new(
                    "PYINSTALLER_INSTALL_FAILED",
                    "PyInstaller 自动安装失败，请手动执行：pip install pyinstaller",
                )
                .with_detail(detail.chars().take(800).collect::<String>()));
            }
            log_line(app, build_id, "stdout", "PyInstaller 安装完成");
        }

        if cancel.load(Ordering::Relaxed) {
            return Err(AppError::new("BUILD_CANCELED", "构建已取消"));
        }

        // ---- compiling（PyInstaller 打包） ----
        stage(app, build_id, "compiling", "PyInstaller 打包中（首次较慢，请耐心等待）");
        // 统一命名：与 C++ / WebExe 完全同一条链路——优先 meta.product（需求点名）
        // → meta.title（时间戳剥离）→ 物理目录名（proj_xxx）。避免 Python 产物落成 proj_xxx.exe。
        let project_name = crate::builder::product_name(&root);
        std::fs::create_dir_all(output_dir)
            .map_err(|e| AppError::new("COMPILE_FAILED", "创建 dist/ 目录失败").with_detail(e.to_string()))?;
        let work_dir = root.join(".pybuild");
        let _ = std::fs::create_dir_all(&work_dir);

        // 运行时钩子：强制 stdout/stderr 使用 UTF-8。
        // Windows 管道默认用 GBK 输出中文，探针按 UTF-8 解码会被判成乱码而误报失败。
        const UTF8_HOOK: &str = r#"import sys
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass
"#;
        let hook_path = work_dir.join("utf8_stdio_hook.py");
        let _ = std::fs::write(&hook_path, UTF8_HOOK);

        // 模式专属应用图标：把当前模式的 .ico 写入工作目录，经 --icon 绝对路径注入 exe
        // （PyInstaller 需要可访问的文件路径，绝对路径避免临时目录相对解析失败）。
        let ico_bytes: &[u8] = match mode {
            "kid" => include_bytes!("../../icons/kid.ico"),
            "dev" => include_bytes!("../../icons/dev.ico"),
            _ => include_bytes!("../../icons/pro.ico"),
        };
        let ico_path = work_dir.join("app.ico");
        if let Err(e) = std::fs::write(&ico_path, ico_bytes) {
            let msg = format!("写入模式图标失败（忽略，继续无图标构建）：{e}");
            log_line(app, build_id, "stderr", &msg);
        }

        let mut cmd = Command::new(&python);
        cmd.arg("-m")
            .arg("PyInstaller")
            .args(["-F", "--noconfirm", "--clean"])
            .arg("--runtime-hook")
            .arg(dunce::simplified(&hook_path))
            .arg("--distpath")
            .arg(dunce::simplified(output_dir))
            .arg("--workpath")
            .arg(dunce::simplified(&work_dir))
            .arg("--specpath")
            .arg(dunce::simplified(&work_dir))
            .arg("-n")
            .arg(&project_name)
            .arg(dunce::simplified(&entry));
        // 图标存在才注入（写失败时跳过，不阻断构建）
        if ico_path.is_file() {
            cmd.arg("--icon").arg(dunce::simplified(&ico_path));
        }
        cmd.stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .current_dir(dunce::simplified(&root));
        cmd.as_std_mut().creation_flags(CREATE_NO_WINDOW);

        let mut child = cmd
            .spawn()
            .map_err(|e| AppError::spawn_failed().with_detail(e.to_string()))?;

        // 实时把 PyInstaller 的输出推进左侧日志（攒批：每 100ms 或 20 行一条事件）
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let app_out = app.clone();
        let bid_out = build_id.to_string();
        tokio::spawn(async move {
            if let Some(stdout) = stdout {
                crate::events::batched_log_pump(app_out, bid_out, "stdout", stdout).await;
            }
        });
        let app_err = app.clone();
        let bid_err = build_id.to_string();
        tokio::spawn(async move {
            if let Some(stderr) = stderr {
                crate::events::batched_log_pump(app_err, bid_err, "stderr", stderr).await;
            }
        });

        // 等待打包结束，期间响应取消
        let exit_code = loop {
            tokio::select! {
                status = child.wait() => {
                    match status {
                        Ok(s) => break s.code(),
                        Err(e) => {
                            return Err(AppError::internal().with_detail(e.to_string()));
                        }
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(300)) => {
                    if cancel.load(Ordering::Relaxed) {
                        let _ = child.kill().await;
                        return Err(AppError::new("BUILD_CANCELED", "构建已取消"));
                    }
                }
            }
        };

        let out_exe = output_dir.join(format!("{}.exe", project_name));
        if out_exe.is_file() {
            Ok(BuildDone {
                build_id: build_id.to_string(),
                ok: true,
                output_path: Some(out_exe.to_string_lossy().to_string()),
                exit_code,
                error: None,
                duration_ms: started.elapsed().as_millis() as u64,
                gui: false,
                terminal_reason: None,
                audit_dir: None,
                code: None,
            })
        } else {
            Err(AppError::new(
                "COMPILE_FAILED",
                format!(
                    "PyInstaller 打包失败（退出码 {}）：未生成 {}。请检查 src/main.py 语法与依赖",
                    exit_code.map(|c| c.to_string()).unwrap_or_else(|| "未知".to_string()),
                    out_exe.display()
                ),
            ))
        }
    }
}
