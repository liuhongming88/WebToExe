//! 算力健康度 IPC：把网关侧 [`ProviderHealthPool`] / [`RateLedger`] 的内存态暴露给前端
//! 【扩展中心 → 🧠 免费模型池】Tab（绿 / 黄 / 红点 + 频控水位）。
//!
//! 与 HTTP `GET /v1/provider-health` **同源同结构**，区别只在传输通道：
//! 前端不必自己发 HTTP 请求（省掉端口探测与 CORS 折腾），直接走 Tauri IPC。
//! 网关未启动（全局句柄未注册）时返回 `ok=false` + 空列表，前端显示「网关未就绪」，
//! 不抛异常、不阻塞 UI。
//!
//! V8.1 本地 AI 算力总控台：本文件还承载「我的模型源」读写
//! （`gateway_upstreams_get/save`）与网关外部固定 Key（`gateway_external_key_get/rotate`）。
//! 私有 Key 一律 DPAPI 加密落盘（secrets/<ref>.bin），`upstreams.json` 只存引用。
use serde_json::{json, Value};

use crate::commands::plugins;
use crate::error::AppError;
use crate::gateway::{self, budget, catalog, health, quota, ratelimit, toolprobe};

/// 读取免费模型渠道的健康度 + 频控快照。
#[tauri::command]
pub fn gateway_provider_health() -> serde_json::Value {
    let pool = health::global();
    let ledger = ratelimit::global();
    let budget_ledger = budget::global();
    let (Some(pool), Some(ledger)) = (pool, ledger) else {
        return json!({
            "ok": false,
            "providers": [],
            "rate": [],
            "note": "网关尚未启动（健康度池未注册）",
        });
    };
    let providers = pool.snapshot_all(budget_ledger.map(|b| b.as_ref()));
    let ids: Vec<String> = providers.iter().map(|p| p.id.clone()).collect();
    let rate = ledger.snapshot(&ids);
    json!({
        "ok": true,
        "providers": providers,
        "rate": rate,
        "note": format!("{} 个算力节点（含私有）", providers.len()),
    })
}

/// 设备级今日免费额度（只读）。
///
/// **必须与实际执法账本同源**：v2 开启时读 `quota_core` 设备层；
/// 旧实现固定读 `QuotaState`（v2 开启后不再计数），会出现
/// 「面板显示 0/10 万，实际请求却被判额度耗尽」的自相矛盾。
#[tauri::command]
pub fn gateway_quota_usage() -> serde_json::Value {
    if crate::quota_core::enabled() {
        if let Some(core) = crate::quota_core::global() {
            let (used, limit, resets_at) = core.usage(crate::quota_core::DEVICE_SCOPE);
            return json!({
                "ok": true,
                "date": "",
                "requests": core.requests_today(),
                "tokens": used,
                "requestLimit": quota::daily_request_max(),
                "tokenLimit": limit,
                "resetsAt": resets_at,
                "source": "quota_core",
            });
        }
    }
    let Some(state) = quota::global() else {
        return json!({ "ok": false, "note": "网关尚未启动" });
    };
    let mut q = state.lock().unwrap_or_else(|e| e.into_inner());
    // check() 负责跨天归零；随后读取同一份计数
    let _ = q.check();
    let (requests, tokens, request_limit, token_limit) = q.usage();
    json!({
        "ok": true,
        "date": q.date.clone(),
        "requests": requests,
        "tokens": tokens,
        "requestLimit": request_limit,
        "tokenLimit": token_limit,
        "source": "gateway_quota",
    })
}

