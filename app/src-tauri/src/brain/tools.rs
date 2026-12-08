//! 工具调用循环：function calling 的流式解析、工具结果回灌与多轮编排。
//!
//! 从 `brain.rs` 拆出，保持 `crate::brain::*` 的公开 API 不变（由 `pub use tools::*;` 桥接）。

use super::*;

/// P1 函数调用：单个 tool_call（OpenAI 兼容结构）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCallOut {
    pub id: String,
    pub name: String,
    /// 模型给出的 JSON 字符串（前端解析后交给工具注册表）
    pub arguments: String,
}

/// P1 函数调用轮次结果：模型要么给文本，要么给要执行的工具调用。
#[derive(Debug, Clone, Serialize, Default)]
pub struct ToolChatOutcome {
    pub ok: bool,
    pub content: String,
    pub tool_calls: Vec<ToolCallOut>,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// P1 带工具的副脑对话（OpenAI function calling）：
/// 后端只做「请求 + 透传」，不执行任何工具；工具执行与循环由前端 Agent Loop 负责。
/// 配置与 `generate_code` 共用「API 兜底」通道，未启用时返回结构化错误由前端降级。
/// P0 · 角色 → 网关档位（只调「档位」，绝不换厂商、绝不换 Key）。
///
/// 类别→模型链：委派时不点名模型，只说任务类别。
/// 我们真正有调度差异的只有本机网关的 `auto` / `fast` 两档：
/// - 闲聊 / 检索（chat、research）走 `fast`：够用、首包快、不占免费池高分模型预算；
/// - 架构 / 界面 / 编码 / 桌面操作（architect、ui、code、os）保持 `auto`：要质量。
/// 非本机网关（私有 Key 直连如 Agnes / 硅基流动）一律返回 None —— 用户的模型不许被我们偷换。
pub fn tier_for_role(role: &str) -> Option<&'static str> {
    match role.trim().to_ascii_lowercase().as_str() {
        "chat" | "research" => Some("fast"),
        _ => None,
    }
}

