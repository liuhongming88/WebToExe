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
        let installs = state.installs.lock().unwrap();
        if installs.contains_key(&id) {
            return Ok(InstallAccepted { accepted: false });
        }
    }
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut installs = state.installs.lock().unwrap();
        installs.insert(id.clone(), cancel.clone());
    }

    let manifest = state.manifest.clone();
    let mgr = ToolchainManager::new();
    let handle = app.clone();

    tauri::async_runtime::spawn(async move {
        // install() 内部统一发射 toolchain://done（ready/error/missing），此处不再重复发
        let _ = mgr
            .install(&id, &manifest, cancel.clone(), &handle)
            .await;
        let installs = handle.state::<AppState>();
        installs.installs.lock().unwrap().remove(&id);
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
    if state.installs.lock().unwrap().contains_key(&id) {
        return Err(AppError::internal().with_detail("工具链安装进行中，暂不能卸载"));
    }
    let mgr = ToolchainManager::new();
    let freed_bytes = mgr.uninstall(&id)?;
    Ok(UninstallResult { ok: true, freed_bytes })
}

/// cancel_toolchain_install({ id }) -> { ok }
#[tauri::command]
pub async fn cancel_toolchain_install(
    state: tauri::State<'_, AppState>,
    id: String,
) -> Result<SimpleOk, AppError> {
    let installs = state.installs.lock().unwrap();
    if let Some(flag) = installs.get(&id) {
        flag.store(true, Ordering::Relaxed);
        Ok(SimpleOk { ok: true })
    } else {
        Ok(SimpleOk { ok: false })
    }
}
