//! UI 克隆/复刻引擎（刘总「一键复刻优秀 UI」炫技点）。
//!
//! Rust 原生实现，**不引入任何庞大第三方库**：
//! - 网址 → 用现有 reqwest 拉取 HTML/CSS，正则提取设计语言（--primary-color、
//!   --border-radius 等 CSS 变量 + hex 主色调 + 深色判定），输出设计令牌；
//! - 截图 → 读图转 base64 data URL，复用现有主脑模型（vision 能力）发 image_url，
//!   让模型返回结构化 JSON 设计令牌；模型不支持识图时友好降级提示。
//!
//! 输出统一 `UiStyleTokens`：前端写入 designTokens（克隆令牌），agent.ts 组装协议时
//! 作为「界面设计规范 · 强制」注入 System Prompt，主脑据此复刻 UI 风格。
//!
//! 体积控制：零新依赖（base64/serde_json/reqwest 均为既有 crate）。

use base64::Engine as _;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;

/// 提取到的设计令牌（前端写入 designTokens.cloneTokens 并注入 System Prompt）。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UiStyleTokens {
    pub primary_color: String,
    pub bg_color: String,
    pub text_color: String,
    pub accent_gradient: String,
    pub border_radius: String,
    pub font_family: String,
    pub font_size: String,
    pub dark_mode: bool,
    pub spacing: String,
    pub layout_hint: String,
    pub summary: String,
    pub tokens_block: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UiStyleOutcome {
    pub ok: bool,
    pub tokens: Option<UiStyleTokens>,
    pub raw: String,
    pub source: String,
    pub message: String,
}

const DEFAULT_RADIUS: &str = "8px";
const DEFAULT_FONT: &str = "Segoe UI, Microsoft YaHei, sans-serif";
const DEFAULT_FONT_SIZE: &str = "14px";
const DEFAULT_SPACING: &str = "12px";
const DEFAULT_LAYOUT: &str = "卡片网格 + 顶部导航，内容居中，大留白";
const UNKNOWN: &str = "#4D8DFF";

/// 视觉模型指令：要求返回严格 JSON 设计令牌（供截图路径）。
const VISION_PROMPT: &str = r#"你是资深 UI 视觉分析师。请分析这张界面截图，只输出一个严格 JSON 对象（不要 markdown 代码块、不要多余文字），字段如下：
{
  "primaryColor": "十六进制主色调（强调按钮/标题/选中态）",
  "bgColor": "十六进制背景色",
  "textColor": "十六进制正文文字色",
  "accentGradient": "CSS 渐变（如 linear-gradient(135deg,#a,#b)，无则空字符串）",
  "borderRadius": "控件圆角（如 12px）",
  "fontFamily": "字体族（如 Segoe UI）",
  "fontSize": "正文字号（如 14px）",
  "darkMode": true或false,
  "spacing": "间距节奏（如 12px）",
  "layoutHint": "一句话布局描述（如：左侧侧边栏+顶部导航+卡片网格）"
}
只提取客观存在的样式，不要臆造；无渐变填空字符串。返回纯 JSON。"#;

/// 主入口：截图或网址 → 设计令牌。
#[tauri::command]
pub async fn analyze_ui_style(image_path: Option<String>, url: Option<String>) -> UiStyleOutcome {
    if let Some(u) = url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if !(u.starts_with("http://") || u.starts_with("https://")) {
            return err("网址必须以 http:// 或 https:// 开头");
        }
        return extract_from_url(u).await;
    }
    if let Some(p) = image_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return extract_from_image(p).await;
    }
    err("请提供截图（imagePath）或网址（url）之一")
}

fn err(msg: &str) -> UiStyleOutcome {
    UiStyleOutcome {
        ok: false,
        tokens: None,
        raw: String::new(),
        source: String::new(),
        message: msg.to_string(),
    }
}

fn ok(tokens: UiStyleTokens, raw: String, source: &str) -> UiStyleOutcome {
    UiStyleOutcome {
        ok: true,
        tokens: Some(tokens),
        raw,
        source: source.to_string(),
        message: "设计令牌提取成功".to_string(),
    }
}

