//! Python 构建流水线：检测 Python 环境 → 确保 PyInstaller → 打包成 exe。
//!
//! 与 C++ 流水线共用同一套 build 事件（progress / log / done），
//! 因此前端的状态机、探针、产物面板无需任何改动。

use super::BuildDone;
use crate::error::AppError;
use crate::security;
use std::io::Cursor;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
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

/// 固定版本保证离线构建可复现；wheel 内的许可证一并保留。
const OFFLINE_WHEELS: &[(&str, &[u8])] = &[
    ("pyinstaller", include_bytes!("../../resources/python-offline-wheels/pyinstaller-6.22.3-py3-none-win_amd64.whl")),
    ("pyinstaller-hooks-contrib", include_bytes!("../../resources/python-offline-wheels/pyinstaller_hooks_contrib-2026.9-py3-none-any.whl")),
    ("altgraph", include_bytes!("../../resources/python-offline-wheels/altgraph-0.17.5-py2.py3-none-any.whl")),
    ("packaging", include_bytes!("../../resources/python-offline-wheels/packaging-26.3-py3-none-any.whl")),
    ("pefile", include_bytes!("../../resources/python-offline-wheels/pefile-2024.8.26-py3-none-any.whl")),
    ("pywin32-ctypes", include_bytes!("../../resources/python-offline-wheels/pywin32_ctypes-0.2.3-py3-none-any.whl")),
    ("setuptools", include_bytes!("../../resources/python-offline-wheels/setuptools-84.2.1-py3-none-any.whl")),
];

static OFFLINE_INSTALL_LOCK: Mutex<()> = Mutex::new(());

fn pyinstaller_target() -> PathBuf {
    crate::toolchain::manager::app_data_root()
        .join("toolchains")
        .join("python-pyinstaller-6.22.3")
}

/// 给子进程 prepend 私有包目录；保留调用方已有 PYTHONPATH，不修改全局环境。
fn prepend_pythonpath(cmd: &mut Command, target: &Path) {
    let mut paths = vec![target.to_path_buf()];
    if let Some(old) = std::env::var_os("PYTHONPATH") {
        paths.extend(std::env::split_paths(&old));
    }
    match std::env::join_paths(paths) {
        Ok(value) => cmd.env("PYTHONPATH", value),
        Err(_) => cmd.env("PYTHONPATH", target.as_os_str()),
    };
}

