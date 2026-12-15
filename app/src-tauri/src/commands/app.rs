//! 应用信息、本地缓存管理与嵌入式子 Webview 管理命令。

use crate::error::AppError;
use crate::AppState;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

#[derive(Debug, Serialize)]
pub struct AppInfo {
    pub version: String,
    pub platform: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheClear {
    pub ok: bool,
    pub freed_bytes: u64,
}

/// open_firewall_port({ port }) -> { ok }
///
/// 以管理员权限给 Windows 防火墙添加入站放行规则（弹 UAC）。
/// 手机配对连不上最常见的原因是防火墙拦了网关入站端口；让用户自己进「高级安全防火墙」
/// 加规则门槛太高，这里用 `netsh advfirewall` + `Start-Process -Verb RunAs` 一键完成。
/// 注意：UAC 被拒绝时本命令仍返回 ok（无法感知用户在弹窗里的选择），前端提示语需说明这一点。
#[tauri::command]
pub async fn open_firewall_port(port: Option<u16>) -> Result<super::build::SimpleOk, AppError> {
    let port = port.unwrap_or_else(crate::gateway::active_port);
    let script = format!(
        "Start-Process -FilePath netsh -ArgumentList @(\
         'advfirewall','firewall','add','rule','name=WebToExeLhm 手机遥控',\
         'dir=in','action=allow','protocol=TCP','localport={port}','profile=private') \
         -Verb RunAs -WindowStyle Hidden"
    );
    let mut cmd = std::process::Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &script]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW：不闪黑框
    }
    cmd.spawn()
        .map_err(|e| AppError::internal().with_detail(format!("启动提权失败：{e}")))?;
    Ok(super::build::SimpleOk { ok: true })
}

/// get_app_info() -> { version, platform }
#[tauri::command]
pub async fn get_app_info() -> Result<AppInfo, AppError> {
    Ok(AppInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        platform: std::env::consts::OS.to_string(),
    })
}

