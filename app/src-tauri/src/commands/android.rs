//! 安卓联动命令：ADB 设备检测 + 一键安装 APK。
//!
//! 骨架版设计：
//! - adb 走 PATH 查找（与平台其它第三方环境「只指路不代下载」的策略一致）；
//! - adb install 逐段流式执行：输出实时通过 `adb://install-log` 事件推给左侧日志，
//!   最终结果（含完整输出）仍由命令返回值带回；
//! - 安装目标强制限制在 <项目>/dist 内的 .apk 文件，防止任意路径被传入。

use serde::Serialize;
use std::process::Command as StdCommand;

use crate::error::AppError;

#[derive(Serialize)]
pub struct AdbStatus {
    /// adb 可执行文件是否可用
    pub available: bool,
    /// 已连接且授权的设备序列号列表
    pub devices: Vec<String>,
    /// 引导提示（adb 缺失 / 无设备时给出配置说明）
    pub note: String,
}

#[derive(Serialize)]
pub struct AdbInstallResult {
    pub ok: bool,
    /// adb install 的 stdout+stderr 合并输出（前端直接进日志）
    pub output: String,
}

/// 无弹窗执行 adb（Windows 下禁止闪现控制台黑框）
fn adb_cmd() -> StdCommand {
    let mut cmd = StdCommand::new("adb");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    cmd
}

/// adb_check() -> { available, devices, note }
///
/// 检测本机 adb 与已连接手机。adb 缺失或未连接设备都通过 note 返回引导话术，
/// 不视为错误（前端据此弹环境引导）。
#[tauri::command]
pub async fn adb_check() -> Result<AdbStatus, AppError> {
    let out = adb_cmd()
        .arg("devices")
        .output();
    let out = match out {
        Ok(o) => o,
        Err(_) => {
            return Ok(AdbStatus {
                available: false,
                devices: vec![],
                note: "未检测到 ADB 环境，请下载 Android Platform-Tools（约 15MB）并配置环境变量后重试。"
                    .to_string(),
            });
        }
    };
    let text = String::from_utf8_lossy(&out.stdout);
    // `adb devices` 输出形如：
    //   List of devices attached
    //   1234567890abcdef\tdevice
    //   emulator-5554\toffline
    let devices: Vec<String> = text
        .lines()
        .skip(1)
        .filter_map(|l| {
            let mut parts = l.split_whitespace();
            let serial = parts.next()?;
            let state = parts.next().unwrap_or("");
            (state == "device").then(|| serial.to_string())
        })
        .collect();
    let note = if devices.is_empty() {
        "未检测到已连接的设备，请确保手机已开启 USB 调试并授权。".to_string()
    } else {
        String::new()
    };
    Ok(AdbStatus {
        available: true,
        devices,
        note,
    })
}

/// 安装日志事件：adb install 的 stdout/stderr 逐段推送到前端（按 \r 和 \n 分段，
/// 这样 adb 的百分比进度也能实时刷新到左侧日志）。
fn emit_install_log(app: &tauri::AppHandle, stream: &str, line: &str) {
    use tauri::Emitter;
    let payload = serde_json::json!({ "stream": stream, "line": line });
    if let Err(e) = app.emit("adb://install-log", payload) {
        eprintln!("[WebToExeLhm] adb 日志事件发射失败: {e}");
    }
}

/// 读取子进程输出流，按段发射事件并拼成完整文本返回。
async fn pump_adb_stream(
    app: tauri::AppHandle,
    stream_name: &'static str,
    mut reader: impl tokio::io::AsyncReadExt + Unpin,
) -> String {
    let mut buf = [0u8; 4096];
    let mut all = String::new();
    loop {
        match reader.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => {
                let text = String::from_utf8_lossy(&buf[..n]);
                all.push_str(&text);
                for seg in text.split(['\r', '\n']) {
                    let seg = seg.trim();
                    if !seg.is_empty() {
                        emit_install_log(&app, stream_name, seg);
                    }
                }
            }
            Err(_) => break,
        }
    }
    all
}

/// adb_install({ root, path }) -> { ok, output }
///
/// 把 dist/ 下的 APK 安装到已连接手机。安全限制与 run_artifact 一致：
/// 目标必须是 <项目>/dist 内真实存在的 .apk 文件。
/// 安装过程的 adb 输出实时通过 `adb://install-log` 事件推送，前端进左侧日志。
#[tauri::command]
pub async fn adb_install(
    app: tauri::AppHandle,
    root: String,
    path: String,
) -> Result<AdbInstallResult, AppError> {
    let root = crate::security::validate_project_root(&root)?;
    let dist = dunce::canonicalize(root.join("dist"))
        .map_err(|e| AppError::new("ARTIFACT_INVALID", "dist/ 目录不存在").with_detail(e.to_string()))?;
    let target = dunce::canonicalize(&path)
        .map_err(|e| AppError::new("ARTIFACT_INVALID", "APK 不存在").with_detail(e.to_string()))?;
    if !target.starts_with(&dist) || !target.is_file() {
        return Err(AppError::new("ARTIFACT_INVALID", "只能安装 dist/ 目录下的构建产物"));
    }
    if target
        .extension()
        .and_then(|x| x.to_str())
        .map(|x| x.eq_ignore_ascii_case("apk"))
        != Some(true)
    {
        return Err(AppError::new("ARTIFACT_INVALID", "该产物不是 APK 文件"));
    }

    let mut cmd = tokio::process::Command::new("adb");
    cmd.arg("install")
        .arg("-r")
        .arg(&target)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.as_std_mut().creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().map_err(|_| {
        AppError::new(
            "ADB_MISSING",
            "未检测到 ADB 环境，请下载 Android Platform-Tools（约 15MB）并配置环境变量后重试。",
        )
    })?;

    let out_task = child.stdout.take().map(|s| {
        let app1 = app.clone();
        tokio::spawn(pump_adb_stream(app1, "stdout", s))
    });
    let err_task = child.stderr.take().map(|s| {
        let app2 = app.clone();
        tokio::spawn(pump_adb_stream(app2, "stderr", s))
    });

    let status = child
        .wait()
        .await
        .map_err(|e| AppError::new("ADB_FAILED", "等待 adb 进程失败").with_detail(e.to_string()))?;

    let mut text = String::new();
    if let Some(t) = out_task {
        text.push_str(&t.await.unwrap_or_default());
    }
    if let Some(t) = err_task {
        let err_text = t.await.unwrap_or_default();
        if !err_text.trim().is_empty() {
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(err_text.trim());
        }
    }
    Ok(AdbInstallResult {
        ok: status.success() && text.to_ascii_lowercase().contains("success"),
        output: text.trim().to_string(),
    })
}

#[cfg(test)]
mod tests {
    /// adb devices 输出解析的纯逻辑冒烟（不依赖真机）：直接跑解析规则。
    #[test]
    fn parse_devices_listing() {
        let text = "List of devices attached\n1234567890abcdef\tdevice\nemulator-5554\toffline\n\n";
        let devices: Vec<String> = text
            .lines()
            .skip(1)
            .filter_map(|l| {
                let mut parts = l.split_whitespace();
                let serial = parts.next()?;
                let state = parts.next().unwrap_or("");
                (state == "device").then(|| serial.to_string())
            })
            .collect();
        assert_eq!(devices, vec!["1234567890abcdef".to_string()]);
    }
}
