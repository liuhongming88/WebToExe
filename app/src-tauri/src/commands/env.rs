//! 环境自治部署 IPC：与前端 `EnvDeployModal.vue` 的单阶段授权契约对齐。
//!
//! - [`install_missing_env`]：用户点「授权下载并部署」后直接执行安全下载 / 解压 / 写环境索引，
//!   进度经 `env://install-progress` 回传，返回 `{ ok, libName, error?, canceled? }`。
//! - [`pick_model_file`]：为 Whisper 等大模型选择本地模型文件；返回 None 表示用户取消。
//! - [`notify_missing_env`]：构建检测到缺失依赖时发 `missing_env_detected`，前端据此弹窗。

use crate::builder::dep_fetch;
use crate::error::AppError;
use serde::Serialize;
use tauri::{AppHandle, Emitter};

/// `install_missing_env` 的返回结构（字段名与前端 invoke 契约严格一致）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvInstallResult {
    pub ok: bool,
    pub lib_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub canceled: bool,
}

/// `pick_model_file` 的返回结构（path / name / error 允许为 null，前端按 null 判定）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelPickResult {
    pub ok: bool,
    pub path: Option<String>,
    pub name: Option<String>,
    pub bytes: u64,
    pub canceled: bool,
    pub error: Option<String>,
}

/// 发一条 `env://install-progress` 进度（失败不阻断安装流程）
fn emit_progress(
    app: &AppHandle,
    lib: &str,
    stage: &str,
    percent: Option<f64>,
    message: Option<String>,
    failed: bool,
) {
    let _ = app.emit(
        "env://install-progress",
        serde_json::json!({
            "libName": lib,
            "percent": percent,
            "stage": stage,
            "message": message,
            "failed": failed,
        }),
    );
}

/// 库名 → 触发安装所需的头文件名。
///
/// `resolve_dep` 只认文件名（路径由它在压缩包内递归定位），因此这里给最常见的库做映射；
/// 未收录的库名按 `<库名>.h` 兜底。
pub fn header_for_lib(lib: &str) -> String {
    let key = lib.trim().to_ascii_lowercase();
    let mapped = match key.as_str() {
        "opencv" | "opencv4" | "opencv_world" => "opencv2/opencv.hpp",
        "ffmpeg" => "libavcodec/avcodec.h",
        "whisper" | "whisper.cpp" | "whispercpp" => "whisper.h",
        "ggml" => "ggml.h",
        "portaudio" => "portaudio.h",
        "sdl" | "sdl2" => "SDL.h",
        "sqlite" | "sqlite3" => "sqlite3.h",
        "curl" | "libcurl" => "curl.h",
        "nlohmann-json" | "nlohmann_json" => "json.hpp",
        "boost" => "boost/version.hpp",
        _ => {
            let raw = lib.trim();
            return if raw.contains('.') {
                raw.to_string()
            } else {
                format!("{raw}.h")
            };
        }
    };
    mapped.to_string()
}

/// 构建检测到缺失依赖时，通知前端弹出「环境自治部署」窗。
pub fn notify_missing_env(app: &AppHandle, build_id: &str, lib: &str) {
    let (size_mb, source, source_url): (Option<u64>, &str, Option<&str>) = match lib {
        "opencv" => (
            Some(95),
            "GitHub Releases · OpenCV 源码包",
            Some("https://github.com/opencv/opencv/releases"),
        ),
        "ffmpeg" => (
            Some(80),
            "GitHub Releases · FFmpeg MinGW 绿色包",
            Some("https://github.com/BtbN/FFmpeg-Builds/releases"),
        ),
        _ => (None, "AI 自动寻址 · GitHub / Gitee 绿色包", None),
    };
    let _ = app.emit(
        "missing_env_detected",
        serde_json::json!({
            "libName": lib,
            "sizeMB": size_mb,
            "source": source,
            "sourceUrl": source_url,
            "kind": "lib",
            "message": format!(
                "检测到代码使用了 {lib}，但当前未配置环境。授权后平台会自动下载并部署到工具链目录，无需手动安装。"
            ),
            "degradable": true,
            "buildId": build_id,
        }),
    );
}

/// 授权下载并部署缺失依赖。
///
/// 前端「授权下载并部署」按钮即用户授权，故这里直接执行安全下载
/// （https + 域名白名单 + 200 MiB 上限 + 防 Zip Slip 解压），成功后写入环境索引。
#[tauri::command]
pub async fn install_missing_env(
    app: AppHandle,
    lib_name: String,
) -> Result<EnvInstallResult, AppError> {
    let lib = lib_name.trim().to_string();
    if lib.is_empty() {
        return Err(AppError::new("ENV_LIB_INVALID", "未指定要部署的依赖库"));
    }

    // 环境索引已记录且目录仍存在：直接算部署完成，避免重复下载
    if let Some(entry) = dep_fetch::find_env_index(&lib) {
        if entry.include.is_dir() {
            emit_progress(
                &app,
                &lib,
                "完成",
                Some(100.0),
                Some(format!("已部署过：{}", entry.include.display())),
                false,
            );
            return Ok(EnvInstallResult {
                ok: true,
                lib_name: lib,
                error: None,
                canceled: false,
            });
        }
    }

    let header = header_for_lib(&lib);
    emit_progress(
        &app,
        &lib,
        "下载中",
        None,
        Some(format!("正在获取 {header} 的下载直链并下载…")),
        false,
    );

    // 🎯 实时进度：下载闭包把「正在下载依赖 (xx%)」逐 1% 发到前端，
    // 消除环境自愈黑盒（体验黑洞#2）。闭包克隆 AppHandle/lib 供事件发射。
    let app_prog = app.clone();
    let lib_prog = lib.clone();
    let progress: dep_fetch::DownloadProgress = Box::new(move |done, total| {
        let pct = if total > 0 {
            Some((done as f64 / total as f64) * 100.0)
        } else {
            None
        };
        emit_progress(
            &app_prog,
            &lib_prog,
            "下载中",
            pct,
            Some(format!("正在下载依赖（{:.0}%）…", pct.unwrap_or(0.0))),
            false,
        );
    });

    match dep_fetch::resolve_dep_authorized(&header, &lib, Some(&progress)).await {
        Ok(dep) => {
            emit_progress(
                &app,
                &lib,
                "完成",
                Some(100.0),
                Some(format!("已部署到 {}", dep.include_dir.display())),
                false,
            );
            Ok(EnvInstallResult {
                ok: true,
                lib_name: lib,
                error: None,
                canceled: false,
            })
        }
        Err(e) => {
            let msg = match e.detail {
                Some(d) => format!("{}（{}）", e.message, d),
                None => e.message,
            };
            emit_progress(&app, &lib, "失败", None, Some(msg.clone()), true);
            Ok(EnvInstallResult {
                ok: false,
                lib_name: lib,
                error: Some(msg),
                canceled: false,
            })
        }
    }
}

