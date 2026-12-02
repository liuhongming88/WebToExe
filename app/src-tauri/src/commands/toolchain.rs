//! 工具链相关命令。

use crate::error::AppError;
use crate::toolchain::{ToolchainManager, ToolchainStatus};
use crate::AppState;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::Manager;

#[derive(Debug, Serialize)]
pub struct InstallAccepted {
    pub accepted: bool,
}

#[derive(Debug, Serialize)]
pub struct SimpleOk {
    pub ok: bool,
}

/// get_toolchain_status({ id }) -> { state, version?, installPath?, error? }
#[tauri::command]
pub async fn get_toolchain_status(
    state: tauri::State<'_, AppState>,
    id: String,
) -> Result<ToolchainStatus, AppError> {
    let mgr = ToolchainManager::new();
    Ok(mgr.status(&id, &state.manifest))
}

/// 工具链下载源（首选 + 备用镜像），供前端「下载链接」展示（一键安装之外的直连下载入口）。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadSource {
    pub label: String,
    pub url: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolchainDownloads {
    pub id: String,
    pub display_name: String,
    pub version: String,
    pub size_bytes: u64,
    pub urls: Vec<DownloadSource>,
}

/// 按 URL 域名给下载源打人类可读标签（gitee/github/镜像一眼可辨）。
fn source_label(url: &str, default: &str) -> String {
    if url.contains("gitee.com") {
        "Gitee 镜像（国内快）".to_string()
    } else if url.contains("github.com") {
        "GitHub 官方".to_string()
    } else if url.contains("ghproxy") {
        "加速镜像".to_string()
    } else if url.contains("npmmirror") || url.contains("huaweicloud") {
        "国内镜像".to_string()
    } else {
        default.to_string()
    }
}

/// get_toolchain_downloads({ id }) -> { id, displayName, version, sizeBytes, urls:[{label,url}] }
/// 返回工具链下载源列表（首选 + 备用），前端展示可点击下载链接；安装仍走 install_toolchain 一键。
#[tauri::command]
pub fn get_toolchain_downloads(
    state: tauri::State<'_, AppState>,
    id: String,
) -> Result<ToolchainDownloads, AppError> {
    let spec = state
        .manifest
        .toolchains
        .get(&id)
        .ok_or_else(|| AppError::new("TOOLCHAIN_NOT_FOUND", format!("未找到工具链：{id}")))?;
    let mut urls = Vec::with_capacity(1 + spec.fallback_urls.len());
    urls.push(DownloadSource {
        label: source_label(&spec.download_url, "首选源"),
        url: spec.download_url.clone(),
    });
    for u in &spec.fallback_urls {
        urls.push(DownloadSource {
            label: source_label(u, "备用源"),
            url: u.clone(),
        });
    }
    Ok(ToolchainDownloads {
        id: spec.id.clone(),
        display_name: spec.display_name.clone(),
        version: spec.version.clone(),
        size_bytes: spec.size_bytes,
        urls,
    })
}

/// install_toolchain({ id }) -> { accepted }
/// 后台异步执行下载安装，事件流：toolchain://progress / toolchain://done
#[tauri::command]
pub async fn install_toolchain(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    id: String,
) -> Result<InstallAccepted, AppError> {
    // 已在安装中则拒绝重复
    {
        let installs = state.installs.lock().unwrap_or_else(|e| e.into_inner());
        if installs.contains_key(&id) {
            return Ok(InstallAccepted { accepted: false });
        }
    }
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut installs = state.installs.lock().unwrap_or_else(|e| e.into_inner());
        installs.insert(id.clone(), cancel.clone());
    }

    let manifest = state.manifest.clone();
    let mgr = ToolchainManager::new();
    let handle = app.clone();

    tauri::async_runtime::spawn(async move {
        // install() 内部统一发射 toolchain://done（ready/error/missing），此处不再重复发
        let _ = mgr.install(&id, &manifest, cancel.clone(), &handle).await;
        let installs = handle.state::<AppState>();
        installs
            .installs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
    });

    Ok(InstallAccepted { accepted: true })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallResult {
    pub ok: bool,
    pub freed_bytes: u64,
}

/// uninstall_toolchain({ id }) -> { ok, freedBytes }
///
/// 删除已安装的工具链目录并清除 installed.json 记录；安装进行中时拒绝卸载。
#[tauri::command]
pub async fn uninstall_toolchain(
    state: tauri::State<'_, AppState>,
    id: String,
) -> Result<UninstallResult, AppError> {
    if state
        .installs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains_key(&id)
    {
        return Err(AppError::internal().with_detail("工具链安装进行中，暂不能卸载"));
    }
    let mgr = ToolchainManager::new();
    let freed_bytes = mgr.uninstall(&id)?;
    Ok(UninstallResult {
        ok: true,
        freed_bytes,
    })
}

/// cancel_toolchain_install({ id }) -> { ok }
#[tauri::command]
pub async fn cancel_toolchain_install(
    state: tauri::State<'_, AppState>,
    id: String,
) -> Result<SimpleOk, AppError> {
    let installs = state.installs.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(flag) = installs.get(&id) {
        flag.store(true, Ordering::Relaxed);
        Ok(SimpleOk { ok: true })
    } else {
        Ok(SimpleOk { ok: false })
    }
}

/// 环境体检单项（前端「环境体检」面板）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvHealthItem {
    pub id: String,
    pub display_name: String,
    pub state: crate::toolchain::ToolchainState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub install_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// 环境体检清单（Node/Python/MinGW/Git 四件套）。
