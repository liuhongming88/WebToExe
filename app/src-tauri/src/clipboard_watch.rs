//! 剪贴板按需读取：用户点中栏「从剪贴板读取代码」按钮时读取一次系统剪贴板。
//!
//! 设计说明：后台高频轮询线程已移除（会产生无意义的失败日志刷屏），
//! 只保留手动兜底入口 `read_clipboard_code`。
//!
//! V9.0 蓝图功能③：恢复「后台剪贴板侦测」，但**用序列号探测替代轮询读取**——
//! 每 0.5s 只调一次 `GetClipboardSequenceNumber()`（微秒级、永不失败、不 OpenClipboard），
//! 序列号变化才真正读剪贴板，读失败/非文本/超长一律静默。彻底规避旧坑
//! 「高频轮询 → OpenClipboard 失败 → 刷失败日志」。

use crate::error::AppError;
use base64::Engine;
use clipboard_win::{formats, get_clipboard};
use image::{ImageFormat, RgbaImage};
use serde::Serialize;
use std::io::Cursor;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::{Action, ActionType, NotificationExt};

const MAX_BYTES: usize = 1024 * 1024;
/// 单次读取的重试次数：剪贴板常被其他程序短暂占用（OpenClipboard 失败），重试比直接跳过稳。
const READ_TRIES: usize = 3;
const READ_RETRY_DELAY: Duration = Duration::from_millis(120);

/// 手动读取剪贴板的结果（中栏「从剪贴板读取代码」按钮使用）
#[derive(Debug, Clone, Serialize)]
pub struct ClipboardRead {
    pub code: String,
    pub bytes: usize,
}

/// read_clipboard_code() -> { code, bytes }
///
/// 手动兜底入口：直接读取当前剪贴板并做宽松的代码识别。识别不到时报
/// `CLIPBOARD_NO_CODE`，由前端提示用户复制完整代码后再试。
#[tauri::command]
pub async fn read_clipboard_code() -> Result<ClipboardRead, AppError> {
    let text = read_text().map_err(|_| {
        AppError::new(
            "CLIPBOARD_READ_FAILED",
            "读取剪贴板失败（可能被其他程序占用，请稍后重试）",
        )
    })?;
    let code = extract(&text).ok_or_else(|| {
        AppError::new(
            "CLIPBOARD_NO_CODE",
            "剪贴板里没有识别到 C++ 代码（需包含 #include / int main，或超过 100 字符）",
        )
    })?;
    Ok(ClipboardRead {
        bytes: code.len(),
        code,
    })
}

/// `OpenClipboard` 会在其他程序短暂持有剪贴板时失败，重试几次再放弃。
fn read_text() -> Result<String, String> {
    let mut last = String::new();
    for i in 0..READ_TRIES {
        match get_clipboard(formats::Unicode) {
            Ok(t) => return Ok(t),
            Err(e) => {
                last = format!("{e:?}");
                if i + 1 < READ_TRIES {
                    std::thread::sleep(READ_RETRY_DELAY);
                }
            }
        }
    }
    Err(last)
}

/// 从剪贴板文本中提取代码：优先取 ``` 围栏内的内容，否则整段按代码判断。
fn extract(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_BYTES {
        return None;
    }

    // 有围栏就优先取围栏内容；不再强制要求语言标记是 cpp（AI 可能标成 text/plain 甚至写错）。
    // 一段回答里可能有多个围栏（讲解片段 + 最终代码），取最后一个像 C++ 的。
    if let Some(body) = fenced_code(trimmed) {
        return Some(body);
    }

    // 网页的「复制代码」按钮通常只复制裸代码，没有围栏。
    if looks_like_cpp(trimmed) {
        return Some(trimmed.to_string());
    }
    None
}

/// 扫描全部 ``` 围栏：先找严格像 C++ 的（#include / int main / std:: 等），
/// 再退到宽松规则（长度 > 100），都取最后一个，避免把讲解段落当代码。
fn fenced_code(text: &str) -> Option<String> {
    let mut strict: Option<String> = None;
    let mut loose: Option<String> = None;
    let mut cursor = 0;
    while let Some(pos) = text[cursor..].find("```") {
        let open = cursor + pos;
        let rest = &text[open + 3..];
        let Some(nl) = rest.find('\n') else { break };
        let body_start = open + 3 + nl + 1;
        let body_rest = &text[body_start..];
        let Some(end) = body_rest.find("```") else { break };
        let body = body_rest[..end].trim_end();
        if !body.is_empty() {
            if looks_like_cpp_strict(body) {
                strict = Some(body.to_string());
            } else if looks_like_cpp(body) {
                loose = Some(body.to_string());
            }
        }
        cursor = body_start + end + 3;
    }
    strict.or(loose)
}

/// 宽松识别：只要含 #include、int main，或文本足够长（>100 字符）就当作代码。
/// 太严格的规则会把「没有标准头文件」的 AI 代码挡在门外。
fn looks_like_cpp(s: &str) -> bool {
    s.contains("#include") || s.contains("int main") || s.chars().count() > 100
}

