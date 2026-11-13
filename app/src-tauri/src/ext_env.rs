//! 第三方扩展环境引导（OpenCV / FFmpeg）。
//!
//! 与 qt.rs 同构的「嗅探 → 引导 → 编译联动」机制：
//! 1. 配置统一存 %APPDATA%/WebToExeLhm/envs.json（{ "opencv": "...", "ffmpeg": "..." }）；
//! 2. save_ext_env 保存前严格校验（OpenCV 拦截 MSVC 版本；填错根目录时自动向下探测一层修正）；
//! 3. cpp17.rs 编译前嗅探源码 #include <opencv2/...> / <libav.../...>，未配置则中断报
//!    MISSING_EXT_ENV（detail 里带库标识，前端据此弹配置向导）；已配置则自动拼装 -I/-L/-l。

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// 扩展环境配置（envs.json）：键为库 id（opencv / ffmpeg），值为库根目录。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ExtEnvs {
    #[serde(default)]
    pub map: std::collections::HashMap<String, String>,
}

/// 库元信息（前端引导卡片 + 弹窗共用）
pub struct LibSpec {
    pub id: &'static str,
    pub name: &'static str,
    pub hint: &'static str,
    pub url: &'static str,
    pub url_label: &'static str,
}

pub const LIB_SPECS: &[LibSpec] = &[
    LibSpec {
        id: "opencv",
        name: "OpenCV（机器视觉）",
        hint: "必须下载 MinGW 预编译包（解压后含 x64\\mingw\\lib），MSVC 版（vc16）无法使用",
        url: "https://opencv.org/releases/",
        url_label: "OpenCV 官网下载页",
    },
    LibSpec {
        id: "ffmpeg",
        name: "FFmpeg（音视频处理）",
        hint: "推荐 BtbN 的 gpl-shared 构建（ffmpeg-*-win64-gpl-shared.zip，含 include 与 lib）",
        url: "https://github.com/BtbN/FFmpeg-Builds/releases",
        url_label: "FFmpeg（BtbN MinGW 构建）下载页",
    },
];

fn envs_path() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("envs.json")
}

/// 读取全部扩展环境配置（文件缺失/损坏返回空表）
pub fn load_ext_envs() -> ExtEnvs {
    let Ok(body) = std::fs::read_to_string(envs_path()) else {
        return ExtEnvs::default();
    };
    serde_json::from_str(&body).unwrap_or_default()
}

/// 读取某个库已保存且校验通过的根目录（失效配置视为未配置）
pub fn load_ext_env(lib: &str) -> Option<PathBuf> {
    let raw = load_ext_envs().map.get(lib)?.clone();
    validate_ext_env(lib, &raw).map(|v| v.root).ok()
}

/// 启动自检：剔除 envs.json 中「路径不存在 / 目录布局非法」的条目。
///
/// 历史脏配置（比如曾指向 MinGW 工具链根、或已被删除的目录）会在后续构建里
/// 继续注入错误的 -I / -L / -l 参数，必须在启动时一次性清洗。
pub fn sanitize_saved_envs() -> usize {
    let path = envs_path();
    let Ok(body) = std::fs::read_to_string(&path) else {
        return 0;
    };
    let Ok(mut doc) = serde_json::from_str::<ExtEnvs>(&body) else {
        // 损坏的配置无法修复，直接删除，避免每次构建都读取脏数据
        let _ = std::fs::remove_file(&path);
        return 1;
    };
    let before = doc.map.len();
    doc.map
        .retain(|lib, root| validate_ext_env(lib, root).is_ok());
    let removed = before - doc.map.len();
    if removed > 0 {
        if doc.map.is_empty() {
            let _ = std::fs::remove_file(&path);
        } else if let Ok(text) = serde_json::to_string_pretty(&doc) {
            let _ = std::fs::write(&path, text);
        }
    }
    removed
}

/// 校验结果：root 为最终生效路径（自动修正后可能与用户输入不同）
#[derive(Debug, Clone)]
pub struct ValidatedEnv {
    pub root: PathBuf,
    /// 用户填的路径没直接通过、向下探测一层成功时为 Some("build")
    pub corrected: Option<String>,
}