/// 统一日志（与 brain 一致的 diag 风格）。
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
        let _ = writeln!(f, "[ui-cloner] {line}");
    }
}

// ==================== 网址路径：reqwest 拉 HTML + 正则提取 ====================

async fn extract_from_url(url: &str) -> UiStyleOutcome {
    let client = match reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(12))
        .build()
    {
        Ok(c) => c,
        Err(e) => return err(&format!("HTTP 客户端初始化失败：{e}")),
    };
    let resp = match client
        .get(url)
        .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)")
        .header("Accept", "text/html,application/xhtml+xml")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => return err(&format!("拉取网址失败：{e}（请确认网络可达且网址公开）")),
    };
    let status = resp.status();
    let html = match resp.text().await {
        Ok(t) => t,
        Err(e) => return err(&format!("读取响应失败：{e}")),
    };
    if !status.is_success() {
        return err(&format!("网址返回 HTTP {}", status.as_u16()));
    }
    if html.len() > 4 * 1024 * 1024 {
        return err("页面过大（>4MiB），已中止提取");
    }
    diag(&format!("fetched {url} -> {} B", html.len()));

    let (tokens, raw) = extract_from_html(&html, url);
    ok(tokens, raw, url)
}

/// 从 HTML 全文提取设计令牌（纯正则，无第三方依赖）。
fn extract_from_html(html: &str, source_label: &str) -> (UiStyleTokens, String) {
    // 1. 收集全部 CSS 变量 --xxx: value
    let vars = collect_css_vars(html);
    let get = |keys: &[&str]| -> Option<String> {
        for k in keys {
            if let Some(v) = vars
                .get(*k)
                .map(|s| s.trim().trim_end_matches(';').to_string())
            {
                if !v.is_empty() {
                    return Some(v);
                }
            }
        }
        None
    };

    let primary = get(&[
        "--primary-color",
        "--color-primary",
        "--accent",
        "--accent-color",
        "--primary",
        "--brand",
        "--main-color",
        "--theme-color",
    ]);
    let bg = get(&[
        "--bg",
        "--background",
        "--bg-color",
        "--background-color",
        "--bg-main",
        "--surface",
        "--panel",
        "--app-bg",
    ]);
    let text = get(&[
        "--text",
        "--text-color",
        "--color-text",
        "--foreground",
        "--fg",
        "--font-color",
    ]);
    let radius = get(&[
        "--border-radius",
        "--radius",
        "--corner-radius",
        "--rounded",
    ]);
    let font_family = get(&["--font-family", "--font", "--font-main"]);
    let font_size = get(&["--font-size", "--text-size", "--body-size"]);
    let spacing = get(&["--spacing", "--gap", "--space", "--padding"]);

    // 2. 无变量时 fallback：从 style/内联提取 hex 颜色做统计
    let style_text = extract_style_text(html);
    let hexes = extract_hex_colors(&style_text);

    let primary = primary.unwrap_or_else(|| dominant_accent(&hexes));
    let bg = bg.unwrap_or_else(|| dominant_bg(&hexes));
    let text = text.unwrap_or_else(|| dominant_text(&hexes));
    let dark = is_dark_bg(&bg) || looks_dark(&style_text);
    let gradient = first_gradient(&style_text)
        .or_else(|| first_gradient_inline(html))
        .unwrap_or_default();

    let radius = radius.unwrap_or_else(|| DEFAULT_RADIUS.to_string());
    let font_family = font_family.unwrap_or_else(|| DEFAULT_FONT.to_string());
    let font_size = font_size.unwrap_or_else(|| DEFAULT_FONT_SIZE.to_string());
    let spacing = spacing.unwrap_or_else(|| DEFAULT_SPACING.to_string());
    let layout_hint = guess_layout(html);

    let summary = format!(
        "主色 {} · 背景 {} · {} · 圆角 {} · 字体 {} {}",
        primary,
        bg,
        if dark { "深色" } else { "浅色" },
        radius,
        font_family,
        font_size,
    );

    let tokens_block = build_tokens_block(
        &primary,
        &bg,
        &text,
        &gradient,
        &radius,
        &font_family,
        &font_size,
        dark,
        &spacing,
        &layout_hint,
        source_label,
    );

    let raw = format!(
        "URL: {source_label}\nvars: {:?}\nprimary={primary} bg={bg} text={text} gradient={gradient} radius={radius} font={font_family} size={font_size} dark={dark}",
        vars
    );

    (
        UiStyleTokens {
            primary_color: primary,
            bg_color: bg,
            text_color: text,
            accent_gradient: gradient,
            border_radius: radius,
            font_family,
            font_size,
            dark_mode: dark,
            spacing,
            layout_hint,
            summary,
            tokens_block,
        },
        raw,
    )
}