/// 额度总览（Step 2 · 赛博账本面板）：三段式水位一次性喂给前端。
///
/// - 【平台今日赠送】= `quota_core` 设备层（10 万 Token/日）；
/// - 【免费池节点水位】= `provider:kilo / ovh / pollinations` 各自的独立窗口；
/// - 【个人福利金】= `welfare/state.json` 已领卡数 + 额度文案（金额型绝不折算 token）。
///
/// `resetsAt` 是 UTC 秒（次日 00:00），`nowTs` 供前端算「距离重置 XXh XXm」倒计时。
/// 额度耗尽由 `remaining == 0 && limit > 0` 判定，前端对应渠道卡片直接置灰，不弹红字。
#[tauri::command]
pub fn quota_inventory() -> serde_json::Value {
    let now_ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    let Some(core) = crate::quota_core::global() else {
        return json!({ "ok": false, "note": "额度内核尚未启动" });
    };

    let inv = core.inventory();
    let to_window = |w: &crate::quota_core::QuotaWindow| {
        let remaining = w.remaining();
        let exhausted = w.limit > 0 && remaining == 0;
        json!({
            "scope": w.scope,
            "label": w.label,
            "used": w.used,
            "limit": w.limit,
            "remaining": remaining,
            "resetsAt": w.resets_at,
            "exhausted": exhausted,
        })
    };

    let mut device = json!(null);
    let mut providers = Vec::new();
    for w in &inv {
        if w.scope == crate::quota_core::DEVICE_SCOPE {
            device = to_window(w);
        } else if w.scope.starts_with("provider:") {
            providers.push(to_window(w));
        }
    }

    let (store, _fresh) = crate::commands::welfare::read_store();
    let claimed_count = store.claimed.len() as u32;
    let quotas: Vec<String> = store
        .campaigns
        .iter()
        .filter(|c| store.claimed.contains_key(&c.id))
        .map(|c| c.quota.clone())
        .collect();

    json!({
        "ok": true,
        "nowTs": now_ts,
        "device": device,
        "providers": providers,
        "welfare": {
            "claimedCount": claimed_count,
            "quotas": quotas,
            "streak": store.streak,
            "note": if claimed_count == 0 {
                "尚未领取福利金".to_string()
            } else {
                format!("已领 {claimed_count} 张福利卡（金额型额度，不折算 Token）")
            }
        }
    })
}

/// 一键测试连接（算力调度台行内 🔌 按钮，用户显式点击）。
///
/// 对指定渠道发一次极小 chat 请求，如实返回 ok / 延迟 / 错误。
/// 与后台探测的区别：**允许私有渠道**（用户自己的 Key、自己的额度、自己决定要不要花）。
/// 结论性结果按后台同款口径喂回健康度池与探测缓存，调度台灯色即时跟随。
#[tauri::command]
pub async fn gateway_probe_provider(id: String) -> Result<serde_json::Value, AppError> {
    let entry = catalog::pool()
        .iter()
        .find(|e| e.id == id)
        .cloned()
        .ok_or_else(|| AppError::new("PROBE_NOT_FOUND", format!("渠道 {id} 不存在（可能已被移除）")))?;
    let out = toolprobe::probe_connection(&entry).await;
    if out.conclusive {
        if let Some(pool) = toolprobe::global() {
            pool.record_chat(&entry.id, out.ok, out.latency_ms);
        }
    }
    if let Some(pool) = health::global() {
        if out.ok {
            pool.note_success(&entry.id, out.latency_ms);
        } else {
            pool.note_failure(
                &entry.id,
                out.status,
                out.latency_ms,
                out.error.as_deref().unwrap_or("连接测试失败"),
            );
        }
    }
    Ok(json!({
        "ok": out.ok,
        "conclusive": out.conclusive,
        "latencyMs": out.latency_ms,
        "status": out.status,
        "error": out.error,
    }))
}