/// 严格校验扩展环境路径。
/// - OpenCV：必须有 include/opencv2 与 x64/mingw/lib；发现 x64/vc16 直接报 MSVC_VERSION_DETECTED；
///   用户填了上级目录（如 C:\opencv）时自动向下探测一层子目录（如 build）。
/// - FFmpeg：必须有 include/libavcodec 与 lib。
pub fn validate_ext_env(lib: &str, root: &str) -> Result<ValidatedEnv, AppError> {
    // 历史脏数据可能把「一整条链接参数」写进 envs.json（如 "-lbz2" 或 "xxx.lib"），
    // 这类值必须在入口处直接拒绝，不能让它参与后续编译参数拼装。
    let probe = root.trim().to_ascii_lowercase();
    if probe.starts_with('-')
        || probe.contains(" -l")
        || probe.contains(".lib")
        || probe.contains("bz2")
        || probe.contains("licenses")
    {
        return Err(AppError::new("EXT_ENV_INVALID", "配置里含非法链接参数"));
    }
    let p = PathBuf::from(root.trim());
    if !p.is_absolute() {
        return Err(AppError::new("EXT_ENV_INVALID", "路径必须是绝对路径"));
    }
    let p = dunce::canonicalize(&p)
        .map_err(|_| AppError::new("EXT_ENV_INVALID", "路径不存在，请检查是否填错"))?;

    // 直接校验；失败则向下探测一层（OpenCV 官方包常见嵌套 build/）
    if let Err(e) = check_layout(lib, &p) {
        if lib == "opencv" && e.code != "MSVC_VERSION_DETECTED" {
            if let Ok(rd) = std::fs::read_dir(&p) {
                for entry in rd.flatten() {
                    let sub = entry.path();
                    if !sub.is_dir() {
                        continue;
                    }
                    if check_layout(lib, &sub).is_ok() {
                        return Ok(ValidatedEnv {
                            root: sub.clone(),
                            corrected: sub
                                .file_name()
                                .map(|n| n.to_string_lossy().to_string()),
                        });
                    }
                }
            }
        }
        return Err(e);
    }
    Ok(ValidatedEnv {
        root: p,
        corrected: None,
    })
}

/// 校验单一路径的目录布局（不做容错探测）
fn check_layout(lib: &str, p: &Path) -> Result<(), AppError> {
    match lib {
        "opencv" => {
            if !p.join("include").join("opencv2").is_dir() {
                return Err(AppError::new(
                    "EXT_ENV_INVALID",
                    "该目录缺少 include\\opencv2，不像是 OpenCV 开发包",
                ));
            }
            if p.join("x64").join("vc16").is_dir() || p.join("x64").join("vc15").is_dir() {
                return Err(AppError::new(
                    "MSVC_VERSION_DETECTED",
                    "检测到 MSVC 版 OpenCV（x64\\vc16）：MinGW 无法链接，请下载 MinGW 预编译包（含 x64\\mingw\\lib）后重新配置",
                ));
            }
            if !p.join("x64").join("mingw").join("lib").is_dir() {
                return Err(AppError::new(
                    "EXT_ENV_INVALID",
                    "该目录缺少 x64\\mingw\\lib，请确认下载的是 MinGW 版 OpenCV",
                ));
            }
            Ok(())
        }
        "ffmpeg" => {
            if !p.join("include").join("libavcodec").is_dir() {
                return Err(AppError::new(
                    "EXT_ENV_INVALID",
                    "该目录缺少 include\\libavcodec，请下载 FFmpeg shared 开发包（含 include 与 lib）",
                ));
            }
            if !p.join("lib").is_dir() {
                return Err(AppError::new(
                    "EXT_ENV_INVALID",
                    "该目录缺少 lib（导入库 .dll.a），shared 开发包才有",
                ));
            }
            Ok(())
        }
        _ => Err(AppError::new(
            "EXT_ENV_INVALID",
            format!("未知的扩展环境：{lib}"),
        )),
    }
}

/// 源码嗅探：返回源码引用的扩展库 id 列表（去重、按 LIB_SPECS 顺序）。
/// 行首 #include <opencv2/...> 或 <libavcodec/...> 等即命中；只读每文件前 2 MiB。
pub fn detect_ext_libs(sources: &[PathBuf]) -> Vec<&'static str> {
    const MAX_SCAN: usize = 2 * 1024 * 1024;
    let mut found: Vec<&'static str> = Vec::new();
    for path in sources {
        let Ok(raw) = std::fs::read_to_string(path) else {
            continue;
        };
        let text: &str = if raw.len() > MAX_SCAN {
            raw.get(..MAX_SCAN).unwrap_or(&raw)
        } else {
            &raw
        };
        for line in text.lines() {
            let t = line.trim_start();
            if !t.starts_with("#include") {
                continue;
            }
            if t.contains("<opencv2/") && !found.contains(&"opencv") {
                found.push("opencv");
            }
            if (t.contains("<libavcodec/")
                || t.contains("<libavformat/")
                || t.contains("<libavutil/")
                || t.contains("<libswscale/"))
                && !found.contains(&"ffmpeg")
            {
                found.push("ffmpeg");
            }
        }
    }
    found
}