pub async fn chat_with_tools(
    messages: Vec<serde_json::Value>,
    tools: Vec<serde_json::Value>,
    max_tokens: u32,
    role: Option<&str>,
) -> Result<ToolChatOutcome, AppError> {
    let cfg = load_config();
    let fb = cfg.api_fallback.clone();
    if !fb.enabled {
        return Err(AppError::new("API_FALLBACK_DISABLED", "API 兜底未启用")
            .with_detail("工具循环需要可在设置中启用并保存 API 兜底配置"));
    }
    let base = crate::gateway::rewrite_local_url(&normalize_fallback_addr(&fb.base_url));
    let mut model = fb.model.trim().to_string();
    // 角色档位（P0）：只有本机网关认 auto/fast 这两档；别家网关收到 "fast" 会直接报模型不存在，
    // 所以先判 base 是不是内置网关，再改档位。改完照原样当模型名发出去，不额外加工。
    if let Some(tier) = role.and_then(tier_for_role) {
        if is_builtin_gateway_url(&base) && (model.eq_ignore_ascii_case("auto") || model.is_empty()) {
            if model != tier {
                diag(&format!("[brain] 角色档位 {tier}（role={role:?}，原档位 {model}）"));
            }
            model = tier.to_string();
        }
    }
    if base.is_empty() || !(base.starts_with("http://") || base.starts_with("https://")) {
        return Err(AppError::new(
            "BRAIN_CONFIG_INVALID",
            "API 兜底地址必须以 http:// 或 https:// 开头",
        ));
    }
    if model.is_empty() {
        return Err(AppError::new("BRAIN_CONFIG_INVALID", "API 兜底模型名称不能为空"));
    }
    if messages.is_empty() {
        return Err(AppError::new("BRAIN_BAD_ARGS", "messages 不能为空"));
    }
    // tools 允许为空：@Evo 自省等「纯文本生成」场景会传空数组。
    // 旧代码在此直接 Err("tools 不能为空")，导致 @Evo 自省 100% 空转
    // （2026-11-18 实测日志：🧠 @Evo 自省跳过：tools 不能为空）。
    let has_tools = !tools.is_empty();

    // 协议分流：极客保险箱里把 API 兜底配成 Anthropic 原生时，同样自动转换。
    let anthropic = crate::anthropic::is_anthropic(&fb.api_kind);
    let endpoint = if anthropic {
        crate::anthropic::messages_endpoint(&base)
    } else {
        format!("{base}/chat/completions")
    };
    let host = host_of(&endpoint);
    let direct = is_direct_host(&host);
    let mut builder = reqwest::Client::builder().timeout(Duration::from_millis(
        fb.timeout_ms.clamp(5_000, 180_000),
    ));
    if direct {
        builder = builder.no_proxy();
    }
    let client = builder
        .build()
        .map_err(|e| AppError::new("BRAIN_UNAVAILABLE", "工具调用客户端初始化失败").with_detail(e.to_string()))?;

    let mut body = serde_json::json!({
        "model": model,
        "messages": messages,
        "temperature": 0.1,
        "max_tokens": max_tokens.max(4096),
        "stream": false,
    });
    // 只有真正带工具时才下发 tools/tool_choice：部分 OpenAI 兼容网关
    // 收到空的 tools 数组会直接 400，纯文本生成场景必须省略这两个字段。
    if has_tools {
        body["tools"] = serde_json::json!(tools);
        body["tool_choice"] = serde_json::json!("auto");
    }
    let body_text = if anthropic {
        crate::anthropic::to_anthropic_body(&body, max_tokens.max(4096)).to_string()
    } else {
        body.to_string()
    };
    let key = if anthropic {
        fb.api_key.trim().to_string()
    } else {
        effective_gateway_key(&fb.base_url, &fb.api_key)
    };
    let mut req = client
        .post(&endpoint)
        .header("Content-Type", "application/json")
        .body(body_text);
    if anthropic {
        // Anthropic 版本头必须始终携带；x-api-key 仅在填了 Key 时注入（本地免 Key 代理可留空）
        req = req.header("anthropic-version", crate::anthropic::ANTHROPIC_VERSION);
        if !key.is_empty() {
            req = req.header("x-api-key", key.as_str());
        }
    } else if !key.is_empty() {
        req = req.header("Authorization", format!("Bearer {key}"));
    }
    diag(&format!("[brain] POST {endpoint} (tools) host={host} direct={direct}"));
    let resp = req.send().await.map_err(|e| {
        AppError::new("BRAIN_UNAVAILABLE", format!("工具调用请求失败（{endpoint}）"))
            .with_detail(e.to_string())
    })?;
    let status = resp.status();
    let raw = resp.text().await.map_err(|e| {
        AppError::new("BRAIN_UNAVAILABLE", "工具调用响应读取失败").with_detail(e.to_string())
    })?;
    if !status.is_success() {
        return Err(AppError::new(
            "BRAIN_HTTP_ERROR",
            http_error_message(status.as_u16(), &raw, &endpoint),
        )
        .with_detail(clip_chars(&raw, 300)));
    }
    let value: serde_json::Value = serde_json::from_str(&raw).map_err(|e| {
        AppError::new("BRAIN_BAD_RESPONSE", "工具调用返回的不是兼容 OpenAI 的 JSON")
            .with_detail(format!("{e}\n{}", clip_chars(&raw, 300)))
    })?;
    let value = if anthropic {
        crate::anthropic::from_anthropic_response(&value, &model)
    } else {
        value
    };
    let message = &value["choices"][0]["message"];
    let content = message["content"].as_str().unwrap_or("").trim().to_string();
    let mut tool_calls = Vec::new();
    if let Some(arr) = message["tool_calls"].as_array() {
        for c in arr {
            let name = c["function"]["name"].as_str().unwrap_or("").trim().to_string();
            if name.is_empty() {
                continue;
            }
            tool_calls.push(ToolCallOut {
                id: c["id"].as_str().unwrap_or("").to_string(),
                name,
                arguments: c["function"]["arguments"]
                    .as_str()
                    .unwrap_or("{}")
                    .to_string(),
            });
        }
    }
    let note = if content.is_empty() && tool_calls.is_empty() {
        Some("网关未返回文本或工具调用（可能不支持 function calling）".to_string())
    } else {
        None
    };
    Ok(ToolChatOutcome {
        ok: !content.is_empty() || !tool_calls.is_empty(),
        content,
        tool_calls,
        model,
        note,
    })
}