/// 🧪 免费池端到端自检（开发期内部使用；正式包前端不渲染按钮）。
///
/// 直接向本机网关 `POST /v1/chat/completions`（model=auto，极短 prompt），
/// 走完整个免费池链路：额度闸 → 渠道选择 → 熔断/频控 → 上游重试。
/// 返回真实选中的模型、首响耗时、回复片段与错误原话——不伪造成功。
/// 明确只打本地网关（不接 URL 参数），不会把额度打到任意地址。
#[tauri::command]
pub async fn free_pool_selftest() -> Result<Value, AppError> {
    let port = gateway::active_port();
    let url = format!("http://127.0.0.1:{port}/v1/chat/completions");
    let started = std::time::Instant::now();
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(40))
        .build()
        .map_err(|e| AppError::internal().with_detail(format!("构建 HTTP 客户端失败：{e}")))?;
    let body = json!({
        "model": "auto",
        "stream": false,
        "max_tokens": 16,
        "messages": [{ "role": "user", "content": "只回复两个字：收到" }]
    });
    let resp = match client
        .post(&url)
        // V8.1 起网关强制鉴权：动态 token 与客户端同进程内存态，绝不落盘/外传。
        .bearer_auth(gateway::gateway_token())
        .json(&body)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            return Ok(json!({
                "ok": false,
                "status": 0,
                "latencyMs": started.elapsed().as_millis() as u64,
                "model": "",
                "content": "",
                "tokens": 0,
                "error": format!("本地网关不可达（{url}）：{e}"),
            }))
        }
    };
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    let latency_ms = started.elapsed().as_millis() as u64;
    let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    let model = parsed
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let content = parsed
        .get("choices")
        .and_then(|v| v.get(0))
        .and_then(|v| v.get("message"))
        .and_then(|v| v.get("content"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let tokens = parsed
        .get("usage")
        .and_then(|v| v.get("total_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let ok = (200..300).contains(&status) && !content.is_empty();
    // 失败时把网关原话带出来（429 额度闸 / 502 上游失败 / 503 全池熔断），绝不吞错。
    let error = if ok {
        String::new()
    } else {
        parsed
            .get("error")
            .and_then(|v| v.get("message"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                let head: String = text.chars().take(240).collect();
                if head.is_empty() {
                    format!("网关返回 HTTP {status}")
                } else {
                    head
                }
            })
    };
    Ok(json!({
        "ok": ok,
        "status": status,
        "latencyMs": latency_ms,
        "model": model,
        "content": content,
        "tokens": tokens,
        "error": error,
    }))
}

fn normalize_gateway_path(path: &str) -> String {
    let p = path.trim();
    // 剥离可能误传的 127.0.0.1:8787 前缀
    let p = if let Some(idx) = p.find("127.0.0.1:") {
        &p[idx + "127.0.0.1:".len()..]
    } else {
        p
    };
    // 仅当形如 "8787/v1/..."（裸端口前缀）时剥离端口段；"v1/usage" 的 head 非纯数字，不剥
    let p = if let Some(idx) = p.find('/') {
        let head = &p[..idx];
        if !head.is_empty() && head.chars().all(|c| c.is_ascii_digit()) {
            &p[idx..]
        } else {
            p
        }
    } else {
        p
    };
    if p.starts_with('/') {
        p.to_string()
    } else if p.is_empty() {
        "/".to_string()
    } else {
        format!("/{p}")
    }
}

/// 前端经 Tauri IPC 访问本地网关的**通用代理**（根治 Failed to fetch）。
///
/// 背景：前端直接 `fetch('http://127.0.0.1:8787/v1/multimodal/pair')` 被 WebView2 拦截
/// （CORS / 网络权限）→「刷新配对码」报红字 `Failed to fetch`。
/// 本命令由 **Rust 底层**请求本地端口，前端**绝不再直连端口**。
/// `8787` 不通时自动扫 `8788`、`8789`（网关端口自增占用时）。
///
/// 返回 `{ ok: true, status, body, port }`；全部端口不可达才返回错误。
#[tauri::command]
pub async fn proxy_gateway_get(
    path: String,
    headers: Option<std::collections::HashMap<String, String>>,
) -> Result<serde_json::Value, AppError> {
    // 端口候选：真实端口优先（网关被占时会自动上浮），再兜底扫 8787/8788/8789
    let mut candidates: Vec<u16> = vec![crate::gateway::active_port(), 8787, 8788, 8789];
    candidates.dedup();
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(2))
        .build()
        .map_err(|e| AppError::internal().with_detail(format!("构建 HTTP 客户端失败：{e}")))?;

    let rel = normalize_gateway_path(&path);
    let mut last_err = String::new();
    for port in candidates {
        // 【D5 根因】不能「第一个能连上的端口就是我们的网关」：8787 常被第三方
        // free-gateway 抢占，它也能返回 200，于是设置页拿到别人的配对码 —— 点刷新
        // 永远不变（真机 11-20：码一直停在 8207E151）。
        // 先用 /health 校验身份（本平台网关固定返回 pool:"free-pool"），身份不对直接跳过。
        if !gateway_owns_port(&client, port).await {
            last_err = format!("127.0.0.1:{port} 不是本平台网关（已跳过）");
            continue;
        }
        let url = format!("http://127.0.0.1:{port}{rel}");
        let mut req = client.get(&url);
        if let Some(h) = &headers {
            for (k, v) in h {
                if k.eq_ignore_ascii_case("host") {
                    continue; // 不允许客户端覆盖 Host
                }
                req = req.header(k, v);
            }
        }
        match req.send().await {
            Ok(resp) => {
                let status = resp.status().as_u16();
                let body = resp.text().await.unwrap_or_default();
                return Ok(json!({
                    "ok": true,
                    "status": status,
                    "body": body,
                    "port": port,
                }));
            }
            Err(e) => {
                last_err = format!("127.0.0.1:{port} 连接失败：{e}");
                // 连接被拒 / 超时 → 试下一个端口
                continue;
            }
        }
    }
    Err(AppError::new(
        "GATEWAY_PROXY_UNREACHABLE",
        format!("本地网关不可达：{last_err}（已扫 8787/8788/8789，且只认本平台网关指纹）"),
    ))
}

/// 端口身份校验：GET /health，返回体包含本平台网关指纹 `"free-pool"` 才算自家网关。
/// 第三方 free-gateway 抢占 8787 时同样会回 200，必须靠指纹区分。
async fn gateway_owns_port(client: &reqwest::Client, port: u16) -> bool {
    let resp = match client
        .get(format!("http://127.0.0.1:{port}/health"))
        .timeout(std::time::Duration::from_millis(800))
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => return false,
    };
    match resp.text().await {
        Ok(body) => body.contains("\"free-pool\""),
        Err(_) => false,
    }
}

// ---------------------------------------------------------------------------
// V8.1 本地 AI 算力总控台：我的模型源（多源聚合）+ 外部固定 Key
// ---------------------------------------------------------------------------

/// 网关 base URL（跟随真实监听端口）。
fn gateway_base_url() -> String {
    format!("http://127.0.0.1:{}/v1", gateway::active_port())
}

/// 渠道标识白名单：字母/数字/-/_，1~48 字符（同时用作密钥文件名，必须安全）。
fn sanitize_channel_id(raw: &str) -> Option<String> {
    let id = raw.trim();
    if id.is_empty() || id.len() > 48 {
        return None;
    }
    if !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return None;
    }
    Some(id.to_string())
}

