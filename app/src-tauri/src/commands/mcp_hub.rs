//! MCP Hub：把已安装的 MCP 插件统一编目、列工具、按工具名路由。
//!
//! 不重造协议：真正的 JSON-RPC over stdio 已在 `api_to_plugin` 生成的 index.mjs 里，
//! 这里只做「发现 → tools/list → 按 tool 找到 server → tools/call」的调度层，
//! 让主脑/前端不必知道工具挂在哪个 MCP 服务上。
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::AppHandle;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpHubServer {
    pub id: String,
    pub name: String,
    pub description: String,
    pub endpoint: String,
    pub installed: bool,
    pub enabled: bool,
    pub tools: Vec<McpToolInfo>,
    pub tool_count: usize,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolInfo {
    pub name: String,
    pub description: String,
    #[serde(default)]
    pub input_schema: Option<Value>,
    pub server_id: String,
    pub server_name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpRouteResult {
    pub server_id: String,
    pub server_name: String,
    pub tool: String,
    pub result: Value,
    pub ms: u128,
}

type ToolCache = HashMap<String, (String, Instant)>;
static TOOL_CACHE: OnceLock<Mutex<ToolCache>> = OnceLock::new();

fn cache() -> &'static Mutex<ToolCache> {
    TOOL_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 扫描 plugins/ 下所有 `apiKind == "mcp"` 的插件（读原始 plugin.json，
/// 因为 scan_plugins 的公开结构不暴露 apiKind/endpoint）。
fn installed_servers() -> Vec<McpHubServer> {
    let base = crate::commands::plugins::plugins_dir();
    let Ok(entries) = std::fs::read_dir(&base) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for e in entries.flatten() {
        let dir = e.path();
        if !dir.is_dir() {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(dir.join("plugin.json")) else {
            continue;
        };
        let Ok(m) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if m["apiKind"].as_str() != Some("mcp") {
            continue;
        }
        let id = m["id"].as_str().unwrap_or("").trim().to_string();
        if id.is_empty() {
            continue;
        }
        out.push(McpHubServer {
            id: id.clone(),
            name: m["name"].as_str().unwrap_or(&id).to_string(),
            description: m["description"].as_str().unwrap_or("").to_string(),
            endpoint: m["endpoint"].as_str().unwrap_or("").to_string(),
            installed: true,
            enabled: m["enabled"].as_bool().unwrap_or(true),
            tools: Vec::new(),
            tool_count: 0,
            error: None,
        });
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

async fn list_tools(app: &AppHandle, server: &McpHubServer) -> Result<Vec<McpToolInfo>, String> {
    let params = crate::plugin_runtime::CallPluginParams {
        plugin_id: server.id.clone(),
        method: "callApi".into(),
        params: json!({ "method": "tools/list" }),
        id: None,
        stream_event: None,
    };
    let res = crate::commands::plugins::call_plugin_method(app.clone(), params)
        .await
        .map_err(|e| e.message)?;
    if !res.ok {
        return Err(res
            .error
            .map(|e| e.message)
            .unwrap_or_else(|| "MCP 调用失败".into()));
    }
    let out = res.result.unwrap_or(Value::Null);
    if out["ok"].as_bool() == Some(false) {
        return Err(out["error"].as_str().unwrap_or("MCP tools/list 失败").to_string());
    }
    let tools = out["json"]["tools"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    Ok(tools
        .into_iter()
        .filter_map(|t| {
            let name = t["name"].as_str()?.trim().to_string();
            if name.is_empty() {
                return None;
            }
            Some(McpToolInfo {
                name,
                description: t["description"].as_str().unwrap_or("").to_string(),
                input_schema: t.get("inputSchema").cloned(),
                server_id: server.id.clone(),
                server_name: server.name.clone(),
            })
        })
        .collect())
}

/// 列出 MCP Hub 编目：已安装服务 + 内置但未安装的预设。
#[tauri::command]
pub fn mcp_hub_servers() -> Vec<McpHubServer> {
    let mut out = installed_servers();
    // 内置预设：未安装的也列出来，前端可一键挂载。
    for p in crate::commands::mcp_presets::mcp_presets() {
        if out.iter().any(|s| s.id == p.id) {
            continue;
        }
        out.push(McpHubServer {
            id: p.id.to_string(),
            name: p.name.to_string(),
            description: p.summary.to_string(),
            endpoint: p.command.to_string(),
            installed: false,
            enabled: true,
            tools: Vec::new(),
            tool_count: 0,
            error: None,
        });
    }
    out
}

/// 扫某个 MCP 服务的 tools/list（会 spawn 一次 MCP 进程，慢但准确）。
#[tauri::command]
pub async fn mcp_hub_tools(
    app: AppHandle,
    server_id: String,
) -> Result<Vec<McpToolInfo>, String> {
    let server = installed_servers()
        .into_iter()
        .find(|s| s.id == server_id)
        .ok_or_else(|| format!("未找到已安装的 MCP 服务：{server_id}"))?;
    let tools = list_tools(&app, &server).await?;
    let mut c = cache().lock().map_err(|_| "工具缓存锁失效".to_string())?;
    for t in &tools {
        c.insert(t.name.clone(), (server.id.clone(), Instant::now()));
    }
    Ok(tools)
}

/// 统一路由：给工具名 + 参数，自动找到挂载该工具的 MCP 服务并 tools/call。
/// 也支持显式 server_id（跳过发现，直连）。
#[tauri::command]
pub async fn mcp_hub_route(
    app: AppHandle,
    tool: String,
    arguments: Option<Value>,
    server_id: Option<String>,
) -> Result<McpRouteResult, String> {
    let tool = tool.trim().to_string();
    if tool.is_empty() {
        return Err("请提供 MCP 工具名".into());
    }
    let args = arguments.unwrap_or_else(|| json!({}));
    let started = Instant::now();
    let servers = installed_servers();

    let target = if let Some(sid) = server_id.as_deref() {
        servers
            .iter()
            .find(|s| s.id == sid && s.enabled)
            .cloned()
            .ok_or_else(|| format!("MCP 服务不可用：{sid}"))?
    } else {
        // 先查缓存；缓存过期或服务已卸载则重新发现。
        let cached = {
            let c = cache().lock().map_err(|_| "工具缓存锁失效".to_string())?;
            c.get(&tool)
                .filter(|(_, t)| t.elapsed() < Duration::from_secs(120))
                .cloned()
        };
        if let Some((sid, _)) = cached {
            if let Some(s) = servers.iter().find(|s| s.id == sid && s.enabled) {
                s.clone()
            } else {
                discover_server(&app, &servers, &tool).await?
            }
        } else {
            discover_server(&app, &servers, &tool).await?
        }
    };

    let params = crate::plugin_runtime::CallPluginParams {
        plugin_id: target.id.clone(),
        method: "callApi".into(),
        params: json!({ "tool": tool, "arguments": args }),
        id: None,
        stream_event: None,
    };
    let res = crate::commands::plugins::call_plugin_method(app.clone(), params)
        .await
        .map_err(|e| e.message)?;
    let result = res.result.unwrap_or(Value::Null);
    if !res.ok || result["ok"].as_bool() == Some(false) {
        let msg = result["error"]
            .as_str()
            .map(|s| s.to_string())
            .or_else(|| res.error.map(|e| e.message))
            .unwrap_or_else(|| "MCP tools/call 失败".into());
        return Err(msg);
    }
    Ok(McpRouteResult {
        server_id: target.id,
        server_name: target.name,
        tool,
        result,
        ms: started.elapsed().as_millis(),
    })
}

async fn discover_server(
    app: &AppHandle,
    servers: &[McpHubServer],
    tool: &str,
) -> Result<McpHubServer, String> {
    let mut errors = Vec::new();
    for s in servers.iter().filter(|s| s.enabled) {
        match list_tools(app, s).await {
            Ok(tools) => {
                let hit = tools.iter().any(|t| t.name == tool);
                if hit {
                    if let Ok(mut c) = cache().lock() {
                        for t in &tools {
                            c.insert(t.name.clone(), (s.id.clone(), Instant::now()));
                        }
                    }
                    return Ok(s.clone());
                }
            }
            Err(e) => errors.push(format!("{}: {e}", s.name)),
        }
    }
    let detail = if errors.is_empty() {
        String::new()
    } else {
        format!("（探测失败：{}）", errors.join("；"))
    };
    Err(format!(
        "没有 MCP 服务提供工具「{tool}」{detail}。先在 MCP 页一键挂载对应服务。"
    ))
}

/// 一键挂载内置 MCP 预设，并预取工具列表（失败不影响挂载结果）。
#[tauri::command]
pub async fn mcp_hub_mount(app: AppHandle, preset_id: String) -> Result<Value, String> {
    let mounted = crate::commands::mcp_presets::mcp_preset_install(preset_id)
        .await
        .map_err(|e| e.message)?;
    let plugin_id = mounted["pluginId"]
        .as_str()
        .or_else(|| mounted["plugin_id"].as_str())
        .unwrap_or("")
        .to_string();
    if !plugin_id.is_empty() {
        if let Some(server) = installed_servers().into_iter().find(|s| s.id == plugin_id) {
            if let Ok(tools) = list_tools(&app, &server).await {
                if let Ok(mut c) = cache().lock() {
                    for t in &tools {
                        c.insert(t.name.clone(), (server.id.clone(), Instant::now()));
                    }
                }
            }
        }
    }
    Ok(mounted)
}
