//! exe_plugin.rs — 「拖入 exe/快捷方式 → 自动识别路径 → 接入 exe 插件」。
//!
//! 能力闭环：
//!   - 拖入 `.exe` / `.lnk`（快捷方式）到平台窗口 → `exe_plugin_import`：
//!     · `.lnk` 用 COM IShellLink 解析真实目标 exe 路径（Win32，每线程 CoInitialize）。
//!     · 校验存在 + 确为 `.exe`；按路径去重（同路径覆盖，不重复注册）。
//!     · 持久化到 `app_data_root/exe_plugins.json`。
//!   - `exe_plugin_list` / `exe_plugin_delete`：管理（设置面板 / agent 只读列出）。
//!   - 运行复用既有 `open_app`（安全门已有），本模块不新开高危工具。
//!
//! 安全：只读注册表（持久化 JSON）+ 只读路径解析，无写盘/执行；执行走 open_app 安全门。
//! V9.3.1 补齐导入侧零拦截：接入前经 `reject_reason`（复用 plugins.rs `is_blacklisted_exe`）
//! 拦截 cmd/powershell/regedit 等 LOLBins，命中即拒绝并返回 `EXE_PLUGIN_BLACKLISTED`。

use crate::commands::plugins::is_blacklisted_exe;
use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// 单条 exe 插件。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExePlugin {
    pub id: String,
    /// 展示名（文件名去 `.exe` 后缀）
    pub name: String,
    /// 真实可执行文件绝对路径（.lnk 已解析）
    pub path: String,
    /// 来源：拖入的原始路径（.lnk 时为快捷方式路径；.exe 时同 path）
    pub source: String,
    /// 版本信息（预留：当前读不到则空，后续可补 GetFileVersionInfo）
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub publisher: String,
    /// 接入时间（unix 秒）
    pub added_at: u64,
}

fn plugins_file() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("exe_plugins.json")
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn load_plugins() -> Vec<ExePlugin> {
    let Ok(raw) = std::fs::read_to_string(plugins_file()) else {
        return Vec::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_plugins(plugins: &[ExePlugin]) -> Result<(), AppError> {
    let dir = plugins_file();
    if let Some(parent) = dir.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    let raw = serde_json::to_string_pretty(plugins)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(&dir, raw).map_err(|e| AppError::internal().with_detail(e.to_string()))
}

/// 纯逻辑：判断路径是否 `.exe`（大小写不敏感）。可单测。
pub(crate) fn is_exe_path(p: &str) -> bool {
    let lower = p.to_ascii_lowercase();
    lower.ends_with(".exe") || lower.ends_with(".lnk")
}

/// 归一化绝对路径（保留原始大小写，仅规范化分隔符）。
fn normalize_path(p: &str) -> String {
    std::path::Path::new(p).to_string_lossy().to_string()
}

/// 纯逻辑：可执行文件是否命中系统高危黑名单（LOLBins），返回拒绝原因。
/// 返回 None 表示放行。复用 plugins.rs 的 `is_blacklisted_exe`（同一黑名单，导入侧零拦截补齐）。
/// 只对 `.exe` 文件判定（非 .exe 不误伤；调用点已保证传入的是 .exe/.lnk 解析后的目标）。
/// 可单测。
pub(crate) fn reject_reason(path: &str) -> Option<&'static str> {
    if !path.to_ascii_lowercase().ends_with(".exe") {
        return None;
    }
    let file_name = std::path::Path::new(path)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| path.to_string());
    if is_blacklisted_exe(&file_name) {
        Some("命中系统高危黑名单（命令解释器/脚本宿主/LOLBins），禁止接入")
    } else {
        None
    }
}

/// 解析 `.lnk` 快捷方式 → 真实目标路径（Win32 COM IShellLink；非 Windows / 失败返回 Err）。
#[cfg(windows)]
pub(crate) fn resolve_lnk_target(lnk: &str) -> Result<String, String> {
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
    // 每线程 COM 初始化（Tauri command 跑在 tokio 线程池，线程不固定，不能假设进程级一次）。
    let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    let com_ok = hr.is_ok();
    let result = unsafe { resolve_lnk_com(lnk) };
    if com_ok {
        unsafe { CoUninitialize() };
    }
    result
}

/// COM 实际解析（须已初始化；失败返回 Err）。拆成独立函数避免 IIFE 歧义。
#[cfg(windows)]
unsafe fn resolve_lnk_com(lnk: &str) -> Result<String, String> {
    use windows::core::{Interface, PCWSTR};
    use windows::Win32::System::Com::{
        CoCreateInstance, IPersistFile, CLSCTX_INPROC_SERVER, STGM_READ,
    };
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};

    let sl: IShellLinkW =
        CoCreateInstance::<_, IShellLinkW>(&ShellLink, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| e.to_string())?;
    let pf: IPersistFile = sl.cast().map_err(|e| e.to_string())?;
    let wide: Vec<u16> = lnk.encode_utf16().chain(std::iter::once(0)).collect();
    pf.Load(PCWSTR(wide.as_ptr()), STGM_READ)
        .map_err(|e| e.to_string())?;
    let mut buf = [0u16; 1024];
    sl.GetPath(&mut buf, std::ptr::null_mut(), 0)
        .map_err(|e| e.to_string())?;
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    if len == 0 {
        return Err("快捷方式未指向可执行文件（目标为空）".to_string());
    }
    Ok(String::from_utf16_lossy(&buf[..len]))
}