/// clear_cache() -> { ok, freedBytes }
///
/// 删除 `%APPDATA%/WebToExeLhm/cache`（下载包与解压中转），不影响已安装工具链。
#[tauri::command]
pub async fn clear_cache(state: tauri::State<'_, AppState>) -> Result<CacheClear, AppError> {
    if !state
        .installs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_empty()
    {
        return Err(AppError::internal().with_detail("工具链安装进行中，暂不能清理缓存"));
    }
    let cache = crate::toolchain::manager::app_data_root().join("cache");
    let freed_bytes = dir_bytes(&cache);
    if cache.exists() {
        std::fs::remove_dir_all(&cache)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    Ok(CacheClear {
        ok: true,
        freed_bytes,
    })
}

/// append_history_log({ day, lines }) -> { ok }
///
/// 执行日志持久化：追加写入 `%APPDATA%/WebToExeLhm/logs/webtoexe-<day>.log`，
/// 前端批量推送（每 1.5s flush 一次，day 形如 20261102），重启后日志文件仍保留。
#[tauri::command]
pub async fn append_history_log(
    day: String,
    lines: Vec<String>,
) -> Result<super::build::SimpleOk, AppError> {
    use std::io::Write;
    // day 只能用于文件名：过滤掉路径分隔符等危险字符
    let day: String = day.chars().filter(|c| c.is_ascii_digit()).take(8).collect();
    if lines.is_empty() || day.len() != 8 {
        return Ok(super::build::SimpleOk { ok: true });
    }
    let dir = crate::toolchain::manager::app_data_root().join("logs");
    std::fs::create_dir_all(&dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let file = dir.join(format!("webtoexe-{day}.log"));
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    for line in &lines {
        writeln!(f, "{line}").map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    Ok(super::build::SimpleOk { ok: true })
}

/// set_app_runtime_icon({ mode }) -> { ok }
///
/// **只切换「运行时」窗口图标**：任务栏、窗口左上角、Alt+Tab 预览。
/// 仅调用窗口 API，绝不写注册表 / 不碰桌面 `.lnk` 快捷方式——
/// 桌面与安装包图标由 `tauri.conf.json` 的 `bundle.icon`（固定深蓝 `icon.ico`）决定。
///
/// mode：`kid` = 粉色、其余（`pro` / `dev` / `main` / `normal`）= 深蓝主图标。
/// 开发者模式原先用亮蓝 `icon-pro.ico`，在浅色任务栏里偏白，统一改回深蓝。
/// 图标用 `include_bytes!` 编译进二进制——安装目录里并不带 icons/ 目录，
/// 直接用 `Image::from_path` 运行时会读不到文件。
#[tauri::command]
pub async fn set_app_runtime_icon(
    app: tauri::AppHandle,
    mode: String,
) -> Result<super::build::SimpleOk, AppError> {
    use tauri::Manager;
    let bytes: &[u8] = match mode.as_str() {
        "kid" => include_bytes!("../../icons/icon-kid.ico"),
        _ => include_bytes!("../../icons/icon-main.ico"),
    };
    let icon = tauri::image::Image::from_bytes(bytes)
        .map_err(|e| AppError::internal().with_detail(format!("图标解码失败：{e}")))?;
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| AppError::internal().with_detail("主窗口不存在"))?;
    win.set_icon(icon).map_err(tauri_err)?;
    Ok(super::build::SimpleOk { ok: true })
}

/// app_front_ready() -> { ok }
///
/// 前端「首帧已上屏」的回执：Vue 挂载 + 两次 requestAnimationFrame 之后才调用，
/// 收到才把主窗口 show 出来。
///
/// 为什么不由后端自己判断时机：`on_page_load(PageLoadEvent::Finished)` 只代表
/// HTML/JS/CSS 资源加载完成，此刻 JS 还没解析、Vue 还没挂载，窗口露出来的是
/// `tauri.conf.json` 的 `backgroundColor`（#0f1117，近黑）—— 用户感知即「启动黑屏」。
/// 改由前端就绪后回执，窗口第一次出现就已经是有内容的画面。
#[tauri::command]
pub async fn app_front_ready(app: tauri::AppHandle) -> Result<super::build::SimpleOk, AppError> {
    crate::reveal_main_window(&app, "front-ready");
    Ok(super::build::SimpleOk { ok: true })
}

/// open_log_dir() -> { ok }：在资源管理器中打开日志目录
#[tauri::command]
pub async fn open_log_dir() -> Result<super::build::SimpleOk, AppError> {
    let dir = crate::toolchain::manager::app_data_root().join("logs");
    std::fs::create_dir_all(&dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::process::Command::new("explorer")
        .arg(dir.to_string_lossy().to_string())
        .spawn()
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(super::build::SimpleOk { ok: true })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageUsage {
    pub root: String,
    pub cache_bytes: u64,
    pub toolchain_bytes: u64,
}

/// get_storage_usage() -> { root, cacheBytes, toolchainBytes }
///
/// 设置页展示 `%APPDATA%/WebToExeLhm/` 下 cache 与 toolchains 两个目录的实际占用。
#[tauri::command]
pub async fn get_storage_usage() -> Result<StorageUsage, AppError> {
    let root = crate::toolchain::manager::app_data_root();
    Ok(StorageUsage {
        root: root.to_string_lossy().to_string(),
        cache_bytes: dir_bytes(&root.join("cache")),
        toolchain_bytes: dir_bytes(&root.join("toolchains")),
    })
}

fn dir_bytes(dir: &Path) -> u64 {
    if !dir.exists() {
        return 0;
    }
    walkdir::WalkDir::new(dir)
        .into_iter()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_file())
        .filter_map(|e| e.metadata().ok())
        .map(|m| m.len())
        .sum()
}

/// 平台自身源码根目录判定：需同时有 package.json 与 src-tauri/tauri.conf.json。
fn is_app_root(p: &Path) -> bool {
    p.join("package.json").is_file() && p.join("src-tauri").join("tauri.conf.json").is_file()
}

/// 定位平台自身源码根目录（自举打包用）。
///
/// 顺序：环境变量 `WEBTOEXE_SRC` → 可执行文件所在目录向上逐级 → 当前工作目录向上逐级。
/// 找不到时返回 None（说明这是一份已安装的发行版，没有源码可打包）。
pub fn source_root() -> Option<PathBuf> {
    if let Ok(raw) = std::env::var("WEBTOEXE_SRC") {
        let p = PathBuf::from(raw);
        if is_app_root(&p) {
            return Some(p);
        }
    }
    let mut starts: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            starts.push(parent.to_path_buf());
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        starts.push(cwd);
    }
    for start in starts {
        let mut cur = Some(start.as_path());
        while let Some(p) = cur {
            if is_app_root(p) {
                return Some(p.to_path_buf());
            }
            // 兼容直接指向 src-tauri 的场景
            if p.file_name().and_then(|n| n.to_str()) == Some("src-tauri") {
                if let Some(parent) = p.parent() {
                    if is_app_root(parent) {
                        return Some(parent.to_path_buf());
                    }
                }
            }
            cur = p.parent();
        }
    }
    None
}

/// 目标目录是否是平台自身（用于 write_code 的自举写入提示，不阻断写入）。
pub fn is_self_project(root: &Path) -> bool {
    let Some(src) = source_root() else {
        return false;
    };
    let a = dunce::canonicalize(root).map(|p| dunce::simplified(&p).to_path_buf());
    let b = dunce::canonicalize(&src).map(|p| dunce::simplified(&p).to_path_buf());
    match (a, b) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// 打包进行中标记：防止重复点击同时启动两个 `tauri build`。
static PACKAGING: AtomicBool = AtomicBool::new(false);

/// 路径词典序规范化（统一斜杠 + 小写 + 去尾斜杠），用于 Windows 大小写无关比较。
fn norm_lex(p: &Path) -> String {
    p.to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

/// 防死锁纯函数：正在运行的 exe 是否落在源码 `src-tauri/target/` 内。
///
/// dev 模式（`npm run tauri dev`）运行的 exe 就在 target 里，`npx tauri build`
/// 最后一步覆盖它会被 Windows 文件占用拒绝（Access is denied）。命中即应 fail-fast，
/// 提示用户改装 setup.exe 从桌面快捷方式启动后再自举。传入路径建议先 canonicalize。
pub fn is_build_output_locked(app_root: &Path, running_exe: &Path) -> bool {
    let target = norm_lex(&app_root.join("src-tauri").join("target"));
    let exe = norm_lex(running_exe);
    exe.starts_with(&format!("{target}/"))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageResult {
    pub ok: bool,
    pub root: String,
    /// 生成的安装包路径（NSIS 产物），失败时为 None
    pub installer: Option<String>,
    /// 输出末尾若干行，失败时用于展示原因
    pub tail: String,
}

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn emit_package_log(app: &tauri::AppHandle, stream: &str, line: &str) {
    use tauri::Emitter;
    let payload = serde_json::json!({ "stream": stream, "line": line, "ts": now_ms() });
    if let Err(e) = app.emit("package://log", payload) {
        eprintln!("[WebToExeLhm] package 事件发射失败: {e}");
    }
}

/// 在 bundle 目录里找最新的安装包（NSIS 的 *.exe，退回 msi）。
fn find_installer(app_root: &Path) -> Option<PathBuf> {
    let bundle = app_root
        .join("src-tauri")
        .join("target")
        .join("release")
        .join("bundle");
    if !bundle.is_dir() {
        return None;
    }
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for entry in walkdir::WalkDir::new(&bundle)
        .into_iter()
        .filter_map(|e| e.ok())
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let ext = entry
            .path()
            .extension()
            .and_then(|x| x.to_str())
            .unwrap_or("");
        if !matches!(ext, "exe" | "msi") {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        if best.as_ref().map(|(t, _)| modified > *t).unwrap_or(true) {
            best = Some((modified, entry.path().to_path_buf()));
        }
    }
    best.map(|(_, p)| p)
}

/// 自举打包使用的 updater 私钥默认位置：`~/.tauri/webtoexe-nopass.key`。
fn signing_key_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".tauri").join("webtoexe-nopass.key"))
}

/// 解析签名私钥：父进程环境变量优先，其次读取私钥文件；两者都为空时返回 None。
fn signing_key_from(env_key: Option<&str>, key_file: Option<&Path>) -> Option<String> {
    if let Some(k) = env_key {
        let k = k.trim();
        if !k.is_empty() {
            return Some(k.to_string());
        }
    }
    let raw = std::fs::read_to_string(key_file?).ok()?;
    let raw = raw.trim();
    if raw.is_empty() {
        None
    } else {
        Some(raw.to_string())
    }
}

/// package_self({ root? }) -> { ok, root, installer, tail }
///
/// 自举打包：在平台自身源码目录执行 `npx tauri build`，把当前平台打成新安装包。
/// 输出逐行通过 `package://log` 事件推送到左侧日志；整个流程失败只返回 ok=false，不 panic。
#[tauri::command]
pub async fn package_self(
    app: tauri::AppHandle,
    root: Option<String>,
) -> Result<PackageResult, AppError> {
    if PACKAGING.swap(true, Ordering::SeqCst) {
        return Err(AppError::new(
            "PACKAGE_BUSY",
            "已有打包任务正在进行，请等待完成",
        ));
    }
    // 用 guard 保证异常路径也能复位标记
    struct Guard;
    impl Drop for Guard {
        fn drop(&mut self) {
            PACKAGING.store(false, Ordering::SeqCst);
        }
    }
    let _guard = Guard;

    let app_root = match root.map(PathBuf::from).filter(|p| is_app_root(p)) {
        Some(p) => p,
        None => source_root().ok_or_else(|| {
            AppError::new(
                "PACKAGE_NO_SOURCE",
                "未找到平台自身源码目录：这是已安装的发行版。请从源码目录运行（或设置环境变量 WEBTOEXE_SRC 指向 app/ 目录）",
            )
        })?,
    };

    if !app_root.join("node_modules").is_dir() {
        return Err(AppError::new(
            "PACKAGE_NO_DEPS",
            "源码目录缺少 node_modules，请先在 app/ 目录执行 npm install",
        ));
    }

    // 防死锁：dev 模式运行的 exe 就在 target 里，编译覆盖它会 Access is denied。
    // 提前拦截，避免白跑一次长构建最后才失败；提示改装发行版再自举。
    if let Ok(exe) = std::env::current_exe() {
        let exe_norm = dunce::canonicalize(&exe).unwrap_or(exe);
        let root_norm = dunce::canonicalize(&app_root).unwrap_or_else(|_| app_root.clone());
        if is_build_output_locked(&root_norm, &exe_norm) {
            return Err(AppError::new(
                "PACKAGE_SELF_LOCKED",
                "当前运行的程序就在源码 target 目录里（dev 模式），编译会因文件占用报 Access is denied。请先安装 setup.exe，从桌面快捷方式启动后再绑定源码目录触发自举。",
            ));
        }
    }

    emit_package_log(&app, "info", "开始自举打包：npx tauri build");
    // npx 必须解析成绝对路径：PATH 里混入已断开的映射网络盘时，Windows 会在
    // CreateProcess 阶段直接弹「找不到网络路径」系统框，这里提前消掉这个可能。
    let npx = crate::plugin_runtime::resolve_npx();
    let npx_bin = npx
        .clone()
        .unwrap_or_else(|| PathBuf::from(if cfg!(windows) { "npx.cmd" } else { "npx" }));
    let mut cmd = tokio::process::Command::new(&npx_bin);
    if let Some(dir) = npx.as_ref().and_then(|p| p.parent()) {
        // 把 Node 目录前置到 PATH，保证 npx 内部再拉起 node/npm 时同样命中本地安装
        let sep = if cfg!(windows) { ";" } else { ":" };
        let existing = std::env::var("PATH").unwrap_or_default();
        cmd.env("PATH", format!("{}{}{}", dir.display(), sep, existing));
    }
    cmd.args(["tauri", "build"])
        .current_dir(&app_root)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    // GUI 进程不能弹控制台黑框
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.as_std_mut().creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    // 自举打包与正式打包保持一致：注入 updater 签名私钥，确保产物旁生成 `.sig`，
    // 否则后续 latest.json 生成会因 UPDATER_SIG_MISSING 断链。
    let env_key = std::env::var("TAURI_SIGNING_PRIVATE_KEY").ok();
    let key_path = signing_key_path();
    let signing_key = signing_key_from(env_key.as_deref(), key_path.as_deref()).ok_or_else(|| {
        AppError::new(
            "PACKAGE_NO_SIGNING_KEY",
            "未找到 updater 签名私钥，自举产物无法生成 .sig。请设置环境变量 TAURI_SIGNING_PRIVATE_KEY，或把私钥放到 ~/.tauri/webtoexe-nopass.key",
        )
        .with_detail(
            key_path
                .as_ref()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default(),
        )
    })?;
    let key_password = std::env::var("TAURI_SIGNING_PRIVATE_KEY_PASSWORD").unwrap_or_default();
    cmd.env("TAURI_SIGNING_PRIVATE_KEY", &signing_key)
        .env("TAURI_SIGNING_PRIVATE_KEY_PASSWORD", &key_password);
    emit_package_log(&app, "info", "已注入 updater 签名私钥，自举产物将生成 .sig");

    let mut child = cmd.spawn().map_err(|e| {
        AppError::new(
            "PACKAGE_SPAWN_FAILED",
            "无法启动 npx：请确认已安装 Node.js 并加入 PATH",
        )
        .with_detail(e.to_string())
    })?;

    let mut tail: Vec<String> = Vec::new();
    let mut out_task = None;
    let mut err_task = None;

    if let Some(stdout) = child.stdout.take() {
        let app1 = app.clone();
        out_task = Some(tokio::spawn(async move {
            use tokio::io::{AsyncBufReadExt, BufReader};
            let mut lines = BufReader::new(stdout).lines();
            let mut tail: Vec<String> = Vec::new();
            while let Ok(Some(line)) = lines.next_line().await {
                emit_package_log(&app1, "stdout", &line);
                tail.push(line);
                if tail.len() > 60 {
                    tail.remove(0);
                }
            }
            tail
        }));
    }
    if let Some(stderr) = child.stderr.take() {
        let app2 = app.clone();
        err_task = Some(tokio::spawn(async move {
            use tokio::io::{AsyncBufReadExt, BufReader};
            let mut lines = BufReader::new(stderr).lines();
            let mut tail: Vec<String> = Vec::new();
            while let Ok(Some(line)) = lines.next_line().await {
                emit_package_log(&app2, "stderr", &line);
                tail.push(line);
                if tail.len() > 60 {
                    tail.remove(0);
                }
            }
            tail
        }));
    }

    let status = child.wait().await.map_err(|e| {
        AppError::new("PACKAGE_FAILED", "等待打包进程失败").with_detail(e.to_string())
    })?;

    if let Some(t) = out_task {
        if let Ok(t) = t.await {
            tail.extend(t);
        }
    }
    if let Some(t) = err_task {
        if let Ok(t) = t.await {
            tail.extend(t);
        }
    }
    if tail.len() > 40 {
        tail = tail.split_off(tail.len() - 40);
    }

    let installer = if status.success() {
        find_installer(&app_root)
    } else {
        None
    };
    let mut ok = status.success();
    if let Some(p) = installer.as_ref() {
        let sig = PathBuf::from(format!("{}.sig", p.to_string_lossy()));
        if sig.is_file() {
            emit_package_log(
                &app,
                "info",
                &format!("签名文件已生成：{}", sig.to_string_lossy()),
            );
        } else {
            ok = false;
            let msg = format!(
                "安装包已生成但缺少签名文件 {}，无法用于自动更新",
                sig.to_string_lossy()
            );
            emit_package_log(&app, "stderr", &msg);
            tail.push(msg);
        }
    }
    Ok(PackageResult {
        ok,
        root: app_root.to_string_lossy().to_string(),
        installer: installer.map(|p| p.to_string_lossy().to_string()),
        tail: tail.join("\n"),
    })
}

/// apply_bootstrap_update({ setupPath, appExePath? })
///
/// 自举打包后的「一键覆盖更新」：Windows 下运行中的 exe 被系统锁定，无法自我覆盖，
/// 因此把静默安装 + 重启交给 `%TEMP%` 下的一次性批处理（本进程退出后它继续执行）。
/// 批处理用参数接收路径（脚本本身保持纯 ASCII），避免中文/空格路径的编码问题；
/// 启动脚本后立刻退出当前进程，释放文件锁。
#[tauri::command]
pub async fn apply_bootstrap_update(
    app: tauri::AppHandle,
    setup_path: String,
    app_exe_path: Option<String>,
) -> Result<(), AppError> {
    let setup = setup_path.trim();
    if setup.is_empty() {
        return Err(AppError::new("UPDATE_NO_SETUP", "请先完成一次自举打包"));
    }
    let setup = PathBuf::from(setup);
    if !setup.is_file() {
        return Err(AppError::new(
            "UPDATE_SETUP_MISSING",
            "请先完成一次自举打包（未找到安装包）",
        )
        .with_detail(setup.to_string_lossy().to_string()));
    }
    let exe = app_exe_path
        .filter(|p| !p.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::current_exe().ok())
        .ok_or_else(|| AppError::new("UPDATE_NO_EXE", "无法定位当前程序路径，请手动重启"))?;

    let ext = setup
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !matches!(ext.as_str(), "exe" | "msi") {
        return Err(AppError::new(
            "UPDATE_BAD_SETUP",
            "安装包必须是 .exe 或 .msi 文件",
        ));
    }

    let script = std::env::temp_dir().join(format!("webtoexe_update_{}.bat", now_ms()));
    // NSIS 用 /S 静默安装；MSI 走 msiexec /qn。%~1 / %~2 由调用参数传入，脚本保持 ASCII。
    let install_line = if ext == "msi" {
        "start /wait \"\" msiexec /i \"%~1\" /qn"
    } else {
        "start /wait \"\" \"%~1\" /S"
    };
    let body = format!(
        "@echo off\r\ntimeout /t 2 /nobreak >nul\r\n{install_line}\r\nstart \"\" \"%~2\"\r\ndel \"%~f0\"\r\n"
    );
    std::fs::write(&script, body).map_err(|e| {
        AppError::new(
            "UPDATE_SCRIPT_FAILED",
            "无法写入更新脚本，请检查 %TEMP% 权限",
        )
        .with_detail(e.to_string())
    })?;

    let mut cmd = std::process::Command::new("cmd.exe");
    cmd.arg("/c")
        .arg(&script)
        .arg(&setup)
        .arg(&exe)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    // GUI 进程不能弹控制台黑框
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd.spawn().map_err(|e| {
        AppError::new("UPDATE_SPAWN_FAILED", "无法启动更新脚本").with_detail(e.to_string())
    })?;

    // 立刻退出，让批处理在文件锁释放后完成覆盖安装并拉起新版本
    app.exit(0);
    Ok(())
}

/// 嵌入式子 Webview 标签（与 capabilities/web-chat.json 中的 `webviews` 保持一致）。
pub const WEB_CHAT_LABEL: &str = "web-chat";

/// 上次同步时主窗口是否处于最小化状态（状态翻转缓存）：
/// 只有最小化↔恢复翻转时才 hide/show 子 Webview，避免 Resized/Moved/ScaleFactorChanged
/// 连环触发刷 IPC，也避免在启动屏（子 Webview 本就隐藏）期间被误显示。
static LAST_WIN_MINIMIZED: AtomicBool = AtomicBool::new(false);

/// 幽灵窗口根治 —— 原生层两保险：
/// ① 子 Webview 始终留在 wry 的 WRY_WEBVIEW（WS_CHILD）容器内：WS_CHILD 子窗随主窗最小化
///    自动隐藏，`web.hide()` 也作用在真正的内容宿主上。
///    （历史教训：曾用 WebView2 `SetParentWindow(主窗口)` 绑定父子关系，结果把内容宿主搬出
///    WS_CHILD 容器，最小化时 hide()/hide_native() 全部打空，网页反而悬浮在桌面上。）
/// ② 挂载时快照 WRY_WEBVIEW 容器 HWND，最小化时原生 ShowWindow(SW_HIDE) 兜底
///    （WebView2 put_IsVisible 只隐内容、宿主 HWND 可能残留）。
#[cfg(windows)]
mod ghost_guard {
    use std::collections::HashSet;
    use std::sync::Mutex;
    use windows_sys::Win32::Foundation::LPARAM;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumChildWindows, GetClassNameW, ShowWindow, SW_HIDE, SW_SHOWNA,
    };

    /// 挂载时捕获的 web-chat（及附属）WebView2 容器 HWND。
    static CONTAINERS: Mutex<Vec<isize>> = Mutex::new(Vec::new());

    /// 枚举指定窗口的所有 WRY_WEBVIEW 类子窗口 HWND（wry WebView2 宿主容器）。
    pub fn wry_child_hwnds(window: &tauri::Window) -> HashSet<isize> {
        let Ok(h) = window.hwnd() else {
            return HashSet::new();
        };
        let root: *mut core::ffi::c_void = h.0;
        let mut out: HashSet<isize> = HashSet::new();
        unsafe extern "system" fn cb(hwnd: *mut core::ffi::c_void, lp: LPARAM) -> i32 {
            let mut buf = [0u16; 64];
            let n = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
            if n > 0 {
                let s = String::from_utf16_lossy(&buf[..n as usize]);
                if s == "WRY_WEBVIEW" {
                    let set = unsafe { &mut *(lp as *mut HashSet<isize>) };
                    set.insert(hwnd as isize);
                }
            }
            1
        }
        unsafe {
            EnumChildWindows(root, Some(cb), &mut out as *mut _ as isize);
        }
        out
    }

    /// 诊断用：把所有 WRY_WEBVIEW 容器的屏幕矩形拼成字符串
    /// （`(l,t,r,b)` 逐个列出，附「相对客户区原点」的偏移），用于定位子 Webview 落到哪。
    pub fn wry_child_hwnds_rects(window: &tauri::Window) -> String {
        let hwnds = wry_child_hwnds(window);
        let origin = window
            .hwnd()
            .ok()
            .and_then(|h| super::client_origin(h.0 as isize));
        let mut s = String::new();
        for h in hwnds {
            match super::hwnd_screen_rect(h) {
                Some((l, t, r, b)) => {
                    let rel = origin.map(|(ox, oy)| (l - ox, t - oy));
                    s.push_str(&format!(
                        "[{l},{t},{r},{b} w={} h={} rel={rel:?}]",
                        r - l,
                        b - t
                    ));
                }
                None => s.push_str("[?]"),
            }
        }
        s
    }

    /// 挂载时捕获 web-chat 容器 HWND：add_child 前后枚举差集 = 本次新建的容器。
    pub fn capture_containers(window: &tauri::Window, before: HashSet<isize>) {
        let after = wry_child_hwnds(window);
        let new_ones: Vec<isize> = after.difference(&before).copied().collect();
        if !new_ones.is_empty() {
            eprintln!(
                "[幽灵窗口] 捕获 web-chat 容器 HWND: {} 个 {:x?}",
                new_ones.len(),
                new_ones
            );
            *CONTAINERS.lock().unwrap_or_else(|e| e.into_inner()) = new_ones;
        }
    }

    /// 最小化：原生隐藏**主窗口下全部** WRY_WEBVIEW 容器 HWND（ShowWindow SW_HIDE）。
    ///
    /// 为什么全量枚举而非依赖挂载时捕获的 CONTAINERS：容器 HWND 可能因 WebView2 内部
    /// 重建 / 失败重试轮换 user-data / 移屏重定位而变化，捕获列表会过期——过期则最小化
    /// 打空、网页残留成「幽灵窗口」（刘总实测）。运行时全量枚举保证任何状态下都能隐藏干净。
    pub fn hide_native(window: &tauri::Window) {
        let list = wry_child_hwnds(window);
        for hwnd in &list {
            unsafe {
                ShowWindow(*hwnd as *mut core::ffi::c_void, SW_HIDE);
            }
        }
    }

    /// 恢复：原生重新显示主窗口下全部 WRY_WEBVIEW 容器 HWND（SW_SHOWNA 不抢焦点）。
    ///
    /// 与 hide_native 对称（全量），并**必须**在恢复分支调用：`put_IsVisible`（web.show()）
    /// 只控制 WebView2 内容可见性，管不了宿主容器 WS_CHILD 窗口的 SW_HIDE 状态——
    /// 不 SW_SHOWNA 救回，容器永远隐藏，网页最小化后恢复即消失。
    pub fn show_native(window: &tauri::Window) {
        let list = wry_child_hwnds(window);
        for hwnd in &list {
            unsafe {
                ShowWindow(*hwnd as *mut core::ffi::c_void, SW_SHOWNA);
            }
        }
    }
}

/// 原生窗口联动（刘总实测「幽灵窗口」Bug 修复）：
/// 主窗口最小化时，内嵌 WebView2 子窗口（web-chat）不会自动跟随，会变成
/// 悬浮在桌面上的「幽灵窗口」——即使主窗口缩成任务栏图标，网页仍浮在屏幕上。
///
/// 修复：用 tauri `is_minimized()`（Windows 底层 `IsIconic`，不靠猜尺寸）判断
/// 主窗口真实状态；最小化 → 立即 `web.hide()` + 原生容器 `SW_HIDE`；
/// 恢复 → 只发 `window://minimized(false)` 事件，由前端重算中栏矩形后再显示
/// （避免按旧位置先出现再跳动；开发者模式/折叠/弹层时继续保持隐藏）。
///
/// 触发事件：`WindowEvent::Resized / Moved / ScaleFactorChanged`（最小化与恢复都会触发）。
/// 幂等：仅在状态翻转时执行一次 hide，重复事件无副作用。
pub fn sync_child_webview_visibility(win: &tauri::Window) {
    use tauri::{Emitter, Manager};
    let minimized = win.is_minimized().unwrap_or(false);
    // 子 Webview 尚未挂载（网页未加载/未创建）时也静默返回，且不更新翻转缓存
    let Some(web) = win.get_webview(WEB_CHAT_LABEL) else {
        return;
    };
    let prev = LAST_WIN_MINIMIZED.load(Ordering::Relaxed);
    if minimized == prev {
        return; // 状态没翻转，不动（幂等）
    }
    LAST_WIN_MINIMIZED.store(minimized, Ordering::Relaxed);
    if minimized {
        // 主窗口最小化：立即隐藏子 Webview，杜绝「幽灵窗口」悬浮桌面
        eprintln!("[WebToExeLhm] 主窗口最小化 → 隐藏内嵌 Webview2 子窗口（防幽灵窗口）");
        let _ = web.hide();
        // 原生层兜底：ShowWindow(SW_HIDE) 直接作用于**全部** WRY_WEBVIEW 容器 HWND——
        // WebView2 put_IsVisible 只隐内容，宿主窗口可能残留成幽灵窗口；全量枚举
        // （而非挂载时捕获列表）保证即使容器因移屏/重建更换过 HWND 也能隐藏干净。
        #[cfg(windows)]
        ghost_guard::hide_native(win);
    } else {
        // 主窗口恢复：先原生 SW_SHOWNA 救回被 SW_HIDE 的容器 HWND——put_IsVisible 管不了
        // 宿主窗口的 WS_CHILD 显隐，不救回则网页最小化后恢复即消失。
        // 随后**不再**直接 show，只通知前端，由前端等一帧布局落位、重发中栏矩形后再显示：
        // ① 避免按旧位置先出现、再跳一下的割裂感；
        // ② 开发者模式/折叠/弹层打开时，前端 applyVisibility 会继续保持隐藏。
        eprintln!("[WebToExeLhm] 主窗口恢复 → 救回容器 HWND 并通知前端重新落位显隐内嵌 Webview2");
        #[cfg(windows)]
        ghost_guard::show_native(win);
    }
    let _ = win.emit("window://minimized", minimized);
}

/// 后台 RPA 探测 Webview 标签：网页插件（web-tool）接入时用**不可见**子 Webview 抓取
/// 目标网页精简 DOM，绝不占用主界面可见的 web-chat 网页区（避免与用户当前浏览冲突）。
pub const RPA_PROBE_LABEL: &str = "wte-rpa-probe";
/// 本地 HTML 产物 UI 验收探针（隐藏 Webview，真实 DOM 点击）
pub const UI_PROBE_LABEL: &str = "wte-ui-probe";

/// 注入脚本：拦截网页输出、回传代码，并暴露 __WTE_BRIDGE__.sendPrompt。
/// 远程页面只能通过 capabilities/web-chat.json 授权的 `core:event` 发事件，
/// 无法调用本项目任何自定义命令。
const WEB_BRIDGE_SCRIPT: &str = include_str!("../../scripts/web_ai_bridge.js");

/// 右侧面板可容纳网页的最小逻辑尺寸。
const MIN_W: f64 = 240.0;
const MIN_H: f64 = 200.0;

/// get_web_sites() -> { defaultSite, sites }
///
/// 返回 adapters.json 中的站点清单（不含 DOM 选择器），供「切换模型」弹窗渲染。
#[tauri::command]
pub fn get_web_sites(state: tauri::State<'_, AppState>) -> serde_json::Value {
    serde_json::json!({
        "defaultSite": state.adapters.default_site,
        "sites": state.adapters.infos(),
    })
}

/// add_web_site({ url }) -> { ok, existed, siteId, name, url }
///
/// 一键添加网页：规范化网址（缺省补 https://）→ 用通用选择器生成站点 → 落盘
/// `custom_sites.json`。同一域名重复添加直接返回既有站点（existed=true）。
#[tauri::command]
pub fn add_web_site(
    state: tauri::State<'_, AppState>,
    url: String,
) -> Result<serde_json::Value, AppError> {
    let (site, existed) = state.adapters.add_custom_site(&url)?;
    Ok(serde_json::json!({
        "ok": true,
        "existed": existed,
        "siteId": site.id,
        "name": site.name,
        "url": site.url,
    }))
}

/// delete_web_site({ siteId }) -> { ok, name, remaining }
///
/// 删除自定义站点（只有 custom_sites.json 里有的才允许删；内置站点豆包/DeepSeek 等拒绝删除）。
/// 内置站点错误码 WEB_SITE_BUILTIN。
#[tauri::command]
pub fn delete_web_site(
    state: tauri::State<'_, AppState>,
    siteId: String,
) -> Result<serde_json::Value, AppError> {
    let (name, remaining) = state.adapters.delete_custom_site(&siteId)?;
    Ok(serde_json::json!({
        "ok": true,
        "name": name,
        "remaining": remaining,
    }))
}

fn check_bounds(x: f64, y: f64, width: f64, height: f64) -> Result<(), AppError> {
    if !x.is_finite() || !y.is_finite() || width < MIN_W || height < MIN_H {
        return Err(AppError::new(
            "WEB_CHAT_BOUNDS_INVALID",
            "网页区域过小或坐标无效，请展开右侧面板",
        ));
    }
    Ok(())
}

fn tauri_err(e: tauri::Error) -> AppError {
    AppError::internal().with_detail(e.to_string())
}

/// 主题模式归一化：接受 dark / light / kid / off（与桥接里 __WTE_APPLY_THEME__ 的取值一致）。
/// `off` = 不干预站点：网页自己白就白、深就深（V8.4.45 默认值，
/// 见 `webtoexe.webThemeFollow` 开关，默认关闭）。
fn normalize_theme_mode(mode: Option<&str>) -> &'static str {
    match mode {
        Some("dark") => "dark",
        Some("kid") => "kid",
        Some("off") => "off",
        _ => "light",
    }
}

