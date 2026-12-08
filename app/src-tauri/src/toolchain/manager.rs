//! 工具链管理器：下载安装状态机 + installed.json 记录。
//!
//! 安装目录约定：`%APPDATA%/WebToExeLhm/`，不写系统目录 / PATH / 注册表。
//! 状态机：unknown → checking → missing → downloading → verifying
//!        → extracting → validating → moving → ready / error

use crate::error::AppError;
use crate::security;
use crate::toolchain::manifest::ToolchainSpec;
use crate::toolchain::Manifest;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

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

/// 工具链根目录：%APPDATA%/WebToExeLhm
pub fn app_data_root() -> PathBuf {
    // data_dir() 在 Windows 上恒为 %APPDATA%；仅极端环境（无环境变量的服务账户等）才可能为 None。
    // 旧逻辑回退当前目录 "."——一旦 CWD 只读，所有配置/记忆都会静默写盘失败。
    // 改为 data_dir → home → temp 的安全链，保证总能落在一个可写位置。
    let base = dirs::data_dir()
        .or_else(dirs::home_dir)
        .unwrap_or_else(std::env::temp_dir);
    base.join("WebToExeLhm")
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

    /// 查询状态：先看安装记录，再校验关键文件存在；内部未装时兜底探测系统已装的 MinGW。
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
        // 通用系统探测（Node/Python/Git 等带 probe 的运行时）：在 PATH 上运行 probe 命令
        if let Some(probe) = &spec.probe {
            if let Some((ver, dir)) = probe_system(probe) {
                return ToolchainStatus {
                    id: id.to_string(),
                    state: ToolchainState::Ready,
                    version: Some(format!("system ({})", ver)),
                    install_path: Some(dir),
                    error: None,
                };
            }
        }
        // 内部未装 → 兜底探测系统已安装的 MinGW（PATH / 常见目录）
        if let Some(sys_root) = detect_system_mingw() {
            let all_present = spec
                .required_files
                .iter()
                .all(|rf| sys_root.join(rf).exists());
            if all_present {
                let mut cmd = std::process::Command::new(sys_root.join("bin").join("g++.exe"));
                cmd.arg("--version");
                // CREATE_NO_WINDOW：版本探测不弹控制台黑框（打开设置页时闪现 1-2 秒的元凶）
                #[cfg(windows)]
                cmd.creation_flags(0x0800_0000);
                let ver = cmd
                    .output()
                    .ok()
                    .and_then(|o| {
                        String::from_utf8_lossy(&o.stdout)
                            .lines()
                            .next()
                            .map(|s| s.to_string())
                    })
                    .unwrap_or_else(|| "system".to_string());
                return ToolchainStatus {
                    id: id.to_string(),
                    state: ToolchainState::Ready,
                    version: Some(format!("system ({})", ver)),
                    install_path: Some(sys_root.to_string_lossy().to_string()),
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
    /// 优先使用 status 返回的 install_path（内部安装目录或系统探测到的 MinGW 根目录）。
    pub fn gpp_path(&self, id: &str, manifest: &Manifest) -> Result<PathBuf, AppError> {
        let st = self.status(id, manifest);
        if st.state != ToolchainState::Ready {
            return Err(AppError::required_file_missing());
        }
        let spec = manifest.toolchains.get(id).unwrap();
        let install = st
            .install_path
            .map(PathBuf::from)
            .ok_or_else(AppError::required_file_missing)?;
        let gpp_rel = &spec
            .executables
            .as_ref()
            .ok_or_else(AppError::required_file_missing)?
            .gpp;
        // 内部安装：install 位于 app_data_root 内，走 normalize_inside 防路径越界
        let install_norm = security::normalize_abs(&install);
        let root_norm = security::normalize_abs(&self.root);
        if install_norm.starts_with(&root_norm) {
            security::normalize_inside(&install, gpp_rel)
        } else {
            // 系统 MinGW：绝对路径不在 app_data_root 内，直接 join。
            // manifest 已校验 executables 路径为相对路径且不含 ".."，不会越界。
            Ok(install.join(gpp_rel))
        }
    }

    /// 解析运行时主 bin 的绝对路径（Node/Python/Git 用）。
    /// 优先内部安装（root/installDir/probe.bin），否则系统探测路径（PATH 目录/文件名）。
    /// 供构建流水线与静默部署使用。
    pub fn runtime_bin_path(&self, id: &str, manifest: &Manifest) -> Result<PathBuf, AppError> {
        let st = self.status(id, manifest);
        if st.state != ToolchainState::Ready {
            return Err(AppError::required_file_missing());
        }
        let spec = manifest
            .toolchains
            .get(id)
            .ok_or_else(AppError::manifest_invalid)?;
        let probe = spec
            .probe
            .as_ref()
            .ok_or_else(AppError::required_file_missing)?;
        let install = PathBuf::from(st.install_path.ok_or_else(AppError::required_file_missing)?);
        let install_norm = security::normalize_abs(&install);
        let root_norm = security::normalize_abs(&self.root);
        if install_norm.starts_with(&root_norm) {
            security::normalize_inside(&install, &probe.bin)
        } else {
            // 系统运行时：bin 就在 install_path（PATH 目录）下，用文件名
            let fname = Path::new(&probe.bin)
                .file_name()
                .ok_or_else(AppError::required_file_missing)?;
            Ok(install.join(fname))
        }
    }

    /// 仅查内部安装（不探测系统，无子进程开销）：返回托管运行时主 bin 绝对路径（若已安装）。
    /// 供插件 spawn 等热路径用——平台已装自己的运行时则优先用托管路径，否则回退系统。
    pub fn managed_bin_if_installed(
        &self,
        id: &str,
        manifest: &Manifest,
    ) -> Option<PathBuf> {
        let db = self.read_db();
        let rec = db.toolchains.get(id)?;
        let install = self.root.join(&rec.install_dir);
        let spec = manifest.toolchains.get(id)?;
        let probe = spec.probe.as_ref()?;
        let p = security::normalize_inside(&install, &probe.bin).ok()?;
        if p.is_file() {
            Some(p)
        } else {
            None
        }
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
            .download_with_fallback(spec, &tmp_archive, &cancel, app, id)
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
        if let Err(e) = verify_sha256(&final_archive, &spec.sha256) {
            let _ = fs::remove_file(&final_archive);
            return Err(e);
        }

        // ---- extracting ----
        prog("extracting", 70, "解压中".to_string());
        if extract_dir.exists() {
            fs::remove_dir_all(&extract_dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        }
        fs::create_dir_all(&extract_dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        match spec.archive_type.as_str() {
            "zip" => zip_extract(&final_archive, &extract_dir)
                .map_err(|e| AppError::extract_failed().with_detail(e.to_string()))?,
            _ => sevenz_extract(&final_archive, &extract_dir)
                .map_err(|e| AppError::extract_failed().with_detail(e.to_string()))?,
        }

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

    async fn download_reqwest<R: tauri::Runtime>(
        &self,
        url: &str,
        dest: &Path,
        cancel: &Arc<AtomicBool>,
        app: &tauri::AppHandle<R>,
        id: &str,
    ) -> Result<(), AppError> {
        let client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(20))
            .build()
            .map_err(|e| AppError::download_failed().with_detail(e.to_string()))?;
        // Gitee 私有仓库 Release 附件下载需要 Bearer token（匿名 404）
        let mut req_builder = client.get(url);
        if url.contains("gitee.com") {
            req_builder = req_builder.header(
                reqwest::header::AUTHORIZATION,
                format!("Bearer {}", crate::gitee_tokens::bot_mirror_token()),
            );
        }
        let resp = req_builder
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
        // 进度节流：每 500ms 或每 1MB 才发一次事件。
        // 不节流的话每个 chunk 都发（几百次/秒），WebView IPC 会把界面卡住。
        let mut last_emit = std::time::Instant::now();
        let mut last_bytes: u64 = 0;
        let mut last_percent: Option<u32> = None;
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
            let finished = total > 0 && done >= total;
            if finished
                || last_emit.elapsed() >= std::time::Duration::from_millis(500)
                || done - last_bytes >= 1048576
            {
                let message = if total > 0 {
                    format!(
                        "{:.1} MB / {:.1} MB ({}%)",
                        done as f64 / 1048576.0,
                        total as f64 / 1048576.0,
                        percent
                    )
                } else {
                    format!("{:.1} MB（总大小未知）", done as f64 / 1048576.0)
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
                        "message": message,
                    }),
                );
                last_emit = std::time::Instant::now();
                last_bytes = done;
                last_percent = Some(percent);
            }
        }
        file.flush().map_err(|e| AppError::download_failed().with_detail(e.to_string()))?;
        // 收尾：Content-Length 缺失时循环里可能没发过 100%，这里补一条最终进度
        if last_percent != Some(100) {
            let percent = if total > 0 { 100 } else { 0 };
            let message = if total > 0 {
                format!("{:.1} MB / {:.1} MB (100%)", done as f64 / 1048576.0, total as f64 / 1048576.0)
            } else {
                format!("{:.1} MB（总大小未知）", done as f64 / 1048576.0)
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
                    "message": message,
                }),
            );
        }
        Ok(())
    }

    /// 向前端推一条「无字节进度」的说明行（测速 / 切换镜像 / AI 寻址等）
    fn note<R: tauri::Runtime>(&self, app: &tauri::AppHandle<R>, id: &str, message: String) {
        crate::events::emit_toolchain(
            app,
            id,
            "progress",
            serde_json::json!({ "stage": "downloading", "message": message }),
        );
    }

    /// 多级降级下载：镜像测速 → 逐源尝试（reqwest → PowerShell）→ AI 动态寻址。
    ///
    /// 安全红线：每个来源（包括 AI 给出的 URL）下载后先独立校验 SHA-256，
    /// 坏文件直接切换下一地址；install_inner 在重命名后再复核一次作为最终闸门。
    async fn download_with_fallback<R: tauri::Runtime>(
        &self,
        spec: &ToolchainSpec,
        dest: &Path,
        cancel: &Arc<AtomicBool>,
        app: &tauri::AppHandle<R>,
        id: &str,
    ) -> Result<(), AppError> {
        let candidates = mirror_candidates(&spec.download_url, &spec.fallback_urls);
        self.note(app, id, format!("镜像池 {} 个源，正在并发测速…", candidates.len()));

        let (fast, slow) = probe_mirrors(&candidates).await;
        if fast.is_empty() {
            self.note(app, id, "所有镜像 HEAD 测速均失败，触发 AI 动态寻址".to_string());
        }

        let mut failed_hosts: Vec<String> = Vec::new();
        let mut attempts: Vec<String> = Vec::new();

        // 先只用测速成功的源（快的在前）；测速失败的源留到 AI 之后兜底
        for (i, url) in fast.iter().enumerate() {
            if cancel.load(Ordering::Relaxed) {
                return Err(AppError::build_canceled());
            }
            let host = host_of(url);
            self.note(
                app,
                id,
                format!("镜像 {}/{}：{}", i + 1, fast.len(), host),
            );
            match self.try_download(url, dest, cancel, app, id, spec.size_bytes, &spec.sha256).await {
                Ok(()) => {
                    self.note(app, id, format!("已从 {} 下载完成并通过哈希校验", host));
                    return Ok(());
                }
                Err(e) => {
                    attempts.push(err_text(&e));
                    failed_hosts.push(host);
                    let _ = fs::remove_file(dest);
                }
            }
        }

        // ---- 兜底 1：AI 动态寻址 ----
        let tried = if failed_hosts.is_empty() {
            "无可用镜像".to_string()
        } else {
            failed_hosts.join("、")
        };
        self.note(app, id, format!("内置镜像不可用（{tried}），触发 AI 动态寻址…"));
        match self.ai_locate(spec).await {
            Ok(url) => {
                self.note(app, id, format!("AI 给出直链：{}", host_of(&url)));
                match self.try_download(&url, dest, cancel, app, id, spec.size_bytes, &spec.sha256).await {
                    Ok(()) => {
                        self.note(app, id, "AI 寻址下载完成并通过哈希校验".to_string());
                        return Ok(());
                    }
                    Err(e) => {
                        let _ = fs::remove_file(dest);
                        attempts.push(format!("AI 直链下载失败：{}", err_text(&e)));
                    }
                }
            }
            Err(e) => {
                let reason = format!("AI 寻址失败：{}", err_text(&e));
                self.note(app, id, reason.clone());
                attempts.push(reason);
            }
        }

        // ---- 兜底 2：测速失败的源也试一遍（HEAD 不支持不代表 GET 不行）----
        for url in slow.iter() {
            if cancel.load(Ordering::Relaxed) {
                return Err(AppError::build_canceled());
            }
            let host = host_of(url);
            self.note(app, id, format!("最后兜底：{}", host));
            match self.try_download(url, dest, cancel, app, id, spec.size_bytes, &spec.sha256).await {
                Ok(()) => {
                    self.note(app, id, format!("已从 {} 下载完成并通过哈希校验", host));
                    return Ok(());
                }
                Err(e) => {
                    attempts.push(err_text(&e));
                    failed_hosts.push(host);
                    let _ = fs::remove_file(dest);
                }
            }
        }

        Err(AppError::download_failed().with_detail(format!(
            "{}（已尝试 {} 个内置源 + AI 寻址）",
            attempts.last().cloned().unwrap_or_else(|| "没有可用下载源".to_string()),
            failed_hosts.len()
        )))
    }

    /// 单个地址的下载尝试：先用 reqwest 流式下载，失败再交给 PowerShell 兜底
    /// （某些代理环境下 reqwest 会被卡死，系统自带的 Invoke-WebRequest 反而能通）。
    /// 每个来源在报告成功前独立过 SHA-256，坏镜像由上层清理并切换下一地址。
    async fn try_download<R: tauri::Runtime>(
        &self,
        url: &str,
        dest: &Path,
        cancel: &Arc<AtomicBool>,
        app: &tauri::AppHandle<R>,
        id: &str,
        size_hint: u64,
        expected_sha256: &str,
    ) -> Result<(), AppError> {
        let downloaded = match self.download_reqwest(url, dest, cancel, app, id).await {
            Ok(()) => Ok(()),
            Err(e) => {
                if cancel.load(Ordering::Relaxed) {
                    return Err(AppError::build_canceled());
                }
                self.note(app, id, format!("reqwest 下载失败（{}），改用 PowerShell 兜底", err_text(&e)));
                let _ = fs::remove_file(dest);
                download_via_powershell(url, dest, cancel, app, id, size_hint).await
            }
        };
        downloaded?;
        verify_sha256(dest, expected_sha256)
    }

    /// AI 动态寻址：所有内置镜像都不可用时，让副大脑给一条 .7z 直链
    async fn ai_locate(&self, spec: &ToolchainSpec) -> Result<String, AppError> {
        let cfg = crate::brain::load_config();
        if !cfg.enabled {
            return Err(AppError::new(
                "BRAIN_UNAVAILABLE",
                "副大脑未启用，无法进行 AI 寻址（请在设置页配置网关）",
            ));
        }
        let system =
            "你是下载链接检索助手。只返回一个以 .7z 结尾的 HTTPS 直链 URL，不要任何解释、引号或多余文字。";
        let user = format!(
            "请帮我搜索并提供 MinGW-w64 {} 版本的直接下载链接（必须以 .7z 结尾，且是无需客户端直接下载的直链，优先国内源）。只返回 URL，不要多余废话。",
            spec.version
        );
        let reply = crate::brain::chat(&cfg, system, &user, 300).await?;
        extract_7z_url(&reply).ok_or_else(|| {
            AppError::new("BRAIN_NO_URL", "AI 回复中没有找到 .7z 直链").with_detail(
                reply.chars().take(200).collect::<String>(),
            )
        })
    }
}

