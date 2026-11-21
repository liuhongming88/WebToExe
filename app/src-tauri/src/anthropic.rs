//! Anthropic Messages 协议适配层（极客保险箱 · 私有通道无损接入）。
//!
//! 平台内部（brain / gateway）全部以 OpenAI Chat Completions 形态收发，
//! 用户若把自定义模型源选为 `apiKind: "anthropic"`（例如本地 free-claude-code），
//! 由本模块在进出口做双向翻译：
//! - 请求：OpenAI body → Anthropic body（system 抽取、tool_calls ↔ tool_use、
//!   tools schema 转换、max_tokens 必填、剥离 OpenAI 专有字段）；
//! - 端点：Base URL 归一为 `{base}/v1/messages`；
//! - 响应：Anthropic JSON → OpenAI chat.completion；
//! - 流式：Anthropic SSE 事件 → OpenAI `data:` 帧（含 `[DONE]`）。
//!
//! 鉴权差异由调用方处理：Anthropic 用 `x-api-key` + `anthropic-version`，
//! OpenAI 用 `Authorization: Bearer`。

use serde_json::{json, Map, Value};

/// Anthropic API 版本头（Messages API 稳定版本）。
pub const ANTHROPIC_VERSION: &str = "2023-06-01";

/// 协议标识是否 Anthropic 系（接受 anthropic / claude 两种写法）。
pub fn is_anthropic(kind: &str) -> bool {
    matches!(
        kind.trim().to_ascii_lowercase().as_str(),
        "anthropic" | "claude"
    )
}

/// 归一化成两个稳定取值：`anthropic` / `openai`。
pub fn normalize_kind(kind: &str) -> String {
    if is_anthropic(kind) {
        "anthropic".to_string()
    } else {
        "openai".to_string()
    }
}

/// 配置未显式声明协议时，按端点特征推断（含 anthropic 或 messages 端点 → anthropic）。
pub fn infer_kind_from_endpoint(endpoint: &str) -> String {
    let low = endpoint.trim().to_ascii_lowercase();
    if low.contains("anthropic")
        || low.ends_with("/v1/messages")
        || low.ends_with("/messages")
    {
        "anthropic".to_string()
    } else {
        "openai".to_string()
    }
}

/// Base URL → Anthropic messages 端点。
///
/// 兼容用户误粘贴的 `/chat/completions`、`/v1/messages`、`/messages`：
/// - `http://127.0.0.1:8080`          → `http://127.0.0.1:8080/v1/messages`
/// - `http://127.0.0.1:8080/v1`       → `http://127.0.0.1:8080/v1/messages`
/// - `http://127.0.0.1:8080/v1/messages` → 原样
/// - `https://api.anthropic.com/v1/chat/completions` → `https://api.anthropic.com/v1/messages`
pub fn messages_endpoint(base: &str) -> String {
    let mut b = base.trim().trim_end_matches('/').to_string();
    for suffix in ["/chat/completions", "/v1/messages", "/messages"] {
        if let Some(prefix) = b.strip_suffix(suffix) {
            b = prefix.trim_end_matches('/').to_string();
            break;
        }
    }
    if b.ends_with("/v1") {
        format!("{b}/messages")
    } else {
        format!("{b}/v1/messages")
    }
}

/// 文本内容归一：字符串直接取，内容分片数组拼接 text。
fn content_to_text(content: Option<&Value>) -> Option<String> {
    match content? {
        Value::String(s) => Some(s.clone()),
        Value::Null => None,
        Value::Array(parts) => {
            let mut out = String::new();
            for p in parts {
                if let Some(t) = p.get("text").and_then(|v| v.as_str()) {
                    out.push_str(t);
                } else if let Some(t) = p.get("content").and_then(|v| v.as_str()) {
                    out.push_str(t);
                }
            }
            Some(out)
        }
        other => Some(other.to_string()),
    }
}