/// 为子 Webview 分配独立的 WebView2 user data directory。
///
/// ## 为什么必须隔离
///
/// 同一 user data folder 同一时刻只能被**一个** `CoreWebView2Environment` 的浏览器进程
/// 持有。主窗口 Webview 创建时已占用默认 user data folder（tauri.conf.json 未配置
/// `webview.dataDirectory` 时走 WebView2 默认目录）；若 web-chat / RPA 探测子 Webview
/// 也复用同一目录，wry 的 `create_environment`（每次 `add_child` 都会新建独立
/// environment，无缓存复用）再调 `CreateCoreWebView2EnvironmentWithOptions` 就会返回
/// HRESULT `0x8007139F`（「组或资源的状态不是执行请求操作的正确状态」）。
///
/// 微软官方确认：多 WebView2 实例共享同一 user data folder 时，第二个 environment
/// 创建失败（WebView2Feedback #5356 / Microsoft Learn）。解决模式即「各实例使用不同
/// user data folder」。这里给每个子 Webview 分配
/// `app_data_dir/webview-user-data/<label>`，与主窗口默认目录天然隔离。
///
/// 当前两个子 Webview（web-chat / RPA 探测）各自改用带序号轮换的独立目录（见
/// `mount_web_chat`），本助手是它们的基线实现、也是**新增子 Webview 时必须复用的规范**，
/// 故以 `dead_code` 放行保留，避免后人再踩 0x8007139F。
#[allow(dead_code)]
fn sub_webview_data_dir(app: &tauri::AppHandle, label: &str) -> Result<PathBuf, AppError> {
    use tauri::Manager;
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| AppError::internal().with_detail(format!("app_data_dir 解析失败: {e}")))?;
    let dir = base.join("webview-user-data").join(label);
    // WebView2 会自动创建不存在的 user data folder，这里 ensure 一下仅为提前暴露
    // 权限/路径异常（避免失败发生在环境创建深处、错误信息难读）。
    std::fs::create_dir_all(&dir).map_err(|e| {
        AppError::internal().with_detail(format!("创建子 Webview 数据目录失败: {e}"))
    })?;
    Ok(dir)
}

/// 把矩形真正落到子 Webview 上，回读校验**位置与尺寸**，不达标就强制纠正一次。
///
/// ## 为什么位置也要回读（2026-11-15 刘总实测「网页跑到左边」）
/// Windows 上子 Webview 的坐标是**相对其父窗客户区**的。历史版本为了根治「幽灵窗口」
/// 调过 WebView2 的 `SetParentWindow(主窗口)`，把坐标系重定基，导致网页整体偏左；
/// 该调用已移除（内容宿主保持在 wry 的 WS_CHILD 容器内），但位置回读仍保留作兜底：
/// 前端只在「DOM 矩形变了」时才补发（`lastSent` 缓存），原生层歪了就永远不自愈。
/// 所以这里不再信任 set_* 的返回值：位置/尺寸都回读，偏差 >2px 就用物理像素再钉一次，
/// 并把**实际生效**的矩形回传前端，由前端决定是否继续补发。
///
/// 高 DPI（125%/150%）下 `set_size(LogicalSize)` 有时只生效一部分（最大化后宽度停在旧值），
/// 同理靠回读 + 物理像素兜底。
/// 返回实际生效的 (x, y, width, height)（逻辑像素，读不到时退回入参）。
/// 子 Webview 矩形的原生几何探针（仅 Windows，用于诊断偏位/缩水）。
#[cfg(windows)]
fn hwnd_screen_rect(hwnd: isize) -> Option<(i32, i32, i32, i32)> {
    extern "system" {
        fn GetWindowRect(h: isize, r: *mut [i32; 4]) -> i32;
        fn IsWindow(h: isize) -> i32;
    }
    if unsafe { IsWindow(hwnd) } == 0 {
        return None;
    }
    let mut r = [0i32; 4];
    if unsafe { GetWindowRect(hwnd, &mut r as *mut _) } == 0 {
        return None;
    }
    Some((r[0], r[1], r[2], r[3]))
}

#[cfg(windows)]
fn client_origin(hwnd: isize) -> Option<(i32, i32)> {
    extern "system" {
        fn ClientToScreen(h: isize, p: *mut [i32; 2]) -> i32;
    }
    let mut p = [0i32; 2];
    if unsafe { ClientToScreen(hwnd, &mut p as *mut _) } == 0 {
        None
    } else {
        Some((p[0], p[1]))
    }
}

#[cfg(windows)]
fn client_size(hwnd: isize) -> Option<(i32, i32)> {
    extern "system" {
        fn GetClientRect(h: isize, r: *mut [i32; 4]) -> i32;
    }
    let mut r = [0i32; 4];
    if unsafe { GetClientRect(hwnd, &mut r as *mut _) } == 0 {
        None
    } else {
        Some((r[2] - r[0], r[3] - r[1]))
    }
}

fn apply_web_chat_bounds(
    web: &tauri::Webview,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    scale: f64,
) -> Result<(f64, f64, f64, f64), AppError> {
    apply_web_chat_bounds_unit(web, x, y, width, height, scale, false)
}