/// 探测系统已安装的 MinGW-w64：先扫 PATH，再查常见安装目录。
/// 返回 mingw 根目录（即包含 bin/g++.exe 的目录的父级），找不到返回 None。
#[cfg(windows)]
fn detect_system_mingw() -> Option<PathBuf> {
    // 1. PATH 中找 g++.exe / gcc.exe
    if let Some(path_env) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_env) {
            if dir.join("g++.exe").exists() && dir.join("gcc.exe").exists() {
                if let Some(root) = dir.parent() {
                    return Some(root.to_path_buf());
                }
            }
        }
    }
    // 2. 常见安装路径（msys2 / 独立版 / Qt 自带 / Strawberry Perl / WinLibs）
    let candidates = [
        r"C:\msys64\mingw64",
        r"C:\msys64\ucrt64",
        r"C:\msys64\clang64",
        r"C:\msys64\mingw32",
        r"C:\MinGW",
        r"C:\Strawberry\c",
        r"C:\Program Files\mingw-w64\x86_64-13.2.0-posix-seh-ucrt-rt_v11-rev1\mingw64",
        r"C:\Program Files\mingw-w64\x86_64-12.2.0-posix-seh-rt_v10-rev1\mingw64",
        r"C:\Program Files\mingw-w64\x86_64-11.2.0-posix-seh-rt_v9-rev1\mingw64",
        r"C:\Program Files (x86)\mingw-w64\x86_64-13.2.0-posix-seh-ucrt-rt_v11-rev1\mingw64",
        r"C:\Program Files (x86)\mingw-w64\x86_64-12.2.0-posix-seh-rt_v10-rev1\mingw64",
        r"C:\Qt\Tools\mingw1310_64",
        r"C:\Qt\Tools\mingw1120_64",
        r"C:\Qt\Tools\mingw1120_32",
        r"C:\Qt\6.5.0\mingw_64",
        r"C:\Qt\6.6.0\mingw_64",
        r"C:\Qt\6.7.0\mingw_64",
        r"C:\Qt\6.8.0\mingw_64",
        r"D:\msys64\mingw64",
        r"D:\MinGW",
        r"E:\msys64\mingw64",
        r"E:\MinGW",
    ];
    for c in candidates {
        let p = PathBuf::from(c);
        if p.join("bin").join("g++.exe").exists() && p.join("bin").join("gcc.exe").exists() {
            return Some(p);
        }
    }
    None
}