/// 收集 CSS 变量（--name: value），大小写不敏感 key 归一化为小写。
fn collect_css_vars(html: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for (name, val) in regex_lite_var()(html) {
        if !name.is_empty() && !val.is_empty() {
            map.insert(name, val);
        }
    }
    map
}

/// 轻量 CSS 变量正则（避免引入 regex crate 依赖；用标准库自实现循环扫描）。
/// 匹配 `--name: value` 直到 `;` 或行尾。
fn regex_lite_var() -> impl Fn(&str) -> Vec<(String, String)> {
    |s| {
        let mut out = Vec::new();
        let bytes = s.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            // 找 -- 开头的标识符
            if bytes[i] == b'-' && i + 1 < bytes.len() && bytes[i + 1] == b'-' {
                let start = i;
                let mut j = i + 2;
                while j < bytes.len()
                    && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'-' || bytes[j] == b'_')
                {
                    j += 1;
                }
                let name = &s[start..j];
                // 跳过空白到冒号
                let mut k = j;
                while k < bytes.len()
                    && (bytes[k] == b' '
                        || bytes[k] == b'\t'
                        || bytes[k] == b'\n'
                        || bytes[k] == b'\r')
                {
                    k += 1;
                }
                if k < bytes.len() && bytes[k] == b':' {
                    k += 1;
                    while k < bytes.len() && (bytes[k] == b' ' || bytes[k] == b'\t') {
                        k += 1;
                    }
                    let vstart = k;
                    while k < bytes.len()
                        && bytes[k] != b';'
                        && bytes[k] != b'\n'
                        && bytes[k] != b'\r'
                        && bytes[k] != b'}'
                    {
                        k += 1;
                    }
                    let val = s[vstart..k].trim().to_string();
                    if !val.is_empty() {
                        out.push((name.to_lowercase(), val));
                    }
                    i = k;
                    continue;
                }
                i = j;
            } else {
                i += 1;
            }
        }
        out
    }
}

/// 提取 <style>...</style> 全文。
fn extract_style_text(html: &str) -> String {
    let mut out = String::new();
    let mut i = 0;
    let lower = html.to_ascii_lowercase();
    while let Some(pos) = lower[i..].find("<style") {
        let start = i + pos;
        let gt = html[start..]
            .find('>')
            .map(|p| start + p + 1)
            .unwrap_or(start);
        if let Some(end_rel) = html[gt..].find("</style") {
            let end = gt + end_rel;
            out.push_str(&html[gt..end]);
            i = end + 7;
        } else {
            out.push_str(&html[gt..]);
            break;
        }
    }
    out
}

/// 从 CSS 文本提取全部 hex 颜色（6 位优先，3 位归一化）。
fn extract_hex_colors(css: &str) -> Vec<String> {
    let mut out = Vec::new();
    let bytes = css.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'#' && i + 3 < bytes.len() {
            let mut j = i + 1;
            while j < bytes.len() && bytes[j].is_ascii_hexdigit() {
                j += 1;
            }
            let len = j - i - 1;
            if len == 6 {
                out.push(css[i + 1..j].to_lowercase());
            } else if len == 3 {
                let s = css[i + 1..j].to_lowercase();
                let mut full = String::new();
                for ch in s.chars() {
                    full.push(ch);
                    full.push(ch);
                }
                out.push(full);
            }
            i = j;
        } else {
            i += 1;
        }
    }
    out
}