const HEALTH_IDS: [&str; 4] = ["node", "python", "git", "mingw64-cpp17"];

fn health_item(id: &str, manifest: &crate::toolchain::Manifest) -> EnvHealthItem {
    let mgr = ToolchainManager::new();
    let st = mgr.status(id, manifest);
    let display_name = manifest
        .toolchains
        .get(id)
        .map(|s| s.display_name.clone())
        .unwrap_or_else(|| id.to_string());
    EnvHealthItem {
        id: id.to_string(),
        display_name,
        state: st.state,
        version: st.version,
        install_path: st.install_path,
        error: st.error,
    }
}

/// get_env_health() -> [{ id, displayName, state, version?, installPath?, error? }]
/// 环境体检：Node / Python / Git / MinGW 四件套，只读探测，无下载副作用。
#[tauri::command]
pub fn get_env_health(state: tauri::State<'_, AppState>) -> Result<Vec<EnvHealthItem>, AppError> {
    Ok(HEALTH_IDS
        .iter()
        .map(|id| health_item(id, &state.manifest))
        .collect())
}

/// ensure_runtime({ id }) -> { state, version?, installPath?, error? }
/// 静默确保运行时就绪：已 Ready 直接返回；否则自动下载安装（无感，全程事件流）。
/// 供【一键获取大模型】(node)、【编译 Python】(python) 等触发点静默调用。
#[tauri::command]
pub async fn ensure_runtime(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    id: String,
) -> Result<crate::toolchain::ToolchainStatus, AppError> {
    let mgr = ToolchainManager::new();
    let st = mgr.status(&id, &state.manifest);
    if st.state == crate::toolchain::ToolchainState::Ready {
        return Ok(st);
    }
    // 去重：已在安装中则等待其完成（轮询状态，避免重复下载）
    if state
        .installs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains_key(&id)
    {
        for _ in 0..600 {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            let s = mgr.status(&id, &state.manifest);
            if s.state == crate::toolchain::ToolchainState::Ready {
                return Ok(s);
            }
            if !state
                .installs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains_key(&id)
            {
                break;
            }
        }
        return Ok(mgr.status(&id, &state.manifest));
    }
    let cancel = Arc::new(AtomicBool::new(false));
    state
        .installs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id.clone(), cancel.clone());
    let manifest = state.manifest.clone();
    let result = mgr.install(&id, &manifest, cancel.clone(), &app).await;
    state
        .installs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id);
    result?;
    Ok(mgr.status(&id, &state.manifest))
}

/// fix_all_env() -> [EnvHealthItem]
/// 一键修复：静默补齐所有缺失的运行时（顺序：node → python → git → mingw），
/// 返回修复后的完整体检清单。
#[tauri::command]
pub async fn fix_all_env(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<Vec<EnvHealthItem>, AppError> {
    let mgr = ToolchainManager::new();
    let ids = HEALTH_IDS.to_vec();
    let manifest = state.manifest.clone();
    for id in &ids {
        let id_str = *id;
        let st = mgr.status(id_str, &manifest);
        if st.state == crate::toolchain::ToolchainState::Ready {
            continue;
        }
        if state
            .installs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(id_str)
        {
            continue;
        }
        let cancel = Arc::new(AtomicBool::new(false));
        state
            .installs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id_str.to_string(), cancel.clone());
        let _ = mgr.install(id_str, &manifest, cancel.clone(), &app).await;
        state
            .installs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id_str);
    }
    Ok(ids
        .iter()
        .map(|id| health_item(id, &state.manifest))
        .collect())
}

/// 启动自动检测绿色运行时（第一战役）：
/// 主程序启动后延迟静默探测 node/python/git/mingw 缺失，对**缺失的 node**（核心依赖，
/// ~34MB）自动后台下载安装（无感）；python/git/mingw 是大包，交给体检面板「一键修复」，
/// 避免启动即吞 ~200MB。返回本次检测到的缺失清单（供前端体检面板实时刷新）。
///
/// 幂等：已 Ready / 已在安装中 的跳过。启动后 3s 延迟执行，不阻塞窗口创建。
#[tauri::command]
pub async fn startup_auto_ensure(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<Vec<EnvHealthItem>, AppError> {
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    let mgr = ToolchainManager::new();
    let manifest = state.manifest.clone();
    // 只自动安装 node（核心依赖：模型 Provider / 网关 / 网页插件）；其余留给面板一键修复
    let auto_ids = ["node"];
    for id in auto_ids {
        let st = mgr.status(id, &manifest);
        if st.state == crate::toolchain::ToolchainState::Ready {
            continue;
        }
        if state
            .installs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(id)
        {
            continue;
        }
        let cancel = Arc::new(AtomicBool::new(false));
        state
            .installs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.to_string(), cancel.clone());
        let _ = mgr.install(id, &manifest, cancel.clone(), &app).await;
        state
            .installs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
    }
    Ok(HEALTH_IDS
        .iter()
        .map(|id| health_item(id, &manifest))
        .collect())
}

/// runtime_bin_path({ id }) -> "C:\\...\\node.exe" ｜ 空
/// 解析运行时主 bin 绝对路径（内部安装或系统探测），供构建流水线注入局部 PATH / 绝对路径调用。
#[tauri::command]
pub fn runtime_bin_path(state: tauri::State<'_, AppState>, id: String) -> Result<String, AppError> {
    let mgr = ToolchainManager::new();
    match mgr.runtime_bin_path(&id, &state.manifest) {
        Ok(p) => Ok(p.to_string_lossy().to_string()),
        Err(_) => Ok(String::new()),
    }
}
