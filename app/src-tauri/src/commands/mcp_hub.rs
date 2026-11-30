//! MCP Hub：把已安装的 MCP 插件统一编目、列工具、按工具名路由。
//!
//! 不重造协议：真正的 JSON-RPC over stdio 已在 `api_to_plugin` 生成的 index.mjs 里，
//! 这里只做「发现 → tools/list → 按 tool 找到 server → tools/call」的调度层，
//! 让主脑/前端不必知道工具挂在哪个 MCP 服务上。
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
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
    /// V9.0：是否用户注册的**外部自定义** MCP Server（可删除；预设不可删）
    pub custom: bool,
}

/// 用户注册的外部 MCP Server（落盘 `mcp_custom_servers.json`）。
///
/// 只保存注册信息；真正执行仍复用 `api_to_plugin_in` 生成的平台原生插件，
/// 因此 tools/list / tools/call 与内置预设完全同构。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCustomServer {
    pub id: String,
    pub name: String,
    /// 可执行文件（如 `npx` / `node` / `C:\xxx\server.exe`），不含参数
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub description: String,
}

fn custom_store_file() -> Option<PathBuf> {
    dirs::data_dir().map(|d| d.join("WebToExeLhm").join("mcp_custom_servers.json"))
}

fn read_custom_store(path: &Path) -> Vec<McpCustomServer> {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice::<Vec<McpCustomServer>>(&b).ok())
        .unwrap_or_default()
}

fn write_custom_store(path: &Path, list: &[McpCustomServer]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let data = serde_json::to_vec_pretty(list)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    std::fs::write(path, data)
}

/// 当前已注册的自定义 server id 集合（给编目标 custom 用）。
fn custom_ids() -> HashSet<String> {
    custom_store_file()
        .map(|p| read_custom_store(&p).into_iter().map(|c| c.id).collect())
        .unwrap_or_default()
}

/// 注册自定义外部 MCP Server 的内核（base/store 可注入，便于单测）。
///
/// 安全：命令必须是不含空格的可执行文件；参数/环境变量结构化写入 plugin.json，
/// 由适配器 spawn（不经 shell），危险命令仍由适配器运行时黑名单拦截。
pub fn custom_add_in(
    base: &Path,
    store: &Path,
    name: &str,
    command: &str,
    args: Vec<String>,
    env: HashMap<String, String>,
    description: &str,
) -> Result<McpCustomServer, String> {
    let command = command.trim().to_string();
    if command.is_empty() {
        return Err("请填写 MCP 启动命令（可执行文件，如 npx / node / C:\\xxx\\server.exe）".into());
    }
    if command.split_whitespace().count() > 1 {
        return Err("「命令」只填可执行文件；参数请填到 args（每行一个）".into());
    }
    let name = if name.trim().is_empty() {
        Path::new(&command)
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "自定义 MCP".into())
    } else {
        name.trim().to_string()
    };
    let desc = if description.trim().is_empty() {
        format!("自定义外部 MCP Server：{command} {}", args.join(" "))
    } else {
        description.trim().to_string()
    };

    let info = crate::commands::plugins::api_to_plugin_in(
        base,
        &command,
        "mcp",
        Some(name.clone()),
        Some(desc.clone()),
        None,
    )
    .map_err(|e| e.message)?;

    // 结构化补写 args/env（预设同构：适配器读到 mcpArgs / env 才会注入）。
    let manifest_path = base.join(&info.id).join("plugin.json");
    if let Ok(raw) = std::fs::read_to_string(&manifest_path) {
        if let Ok(mut v) = serde_json::from_str::<Value>(&raw) {
            if !args.is_empty() {
                v["mcpArgs"] = json!(args);
            }
            if !env.is_empty() {
                v["env"] = json!(env);
            }
            if let Ok(s) = serde_json::to_string_pretty(&v) {
                let _ = std::fs::write(&manifest_path, s);
            }
        }
    }

    let record = McpCustomServer {
        id: info.id.clone(),
        name,
        command,
        args,
        env,
        description: desc,
    };
    let mut list = read_custom_store(store);
    list.retain(|c| c.id != record.id);
    list.push(record.clone());
    write_custom_store(store, &list).map_err(|e| format!("保存自定义 MCP 记录失败：{e}"))?;
    Ok(record)
}