/// 主色：出现最多的非黑非白饱和色。
fn dominant_accent(hexes: &[String]) -> String {
    let mut best = UNKNOWN.to_string();
    let mut best_count = 0usize;
    for h in hexes {
        if is_neutral(h) {
            continue;
        }
        let c = count_hex(hexes, h);
        if c > best_count {
            best_count = c;
            best = format!("#{}", h.to_uppercase());
        }
    }
    best
}

/// 背景：最深（暗底）或最浅（亮底）的主面色。
fn dominant_bg(hexes: &[String]) -> String {
    // 找最常见的深色/浅色中性色
    let mut best = "#16161E".to_string();
    let mut best_score = 0usize;
    for h in hexes {
        if !is_neutral(h) {
            continue;
        }
        let c = count_hex(hexes, h);
        let score = c;
        if score > best_score {
            best_score = score;
            best = format!("#{}", h.to_uppercase());
        }
    }
    best
}

/// 正文色：与背景相反的中性色（背景深→浅字，背景浅→深字）。
fn dominant_text(hexes: &[String]) -> String {
    let bg = dominant_bg(hexes);
    if is_dark_hex(&bg.trim_start_matches('#').to_string()) {
        return "#E8E8E8".to_string();
    }
    "#1A1A1A".to_string()
}

fn count_hex(hexes: &[String], h: &str) -> usize {
    hexes.iter().filter(|x| x.as_str() == h).count()
}

/// 中性色（灰/白/黑低饱和）。
fn is_neutral(h: &str) -> bool {
    let (r, g, b) = hex_rgb(h);
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    max - min < 24 || (r > 235 && g > 235 && b > 235) || (r < 25 && g < 25 && b < 25)
}

fn is_dark_hex(h: &str) -> bool {
    let (r, g, b) = hex_rgb(h);
    (r as u32 * 299 + g as u32 * 587 + b as u32 * 114) / 1000 < 128
}

fn is_dark_bg(hex: &str) -> bool {
    let h = hex.trim_start_matches('#').to_lowercase();
    if h.len() != 6 {
        return false;
    }
    is_dark_hex(&h)
}

fn hex_rgb(h: &str) -> (u8, u8, u8) {
    let h = h.trim_start_matches('#').to_lowercase();
    if h.len() != 6 {
        return (128, 128, 128);
    }
    let r = u8::from_str_radix(&h[0..2], 16).unwrap_or(128);
    let g = u8::from_str_radix(&h[2..4], 16).unwrap_or(128);
    let b = u8::from_str_radix(&h[4..6], 16).unwrap_or(128);
    (r, g, b)
}

/// 深色倾向：CSS 里有深色背景变量/规则或大量深色 hex。
fn looks_dark(css: &str) -> bool {
    let hexes = extract_hex_colors(css);
    let dark_count = hexes.iter().filter(|h| is_dark_hex(h)).count();
    dark_count > 2 || css.contains("dark-mode") || css.contains("prefers-color-scheme: dark")
}

/// 第一个线性渐变。
fn first_gradient(css: &str) -> Option<String> {
    let lower = css.to_ascii_lowercase();
    let idx = lower.find("linear-gradient")?;
    let rest = &css[idx..];
    let paren = rest.find('(')?;
    let close = rest[paren..].find(')')?;
    Some(format!(
        "linear-gradient({}",
        &rest[paren + 1..paren + close]
    ))
}

fn first_gradient_inline(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let mut i = 0;
    while let Some(pos) = lower[i..].find("linear-gradient") {
        let idx = i + pos;
        let rest = &html[idx..];
        if let (Some(p), Some(c)) = (rest.find('('), rest.find(')')) {
            return Some(format!("linear-gradient({}", &rest[p + 1..p + c]));
        }
        i = idx + 15;
    }
    None
}