/// 语义召回：把一组文本批量嵌入成向量（复用 API 兜底通道的 baseUrl + Key，端点换成 /embeddings）。
///
/// 未配置嵌入模型 / 网络失败 / 响应异常一律返回 Err（调用方降级回 BM25，绝不影响主流程）。
/// 只支持 OpenAI 兼容 `/embeddings`；Anthropic 通道无该端点，直接判不支持。
pub async fn embed_texts(texts: Vec<String>) -> Result<Vec<Vec<f32>>, AppError> {
    let cfg = load_config();
    let fb = &cfg.api_fallback;
    let model = cfg.embedding_model.trim().to_string();
    if model.is_empty() {
        return Err(AppError::new("EMBED_UNCONFIGURED", "未配置嵌入模型")
            .with_detail("在设置里填「嵌入模型名」后才会启用向量召回"));
    }
    let base = crate::gateway::rewrite_local_url(&normalize_fallback_addr(&fb.base_url));
    if base.is_empty() || !(base.starts_with("http://") || base.starts_with("https://")) {
        return Err(AppError::new(
            "BRAIN_CONFIG_INVALID",
            "API 兜底地址必须以 http:// 或 https:// 开头",
        ));
    }
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    // 嵌入只认 OpenAI 兼容 /embeddings；Anthropic 原生通道没有 embedding 端点
    if crate::anthropic::is_anthropic(&fb.api_kind) {
        return Err(AppError::new("EMBED_UNSUPPORTED", "当前通道协议不支持向量嵌入")
            .with_detail("Anthropic 通道无 /embeddings 端点，请改用 OpenAI 兼容通道"));
    }
    let endpoint = format!("{base}/embeddings");
    let host = host_of(&endpoint);
    let direct = is_direct_host(&host);
    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_millis(fb.timeout_ms.clamp(5_000, 60_000)));
    if direct {
        builder = builder.no_proxy();
    }
    let client = builder.build().map_err(|e| {
        AppError::new("BRAIN_UNAVAILABLE", "向量嵌入客户端初始化失败").with_detail(e.to_string())
    })?;
    let key = effective_gateway_key(&fb.base_url, &fb.api_key);
    let body = serde_json::json!({ "model": model, "input": texts });
    let mut req = client.post(&endpoint).header("Content-Type", "application/json");
    if !key.is_empty() {
        req = req.header("Authorization", format!("Bearer {key}"));
    }
    diag(&format!(
        "[brain] POST {endpoint} (embed) host={host} direct={direct} n={}",
        body["input"].as_array().map(|a| a.len()).unwrap_or(0)
    ));
    let resp = req.body(body.to_string()).send().await.map_err(|e| {
        AppError::new("BRAIN_UNAVAILABLE", format!("向量嵌入请求失败（{endpoint}）"))
            .with_detail(e.to_string())
    })?;
    let status = resp.status();
    let raw = resp.text().await.map_err(|e| {
        AppError::new("BRAIN_UNAVAILABLE", "向量嵌入响应读取失败").with_detail(e.to_string())
    })?;
    if !status.is_success() {
        return Err(AppError::new(
            "BRAIN_HTTP_ERROR",
            http_error_message(status.as_u16(), &raw, &endpoint),
        )
        .with_detail(clip_chars(&raw, 300)));
    }
    let value: serde_json::Value = serde_json::from_str(&raw).map_err(|e| {
        AppError::new("BRAIN_BAD_RESPONSE", "向量嵌入返回的不是兼容 OpenAI 的 JSON")
            .with_detail(format!("{e}\n{}", clip_chars(&raw, 300)))
    })?;
    let data = value["data"]
        .as_array()
        .ok_or_else(|| AppError::new("BRAIN_BAD_RESPONSE", "向量嵌入响应缺少 data 数组"))?;
    let mut out: Vec<Vec<f32>> = Vec::with_capacity(data.len());
    for item in data {
        let emb = item["embedding"].as_array().ok_or_else(|| {
            AppError::new("BRAIN_BAD_RESPONSE", "向量嵌入响应缺少 embedding 字段")
        })?;
        out.push(emb.iter().map(|v| v.as_f64().map(|f| f as f32).unwrap_or(0.0)).collect());
    }
    Ok(out)
}