/// 删除自定义外部 MCP Server 的内核。
pub fn custom_remove_in(base: &Path, store: &Path, server_id: &str) -> Result<(), String> {
    let id = server_id.trim();
    // 只允许删除本模块生成的 local-api-* 目录，且必须就在 plugins 根下（防路径穿越）。
    if !id.starts_with("local-api-") || id.contains(['/', '\\', '.']) {
        return Err(format!("不是可删除的自定义 MCP 服务：{server_id}"));
    }
    let dir = base.join(id);
    if dir.is_dir() {
        std::fs::remove_dir_all(&dir).map_err(|e| format!("删除插件目录失败：{e}"))?;
    }
    let mut list = read_custom_store(store);
    list.retain(|c| c.id != id);
    write_custom_store(store, &list).map_err(|e| format!("更新自定义 MCP 记录失败：{e}"))?;
    // 工具缓存里指向该 server 的条目一并清掉，避免路由到已删服务。
    if let Ok(mut c) = cache().lock() {
        c.retain(|_, (sid, _)| sid != id);
    }
    Ok(())
}

/// 注册自定义外部 MCP Server（UI：名称 / 命令 / 参数 / 环境变量）。
#[tauri::command]
pub async fn mcp_hub_custom_add(
    name: String,
    command: String,
    args: Option<Vec<String>>,
    env: Option<HashMap<String, String>>,
    description: Option<String>,
) -> Result<McpCustomServer, String> {
    let base = crate::commands::plugins::plugins_dir();
    let store = custom_store_file().ok_or_else(|| "无法解析应用数据目录".to_string())?;
    custom_add_in(
        &base,
        &store,
        &name,
        &command,
        args.unwrap_or_default(),
        env.unwrap_or_default(),
        description.as_deref().unwrap_or(""),
    )
}

/// 删除自定义外部 MCP Server。
#[tauri::command]
pub fn mcp_hub_custom_remove(server_id: String) -> Result<(), String> {
    let base = crate::commands::plugins::plugins_dir();
    let store = custom_store_file().ok_or_else(|| "无法解析应用数据目录".to_string())?;
    custom_remove_in(&base, &store, &server_id)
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

/// 工具索引落盘（`mcp_tool_index.json`）：tools/list 的产物跨进程持久化，
/// 供主脑 system prompt 注入「真实可调工具」，避免它只能猜工具名。
fn index_file() -> Option<PathBuf> {
    dirs::data_dir().map(|d| d.join("WebToExeLhm").join("mcp_tool_index.json"))
}

type IndexStore = HashMap<String, Vec<McpToolInfo>>;

fn read_index() -> IndexStore {
    index_file()
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice::<IndexStore>(&b).ok())
        .unwrap_or_default()
}

fn save_index(server: &McpHubServer, tools: &[McpToolInfo]) {
    let Some(path) = index_file() else { return };
    let mut store = read_index();
    store.insert(server.id.clone(), tools.to_vec());
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(s) = serde_json::to_vec_pretty(&store) {
        let _ = std::fs::write(path, s);
    }
}

