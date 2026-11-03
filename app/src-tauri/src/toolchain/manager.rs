//! 工具链管理器：下载安装状态机 + installed.json 记录。
//!
//! 安装目录约定：`%APPDATA%/WebToExe/`，不写系统目录 / PATH / 注册表。
//! 状态机：unknown → checking → missing → downloading → verifying
//!        → extracting → validating → moving → ready / error

use crate::error::AppError;
use crate::security;
use crate::toolchain::Manifest;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ToolchainState {
    Missing,
    Ready,
    Error,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolchainStatus {
    pub id: String,
    pub state: ToolchainState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub install_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstalledRecord {
    pub version: String,
    pub install_dir: String,
    pub sha256: String,
    pub installed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct InstalledDb {
    pub toolchains: std::collections::HashMap<String, InstalledRecord>,
}

/// 工具链根目录：%APPDATA%/WebToExe
pub fn app_data_root() -> PathBuf {
    let base = dirs::data_dir().unwrap_or_else(|| PathBuf::from("."));
    base.join("WebToExe")
}

pub struct ToolchainManager {
    root: PathBuf,
}

impl ToolchainManager {
    pub fn new() -> Self {
        Self {
            root: app_data_root(),
        }
    }

    fn installed_db_path(&self) -> PathBuf {
        self.root.join("toolchains").join("installed.json")
    }

    fn read_db(&self) -> InstalledDb {
        let p = self.installed_db_path();
        if let Ok(raw) = fs::read_to_string(&p) {
            if let Ok(db) = serde_json::from_str(&raw) {
                return db;
            }
        }
        InstalledDb::default()
    }

    fn write_db(&self, db: &InstalledDb) -> Result<(), AppError> {
        let db_path = self.installed_db_path();
        let dir = db_path.parent().unwrap();
        fs::create_dir_all(dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        let raw = serde_json::to_string_pretty(db).map_err(|_| AppError::internal())?;
        fs::write(&db_path, raw).map_err(|e| AppError::internal().with_detail(e.to_string()))
    }

    /// 查询状态：先看安装记录，再校验关键文件存在。
    pub fn status(&self, id: &str, manifest: &Manifest) -> ToolchainStatus {
        let Some(spec) = manifest.toolchains.get(id) else {
            return ToolchainStatus {
                id: id.to_string(),
                state: ToolchainState::Error,
                version: None,
                install_path: None,
                error: Some("清单中不存在该工具链".to_string()),
            };
        };
        let db = self.read_db();
        if let Some(rec) = db.toolchains.get(id) {
            let install = self.root.join(&rec.install_dir);
            let all_present = spec.required_files.iter().all(|rf| {
                security::normalize_inside(&install, rf)
                    .map(|p| p.exists())
                    .unwrap_or(false)
            });
            if all_present {
                return ToolchainStatus {
                    id: id.to_string(),
                    state: ToolchainState::Ready,
                    version: Some(rec.version.clone()),
                    install_path: Some(install.to_string_lossy().to_string()),
                    error: None,
                };
            }
        }
        ToolchainStatus {
            id: id.to_string(),
            state: ToolchainState::Missing,
            version: None,
            install_path: None,
            error: None,
        }
    }

    /// 已挂载工具链的 g++.exe 绝对路径（供构建流水线使用）。
    pub fn gpp_path(&self, id: &str, manifest: &Manifest) -> Result<PathBuf, AppError> {
        let st = self.status(id, manifest);
        if st.state != ToolchainState::Ready {
            return Err(AppError::required_file_missing());
        }
        let spec = manifest.toolchains.get(id).unwrap();
        let install = self.root.join(&spec.install_dir);
        security::normalize_inside(&install, &spec.executables.gpp)
    }

    /// 卸载工具链：删除安装目录并从 installed.json 移除记录，返回释放的字节数。
    pub fn uninstall(&self, id: &str) -> Result<u64, AppError> {
        let mut db = self.read_db();
        let Some(rec) = db.toolchains.remove(id) else {
            return Ok(0);
        };
        let install = security::normalize_inside(&self.root, &rec.install_dir)
            .map_err(|_| AppError::internal().with_detail("安装记录路径非法"))?;
        let freed = dir_bytes(&install);
        if install.exists() {
            fs::remove_dir_all(&install).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        }
        self.write_db(&db)?;
        Ok(freed)
    }

    /// 下载并安装工具链。cancel 置位后任一步骤中止并清理临时目录。
    /// 事件通过 app 直接发射：进度走 `toolchain://progress`；
    /// 结束统一在此发 `toolchain://done`（成功 ready / 失败 error / 取消 missing），
    /// 覆盖外部命令与构建流水线内部两条调用路径。
    pub async fn install(
        &self,
        id: &str,
        manifest: &Manifest,
        cancel: Arc<AtomicBool>,
        app: &tauri::AppHandle,
    ) -> Result<(), AppError> {
        let result = self.install_inner(id, manifest, cancel, app).await;
        let (ok, state_name, err) = match &result {
            Ok(()) => (true, "ready", None),
            Err(e) if e.code == "BUILD_CANCELED" => {
                (false, "missing", Some(e.message.clone()))
            }
            Err(e) => (
                false,
                "error",
                Some(format!("{}: {}", e.code, e.message)),
            ),
        };
        crate::events::emit_toolchain(
            app,
            id,
            "done",
            serde_json::json!({
                "ok": ok,
                "state": state_name,
                "error": err,
            }),
        );
        result
    }

    /// 安装主体：下载 → 校验 → 解压 → 校验关键文件 → 原子挂载 → 写安装记录。
    /// 只发 progress 事件，done 事件由外层 `install()` 统一发射。
    async fn install_inner(
        &self,
        id: &str,
        manifest: &Manifest,
        cancel: Arc<AtomicBool>,
        app: &tauri::AppHandle,
    ) -> Result<(), AppError> {
        let spec = manifest
            .toolchains
            .get(id)
            .ok_or_else(AppError::manifest_invalid)?;

        let cache_dl = self.root.join("cache").join("downloads");
        let cache_ex = self.root.join("cache").join("extract");
        fs::create_dir_all(&cache_dl).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        fs::create_dir_all(&cache_ex).map_err(|e| AppError::internal().with_detail(e.to_string()))?;

        let tmp_archive = cache_dl.join(format!("{}-{}.7z.tmp", id, spec.version));
        let final_archive = cache_dl.join(format!("{}-{}.7z", id, spec.version));
        let extract_dir = cache_ex.join(format!("{}-{}.tmp", id, spec.version));

        let prog = |stage: &str, percent: u32, message: String| {
            crate::events::emit_toolchain(
                app,
                id,
                "progress",
                serde_json::json!({ "stage": stage, "percent": percent, "message": message }),
            );
        };

        // ---- downloading ----
        prog("downloading", 0, "开始下载".to_string());
        let result = self
            .download(&spec.download_url, &tmp_archive, &cancel, app, id)
            .await;
        if let Err(e) = result {
            let _ = fs::remove_file(&tmp_archive);
            return Err(e);
        }
        if cancel.load(Ordering::Relaxed) {
            let _ = fs::remove_file(&tmp_archive);
            return Err(AppError::build_canceled());
        }
        if let Err(e) = fs::rename(&tmp_archive, &final_archive) {
            return Err(AppError::download_failed().with_detail(e.to_string()));
        }

        // ---- verifying ----
        prog("verifying", 60, "校验 SHA-256".to_string());
        let digest = sha256_file(&final_archive).map_err(|_| AppError::download_failed())?;
        if !digest.eq_ignore_ascii_case(&spec.sha256) {
            let _ = fs::remove_file(&final_archive);
            return Err(AppError::checksum_mismatch());
        }

        // ---- extracting ----
        prog("extracting", 70, "解压中".to_string());
        if extract_dir.exists() {
            fs::remove_dir_all(&extract_dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        }
        fs::create_dir_all(&extract_dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        sevenz_extract(&final_archive, &extract_dir).map_err(|e| AppError::extract_failed().with_detail(e.to_string()))?;

        // 提升嵌套顶层目录（如 niXman 包解压出 mingw64/），使 bin/ 位于解压根，供后续校验/挂载使用
        flatten_extract_root(&extract_dir)?;

        // ---- validating ----
        prog("validating", 85, "校验文件".to_string());
        for rf in &spec.required_files {
            let p = security::normalize_inside(&extract_dir, rf).map_err(|_| AppError::extract_failed())?;
            if !p.exists() {
                let _ = fs::remove_dir_all(&extract_dir);
                return Err(AppError::required_file_missing().with_detail(format!("缺少 {}", rf)));
            }
        }

        // ---- moving（原子移动）----
        prog("moving", 95, "挂载中".to_string());
        let install = self.root.join(&spec.install_dir);
        if install.exists() {
            fs::remove_dir_all(&install).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        }
        if let Some(parent) = install.parent() {
            fs::create_dir_all(parent).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        }
        fs::rename(&extract_dir, &install).map_err(|e| AppError::extract_failed().with_detail(e.to_string()))?;

        // ---- ready ----
        let mut db = self.read_db();
        db.toolchains.insert(
            id.to_string(),
            InstalledRecord {
                version: spec.version.clone(),
                install_dir: spec.install_dir.clone(),
                sha256: spec.sha256.clone(),
                installed_at: chrono_now(),
            },
        );
        self.write_db(&db)?;
        Ok(())
    }

    async fn download(
        &self,
        url: &str,
        dest: &Path,
        cancel: &Arc<AtomicBool>,
        app: &tauri::AppHandle,
        id: &str,
    ) -> Result<(), AppError> {
        let client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(20))
            .build()
            .map_err(|e| AppError::download_failed().with_detail(e.to_string()))?;
        let resp = client
            .get(url)
            .send()
            .await
            .map_err(|e| AppError::download_failed().with_detail(e.to_string()))?;
        if !resp.status().is_success() {
            return Err(AppError::download_failed().with_detail(format!("HTTP {}", resp.status())));
        }
        let total = resp.content_length().unwrap_or(0);
        let mut file = fs::File::create(dest)
            .map_err(|e| AppError::download_failed().with_detail(e.to_string()))?;
        let mut stream = resp.bytes_stream();
        let mut done: u64 = 0;
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err(AppError::build_canceled());
            }
            let next = tokio::time::timeout(
                std::time::Duration::from_secs(30),
                stream.next(),
            )
            .await
            .map_err(|_| AppError::download_failed().with_detail("下载超时：30秒无数据".to_string()))?;
            let chunk = match next {
                Some(Ok(c)) => c,
                Some(Err(e)) => {
                    return Err(AppError::download_failed().with_detail(e.to_string()))
                }
                None => break,
            };
            file.write_all(&chunk)
                .map_err(|e| AppError::download_failed().with_detail(e.to_string()))?;
            done += chunk.len() as u64;
            let percent = if total > 0 {
                ((done as f64 / total as f64) * 100.0) as u32
            } else {
                0
            };
            crate::events::emit_toolchain(
                app,
                id,
                "progress",
                serde_json::json!({
                    "stage": "downloading",
                    "percent": percent,
                    "downloadedBytes": done,
                    "totalBytes": total,
                    "message": format!("{} MB / {} MB", done / 1048576, total / 1048576),
                }),
            );
        }
        file.flush().map_err(|e| AppError::download_failed().with_detail(e.to_string()))?;
        Ok(())
    }
}

fn dir_bytes(dir: &Path) -> u64 {
    walkdir::WalkDir::new(dir)
        .into_iter()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_file())
        .filter_map(|e| e.metadata().ok())
        .map(|m| m.len())
        .sum()
}

fn sha256_file(p: &Path) -> std::io::Result<String> {
    let mut f = fs::File::open(p)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn sevenz_extract(archive: &Path, dest: &Path) -> Result<(), Box<dyn std::error::Error>> {
    sevenz_rust::decompress_file(archive, dest)?;
    Ok(())
}

/// 若解压目录根只有一个顶层目录（如 mingw64/），把其内容提升到根目录。
/// 目的是让 bin/、include/ 等直接位于解压根，与 manifest 的 requiredFiles / executables 路径匹配。
fn flatten_extract_root(dir: &Path) -> Result<(), AppError> {
    let mut entries: Vec<_> = fs::read_dir(dir)
        .map_err(|e| AppError::extract_failed().with_detail(e.to_string()))?
        .filter_map(|e| e.ok())
        .collect();
    if entries.len() != 1 {
        return Ok(());
    }
    let only = entries.remove(0);
    if !only.file_type().map(|t| t.is_dir()).unwrap_or(false) {
        return Ok(());
    }
    let inner = only.path();
    let children: Vec<_> = fs::read_dir(&inner)
        .map_err(|e| AppError::extract_failed().with_detail(e.to_string()))?
        .filter_map(|e| e.ok())
        .collect();
    for child in children {
        let src = child.path();
        let target = dir.join(
            child
                .file_name()
                .to_string_lossy()
                .to_string(),
        );
        fs::rename(&src, &target)
            .map_err(|e| AppError::extract_failed().with_detail(e.to_string()))?;
    }
    fs::remove_dir_all(&inner)
        .map_err(|e| AppError::extract_failed().with_detail(e.to_string()))?;
    Ok(())
}

fn chrono_now() -> String {
    // 无 chrono 依赖，用系统时间字符串
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("unix-{}", secs)
}

// reqwest bytes_stream 需要 StreamExt
use futures_util::StreamExt;