/// 从一个「还没闭合」的 JSON 里，把某个字符串参数已到达的部分解出来。
/// 工具循环真正写文件的代码在 `tool_calls.function.arguments.content` 里，
/// 不在 `delta.content` 里；不解析这段，终端就只看得到计划、看不到代码在流。
pub(crate) fn streaming_param(args: &str, keys: &[&str]) -> Option<String> {
    for key in keys {
        let pat = format!("\"{key}\"");
        let Some(kpos) = args.find(&pat) else { continue };
        let rest: Vec<char> = args[kpos + pat.len()..].chars().collect();
        let mut i = 0usize;
        while i < rest.len() && rest[i].is_whitespace() {
            i += 1;
        }
        if i >= rest.len() || rest[i] != ':' {
            continue;
        }
        i += 1;
        while i < rest.len() && rest[i].is_whitespace() {
            i += 1;
        }
        if i >= rest.len() || rest[i] != '"' {
            continue;
        }
        i += 1;
        let mut out = String::new();
        let mut esc = false;
        while i < rest.len() {
            let c = rest[i];
            if esc {
                match c {
                    'n' => out.push('\n'),
                    't' => out.push('\t'),
                    'r' => out.push('\r'),
                    'b' | 'f' | 'u' => { /* 控制字符/转义码不要求精确，跳过 */ }
                    _ => out.push(c),
                }
                esc = false;
                i += 1;
                continue;
            }
            match c {
                '\\' => {
                    esc = true;
                    i += 1;
                }
                '"' => break,
                _ => {
                    out.push(c);
                    i += 1;
                }
            }
        }
        return Some(out);
    }
    None
}

/// 这个工具名会不会写出代码正文（决定是否把参数里的 content 当代码流出去）
pub(crate) fn is_code_tool(name: &str) -> bool {
    matches!(
        name.trim(),
        "write_file" | "apply_patch" | "patch_file" | "edit_file" | "create_file"
    )
}

/// 工具闭环入口（写码主路径）：auto 模式下按轮询环**逐条试**，不通立刻切下一条，
/// 全部试完才算「模型都不通」。此前这里只取环里第一条，一条挂了整轮就废。
/// 单次尝试 + 通道故障自动降级：开发者工具闭环的「单通道」路径（岗位指定模型 / 手动模式 /
/// auto 无环）共用。 once 只打一条通道、零降级，一旦该通道被限流（429「升级 Agent Plan」）/
/// 5xx / 连接失败，错误会原文抛进流水线把任务判死。这里补一层：遇到**通道类临时故障**
/// （is_channel_failure，含 429，但排除「今日额度用完」这类终态）就切 fallback_config
/// （用户兜底通道，否则内置免费池）重试一次——对齐 chat_with_usage / auto 轮询环的降级口径。
/// fallback_config 返回 None（本身已在免费池/内置网关，或没有可用兜底）时不重试，如实上抛。
async fn chat_with_tools_dev_with_fallback<F>(
    cfg: &BrainConfig,
    messages: &[serde_json::Value],
    tools: &[serde_json::Value],
    max_tokens: u32,
    mut on_delta: F,
) -> Result<ToolChatOutcome, AppError>
where
    F: FnMut(&str, bool) + Send,
{
    match chat_with_tools_dev_once(cfg, messages, tools, max_tokens, &mut on_delta).await {
        Err(e) if is_channel_failure(&e) => match fallback_config(cfg) {
            Some(fbc) => {
                diag(&format!(
                    "[brain] 工具闭环单通道故障（{}：{}），自动降级到兜底通道 {}/{}",
                    e.code,
                    e.message,
                    fbc.base_url,
                    fbc.model
                ));
                chat_with_tools_dev_once(&fbc, messages, tools, max_tokens, &mut on_delta).await
            }
            None => Err(e),
        },
        other => other,
    }
}