/// 读取旧配置里某渠道的 apiKeyRef（编辑时保留已存密钥，避免重复输入）。
fn old_api_key_ref(old_channels: &[Value], id: &str) -> Option<String> {
    old_channels
        .iter()
        .find(|c| c.get("id").and_then(|v| v.as_str()) == Some(id))
        .and_then(|c| c.get("apiKeyRef").and_then(|v| v.as_str()))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// 单个渠道的预处理结果（纯逻辑，不落盘，便于单测）。
struct PreparedChannel {
    /// 写入 upstreams.json 的渠道对象（绝不含明文 Key）
    json: Value,
    /// 需要新加密落盘的 (密钥引用, 明文)
    save_key: Option<(String, String)>,
    /// 需要清除的旧密钥引用
    clear_key: Option<String>,
}

/// 校验并归一化单个渠道配置。
fn prepare_channel(ch: &Value, old_channels: &[Value]) -> Result<PreparedChannel, AppError> {
    let raw_id = ch.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let id = sanitize_channel_id(raw_id).ok_or_else(|| {
        AppError::new(
            "UPSTREAMS_ID",
            "渠道标识只能包含字母/数字/-/_（1~48 字符），例如 my-deepseek",
        )
    })?;
    let endpoint = ch
        .get("endpoint")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if !(endpoint.starts_with("http://") || endpoint.starts_with("https://")) {
        return Err(AppError::new(
            "UPSTREAMS_ENDPOINT",
            format!("渠道 {id} 的地址必须以 http:// 或 https:// 开头"),
        ));
    }
    let source = ch.get("source").and_then(|v| v.as_str()).unwrap_or("custom").trim();
    let source = if source.is_empty() { "custom" } else { source };
    let priority = ch.get("priority").and_then(|v| v.as_u64()).unwrap_or(0).min(99);
    // 上游协议：显式 apiKind 优先（openai / anthropic），缺省按端点特征推断。
    let api_kind = ch
        .get("apiKind")
        .and_then(|v| v.as_str())
        .map(crate::anthropic::normalize_kind)
        .unwrap_or_else(|| crate::anthropic::infer_kind_from_endpoint(&endpoint));

    let ref_id = format!("gateway-src-{id}");
    let plain_key = ch.get("apiKey").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let clear_key = ch.get("clearKey").and_then(|v| v.as_bool()).unwrap_or(false);
    let (api_key_ref, save_key, clear) = if !plain_key.is_empty() {
        // 新填/更新 Key：加密落盘，配置只写引用
        (Some(ref_id.clone()), Some((ref_id.clone(), plain_key)), None)
    } else if clear_key {
        (None, None, Some(ref_id))
    } else {
        // 未改动：沿用旧引用
        (old_api_key_ref(old_channels, &id), None, None)
    };

    let models = ch.get("models").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    if models.is_empty() {
        return Err(AppError::new(
            "UPSTREAMS_MODELS",
            format!("渠道 {id} 至少需要填写一个模型"),
        ));
    }
    let mut out_models: Vec<Value> = Vec::with_capacity(models.len());
    for m in &models {
        let mid = m.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
        if mid.is_empty() {
            return Err(AppError::new(
                "UPSTREAMS_MODEL_ID",
                format!("渠道 {id} 存在空模型 id"),
            ));
        }
        if mid == "auto" || mid == "fast" {
            return Err(AppError::new(
                "UPSTREAMS_MODEL_ID",
                format!("{mid} 是网关保留模型名，请换一个 id"),
            ));
        }
        out_models.push(json!({
            "id": mid,
            "name": m.get("name").and_then(|v| v.as_str()).unwrap_or(mid),
            "description": m.get("description").and_then(|v| v.as_str()).unwrap_or(""),
            "vision": m.get("vision").and_then(|v| v.as_bool()).unwrap_or(false),
        }));
    }

    let mut chj = json!({
        "id": id,
        "source": source,
        "endpoint": endpoint,
        "priority": priority,
        "apiKind": api_kind,
        "models": out_models,
    });
    if let Some(r) = &api_key_ref {
        chj["apiKeyRef"] = json!(r);
    }
    Ok(PreparedChannel { json: chj, save_key, clear_key: clear })
}

/// 读取用户的 upstreams.json（不存在/损坏 → 空渠道列表）。
fn read_user_channels() -> Vec<Value> {
    std::fs::read_to_string(catalog::user_upstreams_path())
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("channels").and_then(|c| c.as_array()).cloned())
        .unwrap_or_default()
}