/// 同 `apply_web_chat_bounds`，但可指定入参口径。
///
/// `physical = true`：入参是**窗口客户区物理像素**（前端用 `devicePixelRatio` 自己乘出来的），
/// 这里直接 `PhysicalPosition/PhysicalSize` 下发，**完全绕开** tauri 的逻辑→物理 DPI 换算。
/// 这是「网页不随窗口自适应」的根治手段：CSS zoom + 系统 DPI 两层换算只要有一层对不上，
/// 矩形就会大一圈（压住左右两栏）或小一圈（右侧留黑边）；前端已经把 zoom 除回、
/// 并把 CSS 像素乘成物理像素，Rust 侧再做一次换算只会二次失真。
fn apply_web_chat_bounds_unit(
    web: &tauri::Webview,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    scale: f64,
    physical: bool,
) -> Result<(f64, f64, f64, f64), AppError> {
    if physical {
        let px = x.round() as i32;
        let py = y.round() as i32;
        let pw = width.round().max(1.0) as u32;
        let ph = height.round().max(1.0) as u32;
        web.set_position(tauri::PhysicalPosition::new(px, py))
            .map_err(tauri_err)?;
        web.set_size(tauri::PhysicalSize::new(pw, ph))
            .map_err(tauri_err)?;
        // 落盘诊断（决定性证据）：直接量原生 HWND 的屏幕矩形 + 主窗口客户区原点。
        // 三者一比就能看出「请求值 → Windows 实际值」中间被谁缩放了。
        {
            use tauri::Manager;
            if let Some(win) = web.app_handle().get_window("main") {
                eprintln!(
                    "[WebToExeLhm][bounds] 请求物理 ({px},{py}) {pw}×{ph} | 客户区 origin={:?} size={:?} | WRY_WEBVIEW={} scale={:.3}",
                    win.hwnd().ok().and_then(|h| client_origin(h.0 as isize)),
                    win.hwnd().ok().and_then(|h| client_size(h.0 as isize)),
                    ghost_guard::wry_child_hwnds_rects(&win),
                    scale
                );
            }
        }
        // 回读真实落地值（WebView2 的重写在原生侧是异步的，第一次可能仍是旧值，
        // 这里给一次 12ms 补偿再读）：前端拿它跟 DOM 期望值比对，才能真正发现偏位。
        let mut tried = 0;
        loop {
            let got_p = web.position().ok();
            let got_s = web.size().ok();
            let ok = match (got_p, got_s) {
                (Some(p), Some(s)) => {
                    (p.x - px).abs() <= 2
                        && (p.y - py).abs() <= 2
                        && s.width.abs_diff(pw) <= 2
                        && s.height.abs_diff(ph) <= 2
                }
                _ => true, // 读不到就不判死，避免误报
            };
            if ok || tried >= 1 {
                if !ok {
                    eprintln!(
                        "[WebToExeLhm] 子 Webview 物理矩形未生效：期望 ({px},{py}) {pw}×{ph}，读回 {:?} {:?}",
                        got_p, got_s
                    );
                }
                return Ok(match (got_p, got_s) {
                    (Some(p), Some(s)) => (p.x as f64, p.y as f64, s.width as f64, s.height as f64),
                    _ => (x, y, width, height),
                });
            }
            tried += 1;
            std::thread::sleep(std::time::Duration::from_millis(12));
        }
    }

    web.set_position(tauri::LogicalPosition::new(x, y))
        .map_err(tauri_err)?;
    web.set_size(tauri::LogicalSize::new(width, height))
        .map_err(tauri_err)?;

    let want_x = (x * scale).round() as i32;
    let want_y = (y * scale).round() as i32;
    let want_w = (width * scale).round() as u32;
    let want_h = (height * scale).round() as u32;

    let size_ok = |s: tauri::PhysicalSize<u32>| {
        s.width.abs_diff(want_w) <= 2 && s.height.abs_diff(want_h) <= 2
    };
    let pos_ok =
        |p: tauri::PhysicalPosition<i32>| (p.x - want_x).abs() <= 2 && (p.y - want_y).abs() <= 2;
    let read_ok = |w: &tauri::Webview| {
        let ok_size = w.size().map(size_ok).unwrap_or(true);
        // Webview::position() 直接返回物理像素坐标
        let ok_pos = w.position().map(pos_ok).unwrap_or(true);
        ok_size && ok_pos
    };

    let mut ok = read_ok(web);
    if !ok {
        // 逻辑坐标没落地：用物理像素强制再设一次（绕过 DPI 换算 / 父窗重定基）
        web.set_position(tauri::PhysicalPosition::new(want_x, want_y))
            .map_err(tauri_err)?;
        web.set_size(tauri::PhysicalSize::new(want_w, want_h))
            .map_err(tauri_err)?;
        ok = read_ok(web);
    }
    if !ok {
        eprintln!(
            "[WebToExeLhm] 子 Webview 矩形未完全生效：期望 ({want_x},{want_y}) {want_w}×{want_h}（逻辑 ({x:.0},{y:.0}) {width:.0}×{height:.0}，scale={scale}）"
        );
    }

    // 🔑 不再调用 `SetParentWindow`：WebView2 内容宿主保持在 wry 的 WRY_WEBVIEW
    // （WS_CHILD）容器内，wry 的 set_position/set_size 直接作用于容器，坐标基准稳定；
    // 最小化时 WS_CHILD 子窗由系统自动隐藏，`web.hide()` 也能命中真正的宿主。
    //
    // 回读值按**逻辑像素**折回（与入参同口径），让前端能拿它跟 DOM 矩形比；
    // 之前这里直接回传入参（恒等），前端自检永远看不出「原生层其实没落地」。
    Ok(match (web.position().ok(), web.size().ok()) {
        (Some(p), Some(s)) if scale > 0.0 => (
            p.x as f64 / scale,
            p.y as f64 / scale,
            s.width as f64 / scale,
            s.height as f64 / scale,
        ),
        _ => (x, y, width, height),
    })
}

/// mount_web_chat({ siteId?, x, y, width, height, themeMode? }) -> { ok, existed, siteId, url }
///
/// 用 Tauri 2 多 Webview（`Window::add_child`）把网页嵌到主窗口内部：
/// 坐标是相对主窗口客户区的逻辑像素，由前端传入右栏容器的 getBoundingClientRect。
/// 子 Webview 与 Vue 界面同属一个窗口，模态框只需临时隐藏它即可完全盖住。
/// 已存在时：同站点则保持页面状态，仅更新矩形并显示；跨站点则导航。
#[tauri::command]
pub async fn mount_web_chat(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    site_id: Option<String>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    // 宿主实际渲染的主题模式（dark / light / kid）：随脚本一起注入网页，
    // 让页面在「自己加载完」的第一时间就拿到正确主题，不依赖前端 push 的时序。
    theme_mode: Option<String>,
    // 初始可见性：启动屏（开机动画）未播完时前端传 false，
    // 原生子 Webview 直接隐藏创建，绝不盖住 HTML 上的动画；缺省视为可见。
    visible: Option<bool>,
    // true = x/y/width/height 为窗口客户区物理像素（前端已乘 devicePixelRatio）
    physical: Option<bool>,
) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    check_bounds(x, y, width, height)?;
    let physical_px = physical.unwrap_or(false);
    let site = state.adapters.resolve(site_id.as_deref())?;
    let theme_mode = normalize_theme_mode(theme_mode.as_deref());
    // 千问等站点的桥接兜底注入要 2.5s 以上，而前端 push 的轮询窗口早就结束了：
    // 把模式写进同一个脚本，桥接启动时自己应用主题，彻底消除这个时序窗口。
    let theme_head = format!("window.__WTE_THEME_MODE__ = \"{theme_mode}\";\n");
    let target: tauri::Url = site
        .url
        .parse()
        .map_err(|e| AppError::internal().with_detail(format!("URL 解析失败: {e}")))?;

    if let Some(web) = app.get_webview(WEB_CHAT_LABEL) {
        // 「同站点」不能只看 host：豆包实测会停在
        // https://www.doubao.com/drive-iframe/drive/home/（云盘页），host 一样但根本没有
        // composer，旧判定会认为"已经是豆包了、不用导航"，于是整场任务干等输入框，
        // 桥接只能退而把需求塞进云盘搜索框（真机 21:04 就这么丢了一整轮）。
        // 因此再加一道路径守卫：只有落在站点约定的聊天路径（/chat…）下才算同站点。
        let same_site = web
            .url()
            .ok()
            .map(|u| {
                let host_ok = u
                    .host_str()
                    .map(|h| site.hosts.iter().any(|x| x.eq_ignore_ascii_case(h)))
                    .unwrap_or(false);
                if !host_ok {
                    return false;
                }
                let base = target.path().trim_end_matches('/');
                // 站点根路径（https://site/）：同 host 即可，无需比路径
                if base.is_empty() {
                    return true;
                }
                let cur = u.path().trim_end_matches('/');
                cur == base || cur.starts_with(&format!("{base}/"))
            })
            .unwrap_or(false);
        let scale = app
            .get_window("main")
            .and_then(|w| w.scale_factor().ok())
            .unwrap_or(1.0);
        // 尺寸同步失败（渲染进程刚重启 / Webview 尚未就绪 / DPI 换算瞬时态）不是致命错误：
        // 网页仍要照常显示，尺寸随后由前端 scheduleBounds(300) 补发一次即可。
        // 直接 ? 抛出去会让前端弹「内部错误，请查看日志」红字，其实网页本身是好的。
        if let Err(e) = apply_web_chat_bounds_unit(&web, x, y, width, height, scale, physical_px) {
            eprintln!("[WebToExeLhm] 子 Webview 尺寸同步暂未生效（忽略，稍后由前端补发）：{e}");
        }
        if !same_site {
            web.navigate(target).map_err(tauri_err)?;
            // 兜底注入：个别站点（千问 www.qianwen.com）会拿不到 initialization_script
            // （页面早期导航/脚本策略导致注入丢失），表现为「有输入框但桥接永远不就绪」。
            // eval 走 devtools 通道，不受页面 CSP 限制；守卫 if(!__WTE_BRIDGE__) 保证
            // 已有存活实例时不做任何重复注入（重复注入会误清 observer/定时器）。
            let guard = format!(
                "{theme_head}if (!window.__WTE_BRIDGE__) {{ {}\n{} }}\n\
                 if (typeof window.__WTE_APPLY_THEME__ === 'function') {{ window.__WTE_APPLY_THEME__(window.__WTE_THEME_MODE__); }}",
                state.adapters.bridge_prelude(),
                WEB_BRIDGE_SCRIPT
            );
            let web2 = web.clone();
            std::thread::spawn(move || {
                // 页面可能二次跳转：连试三次，谁先落地谁生效
                for delay in [2_500u64, 5_000, 5_000] {
                    std::thread::sleep(std::time::Duration::from_millis(delay));
                    if web2.eval(&guard).is_err() {
                        break;
                    }
                }
            });
        }
        // 按前端闸门决定显隐：启动屏未播完 / 弹窗置顶守卫命中时保持隐藏，
        // 否则 web.show() 会把网页闪现在开机动画上
        if visible.unwrap_or(true) {
            web.show().map_err(tauri_err)?;
        } else {
            web.hide().map_err(tauri_err)?;
        }
        return Ok(serde_json::json!({
            "ok": true,
            "existed": true,
            "siteId": site.id,
            "url": site.url,
        }));
    }

    let script = format!(
        "{theme_head}{}\n{}",
        state.adapters.bridge_prelude(),
        WEB_BRIDGE_SCRIPT
    );
    let window = app
        .get_window("main")
        .ok_or_else(|| AppError::internal().with_detail("主窗口不存在"))?;
    // WebView2 启动早期环境未就绪时 add_child 会返回 HRESULT 0x8007139F
    // 「组或资源的状态不是执行请求操作的正确状态」。这里做 4 次短间隔重试，
    // 把瞬时状态错误在原生层消化掉；仍失败才把真实原因抛给前端（前端会落盘日志）。
    //
    // 0x8007139F 的另一常见根因是「同一 user data 目录被前一 WebView2 环境占用/锁未释放」：
    // web.close() 是异步销毁，旧 msedgewebview2 进程退出、EBWebView 的锁释放需要时间，
    // 立即用同一 data_directory 重建就会 0x8007139F——自愈 remount 的「close→立即 rebuild」
    // 正是「网页经常加载不起」的元凶。因此失败时轮换到带序号的 data_directory 重试，
    // 只要有一个目录可用就能挂上；成功则固定复用当前目录（尽量保留站点登录态）。
    let mut last_err: Option<tauri::Error> = None;
    // 幽灵窗口：add_child 前快照 WRY_WEBVIEW 容器，用于差集捕获 web-chat 容器 HWND
    #[cfg(windows)]
    let before_containers = ghost_guard::wry_child_hwnds(&window);
    let webchat_base = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::path::PathBuf::from("webchat-profile"));
    // 同一进程内持续递增：失败才 +1，成功则下次复用当前值（登录态尽量保留）
    static WEBCHAT_PROFILE_EPOCH: AtomicU32 = AtomicU32::new(0);
    for attempt in 1..=4 {
        let epoch = WEBCHAT_PROFILE_EPOCH.load(Ordering::Relaxed);
        let webchat_data_dir = if epoch == 0 {
            webchat_base.join("webchat-profile")
        } else {
            webchat_base.join(format!("webchat-profile-{epoch}"))
        };
        let builder = tauri::webview::WebviewBuilder::new(
            WEB_CHAT_LABEL,
            tauri::WebviewUrl::External(target.clone()),
        )
        .initialization_script(script.clone())
        // 独立 user data folder（与主窗口默认目录物理隔离，根治 0x8007139F）；
        // 失败时轮换到带序号目录重试，只要有一个可用就能挂上。
        .data_directory(webchat_data_dir);
        match window.add_child(
            builder,
            if physical_px {
                tauri::Position::Physical(tauri::PhysicalPosition::new(
                    x.round() as i32,
                    y.round() as i32,
                ))
            } else {
                tauri::Position::Logical(tauri::LogicalPosition::new(x, y))
            },
            if physical_px {
                tauri::Size::Physical(tauri::PhysicalSize::new(
                    width.round().max(1.0) as u32,
                    height.round().max(1.0) as u32,
                ))
            } else {
                tauri::Size::Logical(tauri::LogicalSize::new(width, height))
            },
        ) {
            Ok(_) => {
                last_err = None;
                break;
            }
            Err(e) => {
                eprintln!(
                    "[WebToExeLhm] mount_web_chat 创建子 Webview 失败（第 {attempt}/4 次，user-data epoch={epoch}）：{e}"
                );
                last_err = Some(e);
                // 失败即轮换 user data 目录，并加长等待给旧环境释放锁的时间
                WEBCHAT_PROFILE_EPOCH.fetch_add(1, Ordering::Relaxed);
                std::thread::sleep(std::time::Duration::from_millis(1500));
            }
        }
    }
    if let Some(e) = last_err {
        return Err(tauri_err(e));
    }

    // 新建 Webview 也补一次兜底注入：与跨站导航同理，个别站点会丢掉 initialization_script
    if let Some(web) = app.get_webview(WEB_CHAT_LABEL) {
        // 幽灵窗口：捕获本次新建的 WRY_WEBVIEW（WS_CHILD）容器 HWND，
        // 最小化时由 ghost_guard 原生 SW_HIDE 兜底（不换父窗，容器即内容宿主）。
        #[cfg(windows)]
        ghost_guard::capture_containers(&window, before_containers);
        // 启动屏闸门：前端要求初始隐藏时立即隐藏（add_child 默认可见，
        // 不补这一刀网页会在开机动画上闪现一帧）
        if visible == Some(false) {
            let _ = web.hide();
        }
        // 🪟 创建即联动：若主窗口此刻已处于最小化状态（用户最小化主窗后首次挂网页），
        // 立即隐藏子 Webview，避免「创建即幽灵窗口」；未最小化则维持 visible 语义。
        sync_child_webview_visibility(&window);
        let guard = format!(
            "{theme_head}if (!window.__WTE_BRIDGE__) {{ {}\n{} }}\n\
             if (typeof window.__WTE_APPLY_THEME__ === 'function') {{ window.__WTE_APPLY_THEME__(window.__WTE_THEME_MODE__); }}",
            state.adapters.bridge_prelude(),
            WEB_BRIDGE_SCRIPT
        );
        std::thread::spawn(move || {
            for delay in [3_000u64, 5_000, 5_000] {
                std::thread::sleep(std::time::Duration::from_millis(delay));
                if web.eval(&guard).is_err() {
                    break;
                }
            }
        });
    }

    Ok(serde_json::json!({
        "ok": true,
        "existed": false,
        "siteId": site.id,
        "url": site.url,
    }))
}