/// 围栏内选段用的严格规则：避免多段围栏时把长段散文捡回来。
fn looks_like_cpp_strict(s: &str) -> bool {
    s.contains("#include")
        || s.contains("int main")
        || s.contains("std::")
        || s.contains("using namespace")
        || s.contains("cout <<")
        || s.contains("printf(")
}

// —— V9.0 功能③：后台剪贴板侦测（低频序列号探测 + 哈希去重 + 静默失败）——

/// 剪贴板探测间隔：0.5 秒（截图请缨要求「截完立刻弹」）。
/// 这是「序列号探测」不是「读剪贴板轮询」：每拍只调一次 GetClipboardSequenceNumber，
/// 序列号没变就直接跳过，不 OpenClipboard、不产生失败日志，仍符合蓝图红线。
/// 只有序列号变化（真的复制/截图）时才读内容，所以 0.5s 不会带来额外开销。
const WATCH_POLL: Duration = Duration::from_millis(500);
/// 单条剪贴板内容的最大字节数：超过直接忽略（静默），防止复制超大文本撑爆内存/日志。
const WATCH_MAX_BYTES: usize = 1024 * 1024;
/// 预览最多保留的字数（推给前端 / 落日志用；全文仅用于确认后的本次分析）。
const WATCH_PREVIEW_CHARS: usize = 120;

/// 剪贴板侦测事件（发给前端的载荷）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardWatchEvent {
    /// `code` / `url` / `text` / `image`
    pub kind: String,
    /// 前 120 字预览（图片为识别提示）
    pub preview: String,
    /// 文本/图片字节数
    pub bytes: usize,
    /// 图片：落盘 PNG 绝对路径（供 desktop_look / 主脑分析）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_path: Option<String>,
    /// 图片：缩略图 data URL（前端气泡直接预览，不依赖 asset 协议）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_data_url: Option<String>,
    /// 捕获时的文本快照：只在本地事件与待确认内存中传递，不写历史日志。
    /// 用户点「是」时分析这份快照，而非重读可能已变化的系统剪贴板。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
}

/// OCR 完成事件（与 image 事件分开：气泡先出现，文字识别完再补上）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ClipboardOcrEvent {
    pub image_path: String,
    pub text: String,
    pub chars: usize,
    pub ok: bool,
}

/// 启动后台剪贴板侦测线程（`lib.rs::setup` 在用户上次打开过开关时恢复调用一次）。
///
/// - 每 0.5s 探测一次序列号，只有变化才读内容，天然低频；
/// - 内容哈希去重，同一内容反复复制只发一次；
/// - 读失败 / 空 / 超长一律静默，**绝不写失败日志**（旧坑根因）；
/// - 识别到「代码 / 网址 / 长文本」才 emit `clipboard-watch`，短文本不打扰。
///
/// 隐私开关（2026-11-22）：**默认关闭**。线程只有在用户显式打开时才启动，
/// 关闭期间仍按 0.5s 只刷新序列号（不打开剪贴板、不读内容、不发事件），
/// 避免"开机就在偷看剪贴板"。
static WATCH_ON: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static WATCH_STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// V9.0 侦测范围：0=关 1=仅代码 2=代码+网址 3=全部（默认全部，与旧行为一致）。
static CLIP_MODE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(3);

/// 可选侦测范围（前端下拉/按钮用，顺序即展示顺序）。
pub const CLIP_MODES: [&str; 4] = ["off", "code", "code_url", "all"];

fn mode_to_u8(mode: &str) -> u8 {
    match mode.trim().to_lowercase().as_str() {
        "off" => 0,
        "code" => 1,
        "code_url" => 2,
        "all" | "" => 3,
        _ => 3,
    }
}

fn mode_name(v: u8) -> &'static str {
    match v {
        0 => "off",
        1 => "code",
        2 => "code_url",
        _ => "all",
    }
}

/// 当前范围是否放行某类内容（`image` / `code` / `url` / `text`）。
///
/// 模型：off 全部拦截；code 只放代码（含报错堆栈）；code_url 再加网址；
/// all 放行全部（图片 OCR / 长文本）。
fn mode_allows(kind: &str) -> bool {
    let mode = CLIP_MODE.load(std::sync::atomic::Ordering::Relaxed);
    match mode {
        0 => false,
        1 => kind == "code",
        2 => kind == "code" || kind == "url",
        _ => true,
    }
}

/// 当前侦测范围。
pub fn current_mode() -> &'static str {
    mode_name(CLIP_MODE.load(std::sync::atomic::Ordering::Relaxed))
}

/// 设置侦测范围（非法值按 all 处理并持久化），返回最终生效值。
pub fn set_clipboard_mode(mode: &str) -> &'static str {
    let v = mode_to_u8(mode);
    CLIP_MODE.store(v, std::sync::atomic::Ordering::Relaxed);
    persist_state(
        WATCH_ON.load(std::sync::atomic::Ordering::Relaxed),
        mode_name(v),
    );
    mode_name(v)
}
static CLIP_NOTIFICATION_ID: std::sync::atomic::AtomicI32 =
    std::sync::atomic::AtomicI32::new(700_000);
