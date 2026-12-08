//! evolve/compile.rs — 沙箱内强制变异编译与自测。
//!
//! 铁律：**只有沙箱里的版本 100% 编译通过 + 自动化测试全绿，才允许进入补丁打包。**
//! 所有子进程都在影子沙箱目录内执行，`CARGO_TARGET_DIR` 指向沙箱独立 target，
//! 绝不触碰活源码 `target/release/web-to-exe.exe`。

use crate::error::AppError;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::Emitter;

/// 沙箱内 SEARCH/REPLACE 轮数上限（防主脑死循环改坏自己）。
pub const MAX_MUTATE_ROUNDS: u32 = 20;
/// `cargo check --release` 看门狗：沙箱是全新 target，首次全量编译可能超过 3 分钟，
/// 自动回路会在每次 edit 后跑 check，故放宽到 10 分钟（只提上限，不收紧手动路径）。
const CHECK_TIMEOUT_SECS: u64 = 600;
const TEST_TIMEOUT_SECS: u64 = 900;
const BUILD_TIMEOUT_SECS: u64 = 1800;

/// 一次编译/自测/构建的结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileOutcome {
    pub ok: bool,
    pub stage: String,
    pub exit_code: Option<i32>,
    pub tail: String,
}

fn cargo_bin() -> PathBuf {
    if let Some(home) = dirs::home_dir() {
        let name = if cfg!(windows) { "cargo.exe" } else { "cargo" };
        let p = home.join(".cargo").join("bin").join(name);
        if p.is_file() {
            return p;
        }
    }
    PathBuf::from("cargo")
}

fn resolve_npm() -> PathBuf {
    let names: &[&str] = if cfg!(windows) {
        &["npm.cmd", "npm.exe", "npm"]
    } else {
        &["npm"]
    };
    if let Some(node) = crate::toolchain::preferred_node() {
        if let Some(dir) = node.parent() {
            for &n in names {
                let p = dir.join(n);
                if p.is_file() {
                    return p;
                }
            }
        }
    }
    if let Ok(path) = std::env::var("PATH") {
        for raw in path.split(if cfg!(windows) { ';' } else { ':' }) {
            let dir = Path::new(raw.trim());
            if !dir.is_dir() {
                continue;
            }
            for &n in names {
                let p = dir.join(n);
                if p.is_file() {
                    return p;
                }
            }
        }
    }
    PathBuf::from(if cfg!(windows) { "npm.cmd" } else { "npm" })
}

/// 追加必要工具目录到 PATH（git / cargo bin / system32 / node 目录）。
fn augmented_path() -> String {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(home) = dirs::home_dir() {
        dirs.push(home.join(".cargo").join("bin"));
    }
    dirs.push(PathBuf::from(r"C:\Program Files\Git\cmd"));
    dirs.push(PathBuf::from(r"C:\Windows\System32"));
    dirs.push(PathBuf::from(r"C:\Windows"));
    if let Some(node) = crate::toolchain::preferred_node() {
        if let Some(d) = node.parent() {
            dirs.push(d.to_path_buf());
        }
    }
    let sep = if cfg!(windows) { ";" } else { ":" };
    let existing = std::env::var("PATH").unwrap_or_default();
    let mut parts: Vec<String> = dirs.iter().map(|d| d.to_string_lossy().to_string()).collect();
    parts.push(existing);
    parts.join(sep)
}

/// 沙箱子进程公共环境：独立 target + 增强 PATH。
fn sandbox_env(session: &Path) -> Vec<(String, String)> {
    let target = crate::evolve::sandbox::target_dir(session);
    vec![
        ("CARGO_TARGET_DIR".to_string(), target.to_string_lossy().to_string()),
        ("PATH".to_string(), augmented_path()),
    ]
}

fn spawn_configured(cmd: &mut Command) {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
}

/// 强杀进程树（Windows taskkill /T /F；非 Windows 直接 kill）。
fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut c = Command::new("taskkill");
        c.args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(0x0800_0000);
        let _ = c.output();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill").args(["-9", &pid.to_string()]).output();
    }
}

