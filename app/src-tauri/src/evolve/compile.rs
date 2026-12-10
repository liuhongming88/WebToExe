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

/// 确保沙箱前端产物 `app/dist` 存在（Tauri `generate_context!` 编译期要求 frontendDist 存在）。
/// 确保沙箱构建产物齐备（Tauri `generate_context!`/build script 在编译期要求：
/// ① `frontendDist`（`app/dist`）存在；② `externalBin` launcher 在
/// `src-tauri/target/release/wte-evolve-launcher.exe-<triple>.exe` 存在）。
/// 沙箱是 git clone，不含 gitignore 的构建产物 → 基线 `cargo check` 必失败，模型再改也过不了。
/// 幂等：dist「完整」才跳过，半套则重构建；launcher 从活仓库复制（发行版无源码时无 launcher 可复制，报错提示）。
fn ensure_build_artifacts(session: &Path) -> Result<(), AppError> {
    let app = repo_app(session);

    // ① 前端产物 dist：必须「完整」才算齐备。之前只判 index.html 存在，一旦沙箱在
    // 活仓库 npm build 进行中复制/构建出半套 dist（index.html 在、assets 不齐），
    // generate_context! 会在基线 check 就失败，模型再改源码也过不了——这正是 2026-12-10
    // 冒烟卡死的根因。改成「index.html + assets 非空」双条件，半套就重构建。
    let dist = app.join("dist");
    let dist_ok = dist.join("index.html").exists()
        && dist.join("assets").is_dir()
        && std::fs::read_dir(dist.join("assets"))
            .map(|mut d| d.next().is_some())
            .unwrap_or(false);
    if !dist_ok {
        crate::evolve::sandbox::ensure_node_modules(session)?;
        let mut cmd = Command::new(resolve_npm());
        cmd.args(["run", "build"]).current_dir(&app);
        for (k, v) in sandbox_env(session) {
            cmd.env(k, v);
        }
        let out = cmd
            .output()
            .map_err(|e| AppError::internal().with_detail(format!("无法启动 npm run build：{e}")))?;
        if !out.status.success() {
            let tail: String = String::from_utf8_lossy(&out.stderr).chars().take(1200).collect();
            return Err(AppError::new("EVOLVE_NO_DIST", format!("沙箱前端构建失败：{tail}")));
        }
    }

    // ② externalBin launcher：Tauri build script 按 target triple 在 src-tauri/target/release 查找
    let launcher_dir = app.join("src-tauri").join("target").join("release");
    let launcher_needed = launcher_dir
        .read_dir()
        .map(|mut d| d.any(|e| {
            e.map(|x| {
                let n = x.file_name().to_string_lossy().to_string();
                n.starts_with("wte-evolve-launcher.exe-") && n.ends_with(".exe")
            })
            .unwrap_or(false)
        }))
        .unwrap_or(false);
    if !launcher_needed {
        let Some(live) = crate::evolve::sandbox::live_repo_root() else {
            return Err(AppError::new(
                "EVOLVE_NO_LAUNCHER",
                "沙箱缺 externalBin 启动器且无活仓库可复制（发行版需先绑定源码目录并构建过 launcher）",
            ));
        };
        let live_launcher_dir = live.join("app").join("src-tauri").join("target").join("release");
        let copied = live_launcher_dir
            .read_dir()
            .map_err(|e| AppError::internal().with_detail(format!("读活仓库 launcher 目录失败：{e}")))?
            .filter_map(|e| e.ok())
            .find_map(|e| {
                let n = e.file_name().to_string_lossy().to_string();
                if n.starts_with("wte-evolve-launcher.exe-") && n.ends_with(".exe") {
                    Some((e.path(), n))
                } else {
                    None
                }
            })
            .map(|(src, n)| {
                std::fs::create_dir_all(&launcher_dir).ok();
                std::fs::copy(src, launcher_dir.join(&n))
                    .map_err(|x| AppError::internal().with_detail(format!("复制 launcher 失败：{x}")))
            })
            .transpose()?
            .is_some();
        if !copied {
            return Err(AppError::new(
                "EVOLVE_NO_LAUNCHER",
                "活仓库未找到已构建的 wte-evolve-launcher.exe-<triple>.exe（请先 `cargo build --release` 构建 launcher）",
            ));
        }
    }

    // ③ resources 下被 .gitignore 忽略的构建产物（web-to-exe.sig、bin/*.dll、apk-signing-key.pem 等）。
    // Tauri build/updater 在编译期要求这些文件存在；一次性从活仓库复制，避免逐个补漏。
    if let Some(live) = crate::evolve::sandbox::live_repo_root() {
        copy_ignored_resources(&live, session)?;
    }

    Ok(())
}