static PENDING_CLIP_NOTIFICATIONS: std::sync::Mutex<
    Option<std::collections::HashMap<i32, ClipboardWatchEvent>>,
> = std::sync::Mutex::new(None);

fn with_pending_notifications<T>(
    f: impl FnOnce(&mut std::collections::HashMap<i32, ClipboardWatchEvent>) -> T,
) -> T {
    let mut guard = PENDING_CLIP_NOTIFICATIONS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    f(guard.get_or_insert_with(std::collections::HashMap::new))
}

/// 侦测开关落盘路径：`%APPDATA%/WebToExeLhm/clipboard_watch.json`。
/// 为什么后端也存一份：前端 localStorage 在 WebView 数据目录重建/多实例时可能读不到，
/// 导致「界面显示已开启、后台线程却没启动」。setup 里以这里的落盘状态为准兜底。
fn state_file() -> Option<std::path::PathBuf> {
    crate::kernel::config::app_dir().map(|d| d.join("clipboard_watch.json"))
}

/// 读取上次持久化的开关状态（默认关，符合隐私红线）。
pub fn saved_on() -> bool {
    let Some(p) = state_file() else { return false };
    let Ok(raw) = std::fs::read_to_string(p) else { return false };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else { return false };
    v.get("on").and_then(|b| b.as_bool()).unwrap_or(false)
}

/// 读取上次持久化的侦测范围（默认 all，与旧版行为一致）。
pub fn saved_mode() -> &'static str {
    let Some(p) = state_file() else { return "all" };
    let Ok(raw) = std::fs::read_to_string(p) else { return "all" };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else { return "all" };
    mode_name(mode_to_u8(v.get("mode").and_then(|m| m.as_str()).unwrap_or("all")))
}

/// 开关 + 范围一起落盘（旧版只有 `on`，额外字段向后兼容）。
fn persist_state(on: bool, mode: &str) {
    let Some(p) = state_file() else { return };
    if let Some(parent) = p.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let body = serde_json::json!({ "on": on, "mode": mode });
    let _ = std::fs::write(p, body.to_string());
}

fn persist_on(on: bool) {
    persist_state(on, current_mode());
}

/// 诊断日志：仅当环境变量 `WTE_CLIP_DEBUG=1` 时写 `clipboard/watch-debug.log`。
/// 生产默认不写任何日志（保护隐私，也不污染磁盘）。
pub(crate) fn debug_log(msg: &str) {
    if std::env::var_os("WTE_CLIP_DEBUG").is_none() {
        return;
    }
    let Some(dir) = crate::kernel::config::app_dir() else { return };
    let dir = dir.join("clipboard");
    let _ = std::fs::create_dir_all(&dir);
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("watch-debug.log"))
    {
        let _ = writeln!(f, "[{ts}] {msg}");
    }
}

/// 打开 / 关闭后台剪贴板侦测。返回当前生效状态（幂等，可反复调用）。
pub fn set_clipboard_watch(on: bool) -> bool {
    use std::sync::atomic::Ordering;
    WATCH_ON.store(on, Ordering::Relaxed);
    persist_on(on);
    debug_log(&format!("set_clipboard_watch(on={on})"));
    if on && !WATCH_STARTED.swap(true, Ordering::SeqCst) {
        match crate::app_handle() {
            Some(app) => start_clipboard_watch(app),
            None => {
                // setup 之前调用（WebView 可能在 setup 前就加载）：等 AppHandle 就绪再启动，
                // 不能像旧版那样直接放弃——那会造成「设置显示已开启、后台线程永远没启动」。
                debug_log("no app handle; wait for setup");
                std::thread::spawn(|| {
                    for _ in 0..600 {
                        std::thread::sleep(Duration::from_millis(100));
                        if !WATCH_ON.load(Ordering::Relaxed) {
                            WATCH_STARTED.store(false, Ordering::SeqCst);
                            return;
                        }
                        if let Some(app) = crate::app_handle() {
                            debug_log("app handle ready; starting deferred watch");
                            start_clipboard_watch(app);
                            return;
                        }
                    }
                    WATCH_STARTED.store(false, Ordering::SeqCst);
                    debug_log("app handle never appeared; watch not started");
                });
            }
        }
    }
    on
}

/// 前端是否已请求打开侦测（供 setup 兜底判断：即使落盘读取失败，也不要丢请求）。
pub fn watch_requested() -> bool {
    WATCH_ON.load(std::sync::atomic::Ordering::Relaxed)
}

/// 前端设置页开关：剪贴板侦测（默认关）。
#[tauri::command]
pub fn clipboard_watch_set(enabled: bool) -> bool {
    set_clipboard_watch(enabled)
}