/// 直接释放 wheel（本质是 zip），避免依赖 embeddable Python 通常缺失的 pip。
fn extract_offline_wheels(target: &Path) -> Result<(), AppError> {
    let _guard = OFFLINE_INSTALL_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let complete = target.join(".complete");
    if complete.is_file() {
        return Ok(());
    }
    let fail =
        |msg: &str, e: String| AppError::new("PYINSTALLER_OFFLINE_FAILED", msg).with_detail(e);
    let parent = target
        .parent()
        .ok_or_else(|| AppError::new("PYINSTALLER_OFFLINE_FAILED", "离线包目录无效"))?;
    std::fs::create_dir_all(parent)
        .map_err(|e| fail("创建 Python 离线工具链目录失败", e.to_string()))?;
    let tmp = parent.join(format!(".pyinstaller-extract-{}", uuid::Uuid::new_v4()));
    let result = (|| -> Result<(), AppError> {
        for (name, bytes) in OFFLINE_WHEELS {
            let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
                .map_err(|e| fail("内置 wheel 无法读取", format!("{name}: {e}")))?;
            for i in 0..archive.len() {
                let mut entry = archive
                    .by_index(i)
                    .map_err(|e| fail("读取内置 wheel 条目失败", format!("{name}: {e}")))?;
                let Some(rel) = entry.enclosed_name() else {
                    return Err(AppError::new(
                        "PYINSTALLER_OFFLINE_FAILED",
                        format!("内置 wheel 含越界路径：{name}"),
                    ));
                };
                let out = tmp.join(rel);
                if entry.is_dir() {
                    std::fs::create_dir_all(&out)
                        .map_err(|e| fail("创建离线包目录失败", e.to_string()))?;
                    continue;
                }
                if let Some(dir) = out.parent() {
                    std::fs::create_dir_all(dir)
                        .map_err(|e| fail("创建离线包父目录失败", e.to_string()))?;
                }
                let mut file = std::fs::File::create(&out)
                    .map_err(|e| fail("写入离线包文件失败", e.to_string()))?;
                std::io::copy(&mut entry, &mut file)
                    .map_err(|e| fail("解压离线包内容失败", e.to_string()))?;
            }
        }
        if !tmp.join("PyInstaller").join("__init__.py").is_file() {
            return Err(AppError::new(
                "PYINSTALLER_OFFLINE_FAILED",
                "内置离线包不完整：缺少 PyInstaller/__init__.py",
            ));
        }
        std::fs::write(tmp.join(".complete"), b"6.22.3\n")
            .map_err(|e| fail("写入离线包完成标记失败", e.to_string()))?;
        if target.exists() {
            std::fs::remove_dir_all(target).map_err(|e| fail("清理旧离线包失败", e.to_string()))?;
        }
        std::fs::rename(&tmp, target)
            .map_err(|e| fail("挂载离线 PyInstaller 失败", e.to_string()))?;
        Ok(())
    })();
    if result.is_err() {
        std::fs::remove_dir_all(&tmp).ok();
    }
    result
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

/// 检查某个 Python 模块是否已安装；private_path 用于平台私有离线包，不写系统环境。
async fn module_available(python: &str, module: &str, private_path: Option<&Path>) -> bool {
    let mut cmd = Command::new(python);
    cmd.args(["-m", module, "--version"]);
    if let Some(path) = private_path {
        prepend_pythonpath(&mut cmd, path);
    }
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

        // ---- PyInstaller：缺失时优先使用随包 wheel，全程离线且不污染系统 Python ----
        let mut offline_target: Option<PathBuf> = None;
        if !module_available(&python, "PyInstaller", None).await {
            stage(
                app,
                build_id,
                "installing_toolchain",
                "未找到 PyInstaller，正在释放平台内置离线包（无需 pip / 网络）",
            );
            let target = pyinstaller_target();
            extract_offline_wheels(&target)?;
            if !module_available(&python, "PyInstaller", Some(&target)).await {
                return Err(AppError::new(
                    "PYINSTALLER_OFFLINE_FAILED",
                    "内置 PyInstaller 已释放，但当前 Python 无法加载；请使用 64 位 Python 3.9+ 或平台托管 Python",
                ));
            }
            log_line(
                app,
                build_id,
                "stdout",
                &format!("PyInstaller 离线包已就绪：{}", target.display()),
            );
            offline_target = Some(target);
        }

        if cancel.load(Ordering::Relaxed) {
            return Err(AppError::new("BUILD_CANCELED", "构建已取消"));
        }

        // ---- compiling（PyInstaller 打包） ----
        stage(
            app,
            build_id,
            "compiling",
            "PyInstaller 打包中（首次较慢，请耐心等待）",
        );
        // 统一命名：与 C++ / WebExe 完全同一条链路——优先 meta.product（需求点名）
        // → meta.title（时间戳剥离）→ 物理目录名（proj_xxx）。避免 Python 产物落成 proj_xxx.exe。
        let project_name = crate::builder::product_name(&root);
        std::fs::create_dir_all(output_dir).map_err(|e| {
            AppError::new("COMPILE_FAILED", "创建 dist/ 目录失败").with_detail(e.to_string())
        })?;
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
        if let Some(target) = &offline_target {
            prepend_pythonpath(&mut cmd, target);
        }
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
                    exit_code
                        .map(|c| c.to_string())
                        .unwrap_or_else(|| "未知".to_string()),
                    out_exe.display()
                ),
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 不调用 pip、不访问网络，内置 wheel 解开后必须能被真实 Python 导入。
    #[tokio::test]
    async fn offline_bundle_imports_without_pip_or_network() {
        // 真起解释器 = 真工具链：拿全局锁串行，避免并行时被 abort 用例的进程强杀打断
        // （历史表现：全量并行红、单跑绿）。加锁顺序 toolchain → node → pool，此处只拿第一把。
        let _guard = crate::test_guard::toolchain();
        // 环境依赖型：本机没有可用的 Python 解释器时跳过（上游不可用 → 放行），
        // 否则 CI/无 Python 机器上会误报红。与其它「上游不可用跳过」用例同口径。
        if find_python().await.is_none() {
            eprintln!("[SKIP] 本机没有可用 Python 解释器，跳过离线 bundle 导入验证");
            return;
        }
        let target =
            std::env::temp_dir().join(format!("wte-python-offline-test-{}", uuid::Uuid::new_v4()));
        extract_offline_wheels(&target).expect("释放内置离线 wheel");
        for rel in [
            "PyInstaller/__init__.py",
            "altgraph/__init__.py",
            "packaging/__init__.py",
            "pefile.py",
            "win32ctypes/__init__.py",
            "_pyinstaller_hooks_contrib/__init__.py",
            "setuptools/__init__.py",
        ] {
            assert!(target.join(rel).is_file(), "离线包缺少 {rel}");
        }
        assert!(
            module_available("python", "PyInstaller", Some(&target)).await,
            "真实 Python 必须能从私有目录加载 PyInstaller"
        );
        std::fs::remove_dir_all(&target).ok();
    }
}
