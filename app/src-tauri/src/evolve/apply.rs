//! evolve/apply.rs — 人类授权应用补丁 + 启动器调度（崩溃回滚的最后一环）。
//!
//! 铁律：本模块是**唯一**被允许写活安装目录 `web-to-exe.exe` 的路径，且只有人类
//! 在最高级别通知里点【立即重启】才会触发（`evolve_approve_apply` 只注册给前端，
//! 绝不出现在主脑 toolRegistry，AI 无法调用）。应用前先验签 + 校验补丁包完整性。

use crate::error::AppError;
use serde::Serialize;
use std::path::{Path, PathBuf};

/// 启动器前缀（安装态可能带 target triple，如 `wte-evolve-launcher-x86_64-pc-windows-msvc.exe`）。
pub const LAUNCHER_PREFIX: &str = "wte-evolve-launcher";
/// dev 态兜底名（cargo 自动发现的 `src/bin/evolve_launcher.rs` → `evolve_launcher.exe`）。
pub const LAUNCHER_DEV_NAME: &str = "evolve_launcher.exe";

/// 交易文件：主程序写、启动器读。启动器据此做「备份 → 替换 → 拉起 → 崩溃回滚」。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyTransaction {
    pub session_id: String,
    pub live_exe: String,
    pub new_exe: String,
    pub new_sig: String,
    pub backup_path: String,
    pub grace_ms: u64,
    pub result_path: String,
}

fn tx_path(session_id: &str) -> PathBuf {
    crate::evolve::state_dir().join(format!("{session_id}.tx.json"))
}

/// 在目录内定位启动器：优先 `wte-evolve-launcher*.exe`（最短名优先），
/// dev 态回退 `evolve_launcher.exe`。
fn find_launcher(dir: &Path) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let p = e.path();
            let name = p.file_name().map(|n| n.to_string_lossy().to_string())?;
            if name.starts_with(LAUNCHER_PREFIX) && name.ends_with(".exe") && p.is_file() {
                candidates.push(p);
            }
        }
    }
    candidates.sort_by_key(|p| p.file_name().map(|n| n.len()).unwrap_or(usize::MAX));
    if let Some(p) = candidates.into_iter().next() {
        return Some(p);
    }
    let dev = dir.join(LAUNCHER_DEV_NAME);
    dev.is_file().then_some(dev)
}

/// 从 patch.zip 解出补丁 exe/sig 到 `%APPDATA%/WebToExeLhm/evolve/<session>/apply/`。
fn extract_artifact(session_id: &str, patch_zip: &Path) -> Result<(PathBuf, PathBuf), AppError> {
    use std::io::Read;
    let file = std::fs::File::open(patch_zip)
        .map_err(|e| AppError::new("EVOLVE_PATCH_OPEN", "无法打开补丁包").with_detail(e.to_string()))?;
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|e| AppError::new("EVOLVE_PATCH_BAD", "补丁包损坏").with_detail(e.to_string()))?;
    let dir = crate::evolve::state_dir().join(session_id).join("apply");
    std::fs::create_dir_all(&dir)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;

    let mut extract = |entry: &str, name: &str| -> Result<PathBuf, AppError> {
        let mut zf = zip
            .by_name(entry)
            .map_err(|_| AppError::new("EVOLVE_PATCH_FILE_MISSING", format!("补丁包缺少 {entry}")))?;
        let mut bytes = Vec::new();
        zf.read_to_end(&mut bytes)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        let out = dir.join(name);
        std::fs::write(&out, &bytes)
            .map_err(|e| AppError::internal().with_detail(format!("写入 {name} 失败：{e}")))?;
        Ok(out)
    };
    let exe = extract(crate::evolve::manifest::EXE_ENTRY, "web-to-exe.exe")?;
    let sig = extract(crate::evolve::manifest::SIG_ENTRY, "web-to-exe.sig")?;
    Ok((exe, sig))
}

/// 应用前完整性核验：manifest 文件哈希 + 补丁 exe 验签，任何一步不过即拒绝。
fn verify_patch(patch_zip: &Path, exe: &Path, sig: &Path) -> Result<(), AppError> {
    let m = crate::evolve::manifest::read_manifest_from_zip(patch_zip)?;
    crate::evolve::manifest::verify_manifest_files(patch_zip, &m)?;
    crate::gateway::integrity::verify_exe_with(exe, sig)
        .map_err(|e| AppError::new("EVOLVE_SIG_BAD", "进化产物验签失败，已拒绝应用").with_detail(e))?;
    Ok(())
}

