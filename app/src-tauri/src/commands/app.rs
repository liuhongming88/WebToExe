//! 应用信息、本地缓存管理与嵌入式子 Webview 管理命令。

use crate::error::AppError;
use crate::AppState;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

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
/// 删除 `%APPDATA%/WebToExe/cache`（下载包与解压中转），不影响已安装工具链。
#[tauri::command]
pub async fn clear_cache(state: tauri::State<'_, AppState>) -> Result<CacheClear, AppError> {
    if !state.installs.lock().unwrap().is_empty() {
        return Err(AppError::internal().with_detail("工具链安装进行中，暂不能清理缓存"));
    }
    let cache = crate::toolchain::manager::app_data_root().join("cache");
    let freed_bytes = dir_bytes(&cache);
    if cache.exists() {
        std::fs::remove_dir_all(&cache)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    Ok(CacheClear { ok: true, freed_bytes })
}

/// append_history_log({ day, lines }) -> { ok }
///
/// 执行日志持久化：追加写入 `%APPDATA%/WebToExe/logs/webtoexe-<day>.log`，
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
/// 设置页展示 `%APPDATA%/WebToExe/` 下 cache 与 toolchains 两个目录的实际占用。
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
        eprintln!("[WebToExe] package 事件发射失败: {e}");
    }
}

/// 在 bundle 目录里找最新的安装包（NSIS 的 *.exe，退回 msi）。
fn find_installer(app_root: &Path) -> Option<PathBuf> {
    let bundle = app_root.join("src-tauri").join("target").join("release").join("bundle");
    if !bundle.is_dir() {
        return None;
    }
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for entry in walkdir::WalkDir::new(&bundle).into_iter().filter_map(|e| e.ok()) {
        if !entry.file_type().is_file() {
            continue;
        }
        let ext = entry.path().extension().and_then(|x| x.to_str()).unwrap_or("");
        if !matches!(ext, "exe" | "msi") {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let Ok(modified) = meta.modified() else { continue };
        if best.as_ref().map(|(t, _)| modified > *t).unwrap_or(true) {
            best = Some((modified, entry.path().to_path_buf()));
        }
    }
    best.map(|(_, p)| p)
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
        return Err(AppError::new("PACKAGE_BUSY", "已有打包任务正在进行，请等待完成"));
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

    emit_package_log(&app, "info", "开始自举打包：npx tauri build");
    let mut cmd = tokio::process::Command::new(if cfg!(windows) { "npx.cmd" } else { "npx" });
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

    let status = child
        .wait()
        .await
        .map_err(|e| AppError::new("PACKAGE_FAILED", "等待打包进程失败").with_detail(e.to_string()))?;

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

    let installer = if status.success() { find_installer(&app_root) } else { None };
    Ok(PackageResult {
        ok: status.success(),
        root: app_root.to_string_lossy().to_string(),
        installer: installer.map(|p| p.to_string_lossy().to_string()),
        tail: tail.join("\n"),
    })
}

/// 嵌入式子 Webview 标签（与 capabilities/web-chat.json 中的 `webviews` 保持一致）。
pub const WEB_CHAT_LABEL: &str = "web-chat";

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

/// mount_web_chat({ siteId?, x, y, width, height }) -> { ok, existed, siteId, url }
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
) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    check_bounds(x, y, width, height)?;
    let site = state.adapters.resolve(site_id.as_deref())?;
    let target: tauri::Url = site
        .url
        .parse()
        .map_err(|e| AppError::internal().with_detail(format!("URL 解析失败: {e}")))?;

    if let Some(web) = app.get_webview(WEB_CHAT_LABEL) {
        let same_site = web
            .url()
            .ok()
            .and_then(|u| u.host_str().map(|h| h.to_string()))
            .map(|host| site.hosts.iter().any(|h| h.eq_ignore_ascii_case(&host)))
            .unwrap_or(false);
        web.set_position(tauri::LogicalPosition::new(x, y))
            .map_err(tauri_err)?;
        web.set_size(tauri::LogicalSize::new(width, height))
            .map_err(tauri_err)?;
        if !same_site {
            web.navigate(target).map_err(tauri_err)?;
        }
        web.show().map_err(tauri_err)?;
        return Ok(serde_json::json!({
            "ok": true,
            "existed": true,
            "siteId": site.id,
            "url": site.url,
        }));
    }

    let script = format!("{}\n{}", state.adapters.bridge_prelude(), WEB_BRIDGE_SCRIPT);
    let builder =
        tauri::webview::WebviewBuilder::new(WEB_CHAT_LABEL, tauri::WebviewUrl::External(target))
            .initialization_script(script);
    let window = app
        .get_window("main")
        .ok_or_else(|| AppError::internal().with_detail("主窗口不存在"))?;
    window
        .add_child(
            builder,
            tauri::LogicalPosition::new(x, y),
            tauri::LogicalSize::new(width, height),
        )
        .map_err(tauri_err)?;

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
) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    check_bounds(x, y, width, height)?;
    let Some(web) = app.get_webview(WEB_CHAT_LABEL) else {
        return Ok(serde_json::json!({ "ok": true, "mounted": false }));
    };
    web.set_position(tauri::LogicalPosition::new(x, y))
        .map_err(tauri_err)?;
    web.set_size(tauri::LogicalSize::new(width, height))
        .map_err(tauri_err)?;
    Ok(serde_json::json!({ "ok": true, "mounted": true }))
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

