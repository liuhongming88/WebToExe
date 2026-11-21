//! 剪贴板按需读取：用户点中栏「从剪贴板读取代码」按钮时读取一次系统剪贴板。
//!
//! 设计说明：后台高频轮询线程已移除（会产生无意义的失败日志刷屏），
//! 只保留手动兜底入口 `read_clipboard_code`。
//!
//! V9.0 蓝图功能③：恢复「后台剪贴板侦测」，但**用序列号探测替代轮询读取**——
//! 每 2s 只调一次 `GetClipboardSequenceNumber()`（微秒级、永不失败、不 OpenClipboard），
//! 序列号变化才真正读剪贴板，读失败/非文本/超长一律静默。彻底规避旧坑
//! 「高频轮询 → OpenClipboard 失败 → 刷失败日志」。

use crate::error::AppError;
use clipboard_win::{formats, get_clipboard};
use serde::Serialize;
use std::time::Duration;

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

/// 剪贴板探测间隔：2 秒。这是「序列号探测」不是「读剪贴板轮询」，
/// 开销约等于零（不 OpenClipboard、不产生失败日志），符合蓝图红线。
const WATCH_POLL: Duration = Duration::from_secs(2);
/// 单条剪贴板内容的最大字节数：超过直接忽略（静默），防止复制超大文本撑爆内存/日志。
const WATCH_MAX_BYTES: usize = 1024 * 1024;
/// 预览最多保留的字数（推给前端 / 落日志用，绝不传全文）。
const WATCH_PREVIEW_CHARS: usize = 120;

/// 剪贴板侦测事件（发给前端的载荷）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardWatchEvent {
    /// `code` / `url` / `text`
    pub kind: String,
    /// 前 120 字预览
    pub preview: String,
    /// 文本字节数
    pub bytes: usize,
}

/// 启动后台剪贴板侦测线程（在 `lib.rs::setup` 里调用一次）。
///
/// - 每 2s 探测一次序列号，只有变化才读内容，天然低频；
/// - 内容哈希去重，同一内容反复复制只发一次；
/// - 读失败 / 空 / 超长一律静默，**绝不写失败日志**（旧坑根因）；
/// - 识别到「代码 / 网址 / 长文本」才 emit `clipboard-watch`，短文本不打扰。
///
/// 隐私开关（2026-11-22）：**默认关闭**。线程只有在用户显式打开时才启动，
/// 关闭期间只做 2s 一次的序列号刷新（不读内容、不发事件），避免"开机就在偷看剪贴板"。
static WATCH_ON: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static WATCH_STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 打开 / 关闭后台剪贴板侦测。返回当前生效状态（幂等，可反复调用）。
pub fn set_clipboard_watch(on: bool) -> bool {
    use std::sync::atomic::Ordering;
    WATCH_ON.store(on, Ordering::Relaxed);
    if on && !WATCH_STARTED.swap(true, Ordering::SeqCst) {
        match crate::app_handle() {
            Some(app) => start_clipboard_watch(app),
            None => {
                // setup 之前调用：不置位，等真正有 AppHandle 时再启动
                WATCH_STARTED.store(false, Ordering::SeqCst);
            }
        }
    }
    on
}

/// 前端设置页开关：剪贴板侦测（默认关）。
#[tauri::command]
pub fn clipboard_watch_set(enabled: bool) -> bool {
    set_clipboard_watch(enabled)
}

pub fn start_clipboard_watch(app: tauri::AppHandle) {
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
                continue;
            }
            // 静默失败：读不到就跳过这一拍，等下一次变化
            let Ok(text) = read_text() else { continue };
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
            let preview: String = text.chars().take(WATCH_PREVIEW_CHARS).collect();
            let payload = ClipboardWatchEvent {
                kind: kind.to_string(),
                bytes: text.len(),
                preview,
            };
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
    if looks_like_code(t) {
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
    fn hash_is_stable_and_different_for_different_content() {
        let a = hash_text("same content");
        let b = hash_text("same content");
        assert_eq!(a, b, "同内容哈希必须稳定，否则去重失效");
        // 不同内容原则上不同哈希（DefaultHasher 无碰撞保证，但这两组几乎不会撞）
        assert_ne!(hash_text("content A"), hash_text("content B"));
    }

    #[test]
    fn code_detector_covers_common_languages() {
        assert!(looks_like_code("int main(){\nreturn 0;\n}"));
        assert!(looks_like_code("const x = () => 1\nconst y = 2\nx + y"));
        assert!(looks_like_code("fn main() {\nprintln!();\n}"));
        assert!(!looks_like_code("这是一段中文说明，没有代码特征。"));
        // 收紧后的合同：不足 3 个有效行的单行 demo 不算代码，避免随手弹窗。
        assert!(!looks_like_code("int main(){ return 0; }"));
        assert!(!looks_like_code("const x = () => 1"));
    }
}