pub async fn chat_with_tools_dev<F>(
    messages: Vec<serde_json::Value>,
    tools: Vec<serde_json::Value>,
    max_tokens: u32,
    model_override: Option<&str>,
    mut on_delta: F,
) -> Result<ToolChatOutcome, AppError>
where
    F: FnMut(&str, bool) + Send,
{
    let base = load_config();
    // 1) 岗位指定模型：不打轮询，直接打到那条通道；通道故障（限流/5xx）时降级兜底
    if let Some(m) = model_override.map(|m| m.trim()).filter(|m| !m.is_empty()) {
        let mut cfg = base.clone();
        cfg.model = m.to_string();
        cfg.active_provider_id = String::new();
        return chat_with_tools_dev_with_fallback(&cfg, &messages, &tools, max_tokens, on_delta)
            .await;
    }
    // 2) 手动模式：只打用户选中的那条；通道故障（限流/5xx）时降级兜底，不裸抛 429
    if base.active_provider_id.trim() != AUTO_PROVIDER_MARKER {
        return chat_with_tools_dev_with_fallback(&base, &messages, &tools, max_tokens, on_delta)
            .await;
    }
    // 3) 自动模式：轮询环逐条试
    let ring = auto_channel_ring(&base);
    if ring.is_empty() {
        diag("[brain] 工具闭环 auto 无可用通道，落内置免费池");
        return chat_with_tools_dev_with_fallback(
            &free_pool_cfg(&base),
            &messages,
            &tools,
            max_tokens,
            on_delta,
        )
        .await;
    }
    let mut last_err: Option<AppError> = None;
    for p in ring.iter() {
        let rc = route_to_provider(&base, p);
        diag(&format!(
            "[brain] 工具闭环 auto 尝试通道 {} / {}",
            p.name, p.model
        ));
        let t0 = Instant::now();
        match chat_with_tools_dev_once(&rc, &messages, &tools, max_tokens, &mut on_delta).await {
            Ok(v) => {
                record_api_provider(&p.id, true, t0.elapsed().as_millis() as u64);
                unblock_provider(&p.id);
                diag(&format!("[brain] 工具闭环命中通道 {}", p.name));
                return Ok(v);
            }
            Err(e) => {
                record_api_provider(&p.id, false, t0.elapsed().as_millis() as u64);
                if e.message.contains("402") || is_quota_exhausted(&e) {
                    block_provider(&p.id);
                }
                // 需求为空 / 参数错这类换通道没用，直接抛
                if !is_channel_failure(&e) && !is_transient_failure(&e) {
                    return Err(e);
                }
                diag(&format!(
                    "[brain] 工具闭环通道 {} 不可用（{}），立刻切下一条",
                    p.name, e.message
                ));
                last_err = Some(e);
            }
        }
    }
    Err(last_err.unwrap_or_else(|| {
        AppError::new("BRAIN_UNAVAILABLE", "所有已配置通道均不可用")
    }))
}

