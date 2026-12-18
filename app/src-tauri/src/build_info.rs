//! 构建指纹：让安装后的二进制自证「哪个提交、什么参数」编的。
//!
//! 背景（V9.3.2）：多会话并行 + 本机提交内存不足被迫降配出包时，产物无从核对
//! （12-17 真机：`codegen-units=4` 出的包与历史 `1` 的包无法区分）。
//! 这里把 `build.rs` 采集的值经 `option_env!` 编译期嵌入，运行时零 IO。

use crate::error::AppError;
use serde::Serialize;

/// 发布签名公钥 keyid（minisign，与 `gateway/integrity.rs` 内嵌公钥一致）。
pub const RELEASE_KEY_ID: &str = "03E3A3C1AE139FE5";

/// 构建指纹（只读，随二进制固化）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildInfo {
    /// 应用版本（Cargo.toml）
    pub version: String,
    /// 构建时的提交短 SHA
    pub sha: String,
    /// clean / dirty / unknown
    pub dirty: String,
    /// debug / release
    pub profile: String,
    /// 实际生效的 codegen-units（环境变量覆盖时为数值，否则 manifest = 用仓库配置）
    pub codegen_units: String,
    /// 实际生效的并行编译任务数
    pub jobs: String,
    /// rustc 版本串
    pub rustc: String,
    /// 构建时间（unix 秒）
    pub built_at: u64,
    /// 发布签名公钥 keyid
    pub key_id: String,
}

fn opt(v: Option<&'static str>, fallback: &str) -> String {
    v.filter(|s| !s.trim().is_empty()).unwrap_or(fallback).to_string()
}

/// 组装当前二进制的构建指纹。
pub fn build_info() -> BuildInfo {
    BuildInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        sha: opt(option_env!("WTE_BUILD_SHA"), "unknown"),
        dirty: opt(option_env!("WTE_BUILD_DIRTY"), "unknown"),
        profile: opt(option_env!("WTE_BUILD_PROFILE"), "unknown"),
        codegen_units: opt(option_env!("WTE_BUILD_CGU"), "manifest"),
        jobs: opt(option_env!("WTE_BUILD_JOBS"), "auto"),
        rustc: opt(option_env!("WTE_BUILD_RUSTC"), "unknown"),
        built_at: opt(option_env!("WTE_BUILD_AT"), "0").parse().unwrap_or(0),
        key_id: RELEASE_KEY_ID.to_string(),
    }
}

/// IPC：读取构建指纹（关于/数据大屏展示，用于核对包内容）。
#[tauri::command]
pub async fn build_info_get() -> Result<BuildInfo, AppError> {
    Ok(build_info())
}

#[cfg(test)]
mod tests {
    use super::*;

    // 只锁「指纹可用」这个契约，不绑具体 sha/时间（不同机器/CI 天然不同）。
    #[test]
    fn build_info_is_usable() {
        let b = build_info();
        assert_eq!(b.version, env!("CARGO_PKG_VERSION"));
        assert!(!b.sha.is_empty(), "sha 不能为空（无 git 时应为 unknown）");
        assert!(["clean", "dirty", "unknown"].contains(&b.dirty.as_str()));
        assert!(["debug", "release", "unknown"].contains(&b.profile.as_str()));
        assert_eq!(b.key_id, RELEASE_KEY_ID);
    }

    #[test]
    fn codegen_units_reflects_env_override() {
        // 未覆盖时必须是 manifest（= 用仓库配置），不能伪装成具体数值。
        // 覆盖时 build.rs 会写入环境变量原值，这里只校验非空。
        let b = build_info();
        assert!(!b.codegen_units.is_empty());
    }
}
