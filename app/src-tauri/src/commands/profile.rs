//! commands/profile.rs — 用户画像持久化（首次安装 Onboarding 问答 → 针对性环境检测 + 默认推荐）。
//!
//! 画像落盘 `%APPDATA%/WebToExeLhm/profile.json`，重启不丢。
//! 与现有 prefs.json / envs.json 同目录同模式（JSON 文件 + 读写命令）。

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

/// 用户画像（首次安装 Onboarding 问答采集，可选填写，留空跳过的字段用 None）
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserProfile {
    /// 年龄段（"0-9" / "10-17" / "18-30" / "31-60" / "60+"）
    pub age: Option<String>,
    /// 身份（"student" / "developer" / "professional" / "casual"）
    pub role: Option<String>,
    /// 主要用途（"play" / "learn" / "game_dev" / "software_dev" / "coding"）
    pub usage: Option<String>,
    /// 平台偏好（"web" / "desktop" / "mobile"）
    pub platform: Option<String>,
    /// 采集时间（ISO 8601，供审计）
    pub created_at: Option<String>,
    /// 是否已完成画像（区分「默认值」与「用户主动填写」）
    pub done: bool,
}

fn profile_path() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("profile.json")
}

/// 读取用户画像（不存在返回空画像，不报错——首次安装还没填）
#[tauri::command]
pub async fn profile_load() -> Result<UserProfile, AppError> {
    let path = profile_path();
    if !path.exists() {
        return Ok(UserProfile::default());
    }
    let content = fs::read_to_string(&path).map_err(|e| {
        AppError::internal().with_detail(format!("读取 profile.json 失败：{e}"))
    })?;
    let profile = serde_json::from_str(&content).map_err(|e| {
        AppError::internal().with_detail(format!("解析 profile.json 失败：{e}"))
    })?;
    Ok(profile)
}

/// 保存用户画像（覆盖写，文件不存在则创建父目录）
#[tauri::command]
pub async fn profile_save(profile: UserProfile) -> Result<SimpleOk, AppError> {
    let path = profile_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            AppError::internal().with_detail(format!("创建 profile 目录失败：{e}"))
        })?;
    }
    let json = serde_json::to_string_pretty(&profile).map_err(|e| {
        AppError::internal().with_detail(format!("序列化 profile.json 失败：{e}"))
    })?;
    fs::write(&path, json).map_err(|e| {
        AppError::internal().with_detail(format!("写入 profile.json 失败：{e}"))
    })?;
    Ok(SimpleOk { ok: true })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleOk {
    pub ok: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_default_is_empty() {
        let p = UserProfile::default();
        assert!(!p.done);
        assert!(p.age.is_none());
        assert!(p.role.is_none());
        assert!(p.usage.is_none());
        assert!(p.platform.is_none());
    }

    #[test]
    fn profile_roundtrip() {
        let p = UserProfile {
            age: Some("18-30".to_string()),
            role: Some("developer".to_string()),
            usage: Some("coding".to_string()),
            platform: Some("web".to_string()),
            created_at: Some("2026-11-20T00:00:00Z".to_string()),
            done: true,
        };
        let json = serde_json::to_string(&p).unwrap();
        let back: UserProfile = serde_json::from_str(&json).unwrap();
        assert_eq!(back.age, Some("18-30".to_string()));
        assert_eq!(back.role, Some("developer".to_string()));
        assert!(back.done);
    }

    #[test]
    fn profile_partial_roundtrip() {
        let p = UserProfile {
            age: Some("10-17".to_string()),
            role: None,
            usage: Some("learn".to_string()),
            platform: None,
            created_at: None,
            done: true,
        };
        let json = serde_json::to_string(&p).unwrap();
        let back: UserProfile = serde_json::from_str(&json).unwrap();
        assert_eq!(back.age, Some("10-17".to_string()));
        assert!(back.role.is_none());
        assert_eq!(back.usage, Some("learn".to_string()));
    }
}
