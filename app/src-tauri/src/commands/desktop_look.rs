//! V8.6 · 桌面「看图」：截图 → 视觉模型 → 界面文字 + 控件坐标。
//!
//! 为什么需要：`desktop_snapshot` 只能读 UIA 树；Qt 自绘、游戏、部分 Electron 没有 UIA，
//! 模型只能盲点坐标，点完也不知道对不对。这里复用 ui_cloner 已验证的视交通路
//! （brain active provider + `image_url` + base64），把截图变成可读的界面摘要与可点坐标。
//!
//! 降级策略（绝不假装成功）：
//!   - 有视觉模型 → `source=vision`（结构化文字 + 控件坐标）；
//!   - 没配模型 / 模型不支持 vision / 网络失败 → 自动降级 Windows 系统 OCR：
//!     识别到文字则 `ok=true, source=ocr`（只有文字，没有坐标），
//!     OCR 也不可用才 `ok=false, source=fallback` 并给出明确建议；
//!   - 模型返回自然语言而非 JSON → `source=vision-text`（能读不能点）。
//!
//! 安全：本命令只读截图，不点击、不输入；没有配置模型时不上传任何图片。

use crate::error::AppError;
use base64::Engine as _;
use serde::Serialize;
use serde_json::Value;
use std::path::Path;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LookControl {
    pub name: String,
    pub role: String,
    pub x: i64,
    pub y: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopLook {
    pub ok: bool,
    pub image_path: String,
    pub summary: String,
    pub texts: Vec<String>,
    pub controls: Vec<LookControl>,
    /// vision = 结构化识图；vision-text = 只有自然语言；fallback = 未识图
    pub source: String,
    pub message: String,
    pub raw: String,
}

const LOOK_PROMPT: &str = r#"你是 Windows GUI 操作助手。看这张截图，回答用户问题，并给出界面上真实可见的控件坐标。
只输出一个严格 JSON 对象（不要 markdown 代码块、不要多余文字）：
{
  "summary": "一句话说明当前界面状态（在哪个窗口、处于什么步骤）",
  "texts": ["界面上关键的可见文字，按重要性最多 20 条"],
  "controls": [{"name": "控件文字/用途", "role": "button/input/menu/tab/icon", "x": 123, "y": 456}]
}
坐标是相对这张截图左上角的物理像素（截图即当前屏幕）；只列真实可见的控件，不要编造，不要给不存在的位置。
看不清就少列，宁可给 summary 也不要猜坐标。返回纯 JSON。"#;

/// 截屏（复用既有 capture_screen，整屏虚拟桌面）。
async fn ensure_image(image_path: Option<&str>) -> Result<String, String> {
    if let Some(p) = image_path.map(str::trim).filter(|s| !s.is_empty()) {
        let path = Path::new(p);
        if !path.is_file() {
            return Err(format!("截图不存在：{p}"));
        }
        return Ok(p.to_string());
    }
    let shot = crate::commands::app::capture_screen()
        .await
        .map_err(|e| format!("截屏失败：{e}"))?;
    let p = shot
        .get("path")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if p.is_empty() {
        return Err("截屏失败：未返回图片路径".to_string());
    }
    Ok(p)
}

fn guess_mime(p: &Path) -> &'static str {
    match p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase()
        .as_str()
    {
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        _ => "image/png",
    }
}

fn fallback(image_path: String, message: &str) -> DesktopLook {
    DesktopLook {
        ok: false,
        image_path,
        summary: String::new(),
        texts: Vec::new(),
        controls: Vec::new(),
        source: "fallback".to_string(),
        message: message.to_string(),
        raw: String::new(),
    }
}

