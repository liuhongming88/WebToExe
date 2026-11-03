//! 安卓联动命令：ADB 设备检测 + 一键安装 APK。
//!
//! 骨架版设计：
//! - adb 走 PATH 查找（与平台其它第三方环境「只指路不代下载」的策略一致）；
//! - adb install 同步执行（APK 通常几十 MB 内，安装几秒完成），输出原样回传前端进日志；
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
                note: "未检测到 ADB。请安装 Android SDK Platform-Tools（约 15MB 磁盘），\
                       解压后把目录加入系统 PATH，或把 adb.exe 放到该目录后重试。"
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
        "ADB 已就绪，但没有检测到已授权的手机。请用数据线连接手机、开启「USB 调试」，\
         并在手机弹窗里点「允许这台电脑调试」。"
            .to_string()
    } else {
        String::new()
    };
    Ok(AdbStatus {
        available: true,
        devices,
        note,
    })
}

/// adb_install({ root, path }) -> { ok, output }
///
/// 把 dist/ 下的 APK 安装到已连接手机。安全限制与 run_artifact 一致：
/// 目标必须是 <项目>/dist 内真实存在的 .apk 文件。
#[tauri::command]
pub async fn adb_install(root: String, path: String) -> Result<AdbInstallResult, AppError> {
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

    let out = adb_cmd()
        .arg("install")
        .arg("-r")
        .arg(&target)
        .output()
        .map_err(|_| {
            AppError::new(
                "ADB_MISSING",
                "未检测到 ADB。请安装 Android SDK Platform-Tools（约 15MB 磁盘）并加入 PATH。",
            )
        })?;
    let mut text = String::from_utf8_lossy(&out.stdout).to_string();
    let err_text = String::from_utf8_lossy(&out.stderr);
    if !err_text.trim().is_empty() {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(err_text.trim());
    }
    Ok(AdbInstallResult {
        ok: out.status.success() && text.to_ascii_lowercase().contains("success"),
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
