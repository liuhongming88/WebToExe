//! 统一错误码体系（后端 -> 前端）。
//!
//! 错误结构固定为 `{ code, message, detail? }`，detail 仅在“查看详情”中展示。

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct AppError {
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl AppError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            detail: None,
        }
    }

    pub fn with_detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into());
        self
    }

    // ---- 常用错误码构造 ----
    pub fn project_not_found() -> Self {
        Self::new("PROJECT_NOT_FOUND", "项目目录不存在，请重新选择")
    }
    pub fn project_no_source() -> Self {
        Self::new("PROJECT_NO_SOURCE", "未在 src/ 下找到 C++ 源文件 (.cpp/.cc)")
    }
    pub fn project_path_invalid() -> Self {
        Self::new("PROJECT_PATH_INVALID", "项目路径不合法（禁止越界）")
    }
    /// 用户尚未选择项目目录（root 为空），与「路径越界/非法」区分开
    pub fn project_not_selected() -> Self {
        Self::new("PROJECT_NOT_SELECTED", "尚未选择项目目录，请先在顶栏点「选择目录」")
    }
    pub fn manifest_invalid() -> Self {
        Self::new("TOOLCHAIN_MANIFEST_INVALID", "工具链配置损坏，请更新软件")
    }
    pub fn download_failed() -> Self {
        Self::new("TOOLCHAIN_DOWNLOAD_FAILED", "下载失败，请检查网络后重试")
    }
    pub fn checksum_mismatch() -> Self {
        Self::new(
            "TOOLCHAIN_CHECKSUM_MISMATCH",
            "工具链哈希校验失败，文件可能损坏或存在安全风险，已自动清理",
        )
    }
    pub fn extract_failed() -> Self {
        Self::new("TOOLCHAIN_EXTRACT_FAILED", "解压失败，请重试")
    }
    pub fn required_file_missing() -> Self {
        Self::new("TOOLCHAIN_REQUIRED_FILE_MISSING", "工具链不完整，请重新安装")
    }
    pub fn spawn_failed() -> Self {
        Self::new("BUILD_SPAWN_FAILED", "编译器启动失败")
    }
    pub fn build_timeout() -> Self {
        Self::new("BUILD_TIMEOUT", "编译超时，已终止")
    }
    pub fn build_canceled() -> Self {
        Self::new("BUILD_CANCELED", "已取消")
    }
    pub fn build_no_output() -> Self {
        Self::new("BUILD_NO_OUTPUT", "编译结束但未找到产物 exe")
    }
    pub fn internal() -> Self {
        Self::new("INTERNAL_ERROR", "内部错误，请查看日志")
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for AppError {}