/// Windows 系统 OCR（Windows.Media.Ocr）：无视觉模型时的文字兜底。
/// 只提文字，不给坐标；语言包缺失 / 非 Windows 时返回 Err，由调用方明确降级。
#[cfg(windows)]
pub(crate) async fn ocr_text(data: &[u8]) -> Result<String, String> {
    use windows::Graphics::Imaging::BitmapDecoder;
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};

    // WinRT 需要初始化公寓；AlreadyInitialized 视为成功。
    let _ = unsafe {
        windows::Win32::System::WinRT::RoInitialize(
            windows::Win32::System::WinRT::RO_INIT_MULTITHREADED,
        )
    };
    let stream = InMemoryRandomAccessStream::new().map_err(|e| format!("创建内存流失败：{e}"))?;
    let writer =
        DataWriter::CreateDataWriter(&stream).map_err(|e| format!("创建写入器失败：{e}"))?;
    writer
        .WriteBytes(data)
        .map_err(|e| format!("写入截图失败：{e}"))?;
    writer
        .StoreAsync()
        .map_err(|e| format!("提交截图失败：{e}"))?
        .await
        .map_err(|e| format!("提交截图失败：{e}"))?;
    writer
        .FlushAsync()
        .map_err(|e| format!("刷新截图流失败：{e}"))?
        .await
        .map_err(|e| format!("刷新截图流失败：{e}"))?;
    stream.Seek(0).map_err(|e| format!("重置截图流失败：{e}"))?;

    let decoder = BitmapDecoder::CreateAsync(&stream)
        .map_err(|e| format!("解码截图失败：{e}"))?
        .await
        .map_err(|e| format!("解码截图失败：{e}"))?;
    let bitmap = decoder
        .GetSoftwareBitmapAsync()
        .map_err(|e| format!("读取位图失败：{e}"))?
        .await
        .map_err(|e| format!("读取位图失败：{e}"))?;
    let engine = OcrEngine::TryCreateFromUserProfileLanguages()
        .map_err(|e| format!("系统未安装 OCR 语言包或 OCR 不可用：{e}"))?;
    let result = engine
        .RecognizeAsync(&bitmap)
        .map_err(|e| format!("OCR 识别失败：{e}"))?
        .await
        .map_err(|e| format!("OCR 识别失败：{e}"))?;
    let text = result
        .Text()
        .map_err(|e| format!("读取 OCR 结果失败：{e}"))?;
    Ok(text.to_string())
}

#[cfg(not(windows))]
pub(crate) async fn ocr_text(_data: &[u8]) -> Result<String, String> {
    Err("系统 OCR 仅支持 Windows".to_string())
}

/// OCR 兜底结果：能识别到文字就返回 ok=true（source=ocr，controls 为空）。
async fn ocr_look(image_path: String, data: &[u8], reason: &str) -> DesktopLook {
    match ocr_text(data).await {
        Ok(text) => {
            let texts: Vec<String> = text
                .lines()
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .take(40)
                .map(str::to_string)
                .collect();
            if texts.is_empty() {
                return fallback(image_path, &format!("{reason}；系统 OCR 未识别到文字"));
            }
            let summary = texts
                .iter()
                .take(3)
                .cloned()
                .collect::<Vec<_>>()
                .join(" / ");
            DesktopLook {
                ok: true,
                image_path,
                summary,
                texts,
                controls: Vec::new(),
                source: "ocr".to_string(),
                message: format!(
                    "{reason}；已用系统 OCR 提取界面文字（只读文字，坐标不可用——需要坐标请接入视觉模型）"
                ),
                raw: text.chars().take(4000).collect(),
            }
        }
        Err(e) => fallback(image_path, &format!("{reason}；OCR 兜底也失败：{e}")),
    }
}

/// 从模型返回里提取 JSON（容忍 ```json 围栏与前后废话）。纯函数，可单测。
pub fn parse_look_json(content: &str) -> Option<(String, Vec<String>, Vec<LookControl>, String)> {
    let text = content.trim();
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    if end <= start {
        return None;
    }
    let v: Value = serde_json::from_str(&text[start..=end]).ok()?;
    let summary = v
        .get("summary")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let texts = v
        .get("texts")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|t| t.as_str())
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .take(20)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let controls = v
        .get("controls")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|c| {
                    let name = c.get("name").and_then(|x| x.as_str())?.trim();
                    if name.is_empty() {
                        return None;
                    }
                    let x = c.get("x").and_then(|v| v.as_i64())?;
                    let y = c.get("y").and_then(|v| v.as_i64())?;
                    let role = c
                        .get("role")
                        .and_then(|v| v.as_str())
                        .unwrap_or("control")
                        .trim()
                        .to_string();
                    Some(LookControl {
                        name: name.to_string(),
                        role,
                        x,
                        y,
                    })
                })
                .take(40)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let raw = serde_json::to_string(&v).unwrap_or_else(|_| text.to_string());
    Some((summary, texts, controls, raw))
}