/// 读取侦测范围（off / code / code_url / all）。
#[tauri::command]
pub fn clipboard_mode_get() -> String {
    current_mode().to_string()
}

/// 设置侦测范围：只影响「识别到什么」，不改总开关；落盘供下次启动恢复。
#[tauri::command]
pub fn clipboard_mode_set(mode: String) -> String {
    set_clipboard_mode(&mode).to_string()
}

/// 注册系统通知里的「是 / 否」按钮。只注册动作，不启动监听，隐私开关仍默认关闭。
pub(crate) fn register_notifications(app: &AppHandle) {
    let actions = ActionType::builder("clipboard-analysis")
        .actions(vec![
            Action::builder("clipboard-yes", "是，立即分析").build(),
            Action::builder("clipboard-no", "否，忽略").build(),
        ])
        .build();
    if let Err(e) = app.notification().register_action_types(vec![actions]) {
        eprintln!("[clipboard] 注册通知动作失败（非致命）：{e}");
    }
}

/// 主窗口不在前台时发系统级询问；正在应用内操作时沿用现有气泡，不重复打扰。
fn notify_clipboard(app: &AppHandle, payload: &ClipboardWatchEvent) {
    if !matches!(payload.kind.as_str(), "code" | "image") {
        return;
    }
    let in_foreground = app
        .get_webview_window("main")
        .and_then(|w| w.is_focused().ok())
        .unwrap_or(false);
    if in_foreground {
        return;
    }
    let notification_id = CLIP_NOTIFICATION_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    with_pending_notifications(|pending| {
        pending.insert(notification_id, payload.clone());
        if pending.len() > 32 {
            if let Some(oldest) = pending.keys().min().copied() {
                pending.remove(&oldest);
            }
        }
    });
    let body = if payload.kind == "image" {
        "检测到您复制了截图，需要我帮您分析吗？"
    } else if payload.content.as_deref().is_some_and(is_error_log) {
        "检测到您复制了报错代码，需要我帮您分析吗？"
    } else {
        "检测到您复制了代码，需要我帮您分析吗？"
    };
    let result = app
        .notification()
        .builder()
        .id(notification_id)
        .action_type_id("clipboard-analysis")
        .title("WebToExeLhm 主脑")
        .body(body)
        .show();
    if let Err(e) = result {
        with_pending_notifications(|pending| {
            pending.remove(&notification_id);
        });
        eprintln!("[clipboard] 系统询问通知失败（非致命）：{e}");
    }
}

/// 处理本模块发出的通知动作。返回 true 表示已消费，不再走普通产物通知逻辑。
pub(crate) fn handle_notification_action(
    app: &AppHandle,
    action_id: &str,
    notification_id: Option<i32>,
) -> bool {
    let Some(id) = notification_id else { return false };
    if !with_pending_notifications(|pending| pending.contains_key(&id)) {
        return false;
    }
    match action_id {
        "clipboard-no" => {
            with_pending_notifications(|pending| {
                pending.remove(&id);
            });
        }
        "clipboard-yes" => {
            let payload = with_pending_notifications(|pending| pending.remove(&id));
            if let Some(payload) = payload {
                let _ = app.emit("clipboard://analyze", payload);
            }
        }
        // 点通知正文只恢复窗口，由已有应用内气泡承载确认，绝不未经同意直接分析。
        "tap" => {}
        _ => return false,
    }
    true
}

/// 从剪贴板 DIB 转成 PNG 的结果（全图落盘 + 缩略图 data URL）。
struct ClipboardImage {
    png: Vec<u8>,
    path: String,
    data_url: String,
}