/// 给主脑 system prompt 的「外部工具清单」段落。
///
/// 来源只有两处：已挂服务 + 已扫描索引。绝不编造工具名——索引为空时
/// 只列服务并明确要求先扫描，主脑据此不会假装调用成功。
pub fn external_tool_digest(limit: usize) -> String {
    let servers = installed_servers();
    if servers.is_empty() {
        return String::new();
    }
    let index = read_index();
    let mut lines: Vec<String> = Vec::new();
    let mut total = 0usize;
    for s in &servers {
        let Some(tools) = index.get(&s.id) else { continue };
        for t in tools {
            if total >= limit {
                break;
            }
            total += 1;
            let desc: String = t.description.chars().take(90).collect();
            lines.push(format!(
                "- `{}` — {}（服务：{}）",
                t.name,
                desc.replace('\n', " ").trim(),
                s.name
            ));
        }
        if total >= limit {
            break;
        }
    }
    let mut out = String::from("\n\n### 外部工具（MCP Hub · 真实声明）\n");
    out.push_str("调用格式：{\"action\":\"mcp_tool\",\"tool\":\"<工具名>\",\"arguments\":{...}}。工具名必须来自下列清单，禁止臆造；未知工具按真实报错处理。\n");
    if lines.is_empty() {
        let names: Vec<String> = servers
            .iter()
            .map(|s| format!("{}（{}）", s.name, s.id))
            .collect();
        out.push_str(&format!(
            "已挂载但尚未扫描工具的服务：{}。需要工具名时先让用户点「扫描工具」，或调用 mcp_hub_tools 扫描后再用。\n",
            names.join("、")
        ));
        return out;
    }
    out.push_str(&lines.join("\n"));
    out.push('\n');
    out
}

/// 扫描 plugins/ 下所有 `apiKind == "mcp"` 的插件（读原始 plugin.json，
/// 因为 scan_plugins 的公开结构不暴露 apiKind/endpoint）。
fn installed_servers() -> Vec<McpHubServer> {
    let base = crate::commands::plugins::plugins_dir();
    let Ok(entries) = std::fs::read_dir(&base) else {
        return Vec::new();
    };
    let custom = custom_ids();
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
            custom: custom.contains(&id),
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
            custom: false,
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
    save_index(&server, &tools);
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

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_base(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "wte-mcp-hub-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// V9.0 自定义外部 MCP：注册 → plugin.json 带 mcpArgs/env → 删除（含记录）。
    #[test]
    fn custom_server_round_trip_and_remove() {
        let base = temp_base("custom");
        let store = base.join("store").join("custom.json");
        let mut env = HashMap::new();
        env.insert("GITHUB_TOKEN".to_string(), "secret-value".to_string());

        let rec = custom_add_in(
            &base,
            &store,
            "我的 MCP",
            "node",
            vec!["server.js".into(), "a b".into()],
            env,
            "",
        )
        .expect("注册应成功");
        assert!(rec.id.starts_with("local-api-"), "自定义插件 id：{}", rec.id);

        let raw = std::fs::read_to_string(base.join(&rec.id).join("plugin.json")).unwrap();
        let v: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(v["apiKind"], "mcp");
        assert_eq!(v["endpoint"], "node", "endpoint 只存可执行文件");
        assert_eq!(v["mcpArgs"][1], "a b", "参数可含空格");
        assert_eq!(v["env"]["GITHUB_TOKEN"], "secret-value", "env 必须结构化落盘");

        let list = read_custom_store(&store);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "我的 MCP");

        custom_remove_in(&base, &store, &rec.id).expect("删除应成功");
        assert!(!base.join(&rec.id).exists(), "插件目录应被删除");
        assert!(read_custom_store(&store).is_empty(), "记录应被删除");
        assert!(
            custom_remove_in(&base, &store, "../evil").is_err(),
            "路径穿越必须拒绝"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn custom_command_with_spaces_is_rejected() {
        let base = temp_base("custom-bad");
        let store = base.join("s.json");
        let e = custom_add_in(
            &base,
            &store,
            "",
            "npx -y foo",
            vec![],
            HashMap::new(),
            "",
        )
        .unwrap_err();
        assert!(e.contains("可执行文件"), "应提示命令只填可执行文件：{e}");
        let _ = std::fs::remove_dir_all(&base);
    }
}