#[cfg(not(windows))]
fn detect_system_mingw() -> Option<PathBuf> {
    None
}

/// 下载源池：manifest 里的首选源（Gitee 极速源）+ 降级备用源（GitHub 官方）。
/// GitHub 官方地址还会额外派生一条代理加速地址；其他域名原样保留。
fn mirror_candidates(primary: &str, fallbacks: &[String]) -> Vec<String> {
    let mut out = vec![primary.to_string()];
    for f in fallbacks {
        let f = f.trim();
        if !f.is_empty() && !out.iter().any(|x| x == f) {
            out.push(f.to_string());
        }
    }
    for src in out.clone() {
        let Some(rest) = src.strip_prefix("https://github.com/") else {
            continue;
        };
        let proxy = format!("https://ghproxy.net/https://github.com/{rest}");
        if !out.iter().any(|x| x == &proxy) {
            out.push(proxy);
        }
    }
    out
}

/// AppError 没实现 Display（错误只走 IPC 结构体），日志里需要一行可读文本时用这个
fn err_text(e: &AppError) -> String {
    match e.detail.as_deref() {
        Some(d) if !d.is_empty() => format!("{}（{}）", e.message, d),
        _ => e.message.clone(),
    }
}

fn host_of(url: &str) -> String {
    url.split("://")
        .nth(1)
        .unwrap_or(url)
        .split('/')
        .next()
        .unwrap_or(url)
        .to_string()
}

