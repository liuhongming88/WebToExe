//! 工具链管理层：manifest 解析、下载、SHA-256 校验、7z/zip 解压、挂载。

pub mod manager;
pub mod manifest;

pub use manager::{ToolchainManager, ToolchainState, ToolchainStatus};
pub use manifest::Manifest;

/// 静默确保某运行时（node/python/git）就绪并返回其主 bin 绝对路径。
/// 已就绪直接解析；否则自动下载安装（无感），供构建流水线 / 触发点调用。
/// 注意：不经 state.installs 去重，适用于一次性单点调用（构建、一键获取模型）。
pub async fn ensure_and_bin(id: &str, app: &tauri::AppHandle) -> Result<std::path::PathBuf, crate::error::AppError> {
    let manifest = Manifest::builtin()?;
    let mgr = ToolchainManager::new();
    let st = mgr.status(id, &manifest);
    if st.state != ToolchainState::Ready {
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        mgr.install(id, &manifest, cancel, app).await?;
    }
    mgr.runtime_bin_path(id, &manifest)
}

/// 热路径查询：托管 Node 已安装则返回其 node.exe 绝对路径，否则 None（调用方回退系统 PATH node）。
/// 只查内部安装记录 + 文件存在性，零子进程开销，供插件 spawn 使用。
pub fn preferred_node() -> Option<std::path::PathBuf> {
    let manifest = Manifest::builtin().ok()?;
    ToolchainManager::new().managed_bin_if_installed("node", &manifest)
}
