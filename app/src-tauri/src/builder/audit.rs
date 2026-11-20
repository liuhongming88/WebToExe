//! g++ 构建审计落盘 + 退出码归因（对标 TRAE 的 execution.json 模式）。
//!
//! 每次构建在 `%APPDATA%/WebToExeLhm/builds/<build_id>/` 写四件套：
//! - `meta.json`：命令、源文件清单、退出码、terminal_reason、起止时间戳、输出字节数
//! - `output.log` / `stderr.log`：g++ 完整原始输出（不受前端 300 行日志上限影响）
//! - `cmdline.txt`：完整命令行（含 -I / -l / -static 等全部参数，可复现）
//!
//! 目录按 mtime 保留最新 50 个（`prune_builds`），防止长期使用撑爆磁盘。
//! 根目录与工具链一致：`crate::toolchain::manager::app_data_root()`（%APPDATA%/WebToExeLhm）。

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};

/// 构建元信息：一次构建（N 条 TU 编译 + 1 条链接）退出码归因所需的全部事实。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AuditMeta {
    /// 编译器可执行文件（g++.exe 绝对路径）
    pub cmd: String,
    /// 参与编译的源文件（相对项目根的 / 分隔路径）
    pub sources: Vec<String>,
    /// 构建是否成功退出
    pub ok: bool,
    /// 进程退出码（cancelled / 未拿到时为 None）
    pub exit_code: Option<i32>,
    /// 终止归因："exit" = g++ 自身退出；"cancelled" = 被用户取消（退出码无归因意义）
    pub terminal_reason: String,
    /// 编译开始（epoch 毫秒）
    pub started_ms: u64,
    /// 首条子进程输出时间（epoch 毫秒；无输出为 None）
    pub first_output_ms: Option<u64>,
    /// 构建收口时间（epoch 毫秒）
    pub ended_ms: Option<u64>,
    pub stdout_bytes: u64,
    pub stderr_bytes: u64,
    /// 产物路径（编译失败为 None）
    pub output_path: Option<String>,
}

/// 审计目录：`%APPDATA%/WebToExeLhm/builds/<build_id>/`。
/// 与 toolchain 的 app_data_root 同源；app 句柄保留在签名里（调用侧已持有）。
pub fn audit_dir(_app: &tauri::AppHandle, build_id: &str) -> PathBuf {
    crate::toolchain::manager::app_data_root()
        .join("builds")
        .join(build_id)
}

/// 写审计四件套：meta.json / output.log / stderr.log / cmdline.txt。
/// stdout / stderr 为完整原始文本；cmdline 为可复现的完整命令行。
pub fn write_audit(
    dir: &Path,
    meta: &AuditMeta,
    stdout: &str,
    stderr: &str,
    cmdline: &str,
) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let meta_json = serde_json::to_string_pretty(meta)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    std::fs::write(dir.join("meta.json"), meta_json)?;
    std::fs::write(dir.join("output.log"), stdout)?;
    std::fs::write(dir.join("stderr.log"), stderr)?;
    std::fs::write(dir.join("cmdline.txt"), cmdline)?;
    Ok(())
}

/// 按 mtime 保留最新 `keep` 个构建目录，其余整体删除。
/// 目录不存在 / 读取失败时静默返回（审计清理绝不能影响构建主流程）。
pub fn prune_builds(root: &Path, keep: usize) {
    let Ok(rd) = std::fs::read_dir(root) else {
        return;
    };
    let mut dirs: Vec<(PathBuf, std::time::SystemTime)> = rd
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| {
            let modified = e.metadata().ok()?.modified().ok()?;
            Some((e.path(), modified))
        })
        .collect();
    dirs.sort_by(|a, b| b.1.cmp(&a.1)); // mtime 降序：最新在前
    for (p, _) in dirs.into_iter().skip(keep) {
        let _ = std::fs::remove_dir_all(&p);
    }
}

// ---------------------------------------------------------------------------
// 输出旁路累积（tee）：子进程管道被日志泵消费转发给前端的同时，
// 把原始字节留一份完整副本用于审计落盘（events.rs 的 LineSink 有 400 行上限，
// 且 stdout 完全不落盘，这里独立累积，不改动日志泵）。
// ---------------------------------------------------------------------------

/// 旁路累积缓冲：进程原始输出字节
pub type TeeBuf = Arc<std::sync::Mutex<Vec<u8>>>;