/// 读取「我的模型源」配置（Key 只回 hasKey 布尔，绝不回明文）。
#[tauri::command]
pub fn gateway_upstreams_get() -> Value {
    let path = catalog::user_upstreams_path();
    let channels: Vec<Value> = read_user_channels()
        .into_iter()
        .map(|mut ch| {
            let has_key = ch
                .get("apiKeyRef")
                .and_then(|v| v.as_str())
                .map(|r| !r.is_empty() && plugins::secret_exists(r))
                .unwrap_or(false);
            if let Some(o) = ch.as_object_mut() {
                o.insert("hasKey".into(), json!(has_key));
            }
            ch
        })
        .collect();
    json!({
        "ok": true,
        "path": path.to_string_lossy(),
        "channels": channels,
        "poolCount": catalog::pool().len(),
        "port": gateway::active_port(),
        "baseUrl": gateway_base_url(),
        "envOverride": std::env::var("WTE_GATEWAY_UPSTREAMS")
            .ok()
            .filter(|s| !s.trim().is_empty()),
    })
}

/// 保存「我的模型源」：校验 → 加密私有 Key → 写 upstreams.json → 热重载模型池。
#[tauri::command]
pub fn gateway_upstreams_save(config: Value) -> Result<Value, AppError> {
    let channels = config.get("channels").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    if channels.len() > 20 {
        return Err(AppError::new("UPSTREAMS_LIMIT", "自定义模型源最多 20 个渠道"));
    }
    let old_channels = read_user_channels();
    let mut prepared: Vec<PreparedChannel> = Vec::with_capacity(channels.len());
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for ch in &channels {
        let p = prepare_channel(ch, &old_channels)?;
        let id = p.json["id"].as_str().unwrap_or("").to_string();
        if !seen.insert(id.clone()) {
            return Err(AppError::new(
                "UPSTREAMS_DUP",
                format!("渠道标识重复：{id}"),
            ));
        }
        prepared.push(p);
    }

    // 私有 Key：DPAPI 加密落盘（明文只在本次调用栈里存在）
    for p in &prepared {
        if let Some((r, k)) = &p.save_key {
            plugins::secret_save(r, k)?;
        }
        if let Some(r) = &p.clear_key {
            plugins::secret_clear(r);
        }
    }
    // 被删除渠道的旧密钥一并清理，避免 secrets/ 里留垃圾
    for oc in &old_channels {
        let oid = oc.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if !seen.contains(oid) {
            if let Some(r) = oc.get("apiKeyRef").and_then(|v| v.as_str()) {
                if !r.is_empty() {
                    plugins::secret_clear(r);
                }
            }
        }
    }

    let path = catalog::user_upstreams_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|e| AppError::internal().with_detail(format!("创建配置目录失败：{e}")))?;
    }
    let doc = json!({
        "version": 1,
        "channels": prepared.iter().map(|p| p.json.clone()).collect::<Vec<_>>(),
    });
    std::fs::write(
        &path,
        serde_json::to_string_pretty(&doc)
            .map_err(|e| AppError::internal().with_detail(format!("序列化模型源失败：{e}")))?,
    )
    .map_err(|e| AppError::internal().with_detail(format!("写入 upstreams.json 失败：{e}")))?;

    // 热重载：保存即生效，无需重启网关
    let pool_count = catalog::reload_pool();
    Ok(json!({
        "ok": true,
        "path": path.to_string_lossy(),
        "count": prepared.len(),
        "poolCount": pool_count,
        "envOverride": std::env::var("WTE_GATEWAY_UPSTREAMS")
            .ok()
            .filter(|s| !s.trim().is_empty()),
    }))
}