/// g++ 的 OpenCV 编译参数：-I include + -L x64/mingw/lib + 按目录内实际 .dll.a 提取 -l 名。
pub fn opencv_compile_args(root: &Path) -> Vec<String> {
    let inc = root.join("include");
    let lib = root.join("x64").join("mingw").join("lib");
    let mut args = vec![
        "-I".to_string(),
        dunce::simplified(&inc).to_string_lossy().to_string(),
        "-L".to_string(),
        dunce::simplified(&lib).to_string_lossy().to_string(),
    ];
    for l in lib_import_names(&lib) {
        args.push(format!("-l{l}"));
    }
    args
}

/// g++ 的 FFmpeg 编译参数：-I include + -L lib + 按目录内实际 .dll.a 提取 -l 名。
pub fn ffmpeg_compile_args(root: &Path) -> Vec<String> {
    let inc = root.join("include");
    let lib = root.join("lib");
    let mut args = vec![
        "-I".to_string(),
        dunce::simplified(&inc).to_string_lossy().to_string(),
        "-L".to_string(),
        dunce::simplified(&lib).to_string_lossy().to_string(),
    ];
    for l in lib_import_names(&lib) {
        args.push(format!("-l{l}"));
    }
    args
}

/// 导入库名白名单：与 cpp17 的 `is_clean_lib_name` 同规则。
/// OpenCV / FFmpeg 的 lib 目录里可能混入 `libbz2.dll.a`、`libCOPYING.dll.a`
/// 这类与主库无关甚至纯许可证的文件，绝不能变成 `-lbz2` 之类的链接参数。
fn is_clean_import_name(name: &str) -> bool {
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

/// 从 lib 目录提取导入库名：libopencv_world4100.dll.a → opencv_world4100；libavformat.dll.a → avformat。
/// 去重并排序保证构建可复现；许可证 / bz2 等非主库名字直接丢弃。
fn lib_import_names(lib_dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(lib_dir) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let Some(stem) = name.strip_suffix(".dll.a") else {
                continue;
            };
            let stem = stem.strip_prefix("lib").unwrap_or(stem);
            if is_clean_import_name(stem) && !names_contains(&names, stem) {
                names.push(stem.to_string());
            }
        }
    }
    names.sort();
    names
}

fn names_contains(names: &[String], s: &str) -> bool {
    names.iter().any(|n| n == s)
}

// ---------- Tauri 命令 ----------

/// 前端引导卡片条目
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtEnvInfo {
    pub id: String,
    pub name: String,
    pub hint: String,
    pub url: String,
    pub url_label: String,
    pub configured: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root: Option<String>,
}

/// get_ext_envs() -> ExtEnvInfo[]：引导中心列表（Qt 由 get_qt_env 单独提供）
#[tauri::command]
pub async fn get_ext_envs() -> Result<Vec<ExtEnvInfo>, AppError> {
    let saved = load_ext_envs();
    let mut out = Vec::new();
    for spec in LIB_SPECS {
        let valid = saved
            .map
            .get(spec.id)
            .and_then(|r| validate_ext_env(spec.id, r).ok());
        out.push(ExtEnvInfo {
            id: spec.id.to_string(),
            name: spec.name.to_string(),
            hint: spec.hint.to_string(),
            url: spec.url.to_string(),
            url_label: spec.url_label.to_string(),
            configured: valid.is_some(),
            root: valid.map(|v| v.root.to_string_lossy().to_string()),
        });
    }
    Ok(out)
}

