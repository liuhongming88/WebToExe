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

// ---------------------------------------------------------------------------
// 一键生成手机端 APK（内置单文件 H5 + 平台内置壳模板，用户侧零 Android SDK）
// ---------------------------------------------------------------------------

/// 手机端 H5 三件套：与 /v1/mobile 同源页面同一份源码
const MOBILE_HTML: &str = include_str!("../../resources/mobile/index.html");
const MOBILE_JS: &str = include_str!("../../resources/mobile/app.js");
const MOBILE_CSS: &str = include_str!("../../resources/mobile/app.css");
const MOBILE_QR_LIB: &str = include_str!("../../resources/mobile/html5-qrcode.min.js");

/// 合成单文件 HTML：APK 壳只注入 assets/www/index.html，外链 app.js/app.css/qrcode-lib 会 404。
///
/// 同时把「当前电脑的局域网 IP + 网关端口」固化进页面（APK 壳是 file:// 域，
/// location.host 为空，不注入的话手机必须手填服务器地址）。用户仍可在「高级」里改。
pub fn mobile_single_file() -> String {
    let host = crate::gateway::router::local_lan_ip().unwrap_or_default();
    mobile_single_file_with(&host, crate::gateway::active_port(), false)
}

/// 按指定服务器合成单文件 HTML：
/// - `secure=true` 用于 4G/5G 远端（Cloudflare 隧道 / Tailscale Funnel，wss://host:443）
/// - `secure=false` 用于局域网（ws://192.168.x.x:8787）
pub fn mobile_single_file_with(host: &str, port: u16, secure: bool) -> String {
    let host_json = serde_json::to_string(host).unwrap_or_else(|_| "\"\"".into());
    let inject = format!(
        "<script>window.__WTE_DEFAULT_SERVER__={{host:{host_json},port:{port},secure:{secure},apk:true}};</script>"
    );
    MOBILE_HTML
        .replace(
            r#"<link rel="stylesheet" href="./app.css" />"#,
            &format!("<style>{MOBILE_CSS}</style>"),
        )
        .replace(
            r#"<script src="./html5-qrcode.min.js"></script>"#,
            &format!("<script>{MOBILE_QR_LIB}</script>"),
        )
        .replace(
            r#"<script src="./app.js"></script>"#,
            &format!("{inject}<script>{MOBILE_JS}</script>"),
        )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileApkResult {
    pub ok: bool,
    /// 桌面上的 APK 绝对路径（用户直接拖到手机 / 用微信发给自己安装）
    pub apk_path: String,
    pub note: String,
}

/// build_mobile_apk() -> { ok, apkPath, note }
///
/// 用平台内置的 WebView 壳模板（resources/apk-template.apk）把内置手机端页面套成 APK，
/// 全程不依赖 Android SDK / Gradle；产物复制到桌面供用户自己装到手机。
#[tauri::command]
pub async fn build_mobile_apk(
    app: tauri::AppHandle,
    host: Option<String>,
    port: Option<u16>,
    secure: Option<bool>,
) -> Result<MobileApkResult, AppError> {
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;
    use tauri::Manager;

    let host = host
        .map(|h| h.trim().to_string())
        .filter(|h| !h.is_empty())
        .unwrap_or_else(|| crate::gateway::router::local_lan_ip().unwrap_or_default());
    let port = port.unwrap_or_else(crate::gateway::active_port);
    let secure = secure.unwrap_or(false);
    let root = crate::toolchain::manager::app_data_root().join("mobile-apk");
    let src = root.join("src");
    std::fs::create_dir_all(&src)
        .map_err(|e| AppError::internal().with_detail(format!("创建手机端工程失败：{e}")))?;
    std::fs::write(
        src.join("index.html"),
        mobile_single_file_with(&host, port, secure),
    )
    .map_err(|e| AppError::internal().with_detail(format!("写入手机端页面失败：{e}")))?;
    let out = root.join("dist");
    std::fs::create_dir_all(&out)
        .map_err(|e| AppError::internal().with_detail(format!("创建产物目录失败：{e}")))?;

    let done = crate::builder::apk::ApkBuilder::run(
        &app,
        "mobile-apk",
        &root,
        &out,
        Arc::new(AtomicBool::new(false)),
    )
    .await?;
    if !done.ok {
        return Err(AppError::new("APK_FAILED", "手机端 APK 生成失败")
            .with_detail(done.error.unwrap_or_else(|| "未知原因".into())));
    }
    let built = done
        .output_path
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_file())
        .unwrap_or_else(|| out.join("app.apk"));
    if !built.is_file() {
        return Err(AppError::new("APK_FAILED", "构建完成但未找到 app.apk"));
    }

    let desktop = app
        .path()
        .desktop_dir()
        .map_err(|e| AppError::internal().with_detail(format!("获取桌面目录失败：{e}")))?;
    let dest = desktop.join("WebToExe手机遥控.apk");
    std::fs::copy(&built, &dest)
        .map_err(|e| AppError::internal().with_detail(format!("复制 APK 到桌面失败：{e}")))?;
    Ok(MobileApkResult {
        ok: true,
        apk_path: dest.to_string_lossy().to_string(),
        note: "已生成到桌面：内置调试证书，仅供侧载测试（首次安装需允许「未知来源」）；正式上架需使用正式证书并升级 targetSdk".into(),
    })
}

#[cfg(test)]
mod mobile_tests {
    use super::*;

    #[test]
    fn single_file_inlines_assets() {
        let html = mobile_single_file();
        assert!(html.contains("<style>"), "样式未内联");
        assert!(
            html.contains("WebSocket") || html.contains("<script>"),
            "脚本未内联"
        );
        assert!(!html.contains(r#"href="./app.css""#), "仍有外链样式");
        assert!(!html.contains(r#"src="./app.js""#), "仍有外链脚本");
        // APK 内置服务器：file:// 域没有 location.host，必须注入默认 host/port
        assert!(
            html.contains("__WTE_DEFAULT_SERVER__"),
            "未注入默认服务器，APK 里手机仍需手填 IP"
        );
    }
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
    let out = adb_cmd().arg("devices").output();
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
    let dist = dunce::canonicalize(root.join("dist")).map_err(|e| {
        AppError::new("ARTIFACT_INVALID", "dist/ 目录不存在").with_detail(e.to_string())
    })?;
    let target = dunce::canonicalize(&path)
        .map_err(|e| AppError::new("ARTIFACT_INVALID", "APK 不存在").with_detail(e.to_string()))?;
    if !target.starts_with(&dist) || !target.is_file() {
        return Err(AppError::new(
            "ARTIFACT_INVALID",
            "只能安装 dist/ 目录下的构建产物",
        ));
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
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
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

    // 硬超时：adb 可能因设备无响应/驱动假死永久挂起，超时后终止进程避免前端按钮一直转圈。
    let status = match tokio::time::timeout(std::time::Duration::from_secs(300), child.wait()).await {
        Ok(r) => r.map_err(|e| {
            AppError::new("ADB_FAILED", "等待 adb 进程失败").with_detail(e.to_string())
        })?,
        Err(_) => {
            let _ = child.start_kill();
            return Err(AppError::new(
                "ADB_TIMEOUT",
                "adb install 超时（300 秒未响应），请检查设备连接后重试。",
            ));
        }
    };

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
