//! EXE 解析命令：拖拽 / 手动选择文件后由前端调用。

use crate::error::AppError;
use crate::exe_analysis::{self, ExeInfo};

/// 解析目标 EXE：大小、MD5/SHA256、版本信息、依赖 DLL、架构。
#[tauri::command]
pub async fn analyze_exe(file_path: String) -> Result<ExeInfo, AppError> {
    tauri::async_runtime::spawn_blocking(move || exe_analysis::analyze(&file_path))
        .await
        .map_err(|e| AppError::new("EXE_ANALYZE_FAILED", format!("解析任务异常：{e}")))?
}