#[cfg(not(windows))]
pub(crate) fn resolve_lnk_target(_lnk: &str) -> Result<String, String> {
    Err("快捷方式解析仅支持 Windows".to_string())
}

/// exe_plugin_import(raw_path)：拖入路径 → 解析真实 exe → 注册（按路径去重）→ 返回插件。
#[tauri::command]
pub async fn exe_plugin_import(raw_path: String) -> Result<ExePlugin, AppError> {
    let raw = raw_path.trim().to_string();
    if raw.is_empty() {
        return Err(AppError::internal().with_detail("路径为空"));
    }
    let lower = raw.to_ascii_lowercase();
    let real = if lower.ends_with(".lnk") {
        let target = resolve_lnk_target(&raw)
            .map_err(|e| AppError::internal().with_detail(format!("快捷方式解析失败：{e}")))?;
        if !target.to_ascii_lowercase().ends_with(".exe") {
            return Err(AppError::internal()
                .with_detail(format!("快捷方式目标不是 .exe：{target}")));
        }
        target
    } else if lower.ends_with(".exe") {
        raw.clone()
    } else {
        return Err(AppError::internal().with_detail(format!("仅支持 .exe 或 .lnk：{raw}")));
    };

    let path = normalize_path(&real);
    // 安全红线：导入侧拦截高危可执行（cmd/powershell/regedit 等 LOLBins），命中即拒绝。
    if let Some(reason) = reject_reason(&path) {
        return Err(AppError::new(
            "EXE_PLUGIN_BLACKLISTED",
            format!("已拒绝接入：{reason}（{path}）"),
        ));
    }
    let meta = std::fs::metadata(&path)
        .map_err(|e| AppError::internal().with_detail(format!("文件不可访问：{path}（{e}）")))?;
    if !meta.is_file() {
        return Err(AppError::internal().with_detail(format!("不是文件：{path}")));
    }

    let name = std::path::Path::new(&path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            std::path::Path::new(&path)
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "exe".to_string())
        });

    let mut plugins = load_plugins();
    let id = format!(
        "exe_{}",
        // 稳定 id：路径小写哈希前缀（去重/删除同路径插件）
        {
            use std::collections::hash_map::DefaultHasher;
            use std::hash::{Hash, Hasher};
            let mut h = DefaultHasher::new();
            path.to_ascii_lowercase().hash(&mut h);
            format!("{:016x}", h.finish())
        }
    );
    let plugin = ExePlugin {
        id: id.clone(),
        name,
        path: path.clone(),
        source: raw,
        version: String::new(),
        publisher: String::new(),
        added_at: now_secs(),
    };
    plugins.retain(|p| p.id != id);
    plugins.push(plugin.clone());
    save_plugins(&plugins)?;
    Ok(plugin)
}

/// exe_plugin_list()：全部已接入插件（按接入时间倒序）。
#[tauri::command]
pub async fn exe_plugin_list() -> Result<Vec<ExePlugin>, AppError> {
    let mut list = load_plugins();
    list.sort_by(|a, b| b.added_at.cmp(&a.added_at));
    Ok(list)
}

/// exe_plugin_delete(id)：删除一条插件，返回剩余列表。
#[tauri::command]
pub async fn exe_plugin_delete(id: String) -> Result<Vec<ExePlugin>, AppError> {
    let mut list = load_plugins();
    list.retain(|p| p.id != id);
    save_plugins(&list)?;
    list.sort_by(|a, b| b.added_at.cmp(&a.added_at));
    Ok(list)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_exe_path_recognizes_exe_and_lnk_case_insensitive() {
        assert!(is_exe_path("C:\\x\\tool.exe"));
        assert!(is_exe_path("C:\\x\\Tool.EXE"));
        assert!(is_exe_path("C:\\x\\app.lnk"));
        assert!(!is_exe_path("C:\\x\\app.bat"));
        assert!(!is_exe_path("C:\\x\\app"));
        assert!(!is_exe_path("C:\\x\\readme.txt"));
    }

    #[test]
    fn normalize_path_keeps_case() {
        assert_eq!(normalize_path("C:\\Program Files\\Tool\\a.exe"), "C:\\Program Files\\Tool\\a.exe");
    }

    #[test]
    fn reject_reason_blocks_lolbins() {
        // 高危黑名单（LOLBins）必须拒绝
        assert!(reject_reason("C:\\Windows\\System32\\cmd.exe").is_some());
        assert!(reject_reason("C:\\Windows\\System32\\powershell.exe").is_some());
        assert!(reject_reason("C:\\Windows\\System32\\regedit.exe").is_some());
        assert!(reject_reason("C:\\Windows\\System32\\rundll32.exe").is_some());
        assert!(reject_reason("C:\\Windows\\System32\\taskkill.exe").is_some());
        // 大小写不敏感
        assert!(reject_reason("C:\\x\\CMD.EXE").is_some());
        // 只有文件名也命中（不带路径）
        assert!(reject_reason("cmd.exe").is_some());
    }

    #[test]
    fn reject_reason_allows_normal_exe() {
        assert!(reject_reason("C:\\Apps\\MyTool\\mytool.exe").is_none());
        assert!(reject_reason("C:\\Program Files\\Notepad++\\notepad++.exe").is_none());
        assert!(reject_reason("C:\\x\\app.exe").is_none());
        // 非 .exe 扩展名（即使名字像 cmd）不误伤
        assert!(reject_reason("C:\\x\\cmd.txt").is_none());
    }
}
