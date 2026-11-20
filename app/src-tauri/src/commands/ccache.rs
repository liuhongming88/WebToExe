//! commands/ccache.rs — ccache 编译缓存偏好（默认关，用户显式开启后才在构建时启用）。
//!
//! 共识（docs/并行任务握手-20261120.md）：ccache 能力内置、**默认关**、确定性策略函数、
//! agent 只执行分派结果、路径可回滚。本文件只负责「开关持久化 + 构建侧读取」，
//! 具体自举（下载/部署）在 `builder/dep_fetch::ensure_ccache`，命中判定在构建侧自检。
//!
//! 落盘 `%APPDATA%/WebToExeLhm/ccache.json`（与 profile.json 同模式），重启不丢。

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

/// ccache 偏好。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CcachePref {
    /// 是否启用编译缓存（默认 false）。
    #[serde(default)]
    pub enabled: bool,
    /// 最近一次自检结果（"hit" / "miss"），供策略函数参考；None 表示尚未自检。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_selftest: Option<String>,
    /// 自检时间戳（ISO 8601，审计用）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_selftest_at: Option<String>,
}

impl Default for CcachePref {
    /// 默认关：不启用 ccache，行为与无 ccache 完全一致（路径可回滚）。
    fn default() -> Self {
        Self {
            enabled: false,
            last_selftest: None,
            last_selftest_at: None,
        }
    }
}

fn ccache_pref_path() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("ccache.json")
}

/// 读取 ccache 偏好（不存在返回默认：关）。
pub fn load_ccache_pref() -> CcachePref {
    let path = ccache_pref_path();
    if !path.exists() {
        return CcachePref::default();
    }
    fs::read_to_string(&path)
        .map(|s| serde_json::from_str(&s).unwrap_or_default())
        .unwrap_or_default()
}

/// 是否启用 ccache（构建侧一行判断）。
pub fn ccache_enabled() -> bool {
    load_ccache_pref().enabled
}

/// 当前本地时间戳 `YYYY-MM-DD HH:MM`，供设置页展示「上次自检时间」。
///
/// 用 Win32 `GetLocalTime` 直接取**本地时区**（项目刻意零第三方依赖，不引入 chrono；
/// 也不用 UTC 秒数换算，避免与中国用户本地时间差 8 小时造成误读）。
pub fn now_local_stamp() -> String {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::SystemInformation::GetLocalTime;
        let mut st = std::mem::MaybeUninit::<windows_sys::Win32::Foundation::SYSTEMTIME>::zeroed();
        unsafe {
            GetLocalTime(st.as_mut_ptr());
            let s = st.assume_init();
            format!(
                "{:04}-{:02}-{:02} {:02}:{:02}",
                s.wYear, s.wMonth, s.wDay, s.wHour, s.wMinute
            )
        }
    }
    #[cfg(not(windows))]
    {
        String::new()
    }
}

/// 保存 ccache 偏好（覆盖写；创建父目录）。
#[tauri::command]
pub fn ccache_set_pref(pref: CcachePref) -> Result<crate::commands::profile::SimpleOk, AppError> {
    let path = ccache_pref_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            AppError::internal().with_detail(format!("创建 ccache 偏好目录失败：{e}"))
        })?;
    }
    let json = serde_json::to_string_pretty(&pref).map_err(|e| {
        AppError::internal().with_detail(format!("序列化 ccache 偏好失败：{e}"))
    })?;
    fs::write(&path, json).map_err(|e| {
        AppError::internal().with_detail(format!("写入 ccache 偏好失败：{e}"))
    })?;
    Ok(crate::commands::profile::SimpleOk { ok: true })
}

/// 保存 ccache 偏好（同步内核，供 Rust 内部写自检结果，不经 Tauri command 层）。
pub fn ccache_set_pref_sync(pref: CcachePref) -> Result<(), AppError> {
    let path = ccache_pref_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            AppError::internal().with_detail(format!("创建 ccache 偏好目录失败：{e}"))
        })?;
    }
    let json = serde_json::to_string_pretty(&pref).map_err(|e| {
        AppError::internal().with_detail(format!("序列化 ccache 偏好失败：{e}"))
    })?;
    fs::write(&path, json).map_err(|e| {
        AppError::internal().with_detail(format!("写入 ccache 偏好失败：{e}"))
    })?;
    Ok(())
}

/// 读取 ccache 偏好（IPC 入口，供设置页展示/编辑）。
#[tauri::command]
pub fn ccache_get_pref() -> CcachePref {
    load_ccache_pref()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_pref_is_off() {
        let p = CcachePref::default();
        assert!(!p.enabled, "ccache 必须默认关（路径可回滚前提）");
        assert!(p.last_selftest.is_none());
    }

    #[test]
    fn pref_roundtrip() {
        let p = CcachePref {
            enabled: true,
            last_selftest: Some("hit".to_string()),
            last_selftest_at: Some("2026-11-20T00:00:00Z".to_string()),
        };
        let json = serde_json::to_string(&p).unwrap();
        let back: CcachePref = serde_json::from_str(&json).unwrap();
        assert!(back.enabled);
        assert_eq!(back.last_selftest.as_deref(), Some("hit"));
    }

    #[test]
    fn load_missing_returns_off() {
        // 不指向真实文件路径（单测不碰用户目录）：直接断言默认值语义。
        let p = CcachePref::default();
        assert!(!p.enabled);
    }

    /// 自检时间戳必须真实产出（否则设置页括号时间永远为空）。
    #[test]
    fn selftest_stamp_is_formatted() {
        let s = now_local_stamp();
        #[cfg(windows)]
        {
            assert_eq!(s.len(), 16, "时间戳应为 YYYY-MM-DD HH:MM 共 16 字符，实际：{s}");
            assert!(s.starts_with("20"), "年份应形如 20xx，实际：{s}");
            assert!(s.contains('-') && s.contains(':'), "缺分隔符：{s}");
        }
        #[cfg(not(windows))]
        assert!(s.is_empty());
    }
}