/// send_web_prompt({ text }) -> { ok, mode, parts? }
///
/// 短文本直接填入网页输入框发送；
/// 超过 3000 字符时先写临时文件，再尝试注入网页的 `input[type=file]` 作为附件上传；
/// 网页没有文件入口或注入失败时，桥接脚本会自动改为「Part 1/N」分段发送。
#[tauri::command]
pub async fn send_web_prompt(
    app: tauri::AppHandle,
    text: String,
) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    let web = app.get_webview(WEB_CHAT_LABEL).ok_or_else(|| {
        AppError::internal().with_detail("网页尚未加载，请先切换到「网页对话」标签")
    })?;

    // JSON 序列化后再拼进 JS，避免换行、引号与反斜杠破坏脚本
    let json = |v: &str| serde_json::to_string(v).map_err(|e| AppError::internal().with_detail(e.to_string()));

    let chars = text.chars().count();
    if chars > LONG_PROMPT_CHARS {
        let file_name = write_temp_prompt(&text)?;
        let parts = split_prompt(&text, LONG_PROMPT_CHARS);
        let instruction = "附件包含本轮完整的报错信息与修复要求。请阅读附件内容，按要求修改并重新输出完整的 C++17 源代码（只输出一个 ```cpp 代码块）。";
        let script = format!(
            "window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.sendPromptWithFile({}, {}, {}, {});",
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
        "window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.sendPrompt({});",
        json(&text)?,
    );
    web.eval(&script)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;

    Ok(serde_json::json!({ "ok": true, "mode": "direct", "chars": chars }))
}

/// open_url(url) -> { ok }：用系统默认浏览器打开外链（仅允许 http/https）。
#[tauri::command]
pub async fn open_url(url: String) -> Result<(), AppError> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err(AppError::new("URL_INVALID", "只允许打开 http/https 链接"));
    }
    std::process::Command::new("explorer.exe")
        .arg(&url)
        .spawn()
        .map_err(|e| AppError::internal().with_detail(format!("打开浏览器失败：{e}")))?;
    Ok(())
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
    let bytes = std::fs::read(&path).map_err(|e| {
        AppError::new("IMAGE_IO", format!("无法读取图片：{e}"))
    })?;
    if bytes.len() > 20 * 1024 * 1024 {
        return Err(AppError::new("IMAGE_TOO_LARGE", "图片超过 20 MB，请先压缩再上传"));
    }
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
    let prompt = prompt
        .filter(|p| !p.trim().is_empty())
        .unwrap_or_else(|| "请参考这张图片，帮我写出对应的程序。".to_string());
    let script = format!(
        "window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.sendImagePrompt({}, {}, {}, {});",
        serde_json::to_string(&b64).map_err(|e| AppError::internal().with_detail(e.to_string()))?,
        serde_json::to_string(mime).map_err(|e| AppError::internal().with_detail(e.to_string()))?,
        serde_json::to_string(&file_name)
            .map_err(|e| AppError::internal().with_detail(e.to_string()))?,
        serde_json::to_string(&prompt)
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

    let web = app.get_webview(WEB_CHAT_LABEL).ok_or_else(|| {
        AppError::internal().with_detail("网页尚未加载，请先挂载网页对话")
    })?;
    let json = serde_json::to_string(&prompt)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let ms = timeout_ms.unwrap_or(30000);
    let script =
        format!("window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.askBrain({json}, {ms});");
    web.eval(&script)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(serde_json::json!({ "ok": true }))
}

/// 提取网页精简 DOM（≤5000 字符），经 web-ai-dom 事件回传；供 RPA 自愈使用。
#[tauri::command]
pub async fn extract_web_dom(app: tauri::AppHandle) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    let web = app.get_webview(WEB_CHAT_LABEL).ok_or_else(|| {
        AppError::internal().with_detail("网页尚未加载，请先挂载网页对话")
    })?;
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

/// 自愈选择器落盘：校验白名单后写入 adapters_override.json。
#[tauri::command]
pub fn save_adapter_override(
    site_id: String,
    field: String,
    value: String,
) -> Result<serde_json::Value, AppError> {
    crate::web_sites::save_adapter_override(&site_id, &field, &value)?;
    Ok(serde_json::json!({ "ok": true }))
}

/// 手动兜底：让网页桥接立即全页扫描 `pre/code`，把最底部的代码块通过
/// `web-ai-code` 事件回传。桥接未注入时同样发一条 `web-ai-status` 让左侧报错。
#[tauri::command]
pub async fn force_extract_web_code(app: tauri::AppHandle) -> Result<serde_json::Value, AppError> {
    use tauri::Manager;

    let web = app.get_webview(WEB_CHAT_LABEL).ok_or_else(|| {
        AppError::internal().with_detail("网页尚未加载，请先切换到「网页对话」标签")
    })?;
    let script = concat!(
        "if (window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.forceExtract) {",
        "  window.__WTE_BRIDGE__.forceExtract('手动强制扫描');",
        "} else if (window.__TAURI_INTERNALS__) {",
        "  window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'web-ai-status',",
        "    payload: { stage: 'capture-empty', message: '桥接脚本未注入，强制扫描不可用（请刷新网页）',",
        "    ts: Date.now(), seq: 0 } });",
        "}"
    );
    web.eval(script)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(serde_json::json!({ "ok": true }))
}