/// 用户消息内容 → Anthropic content blocks（支持 OpenAI 的 image_url 分片）。
fn convert_user_content(content: Option<&Value>) -> Value {
    match content {
        Some(Value::String(s)) => json!(s),
        Some(Value::Array(parts)) => {
            let mut blocks: Vec<Value> = Vec::new();
            for p in parts {
                match p.get("type").and_then(|t| t.as_str()) {
                    Some("text") => {
                        if let Some(t) = p.get("text").and_then(|v| v.as_str()) {
                            blocks.push(json!({"type": "text", "text": t}));
                        }
                    }
                    Some("image_url") => {
                        let url = p
                            .get("image_url")
                            .and_then(|i| i.get("url"))
                            .and_then(|u| u.as_str())
                            .unwrap_or("");
                        if let Some(source) = image_source(url) {
                            blocks.push(json!({"type": "image", "source": source}));
                        }
                    }
                    _ => {
                        if let Some(t) = p.get("text").and_then(|v| v.as_str()) {
                            blocks.push(json!({"type": "text", "text": t}));
                        }
                    }
                }
            }
            if blocks.is_empty() {
                json!("")
            } else {
                json!(blocks)
            }
        }
        Some(Value::Null) | None => json!(""),
        Some(other) => json!(other.to_string()),
    }
}

/// data URL → base64 source；http(s) URL → url source。
fn image_source(url: &str) -> Option<Value> {
    if let Some(rest) = url.strip_prefix("data:") {
        let (meta, data) = rest.split_once(',')?;
        let media_type = meta
            .split(';')
            .next()
            .filter(|m| !m.is_empty())
            .unwrap_or("image/png");
        return Some(json!({
            "type": "base64",
            "media_type": media_type,
            "data": data,
        }));
    }
    if url.starts_with("http://") || url.starts_with("https://") {
        return Some(json!({"type": "url", "url": url}));
    }
    None
}