/// 单次尝试：通道已由外层定好（auto 模式的轮询与切链都在 wrapper 里）。
async fn chat_with_tools_dev_once<F>(
    cfg_in: &BrainConfig,
    messages: &[serde_json::Value],
    tools: &[serde_json::Value],
    max_tokens: u32,
    mut on_delta: F,
) -> Result<ToolChatOutcome, AppError>
where
    F: FnMut(&str, bool) + Send,
{
    let mut cfg = cfg_in.clone();
    cfg.enabled = true;
    cfg.timeout_ms = 180_000;
    let base = resolve_base(&cfg);
    if !(base.starts_with("http://") || base.starts_with("https://")) {
        return Err(AppError::new(
            "BRAIN_CONFIG_INVALID",
            "外脑网关地址必须以 http:// 或 https:// 开头",
        ));
    }
    let model = cfg.model.trim().to_string();
    if model.is_empty() {
        return Err(AppError::new("BRAIN_CONFIG_INVALID", "外脑网关模型名称不能为空"));
    }
    if messages.is_empty() {
        return Err(AppError::new("BRAIN_BAD_ARGS", "messages 不能为空"));
    }
    // tools 允许为空：@Evo 自省等「纯文本生成」场景会传空数组。
    // 旧代码在此直接 Err("tools 不能为空")，导致 @Evo 自省 100% 空转
    // （2026-11-18 实测日志：🧠 @Evo 自省跳过：tools 不能为空）。
    let has_tools = !tools.is_empty();

    // 协议分流：开发者模式同样支持极客保险箱里的 Anthropic 原生通道。
    let anthropic = crate::anthropic::is_anthropic(&cfg.api_kind);
    let endpoint = if anthropic {
        crate::anthropic::messages_endpoint(&base)
    } else {
        format!("{base}/chat/completions")
    };
    let host = host_of(&endpoint);
    let direct = is_direct_host(&host);
    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_millis(180_000))
        // 连不上就立刻失败，别在一条挂住的通道上死等三分钟
        .connect_timeout(Duration::from_millis(10_000));
    if direct {
        builder = builder.no_proxy();
    }
    let client = builder
        .build()
        .map_err(|e| AppError::new("BRAIN_UNAVAILABLE", "工具调用客户端初始化失败").with_detail(e.to_string()))?;

    let mut body = serde_json::json!({
        "model": model,
        "messages": messages,
        "temperature": 0.1,
        "max_tokens": max_tokens.max(4096),
        "stream": true,
    });
    // 只有真正带工具时才下发 tools/tool_choice：部分 OpenAI 兼容网关
    // 收到空的 tools 数组会直接 400，纯文本生成场景必须省略这两个字段。
    if has_tools {
        body["tools"] = serde_json::json!(tools);
        body["tool_choice"] = serde_json::json!("auto");
    }
    // 关闭模型思考链（与 chat_stream 同策略）：推理模型只回思考、正文/工具调用
    // 迟迟不来时，用户勾选后对 OpenAI 通道带 reasoning_effort:none 尝试禁用。
    if cfg.disable_reasoning && !anthropic {
        body["reasoning_effort"] = serde_json::json!("none");
        diag("[brain] 工具循环已按用户设置关闭模型思考链（reasoning_effort=none）");
    }
    let body_text = if anthropic {
        crate::anthropic::to_anthropic_body(&body, max_tokens.max(4096)).to_string()
    } else {
        body.to_string()
    };
    let key = if anthropic {
        cfg.api_key.trim().to_string()
    } else {
        effective_gateway_key(&base, &cfg.api_key)
    };
    let mut req = client
        .post(&endpoint)
        .header("Content-Type", "application/json")
        .body(body_text);
    if anthropic {
        // Anthropic 版本头必须始终携带；x-api-key 仅在填了 Key 时注入（本地免 Key 代理可留空）
        req = req.header("anthropic-version", crate::anthropic::ANTHROPIC_VERSION);
        if !key.is_empty() {
            req = req.header("x-api-key", key.as_str());
        }
    } else if !key.is_empty() {
        req = req.header("Authorization", format!("Bearer {key}"));
    }
    // 显式声明要 SSE：部分网关只有看到 Accept 才会按流回，否则直接 JSON 聚合
    req = req.header("Accept", "text/event-stream");
    diag(&format!("[brain] POST {endpoint} (dev tools·stream) host={host} direct={direct}"));
    let resp = req.send().await.map_err(|e| {
        AppError::new("BRAIN_UNAVAILABLE", format!("工具调用请求失败（{endpoint}）"))
            .with_detail(e.to_string())
    })?;
    let status = resp.status();
    if !status.is_success() {
        let raw = resp.text().await.unwrap_or_default();
        return Err(AppError::new(
            "BRAIN_HTTP_ERROR",
            http_error_message(status.as_u16(), &raw, &endpoint),
        )
        .with_detail(clip_chars(&raw, 300)));
    }
    // 网关没按 SSE 回（忽略 stream 参数 / 代理缓冲）时：读整段按 JSON 解析，行为与旧版一致，
    // 只是这一轮没有增量可看。
    let is_sse = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.contains("text/event-stream"))
        .unwrap_or(false);
    if !is_sse {
        let raw = resp.text().await.map_err(|e| {
            AppError::new("BRAIN_UNAVAILABLE", "工具调用响应读取失败").with_detail(e.to_string())
        })?;
        let value: serde_json::Value = serde_json::from_str(&raw).map_err(|e| {
            AppError::new("BRAIN_BAD_RESPONSE", "工具调用返回的不是兼容 OpenAI 的 JSON")
                .with_detail(format!("{e}\n{}", clip_chars(&raw, 300)))
        })?;
        let value = if anthropic {
            crate::anthropic::from_anthropic_response(&value, &model)
        } else {
            value
        };
        let message = &value["choices"][0]["message"];
        let content = message["content"].as_str().unwrap_or("").trim().to_string();
        let mut tool_calls = Vec::new();
        if let Some(arr) = message["tool_calls"].as_array() {
            for c in arr {
                let name = c["function"]["name"].as_str().unwrap_or("").trim().to_string();
                if name.is_empty() {
                    continue;
                }
                tool_calls.push(ToolCallOut {
                    id: c["id"].as_str().unwrap_or("").to_string(),
                    name,
                    arguments: c["function"]["arguments"].as_str().unwrap_or("{}").to_string(),
                });
            }
        }
        if !content.is_empty() {
            on_delta(&content, false);
        }
        let note = if content.is_empty() && tool_calls.is_empty() {
            Some("网关未返回文本或工具调用（可能不支持 function calling）".to_string())
        } else {
            None
        };
        return Ok(ToolChatOutcome {
            ok: !content.is_empty() || !tool_calls.is_empty(),
            content,
            tool_calls,
            model,
            note,
        });
    }

    // —— SSE 增量：content 实时回调，tool_calls 按 index 分片拼接 ——
    use futures_util::StreamExt;
    let mut content = String::new();
    // index → (id, name, arguments)
    let mut calls: std::collections::BTreeMap<u64, (String, String, String)> =
        std::collections::BTreeMap::new();
    // tool_call index → 已回推的代码字符数（避免同一段代码重复流进终端）
    let mut emitted_code: std::collections::BTreeMap<u64, usize> =
        std::collections::BTreeMap::new();
    let mut buf = String::new();
    let mut stream = resp.bytes_stream();
    let started = std::time::Instant::now();
    let mut last_byte = started;
    let mut got_first = false;
    loop {
        // 与普通开发者流式请求共用首字/卡顿预算：工具闭环不再单独等 90s 才处理无响应。
        let budget_ms = if got_first {
            stall_timeout_ms(&endpoint)
        } else {
            FIRST_TOKEN_TIMEOUT_MS
        };
        let next = tokio::time::timeout(Duration::from_millis(budget_ms), stream.next()).await;
        match next {
            Ok(Some(Ok(bytes))) => {
                last_byte = std::time::Instant::now();
                if !got_first {
                    got_first = true;
                    diag(&format!(
                        "[brain] dev tools 首字延迟 {}ms（预算 {budget_ms}ms）",
                        started.elapsed().as_millis()
                    ));
                }
                buf.push_str(&String::from_utf8_lossy(&bytes));
                while let Some(pos) = buf.find('\n') {
                    let line = buf[..pos].trim_end_matches('\r').to_string();
                    buf.drain(..=pos);
                    let t = line.trim();
                    if !t.starts_with("data:") {
                        continue;
                    }
                    let payload = t[5..].trim();
                    if payload == "[DONE]" {
                        continue;
                    }
                    let Ok(chunk) = serde_json::from_str::<serde_json::Value>(payload) else {
                        continue;
                    };
                    let Some(choice) = chunk.get("choices").and_then(|c| c.get(0)) else {
                        continue;
                    };
                    let Some(delta) = choice.get("delta") else { continue };
                    // 思考链：工具循环里同样实时外发（带哨兵前缀），前端单独渲染灰字块
                    if let Some(r) = delta
                        .get("reasoning_content")
                        .or_else(|| delta.get("reasoning"))
                        .and_then(|v| v.as_str())
                    {
                        if !r.is_empty() {
                            on_delta(&format!("{REASON_MARK}{r}"), false);
                        }
                    }
                    if let Some(txt) = delta.get("content").and_then(|v| v.as_str()) {
                        if !txt.is_empty() {
                            content.push_str(txt);
                            on_delta(txt, false);
                        }
                    }
                    if let Some(arr) = delta.get("tool_calls").and_then(|v| v.as_array()) {
                        for tc in arr {
                            let idx = tc.get("index").and_then(|v| v.as_u64()).unwrap_or(0);
                            let e = calls.entry(idx).or_insert_with(|| {
                                (String::new(), String::new(), String::new())
                            });
                            if let Some(id) = tc.get("id").and_then(|v| v.as_str()) {
                                if !id.is_empty() {
                                    e.0 = id.to_string();
                                }
                            }
                            let f = tc.get("function");
                            if let Some(n) = f.and_then(|f| f.get("name")).and_then(|v| v.as_str()) {
                                if !n.is_empty() {
                                    e.1 = n.to_string();
                                }
                            }
                            if let Some(a) = f
                                .and_then(|f| f.get("arguments"))
                                .and_then(|v| v.as_str())
                            {
                                e.2.push_str(a);
                            }
                            if !e.1.trim().is_empty() && is_code_tool(&e.1) {
                                // 写文件工具的代码正文边生成边回推：终端里看到的是代码一行行往上滚，
                                // 而不是干等着工具跑完才整段贴出来。
                                if let Some(txt) =
                                    streaming_param(&e.2, &["code", "content", "new_string", "new_str"])
                                {
                                    let done = *emitted_code.get(&idx).unwrap_or(&0usize);
                                    let total = txt.chars().count();
                                    if total > done {
                                        let delta: String = txt.chars().skip(done).collect();
                                        emitted_code.insert(idx, total);
                                        let lead = if done == 0 { "\n" } else { "" };
                                        on_delta(&format!("{lead}{delta}"), true);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            Ok(Some(Err(e))) => {
                return Err(AppError::new("BRAIN_STREAM_INTERRUPTED", "工具循环流读取中断")
                    .with_detail(e.to_string()))
            }
            Ok(None) => break,
            Err(_) => {
                let waited = last_byte.elapsed().as_secs();
                let reason = if got_first {
                    format!("工具循环流式卡顿超时（{waited}s 无新数据，预算 {budget_ms}ms）")
                } else {
                    format!("工具循环首字超时（>{FIRST_TOKEN_TIMEOUT_MS}ms 未收到首字）")
                };
                return Err(AppError::new("BRAIN_STREAM_INTERRUPTED", reason));
            }
        }
        // 工具循环同样存在「只回 reasoning、不回 content/tool_calls」的推理模型挂起
        // （商汤 sensenova-6.8 等）：last_byte 被 reasoning 刷新 → 卡顿看门狗续命，
        // 单轮 chat() 可拖到前端 guardChatTurn 的 15 分钟硬顶。这里按「请求开始至今
        // 既无正文也无工具调用」设硬上限，超时即中断（走 BRAIN_STREAM_INTERRUPTED，
        // 由 toolLoop 的 chat_failed 收口，不再拖满 15 分钟）。
        if content.is_empty()
            && calls.is_empty()
            && started.elapsed().as_millis() as u64 > CONTENT_STALL_MS
        {
            return Err(AppError::new(
                "BRAIN_STREAM_INTERRUPTED",
                format!(
                    "工具循环模型持续输出思考但 {CONTENT_STALL_MS}ms 内未给出正文或工具调用，已中断"
                ),
            ));
        }
    }
    if !buf.trim().is_empty() && buf.trim().starts_with("data:") {
        // 尾包：极少见，补一次解析（只取 content，工具分片丢弃可接受）
        if let Ok(chunk) = serde_json::from_str::<serde_json::Value>(buf.trim()[5..].trim()) {
            if let Some(txt) = chunk["choices"][0]["delta"]["content"].as_str() {
                if !txt.is_empty() {
                    content.push_str(txt);
                    on_delta(txt, false);
                }
            }
        }
    }
    let content = content.trim().to_string();
    let mut tool_calls = Vec::new();
    for (_idx, (id, name, args)) in calls.into_iter() {
        let name = name.trim().to_string();
        if name.is_empty() {
            continue;
        }
        tool_calls.push(ToolCallOut {
            id,
            name,
            arguments: if args.trim().is_empty() { "{}".to_string() } else { args },
        });
    }
    diag(&format!(
        "[brain] dev tools stream done {} B · {} tool_calls",
        content.len(),
        tool_calls.len()
    ));
    let note = if content.is_empty() && tool_calls.is_empty() {
        Some("网关未返回文本或工具调用（可能不支持 function calling）".to_string())
    } else {
        None
    };
    Ok(ToolChatOutcome {
        ok: !content.is_empty() || !tool_calls.is_empty(),
        content,
        tool_calls,
        model,
        note,
    })
}
