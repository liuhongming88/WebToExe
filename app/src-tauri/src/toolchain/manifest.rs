//! 工具链 manifest 解析与校验（8 条规则）。

use crate::error::AppError;
use serde::Deserialize;
use std::collections::HashMap;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub schema_version: u32,
    pub updated_at: String,
    pub toolchains: HashMap<String, ToolchainSpec>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolchainSpec {
    pub id: String,
    pub display_name: String,
    pub version: String,
    pub platform: String,
    pub min_app_version: String,
    pub download_url: String,
    /// 降级备用地址（首选源不可用时按顺序尝试，可缺省）
    #[serde(default)]
    pub fallback_urls: Vec<String>,
    pub sha256: String,
    pub size_bytes: u64,
    pub archive_type: String,
    pub install_dir: String,
    pub executables: Executables,
    pub required_files: Vec<String>,
    #[serde(default)]
    pub env: EnvSpec,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Executables {
    pub gpp: String,
    pub gcc: String,
    pub ar: String,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EnvSpec {
    #[serde(default)]
    pub path_prepend: Vec<String>,
}

impl Manifest {
    /// 从内嵌资源读取内置清单。
    pub fn builtin() -> Result<Self, AppError> {
        let raw = include_str!(concat!(env!("OUT_DIR"), "/toolchain-manifest.json"));
        Self::parse(raw)
    }

    pub fn parse(raw: &str) -> Result<Self, AppError> {
        let m: Manifest = serde_json::from_str(raw).map_err(|_| AppError::manifest_invalid())?;
        m.validate()?;
        Ok(m)
    }

    fn validate(&self) -> Result<(), AppError> {
        if self.schema_version != 1 {
            return Err(AppError::manifest_invalid().with_detail("schemaVersion 不受支持"));
        }
        for (_, tc) in &self.toolchains {
            // 4. downloadUrl 必须 HTTPS
            if !tc.download_url.starts_with("https://") {
                return Err(AppError::manifest_invalid()
                    .with_detail(format!("[{}] downloadUrl 必须为 HTTPS", tc.id)));
            }
            // 5. sha256 非空且 64 位
            if tc.sha256.len() != 64 {
                return Err(AppError::manifest_invalid()
                    .with_detail(format!("[{}] sha256 必须为 64 位十六进制", tc.id)));
            }
            // 6. installDir 必须相对路径，禁止 ..
            if tc.install_dir.starts_with('/')
                || tc.install_dir.starts_with('\\')
                || tc.install_dir.contains("..")
            {
                return Err(AppError::manifest_invalid()
                    .with_detail(format!("[{}] installDir 必须为相对路径且禁止 ..", tc.id)));
            }
            // 8. executables 路径必须在 installDir 内
            for exe in [&tc.executables.gpp, &tc.executables.gcc, &tc.executables.ar] {
                if exe.starts_with('/') || exe.starts_with('\\') || exe.contains("..") {
                    return Err(AppError::manifest_invalid()
                        .with_detail(format!("[{}] 可执行文件路径越界", tc.id)));
                }
            }
            if tc.archive_type != "7z" {
                return Err(AppError::manifest_invalid()
                    .with_detail(format!("[{}] 暂只支持 7z 归档", tc.id)));
            }
        }
        Ok(())
    }
}