/// save_ext_env({ lib, root }) -> { root, corrected? }：严格校验后落盘。
/// 自动修正路径时 corrected 为实际生效的子目录名，前端据此提示用户。
#[tauri::command]
pub async fn save_ext_env(lib: String, root: String) -> Result<serde_json::Value, AppError> {
    let v = validate_ext_env(&lib, &root)?;
    let mut envs = load_ext_envs();
    let final_root = v.root.to_string_lossy().to_string();
    envs.map.insert(lib, final_root.clone());
    let body = serde_json::to_string_pretty(&envs)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(envs_path(), body)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(serde_json::json!({
        "root": final_root,
        "corrected": v.corrected,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("webtoexe-extenv-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_opencv_layout(base: &Path) {
        std::fs::create_dir_all(base.join("include").join("opencv2")).unwrap();
        let lib = base.join("x64").join("mingw").join("lib");
        std::fs::create_dir_all(&lib).unwrap();
        std::fs::write(lib.join("libopencv_world4100.dll.a"), b"").unwrap();
    }

    #[test]
    fn polluted_values_are_rejected() {
        for raw in [
            "-lbz2",
            "D:/sdk -lbz2",
            "C:/mingw/licenses/mingw-w64/direct-x-COPYING.lib",
            "C:/mingw64/licenses",
        ] {
            let e = validate_ext_env("ffmpeg", raw).unwrap_err();
            assert_eq!(e.code, "EXT_ENV_INVALID", "raw={raw}");
        }
    }

    #[test]
    fn opencv_layout_ok() {
        let dir = tmp_dir("ok");
        make_opencv_layout(&dir);
        let v = validate_ext_env("opencv", dir.to_str().unwrap()).unwrap();
        assert!(v.corrected.is_none());
        // 编译参数应从实际 .dll.a 提取库名
        let args = opencv_compile_args(&v.root);
        assert!(args.iter().any(|a| a == "-lopencv_world4100"));
        assert!(args.iter().any(|a| a == "-I"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn lib_import_names_drops_bz2_and_license_files() {
        let dir = tmp_dir("cleanlibs");
        for name in [
            "libopencv_world4100.dll.a",
            "libbz2.dll.a",
            "libCOPYING.dll.a",
            "libavformat.dll.a",
        ] {
            std::fs::write(dir.join(name), b"// fake").unwrap();
        }
        // bz2（libbz2.dll.a 误扫）与许可证伪库必须被过滤，主库名保留
        assert_eq!(
            lib_import_names(&dir),
            vec!["avformat".to_string(), "opencv_world4100".to_string()]
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn opencv_msvc_rejected() {
        let dir = tmp_dir("msvc");
        make_opencv_layout(&dir);
        std::fs::create_dir_all(dir.join("x64").join("vc16")).unwrap();
        let e = validate_ext_env("opencv", dir.to_str().unwrap()).unwrap_err();
        assert_eq!(e.code, "MSVC_VERSION_DETECTED");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn opencv_parent_dir_auto_corrected() {
        let dir = tmp_dir("probe");
        let nested = dir.join("build");
        make_opencv_layout(&nested);
        // 用户填了上级目录：应自动探测到 build/
        let v = validate_ext_env("opencv", dir.to_str().unwrap()).unwrap();
        assert_eq!(v.corrected.as_deref(), Some("build"));
        assert!(v.root.ends_with("build"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn ffmpeg_layout_and_detection() {
        let dir = tmp_dir("ffmpeg");
        std::fs::create_dir_all(dir.join("include").join("libavcodec")).unwrap();
        let lib = dir.join("lib");
        std::fs::create_dir_all(&lib).unwrap();
        std::fs::write(lib.join("libavformat.dll.a"), b"").unwrap();
        std::fs::write(lib.join("libavcodec.dll.a"), b"").unwrap();
        let v = validate_ext_env("ffmpeg", dir.to_str().unwrap()).unwrap();
        let args = ffmpeg_compile_args(&v.root);
        assert!(args.iter().any(|a| a == "-lavcodec"));
        assert!(args.iter().any(|a| a == "-lavformat"));
        std::fs::remove_dir_all(&dir).ok();

        // 嗅探：#include <libavformat/avformat.h> → ffmpeg
        let src_dir = tmp_dir("ffsrc");
        let f = src_dir.join("main.cpp");
        std::fs::write(&f, "#include <libavformat/avformat.h>\nint main(){return 0;}").unwrap();
        assert_eq!(detect_ext_libs(&[f.clone()]), vec!["ffmpeg"]);
        std::fs::write(&f, "#include <opencv2/core.hpp>\n#include <libavutil/avutil.h>").unwrap();
        let libs = detect_ext_libs(&[f]);
        assert!(libs.contains(&"opencv") && libs.contains(&"ffmpeg"));
        std::fs::remove_dir_all(&src_dir).ok();
    }

    #[test]
    fn invalid_paths_rejected() {
        assert!(validate_ext_env("opencv", "C:\\not-exist-xyz-abc").is_err());
        assert!(validate_ext_env("ffmpeg", "relative\\path").is_err());
        assert!(validate_ext_env("unknown", "C:\\").is_err());
    }
}