/// 从 AI 回复里抠出第一条 `.7z` HTTPS 直链（容忍引号、括号、中文标点等包裹）
fn extract_7z_url(text: &str) -> Option<String> {
    let mut rest = text;
    while let Some(pos) = rest.find("https://") {
        let tail = &rest[pos..];
        let end = tail
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | ')' | ']' | '}' | '，' | '。'))
            .unwrap_or(tail.len());
        let url = tail[..end].trim_end_matches(|c: char| matches!(c, '.' | ',' | ';'));
        if url.to_ascii_lowercase().ends_with(".7z") {
            return Some(url.to_string());
        }
        rest = &tail[end..];
    }
    None
}

/// 并发 HEAD 测速：返回（按耗时升序的可用源，测速失败的源）
async fn probe_mirrors(urls: &[String]) -> (Vec<String>, Vec<String>) {
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(6))
        .timeout(std::time::Duration::from_secs(8))
        .build();
    let Ok(client) = client else {
        return (Vec::new(), urls.to_vec());
    };
    let probes = urls.iter().map(|u| {
        let client = client.clone();
        let url = u.clone();
        async move {
            let started = std::time::Instant::now();
            match tokio::time::timeout(std::time::Duration::from_secs(8), client.head(&url).send()).await {
                Ok(Ok(resp)) if resp.status().is_success() => Some(started.elapsed()),
                _ => None,
            }
        }
    });
    let results = futures_util::future::join_all(probes).await;
    let mut ok: Vec<(String, std::time::Duration)> = Vec::new();
    let mut bad: Vec<String> = Vec::new();
    for (url, latency) in urls.iter().zip(results) {
        match latency {
            Some(d) => ok.push((url.clone(), d)),
            None => bad.push(url.clone()),
        }
    }
    ok.sort_by_key(|(_, d)| *d);
    (ok.into_iter().map(|(u, _)| u).collect(), bad)
}