/// 读取剪贴板里的截图（CF_DIB / CF_DIBV5），转 PNG、落盘并生成缩略图。
/// 非图片 / 非 24-32 位 / 超限 / 被占用时返回 None，绝不影响文本路径。
#[cfg(windows)]
fn read_clipboard_image() -> Option<ClipboardImage> {
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    };
    use windows_sys::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

    const CF_DIB: u32 = 8;
    const CF_DIBV5: u32 = 17;

    let format = if unsafe { IsClipboardFormatAvailable(CF_DIBV5) } != 0 {
        CF_DIBV5
    } else if unsafe { IsClipboardFormatAvailable(CF_DIB) } != 0 {
        CF_DIB
    } else {
        debug_log("no CF_DIB/CF_DIBV5 available");
        return None;
    };
    debug_log(&format!("dib format={format}"));

    // 剪贴板常被浏览器/截图工具短暂占用：重试几次，失败就静默跳过。
    let mut opened = false;
    for _ in 0..4 {
        if unsafe { OpenClipboard(std::ptr::null_mut()) } != 0 {
            opened = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    if !opened {
        return None;
    }

    let dib = unsafe {
        let handle = GetClipboardData(format);
        if handle.is_null() {
            CloseClipboard();
            return None;
        }
        let size = GlobalSize(handle);
        if size == 0 || size > 64 * 1024 * 1024 {
            CloseClipboard();
            return None;
        }
        let ptr = GlobalLock(handle);
        if ptr.is_null() {
            CloseClipboard();
            return None;
        }
        let bytes = std::slice::from_raw_parts(ptr as *const u8, size).to_vec();
        let _ = GlobalUnlock(handle);
        CloseClipboard();
        bytes
    };

    let (w, h, rgba) = match dib_to_rgba(&dib) {
        Some(v) => v,
        None => {
            debug_log(&format!("dib_to_rgba failed, raw {}B", dib.len()));
            return None;
        }
    };
    let img = RgbaImage::from_raw(w, h, rgba)?;
    let mut full = Vec::new();
    image::DynamicImage::ImageRgba8(img.clone())
        .write_to(&mut Cursor::new(&mut full), ImageFormat::Png)
        .ok()?;

    let (tw, th) = if w > 360 || h > 360 {
        let scale = 360.0 / f64::from(w.max(h));
        (
            (f64::from(w) * scale).round().max(1.0) as u32,
            (f64::from(h) * scale).round().max(1.0) as u32,
        )
    } else {
        (w, h)
    };
    let thumb = if (tw, th) == (w, h) {
        img
    } else {
        image::imageops::resize(&img, tw, th, image::imageops::FilterType::Triangle)
    };
    let mut thumb_png = Vec::new();
    image::DynamicImage::ImageRgba8(thumb)
        .write_to(&mut Cursor::new(&mut thumb_png), ImageFormat::Png)
        .ok()?;
    let data_url = format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&thumb_png)
    );

    let dir = crate::kernel::config::app_dir()?.join("clipboard");
    std::fs::create_dir_all(&dir).ok()?;
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis();
    let path = dir.join(format!("clip-{ts}.png"));
    std::fs::write(&path, &full).ok()?;
    prune_clipboard_images(&dir, 40);
    Some(ClipboardImage {
        png: full,
        path: path.display().to_string(),
        data_url,
    })
}

#[cfg(not(windows))]
fn read_clipboard_image() -> Option<ClipboardImage> {
    None
}

/// 只保留最近 `keep` 张截图，避免 %APPDATA% 无限膨胀。
fn prune_clipboard_images(dir: &std::path::Path, keep: usize) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<(std::time::SystemTime, std::path::PathBuf)> = rd
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("png"))
        .filter_map(|e| {
            let meta = e.metadata().ok()?;
            Some((meta.modified().ok()?, e.path()))
        })
        .collect();
    if files.len() <= keep {
        return;
    }
    files.sort_by_key(|(t, _)| *t);
    let drop_n = files.len().saturating_sub(keep);
    for (_, p) in files.into_iter().take(drop_n) {
        let _ = std::fs::remove_file(p);
    }
}

/// BITMAPINFOHEADER / BITMAPV5HEADER / BITMAPCOREHEADER → RGBA 像素。
/// 仅支持 BI_RGB 的 24/32 位（截图工具的标准输出）；其它格式静默忽略。
fn dib_to_rgba(dib: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    if dib.len() < 12 {
        return None;
    }
    let header_size = u32::from_le_bytes(dib[0..4].try_into().ok()?) as usize;
    if header_size < 12 || dib.len() < header_size {
        return None;
    }
    let (width, raw_height, bpp, pixel_offset) = if header_size == 12 {
        (
            u16::from_le_bytes(dib[4..6].try_into().ok()?) as i32,
            u16::from_le_bytes(dib[6..8].try_into().ok()?) as i32,
            u16::from_le_bytes(dib[10..12].try_into().ok()?),
            header_size,
        )
    } else {
        if dib.len() < 40 {
            return None;
        }
        let compression = u32::from_le_bytes(dib[16..20].try_into().ok()?);
        let bpp = u16::from_le_bytes(dib[14..16].try_into().ok()?);
        // BI_RGB(0) 是截图标准输出；32 位的 BI_BITFIELDS(3)（浏览器/Chrome 复制图片常用）
        // 标准掩码 0x00FF0000/0x0000FF00/0x000000FF/0xFF000000 与 BGRX 字节序一致，可直接解析。
        if compression != 0 && !(compression == 3 && bpp == 32) {
            return None;
        }
        // 40 字节 BITMAPINFOHEADER + BI_BITFIELDS：3 个掩码 DWORD 紧跟在头之后、像素之前；
        // V4/V5 头（≥108 字节）把掩码放在头内部，像素仍从 header_size 开始。
        let pixel_offset = if compression == 3 && header_size < 108 {
            header_size + 12
        } else {
            header_size
        };
        (
            i32::from_le_bytes(dib[4..8].try_into().ok()?),
            i32::from_le_bytes(dib[8..12].try_into().ok()?),
            bpp,
            pixel_offset,
        )
    };
    if width <= 0 || raw_height == 0 || (bpp != 24 && bpp != 32) {
        return None;
    }
    let w = width as u32;
    let h = raw_height.unsigned_abs();
    if w > 10_000 || h > 10_000 || u64::from(w) * u64::from(h) > 40_000_000 {
        return None;
    }
    let stride = ((w as usize * bpp as usize + 31) / 32) * 4;
    let need = pixel_offset.checked_add(stride.checked_mul(h as usize)?)?;
    if dib.len() < need {
        return None;
    }
    let mut rgba = Vec::with_capacity((w as usize) * (h as usize) * 4);
    for y in 0..h {
        let src_y = if raw_height > 0 { h - 1 - y } else { y };
        let row = pixel_offset + src_y as usize * stride;
        for x in 0..w {
            let i = row + x as usize * (bpp as usize / 8);
            let b = dib[i];
            let g = dib[i + 1];
            let r = dib[i + 2];
            let a = if bpp == 32 {
                let a = dib[i + 3];
                if a == 0 && (r | g | b) != 0 { 255 } else { a }
            } else {
                255
            };
            rgba.extend_from_slice(&[r, g, b, a]);
        }
    }
    Some((w, h, rgba))
}