/// 布局猜测：根据 HTML 结构关键词。
fn guess_layout(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let mut hints = Vec::new();
    if lower.contains("sidebar") || lower.contains("side-bar") {
        hints.push("左侧侧边栏");
    }
    if lower.contains("navbar") || lower.contains("header") || lower.contains("topbar") {
        hints.push("顶部导航");
    }
    if lower.contains("card") {
        hints.push("卡片网格");
    }
    if lower.contains("grid") {
        hints.push("栅格布局");
    }
    if hints.is_empty() {
        DEFAULT_LAYOUT.to_string()
    } else {
        hints.join(" + ") + "，内容居中"
    }
}

/// 组装强约束注入块（agent.ts 会拼进 System Prompt）。
fn build_tokens_block(
    primary: &str,
    bg: &str,
    text: &str,
    gradient: &str,
    radius: &str,
    font: &str,
    size: &str,
    dark: bool,
    spacing: &str,
    layout: &str,
    source: &str,
) -> String {
    format!(
        "【UI 设计规范 · 复刻来源：{source} · 强制】\n\
         - 主色调：{primary}（强调按钮 / 标题 / 选中态一律用它）\n\
         - 背景：{bg}（深色模式：{dark}）\n\
         - 文字：{text}\n\
         - 强调渐变：{gradient}{gradient_suffix}\n\
         - 圆角：{radius}（卡片 / 按钮 / 输入框统一）\n\
         - 字体：{font}，正文 {size}\n\
         - 间距节奏：{spacing}\n\
         - 布局：{layout}\n\
         铁律：严格使用上述配色 / 圆角 / 字体 / 间距作为 UI 框架，禁止擅自改回默认白灰或系统丑字体；若与需求描述冲突，以本设计规范为准。",
        source = source,
        primary = primary,
        bg = bg,
        text = text,
        dark = dark,
        gradient = if gradient.is_empty() { "无（纯色为主）".to_string() } else { gradient.to_string() },
        gradient_suffix = if gradient.is_empty() { "" } else { "（按钮 / 装饰渐变霓虹）" },
        radius = radius,
        font = font,
        size = size,
        spacing = spacing,
        layout = layout,
    )
}

// ==================== 截图路径：复用主脑模型（vision）发 image_url ====================

async fn extract_from_image(path: &str) -> UiStyleOutcome {
    let p = Path::new(path);
    let data = match std::fs::read(p) {
        Ok(d) => d,
        Err(e) => return err(&format!("读取截图失败：{e}（请先选择图片）")),
    };
    if data.len() > 12 * 1024 * 1024 {
        return err("截图过大（>12MiB），请压缩后重试");
    }
    let mime = guess_image_mime(p);
    let b64 = base64::engine::general_purpose::STANDARD.encode(&data);
    let data_url = format!("data:{mime};base64,{b64}");

    // 复用主脑配置（active provider）
    let mut cfg = crate::brain::load_config();
    crate::brain::apply_active_provider(&mut cfg);
    let base = cfg.base_url.trim().to_string();
    if base.is_empty() {
        return err("主脑未配置模型网关，无法识别截图；请先接入视觉模型，或改用「网址」方式");
    }
    let endpoint = format!("{}/chat/completions", base.trim_end_matches('/'));
    let model = if cfg.model.trim().is_empty() {
        "auto".to_string()
    } else {
        cfg.model.clone()
    };

    let body = serde_json::json!({
        "model": model,
        "messages": [
            { "role": "system", "content": "你只输出严格 JSON 设计令牌，绝不输出其他文字。" },
            { "role": "user", "content": [
                { "type": "text", "text": VISION_PROMPT },
                { "type": "image_url", "image_url": { "url": data_url } }
            ]}
        ],
        "temperature": 0.1,
        "max_tokens": 800,
        "stream": false,
    });

    let host = host_of(&endpoint);
    let direct = is_direct_host(&host);
    let mut builder = reqwest::Client::builder().timeout(std::time::Duration::from_millis(
        cfg.timeout_ms.clamp(10_000, 120_000),
    ));
    if direct {
        builder = builder.no_proxy();
    }
    let client = match builder.build() {
        Ok(c) => c,
        Err(e) => return err(&format!("HTTP 客户端初始化失败：{e}")),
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
            diag(&format!("vision POST {endpoint} -> {e}"));
            return err("截图识别请求失败：模型可能未接入或网络不可达（可改用「网址」方式提取）");
        }
    };
    let status = resp.status();
    let raw = match resp.text().await {
        Ok(t) => t,
        Err(e) => return err(&format!("读取模型响应失败：{e}")),
    };
    diag(&format!(
        "vision POST {endpoint} -> HTTP {} ({} B)",
        status.as_u16(),
        raw.len()
    ));
    if !status.is_success() {
        return err(&format!(
            "模型返回 HTTP {}：当前模型可能不支持识图（vision），请接入视觉模型或改用网址",
            status.as_u16()
        ));
    }

    let content = extract_message_content(&raw);
    if content.trim().is_empty() {
        return err("模型未返回可解析的设计令牌内容");
    }
    match parse_vision_json(&content) {
        Some((tokens, pretty)) => ok(tokens, pretty, "截图（vision 模型）"),
        None => err("模型返回内容无法解析为设计令牌 JSON；请接入更强大的视觉模型重试"),
    }
}