/// 获取网关外部固定 Key（供 Cursor / Cline 等外部 Agent 使用；不存在则生成）。
#[tauri::command]
pub fn gateway_external_key_get() -> Result<Value, AppError> {
    let key = gateway::external_key_get()
        .map_err(|e| AppError::new("GATEWAY_EXT_KEY", e))?;
    Ok(json!({
        "ok": true,
        "key": key,
        "baseUrl": gateway_base_url(),
        "model": "auto",
    }))
}

/// 轮换网关外部固定 Key（旧 Key 立即失效）。
#[tauri::command]
pub fn gateway_external_key_rotate() -> Result<Value, AppError> {
    let key = gateway::external_key_rotate()
        .map_err(|e| AppError::new("GATEWAY_EXT_KEY", e))?;
    Ok(json!({
        "ok": true,
        "key": key,
        "baseUrl": gateway_base_url(),
        "model": "auto",
    }))
}

/// 读取「是否允许 auto 使用用户私有（付费）渠道」。默认 false：平台只在免费池内调度。
#[tauri::command]
pub fn gateway_paid_channels_get() -> Value {
    json!({
        "ok": true,
        "allow": gateway::upstream::allow_paid_channels(),
    })
}

/// 测试用：读取「不限流」开关（只跳过本机网关的每日额度闸，鉴权不变）。
#[tauri::command]
pub fn gateway_test_unlimited_get() -> bool {
    gateway::test_unlimited()
}

/// 测试用：切换「不限流」开关；进程重启自动复原。发版时入口随开发终端隐藏。
#[tauri::command]
pub fn gateway_test_unlimited_set(enabled: bool) -> bool {
    gateway::set_test_unlimited(enabled)
}


