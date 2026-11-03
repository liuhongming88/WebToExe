//! 工具链管理层：manifest 解析、下载、SHA-256 校验、7z 解压、挂载。

pub mod manager;
pub mod manifest;

pub use manager::{ToolchainManager, ToolchainState, ToolchainStatus};
pub use manifest::Manifest;