fn guess_image_mime(p: &Path) -> &'static str {
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        _ => "image/png",
    }
}

fn host_of(url: &str) -> String {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    let host = authority.split(':').next().unwrap_or(authority);
    host.trim_matches(['[', ']']).to_lowercase()
}

fn is_direct_host(host: &str) -> bool {
    if host.is_empty() {
        return false;
    }
    if host == "localhost" || host == "::1" || host.starts_with("127.") {
        return true;
    }
    host.ends_with(".cn")
        || [
            "bigmodel.cn",
            "deepseek.com",
            "siliconflow.cn",
            "zhipuai.cn",
            "moonshot.cn",
            "volcengine.com",
        ]
        .iter()
        .any(|d| host == *d || host.ends_with(&format!(".{d}")))
}

/// 从 OpenAI 兼容响应提取 choices[0].message.content（兼容字符串或数组）。
fn extract_message_content(raw: &str) -> String {
    let v: serde_json::Value = serde_json::from_str(raw).unwrap_or(Value::Null);
    let content = v
        .get("choices")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("content"));
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|x| x.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

/// 解析视觉模型返回的 JSON 设计令牌（容错：剥离 markdown 代码块 / 前后缀）。
fn parse_vision_json(content: &str) -> Option<(UiStyleTokens, String)> {
    let cleaned = strip_code_fence(content);
    let v: Value = serde_json::from_str(cleaned.trim()).ok()?;
    let get = |k: &str| -> Option<String> {
        v.get(k)
            .and_then(|x| x.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    let primary = get("primaryColor")
        .or_else(|| get("primary"))
        .unwrap_or_else(|| UNKNOWN.to_string());
    let bg = get("bgColor")
        .or_else(|| get("background"))
        .unwrap_or_else(|| "#16161E".to_string());
    let text = get("textColor")
        .or_else(|| get("text"))
        .unwrap_or_else(|| "#E8E8E8".to_string());
    let gradient = get("accentGradient").unwrap_or_default();
    let radius = get("borderRadius")
        .or_else(|| get("radius"))
        .unwrap_or_else(|| DEFAULT_RADIUS.to_string());
    let font = get("fontFamily").unwrap_or_else(|| DEFAULT_FONT.to_string());
    let size = get("fontSize").unwrap_or_else(|| DEFAULT_FONT_SIZE.to_string());
    let dark = v
        .get("darkMode")
        .and_then(|x| x.as_bool())
        .unwrap_or_else(|| is_dark_bg(&bg));
    let spacing = get("spacing").unwrap_or_else(|| DEFAULT_SPACING.to_string());
    let layout = get("layoutHint").unwrap_or_else(|| DEFAULT_LAYOUT.to_string());

    let summary = format!(
        "主色 {primary} · 背景 {bg} · {} · 圆角 {radius} · 字体 {font} {size}",
        if dark { "深色" } else { "浅色" }
    );
    let tokens_block = build_tokens_block(
        &primary,
        &bg,
        &text,
        &gradient,
        &radius,
        &font,
        &size,
        dark,
        &spacing,
        &layout,
        "截图（视觉模型）",
    );
    let pretty = serde_json::to_string_pretty(&v).unwrap_or_else(|_| content.to_string());

    Some((
        UiStyleTokens {
            primary_color: primary,
            bg_color: bg,
            text_color: text,
            accent_gradient: gradient,
            border_radius: radius,
            font_family: font,
            font_size: size,
            dark_mode: dark,
            spacing,
            layout_hint: layout,
            summary,
            tokens_block,
        },
        pretty,
    ))
}

/// 剥离 markdown 代码块围栏（```json ... ```），并跳过开头语言标识。
fn strip_code_fence(s: &str) -> &str {
    let t = s.trim();
    if t.starts_with("```") {
        let body = &t[3..];
        // 跳过语言标识（如 json / js），仅保留真正的 JSON 体
        let body = if let Some(nl) = body.find('\n') {
            &body[nl + 1..]
        } else {
            body
        };
        if let Some(end) = body.rfind("```") {
            return body[..end].trim();
        }
    }
    t
}

// ==================== 单测 ====================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn css_vars_parsed() {
        let html = r#"<style>:root{--primary-color:#3B82F6;--bg:#0F172A;--border-radius:12px;--font-size:15px}</style>"#;
        let (t, _) = extract_from_html(html, "test");
        assert_eq!(t.primary_color, "#3B82F6");
        assert_eq!(t.bg_color, "#0F172A");
        assert_eq!(t.border_radius, "12px");
        assert!(t.dark_mode, "深色背景应判定 dark");
        assert!(t.tokens_block.contains("UI 设计规范"));
    }

    #[test]
    fn hex_fallback_when_no_vars() {
        let html =
            r#"<style>.btn{background:#7C3AED;color:white}.card{border-radius:16px}</style>"#;
        let (t, _) = extract_from_html(html, "test");
        assert_eq!(t.primary_color, "#7C3AED");
        assert!(!t.bg_color.is_empty());
    }

    #[test]
    fn no_duplicate_radius_default() {
        let html = "<style>.a{--radius:6px}</style>";
        let (t, _) = extract_from_html(html, "test");
        assert_eq!(t.border_radius, "6px");
    }

    #[test]
    fn vision_json_parsed_with_fence() {
        let content = "```json\n{\"primaryColor\":\"#22C55E\",\"bgColor\":\"#0B0F14\",\"borderRadius\":\"10px\",\"darkMode\":true,\"accentGradient\":\"linear-gradient(135deg,#22C55E,#3B82F6)\"}\n```";
        let (t, _) = parse_vision_json(content).expect("应解析成功");
        assert_eq!(t.primary_color, "#22C55E");
        assert!(t.dark_mode);
        assert!(t.accent_gradient.contains("linear-gradient"));
    }

    #[test]
    fn invalid_vision_json_rejected() {
        assert!(parse_vision_json("这不是 JSON").is_none());
    }

    #[test]
    fn tokens_block_contains_constraints() {
        let b = build_tokens_block(
            "#F59E0B",
            "#111",
            "#EEE",
            "",
            "10px",
            "Segoe UI",
            "14px",
            true,
            "12px",
            "卡片网格",
            "http://x",
        );
        assert!(b.contains("#F59E0B"));
        assert!(b.contains("强制"));
        assert!(b.contains("禁止"));
    }

    /// 实测：真实网址拉取 + 提取（需网络，手动跑：cargo test --lib -- --ignored ui_cloner_live）
    #[test]
    #[ignore = "requires-net: 真实网址拉取（需网络）"]
    fn ui_cloner_live_url_fetch() {
        let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
        let out = rt.block_on(extract_from_url("https://www.tailwindcss.com"));
        if out.ok {
            let t = out.tokens.expect("ok 时应带 tokens");
            eprintln!("[live] {} -> {}", out.source, t.summary);
            eprintln!("[live] raw:\n{}", out.raw);
        } else {
            eprintln!("[live] FAILED: {}", out.message);
        }
        // 网络环境不确定，不硬断言 ok；只保证不会 panic 且带诊断输出
        assert!(true);
    }
}