/// 复制活仓库 `resources/` 下被 .gitignore 忽略的构建产物到沙箱（幂等：已存在跳过）。
/// 用 `git ls-files --others --ignored --exclude-standard` 精确列出，不碰 target/node_modules。
fn copy_ignored_resources(live: &Path, session: &Path) -> Result<(), AppError> {
    let git = crate::evolve::sandbox::git_bin();
    let out = Command::new(&git)
        .current_dir(live)
        .args([
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--",
            "app/src-tauri/resources",
        ])
        .output()
        .map_err(|e| AppError::internal().with_detail(format!("git ls-files --ignored 失败：{e}")))?;
    if !out.status.success() {
        return Ok(()); // 非 git 环境或异常：跳过（dist/launcher 已尽力）
    }
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let rel = line.trim();
        if rel.is_empty() {
            continue;
        }
        let src = live.join(rel);
        // rel 相对仓库根（如 app/src-tauri/resources/web-to-exe.sig），必须落到沙箱仓库根，
        // 不能再用 repo_app(session)（那会拼出 repo/app/app/... 的双层 app——2026-12-10 冒烟
        // 因此把资源拷进了 app/app/，真正要的 resources/ 永远缺失，基线 check 必失败）。
        let dst = crate::evolve::sandbox::repo_dir(session).join(rel);
        if !src.is_file() {
            continue;
        }
        // 覆盖式复制：若上次复制发生在活仓库构建中途（sig/dist 半成品），这次重新同步，
        // 避免沙箱留着过期/残缺的构建产物导致基线 check 永久失败。
        if let Some(p) = dst.parent() {
            std::fs::create_dir_all(p).ok();
        }
        std::fs::copy(&src, &dst)
            .map_err(|e| AppError::internal().with_detail(format!("复制 {rel} 失败：{e}")))?;
    }
    Ok(())
}

/// 沙箱内 `cargo check --release --offline`。
#[tauri::command]
pub async fn evolve_compile_check(app: tauri::AppHandle) -> Result<CompileOutcome, AppError> {
    let s = crate::evolve::current_session()?;
    let session = PathBuf::from(&s.session_dir);
    // 基线前置：Tauri generate_context/build script 需构建产物齐备（dist + externalBin launcher）。
    tokio::task::spawn_blocking({
        let session = session.clone();
        move || ensure_build_artifacts(&session)
    })
    .await
    .map_err(|e| AppError::internal().with_detail(e.to_string()))??;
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
    tokio::task::spawn_blocking({
        let session = session.clone();
        move || ensure_build_artifacts(&session)
    })
    .await
    .map_err(|e| AppError::internal().with_detail(e.to_string()))??;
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

/// 通用构建链检查（自研 build_chain）：对**任意项目**自动探测 cargo/dotnet/go/npm/tsc/cmake/make/py，
/// 跑最接近真实编译的那条的「检查档」，把结构化错误回灌成可读文本。
///
/// 供非 WebToExe 仓库的自进化/编码 agent 使用；WebToExe 自进化（cargo 专用路径，
/// `--release --offline` + 独立 target）仍走 `evolve_compile_check*`，不受影响。
pub(crate) async fn run_generic_build_check(
    session_dir: std::path::PathBuf,
) -> Result<CompileOutcome, AppError> {
    let repo = crate::evolve::sandbox::repo_dir(&session_dir);
    let chains = crate::evolve::build_chain::detect_build_chain(&repo);
    if chains.is_empty() {
        return Ok(CompileOutcome {
            ok: false,
            stage: "detect".into(),
            exit_code: None,
            tail: "未检测到可编译项目（Cargo.toml / *.csproj / go.mod / package.json build 脚本 / \
                   tsconfig.json / CMakeLists.txt / Makefile / pyproject.toml 都没有）"
                .into(),
        });
    }
    let chain = chains[0].clone();
    let repo2 = repo.clone();
    let chain2 = chain.clone();
    let res = tokio::task::spawn_blocking(move || {
        crate::evolve::build_chain::run_build_chain(&repo2, &chain2, false)
    })
    .await
    .map_err(|e| AppError::internal().with_detail(e.to_string()))?;

    let verdict = crate::evolve::build_chain::build_verdict(&res);
    let err_text = crate::evolve::build_chain::format_build_errors(&res.all_errors, 30);
    let mut tail = format!("【{}】{}\n{}", chain.name, verdict, err_text);
    if !res.ok && err_text.is_empty() && !res.detail.is_empty() {
        tail.push_str("\n");
        tail.push_str(&res.detail.chars().rev().take(3000).collect::<String>().chars().rev().collect::<String>());
    }
    Ok(CompileOutcome {
        ok: res.ok,
        stage: "generic-check".into(),
        exit_code: if res.ok { Some(0) } else { Some(1) },
        tail,
    })
}

/// 沙箱内 `cargo test --lib --release --offline`（自动化测试全绿门禁）。
#[tauri::command]
pub async fn evolve_compile_test(app: tauri::AppHandle) -> Result<CompileOutcome, AppError> {
    let s = crate::evolve::current_session()?;
    let session = PathBuf::from(&s.session_dir);
    tokio::task::spawn_blocking({
        let session = session.clone();
        move || ensure_build_artifacts(&session)
    })
    .await
    .map_err(|e| AppError::internal().with_detail(e.to_string()))??;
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

/// 与 `evolve_compile_test` 相同，但不 emit 日志（供 CLI/测试跑真实 test 门禁）。
pub(crate) async fn evolve_compile_test_nostream(
    session_dir: std::path::PathBuf,
) -> Result<CompileOutcome, AppError> {
    let session = std::path::PathBuf::from(session_dir);
    tokio::task::spawn_blocking({
        let session = session.clone();
        move || ensure_build_artifacts(&session)
    })
    .await
    .map_err(|e| AppError::internal().with_detail(e.to_string()))??;
    let mut cmd = Command::new(cargo_bin());
    cmd.args(["test", "--lib", "--release", "--offline"])
        .current_dir(repo_src_tauri(&session));
    for (k, v) in sandbox_env(&session) {
        cmd.env(k, v);
    }
    let stage = "test".to_string();
    let out = tokio::task::spawn_blocking(move || run_streaming(None, cmd, &stage, TEST_TIMEOUT_SECS))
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