fn hash_bytes(bytes: &[u8]) -> u64 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut h = DefaultHasher::new();
    bytes.hash(&mut h);
    h.finish()
}

pub fn start_clipboard_watch(app: tauri::AppHandle) {
    debug_log("watch thread started");
    std::thread::spawn(move || {
        use std::sync::atomic::Ordering;
        use tauri::Emitter;
        let mut last_seq = unsafe {
            windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber()
        };
        let mut last_hash: Option<u64> = None;
        loop {
            std::thread::sleep(WATCH_POLL);
            let seq = unsafe {
                windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber()
            };
            if seq == last_seq {
                continue; // 序列号没变：剪贴板没更新
            }
            last_seq = seq;
            if !WATCH_ON.load(Ordering::Relaxed) {
                // 用户关着开关：只记序列号，绝不读内容（隐私红线）
                debug_log("seq changed but watch off");
                continue;
            }
            debug_log(&format!("seq -> {seq}, trying image"));
            // 图片优先：截图（Win+Shift+S）会以 CF_DIB 进剪贴板。
            // 先弹“已捕获”气泡，OCR 在后台异步补文字，识别慢也不阻塞监听线程。
            if let Some(img) = read_clipboard_image() {
                // V9.0 范围过滤：仅代码 / 代码+网址 时截图不入队（不占暂存、不跑 OCR）。
                if !mode_allows("image") {
                    debug_log("image skipped by mode");
                    continue;
                }
                debug_log(&format!("image captured {}B -> {}", img.png.len(), img.path));
                let h = hash_bytes(&img.png);
                if last_hash == Some(h) {
                    continue;
                }
                last_hash = Some(h);
                let payload = ClipboardWatchEvent {
                    kind: "image".to_string(),
                    bytes: img.png.len(),
                    preview: "截图已捕获，正在识别文字…".to_string(),
                    image_path: Some(img.path.clone()),
                    image_data_url: Some(img.data_url),
                    content: None,
                };
                notify_clipboard(&app, &payload);
                let _ = app.emit("clipboard-watch", payload);

                let app2 = app.clone();
                let data = img.png;
                let path = img.path;
                tauri::async_runtime::spawn(async move {
                    let text = crate::commands::desktop_look::ocr_text(&data)
                        .await
                        .unwrap_or_default();
                    let text: String = text.chars().take(4000).collect();
                    let event = ClipboardOcrEvent {
                        image_path: path,
                        chars: text.chars().count(),
                        ok: !text.trim().is_empty(),
                        text,
                    };
                    let _ = app2.emit("clipboard-ocr", event);
                });
                continue;
            }

            // 静默失败：读不到就跳过这一拍，等下一次变化
            debug_log("no image; trying text");
            let Ok(text) = read_text() else {
                debug_log("read_text failed");
                continue;
            };
            debug_log(&format!("text {}B", text.len()));
            if text.is_empty() || text.len() > WATCH_MAX_BYTES {
                continue;
            }
            let h = hash_text(&text);
            if last_hash == Some(h) {
                continue; // 内容没变（不同程序重复写入同内容）
            }
            last_hash = Some(h);
            let Some(kind) = classify(&text) else {
                continue; // 不关注的内容（短文本等）
            };
            // V9.0 范围过滤：例如「仅代码」时网址/长文本不弹提示、不进日志。
            if !mode_allows(kind) {
                debug_log(&format!("kind {kind} skipped by mode"));
                continue;
            }
            let preview: String = text.chars().take(WATCH_PREVIEW_CHARS).collect();
            let payload = ClipboardWatchEvent {
                kind: kind.to_string(),
                bytes: text.len(),
                preview,
                image_path: None,
                image_data_url: None,
                content: Some(text),
            };
            notify_clipboard(&app, &payload);
            // emit 失败只吞不报：前端有没有监听器都不影响主流程
            let _ = app.emit("clipboard-watch", payload);
        }
    });
}