/// set_web_chat_bounds({ x, y, width, height }) -> { ok, mounted }
///
/// 右栏尺寸变化（窗口缩放 / 分栏拖动）时同步子 Webview 的矩形，不改变显隐状态。
#[tauri::command]
pub async fn set_web_chat_bounds(
    app: tauri::AppHandle,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    // true = x/y/width/height 是窗口客户区物理像素（前端已乘 devicePixelRatio）
    physical: Option<bool>,
) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    check_bounds(x, y, width, height)?;
    let Some(web) = app.get_webview(WEB_CHAT_LABEL) else {
        return Ok(serde_json::json!({ "ok": true, "mounted": false }));
    };
    let scale = app
        .get_window("main")
        .and_then(|w| w.scale_factor().ok())
        .unwrap_or(1.0);
    let (applied_x, applied_y, applied_w, applied_h) =
        apply_web_chat_bounds_unit(&web, x, y, width, height, scale, physical.unwrap_or(false))?;
    Ok(serde_json::json!({
        "ok": true,
        "mounted": true,
        "x": applied_x,
        "y": applied_y,
        "width": applied_w,
        "height": applied_h,
    }))
}

/// set_web_chat_visible({ visible }) -> { ok, mounted, visible }
///
/// 子 Webview 是原生绘制层，永远盖在同窗口的 HTML 之上；
/// 打开弹窗 / 进入其它页面时隐藏它，关闭后再显示（页面状态保留）。
#[tauri::command]
pub async fn set_web_chat_visible(
    app: tauri::AppHandle,
    visible: bool,
) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    let Some(web) = app.get_webview(WEB_CHAT_LABEL) else {
        return Ok(serde_json::json!({ "ok": true, "mounted": false }));
    };
    if visible {
        web.show().map_err(tauri_err)?;
    } else {
        web.hide().map_err(tauri_err)?;
    }
    Ok(serde_json::json!({ "ok": true, "mounted": true, "visible": visible }))
}

/// reload_web_chat() -> { ok, mounted }
///
/// 刷新右侧 AI 网页（网页内容空白/半截时手动重载）。
#[tauri::command]
pub async fn reload_web_chat(app: tauri::AppHandle) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;
    let Some(web) = app.get_webview(WEB_CHAT_LABEL) else {
        return Ok(serde_json::json!({ "ok": true, "mounted": false }));
    };
    // 原生 reload：即使渲染进程已崩溃（白屏/卡死/风控跳转后假死），WebView2 也能从控制层
    // 重启渲染进程；而 web.eval("location.reload()") 依赖「活着的」渲染进程，崩溃后必然失败——
    // 这正是「刷新网页无效、弹窗被残留 HWND 盖住点不动」的恢复缺口。
    web.reload().map_err(tauri_err)?;
    Ok(serde_json::json!({ "ok": true, "mounted": true }))
}

/// reinject_web_bridge() -> { ok, mounted }
///
/// 强制重新注入网页桥接脚本（不清空对话），用于 RPA 选择器失效/状态错乱时一键救场。
/// 桥接脚本顶部会先调用上一次的 __wte_cleanup（清 interval / observer），再重新建立监听。
#[tauri::command]
pub async fn reinject_web_bridge(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;
    let Some(web) = app.get_webview(WEB_CHAT_LABEL) else {
        return Ok(serde_json::json!({ "ok": false, "mounted": false }));
    };
    // 先执行 cleanup 并把旧实例置空，再重新注入 prelude + 桥接脚本。
    // 只 cleanup 不置空会让新脚本在 `if (window.__WTE_BRIDGE__) return;` 处直接返回，
    // 结果是「刷新桥接」把正在工作的实例清成了死对象——这才是千问桥接不起的根因之一。
    let script = format!(
        "(function(){{ try {{ if (typeof window.__wte_cleanup === 'function') window.__wte_cleanup(); }} catch(e) {{}} try {{ window.__WTE_BRIDGE__ = null; }} catch(e) {{}} {}\n{} }})();",
        state.adapters.bridge_prelude(),
        WEB_BRIDGE_SCRIPT
    );
    match web.eval(&script) {
        Ok(_) => Ok(serde_json::json!({ "ok": true, "mounted": true })),
        Err(e) => Ok(serde_json::json!({
            "ok": false,
            "mounted": true,
            "error": e.to_string(),
        })),
    }
}

/// clear_web_input() -> { ok, mounted }
///
/// 清空右侧网页输入框：降级切站前调用，避免上一个站点注入失败时框里残留半截文本，
/// 切站后又被新一轮注入叠加成脏数据。
#[tauri::command]
pub async fn clear_web_input(app: tauri::AppHandle) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;
    let Some(web) = app.get_webview(WEB_CHAT_LABEL) else {
        return Ok(serde_json::json!({ "ok": false, "mounted": false }));
    };
    let script = "(function(){ try { if (window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.clearInput) return window.__WTE_BRIDGE__.clearInput(); } catch(e) {} return false; })();";
    match web.eval(script) {
        Ok(_) => Ok(serde_json::json!({ "ok": true, "mounted": true })),
        Err(e) => Ok(serde_json::json!({
            "ok": false,
            "mounted": true,
            "error": e.to_string(),
        })),
    }
}

/// 网页输入框接管开关：`set_web_takeover(enabled)`。
///
/// 开启后，用户直接在网页 AI 输入框按回车/点发送时，桥接先拦下不回显，
/// 通过 `web-ai-user-submit` 事件把原文交给平台；平台完成需求分析与技能挂载后，
/// 再把「系统协议 + 用户原话」统一发进网页——两个输入入口行为完全一致。
///
/// 网页未挂载时静默返回 `{ ok:false, mounted:false }`，不打断调用方。
#[tauri::command]
pub async fn set_web_takeover(
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;
    let Some(web) = app.get_webview(WEB_CHAT_LABEL) else {
        return Ok(serde_json::json!({ "ok": false, "mounted": false }));
    };
    match web.eval(&takeover_script(enabled)) {
        Ok(_) => Ok(serde_json::json!({ "ok": true, "mounted": true, "enabled": enabled })),
        Err(e) => Ok(serde_json::json!({
            "ok": false,
            "mounted": true,
            "error": e.to_string(),
        })),
    }
}

/// 释放网页输入框的「等待处理」锁。
///
/// 拦截后到平台真正发送之间可能间隔十几秒（意图分析 / 技能挂载），
/// 期间桥接会持续拦下重复回车；平台处理结束（发送 / 不发送 / 失败）调用本命令解锁。
#[tauri::command]
pub async fn release_web_submit_hold(app: tauri::AppHandle) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;
    let Some(web) = app.get_webview(WEB_CHAT_LABEL) else {
        return Ok(serde_json::json!({ "ok": false, "mounted": false }));
    };
    match web.eval("window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.releaseSubmitHold();") {
        Ok(_) => Ok(serde_json::json!({ "ok": true, "mounted": true })),
        Err(e) => Ok(serde_json::json!({
            "ok": false,
            "mounted": true,
            "error": e.to_string(),
        })),
    }
}

/// 生成接管开关脚本（纯函数，便于单测）。
///
/// F2 真机教训（12-05）：宿主 `eval` 拿不到返回值，页面导航中桥接尚未注入时
/// `window.__WTE_BRIDGE__ && ...` 求值为 `undefined`，eval 依旧返回 Ok ——
/// 前端于是以为接管已开、实际一次都没开过。
/// 这里改为：桥接不存在就通过 IPC 主动回报 `miss:"bridge-not-ready"`，
/// 前端收到后等 boot/ready 自动重试；桥接存在则返回真实生效值。
fn takeover_script(enabled: bool) -> String {
    format!(
        r#"(function(){{var b=window.__WTE_BRIDGE__;if(!b||typeof b.setTakeOver!=="function"){{try{{window.__TAURI_INTERNALS__.invoke("plugin:event|emit",{{event:"web-ai-takeover",payload:{{enabled:null,expect:{v},applied:false,miss:"bridge-not-ready",ts:Date.now()}}}});}}catch(e){{}}return false;}}return b.setTakeOver({v})==={v};}})();"#,
        v = if enabled { "true" } else { "false" }
    )
}

/// inject_real_enter({ x, y }) -> { ok }
///
/// 反自动化兜底：豆包等站点会忽略 JS 合成点击/回车（isTrusted 校验），
/// 但 OS 级真实输入有效（已实机验证）。在指定逻辑坐标注入真实「点击聚焦 + 回车」：
/// 坐标为 CSS 逻辑像素，内部乘窗口缩放换算成物理屏幕坐标；
/// 输入序列放到独立线程执行，避免阻塞 async 运行时。
#[tauri::command]
pub async fn inject_real_enter(
    app: tauri::AppHandle,
    x: f64,
    y: f64,
) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    #[cfg(windows)]
    {
        extern "system" {
            fn SetCursorPos(x: i32, y: i32) -> i32;
            fn mouse_event(flags: u32, dx: u32, dy: u32, data: u32, extra: usize);
            fn keybd_event(vk: u8, scan: u8, flags: u32, extra: usize);
        }
        const MOUSEEVENTF_LEFTDOWN: u32 = 0x0002;
        const MOUSEEVENTF_LEFTUP: u32 = 0x0004;
        const KEYEVENTF_KEYUP: u32 = 0x0002;
        const VK_RETURN: u8 = 0x0D;

        let scale = app
            .get_window("main")
            .and_then(|w| w.scale_factor().ok())
            .unwrap_or(1.0);
        let px = (x * scale).round() as i32;
        let py = (y * scale).round() as i32;
        std::thread::spawn(move || {
            unsafe { SetCursorPos(px, py) };
            std::thread::sleep(std::time::Duration::from_millis(120));
            unsafe {
                mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
                mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
            unsafe {
                keybd_event(VK_RETURN, 0, 0, 0);
                keybd_event(VK_RETURN, 0, KEYEVENTF_KEYUP, 0);
            }
        });
        Ok(serde_json::json!({ "ok": true }))
    }
    #[cfg(not(windows))]
    {
        let _ = (&app, x, y);
        Err(AppError::internal().with_detail("真实输入注入仅支持 Windows 平台"))
    }
}