/// 人类【立即重启】入口：验签 → 解包 → 写交易文件 → 拉起启动器 → 退出主程序。
/// 备份与替换由启动器在「主进程退出、文件锁释放后」执行，绝不在运行中自我覆盖。
#[tauri::command]
pub async fn evolve_approve_apply(app: tauri::AppHandle) -> Result<(), AppError> {
    let s = crate::evolve::current_session()?;
    let patch_zip = s
        .patch_zip
        .as_ref()
        .map(PathBuf::from)
        .ok_or_else(|| AppError::new("EVOLVE_NO_PATCH", "尚未生成补丁包，无法应用"))?;
    if !patch_zip.is_file() {
        return Err(AppError::new("EVOLVE_NO_PATCH", "补丁包不存在，请重新打包"));
    }

    // L7 设计 D4：写活 exe 前必须再过一次 security::gate 的人类一次性 Token。
    // 前端弹窗点击只是「发起」；后端这里才是最终闸门，即使完全访问权限也必须人工确认
    // （gate::needs_confirm_even_full 已把 self_evolve_apply 列入强制确认）。
    let (_op_id, rx) = crate::security::gate::request_approval(
        &app,
        "self_evolve_apply",
        &format!(
            "应用自进化补丁 {}：将备份当前 exe 并替换，60 秒内崩溃自动回滚",
            s.id
        ),
    )?;
    let approved = tokio::time::timeout(std::time::Duration::from_secs(180), rx)
        .await
        .map_err(|_| {
            AppError::new(
                "EVOLVE_APPROVAL_TIMEOUT",
                "等待人类安全确认超时（180s），已取消应用补丁",
            )
        })?
        .unwrap_or(false);
    if !approved {
        return Err(AppError::new(
            "EVOLVE_APPROVAL_DENIED",
            "人类未授权本次应用（安全确认被拒绝），补丁未写入",
        ));
    }

    let (new_exe, new_sig) = extract_artifact(&s.id, &patch_zip)?;
    verify_patch(&patch_zip, &new_exe, &new_sig)?;

    let live_exe = std::env::current_exe()
        .map_err(|e| AppError::internal().with_detail(format!("定位当前 exe 失败：{e}")))?;
    let backup_path = live_exe.with_extension("bak");
    let result_path = crate::evolve::state_dir().join(format!("{}.result.json", s.id));

    let tx = ApplyTransaction {
        session_id: s.id.clone(),
        live_exe: live_exe.to_string_lossy().to_string(),
        new_exe: new_exe.to_string_lossy().to_string(),
        new_sig: new_sig.to_string_lossy().to_string(),
        backup_path: backup_path.to_string_lossy().to_string(),
        grace_ms: 60_000,
        result_path: result_path.to_string_lossy().to_string(),
    };
    let txp = tx_path(&s.id);
    if let Some(parent) = txp.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    std::fs::write(&txp, serde_json::to_string_pretty(&tx).map_err(|e| AppError::internal().with_detail(e.to_string()))?)
        .map_err(|e| AppError::internal().with_detail(format!("写交易文件失败：{e}")))?;

    let launcher = live_exe
        .parent()
        .and_then(find_launcher)
        .ok_or_else(|| {
            AppError::new(
                "EVOLVE_NO_LAUNCHER",
                "未找到启动器 wte-evolve-launcher（应与主程序同目录）",
            )
        })?;

    // 标记 applying，随后退出主程序，由启动器接管
    let mut ns = s.clone();
    ns.state = "applying".into();
    let _ = crate::evolve::update_session(ns);

    std::process::Command::new(&launcher)
        .arg(&txp)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| AppError::new("EVOLVE_LAUNCH_FAILED", "启动器拉起失败").with_detail(e.to_string()))?;

    app.exit(0);
    Ok(())
}

/// 放弃本次进化：标记 rejected 并清理影子沙箱（保留 patch.zip 与 result 供审计）。
#[tauri::command]
pub fn evolve_reject() -> Result<(), AppError> {
    let s = crate::evolve::current_session()?;
    let mut ns = s.clone();
    ns.state = "rejected".into();
    let _ = crate::evolve::update_session(ns);
    let session_dir = PathBuf::from(&s.session_dir);
    if session_dir.to_string_lossy().contains("evolve_sandbox") {
        let _ = std::fs::remove_dir_all(&session_dir);
    }
    Ok(())
}

/// 读最近一次进化结果（启动器写入的 `*.result.json`，供前端重启后展示）。
#[tauri::command]
pub fn evolve_result() -> Option<serde_json::Value> {
    let dir = crate::evolve::state_dir();
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return None;
    };
    for e in entries.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        if !p.file_name().map(|n| n.to_string_lossy().contains(".result.")).unwrap_or(false) {
            continue;
        }
        if let Ok(m) = p.metadata() {
            if let Ok(modified) = m.modified() {
                if best.as_ref().map(|(t, _)| modified > *t).unwrap_or(true) {
                    best = Some((modified, p));
                }
            }
        }
    }
    let (_, p) = best?;
    std::fs::read_to_string(&p).ok().and_then(|s| serde_json::from_str(&s).ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tx_path_is_inside_state_dir() {
        let p = tx_path("session-1");
        let s = p.to_string_lossy().replace('\\', "/");
        assert!(s.contains("evolve/session-1.tx.json"), "{s}");
    }

    #[test]
    fn launcher_constants_are_sane() {
        assert!(LAUNCHER_PREFIX.starts_with("wte-"));
        assert!(LAUNCHER_DEV_NAME.ends_with(".exe"));
    }
}
