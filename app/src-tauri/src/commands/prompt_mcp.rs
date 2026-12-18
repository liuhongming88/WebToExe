//! commands/prompt_mcp.rs — prompts.chat 提示词库接入（V8.0 生态王牌）。
//!
//! # 技术路线：方案一（MCP 远程 HTTP 端点）
//!
//! prompts.chat 的 MCP 端点是**远程无状态 HTTP 服务**：
//! `POST https://prompts.chat/api/mcp`（标准 JSON-RPC，**搜索无需 key**，每次 POST 直接
//! 返回 plain JSON，无 SSE/会话）。因此**不需要**任何额外环境（无 npx / 无 Node / 无 MCP
//! 服务器二进制），直接用 WebToExe 已有的 reqwest 构造 JSON-RPC `tools/call` 调用。
//! → 零重型依赖、零体积增量，不破坏 10MB 极简安装包红线。
//!
//! # 为什么不用方案二（CLI）/ 方案三（SQLite FTS5）
//!
//! - 方案二（本地 `npx @fkadev/prompts.chat-mcp`）需要 Node>=18 + npx 拉包，有环境与体积风险；
//! - 方案三（CSV 导入 SQLite FTS5）有 ~10.5MB 体积增量 + 需引入 rusqlite/sqlx（Cargo.toml
//!   当前无任何 SQLite 依赖，违反「不引重型依赖」红线）；
//! - MCP 端点实测可用（tools/list 返回 search_prompts / get_prompt，tools/call 返回结构化结果）。
//!
//! # 协议
//!
//! `tools/call` search_prompts：
//! ```json
//! {"jsonrpc":"2.0","id":1,"method":"tools/call",
//!  "params":{"name":"search_prompts","arguments":{"query":"code review","limit":10}}}
//! ```
//! 响应 `result.content[0].text` 为 JSON 字符串：`{query,count,prompts[],nextCursor}`。

use crate::error::AppError;
use serde::Serialize;
use serde_json::Value;

/// prompts.chat MCP 端点（远程无状态 HTTP，搜索无需 key）
const MCP_URL: &str = "https://prompts.chat/api/mcp";
/// 请求超时
const TIMEOUT_SECS: u64 = 20;
/// 单次最多返回条数（MCP schema 上限 50）
const MAX_LIMIT: u32 = 50;

/// 单条命中（字段与 MCP outputSchema 对齐，camelCase 输出）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptHit {
    pub id: String,
    pub slug: String,
    pub title: String,
    pub description: Option<String>,
    #[serde(rename = "type")]
    pub prompt_type: String,
    pub author: String,
    pub category: Option<String>,
    pub tags: Vec<String>,
    pub votes: u64,
    pub content_preview: Option<String>,
    pub link: Option<String>,
}

/// 搜索返回（ok=false 时 error 为可读原因，前端直接展示）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptSearchResult {
    pub ok: bool,
    pub query: String,
    pub count: u64,
    pub prompts: Vec<PromptHit>,
    pub next_cursor: Option<String>,
    pub error: Option<String>,
    pub elapsed_ms: u64,
}

/// 构造 JSON-RPC tools/call 请求体。
fn build_call(name: &str, arguments: Value) -> Value {
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": { "name": name, "arguments": arguments },
    })
}

/// 构造 HTTP 客户端（UA + 超时，**走系统代理**）。
/// 注意：与 fetch_raw_text 的 no_proxy 直连不同——实测 prompts.chat 在无代理直连下
/// 20s 超时（该站点所在网络需经 HTTP_PROXY=127.0.0.1:60006 才可达），而去掉 no_proxy
/// 让 reqwest 读环境代理后正常（与 curl 实测一致）。GitHub/Gitee 才用直连。
fn client() -> Result<reqwest::Client, AppError> {
    reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) WebToExeLhm/v8.0.0")
        .timeout(std::time::Duration::from_secs(TIMEOUT_SECS))
        .build()
        .map_err(|e| AppError::new("PROMPT_HTTP_INIT", format!("构建 HTTP 客户端失败：{e}")))
}