/// 阻塞执行命令并流式回传日志，超时强杀。返回结构化结果（不 panic）。
/// `app=None` 时只捕获输出不 emit（供测试/无 UI 环境跑真实门禁）。
fn run_streaming(
    app: Option<&tauri::AppHandle>,
    mut cmd: Command,
    stage: &str,
    timeout_secs: u64,
) -> CompileOutcome {
    spawn_configured(&mut cmd);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return CompileOutcome {
                ok: false,
                stage: stage.to_string(),
                exit_code: None,
                tail: format!("无法启动进程：{e}"),
            }
        }
    };
    let app = app.cloned();
    let lines = Arc::new(Mutex::new(Vec::<String>::new()));
    let mut handles = Vec::new();
    let pipes: Vec<(String, Box<dyn std::io::Read + Send>)> = {
        let mut v = Vec::new();
        if let Some(p) = child.stdout.take() {
            v.push(("stdout".to_string(), Box::new(p) as Box<dyn std::io::Read + Send>));
        }
        if let Some(p) = child.stderr.take() {
            v.push(("stderr".to_string(), Box::new(p) as Box<dyn std::io::Read + Send>));
        }
        v
    };
    for (stream_name, pipe) in pipes {
        let app = app.clone();
        let lines = lines.clone();
        let stage = stage.to_string();
        handles.push(std::thread::spawn(move || {
            use std::io::{BufRead, BufReader};
            let reader = BufReader::new(pipe);
            for raw in reader.lines() {
                let line = match raw {
                    Ok(l) => l,
                    Err(_) => break,
                };
                if let Some(a) = &app {
                    let _ = a.emit(
                        "evolve://log",
                        serde_json::json!({ "stage": stage, "stream": stream_name, "line": line }),
                    );
                }
                if let Ok(mut v) = lines.lock() {
                    v.push(line);
                    if v.len() > 80 {
                        v.remove(0);
                    }
                }
            }
        }));
    }

    // 看门狗等待：到点未退 → 杀树
    let status = {
        let start = Instant::now();
        loop {
            if let Some(st) = child.try_wait().ok().flatten() {
                break Some(st);
            }
            if start.elapsed().as_secs() >= timeout_secs {
                kill_tree(child.id());
                let _ = child.wait();
                break None;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    };
    for h in handles {
        let _ = h.join();
    }

    let tail: Vec<String> = lines
        .lock()
        .map(|v| v.iter().rev().take(40).cloned().rev().collect())
        .unwrap_or_default();
    match status {
        Some(st) => CompileOutcome {
            ok: st.success(),
            stage: stage.to_string(),
            exit_code: st.code(),
            tail: tail.join("\n"),
        },
        None => CompileOutcome {
            ok: false,
            stage: stage.to_string(),
            exit_code: None,
            tail: {
                let mut t = tail;
                t.push(format!("【看门狗】{stage} 超过 {timeout_secs}s 未完成，已强杀"));
                t.join("\n")
            },
        },
    }
}

fn repo_src_tauri(session: &Path) -> PathBuf {
    crate::evolve::sandbox::repo_dir(session).join("app").join("src-tauri")
}

fn repo_app(session: &Path) -> PathBuf {
    crate::evolve::sandbox::repo_dir(session).join("app")
}

/// 沙箱内 `cargo check --release --offline`。
#[tauri::command]
pub async fn evolve_compile_check(app: tauri::AppHandle) -> Result<CompileOutcome, AppError> {
    let s = crate::evolve::current_session()?;
    let session = PathBuf::from(&s.session_dir);
    let mut cmd = Command::new(cargo_bin());
    cmd.args(["check", "--release", "--offline"])
        .current_dir(repo_src_tauri(&session));
    for (k, v) in sandbox_env(&session) {
        cmd.env(k, v);
    }
    let stage = "check".to_string();
    let out = tokio::task::spawn_blocking(move || run_streaming(Some(&app), cmd, &stage, CHECK_TIMEOUT_SECS))
        .await
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let _ = crate::evolve::note_state(out.stage.clone());
    Ok(out)
}

/// 与 `evolve_compile_check` 相同，但不 emit 日志（供无 UI 环境的测试/冒烟跑真实门禁）。
pub(crate) async fn evolve_compile_check_nostream(
    session_dir: std::path::PathBuf,
) -> Result<CompileOutcome, AppError> {
    let session = std::path::PathBuf::from(session_dir);
    let mut cmd = Command::new(cargo_bin());
    cmd.args(["check", "--release", "--offline"])
        .current_dir(repo_src_tauri(&session));
    for (k, v) in sandbox_env(&session) {
        cmd.env(k, v);
    }
    let stage = "check".to_string();
    let out = tokio::task::spawn_blocking(move || run_streaming(None, cmd, &stage, CHECK_TIMEOUT_SECS))
        .await
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let _ = crate::evolve::note_state(out.stage.clone());
    Ok(out)
}

/// 沙箱内 `cargo test --lib --release --offline`（自动化测试全绿门禁）。
#[tauri::command]
pub async fn evolve_compile_test(app: tauri::AppHandle) -> Result<CompileOutcome, AppError> {
    let s = crate::evolve::current_session()?;
    let session = PathBuf::from(&s.session_dir);
    let mut cmd = Command::new(cargo_bin());
    cmd.args(["test", "--lib", "--release", "--offline"])
        .current_dir(repo_src_tauri(&session));
    for (k, v) in sandbox_env(&session) {
        cmd.env(k, v);
    }
    let stage = "test".to_string();
    let out = tokio::task::spawn_blocking(move || run_streaming(Some(&app), cmd, &stage, TEST_TIMEOUT_SECS))
        .await
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let _ = crate::evolve::note_state(out.stage.clone());
    Ok(out)
}

/// 沙箱内 `npm run build`（前端类型检查 + vite 产物，供 cargo 的 generate_context 嵌入）。
#[tauri::command]
pub async fn evolve_frontend_build(app: tauri::AppHandle) -> Result<CompileOutcome, AppError> {
    let s = crate::evolve::current_session()?;
    let session = PathBuf::from(&s.session_dir);
    crate::evolve::sandbox::ensure_node_modules(&session)?;
    let mut cmd = Command::new(resolve_npm());
    cmd.args(["run", "build"]).current_dir(repo_app(&session));
    for (k, v) in sandbox_env(&session) {
        cmd.env(k, v);
    }
    let stage = "frontend-build".to_string();
    let out = tokio::task::spawn_blocking(move || run_streaming(Some(&app), cmd, &stage, BUILD_TIMEOUT_SECS))
        .await
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let _ = crate::evolve::note_state(out.stage.clone());
    Ok(out)
}

/// 用项目 updater 私钥对沙箱重建的 raw exe 做 minisign prehashed 签名。
/// 私钥来源：`TAURI_SIGNING_PRIVATE_KEY` 环境变量 → `~/.tauri/webtoexe-nopass.key`。
pub fn sign_exe(exe_path: &Path) -> Result<PathBuf, AppError> {
    let raw = std::env::var("TAURI_SIGNING_PRIVATE_KEY").ok().or_else(|| {
        dirs::home_dir()
            .and_then(|h| std::fs::read_to_string(h.join(".tauri").join("webtoexe-nopass.key")).ok())
    });
    let raw = raw.ok_or_else(|| {
        AppError::new(
            "EVOLVE_NO_SIGNING_KEY",
            "未找到 updater 签名私钥，无法为进化产物签名",
        )
    })?;
    let content = crate::gateway::integrity::decode_key_file(raw.trim());
    let sk = minisign::SecretKeyBox::from_string(&content)
        .and_then(|skb| skb.into_secret_key(Some(String::new())))
        .map_err(|e| AppError::new("EVOLVE_SIGN_FAILED", "私钥解析失败").with_detail(e.to_string()))?;
    let pk = minisign::PublicKey::from_secret_key(&sk)
        .map_err(|e| AppError::new("EVOLVE_SIGN_FAILED", "公钥派生失败").with_detail(e.to_string()))?;
    let file = std::fs::File::open(exe_path)
        .map_err(|e| AppError::new("EVOLVE_SIGN_FAILED", "打开进化产物失败").with_detail(e.to_string()))?;
    let sig = minisign::sign(Some(&pk), &sk, file, None, None)
        .map_err(|e| AppError::new("EVOLVE_SIGN_FAILED", "签名失败").with_detail(e.to_string()))?;
    let sig_path = exe_path.with_extension("sig");
    std::fs::write(&sig_path, sig.to_string())
        .map_err(|e| AppError::new("EVOLVE_SIGN_FAILED", "写入签名失败").with_detail(e.to_string()))?;
    Ok(sig_path)
}

/// 打包自进化补丁 patch.zip：前端构建 → cargo build --release → 签名 → 组装。
///
/// 产物：`%APPDATA%/WebToExeLhm/evolve/<session>.patch.zip`。
#[tauri::command]
pub async fn evolve_build_patch(app: tauri::AppHandle) -> Result<crate::evolve::EvolveSession, AppError> {
    let s = crate::evolve::current_session()?;
    let session = PathBuf::from(&s.session_dir);

    // ① 前端构建（vite 产物供 generate_context 嵌入）
    let fb = {
        let app = app.clone();
        let session = session.clone();
        let mut cmd = Command::new(resolve_npm());
        cmd.args(["run", "build"]).current_dir(repo_app(&session));
        for (k, v) in sandbox_env(&session) {
            cmd.env(k, v);
        }
        let stage = "frontend-build".to_string();
        tokio::task::spawn_blocking(move || run_streaming(Some(&app), cmd, &stage, BUILD_TIMEOUT_SECS))
            .await
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?
    };
    if !fb.ok {
        return Err(AppError::new("EVOLVE_FRONTEND_FAILED", "沙箱前端构建失败").with_detail(fb.tail));
    }

    // ② cargo build --release（产出 raw exe）
    let cb = {
        let app = app.clone();
        let session = session.clone();
        let mut cmd = Command::new(cargo_bin());
        cmd.args(["build", "--release", "--offline"])
            .current_dir(repo_src_tauri(&session));
        for (k, v) in sandbox_env(&session) {
            cmd.env(k, v);
        }
        let stage = "build".to_string();
        tokio::task::spawn_blocking(move || run_streaming(Some(&app), cmd, &stage, BUILD_TIMEOUT_SECS))
            .await
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?
    };
    if !cb.ok {
        return Err(AppError::new("EVOLVE_BUILD_FAILED", "沙箱 cargo build 失败").with_detail(cb.tail));
    }

    // ③ 签名 raw exe
    let exe = crate::evolve::sandbox::target_dir(&session)
        .join("release")
        .join(if cfg!(windows) { "web-to-exe.exe" } else { "web-to-exe" });
    if !exe.is_file() {
        return Err(AppError::new("EVOLVE_BUILD_NO_EXE", "沙箱未产出 web-to-exe.exe"));
    }
    let sig = sign_exe(&exe)?;

    // ④ 变更清单 + diff
    let changed = crate::evolve::sandbox::changed_files(&session)?;
    let diff_text = crate::evolve::sandbox::git_diff_text(&session)?;
    let mut files = Vec::new();
    let mut changed_pairs = Vec::new();
    let repo = crate::evolve::sandbox::repo_dir(&session);
    for cf in &changed {
        let action = crate::evolve::manifest::action_of_status(&cf.status);
        if action == "del" {
            files.push(crate::evolve::manifest::PatchFile {
                path: cf.path.clone(),
                sha256: String::new(),
                action: "del".into(),
            });
            continue;
        }
        let abs = crate::evolve::sandbox::resolve_inside(&repo, &cf.path)?;
        if abs.is_file() {
            let hash = crate::evolve::manifest::sha256_file(&abs)?;
            files.push(crate::evolve::manifest::PatchFile {
                path: cf.path.clone(),
                sha256: hash,
                action: action.into(),
            });
            changed_pairs.push((cf.path.clone(), abs));
        }
    }
    if files.is_empty() {
        return Err(AppError::new("EVOLVE_NO_CHANGES", "影子沙箱没有任何源码变更，无需进化"));
    }

    // ⑤ manifest + patch.zip
    let manifest = crate::evolve::manifest::PatchManifest {
        schema_version: crate::evolve::manifest::PATCH_SCHEMA_VERSION,
        from_version: env!("CARGO_PKG_VERSION").to_string(),
        to_version: env!("CARGO_PKG_VERSION").to_string(),
        session_id: s.id.clone(),
        created_at: crate::evolve::now_secs(),
        files,
        artifact_exe: crate::evolve::manifest::EXE_ENTRY.into(),
        artifact_sig: crate::evolve::manifest::SIG_ENTRY.into(),
    };
    let out_path = crate::evolve::state_dir().join(format!("{}.patch.zip", s.id));
    crate::evolve::manifest::write_patch_zip(&out_path, &manifest, &changed_pairs, &diff_text, &exe, &sig)?;

    let mut ns = s.clone();
    ns.state = "awaiting_approval".into();
    ns.patch_zip = Some(out_path.to_string_lossy().to_string());
    let saved = crate::evolve::update_session(ns)?;
    let _ = app.emit(
        "evolve://approval",
        serde_json::json!({ "session": saved, "message": "老板，为了支持更强大的能力，我给自己做了一次升级手术，需要重启以应用更新，是否现在重启？" }),
    );
    Ok(saved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sandbox_env_points_target_inside_sandbox() {
        let session = Path::new(r"C:\Users\u\AppData\Roaming\WebToExeLhm\evolve_sandbox\session-1");
        let env = sandbox_env(session);
        let target = env
            .iter()
            .find(|(k, _)| k == "CARGO_TARGET_DIR")
            .map(|(_, v)| v.clone())
            .unwrap();
        assert_eq!(
            target.replace('\\', "/"),
            "C:/Users/u/AppData/Roaming/WebToExeLhm/evolve_sandbox/session-1/target"
        );
        let path = env.iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.clone()).unwrap();
        assert!(path.to_lowercase().contains("git"));
        assert!(path.to_lowercase().contains("cargo"));
    }

    #[test]
    fn cargo_bin_resolves_to_something() {
        let b = cargo_bin();
        assert!(b.to_string_lossy().contains("cargo"));
    }
}