/// PowerShell 兜底下载：某些代理环境下 reqwest 会卡死，系统自带的 Invoke-WebRequest 反而能通。
/// 不适用于非 Windows 平台（直接返回失败，让调用方继续降级）。
#[cfg(windows)]
async fn download_via_powershell<R: tauri::Runtime>(
    url: &str,
    dest: &Path,
    cancel: &Arc<AtomicBool>,
    app: &tauri::AppHandle<R>,
    id: &str,
    size_hint: u64,
) -> Result<(), AppError> {
    let quote = |s: &str| s.replace('\'', "''");
    let script = format!(
        "$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -Uri '{}' -OutFile '{}' -UseBasicParsing",
        quote(url),
        quote(&dest.to_string_lossy())
    );
    let mut cmd = tokio::process::Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let mut child = cmd
        .spawn()
        .map_err(|e| AppError::download_failed().with_detail(format!("无法启动 powershell：{e}")))?;

    let started = std::time::Instant::now();
    let mut last_done: u64 = 0;
    loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = child.kill().await;
            return Err(AppError::build_canceled());
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return Err(AppError::download_failed()
                        .with_detail(format!("PowerShell 退出码 {:?}", status.code())));
                }
                break;
            }
            Ok(None) => {}
            Err(e) => {
                let _ = child.kill().await;
                return Err(AppError::download_failed().with_detail(e.to_string()));
            }
        }
        if started.elapsed() > std::time::Duration::from_secs(900) {
            let _ = child.kill().await;
            return Err(AppError::download_failed().with_detail("PowerShell 下载超时（15 分钟）"));
        }
        let done = fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
        if done != last_done {
            last_done = done;
            let total = size_hint;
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
                    "percent": percent.min(99),
                    "downloadedBytes": done,
                    "totalBytes": total,
                    "message": if total > 0 {
                        format!("{:.1} MB / {:.1} MB ({}%)", done as f64 / 1048576.0, total as f64 / 1048576.0, percent)
                    } else {
                        format!("{:.1} MB", done as f64 / 1048576.0)
                    },
                }),
            );
        }
        tokio::time::sleep(std::time::Duration::from_millis(600)).await;
    }

    let done = fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
    if done == 0 {
        return Err(AppError::download_failed().with_detail("PowerShell 下载未产生文件"));
    }
    crate::events::emit_toolchain(
        app,
        id,
        "progress",
        serde_json::json!({
            "stage": "downloading",
            "percent": 100,
            "downloadedBytes": done,
            "totalBytes": size_hint,
            "message": format!("{:.1} MB（下载完成）", done as f64 / 1048576.0),
        }),
    );
    Ok(())
}

