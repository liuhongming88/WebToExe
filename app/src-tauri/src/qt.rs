//! Qt 环境引导与构建支持。
//!
//! 机制：依赖嗅探（源码出现 `#include <Q...>`）→ 未配置环境则中断并报 MISSING_QT_ENV
//! → 前端弹窗引导用户填入 Qt MinGW 路径（存 %APPDATA%/WebToExeLhm/qt_env.json）
//! → 编译时自动追加 -I/-L/-l 参数 → 成功后调 windeployqt 打包 DLL。

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Qt 环境配置（qt_env.json）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QtEnv {
    /// Qt MinGW 工具链根目录，如 C:\Qt\6.5.0\mingw_64
    pub qt_root: String,
}

fn qt_env_path() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("qt_env.json")
}

/// 校验 Qt 根目录：必须同时存在 bin/windeployqt.exe 与 include/QtCore。
/// 返回规范化后的路径（dunce 简化，去掉 \\?\ 前缀）。
pub fn validate_qt_root(root: &str) -> Result<PathBuf, AppError> {
    let p = PathBuf::from(root.trim());
    if !p.is_absolute() {
        return Err(AppError::new("QT_PATH_INVALID", "Qt 路径必须是绝对路径"));
    }
    let p = dunce::canonicalize(&p)
        .map_err(|_| AppError::new("QT_PATH_INVALID", "Qt 路径不存在，请检查是否填错"))?;
    if !p.join("bin").join("windeployqt.exe").is_file() {
        return Err(AppError::new(
            "QT_PATH_INVALID",
            "该目录下没有 bin/windeployqt.exe，请填 Qt 的 MinGW 工具链目录（如 C:\\Qt\\6.5.0\\mingw_64）",
        ));
    }
    if !p.join("include").join("QtCore").is_dir() {
        return Err(AppError::new(
            "QT_PATH_INVALID",
            "该目录缺少 include/QtCore，不像是 Qt 的 MinGW 工具链目录",
        ));
    }
    Ok(p)
}

/// 读取已保存的 Qt 环境（未配置 / 文件损坏 / 路径失效都返回 None）
pub fn load_qt_env() -> Option<PathBuf> {
    let body = std::fs::read_to_string(qt_env_path()).ok()?;
    let env: QtEnv = serde_json::from_str(&body).ok()?;
    validate_qt_root(&env.qt_root).ok()
}

/// 依赖嗅探：源码含 Qt 头文件引用（#include <QApplication> / <QtWidgets/...> 等）即判定为 Qt 工程。
/// 只读每个文件前 2 MiB，避免异常大文件拖慢构建。
pub fn detect_qt(sources: &[PathBuf]) -> bool {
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
        for line in text.lines() {
            let t = line.trim_start();
            if t.starts_with("#include <Q") || t.starts_with("#include< Q") || t.starts_with("#include<Q") {
                return true;
            }
        }
    }
    false
}

/// g++ 的 Qt 编译参数（Include / Lib / 链接库）。Qt MinGW 是动态库，
/// 不能与全局 -static 共存（调用方负责跳过 -static）。
pub fn qt_compile_args(qt_root: &Path) -> Vec<String> {
    let inc = qt_root.join("include");
    let lib = qt_root.join("lib");
    let mut args = vec![
        "-I".to_string(),
        dunce::simplified(&inc).to_string_lossy().to_string(),
        "-I".to_string(),
        dunce::simplified(&inc.join("QtCore")).to_string_lossy().to_string(),
        "-I".to_string(),
        dunce::simplified(&inc.join("QtGui")).to_string_lossy().to_string(),
        "-I".to_string(),
        dunce::simplified(&inc.join("QtWidgets")).to_string_lossy().to_string(),
        "-L".to_string(),
        dunce::simplified(&lib).to_string_lossy().to_string(),
    ];
    // 链接顺序：被依赖的库放后面（Widgets → Gui → Core）
    for l in ["-lQt6Widgets", "-lQt6Gui", "-lQt6Core"] {
        args.push(l.to_string());
    }
    args
}

/// get_qt_env() -> { qtRoot } | null
#[tauri::command]
pub async fn get_qt_env() -> Result<Option<QtEnv>, AppError> {
    Ok(load_qt_env().map(|p| QtEnv {
        qt_root: p.to_string_lossy().to_string(),
    }))
}

/// save_qt_env({ qtRoot }) -> { ok }：校验通过才落盘，供后续构建复用。
#[tauri::command]
pub async fn save_qt_env(qt_root: String) -> Result<QtEnv, AppError> {
    let p = validate_qt_root(&qt_root)?;
    let env = QtEnv {
        qt_root: p.to_string_lossy().to_string(),
    };
    let body = serde_json::to_string_pretty(&env)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(qt_env_path(), body)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(env)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detect_qt_headers() {
        let dir = std::env::temp_dir().join(format!("webtoexe-qt-{}", std::process::id()));
        let src = dir.join("src");
        std::fs::create_dir_all(&src).unwrap();
        let qt_file = src.join("main.cpp");
        let plain_file = src.join("plain.cpp");
        std::fs::write(&qt_file, "#include <QApplication>\nint main(){return 0;}").unwrap();
        std::fs::write(&plain_file, "#include <iostream>\nint main(){return 0;}").unwrap();

        assert!(detect_qt(&[qt_file.clone()]));
        assert!(!detect_qt(&[plain_file.clone()]));
        assert!(detect_qt(&[plain_file.clone(), qt_file.clone()]));
        // 注释 / 字符串里的 Q 开头不算（必须行首 #include）
        std::fs::write(&plain_file, "// #include <QApplication>\nconst char* s = \"<QWidget>\";").unwrap();
        assert!(!detect_qt(&[plain_file]));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn invalid_qt_root_rejected() {
        assert!(validate_qt_root("C:\\not-exist-qt-xyz").is_err());
        assert!(validate_qt_root("relative\\path").is_err());
    }
}