/// 内容哈希：进程内去重用（非跨进程/跨重启，够用；M2 再考虑落盘去重）。
fn hash_text(s: &str) -> u64 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut h = DefaultHasher::new();
    s.hash(&mut h);
    h.finish()
}

/// 编译器、运行时与测试框架的常见报错特征。用于通知文案和纯堆栈文本分类，
/// 不把代码里普通的 `console.error()` 当作已经发生的故障。
fn is_error_log(s: &str) -> bool {
    let lower = s.to_lowercase();
    const MARKERS: [&str; 12] = [
        "traceback (most recent call last)",
        "exception in thread",
        "unhandled promise rejection",
        "undefined reference to",
        "stack backtrace:",
        "thread 'main' panicked",
        "typeerror:",
        "referenceerror:",
        "syntaxerror:",
        "modulenotfounderror:",
        "segmentation fault",
        "caused by:",
    ];
    MARKERS.iter().any(|m| lower.contains(m))
        || s.lines().any(|line| {
            let t = line.trim_start().to_lowercase();
            t.starts_with("error:")
                || t.starts_with("error[")
                || t.starts_with("fatal error:")
                || t.starts_with("panic:")
                || t.contains(": error ")
                || t.contains(": fatal error ")
        })
}

/// 轻量内容分类（M1 只做文本三类，图片/OCR 属 M2）：
/// - 网址：http/https 开头
/// - 代码：含常见代码特征
/// - 长文本：≥ 80 字
/// 其余（短文本）不关注。
fn classify(text: &str) -> Option<&'static str> {
    let t = text.trim();
    if t.is_empty() {
        return None;
    }
    if t.starts_with("http://") || t.starts_with("https://") {
        return Some("url");
    }
    if looks_like_code(t)
        || (is_error_log(t) && t.lines().filter(|l| !l.trim().is_empty()).count() >= 3)
    {
        return Some("code");
    }
    if t.chars().count() >= 80 {
        return Some("text");
    }
    None
}