/// 单流旁路缓冲上限（字节）：g++ 输出远小于此值，防御异常进程无限输出撑爆内存
const TEE_MAX_BYTES: usize = 4 * 1024 * 1024;

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 透传读出数据的同时旁路累积的 AsyncRead 装饰器。
/// `first_ms` 由两条流共享：任一管道首次出数据即记录（meta.first_output_ms）。
pub struct Tee<R> {
    inner: R,
    buf: TeeBuf,
    first_ms: Arc<AtomicU64>,
}

impl<R> Tee<R> {
    pub fn new(inner: R, buf: TeeBuf, first_ms: Arc<AtomicU64>) -> Self {
        Self {
            inner,
            buf,
            first_ms,
        }
    }
}

impl<R: tokio::io::AsyncRead + Unpin> tokio::io::AsyncRead for Tee<R> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        out: &mut tokio::io::ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        let before = out.filled().len();
        match Pin::new(&mut this.inner).poll_read(cx, out) {
            Poll::Ready(Ok(())) => {
                let n = out.filled().len() - before;
                if n > 0 {
                    if this.first_ms.load(Ordering::Relaxed) == 0 {
                        this.first_ms.store(epoch_ms(), Ordering::Relaxed);
                    }
                    if let Ok(mut b) = this.buf.lock() {
                        if b.len() < TEE_MAX_BYTES {
                            let room = TEE_MAX_BYTES - b.len();
                            let chunk = &out.filled()[before..before + n];
                            b.extend_from_slice(&chunk[..n.min(room)]);
                        }
                    }
                }
                Poll::Ready(Ok(()))
            }
            other => other,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("webtoexe-audit-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 建目录并写入文件：目录 mtime 随内容变化刷新，保证可排序
    fn touch_dir(p: &Path) {
        std::fs::create_dir_all(p).unwrap();
        std::fs::write(p.join("meta.json"), "{}").unwrap();
    }

    /// prune 逻辑：建 3 个目录 keep 2 → 只删最旧的那个
    #[test]
    fn prune_keeps_newest_dirs() {
        let root = tmp_dir("prune");
        let oldest = root.join("b-oldest");
        let mid = root.join("b-mid");
        let newest = root.join("b-newest");
        touch_dir(&oldest);
        std::thread::sleep(std::time::Duration::from_millis(30));
        touch_dir(&mid);
        std::thread::sleep(std::time::Duration::from_millis(30));
        touch_dir(&newest);

        prune_builds(&root, 2);

        assert!(!oldest.exists(), "最旧的构建目录应被清理");
        assert!(mid.exists(), "较新目录必须保留");
        assert!(newest.exists(), "最新目录必须保留");
        std::fs::remove_dir_all(&root).ok();
    }

    /// root 不存在时是 no-op，绝不 panic（审计清理不能影响构建主流程）
    #[test]
    fn prune_missing_root_is_noop() {
        let root = tmp_dir("prune-missing");
        prune_builds(&root.join("nope"), 50);
        std::fs::remove_dir_all(&root).ok();
    }

    /// meta.json 序列化必须含全部字段；四件套内容原样落盘
    #[test]
    fn meta_json_contains_all_fields() {
        let meta = AuditMeta {
            cmd: "C:/mingw64/bin/g++.exe".to_string(),
            sources: vec!["src/main.cpp".to_string(), "src/core/vec.cpp".to_string()],
            ok: false,
            exit_code: Some(1),
            terminal_reason: "cancelled".to_string(),
            started_ms: 1_000,
            first_output_ms: Some(1_100),
            ended_ms: Some(2_000),
            stdout_bytes: 3,
            stderr_bytes: 4,
            output_path: None,
        };
        let dir = tmp_dir("meta");
        write_audit(&dir, &meta, "out-text", "err-text", "g++ -std=c++17 a.cpp").unwrap();

        let text = std::fs::read_to_string(dir.join("meta.json")).unwrap();
        for key in [
            "\"cmd\"",
            "\"sources\"",
            "\"ok\"",
            "\"exit_code\"",
            "\"terminal_reason\"",
            "\"started_ms\"",
            "\"first_output_ms\"",
            "\"ended_ms\"",
            "\"stdout_bytes\"",
            "\"stderr_bytes\"",
            "\"output_path\"",
        ] {
            assert!(text.contains(key), "meta.json 缺字段 {key}：{text}");
        }
        let parsed: AuditMeta = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed, meta, "meta.json 必须无损往返");

        assert_eq!(std::fs::read_to_string(dir.join("output.log")).unwrap(), "out-text");
        assert_eq!(std::fs::read_to_string(dir.join("stderr.log")).unwrap(), "err-text");
        assert_eq!(
            std::fs::read_to_string(dir.join("cmdline.txt")).unwrap(),
            "g++ -std=c++17 a.cpp"
        );
        std::fs::remove_dir_all(&dir).ok();
    }
}
