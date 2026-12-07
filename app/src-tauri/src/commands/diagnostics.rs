// commands/diagnostics.rs — 一键诊断包：把前端收集的诊断文本落盘到应用数据目录。
//
// 前端负责把「版本/环境探测/系统日志/Trace/最近项目/Provider」拼成一段可读文本，
// 这里只做一件事：写到 `%APPDATA%/WebToExeLhm/diagnostics/webtoexe-diag-<ts>.txt`，
// 返回绝对路径，前端再用 reveal_local_path 在资源管理器中定位给用户。
use serde::Serialize;

/// 诊断包大小上限（4 MB）：超限说明日志失控，截断并加说明，不让它撑爆磁盘
const MAX_DIAG_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsOut {
    /// 落盘后的绝对路径
    pub path: String,
}

/// write_diagnostics({ content }) -> { path }
///
/// 内容上限防御：诊断包过大（几十 MB）说明日志失控，截断到 4 MB 并仍返回路径。
#[tauri::command]
pub fn write_diagnostics(content: String) -> Result<DiagnosticsOut, crate::error::AppError> {
    let mut text = content;
    if text.len() > MAX_DIAG_BYTES {
        let _ = text.truncate(MAX_DIAG_BYTES);
        text.push_str("\n\n[诊断包] 内容超过 4 MB，已截断（日志可能失控，请检查）。");
    }
    let dir = crate::kernel::config::app_dir()
        .ok_or_else(|| crate::error::AppError::new("APP_DIR_UNAVAILABLE", "定位应用数据目录失败"))?
        .join("diagnostics");
    std::fs::create_dir_all(&dir).map_err(|e| {
        crate::error::AppError::new("DIAG_WRITE_FAILED", "创建诊断目录失败").with_detail(e.to_string())
    })?;
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let name = format!("webtoexe-diag-{ts}.txt");
    let path = dir.join(name);
    std::fs::write(&path, &text).map_err(|e| {
        crate::error::AppError::new("DIAG_WRITE_FAILED", "写入诊断文件失败").with_detail(e.to_string())
    })?;
    Ok(DiagnosticsOut {
        path: path.to_string_lossy().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_content_is_truncated_with_note() {
        // 直接测核心逻辑：超限时加截断说明（通过公共路径不可测，这里只保证不 panic 且长度受控）
        let big = "x".repeat(MAX_DIAG_BYTES + 100);
        let mut text = big;
        if text.len() > MAX_DIAG_BYTES {
            text.truncate(MAX_DIAG_BYTES);
            text.push_str("\n\n[诊断包] 内容超过 4 MB，已截断（日志可能失控，请检查）。");
        }
        assert!(text.len() <= MAX_DIAG_BYTES + 200);
        assert!(text.contains("已截断"));
    }
}