/// 向 MCP 端点发送一次 JSON-RPC 请求，返回顶层 JSON。
async fn mcp_call(client: &reqwest::Client, body: &Value) -> Result<Value, AppError> {
    let resp = client
        .post(MCP_URL)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream")
        .json(body)
        .send()
        .await
        .map_err(|e| AppError::new("PROMPT_HTTP_FAIL", format!("请求 prompts.chat 失败：{e}")))?;
    if !resp.status().is_success() {
        return Err(AppError::new(
            "PROMPT_HTTP_STATUS",
            format!("prompts.chat 返回 HTTP {}", resp.status().as_u16()),
        ));
    }
    resp.json::<Value>()
        .await
        .map_err(|e| AppError::new("PROMPT_PARSE_FAIL", format!("解析 MCP 响应失败：{e}")))
}

/// 从 MCP tools/call 响应提取 content[0].text（JSON 字符串），再解析为 Value。
fn extract_content_json(resp: &Value) -> Result<Value, AppError> {
    let content = resp
        .get("result")
        .and_then(|r| r.get("content"))
        .and_then(|c| c.as_array())
        .ok_or_else(|| {
            let msg = resp
                .get("error")
                .and_then(|e| e.get("message").and_then(|m| m.as_str()))
                .unwrap_or("MCP 响应缺少 result.content");
            AppError::new("PROMPT_MCP_ERROR", msg.to_string())
        })?;
    let text = content
        .iter()
        .find(|c| c.get("type").and_then(|t| t.as_str()) == Some("text"))
        .and_then(|c| c.get("text"))
        .and_then(|t| t.as_str())
        .ok_or_else(|| AppError::new("PROMPT_MCP_ERROR", "MCP 响应缺少 text content"))?;
    serde_json::from_str::<Value>(text)
        .map_err(|e| AppError::new("PROMPT_PARSE_FAIL", format!("解析搜索结果失败：{e}")))
}