/// inject_real_paste({ x, y, text }) -> { ok }
///
/// 终极兜底：千问这类 Lexical 富文本编辑器会忽略 JS 合成事件（isTrusted 校验），
/// 「原值 Setter + InputEvent」被重渲染抹掉。这里改为 OS 级真实操作：
/// 写入系统剪贴板 → 真实鼠标点击输入框聚焦 → 真实 Ctrl+V 粘贴。
/// 编辑器收到的是可信粘贴事件，任何前端框架都拦不住。坐标同样是 CSS 逻辑像素。
#[tauri::command]
pub async fn inject_real_paste(
    app: tauri::AppHandle,
    x: f64,
    y: f64,
    text: String,
) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    #[cfg(windows)]
    {
        extern "system" {
            fn SetCursorPos(x: i32, y: i32) -> i32;
            fn mouse_event(flags: u32, dx: u32, dy: u32, data: u32, extra: usize);
            fn keybd_event(vk: u8, scan: u8, flags: u32, extra: usize);
            fn OpenClipboard(hwnd: *mut std::ffi::c_void) -> i32;
            fn EmptyClipboard() -> i32;
            fn SetClipboardData(format: u32, h: *mut std::ffi::c_void) -> *mut std::ffi::c_void;
            fn CloseClipboard() -> i32;
            fn GlobalAlloc(flags: u32, bytes: usize) -> *mut std::ffi::c_void;
            fn GlobalLock(handle: *mut std::ffi::c_void) -> *mut std::ffi::c_void;
            fn GlobalUnlock(handle: *mut std::ffi::c_void) -> i32;
        }
        const MOUSEEVENTF_LEFTDOWN: u32 = 0x0002;
        const MOUSEEVENTF_LEFTUP: u32 = 0x0004;
        const KEYEVENTF_KEYUP: u32 = 0x0002;
        const CF_UNICODETEXT: u32 = 13;
        const GMEM_MOVEABLE: u32 = 0x0002;
        const VK_CONTROL: u8 = 0x11;
        const VK_V: u8 = 0x56;

        let scale = app
            .get_window("main")
            .and_then(|w| w.scale_factor().ok())
            .unwrap_or(1.0);
        let px = (x * scale).round() as i32;
        let py = (y * scale).round() as i32;

        // 先把文本写进系统剪贴板（UTF-16 + NUL 结尾），失败就直接返回
        let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes = wide.len() * 2;
        let mut clipboard_ok = false;
        unsafe {
            if OpenClipboard(std::ptr::null_mut()) != 0 {
                let _ = EmptyClipboard();
                let handle = GlobalAlloc(GMEM_MOVEABLE, bytes);
                if !handle.is_null() {
                    let locked = GlobalLock(handle);
                    if !locked.is_null() {
                        std::ptr::copy_nonoverlapping(
                            wide.as_ptr(),
                            locked as *mut u16,
                            wide.len(),
                        );
                        let _ = GlobalUnlock(handle);
                        let set = SetClipboardData(CF_UNICODETEXT, handle);
                        clipboard_ok = !set.is_null();
                    }
                }
                let _ = CloseClipboard();
            }
        }
        if !clipboard_ok {
            return Err(AppError::internal().with_detail("写入系统剪贴板失败"));
        }

        std::thread::spawn(move || {
            unsafe { SetCursorPos(px, py) };
            std::thread::sleep(std::time::Duration::from_millis(120));
            unsafe {
                mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
                mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
            }
            std::thread::sleep(std::time::Duration::from_millis(260));
            unsafe {
                keybd_event(VK_CONTROL, 0, 0, 0);
                keybd_event(VK_V, 0, 0, 0);
                keybd_event(VK_V, 0, KEYEVENTF_KEYUP, 0);
                keybd_event(VK_CONTROL, 0, KEYEVENTF_KEYUP, 0);
            }
            std::thread::sleep(std::time::Duration::from_millis(80));
            // 触发页面的 input 事件链（真实粘贴已让框架自己更新 state，这里不再补发 JS 事件）
        });
        Ok(serde_json::json!({ "ok": true }))
    }
    #[cfg(not(windows))]
    {
        let _ = (&app, x, y, &text);
        Err(AppError::internal().with_detail("真实粘贴仅支持 Windows 平台"))
    }
}

/// 超过该字符数改用「临时文件上传 / 分段发送」，避免网页输入框截断长文本。
const LONG_PROMPT_CHARS: usize = 3000;

/// 按行把长文本切成不超过 `max` 字符的片段；单行超长时按字符硬切。
fn split_prompt(text: &str, max: usize) -> Vec<String> {
    let mut parts: Vec<String> = Vec::new();
    let mut cur = String::new();
    for line in text.lines() {
        let line = format!("{line}\n");
        if !cur.is_empty() && cur.chars().count() + line.chars().count() > max {
            parts.push(std::mem::take(&mut cur));
        }
        if line.chars().count() > max {
            let mut rest = line.as_str();
            while rest.chars().count() > max {
                let cut = rest
                    .char_indices()
                    .nth(max)
                    .map(|(i, _)| i)
                    .unwrap_or(rest.len());
                parts.push(rest[..cut].to_string());
                rest = &rest[cut..];
            }
            cur.push_str(rest);
        } else {
            cur.push_str(&line);
        }
    }
    if !cur.is_empty() {
        parts.push(cur);
    }
    if parts.is_empty() {
        parts.push(text.to_string());
    }
    parts
}

/// 长提示词落盘到 `%TEMP%/webtoexe/`，返回文件名（注入网页时作为附件名）。
fn write_temp_prompt(text: &str) -> Result<String, AppError> {
    let dir = std::env::temp_dir().join("webtoexe");
    std::fs::create_dir_all(&dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let name = format!("webtoexe-prompt-{stamp}.txt");
    std::fs::write(dir.join(&name), text)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(name)
}

/// 从提示词正文推断本轮要的产物语言（只用于生成长文本附件的那句说明）。
///
/// 真机 21:52 的坑：用户要"写一个倒计时时钟，单文件 HTML"，平台却把附件说明写成
/// "按要求修改并重新输出完整的 C++17 源代码"——网页 AI 拿着这句话自然吐 cpp，
/// 后面整条编译链路（MinGW / g++）全跟着跑偏。说明必须跟着本轮真实产物走。
fn detect_prompt_lang(text: &str) -> &'static str {
    // 只看需求段：平台会把整套系统契约一起塞进 payload，契约里出现 cpp / g++ 字样时，
    // 会把"要一个 HTML"的需求误判成 cpp（真机 22:02 附件说明就退回了 C++ 话术）。
    let focus = match text.rfind("【需求】") {
        Some(i) => &text[i..],
        None => text,
    };
    let low = focus.to_lowercase();
    if low.contains("```html") || low.contains("<html") || low.contains("<!doctype") {
        return "html";
    }
    if low.contains("html")
        || low.contains("网页")
        || low.contains("单文件")
        || low.contains("浏览器")
    {
        return "html";
    }
    if low.contains("```python")
        || low.contains("pyinstaller")
        || low.contains("import ")
        || low.contains("def ")
    {
        return "python";
    }
    if low.contains("```cpp")
        || low.contains("c++17")
        || low.contains("c++")
        || low.contains("#include")
        || low.contains("g++")
    {
        return "cpp";
    }
    "text"
}

/// send_web_prompt({ text, fresh? }) -> { ok, mode, parts? }
///
/// 短文本直接填入网页输入框发送；
/// 超过 3000 字符时先写临时文件，再尝试注入网页的 `input[type=file]` 作为附件上传；
/// 网页没有文件入口或注入失败时，桥接脚本会自动改为「Part 1/N」分段发送。
///
/// `fresh = true`：新任务首条需求，先点站点「新建对话」隔离上一轮上下文；
/// 修复轮 / 自愈重发 / 切站重发一律传 false，否则会把同一任务切成多个对话、丢掉上下文。
#[tauri::command]
pub async fn send_web_prompt(
    app: tauri::AppHandle,
    text: String,
    fresh: Option<bool>,
) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    let web = app.get_webview(WEB_CHAT_LABEL).ok_or_else(|| {
        AppError::internal().with_detail("网页尚未加载，请先切换到「网页对话」标签")
    })?;

    // JSON 序列化后再拼进 JS，避免换行、引号与反斜杠破坏脚本
    let json = |v: &str| {
        serde_json::to_string(v).map_err(|e| AppError::internal().with_detail(e.to_string()))
    };

    // 新任务先隔离上下文：桥接一直有 newChat()，但没有任何调用方，
    // 导致每轮都接着上一轮的网页对话（旧项目内容混进新需求，表现为「网页 AI 错乱」）。
    let fresh_prefix = if fresh.unwrap_or(false) {
        "if (window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.newChat) { try { window.__WTE_BRIDGE__.newChat(); } catch (e) {} }"
    } else {
        ""
    };

    // 桥接脚本缺失时不能静默失败（否则消息被丢弃、前端白等 45 秒再切站）：
    // 主动回传状态，前端据此重新注入桥接并重发一次。
    let missing = "if (!window.__WTE_BRIDGE__) { try { window.__TAURI_INTERNALS__.invoke(\"plugin:event|emit\", { event: \"web-ai-status\", payload: { stage: \"bridge-missing\", message: \"网页桥接未注入，消息未送达网页（请点「刷新桥接」重试）\", ts: Date.now() } }); } catch (e) {} }";

    let chars = text.chars().count();
    if chars > LONG_PROMPT_CHARS {
        let file_name = write_temp_prompt(&text)?;
        let parts = split_prompt(&text, LONG_PROMPT_CHARS);
        // 附件说明按本轮真实产物语言生成，绝不写死 C++
        let instruction = match detect_prompt_lang(&text) {
            "html" => "附件包含本轮完整的报错信息与修复要求。请阅读附件内容，按要求修改，只输出一个 ```html 代码块（完整、可直接双击运行的单文件 HTML）。",
            "python" => "附件包含本轮完整的报错信息与修复要求。请阅读附件内容，按要求修改，只输出一个 ```python 代码块（完整可运行）。",
            "cpp" => "附件包含本轮完整的报错信息与修复要求。请阅读附件内容，按要求修改并重新输出完整的 C++17 源代码（只输出一个 ```cpp 代码块）。",
            _ => "附件包含本轮的完整需求与上下文。请阅读附件内容，按下发的需求产出完整源码，只输出一个代码块（语言与本轮需求一致）。",
        };
        let script = format!(
            "{}{} window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.sendPromptWithFile({}, {}, {}, {});",
            missing,
            fresh_prefix,
            json(instruction)?,
            json(&file_name)?,
            json(&text)?,
            serde_json::to_string(&parts)
                .map_err(|e| AppError::internal().with_detail(e.to_string()))?,
        );
        web.eval(&script)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
        return Ok(serde_json::json!({
            "ok": true,
            "mode": "file",
            "file": file_name,
            "parts": parts.len(),
            "chars": chars,
        }));
    }

    let script = format!(
        "{}{} window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.sendPrompt({});",
        missing,
        fresh_prefix,
        json(&text)?,
    );
    web.eval(&script)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;

    Ok(serde_json::json!({ "ok": true, "mode": "direct", "chars": chars }))
}

/// 清洗 URL：剥掉双引号与控制字符（防注入、防换行把命令切两行）。
fn sanitize_url(url: &str) -> String {
    url.chars()
        .filter(|c| *c != '"' && !c.is_control())
        .collect()
}

/// Windows 下用 ShellExecuteW 打开 URL。
///
/// 为什么不再走 `cmd /C start`：URL 交给 cmd 后要面对两重解析——裸 URL 里的 `&` 会被当成
/// 命令分隔符（实测 `...?host=x&tls=1` 被截断，报 `'tls' is not recognized`）；补上引号后
/// `start` 又会把第一个带引号的实参当窗口标题，最终弹出「Windows 找不到文件
/// \http://127.0.0.1:8787/...」（用户实测弹窗）。ShellExecuteW 直接交给系统 shell 处理，
/// 不做命令解析，查询串原样传给默认浏览器。
#[cfg(target_os = "windows")]
fn shell_open_url(url: &str) -> Result<(), AppError> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    fn wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let verb = wide("open");
    let target = wide(url);
    // SAFETY: 两个字符串都是本栈帧内有效且以 NUL 结尾的宽字符缓冲；
    // 其余参数按 Win32 约定传空（父窗口 / 参数 / 工作目录）。
    let ret = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    // Win32 HINSTANCE 约定：返回值 > 32 才是成功（windows-sys 把它暴露成 *mut c_void）
    let code = ret as isize;
    if code > 32 {
        Ok(())
    } else {
        Err(AppError::internal().with_detail(format!(
            "系统未能打开链接（ShellExecuteW 返回 {code}）：{url}"
        )))
    }
}

/// open_url(url) -> { ok }：用系统默认浏览器打开外链（仅允许 http/https）。
#[tauri::command]
pub async fn open_url(url: String) -> Result<(), AppError> {
    let clean = sanitize_url(&url);
    if !(clean.starts_with("https://") || clean.starts_with("http://")) {
        return Err(AppError::new("URL_INVALID", "只允许打开 http/https 链接"));
    }
    #[cfg(target_os = "windows")]
    {
        tokio::task::spawn_blocking(move || shell_open_url(&clean))
            .await
            .map_err(|e| AppError::internal().with_detail(format!("打开浏览器失败：{e}")))?
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::process::Command::new("xdg-open")
            .arg(&clean)
            .spawn()
            .map_err(|e| AppError::internal().with_detail(format!("打开浏览器失败：{e}")))?;
        Ok(())
    }
}

/// pick_image() -> Option<String>
///
/// 截图转代码：弹出文件对话框选择本地图片（png/jpg/jpeg/webp/gif/bmp），取消返回 None。
#[tauri::command]
pub async fn pick_image(app: tauri::AppHandle) -> Result<Option<String>, AppError> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app
        .dialog()
        .file()
        .add_filter("图片", &["png", "jpg", "jpeg", "webp", "gif", "bmp"])
        .blocking_pick_file()
        .and_then(|p| p.into_path().ok());
    Ok(picked.map(|p| p.to_string_lossy().to_string()))
}