/// 显式授权 / 撤销付费渠道参与 auto 调度（充值额度绝不在后台静默使用）。
#[tauri::command]
pub fn gateway_paid_channels_set(allow: bool) -> Value {
    gateway::upstream::set_allow_paid_channels(allow);
    json!({
        "ok": true,
        "allow": gateway::upstream::allow_paid_channels(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    /// 串行锁：`proxy_gateway_get_*` 两个测试都探测/占用 8787 端口，
    /// 并发执行会互相抢 mock server 的唯一 accept 连接（一个拿到响应、另一个撞上
    /// 已关闭连接报不可达），必须串行化避免 flaky。
    static PORT_LOCK: Mutex<()> = Mutex::new(());

    /// 路径规范化：兼容裸路径 / 完整 URL / 带端口前缀 / 空串。
    #[test]
    fn normalize_path_variants() {
        assert_eq!(normalize_gateway_path("/v1/multimodal/pair"), "/v1/multimodal/pair");
        assert_eq!(normalize_gateway_path("v1/usage"), "/v1/usage");
        // 完整 URL：剥离 127.0.0.1 前缀与端口
        assert_eq!(
            normalize_gateway_path("http://127.0.0.1:8787/v1/models"),
            "/v1/models"
        );
        // 裸「端口/路径」形态
        assert_eq!(normalize_gateway_path("8787/v1/health"), "/v1/health");
        // 空串 → 根
        assert_eq!(normalize_gateway_path(""), "/");
        assert_eq!(normalize_gateway_path("   "), "/");
    }

    /// 真实端口代理（8787 空闲时）：起本地微型 HTTP 服务器 → proxy_gateway_get 命中。
    /// 8787 已被占用（如测试机网关在跑）则跳过——不因环境误报。
    #[test]
    fn proxy_gateway_get_hits_local_server_when_free() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let _guard = PORT_LOCK.lock().unwrap_or_else(|e| e.into_inner());

        // 尝试独占 8787：失败说明被占（网关在跑/其它服务），跳过
        let listener = match TcpListener::bind("127.0.0.1:8787") {
            Ok(l) => l,
            Err(_) => {
                eprintln!("127.0.0.1:8787 已被占用，跳过 proxy 成功路径测试");
                return;
            }
        };
        let server = std::thread::spawn(move || {
            // proxy_gateway_get 会先 GET /health 校验平台指纹（含 "free-pool"），
            // 通过后才请求目标路径；因此 mock 必须能服务多次连接、按路径分派。
            // 最多服务 3 次连接后退出（正常流程是 /health + 目标路径共 2 次），
            // 保证 server.join() 一定返回，不让测试卡死。
            for stream in listener.incoming().flatten().take(2) {
                let mut sock = stream;
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf);
                let req = String::from_utf8_lossy(&buf);
                let is_health = req.lines().next().unwrap_or("").contains("GET /health");
                let body = if is_health {
                    r#"{"free-pool":true,"via":"proxy-test"}"#
                } else {
                    r#"{"via":"proxy-test"}"#
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes());
            }
        });

        let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
        let r = rt
            .block_on(proxy_gateway_get("/v1/test".to_string(), None))
            .expect("proxy 应成功命中本地服务器");
        assert_eq!(r["status"], 200, "应拿到 200：{r}");
        assert_eq!(r["port"], 8787, "应命中 8787：{r}");
        let body = r["body"].as_str().unwrap_or("");
        assert!(body.contains("proxy-test"), "body 应含服务器回显：{body}");

        let _ = server.join();
    }

    /// 真实网关在线时：proxy 命中 /v1/multimodal/pair 返回配对码结构（根治 Failed to fetch 的实证）。
    /// 8787-8789 都不可达（网关没起）则跳过，不误报。
    #[test]
    fn proxy_gateway_get_real_pair_if_gateway_online() {
        let _guard = PORT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
        let r = rt.block_on(proxy_gateway_get("/v1/multimodal/pair".to_string(), None));
        match r {
            Ok(v) => {
                let body = v["body"].as_str().unwrap_or("");
                // 防御：命中非真实网关（如本 crate 并发 mock 的 proxy-test 特征）
                // 或无 token 结构 → 判定网关未就绪，跳过不误报。
                if body.contains("\"via\":\"proxy-test\"") || !body.contains("\"token\"") {
                    eprintln!("8787 非真实网关（mock/无 token），跳过真实 pair 验证：{body}");
                    return;
                }
                assert_eq!(v["status"], 200, "真实网关应 200：{v}");
                // token 应为 8 位大写字母数字
                let tok = body
                    .split("\"token\":\"")
                    .nth(1)
                    .and_then(|s| s.split('"').next())
                    .unwrap_or("");
                assert_eq!(tok.len(), 8, "token 应为 8 位（8 位配对码）：{tok}");
            }
            Err(e) => {
                eprintln!("网关不在线，跳过真实 pair 验证：{e}");
            }
        }
    }

    /// V8.1：渠道标识必须能安全用作密钥文件名。
    #[test]
    fn channel_id_whitelist() {
        assert_eq!(sanitize_channel_id(" my-deepseek ").as_deref(), Some("my-deepseek"));
        assert_eq!(sanitize_channel_id("dashscope_2").as_deref(), Some("dashscope_2"));
        assert!(sanitize_channel_id("我的渠道").is_none(), "中文不能做文件名");
        assert!(sanitize_channel_id("a/b").is_none());
        assert!(sanitize_channel_id("").is_none());
        assert!(sanitize_channel_id(&"x".repeat(49)).is_none());
    }

    /// V8.1：新 Key → 只写引用并标记落盘；未改动 → 沿用旧引用；清空 → 清除。
    #[test]
    fn prepare_channel_handles_private_key_lifecycle() {
        let old = vec![json!({
            "id": "my-ds",
            "endpoint": "https://api.deepseek.com/v1/chat/completions",
            "apiKeyRef": "gateway-src-my-ds",
            "models": [{"id": "deepseek-chat"}]
        })];
        let models = json!([{ "id": "deepseek-chat", "name": "DeepSeek Chat", "vision": false }]);

        // ① 新填 Key：配置只写引用，明文交给 save_key 加密落盘
        let with_key = json!({
            "id": "my-ds", "endpoint": "https://api.deepseek.com/v1/chat/completions",
            "priority": 0, "apiKey": "sk-test-123", "models": models
        });
        let p = prepare_channel(&with_key, &old).expect("应通过校验");
        assert_eq!(p.json["apiKeyRef"], "gateway-src-my-ds");
        assert_eq!(p.save_key.as_ref().map(|(r, _)| r.as_str()), Some("gateway-src-my-ds"));
        assert!(!p.json.to_string().contains("sk-test-123"), "配置文件不得含明文 Key");

        // ② 不改 Key：沿用旧引用、不重复落盘
        let untouched = json!({
            "id": "my-ds", "endpoint": "https://api.deepseek.com/v1/chat/completions",
            "models": models
        });
        let p = prepare_channel(&untouched, &old).expect("应通过校验");
        assert_eq!(p.json["apiKeyRef"], "gateway-src-my-ds");
        assert!(p.save_key.is_none());

        // ③ 清空 Key：删引用 + 清密钥
        let cleared = json!({
            "id": "my-ds", "endpoint": "https://api.deepseek.com/v1/chat/completions",
            "clearKey": true, "models": models
        });
        let p = prepare_channel(&cleared, &old).expect("应通过校验");
        assert!(p.json.get("apiKeyRef").is_none());
        assert_eq!(p.clear_key.as_deref(), Some("gateway-src-my-ds"));
    }

    /// 私有渠道协议：显式 apiKind 原样保留；messages 端点缺省自动推断为 anthropic。
    #[test]
    fn prepare_channel_keeps_api_kind() {
        let models = json!([{ "id": "claude-3-5-sonnet-20241022" }]);
        let explicit = json!({
            "id": "local-claude",
            "endpoint": "http://127.0.0.1:8080/v1/messages",
            "apiKind": "anthropic",
            "models": models,
        });
        let p = prepare_channel(&explicit, &[]).expect("应通过校验");
        assert_eq!(p.json["apiKind"], "anthropic");

        let inferred = json!({
            "id": "local-claude-2",
            "endpoint": "http://127.0.0.1:8081/v1/messages",
            "models": models,
        });
        let p = prepare_channel(&inferred, &[]).expect("应通过校验");
        assert_eq!(p.json["apiKind"], "anthropic");

        let openai = json!({
            "id": "my-ds",
            "endpoint": "https://api.deepseek.com/v1/chat/completions",
            "models": models,
        });
        let p = prepare_channel(&openai, &[]).expect("应通过校验");
        assert_eq!(p.json["apiKind"], "openai");
    }

    /// V8.1：非法端点 / 空模型 / 保留模型名一律拒绝（前端与外部调用同口径）。
    #[test]
    fn prepare_channel_rejects_bad_config() {
        let models = json!([{ "id": "m1" }]);
        let bad_endpoint = json!({ "id": "x", "endpoint": "ftp://a", "models": models });
        assert!(prepare_channel(&bad_endpoint, &[]).is_err());

        let empty_models = json!({ "id": "x", "endpoint": "https://a.com/v1", "models": [] });
        assert!(prepare_channel(&empty_models, &[]).is_err());

        let reserved = json!({ "id": "x", "endpoint": "https://a.com/v1", "models": [{ "id": "auto" }] });
        assert!(prepare_channel(&reserved, &[]).is_err());
    }
}

/// 读取「允许公网访问」开关（默认关闭）。
#[tauri::command]
pub fn remote_access_get() -> Value {
    json!({
        "allowRemote": crate::gateway::remote_access::allow_remote(),
        "gatewayPort": crate::gateway::active_port(),
    })
}

/// 设置「允许公网访问」开关（落盘到 %APPDATA%\WebToExeLhm\remote_access.json）。
///
/// 语义：关闭时**局域网 / 本机 / Tailscale 100.64/10 仍然可用**，
/// 只有非可信来源（真实公网 IP 或端口映射进来的流量）被 403 拒绝。
#[tauri::command]
pub fn remote_access_set(allow: bool) -> Result<Value, String> {
    let cfg = crate::gateway::remote_access::set_allow_remote(allow)?;
    println!(
        "[WebToExeLhm] 公网访问开关 -> {}",
        if cfg.allow_remote { "允许" } else { "拒绝" }
    );
    Ok(json!({
        "allowRemote": cfg.allow_remote,
        "updatedAt": cfg.updated_at,
        "gatewayPort": crate::gateway::active_port(),
    }))
}