fn extract_message_content(raw: &str) -> String {
    let v: Value = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(_) => return String::new(),
    };
    let Some(msg) = v
        .get("choices")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("message"))
    else {
        return String::new();
    };
    // 正常路径：正文在 content。
    if let Some(s) = msg.get("content").and_then(|c| c.as_str()) {
        if !s.trim().is_empty() {
            return s.to_string();
        }
    }
    // 兜底：推理型模型（商汤 sensenova-6.8 等）只回 reasoning / reasoning_content、
    // content 留空，视觉 JSON 实际在 reasoning 里。取它避免降级 OCR（无坐标）。
    // parse_look_json 会用 find('{')..rfind('}') 从混合文本里抠出 JSON，所以这里直接给 reasoning。
    for key in ["reasoning_content", "reasoning"] {
        if let Some(s) = msg.get(key).and_then(|c| c.as_str()) {
            if !s.trim().is_empty() {
                return s.to_string();
            }
        }
    }
    String::new()
}

fn diag(line: &str) {
    use std::io::Write;
    let dir = crate::toolchain::manager::app_data_root().join("logs");
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("brain.log");
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = writeln!(f, "[desktop-look] {line}");
    }
}

/// desktop_look(imagePath?, question?) -> 界面文字 + 控件坐标
#[tauri::command]
pub async fn desktop_look(
    image_path: Option<String>,
    question: Option<String>,
) -> Result<DesktopLook, AppError> {
    let path = match ensure_image(image_path.as_deref()).await {
        Ok(p) => p,
        Err(e) => return Ok(fallback(String::new(), &e)),
    };
    let p = Path::new(&path);
    let data = match std::fs::read(p) {
        Ok(d) => d,
        Err(e) => return Ok(fallback(path, &format!("读取截图失败：{e}"))),
    };
    // 12MB 上限：与 ui_cloner 一致，避免 base64 爆炸拖垮请求。
    if data.len() > 12 * 1024 * 1024 {
        return Ok(fallback(path, "截图过大（>12MiB），请缩小窗口或压缩后重试"));
    }

    let mut cfg = crate::brain::load_config();
    crate::brain::apply_active_provider(&mut cfg);
    let base = cfg.base_url.trim().to_string();
    if base.is_empty() {
        return Ok(ocr_look(path, &data, "未配置视觉模型").await);
    }

    let mime = guess_mime(p);
    let b64 = base64::engine::general_purpose::STANDARD.encode(&data);
    let data_url = format!("data:{mime};base64,{b64}");
    let user_question = question
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("描述当前界面，并列出可点击的控件与坐标。");
    let prompt = format!("{LOOK_PROMPT}\n\n用户问题：{user_question}");

    let endpoint = format!("{}/chat/completions", base.trim_end_matches('/'));
    let model = if cfg.model.trim().is_empty() {
        "auto".to_string()
    } else {
        cfg.model.clone()
    };
    let body = serde_json::json!({
        "model": model,
        "messages": [
            { "role": "system", "content": "你是 GUI 视觉助手，只输出严格 JSON。" },
            { "role": "user", "content": [
                { "type": "text", "text": prompt },
                { "type": "image_url", "image_url": { "url": data_url } }
            ]}
        ],
        "temperature": 0.1,
        // 推理型模型（商汤 sensenova-6.8 等）会把预算烧在 reasoning 上、content 留空，
        // 导致视觉 JSON 拿不到 → 降级 OCR（无坐标）→ 自绘软件（CDR 等）操作不了。
        // 视觉任务不需要思考链，直接关掉让答案进 content；配合提高 max_tokens。
        "reasoning_effort": "none",
        "max_tokens": 4000,
        "stream": false,
    });

    let local = base.contains("127.0.0.1") || base.contains("localhost");
    let mut builder = reqwest::Client::builder().timeout(std::time::Duration::from_millis(
        cfg.timeout_ms.clamp(10_000, 120_000),
    ));
    if local {
        builder = builder.no_proxy();
    }
    let client = match builder.build() {
        Ok(c) => c,
        Err(e) => return Ok(fallback(path, &format!("HTTP 客户端初始化失败：{e}"))),
    };
    let mut req = client
        .post(&endpoint)
        .header("Content-Type", "application/json");
    if !cfg.api_key.trim().is_empty() {
        req = req.header("Authorization", format!("Bearer {}", cfg.api_key.trim()));
    }
    let resp = match req.json(&body).send().await {
        Ok(r) => r,
        Err(e) => {
            diag(&format!("POST {endpoint} -> {e}"));
            return Ok(ocr_look(path, &data, "识图请求失败（模型未接入或网络不可达）").await);
        }
    };
    let status = resp.status();
    let raw = match resp.text().await {
        Ok(t) => t,
        Err(e) => return Ok(fallback(path, &format!("读取模型响应失败：{e}"))),
    };
    diag(&format!(
        "POST {endpoint} -> HTTP {} ({} B)",
        status.as_u16(),
        raw.len()
    ));
    if !status.is_success() {
        return Ok(ocr_look(
            path,
            &data,
            &format!(
                "模型返回 HTTP {}（当前模型可能不支持识图 vision）",
                status.as_u16()
            ),
        )
        .await);
    }

    let content = extract_message_content(&raw);
    if content.trim().is_empty() {
        return Ok(ocr_look(path, &data, "模型返回为空（可能不支持识图）").await);
    }
    match parse_look_json(&content) {
        Some((summary, texts, controls, parsed)) => Ok(DesktopLook {
            ok: true,
            image_path: path,
            summary,
            texts,
            controls,
            source: "vision".to_string(),
            message: "识图成功".to_string(),
            raw: parsed,
        }),
        None => Ok(DesktopLook {
            ok: true,
            image_path: path,
            summary: content.chars().take(2500).collect(),
            texts: Vec::new(),
            controls: Vec::new(),
            source: "vision-text".to_string(),
            message: "模型未按 JSON 返回：只能读界面描述，不能按坐标点击；需要坐标请让模型重试或改用 desktop_snapshot。"
                .to_string(),
            raw: content.chars().take(4000).collect(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_json_with_fence_and_chatter() {
        let s = r#"好的，结果如下：
```json
{"summary":"文件另存为对话框","texts":["文件名","保存"],"controls":[{"name":"保存","role":"button","x":640,"y":480},{"name":"","x":1,"y":2}]}
```
"#;
        let (summary, texts, controls, _) = parse_look_json(s).expect("should parse");
        expect_summary(&summary);
        assert_eq!(texts, vec!["文件名", "保存"]);
        assert_eq!(controls.len(), 1);
        assert_eq!(controls[0].name, "保存");
        assert_eq!(controls[0].x, 640);
    }

    fn expect_summary(s: &str) {
        assert_eq!(s, "文件另存为对话框");
    }

    #[test]
    fn parse_rejects_non_json() {
        assert!(parse_look_json("我看不清这张图").is_none());
    }

    #[test]
    fn parse_requires_numeric_coords() {
        let s = r#"{"summary":"x","controls":[{"name":"ok","x":"1","y":2}]}"#;
        let (_, _, controls, _) = parse_look_json(s).unwrap();
        assert!(controls.is_empty());
    }

    #[test]
    fn extract_content_prefers_content() {
        let raw = r#"{"choices":[{"message":{"content":"{\"summary\":\"a\"}","reasoning":"should-not-win"}}]}"#;
        assert_eq!(extract_message_content(raw), r#"{"summary":"a"}"#);
    }

    #[test]
    fn extract_content_falls_back_to_reasoning_when_content_null() {
        // 推理型模型（商汤 sensenova-6.8 等）只回 reasoning、content 为 null。
        let raw = r#"{"choices":[{"message":{"content":null,"reasoning":"{\"summary\":\"b\"}"}}]}"#;
        assert_eq!(extract_message_content(raw), r#"{"summary":"b"}"#);
    }

    #[test]
    fn extract_content_falls_back_to_reasoning_content_field() {
        // 部分网关用 reasoning_content 字段名。
        let raw = r#"{"choices":[{"message":{"content":"","reasoning_content":"{\"summary\":\"c\"}"}}]}"#;
        assert_eq!(extract_message_content(raw), r#"{"summary":"c"}"#);
    }

    #[test]
    fn extract_content_empty_when_nothing() {
        let raw = r#"{"choices":[{"message":{"content":null}}]}"#;
        assert_eq!(extract_message_content(raw), "");
    }
}