/// capture_screen() -> { path, preview }
///
/// 一键截屏：用系统 PowerShell 截取虚拟桌面（多显示器全覆盖），
/// 保存 PNG 到临时目录，并顺手生成 220px 缩略图 base64 供对话框预览。
#[tauri::command]
pub async fn capture_screen() -> Result<serde_json::Value, AppError> {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!("webtoexe-shot-{ts}.png"));
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let path_ps = path.to_string_lossy().replace('\\', "/");
    // 整段脚本写成一行，避免 PowerShell 解析换行问题；缩略图以 base64 输出到 stdout
    let script = format!(
        "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; \
         $r=[System.Windows.Forms.SystemInformation]::VirtualScreen; \
         $bmp=New-Object System.Drawing.Bitmap $r.Width,$r.Height; \
         $g=[System.Drawing.Graphics]::FromImage($bmp); \
         $g.CopyFromScreen($r.Location,[System.Drawing.Point]::Empty,$r.Size); \
         $bmp.Save('{path_ps}',[System.Drawing.Imaging.ImageFormat]::Png); \
         $w=220; $h=[int]($r.Height*220/$r.Width); \
         $thumb=New-Object System.Drawing.Bitmap $w,$h; \
         $tg=[System.Drawing.Graphics]::FromImage($thumb); \
         $tg.DrawImage($bmp,0,0,$w,$h); \
         $ms=New-Object System.IO.MemoryStream; \
         $thumb.Save($ms,[System.Drawing.Imaging.ImageFormat]::Png); \
         [Console]::Out.Write([Convert]::ToBase64String($ms.ToArray())); \
         $tg.Dispose(); $thumb.Dispose(); $g.Dispose(); $bmp.Dispose(); $ms.Dispose()"
    );
    let mut cmd = tokio::process::Command::new("powershell");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        &script,
    ]);
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let out = cmd
        .output()
        .await
        .map_err(|e| AppError::internal().with_detail(format!("截屏进程启动失败：{e}")))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(AppError::new(
            "SCREENSHOT_FAILED",
            format!("截屏失败：{}", err.trim()),
        ));
    }
    if !path.exists() {
        return Err(AppError::new(
            "SCREENSHOT_FAILED",
            "截屏失败：未生成图片文件",
        ));
    }
    let preview = String::from_utf8_lossy(&out.stdout).trim().to_string();
    Ok(serde_json::json!({
        "path": path.to_string_lossy().to_string(),
        "preview": if preview.is_empty() { String::new() } else { format!("data:image/png;base64,{preview}") },
    }))
}

/// 保存粘贴的剪贴板图片（base64 data URL）到临时目录，返回路径供主脑读取。
/// 对话框「截图粘贴」：浏览器拿到剪贴板 PNG/JPEG → data URL → 这里解码写盘，
/// 复用既有「图片文件路径 → 缩略图/视觉链路」流程（与 capture_screen 同口径）。
#[tauri::command]
pub fn save_pasted_image(data_url: String) -> Result<serde_json::Value, AppError> {
    let b64 = data_url
        .split_once("base64,")
        .map(|(_, b)| b.trim().to_string())
        .filter(|b| !b.is_empty())
        .ok_or_else(|| AppError::new("PASTE_IMAGE_INVALID", "粘贴内容不是 base64 图片（data:image/...;base64,...）"))?;
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&b64)
        .map_err(|e| AppError::new("PASTE_IMAGE_INVALID", format!("粘贴图片解码失败：{e}")))?;
    if bytes.is_empty() {
        return Err(AppError::new("PASTE_IMAGE_INVALID", "粘贴图片数据为空"));
    }
    // 上限 12MB（与 ui_cloner/desktop_look 同口径，避免 base64 大图拖垮 WebView 与请求体）
    if bytes.len() > 12 * 1024 * 1024 {
        return Err(AppError::new("PASTE_IMAGE_TOO_BIG", "粘贴图片超过 12MB，请压缩后重试"));
    }
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!("webtoexe-paste-{ts}.png"));
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(&path, &bytes)
        .map_err(|e| AppError::new("PASTE_IMAGE_SAVE_FAILED", format!("保存粘贴图片失败：{e}")))?;
    Ok(serde_json::json!({ "path": path.to_string_lossy().to_string() }))
}

/// send_web_image(image_path, prompt) -> { ok, file_name, bytes }
///
/// 截图转代码：读取本地图片 → base64 → 桥接脚本把图片注入网页 input[type=file]，
/// 附件就位后自动发送 prompt（默认「请参考这张图片，帮我写出对应的程序。」）。
/// 图片大小限制 20 MB，防止 eval 脚本过长拖垮子 Webview。
#[tauri::command]
pub async fn send_web_image(
    app: tauri::AppHandle,
    image_path: String,
    prompt: Option<String>,
) -> Result<serde_json::Value, AppError> {
    use base64::Engine;
    use tauri::Manager;

    let path = std::path::PathBuf::from(&image_path);
    // 先按元数据判超限，避免把超大图整份读进内存后再报错
    let meta = std::fs::metadata(&path)
        .map_err(|e| AppError::new("IMAGE_IO", format!("无法读取图片：{e}")))?;
    if meta.len() > 20 * 1024 * 1024 {
        return Err(AppError::new(
            "IMAGE_TOO_LARGE",
            "图片超过 20 MB，请先压缩再上传",
        ));
    }
    let bytes = std::fs::read(&path)
        .map_err(|e| AppError::new("IMAGE_IO", format!("无法读取图片：{e}")))?;
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("screenshot.png")
        .to_string();
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("png")
        .to_ascii_lowercase();
    let mime = match ext.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        _ => "image/png",
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);

    let web = app.get_webview(WEB_CHAT_LABEL).ok_or_else(|| {
        AppError::internal().with_detail("网页尚未加载，请先切换到「网页对话」标签")
    })?;
    // None（前端没传 prompt）→ 用默认自动发；Some(s)（哪怕是空串）→ 直接传给 JS
    // 空串在 JS 端会导致「只注图不发 prompt」——主脑多模态链路专用
    let prompt_str = match prompt {
        Some(p) => p,
        None => "请参考这张图片，帮我写出对应的程序。".to_string(),
    };
    let script = format!(
        "window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.sendImagePrompt({}, {}, {}, {});",
        serde_json::to_string(&b64).map_err(|e| AppError::internal().with_detail(e.to_string()))?,
        serde_json::to_string(mime).map_err(|e| AppError::internal().with_detail(e.to_string()))?,
        serde_json::to_string(&file_name)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?,
        serde_json::to_string(&prompt_str)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?,
    );
    web.eval(&script)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;

    Ok(serde_json::json!({
        "ok": true,
        "fileName": file_name,
        "bytes": bytes.len(),
    }))
}

/// send_web_brain_prompt(prompt, timeoutMs) -> { ok }
/// 副脑 RPA 代发：把问题送入网页 AI 并等待纯文本回复（结果经 web-ai-brain-reply 事件回传）。
/// 前端配合 30s 超时实现「RPA → API → 本地正则」三级降级。
#[tauri::command]
pub async fn send_web_brain_prompt(
    app: tauri::AppHandle,
    prompt: String,
    timeout_ms: Option<u32>,
) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    let web = app
        .get_webview(WEB_CHAT_LABEL)
        .ok_or_else(|| AppError::internal().with_detail("网页尚未加载，请先挂载网页对话"))?;
    let json = serde_json::to_string(&prompt)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let ms = timeout_ms.unwrap_or(30000);
    let script = format!("window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.askBrain({json}, {ms});");
    web.eval(&script)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(serde_json::json!({ "ok": true }))
}

/// 提取网页精简 DOM（≤5000 字符），经 web-ai-dom 事件回传；供 RPA 自愈使用。
#[tauri::command]
pub async fn extract_web_dom(app: tauri::AppHandle) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    let web = app
        .get_webview(WEB_CHAT_LABEL)
        .ok_or_else(|| AppError::internal().with_detail("网页尚未加载，请先挂载网页对话"))?;
    web.eval("window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.reportDom();")
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(serde_json::json!({ "ok": true }))
}

/// 关闭右侧网页 webview（自愈重挂载用）：下次 mount_web_chat 会按最新选择器配置重建。
#[tauri::command]
pub async fn close_web_chat(app: tauri::AppHandle) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    if let Some(web) = app.get_webview(WEB_CHAT_LABEL) {
        web.close()
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    Ok(serde_json::json!({ "ok": true }))
}

// ---------------------------------------------------------------------------
// 后台 RPA 探测（V6.3 · 网页插件后台化）：网页插件接入不再占用主界面可见网页区。
// 用独立不可见子 Webview（RPA_PROBE_LABEL）加载目标 URL + 注入桥接，抓完精简 DOM
// 即关闭，只在中间栏日志输出进度。与 web-chat（用户正在浏览的网页）完全隔离。
// ---------------------------------------------------------------------------

/// 后台拉起不可见 Webview 加载目标 URL（网页插件 RPA 探测用）。
/// 复用 web-chat 的桥接注入（theme_head + bridge_prelude + WEB_BRIDGE_SCRIPT），
/// 创建后立即隐藏、位置放屏幕外，绝不与主界面可见网页区冲突。
#[tauri::command]
pub async fn spawn_rpa_probe(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    url: String,
    theme_mode: Option<String>,
) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    // 先关旧探测（重复接入时复用干净实例）
    if let Some(web) = app.get_webview(RPA_PROBE_LABEL) {
        let _ = web.close();
    }
    let theme_mode = normalize_theme_mode(theme_mode.as_deref());
    let theme_head = format!("window.__WTE_THEME_MODE__ = \"{theme_mode}\";\n");
    let target: tauri::Url = url
        .parse()
        .map_err(|e| AppError::internal().with_detail(format!("URL 解析失败: {e}")))?;
    let script = format!(
        "{theme_head}{}\n{}",
        state.adapters.bridge_prelude(),
        WEB_BRIDGE_SCRIPT
    );
    let window = app
        .get_window("main")
        .ok_or_else(|| AppError::internal().with_detail("主窗口不存在"))?;
    let probe_data_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::path::PathBuf::from("rpa-probe-profile"))
        .join("rpa-probe-profile");
    let builder =
        tauri::webview::WebviewBuilder::new(RPA_PROBE_LABEL, tauri::WebviewUrl::External(target))
            .initialization_script(script)
            // 独立 user data：与 mount_web_chat 同理，避免同 user data 双环境 0x8007139F
            .data_directory(probe_data_dir);
    // 屏幕外坐标 + 完整尺寸：WebView2 离屏仍能正常渲染桥接/JS，不抢占可见区域
    window
        .add_child(
            builder,
            tauri::LogicalPosition::new(-32000.0, -32000.0),
            tauri::LogicalSize::new(1024.0, 768.0),
        )
        .map_err(tauri_err)?;
    // 立即隐藏，双保险（位置已在屏幕外）
    if let Some(web) = app.get_webview(RPA_PROBE_LABEL) {
        let _ = web.hide();
        // 兜底注入：同 mount_web_chat 的 guard 模式（个别站点会丢 initialization_script）
        let guard = format!(
            "{theme_head}if (!window.__WTE_BRIDGE__) {{ {}\n{} }}",
            state.adapters.bridge_prelude(),
            WEB_BRIDGE_SCRIPT
        );
        let web2 = web.clone();
        std::thread::spawn(move || {
            for delay in [2_500u64, 5_000] {
                std::thread::sleep(std::time::Duration::from_millis(delay));
                if web2.eval(&guard).is_err() {
                    break;
                }
            }
        });
    }
    Ok(serde_json::json!({ "ok": true }))
}

/// 后台 RPA 探测：在不可见 Webview 里提取精简 DOM（web-ai-dom 事件回传前端）。
#[tauri::command]
pub async fn extract_rpa_dom(app: tauri::AppHandle) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    let web = app
        .get_webview(RPA_PROBE_LABEL)
        .ok_or_else(|| AppError::internal().with_detail("后台 RPA 探测尚未就绪"))?;
    web.eval("window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.reportDom();")
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(serde_json::json!({ "ok": true }))
}

/// 关闭后台 RPA 探测 Webview（拿到结果 / 出错时都调用，避免残留占用）。
#[tauri::command]
pub async fn close_rpa_probe(app: tauri::AppHandle) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    if let Some(web) = app.get_webview(RPA_PROBE_LABEL) {
        web.close()
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    Ok(serde_json::json!({ "ok": true }))
}

/// 本地 HTML 产物 UI 验收探针脚本：
/// 等 DOM 就绪 → 找主流程按钮（开始/重开/继续）→ 真实 DOM click → 对比页面文本是否变化
/// → 通过 `probe-ui-result` 事件逐阶段回传主窗口。危险按钮（退出/购买/重置）绝不点击。
const UI_PROBE_HARNESS: &str = r#"
(function () {
  var emit = function (stage, payload) {
    try {
      window.__TAURI_INTERNALS__.invoke('plugin:event|emit', {
        event: 'probe-ui-result',
        payload: Object.assign({ stage: stage, ts: Date.now() }, payload || {})
      });
    } catch (e) { /* 桥接未就绪时静默 */ }
  };
  var CLICK = /开始|开局|新游戏|重新开始|重玩|继续|启动|START|PLAY|RESTART/i;
  var DANGER = /退出|关闭|删除|卸载|购买|支付|充值|重置|清空|格式化/i;
  function text(el) {
    return String((el && (el.innerText || el.value || el.getAttribute('aria-label'))) || '').replace(/\s+/g, ' ').trim();
  }
  function sig() {
    try { return (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 1200); } catch (e) { return ''; }
  }
  function candidates() {
    var all = document.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"], a');
    var out = [];
    for (var i = 0; i < all.length && out.length < 2; i++) {
      var el = all[i];
      var name = text(el);
      if (!name || DANGER.test(name) || !CLICK.test(name)) continue;
      if (el.disabled) continue;
      out.push({ el: el, name: name.slice(0, 40) });
    }
    return out;
  }
  function run() {
    emit('ready', { title: document.title || '', url: location.href });
    var before = sig();
    var cs = candidates();
    emit('candidates', { names: cs.map(function (c) { return c.name; }) });
    if (!cs.length) {
      emit('result', { ok: true, reason: '页面已加载，未找到可点击的主流程控件' });
      return;
    }
    var tried = 0;
    function next() {
      if (tried >= cs.length) {
        emit('result', { ok: false, reason: '点击主流程控件后页面无变化' });
        return;
      }
      var c = cs[tried++];
      try {
        c.el.click();
        emit('click', { name: c.name, ok: true });
      } catch (e) {
        emit('click', { name: c.name, ok: false });
        next();
        return;
      }
      setTimeout(function () {
        if (sig() !== before) {
          emit('result', { ok: true, reason: '点击「' + c.name + '」后页面已变化' });
        } else {
          next();
        }
      }, 800);
    }
    next();
  }
  window.addEventListener('error', function (e) {
    emit('error', { message: String((e && e.message) || e) });
  });
  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(run, 400);
  } else {
    document.addEventListener('DOMContentLoaded', function () { setTimeout(run, 400); });
  }
})();
"#;