#[cfg(not(windows))]
async fn download_via_powershell<R: tauri::Runtime>(
    _url: &str,
    _dest: &Path,
    _cancel: &Arc<AtomicBool>,
    _app: &tauri::AppHandle<R>,
    _id: &str,
    _size_hint: u64,
) -> Result<(), AppError> {
    Err(AppError::download_failed().with_detail("当前平台不支持 PowerShell 兜底下载"))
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

fn verify_sha256(path: &Path, expected: &str) -> Result<(), AppError> {
    let digest = sha256_file(path).map_err(|_| AppError::download_failed())?;
    if digest.eq_ignore_ascii_case(expected) {
        Ok(())
    } else {
        Err(AppError::checksum_mismatch())
    }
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

/// zip 解压（Node/Python/Git 绿色包），防 Zip Slip：
/// `entry.enclosed_name()` 拒绝 `..` / 绝对路径 / Windows 盘符，返回 None 即越界。
fn zip_extract(archive: &Path, dest: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let file = std::fs::File::open(archive)?;
    let mut z = zip::ZipArchive::new(file)?;
    for i in 0..z.len() {
        let mut entry = z.by_index(i)?;
        let Some(rel) = entry.enclosed_name() else {
            return Err(format!("zip entry 越界（拒绝 .. / 绝对路径 / 盘符）").into());
        };
        let out_path = dest.join(rel);
        if entry.is_dir() {
            std::fs::create_dir_all(&out_path)?;
        } else {
            if let Some(p) = out_path.parent() {
                std::fs::create_dir_all(p)?;
            }
            let mut out = std::fs::File::create(&out_path)?;
            std::io::copy(&mut entry, &mut out)?;
        }
    }
    Ok(())
}

/// 通用系统探测：在 PATH 上运行 probe 的 bin（取文件名）与 args，成功即返回 (版本, bin 所在目录)。
fn probe_system(probe: &crate::toolchain::manifest::ProbeSpec) -> Option<(String, String)> {
    let bin_stem = Path::new(&probe.bin)
        .file_stem()?
        .to_string_lossy()
        .to_string();
    let mut cmd = std::process::Command::new(&bin_stem);
    cmd.args(&probe.args);
    // CREATE_NO_WINDOW：系统探测（python/node/java --version）不弹控制台黑框
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let ver = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let dir = which_in_path(&bin_stem)?;
    Some((ver, dir))
}

/// 在 PATH 中定位 bin（自动补 .exe），返回其所在目录的绝对路径。
fn which_in_path(bin: &str) -> Option<String> {
    let exe = if bin.to_ascii_lowercase().ends_with(".exe") {
        bin.to_string()
    } else {
        format!("{bin}.exe")
    };
    let path_env = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_env) {
        let p = dir.join(&exe);
        if p.exists() {
            return Some(dir.to_string_lossy().to_string());
        }
    }
    None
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

#[cfg(test)]
mod mirror_tests {
    use super::*;

    const OFFICIAL: &str = "https://github.com/niXman/mingw-builds-binaries/releases/download/13.2.0-rt_v11-rev1/x86_64-13.2.0-release-posix-seh-ucrt-rt_v11-rev1.7z";

    #[test]
    fn gitee_primary_with_github_fallback() {
        const GITEE: &str =
            "https://gitee.com/WebToExe/min-gw/releases/download/v13.2.0/mingw64-13.2.0.7z";
        let list = mirror_candidates(GITEE, &[OFFICIAL.to_string()]);
        assert_eq!(list.len(), 3, "Gitee 首选 + GitHub 官方 + ghproxy 代理");
        assert_eq!(list[0], GITEE, "Gitee 极速源永远排第一");
        assert_eq!(list[1], OFFICIAL, "GitHub 官方作为第一降级源");
        assert!(list[2].starts_with("https://ghproxy.net/https://github.com/"));
    }

    #[test]
    fn non_github_url_is_not_expanded() {
        let list = mirror_candidates("https://gitee.com/some/file.7z", &[]);
        assert_eq!(list.len(), 1);
    }

    #[test]
    fn extract_ai_url() {
        let reply = "下载地址：https://example.com/a.7z 。请尽快下载";
        assert_eq!(
            extract_7z_url(reply).as_deref(),
            Some("https://example.com/a.7z")
        );
        assert!(extract_7z_url("抱歉，我找不到").is_none());
        assert!(extract_7z_url("https://example.com/a.zip").is_none());
    }

    #[test]
    fn host_of_strips_scheme() {
        assert_eq!(host_of(OFFICIAL), "github.com");
    }

    /// 最小 HTTP 镜像：各接受一次 HEAD 测速与一次 GET 下载，不访问公网。
    async fn archive_server(
        body: &'static [u8],
        head_delay: std::time::Duration,
        hits: Arc<std::sync::atomic::AtomicUsize>,
    ) -> (String, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("绑定回环镜像");
        let url = format!("http://{}/archive.7z", listener.local_addr().expect("镜像地址"));
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut request = [0u8; 1024];
                let Ok(n) = socket.read(&mut request).await else {
                    continue;
                };
                let is_head = request[..n].starts_with(b"HEAD ");
                if is_head && !head_delay.is_zero() {
                    tokio::time::sleep(head_delay).await;
                }
                let headers = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                if socket.write_all(headers.as_bytes()).await.is_err() {
                    continue;
                }
                if !is_head {
                    if socket.write_all(body).await.is_ok() {
                        hits.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }
        });
        (url, server)
    }

    #[tokio::test]
    async fn checksum_mismatch_falls_back_to_next_mirror() {
        let good = b"known-good-archive";
        let bad_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let good_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (bad_url, bad_server) = archive_server(
            b"corrupted-archive",
            std::time::Duration::ZERO,
            Arc::clone(&bad_hits),
        )
        .await;
        let (good_url, good_server) = archive_server(
            good,
            std::time::Duration::from_millis(150),
            Arc::clone(&good_hits),
        )
        .await;
        let spec = ToolchainSpec {
            id: "test".into(),
            display_name: "测试工具链".into(),
            version: "1".into(),
            platform: "windows".into(),
            min_app_version: "0".into(),
            download_url: bad_url,
            fallback_urls: vec![good_url],
            sha256: "be4e1080f3fc16bb607a21de752561f1dc7f53b1f15b86230b272d5676753931".into(),
            size_bytes: good.len() as u64,
            archive_type: "7z".into(),
            install_dir: "toolchains/test".into(),
            executables: None,
            bins: vec![],
            required_files: vec![],
            env: Default::default(),
            probe: None,
        };
        let dir = std::env::temp_dir().join(format!("wte-mirror-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("创建镜像测试目录");
        let dest = dir.join("archive.tmp");
        let manager = ToolchainManager { root: dir.clone() };
        let app = tauri::test::mock_app();
        let cancel = Arc::new(AtomicBool::new(false));

        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            manager.download_with_fallback(&spec, &dest, &cancel, app.handle(), "test"),
        )
        .await
        .expect("本地镜像回退必须在有界时间内结束");
        bad_server.abort();
        good_server.abort();
        result.expect("坏首选源必须回退到好备用源");
        assert_eq!(fs::read(&dest).expect("读取备用源产物"), good);
        assert_eq!(bad_hits.load(Ordering::Relaxed), 1);
        assert_eq!(good_hits.load(Ordering::Relaxed), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn detect_system_mingw_finds_local_install() {
        let found = detect_system_mingw();
        println!("detect_system_mingw => {:?}", found);
        // 本地开发/用户环境通常已装 MinGW，命中即可；不强制 assert，避免 CI 失败。
        if let Some(root) = found {
            assert!(root.join("bin").join("g++.exe").exists());
            assert!(root.join("bin").join("gcc.exe").exists());
        }
    }
}

#[cfg(test)]
mod runtime_tests {
    use super::*;
    use crate::toolchain::manifest::ProbeSpec;

    /// 内置 manifest 必须含 4 件套（minGW + node + python + git），且新运行时带 probe / zip。
    #[test]
    fn builtin_manifest_has_all_four_runtimes() {
        let m = Manifest::builtin().expect("内置 manifest 必须合法");
        assert!(m.toolchains.contains_key("mingw64-cpp17"));
        assert!(m.toolchains.contains_key("node"));
        assert!(m.toolchains.contains_key("python"));
        assert!(m.toolchains.contains_key("git"));
        for id in ["node", "python", "git"] {
            let tc = &m.toolchains[id];
            assert_eq!(tc.archive_type, "zip", "[{id}] 应为 zip 绿色包");
            assert!(tc.probe.is_some(), "[{id}] 应有 probe 探测规格");
            assert!(tc.bins.len() >= 1, "[{id}] 应有 bins");
        }
        // 所有 installDir 落在合法根内（toolchains/ 或 runtimes/）
        for (id, tc) in &m.toolchains {
            let d = &tc.install_dir;
            assert!(!d.starts_with('/') && !d.starts_with('\\') && !d.contains(".."),
                "[{id}] installDir 越界：{d}");
        }
    }

    /// 系统探测：本机 PATH 上有 node/python/git 时 probe_system 应命中。
    #[test]
    fn probe_system_hits_when_on_path() {
        let m = Manifest::builtin().expect("manifest");
        for id in ["node", "python", "git"] {
            let probe = m.toolchains[id].probe.as_ref().unwrap().clone();
            if let Some((ver, dir)) = probe_system(&probe) {
                assert!(!ver.is_empty(), "[{id}] 版本非空");
                assert!(dir.ends_with(".exe") == false || dir.contains('\\') || dir.contains('/'),
                    "[{id}] 目录含分隔符：{dir}");
            }
            // 本机未装则不强制（CI/无该运行时环境也能过）
        }
    }

    /// 探测规格：git 的 bin 文件名应为 git（系统 PATH 命令名）。
    #[test]
    fn probe_bin_stem_resolves_command_name() {
        let p = ProbeSpec { bin: "mingw64/bin/git.exe".into(), args: vec!["--version".into()] };
        assert_eq!(Path::new(&p.bin).file_stem().unwrap(), "git");
        let pn = ProbeSpec { bin: "node.exe".into(), args: vec!["--version".into()] };
        assert_eq!(Path::new(&pn.bin).file_stem().unwrap(), "node");
    }

    /// zip_extract + flatten_extract_root：对真实 node 绿色包解压，node.exe 必须出现在解压根。
    #[test]
    fn zip_extract_and_flatten_node() {
        let zip = Path::new("../../.workbuddy/tmp/env-manifest/node-v22.14.0-win-x64.zip");
        if !zip.exists() {
            eprintln!("跳过：未找到 node 绿色包 {}", zip.display());
            return;
        }
        // 会真实运行 node.exe：与 abort 用例的白名单强杀互斥。
        let _node = crate::test_guard::node();
        let dest = std::env::temp_dir().join("wte-zip-test-node");
        let _ = fs::remove_dir_all(&dest);
        fs::create_dir_all(&dest).unwrap();
        zip_extract(zip, &dest).expect("zip 解压");
        flatten_extract_root(&dest).expect("flatten");
        assert!(dest.join("node.exe").is_file(), "flatten 后 node.exe 应在解压根");
        // 运行 node --version 验证绿色包可用
        let out = std::process::Command::new(dest.join("node.exe"))
            .arg("--version").output().expect("node --version");
        assert!(out.status.success());
        let ver = String::from_utf8_lossy(&out.stdout).trim().to_string();
        assert!(ver.starts_with("v22.14.0"), "node 版本应为 v22.14.0，实得 {ver}");
        let _ = fs::remove_dir_all(&dest);
    }
}