/// `env_scan` 返回单条环境状态（工具链或已部署依赖库）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvScanItem {
    /// 标识：`lib:<name>` 或 `toolchain:<id>`
    pub id: String,
    pub kind: String,
    pub present: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_dir: Option<String>,
}

/// `env_scan()`：V6.5 环境全自动供给 —— 返回全部已部署依赖库 + 工具链可用状态。
///
/// 主脑 `check_env` 工具调用它判断「缺什么」，再据此调 `install_env` 静默部署。
/// 工具链目录是否存在直接用文件系统探测（幂等、无下载副作用）。
#[tauri::command]
pub fn env_scan() -> Result<Vec<EnvScanItem>, AppError> {
    let mut items = Vec::new();
    for entry in dep_fetch::load_env_index() {
        let present = entry.include.is_dir();
        items.push(EnvScanItem {
            id: format!("lib:{}", entry.lib),
            kind: "lib".into(),
            present,
            version: None,
            include_dir: Some(entry.include.to_string_lossy().into_owned()),
        });
    }
    // 工具链目录探测（与 ToolchainManager::status 同路径逻辑，此处不查 manifest 版本）
    for (id, dir) in toolchain_dirs() {
        items.push(EnvScanItem {
            id: format!("toolchain:{id}"),
            kind: "toolchain".into(),
            present: dir.is_dir(),
            version: None,
            include_dir: None,
        });
    }
    Ok(items)
}

/// 已知工具链安装目录（mingw 在 toolchains/，node/python/git 绿色运行时在 runtimes/）。
/// 与 manifest 的 installDir 保持一致，供 env_scan / check_env 探测。
fn toolchain_dirs() -> Vec<(&'static str, std::path::PathBuf)> {
    let root = crate::toolchain::manager::app_data_root();
    vec![
        ("mingw", root.join("toolchains").join("mingw64")),
        ("qt", root.join("toolchains").join("qt")),
        ("node", root.join("runtimes").join("node-v22.14.0")),
        ("python", root.join("runtimes").join("python-3.12.8")),
        ("git", root.join("runtimes").join("git-2.47.1")),
    ]
}

/// 弹出文件对话框选择本地模型文件（Whisper 的 ggml-*.bin / *.gguf 等）。
///
/// 返回 None 表示用户取消；Some(ok=false) 表示选中后读取失败。
#[tauri::command]
pub async fn pick_model_file(
    app: AppHandle,
    lib_name: Option<String>,
) -> Result<Option<ModelPickResult>, AppError> {
    use tauri_plugin_dialog::DialogExt;

    let title = match lib_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(l) => format!("选择 {l} 本地模型文件"),
        None => "选择本地模型文件".to_string(),
    };
    let picked = app
        .dialog()
        .file()
        .set_title(title)
        .add_filter(
            "模型文件",
            &["bin", "gguf", "onnx", "pt", "pth", "tflite", "safetensors"],
        )
        .blocking_pick_file()
        .and_then(|p| p.into_path().ok());

    let Some(path) = picked else {
        return Ok(None); // 用户取消
    };
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string());
    let path_text = path.to_string_lossy().to_string();

    match std::fs::metadata(&path) {
        Ok(m) if m.is_file() => Ok(Some(ModelPickResult {
            ok: true,
            path: Some(path_text),
            name,
            bytes: m.len(),
            canceled: false,
            error: None,
        })),
        Ok(_) => Ok(Some(ModelPickResult {
            ok: false,
            path: Some(path_text),
            name,
            bytes: 0,
            canceled: false,
            error: Some("所选路径不是文件".to_string()),
        })),
        Err(e) => Ok(Some(ModelPickResult {
            ok: false,
            path: Some(path_text),
            name,
            bytes: 0,
            canceled: false,
            error: Some(format!("读取文件信息失败：{e}")),
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_known_libs_to_header_names() {
        assert_eq!(header_for_lib("opencv"), "opencv2/opencv.hpp");
        assert_eq!(header_for_lib("FFmpeg"), "libavcodec/avcodec.h");
        assert_eq!(header_for_lib("whisper.cpp"), "whisper.h");
        // 未收录库名按 <库名>.h 兜底；已带扩展名则原样使用
        assert_eq!(header_for_lib("freetype"), "freetype.h");
        assert_eq!(header_for_lib("zlib.h"), "zlib.h");
    }
}