/// OpenAI Chat Completions body → Anthropic Messages body。
///
/// 转换要点：
/// - `system` 消息抽取到顶层 `system` 字符串（多条以空行连接）；
/// - assistant 的 `tool_calls` → `tool_use` 块，`tool` 消息 → `tool_result` 块；
/// - `tools` 的 `function.parameters` → `input_schema`；
/// - `max_tokens` 必填（缺失用兜底值）；
/// - 丢弃 `stage` / `tool_choice: none` 等 OpenAI 专有或 Anthropic 不识别字段。
pub fn to_anthropic_body(openai: &Value, default_max_tokens: u32) -> Value {
    let mut system_parts: Vec<String> = Vec::new();
    let mut messages: Vec<Value> = Vec::new();

    let src = openai
        .get("messages")
        .and_then(|m| m.as_array())
        .cloned()
        .unwrap_or_default();
    for m in &src {
        let role = m.get("role").and_then(|r| r.as_str()).unwrap_or("user");
        match role {
            "system" | "developer" => {
                if let Some(t) = content_to_text(m.get("content")) {
                    if !t.trim().is_empty() {
                        system_parts.push(t);
                    }
                }
            }
            "tool" => {
                let tool_id = m
                    .get("tool_call_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let text = content_to_text(m.get("content")).unwrap_or_default();
                messages.push(json!({
                    "role": "user",
                    "content": [{
                        "type": "tool_result",
                        "tool_use_id": tool_id,
                        "content": text,
                    }],
                }));
            }
            "assistant" => {
                let mut blocks: Vec<Value> = Vec::new();
                if let Some(t) = content_to_text(m.get("content")) {
                    if !t.is_empty() {
                        blocks.push(json!({"type": "text", "text": t}));
                    }
                }
                if let Some(calls) = m.get("tool_calls").and_then(|v| v.as_array()) {
                    for c in calls {
                        let id = c.get("id").and_then(|v| v.as_str()).unwrap_or("");
                        let f = c.get("function");
                        let name = f
                            .and_then(|f| f.get("name"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let args = f
                            .and_then(|f| f.get("arguments"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("{}");
                        let input: Value =
                            serde_json::from_str(args).unwrap_or_else(|_| json!({}));
                        blocks.push(json!({
                            "type": "tool_use",
                            "id": id,
                            "name": name,
                            "input": input,
                        }));
                    }
                }
                if blocks.is_empty() {
                    // Anthropic 不接受空 content 的 assistant 消息，直接跳过
                    continue;
                }
                messages.push(json!({"role": "assistant", "content": blocks}));
            }
            _ => {
                messages.push(json!({
                    "role": "user",
                    "content": convert_user_content(m.get("content")),
                }));
            }
        }
    }

    let mut body = Map::new();
    body.insert(
        "model".into(),
        openai.get("model").cloned().unwrap_or(json!("")),
    );
    let max_tokens = openai
        .get("max_tokens")
        .and_then(|v| v.as_u64())
        .filter(|v| *v > 0)
        .unwrap_or(default_max_tokens as u64);
    body.insert("max_tokens".into(), json!(max_tokens));
    body.insert("messages".into(), json!(messages));
    if !system_parts.is_empty() {
        body.insert("system".into(), json!(system_parts.join("\n\n")));
    }
    if let Some(t) = openai.get("temperature") {
        if t.is_number() {
            body.insert("temperature".into(), t.clone());
        }
    }
    if let Some(s) = openai.get("stream").and_then(|v| v.as_bool()) {
        body.insert("stream".into(), json!(s));
    }
    if let Some(tools) = openai.get("tools").and_then(|v| v.as_array()) {
        let converted: Vec<Value> = tools
            .iter()
            .filter_map(|t| {
                let f = t.get("function")?;
                let name = f.get("name").and_then(|v| v.as_str())?.to_string();
                let mut o = Map::new();
                o.insert("name".into(), json!(name));
                if let Some(d) = f.get("description").and_then(|v| v.as_str()) {
                    o.insert("description".into(), json!(d));
                }
                o.insert(
                    "input_schema".into(),
                    f.get("parameters")
                        .cloned()
                        .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
                );
                Some(Value::Object(o))
            })
            .collect();
        if !converted.is_empty() {
            body.insert("tools".into(), json!(converted));
        }
    }
    if let Some(tc) = openai.get("tool_choice") {
        let mapped = match tc {
            Value::String(s) if s == "auto" => Some(json!({"type": "auto"})),
            Value::String(s) if s == "required" => Some(json!({"type": "any"})),
            Value::Object(o) => o
                .get("function")
                .and_then(|f| f.get("name"))
                .and_then(|v| v.as_str())
                .map(|n| json!({"type": "tool", "name": n})),
            _ => None,
        };
        if let Some(m) = mapped {
            body.insert("tool_choice".into(), m);
        }
    }
    Value::Object(body)
}

/// Anthropic Messages 响应 → OpenAI chat.completion。
pub fn from_anthropic_response(v: &Value, fallback_model: &str) -> Value {
    let id = v.get("id").and_then(|x| x.as_str()).unwrap_or("anthropic");
    let model = v
        .get("model")
        .and_then(|x| x.as_str())
        .unwrap_or(fallback_model);
    let mut text = String::new();
    let mut tool_calls: Vec<Value> = Vec::new();
    for block in v
        .get("content")
        .and_then(|c| c.as_array())
        .cloned()
        .unwrap_or_default()
    {
        match block.get("type").and_then(|t| t.as_str()) {
            Some("text") => {
                if let Some(t) = block.get("text").and_then(|x| x.as_str()) {
                    text.push_str(t);
                }
            }
            Some("tool_use") => {
                let tool_id = block.get("id").and_then(|x| x.as_str()).unwrap_or("");
                let name = block.get("name").and_then(|x| x.as_str()).unwrap_or("");
                let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
                tool_calls.push(json!({
                    "id": tool_id,
                    "type": "function",
                    "function": {
                        "name": name,
                        "arguments": serde_json::to_string(&input).unwrap_or_else(|_| "{}".into()),
                    },
                }));
            }
            _ => {}
        }
    }
    let finish_reason = match v.get("stop_reason").and_then(|s| s.as_str()) {
        Some("tool_use") => "tool_calls",
        Some("max_tokens") => "length",
        _ => "stop",
    };
    let mut message = json!({"role": "assistant", "content": text});
    if !tool_calls.is_empty() {
        if text.is_empty() {
            message["content"] = Value::Null;
        }
        message["tool_calls"] = json!(tool_calls);
    }
    let usage = v.get("usage").cloned().unwrap_or_else(|| json!({}));
    json!({
        "id": id,
        "object": "chat.completion",
        "created": 0,
        "model": model,
        "choices": [{
            "index": 0,
            "message": message,
            "finish_reason": finish_reason,
        }],
        "usage": {
            "prompt_tokens": usage.get("input_tokens").and_then(|x| x.as_u64()).unwrap_or(0),
            "completion_tokens": usage.get("output_tokens").and_then(|x| x.as_u64()).unwrap_or(0),
            "total_tokens": usage.get("input_tokens").and_then(|x| x.as_u64()).unwrap_or(0)
                + usage.get("output_tokens").and_then(|x| x.as_u64()).unwrap_or(0),
        },
    })
}

/// 从一行 SSE（`data: {...}`）里取 Anthropic 文本增量（brain 流式只关心正文）。
pub fn sse_text_delta(line: &str) -> Option<String> {
    let data = line.trim_start().strip_prefix("data:")?.trim();
    if data.is_empty() || data == "[DONE]" {
        return None;
    }
    let v: Value = serde_json::from_str(data).ok()?;
    if v.get("type").and_then(|t| t.as_str()) != Some("content_block_delta") {
        return None;
    }
    let delta = v.get("delta")?;
    if delta.get("type").and_then(|t| t.as_str()) != Some("text_delta") {
        return None;
    }
    delta
        .get("text")
        .and_then(|t| t.as_str())
        .map(|s| s.to_string())
}

/// Anthropic SSE → OpenAI SSE 翻译器（网关透传用，保持流式且工具调用不丢）。
#[derive(Default)]
pub struct SseTranslator {
    /// content_block index → tool_calls 下标
    tool_index: std::collections::HashMap<u64, u64>,
    next_tool: u64,
    done: bool,
    /// message_start 里的 input_tokens（Anthropic 只在开头发一次）
    input_tokens: u64,
}

/// 从 Anthropic SSE 行里取用量：`message_start` 带 `message.usage.input_tokens`，
/// `message_delta` 带 `usage.output_tokens`（累计值）。两处都可能是 0，返回 None 表示这行没用量。
pub fn sse_usage(line: &str) -> Option<(u64, u64)> {
    let data = line.trim().strip_prefix("data:")?.trim();
    if data.is_empty() {
        return None;
    }
    let v: Value = serde_json::from_str(data).ok()?;
    let usage = v
        .get("usage")
        .or_else(|| v.get("message").and_then(|m| m.get("usage")))?;
    let input = usage.get("input_tokens").and_then(|x| x.as_u64()).unwrap_or(0);
    let output = usage.get("output_tokens").and_then(|x| x.as_u64()).unwrap_or(0);
    if input == 0 && output == 0 {
        return None;
    }
    Some((input, output))
}

/// OpenAI 形状的用量帧（`choices` 空增量 + `usage`），让下游按既有逻辑取数。
fn usage_frame(input: u64, output: u64) -> String {
    frame(&json!({
        "choices": [{"index": 0, "delta": {}, "finish_reason": Value::Null}],
        "usage": {
            "prompt_tokens": input,
            "completion_tokens": output,
            "total_tokens": input + output,
        },
    }))
}

impl SseTranslator {
    pub fn new() -> Self {
        Self::default()
    }

    /// 是否已经输出过 `[DONE]`。
    pub fn is_done(&self) -> bool {
        self.done
    }

    /// 输入一条 Anthropic SSE 事件 JSON，输出 0..n 条 OpenAI SSE 帧。
    pub fn translate(&mut self, ev: &Value) -> Vec<String> {
        let mut out = Vec::new();
        let ty = ev.get("type").and_then(|t| t.as_str()).unwrap_or("");
        match ty {
            "message_start" => {
                // 只用它的 input_tokens：Anthropic 的提示词用量只在这里出现一次
                if let Some(n) = ev
                    .get("message")
                    .and_then(|m| m.get("usage"))
                    .and_then(|u| u.get("input_tokens"))
                    .and_then(|x| x.as_u64())
                {
                    self.input_tokens = n;
                }
            }
            "content_block_start" => {
                let idx = ev.get("index").and_then(|x| x.as_u64()).unwrap_or(0);
                let block = ev.get("content_block").cloned().unwrap_or_else(|| json!({}));
                match block.get("type").and_then(|t| t.as_str()) {
                    Some("tool_use") => {
                        let slot = self.next_tool;
                        self.next_tool += 1;
                        self.tool_index.insert(idx, slot);
                        let id = block.get("id").and_then(|x| x.as_str()).unwrap_or("");
                        let name = block.get("name").and_then(|x| x.as_str()).unwrap_or("");
                        out.push(frame(&json!({
                            "choices": [{
                                "index": 0,
                                "delta": {"tool_calls": [{
                                    "index": slot,
                                    "id": id,
                                    "type": "function",
                                    "function": {"name": name, "arguments": ""},
                                }]},
                                "finish_reason": Value::Null,
                            }],
                        })));
                    }
                    Some("text") => {
                        if let Some(t) = block.get("text").and_then(|x| x.as_str()) {
                            if !t.is_empty() {
                                out.push(text_frame(t));
                            }
                        }
                    }
                    _ => {}
                }
            }
            "content_block_delta" => {
                let idx = ev.get("index").and_then(|x| x.as_u64()).unwrap_or(0);
                let delta = ev.get("delta").cloned().unwrap_or_else(|| json!({}));
                match delta.get("type").and_then(|t| t.as_str()) {
                    Some("text_delta") => {
                        if let Some(t) = delta.get("text").and_then(|x| x.as_str()) {
                            if !t.is_empty() {
                                out.push(text_frame(t));
                            }
                        }
                    }
                    Some("input_json_delta") => {
                        if let Some(partial) =
                            delta.get("partial_json").and_then(|x| x.as_str())
                        {
                            let slot = self.tool_index.get(&idx).copied().unwrap_or(0);
                            out.push(frame(&json!({
                                "choices": [{
                                    "index": 0,
                                    "delta": {"tool_calls": [{
                                        "index": slot,
                                        "function": {"arguments": partial},
                                    }]},
                                    "finish_reason": Value::Null,
                                }],
                            })));
                        }
                    }
                    _ => {}
                }
            }
            "message_delta" => {
                let reason = ev
                    .get("delta")
                    .and_then(|d| d.get("stop_reason"))
                    .and_then(|s| s.as_str());
                if let Some(reason) = reason {
                    let finish = match reason {
                        "tool_use" => "tool_calls",
                        "max_tokens" => "length",
                        _ => "stop",
                    };
                    out.push(frame(&json!({
                        "choices": [{
                            "index": 0,
                            "delta": {},
                            "finish_reason": finish,
                        }],
                    })));
                }
                // 用量：Anthropic 把 output_tokens（累计）放在 message_delta.usage。
                // 这里挤一帧 OpenAI 形状的 usage，否则 L6 记账在 Claude 通道上永远拿不到数。
                if let Some(u) = ev.get("usage") {
                    let output = u.get("output_tokens").and_then(|x| x.as_u64()).unwrap_or(0);
                    if output > 0 || self.input_tokens > 0 {
                        out.push(usage_frame(self.input_tokens, output));
                    }
                }
            }
            "message_stop" => {
                self.done = true;
                out.push("data: [DONE]\n\n".to_string());
            }
            "error" => {
                let msg = ev
                    .get("error")
                    .cloned()
                    .unwrap_or_else(|| json!({"message": "上游返回错误"}));
                out.push(frame(&json!({"error": msg})));
            }
            _ => {}
        }
        out
    }
}

fn frame(v: &Value) -> String {
    format!("data: {v}\n\n")
}

fn text_frame(t: &str) -> String {
    frame(&json!({
        "choices": [{
            "index": 0,
            "delta": {"content": t},
            "finish_reason": Value::Null,
        }],
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_normalization() {
        assert_eq!(
            messages_endpoint("http://127.0.0.1:8080"),
            "http://127.0.0.1:8080/v1/messages"
        );
        assert_eq!(
            messages_endpoint("http://127.0.0.1:8080/v1"),
            "http://127.0.0.1:8080/v1/messages"
        );
        assert_eq!(
            messages_endpoint("http://127.0.0.1:8080/v1/messages/"),
            "http://127.0.0.1:8080/v1/messages"
        );
        assert_eq!(
            messages_endpoint("https://api.anthropic.com/v1/chat/completions"),
            "https://api.anthropic.com/v1/messages"
        );
    }

    #[test]
    fn kind_detection_and_inference() {
        assert!(is_anthropic("anthropic"));
        assert!(is_anthropic(" Claude "));
        assert!(!is_anthropic("openai"));
        assert_eq!(normalize_kind("Claude"), "anthropic");
        assert_eq!(infer_kind_from_endpoint("http://127.0.0.1:8080/v1/messages"), "anthropic");
        assert_eq!(infer_kind_from_endpoint("https://api.anthropic.com/v1"), "anthropic");
        assert_eq!(infer_kind_from_endpoint("https://api.deepseek.com/v1/chat/completions"), "openai");
    }

    #[test]
    fn body_conversion_system_tools_and_results() {
        let openai = json!({
            "model": "claude-3-5-sonnet-20241022",
            "messages": [
                {"role": "system", "content": "你是助手"},
                {"role": "user", "content": "读文件"},
                {"role": "assistant", "content": null, "tool_calls": [{
                    "id": "call_1", "type": "function",
                    "function": {"name": "read_file", "arguments": "{\"path\":\"a.txt\"}"}
                }]},
                {"role": "tool", "tool_call_id": "call_1", "content": "hello"},
            ],
            "tools": [{
                "type": "function",
                "function": {"name": "read_file", "description": "读取", "parameters": {"type": "object", "properties": {"path": {"type": "string"}}}}
            }],
            "tool_choice": "auto",
            "max_tokens": 1024,
            "stream": true,
            "stage": "module",
        });
        let body = to_anthropic_body(&openai, 8192);
        assert_eq!(body["system"], "你是助手");
        assert_eq!(body["max_tokens"], 1024);
        assert_eq!(body["stream"], true);
        assert!(body.get("stage").is_none(), "OpenAI 专有字段必须剥离");
        let msgs = body["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 3, "system 已抽到顶层，不应留在 messages");
        assert_eq!(msgs[1]["content"][0]["type"], "tool_use");
        assert_eq!(msgs[1]["content"][0]["input"]["path"], "a.txt");
        assert_eq!(msgs[2]["content"][0]["type"], "tool_result");
        assert_eq!(msgs[2]["content"][0]["tool_use_id"], "call_1");
        assert_eq!(body["tools"][0]["name"], "read_file");
        assert_eq!(body["tools"][0]["input_schema"]["type"], "object");
        assert_eq!(body["tool_choice"], json!({"type": "auto"}));
    }

    #[test]
    fn body_requires_max_tokens() {
        let openai = json!({
            "model": "claude",
            "messages": [{"role": "user", "content": "hi"}],
        });
        let body = to_anthropic_body(&openai, 4096);
        assert_eq!(body["max_tokens"], 4096);
    }

    #[test]
    fn response_mapping_text_and_tool_use() {
        let resp = json!({
            "id": "msg_1", "model": "claude-3-5-sonnet-20241022",
            "content": [
                {"type": "text", "text": "我先读取文件"},
                {"type": "tool_use", "id": "toolu_1", "name": "read_file", "input": {"path": "a.txt"}},
            ],
            "stop_reason": "tool_use",
            "usage": {"input_tokens": 12, "output_tokens": 34},
        });
        let out = from_anthropic_response(&resp, "fallback");
        assert_eq!(out["choices"][0]["message"]["content"], "我先读取文件");
        assert_eq!(out["choices"][0]["finish_reason"], "tool_calls");
        let calls = out["choices"][0]["message"]["tool_calls"].as_array().unwrap();
        assert_eq!(calls[0]["function"]["name"], "read_file");
        assert_eq!(calls[0]["id"], "toolu_1");
        assert_eq!(out["usage"]["total_tokens"], 46);
    }

    #[test]
    fn sse_translation_emits_openai_frames() {
        let mut t = SseTranslator::new();
        let start = json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}});
        assert!(t.translate(&start).is_empty());

        let delta = json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "你好"}});
        let frames = t.translate(&delta);
        assert_eq!(frames.len(), 1);
        assert!(frames[0].contains("\"content\":\"你好\""));

        let tool_start = json!({"type": "content_block_start", "index": 1, "content_block": {"type": "tool_use", "id": "toolu_1", "name": "read_file", "input": {}}});
        let frames = t.translate(&tool_start);
        assert!(frames[0].contains("\"name\":\"read_file\""));

        let arg = json!({"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": "{\"path\":"}});
        let frames = t.translate(&arg);
        assert!(frames[0].contains("\"arguments\":\"{\\\"path\\\":\""));

        let stop = json!({"type": "message_stop"});
        let frames = t.translate(&stop);
        assert_eq!(frames[0], "data: [DONE]\n\n");
        assert!(t.is_done());
    }

    #[test]
    fn sse_usage_reads_both_message_start_and_delta() {
        // 真实 Anthropic 形状：input 只在 message_start，output 在 message_delta
        let start = "data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"usage\":{\"input_tokens\":123,\"output_tokens\":1}}}";
        assert_eq!(sse_usage(start), Some((123, 1)));
        let delta = "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":456}}";
        assert_eq!(sse_usage(delta), Some((0, 456)));
        // 没有用量的行不能瞎猜
        assert_eq!(sse_usage("data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"x\"}}"), None);
        assert_eq!(sse_usage("event: ping"), None);
        assert_eq!(sse_usage("data: {\"usage\":{}}"), None);
    }

    #[test]
    fn translator_emits_usage_frame_so_ledger_can_count() {
        let mut t = SseTranslator::new();
        let start = json!({"type": "message_start", "message": {"usage": {"input_tokens": 100, "output_tokens": 0}}});
        assert!(t.translate(&start).is_empty(), "开场只记 input，不该多吐帧");
        let delta = json!({
            "type": "message_delta",
            "delta": {"stop_reason": "end_turn"},
            "usage": {"output_tokens": 50}
        });
        let frames = t.translate(&delta);
        assert_eq!(frames.len(), 2, "一帧 finish_reason + 一帧 usage：{frames:?}");
        assert!(frames[0].contains("\"finish_reason\":\"stop\""));
        assert!(frames[1].contains("\"prompt_tokens\":100"), "{}", frames[1]);
        assert!(frames[1].contains("\"completion_tokens\":50"), "{}", frames[1]);
        assert!(frames[1].contains("\"total_tokens\":150"), "{}", frames[1]);
        // 仍以 [DONE] 收尾（不能因为加了 usage 帧就少发 DONE）
        let stop = json!({"type": "message_stop"});
        assert_eq!(t.translate(&stop)[0], "data: [DONE]\n\n");
    }

    #[test]
    fn sse_text_delta_reads_only_text_events() {
        assert_eq!(
            sse_text_delta("data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"abc\"}}"),
            Some("abc".to_string())
        );
        assert_eq!(sse_text_delta("data: {\"type\":\"message_stop\"}"), None);
        assert_eq!(sse_text_delta("event: ping"), None);
    }
}