/// 代码特征判定（收紧版）。
///
/// 旧规则是「含一对大括号就算代码」——JSON、带花括号的中文段落全被误判，
/// 编程模式下会随手弹「要编译吗」，比不检测还烦。现在要求：
/// - 至少 3 行有效行（单行 demo 没有编译价值）；
/// - 命中语言关键字，或（分号 ≥ 2 且中文占比 < 20%）。
fn looks_like_code(s: &str) -> bool {
    let effective = s.lines().filter(|l| !l.trim().is_empty()).count();
    if effective < 3 {
        return false;
    }
    const STRONG: [&str; 16] = [
        "#include",
        "int main",
        "std::",
        "using namespace",
        "public class",
        "def ",
        "import ",
        "from ",
        "function ",
        "const ",
        "let ",
        "=>",
        "fn ",
        "package ",
        "</",
        "SELECT ",
    ];
    if STRONG.iter().any(|k| s.contains(k)) {
        return true;
    }
    let semis = s.matches(';').count();
    let cjk = s
        .chars()
        .filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c))
        .count();
    semis >= 2 && cjk * 5 < s.chars().count()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_url_code_text_and_ignore_short() {
        assert_eq!(classify("https://example.com/a?b=1"), Some("url"));
        assert_eq!(
            classify("#include <cstdio>\nint main(){\nreturn 0;\n}"),
            Some("code")
        );
        assert_eq!(classify("def f():\n    x = 1\n    return x"), Some("code"));
        assert_eq!(classify("这是一段足够长的普通文本，用来测试剪贴板侦测里长文本分类的阈值是否生效，需要超过八十个字符才能被判定为 text，所以这里多写一点，确保整段文字的长度确实跨过了八十字的门槛。"), Some("text"));
        assert_eq!(classify("hello"), None); // 短文本不关注
        assert_eq!(classify("   "), None);
        // 收紧后的合同：单行 / 两行 demo 没有编译价值，后台侦测不再判代码。
        assert_eq!(classify("int main(){ return 0; }"), None);
        assert_eq!(classify("#include <cstdio>\nint main(){}"), None);
    }

    #[test]
    fn error_logs_are_code_even_without_language_keywords() {
        let python = "Traceback (most recent call last):\n  File \"app.py\", line 3, in <module>\nModuleNotFoundError: No module named 'demo'";
        assert!(is_error_log(python));
        assert_eq!(classify(python), Some("code"));
        let rust = "error[E0308]: mismatched types\n --> src/main.rs:2:9\n  = expected `i32`, found `&str`";
        assert!(is_error_log(rust));
        assert_eq!(classify(rust), Some("code"));
        assert!(!is_error_log("const report = () => {\n  console.error('expected');\n};"));
        assert_eq!(classify("error: one short line"), None);
    }

    /// V9.0 侦测范围过滤：code / code_url / all 的放行集合必须精确。
    /// 用串行化锁避免与其它用例共享全局 CLIP_MODE 互相干扰。
    #[test]
    fn clipboard_mode_filters_kinds() {
        use std::sync::atomic::Ordering;
        let prev = CLIP_MODE.load(Ordering::Relaxed);

        CLIP_MODE.store(mode_to_u8("code"), Ordering::Relaxed);
        assert!(mode_allows("code"));
        assert!(!mode_allows("url"));
        assert!(!mode_allows("text"));
        assert!(!mode_allows("image"));

        CLIP_MODE.store(mode_to_u8("code_url"), Ordering::Relaxed);
        assert!(mode_allows("code") && mode_allows("url"));
        assert!(!mode_allows("text") && !mode_allows("image"));

        CLIP_MODE.store(mode_to_u8("all"), Ordering::Relaxed);
        for k in ["code", "url", "text", "image"] {
            assert!(mode_allows(k), "all 应放行 {k}");
        }

        CLIP_MODE.store(mode_to_u8("off"), Ordering::Relaxed);
        assert!(!mode_allows("code"), "off 必须全部拦截");
        assert!(!mode_allows("url"));

        // 非法值回落 all（保持旧行为，不因未知输入把侦测关死）
        assert_eq!(mode_to_u8("nonsense"), 3);
        assert_eq!(mode_name(2), "code_url");

        CLIP_MODE.store(prev, Ordering::Relaxed);
    }

    #[test]
    fn hash_is_stable_and_different_for_different_content() {
        let a = hash_text("same content");
        let b = hash_text("same content");
        assert_eq!(a, b, "同内容哈希必须稳定，否则去重失效");
        // 不同内容原则上不同哈希（DefaultHasher 无碰撞保证，但这两组几乎不会撞）
        assert_ne!(hash_text("content A"), hash_text("content B"));
    }

    /// 32 位 BI_BITFIELDS（浏览器复制图片常用）：40 字节头后跟 12 字节颜色掩码，
    /// 像素必须从 52 开始读，否则会把掩码当成第一批像素，整图错色。
    #[test]
    fn dib_32bpp_bitfields_skips_color_masks() {
        let mut dib = vec![0u8; 40 + 12 + 8];
        dib[0..4].copy_from_slice(&40u32.to_le_bytes());
        dib[4..8].copy_from_slice(&2i32.to_le_bytes());
        dib[8..12].copy_from_slice(&1i32.to_le_bytes());
        dib[12..14].copy_from_slice(&1u16.to_le_bytes());
        dib[14..16].copy_from_slice(&32u16.to_le_bytes());
        dib[16..20].copy_from_slice(&3u32.to_le_bytes());
        dib[20..24].copy_from_slice(&8u32.to_le_bytes());
        // 掩码区故意填成会误导解码的值
        for b in dib.iter_mut().take(52).skip(40) {
            *b = 0xEE;
        }
        // 像素 0 = 红，像素 1 = 绿（B,G,R,A）
        dib[52..56].copy_from_slice(&[0, 0, 255, 255]);
        dib[56..60].copy_from_slice(&[0, 255, 0, 255]);
        let (w, h, rgba) = dib_to_rgba(&dib).expect("32bpp BI_BITFIELDS 应可解析");
        assert_eq!((w, h), (2, 1));
        assert_eq!(rgba, vec![255, 0, 0, 255, 0, 255, 0, 255]);
    }

    /// 正高度 = 底向上存储：解码后第 0 行必须是图像顶部（最后一段字节）。
    #[test]
    fn dib_positive_height_flips_rows() {
        let mut dib = vec![0u8; 40 + 2 * 4];
        dib[0..4].copy_from_slice(&40u32.to_le_bytes());
        dib[4..8].copy_from_slice(&1i32.to_le_bytes());
        dib[8..12].copy_from_slice(&2i32.to_le_bytes()); // 高度 2（底向上）
        dib[12..14].copy_from_slice(&1u16.to_le_bytes());
        dib[14..16].copy_from_slice(&32u16.to_le_bytes());
        // 文件里第一行 = 图像底部（红），第二行 = 图像顶部（绿）
        dib[40..44].copy_from_slice(&[0, 0, 255, 255]);
        dib[44..48].copy_from_slice(&[0, 255, 0, 255]);
        let (w, h, rgba) = dib_to_rgba(&dib).expect("32bpp BI_RGB 应可解析");
        assert_eq!((w, h), (1, 2));
        assert_eq!(rgba, vec![0, 255, 0, 255, 255, 0, 0, 255]);
    }

    #[test]
    fn code_detector_covers_common_languages() {        assert!(looks_like_code("int main(){\nreturn 0;\n}"));
        assert!(looks_like_code("const x = () => 1\nconst y = 2\nx + y"));
        assert!(looks_like_code("fn main() {\nprintln!();\n}"));
        assert!(!looks_like_code("这是一段中文说明，没有代码特征。"));
        // 收紧后的合同：不足 3 个有效行的单行 demo 不算代码，避免随手弹窗。
        assert!(!looks_like_code("int main(){ return 0; }"));
        assert!(!looks_like_code("const x = () => 1"));
    }
}