/// 解析单条命中（容错：缺字段给默认，绝不整体失败）。
fn parse_hit(v: &Value) -> PromptHit {
    let s = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
    let opt_s = |k: &str| v.get(k).and_then(|x| x.as_str()).map(|s| s.to_string());
    let tags = v
        .get("tags")
        .and_then(|t| t.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    PromptHit {
        id: s("id"),
        slug: s("slug"),
        title: s("title"),
        description: opt_s("description"),
        prompt_type: s("type"),
        author: s("author"),
        category: opt_s("category"),
        tags,
        votes: v.get("votes").and_then(|x| x.as_u64()).unwrap_or(0),
        content_preview: opt_s("contentPreview"),
        link: opt_s("link"),
    }
}

/// prompt_search({ query, limit?, type?, category?, tag?, cursor? }) -> PromptSearchResult
///
/// 通过 prompts.chat MCP 端点搜索提示词（标准 JSON-RPC tools/call，无需 key）。
/// 纯 HTTP 无状态：零额外环境、零体积增量。失败返回 ok=false + error（不抛 IPC 异常）。
#[tauri::command]
pub async fn prompt_search(
    query: String,
    limit: Option<u32>,
    prompt_type: Option<String>,
    category: Option<String>,
    tag: Option<String>,
    cursor: Option<String>,
) -> Result<PromptSearchResult, AppError> {
    let started = std::time::Instant::now();
    let q = query.trim().to_string();
    if q.is_empty() {
        return Ok(PromptSearchResult {
            ok: false,
            query: q,
            count: 0,
            prompts: vec![],
            next_cursor: None,
            error: Some("搜索词不能为空".to_string()),
            elapsed_ms: 0,
        });
    }
    let lim = limit.unwrap_or(10).clamp(1, MAX_LIMIT);

    let mut arguments = serde_json::json!({ "query": q, "limit": lim });
    if let Some(t) = prompt_type.as_deref().filter(|t| !t.trim().is_empty()) {
        arguments["type"] = serde_json::json!(t);
    }
    if let Some(c) = category.as_deref().filter(|c| !c.trim().is_empty()) {
        arguments["category"] = serde_json::json!(c);
    }
    if let Some(t) = tag.as_deref().filter(|t| !t.trim().is_empty()) {
        arguments["tag"] = serde_json::json!(t);
    }
    if let Some(cur) = cursor.as_deref().filter(|c| !c.trim().is_empty()) {
        arguments["cursor"] = serde_json::json!(cur);
    }

    let client = match client() {
        Ok(c) => c,
        Err(e) => {
            return Ok(PromptSearchResult {
                ok: false,
                query: q,
                count: 0,
                prompts: vec![],
                next_cursor: None,
                error: Some(e.message.clone()),
                elapsed_ms: started.elapsed().as_millis() as u64,
            })
        }
    };

    let body = build_call("search_prompts", arguments);
    let data = match mcp_call(&client, &body).await {
        Ok(d) => d,
        Err(e) => {
            return Ok(PromptSearchResult {
                ok: false,
                query: q,
                count: 0,
                prompts: vec![],
                next_cursor: None,
                error: Some(e.message.clone()),
                elapsed_ms: started.elapsed().as_millis() as u64,
            })
        }
    };
    let inner = match extract_content_json(&data) {
        Ok(v) => v,
        Err(e) => {
            return Ok(PromptSearchResult {
                ok: false,
                query: q,
                count: 0,
                prompts: vec![],
                next_cursor: None,
                error: Some(e.message.clone()),
                elapsed_ms: started.elapsed().as_millis() as u64,
            })
        }
    };

    let count = inner.get("count").and_then(|x| x.as_u64()).unwrap_or(0);
    let next_cursor = inner
        .get("nextCursor")
        .and_then(|x| x.as_str())
        .map(|s| s.to_string());
    let prompts: Vec<PromptHit> = inner
        .get("prompts")
        .and_then(|p| p.as_array())
        .map(|arr| arr.iter().map(parse_hit).collect())
        .unwrap_or_default();

    Ok(PromptSearchResult {
        ok: true,
        query: q,
        count,
        prompts,
        next_cursor,
        error: None,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

/// prompt_get 返回（ok=false 时 error 为可读原因；content 为提示词全文）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptGetResult {
    pub ok: bool,
    pub content: String,
    pub error: Option<String>,
}

/// 从 get_prompt 响应里宽容提取全文：顶层 content / prompt.content / data.content 都认。
fn extract_prompt_content(v: &Value) -> Option<String> {
    let pick = |x: &Value| {
        x.get("content")
            .and_then(|c| c.as_str())
            .map(|s| s.to_string())
            .filter(|s| !s.trim().is_empty())
    };
    pick(v)
        .or_else(|| v.get("prompt").and_then(pick))
        .or_else(|| v.get("data").and_then(pick))
}

/// prompt_get({ slug, id? }) -> PromptGetResult
///
/// 拉取单条提示词全文（MCP get_prompt，无需 key）。搜索接口只回 contentPreview，
/// 「一键存为技能」必须拿全文，否则存进去的是半截提示词。
/// slug 优先；slug 未命中且给了 id 时再试 id。失败返回 ok=false（不抛 IPC 异常）。
#[tauri::command]
pub async fn prompt_get(slug: String, id: Option<String>) -> Result<PromptGetResult, AppError> {
    let fail = |msg: String| PromptGetResult {
        ok: false,
        content: String::new(),
        error: Some(msg),
    };
    let slug = slug.trim().to_string();
    let id = id.unwrap_or_default().trim().to_string();
    if slug.is_empty() && id.is_empty() {
        return Ok(fail("缺少提示词 slug / id".to_string()));
    }
    let client = match client() {
        Ok(c) => c,
        Err(e) => return Ok(fail(e.message.clone())),
    };
    // 依次尝试 slug / id 两种参数名（MCP schema 以 slug 为主，id 兜底）
    let mut attempts: Vec<Value> = Vec::new();
    if !slug.is_empty() {
        attempts.push(serde_json::json!({ "slug": slug }));
    }
    if !id.is_empty() {
        attempts.push(serde_json::json!({ "id": id }));
    }
    let mut last_err = "未能获取提示词全文".to_string();
    for args in attempts {
        let body = build_call("get_prompt", args);
        let data = match mcp_call(&client, &body).await {
            Ok(d) => d,
            Err(e) => {
                last_err = e.message.clone();
                continue;
            }
        };
        let inner = match extract_content_json(&data) {
            Ok(v) => v,
            Err(e) => {
                last_err = e.message.clone();
                continue;
            }
        };
        if let Some(content) = extract_prompt_content(&inner) {
            return Ok(PromptGetResult {
                ok: true,
                content,
                error: None,
            });
        }
        last_err = "响应里没有提示词全文（content 字段缺失）".to_string();
    }
    Ok(fail(last_err))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_call_has_expected_shape() {
        let body = build_call(
            "search_prompts",
            serde_json::json!({"query": "code", "limit": 5}),
        );
        assert_eq!(body["method"], "tools/call");
        assert_eq!(body["params"]["name"], "search_prompts");
        assert_eq!(body["params"]["arguments"]["query"], "code");
        assert_eq!(body["params"]["arguments"]["limit"], 5);
    }

    #[test]
    fn parse_hit_tolerates_missing_fields() {
        let v = serde_json::json!({"id": "a", "slug": "b", "title": "t", "type": "TASTE", "author": "x"});
        let hit = parse_hit(&v);
        assert_eq!(hit.id, "a");
        assert_eq!(hit.title, "t");
        assert_eq!(hit.prompt_type, "TASTE");
        assert!(hit.tags.is_empty());
        assert_eq!(hit.votes, 0);
        assert!(hit.content_preview.is_none());
    }

    #[test]
    fn extract_content_json_reads_text_and_unwraps() {
        // 模拟 MCP tools/call 响应：content[0].text 是 JSON 字符串
        let inner = serde_json::json!({"query":"code","count":1,"prompts":[],"nextCursor":"Mg"});
        let resp = serde_json::json!({
            "result": { "content": [{ "type": "text", "text": inner.to_string() }] }
        });
        let out = extract_content_json(&resp).unwrap();
        assert_eq!(out["count"], 1);
        assert_eq!(out["nextCursor"], "Mg");
    }

    #[test]
    fn extract_content_json_reports_mcp_error() {
        let resp = serde_json::json!({ "error": { "message": "bad request" } });
        let err = extract_content_json(&resp).unwrap_err();
        assert_eq!(err.code, "PROMPT_MCP_ERROR");
        assert!(err.message.contains("bad request"));
    }

    #[test]
    fn limit_is_clamped() {
        assert_eq!(50u32.clamp(1, MAX_LIMIT), 50);
        assert_eq!(0u32.clamp(1, MAX_LIMIT), 1);
        assert_eq!(10u32.clamp(1, MAX_LIMIT), 10);
    }

    #[test]
    fn extract_prompt_content_reads_top_level_and_nested() {
        let top = serde_json::json!({"content": "全文 A"});
        assert_eq!(extract_prompt_content(&top).as_deref(), Some("全文 A"));
        let nested = serde_json::json!({"prompt": {"content": "全文 B"}});
        assert_eq!(extract_prompt_content(&nested).as_deref(), Some("全文 B"));
        let data = serde_json::json!({"data": {"content": "全文 C"}});
        assert_eq!(extract_prompt_content(&data).as_deref(), Some("全文 C"));
        // 空串 / 缺字段一律 None（调用方据此降级到预览内容）
        assert!(extract_prompt_content(&serde_json::json!({"content": "  "})).is_none());
        assert!(extract_prompt_content(&serde_json::json!({"title": "x"})).is_none());
    }

    /// 联网实测（#[ignore]）：确认 prompt_search 经真实 MCP 端点返回结果。
    /// 手动跑：cargo test --lib prompt_mcp::tests::live_prompt_search -- --ignored
    #[tokio::test]
    #[ignore = "requires-net: 需联网，本地手动执行验证"]
    async fn live_prompt_search() {
        let r = prompt_search("code review".into(), Some(3), None, None, None, None)
            .await
            .unwrap();
        assert!(r.ok, "live search failed: {:?}", r.error);
        assert!(r.count > 0, "count should be > 0");
        assert!(!r.prompts.is_empty(), "prompts should not be empty");
        assert!(
            !r.prompts[0].title.trim().is_empty(),
            "title should not be empty"
        );
        eprintln!(
            "live_prompt_search OK: query={} count={} first={} elapsed={}ms",
            r.query, r.count, r.prompts[0].title, r.elapsed_ms
        );
    }
}