/// 打开本地 HTML 产物验收探针：隐藏 Webview 加载真实页面，由页面内脚本点击并通过
/// `probe-ui-result` 事件回传。仅本地 file://，不授予任何自定义命令。
#[tauri::command]
pub async fn spawn_ui_probe(
    app: tauri::AppHandle,
    html_path: String,
) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    if let Some(web) = app.get_webview(UI_PROBE_LABEL) {
        let _ = web.close();
    }
    let path = std::path::PathBuf::from(&html_path);
    if !path.is_file() {
        return Err(AppError::new(
            "UI_PROBE_NO_FILE",
            format!("产物 HTML 不存在：{html_path}"),
        ));
    }
    let target = tauri::Url::from_file_path(&path)
        .map_err(|_| AppError::internal().with_detail("HTML 路径无法转换为 file URL"))?;
    let window = app
        .get_window("main")
        .ok_or_else(|| AppError::internal().with_detail("主窗口不存在"))?;
    let profile = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::path::PathBuf::from("ui-probe-profile"))
        .join("ui-probe-profile");
    let builder =
        tauri::webview::WebviewBuilder::new(UI_PROBE_LABEL, tauri::WebviewUrl::External(target))
            .initialization_script(UI_PROBE_HARNESS)
            // 独立 user data：与 web-chat / rpa-probe 隔离，避免同 user data 双环境冲突
            .data_directory(profile);
    window
        .add_child(
            builder,
            tauri::LogicalPosition::new(-32000.0, -32000.0),
            tauri::LogicalSize::new(1280.0, 800.0),
        )
        .map_err(tauri_err)?;
    if let Some(web) = app.get_webview(UI_PROBE_LABEL) {
        let _ = web.hide();
    }
    Ok(serde_json::json!({ "ok": true }))
}

/// 关闭本地 HTML 验收探针（拿到结果 / 超时都调用，避免残留）
#[tauri::command]
pub async fn close_ui_probe(app: tauri::AppHandle) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    if let Some(web) = app.get_webview(UI_PROBE_LABEL) {
        web.close()
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    Ok(serde_json::json!({ "ok": true }))
}

/// exec_webview_script({ script }) -> { ok }
///
/// 向前端子 Webview 注入任意 JS（执行 bridge 内部方法或操作 DOM）。
/// 失败静默（网页未挂载时直接返回 ok=false，不抛错），避免主题切换时前端崩。
#[tauri::command]
pub async fn exec_webview_script(
    app: tauri::AppHandle,
    script: String,
) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    let Some(web) = app.get_webview(WEB_CHAT_LABEL) else {
        return Ok(serde_json::json!({ "ok": false, "mounted": false }));
    };
    // 包裹 try/catch，让网页内 JS 错误不冒泡到 Rust
    let wrapped = format!(
        "(function() {{ try {{ {} }} catch(e) {{ console.warn('[WTE] theme-inject error:', e); }} }})();",
        script
    );
    match web.eval(&wrapped) {
        Ok(_) => Ok(serde_json::json!({ "ok": true, "mounted": true })),
        Err(e) => Ok(serde_json::json!({
            "ok": false,
            "mounted": true,
            "error": e.to_string(),
        })),
    }
}

/// 构造注入网页的强制抓取脚本。
///
/// `skip_validate` 决定桥接是否跳过完整性校验：
/// - 手动按钮 / 主脑已判定「代码被截断」→ true：把现有代码抓回来交给 Refiner 修，不能因为
///   校验不通过就永远抓不到（这正是自动兜底此前失效的原因）；
/// - 45 秒超时等「不确定是否完整」的场景 → false：保留校验，宁可继续等也不把半截代码当结果。
fn force_extract_script(reason: &str, skip_validate: bool) -> String {
    // reason 由平台自己产生（不含用户输入），这里仍做一次转义，避免将来接用户文本时注入
    let safe = reason.replace('\\', "\\\\").replace('\'', "\\'");
    let flag = if skip_validate { ", true" } else { "" };
    format!(
        concat!(
            "if (window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.forceExtract) {{",
            "  window.__WTE_BRIDGE__.forceExtract('{reason}'{flag});",
            "}} else if (window.__TAURI_INTERNALS__) {{",
            "  window.__TAURI_INTERNALS__.invoke('plugin:event|emit', {{ event: 'web-ai-status',",
            "    payload: {{ stage: 'capture-empty', message: '桥接脚本未注入，强制扫描不可用（请刷新网页）',",
            "    ts: Date.now(), seq: 0 }} }});",
            "}}"
        ),
        reason = safe,
        flag = flag
    )
}

/// 手动兜底：让网页桥接立即全页扫描 `pre/code`，把最底部的代码块通过
/// `web-ai-code` 事件回传。桥接未注入时同样发一条 `web-ai-status` 让左侧报错。
#[tauri::command]
pub async fn force_extract_web_code(
    app: tauri::AppHandle,
    skip_validate: Option<bool>,
) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    let web = app.get_webview(WEB_CHAT_LABEL).ok_or_else(|| {
        AppError::internal().with_detail("网页尚未加载，请先切换到「网页对话」标签")
    })?;
    let skip = skip_validate.unwrap_or(false);
    let reason = if skip {
        "自动强制抓取（跳过完整性校验）"
    } else {
        "手动强制扫描"
    };
    let script = force_extract_script(reason, skip);
    web.eval(script)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(serde_json::json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// URL 必须清洗：`&` 必须原样保留（它属于查询串，不是命令分隔符），
    /// 引号与控制字符必须剥掉（防注入 / 防换行截断）。
    /// 历史教训：走 `cmd /C start` 时裸 URL 被 `&` 拆断（报 'tls' is not recognized），
    /// 补引号后又弹「Windows 找不到文件 \http://…」，故改用 ShellExecuteW。
    #[test]
    fn sanitize_url_keeps_query_and_strips_control_chars() {
        let u = "http://127.0.0.1:8787/v1/multimodal?host=a.trycloudflare.com&tls=1";
        assert_eq!(sanitize_url(u), u, "查询串必须原样保留：{u}");
        assert_eq!(
            sanitize_url("http://a.com/x\" & calc\r\n"),
            "http://a.com/x & calc",
            "引号与控制字符必须剥掉"
        );
    }

    /// 签名私钥解析优先级：环境变量 > 私钥文件；空值/缺失一律视为未配置。
    #[test]
    fn signing_key_prefers_env_then_file() {
        let dir = std::env::temp_dir().join(format!("wte-sign-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let key = dir.join("webtoexe-nopass.key");
        std::fs::write(&key, "FILEKEY\n").unwrap();

        assert_eq!(
            signing_key_from(Some("ENVKEY"), Some(key.as_path())).as_deref(),
            Some("ENVKEY")
        );
        assert_eq!(
            signing_key_from(Some("   "), Some(key.as_path())).as_deref(),
            Some("FILEKEY")
        );
        assert_eq!(
            signing_key_from(None, Some(key.as_path())).as_deref(),
            Some("FILEKEY")
        );
        assert_eq!(signing_key_from(Some(""), None), None);
        assert_eq!(
            signing_key_from(None, Some(dir.join("missing.key").as_path())),
            None
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 强制抓取脚本必须把 skip_validate 透传给桥接：
    /// 自动兜底（已判定截断）必须跳过校验，否则桥接会以「代码不完整」为由拒收，
    /// 自动链路永远抓不到东西。
    #[test]
    fn force_extract_script_passes_skip_validate() {
        let skip = force_extract_script("自动强制抓取", true);
        assert!(
            skip.contains("forceExtract('自动强制抓取', true)"),
            "{skip}"
        );

        let strict = force_extract_script("手动强制扫描", false);
        assert!(strict.contains("forceExtract('手动强制扫描')"), "{strict}");
        assert!(
            !strict.contains(", true)"),
            "未要求跳过校验时不得带 true：{strict}"
        );

        // 桥接未注入时仍要发状态事件（否则用户完全看不到失败原因）
        assert!(skip.contains("web-ai-status"));
        assert!(strict.contains("web-ai-status"));
    }

    /// reason 里的引号/反斜杠必须转义，避免拼出坏脚本。
    #[test]
    fn force_extract_script_escapes_reason() {
        let s = force_extract_script("a'b\\c", false);
        assert!(s.contains("a\\'b\\\\c"), "{s}");
    }

    /// 网页输入框接管开关：脚本必须准确落到桥接的 setTakeOver，开/关都不能写反。
    #[test]
    fn takeover_script_toggles_bridge_flag() {
        let on = takeover_script(true);
        assert!(on.contains("__WTE_BRIDGE__"), "{on}");
        assert!(on.contains("setTakeOver(true)"), "{on}");
        assert!(!on.contains("setTakeOver(false)"), "{on}");

        let off = takeover_script(false);
        assert!(off.contains("setTakeOver(false)"), "{off}");
        assert!(!off.contains("setTakeOver(true)"), "{off}");

        // F2：桥接未注入时必须主动回报 miss，否则「eval 成功、实际没开」会静默假成功
        for s in [&on, &off] {
            assert!(s.contains("bridge-not-ready"), "缺 miss 上报: {s}");
            assert!(s.contains("web-ai-takeover"), "缺回报事件: {s}");
            assert!(s.contains("applied:false"), "缺 applied 标记: {s}");
        }
    }

    /// 防死锁判定真值表：运行 exe 在源码 target 内 → 锁定；发行版（AppData）→ 放行。
    #[test]
    fn build_output_lock_truth_table() {
        let root = Path::new("D:/WebUI编译器/app");
        // dev 模式：exe 在 target/release 或 target/debug 里 → 锁定
        assert!(is_build_output_locked(
            root,
            Path::new("D:/WebUI编译器/app/src-tauri/target/release/web-to-exe.exe")
        ));
        assert!(is_build_output_locked(
            root,
            Path::new("D:/WebUI编译器/app/src-tauri/target/debug/web-to-exe.exe")
        ));
        // 已安装发行版：exe 在 AppData → 放行
        assert!(!is_build_output_locked(
            root,
            Path::new("C:/Users/A/AppData/Local/WebToExeLhm/web-to-exe.exe")
        ));
        // 同在 D 盘但不在 target 内 → 放行
        assert!(!is_build_output_locked(
            root,
            Path::new("D:/其它目录/web-to-exe.exe")
        ));
    }

    /// Windows 大小写无关 + 反斜杠归一：混合写法仍判锁定。
    #[test]
    fn lock_case_and_separator_insensitive() {
        let root = Path::new("D:/WebUI编译器/app");
        assert!(is_build_output_locked(
            root,
            Path::new("D:\\WebUI编译器\\APP\\src-tauri\\TARGET\\Release\\web-to-exe.exe")
        ));
        // 根目录大小写不同也要命中
        assert!(is_build_output_locked(
            Path::new("d:/webui编译器/app"),
            Path::new("D:/WebUI编译器/app/src-tauri/target/release/web-to-exe.exe")
        ));
    }

    /// 前缀边界：targetfoo / target 本身不应误判（必须 target/ 之后才算）。
    #[test]
    fn lock_prefix_boundary() {
        let root = Path::new("D:/app");
        // 兄弟目录 target-other 不是 target/ → 放行
        assert!(!is_build_output_locked(
            root,
            Path::new("D:/app/src-tauri/target-other/web-to-exe.exe")
        ));
        // exe 路径恰好等于 target 目录（无后续分量）→ 放行
        assert!(!is_build_output_locked(
            root,
            Path::new("D:/app/src-tauri/target")
        ));
    }

    /// 幽灵窗口修复的源码契约：最小化必须全量隐藏、恢复必须救回容器。
    ///
    /// 用 include_str! 读自身源码断言（与前端 dev-mode-webview-guard.spec.ts 同风格），
    /// 锁定两条关键接线，防止未来改动回退：
    ///   1. 最小化分支调 ghost_guard::hide_native(win)——全量枚举（不依赖捕获列表，
    ///      覆盖容器重建/移屏换 HWND 导致的「最小化残留幽灵窗口」）
    ///   2. 恢复分支调 ghost_guard::show_native(win)——本次新增：put_IsVisible 管不了
    ///      宿主容器 WS_CHILD 的 SW_HIDE，不救回则网页最小化后恢复即消失
    #[cfg(windows)]
    #[test]
    fn ghost_window_guard_hide_all_and_restore() {
        let src = include_str!("app.rs");
        // ① 最小化分支：必须带窗口参数全量隐藏（hide_native 签名从 () 改成 &Window）
        assert!(
            src.contains("ghost_guard::hide_native(win)"),
            "最小化分支必须全量隐藏（hide_native(win)）"
        );
        // ② 恢复分支：必须救回容器（本次修复的关键——show_native 此前从未被调用）
        assert!(
            src.contains("ghost_guard::show_native(win)"),
            "恢复分支必须救回容器（show_native(win)）"
        );
        // ③ hide_native / show_native 必须运行时全量枚举（wry_child_hwnds），
        //    而非依赖挂载时捕获列表 CONTAINERS（容器重建/移屏换 HWND 会使其过期）
        let list_calls = src.matches("let list = wry_child_hwnds(window);").count();
        assert!(
            list_calls >= 2,
            "hide_native 与 show_native 都必须全量枚举（实际 {list_calls} 处）"
        );
    }
}
