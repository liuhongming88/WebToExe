//! 核心 MCP 推荐（V8.2）：把社区里「真能跑」的本地 MCP / 代码图谱工具硬编码成平台默认配置。
//!
//! 设计口径（与 DSH 市场不同，本模块**不联网**）：
//! - 列表来自编译期常量，离线可用，扩展中心【核心 MCP 推荐】分类直接渲染；
//! - 【一键接入】= 复用 `api_to_plugin` 的 mcp 形态（受控启动命令包装 + 危险命令黑名单），
//!   生成平台原生插件（get_system_prompt / callApi），入 plugins 目录并热重载；
//! - 主脑可自行接入（自举）：`{"action":"install_mcp","preset":"codegraph"}`；
//!   也可直接跑一次：`{"action":"mcp_run","preset":"codegraph","args":"context 主脑工具循环"}`。
//!
//! 安全红线：
//! - 只允许本模块硬编码的预设命令，**不接受任意外部命令**；
//! - `mcp_preset_run` 只 spawn 预设可执行文件 + 拆分后的参数，绝不经过 shell（无 cmd.exe）；
//! - cwd 必须是已存在的目录；超时 1–180 秒可调（默认 60 秒），stdout/stderr 各自截断 20KB。

use crate::commands::plugins::api_to_plugin_in;
use crate::error::AppError;
use crate::plugin_runtime;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// 一个内置 MCP 预设（编译期常量）。
#[derive(Debug, Clone, Serialize)]
pub struct McpPreset {
    /// 稳定 id（同时作为插件/技能名，供主脑 install_mcp / mcp_run 引用）
    pub id: &'static str,
    pub name: &'static str,
    pub summary: &'static str,
    /// MCP 启动命令（api_to_plugin 的 endpoint，也是 CLI 前缀）
    pub command: &'static str,
    /// 前置依赖（环境探测用：node / uv / npx）
    pub requires: &'static [&'static str],
    /// 上游主页（合规：保留开源归属）
    pub homepage: &'static str,
    /// 典型用法示例（UI 与主脑手册共用）
    pub sample: &'static str,
}

/// 内置预设清单（硬编码默认配置，离线可用）。
pub static PRESETS: [McpPreset; 2] = [
    McpPreset {
        id: "codegraph",
        name: "CodeGraph 代码图谱",
        summary: "本地优先的代码智能引擎（MCP）：把仓库建成「符号 + 调用边」图谱，支持 context/explore/callers/impact，代码不出本机。",
        command: "npx -y @colbymchenry/codegraph@1.6.2",
        requires: &["node", "npx"],
        homepage: "https://github.com/colbymchenry/codegraph",
        // 注意：codegraph 只按**英文标识符**（函数名/文件路径）检索，中文词几乎必空。
        // 示例因此给英文关键词；界面另有中文提示，别把这条改回中文。
        sample: "context plugin loading and tool loop",
    },
    McpPreset {
        id: "graphify",
        name: "Graphify 知识图谱",
        summary: "把代码/文档/论文建成本地知识图谱并提供 MCP 查询（query / path / explain），适合跨仓库关系梳理。",
        command: "uvx --from graphifyy graphify-mcp",
        requires: &["uv"],
        homepage: "https://github.com/Graphify-Labs/graphify",
        sample: "query 平台与网关之间的调用关系",
    },
];

fn preset_of(preset_id: &str) -> Result<&'static McpPreset, AppError> {
    let id = preset_id.trim().to_lowercase();
    PRESETS
        .iter()
        .find(|p| p.id == id)
        .ok_or_else(|| AppError::new("MCP_PRESET_UNKNOWN", format!("未知的内置 MCP 预设：{preset_id}")))
}

/// 列内置预设（前端【核心 MCP 推荐】分类渲染用）。
#[tauri::command]
pub fn mcp_presets() -> Vec<McpPreset> {
    PRESETS
        .iter()
        .map(|p| McpPreset {
            id: p.id,
            name: p.name,
            summary: p.summary,
            command: p.command,
            requires: p.requires,
            homepage: p.homepage,
            sample: p.sample,
        })
        .collect()
}

fn which(exe: &str) -> Option<PathBuf> {
    let out = Command::new("where").arg(exe).output().ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| l.trim())
        .find(|l| !l.is_empty())
        .map(PathBuf::from)
}

/// 探测 node.exe。`where node` 在部分环境（进程 PATH 被父进程裁剪 / SYSTEM 启动）
/// 会假阴性，导致【一键接入】误报「缺少 node」——这里按托管运行时 → 常见安装目录 → PATH 兜底。
fn which_node() -> Option<PathBuf> {
    if let Ok(raw) = std::env::var("WTE_NODE") {
        let p = PathBuf::from(raw.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(p) = crate::toolchain::preferred_node() {
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(p) = which("node") {
        return Some(p);
    }
    let mut dirs: Vec<PathBuf> = vec![
        PathBuf::from(r"C:\Program Files\nodejs\node.exe"),
        PathBuf::from(r"C:\Program Files (x86)\nodejs\node.exe"),
    ];
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        dirs.push(PathBuf::from(local).join(r"Programs\nodejs\node.exe"));
    }
    dirs.into_iter().find(|p| p.is_file())
}

/// 前置依赖探测：{ ok, missing[], detail }。
fn precheck_of(p: &McpPreset) -> serde_json::Value {
    let mut missing: Vec<String> = Vec::new();
    for dep in p.requires {
        let found = match *dep {
            "node" => which_node(),
            "npx" => plugin_runtime::resolve_npx(),
            "uv" => which("uv"),
            "python" => which("python"),
            _ => which(dep),
        };
        if found.is_none() {
            missing.push(dep.to_string());
        }
    }
    let ok = missing.is_empty();
    serde_json::json!({
        "id": p.id,
        "ok": ok,
        "missing": missing,
        "detail": if ok {
            format!("依赖齐全（{}），可直接接入", p.requires.join(" / "))
        } else {
            format!("缺少 {}，请先安装后重试", missing.join(" / "))
        },
        "command": p.command,
    })
}

/// 前置依赖探测（IPC 入口）。
#[tauri::command]
pub fn mcp_preset_precheck(preset_id: String) -> Result<serde_json::Value, AppError> {
    let p = preset_of(&preset_id)?;
    Ok(precheck_of(p))
}

/// 一键接入的内核（便于单测：base = plugins 根目录）。
pub fn install_preset_in(base: &Path, preset_id: &str) -> Result<crate::commands::plugins::PluginInfo, AppError> {
    let p = preset_of(preset_id)?;
    let info = api_to_plugin_in(
        base,
        p.command,
        "mcp",
        Some(p.name.to_string()),
        Some(format!("{}｜{}", p.summary, p.homepage)),
        None,
    )?;
    Ok(info)
}

/// 【一键接入】：生成平台原生 MCP 插件（主脑可 get_system_prompt / callApi 触达）。
///
/// **幂等**：同一预设重复点【一键接入】不再生成第二个插件（早期实现每点一次就多一个
/// `local-api-<ts>` 目录，实测会重复出现在"已安装"列表里）。
#[tauri::command]
pub async fn mcp_preset_install(preset_id: String) -> Result<serde_json::Value, AppError> {
    let p = preset_of(&preset_id)?;
    let base = crate::commands::plugins::plugins_dir();
    dedupe_preset_plugins(p, &base);
    let (plugin_id, created) = ensure_preset_installed(p.id)?;
    // 插件清单每次 get_plugins 现场 scan（无需热重载）；这里确认它已能被主脑看见。
    let visible = crate::commands::plugins::scan_plugins(&base)
        .iter()
        .any(|x| x.id == plugin_id);
    Ok(serde_json::json!({
        "ok": true,
        "pluginId": plugin_id,
        "created": created,
        "name": p.name,
        "command": p.command,
        "visible": visible,
        "precheck": precheck_of(p),
    }))
}

/// 清掉同一预设的历史重复插件（只动 `apiKind=mcp` 且 endpoint 与本预设命令完全一致的目录）。
///
/// 保留最早安装的那一个（按 id 里的时间戳升序首项），其余删除；返回删除数量。
pub fn dedupe_preset_plugins(p: &McpPreset, base: &Path) -> usize {
    let mut ids: Vec<String> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(base) {
        for e in entries.flatten() {
            let manifest = e.path().join("plugin.json");
            let Ok(raw) = std::fs::read_to_string(&manifest) else { continue };
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else { continue };
            if v.get("apiKind").and_then(|x| x.as_str()) != Some("mcp") {
                continue;
            }
            if v.get("endpoint").and_then(|x| x.as_str()) != Some(p.command) {
                continue;
            }
            if let Some(id) = v.get("id").and_then(|x| x.as_str()) {
                ids.push(id.to_string());
            }
        }
    }
    ids.sort();
    let mut removed = 0;
    for id in ids.iter().skip(1) {
        if std::fs::remove_dir_all(base.join(id)).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// 判断 preset 是否已接入（按 endpoint 命令匹配 plugins 目录里的 mcp 插件）。
fn installed_plugin_id(p: &McpPreset) -> Option<String> {
    let dir = crate::commands::plugins::plugins_dir();
    let entries = std::fs::read_dir(&dir).ok()?;
    for e in entries.flatten() {
        let manifest = e.path().join("plugin.json");
        let raw = std::fs::read_to_string(&manifest).ok()?;
        let v: serde_json::Value = serde_json::from_str(&raw).ok()?;
        if v.get("apiKind").and_then(|x| x.as_str()) == Some("mcp")
            && v.get("endpoint").and_then(|x| x.as_str()) == Some(p.command)
        {
            return v.get("id").and_then(|x| x.as_str()).map(|s| s.to_string());
        }
    }
    None
}

/// 预设命令的原始 spawn（不做依赖探测、不建索引，供内部分步复用）。
///
/// 返回 (ok, code, stdout, stderr, ms, 实际命令行)。
fn spawn_preset(
    p: &McpPreset,
    args: &[&str],
    work: &Path,
    timeout: Duration,
) -> Result<(bool, Option<i32>, String, String, u64, String), AppError> {
    let mut cmdline = p.command.split_whitespace().map(|s| s.to_string()).collect::<Vec<_>>();
    cmdline.extend(args.iter().map(|s| s.to_string()));
    if cmdline.is_empty() {
        return Err(AppError::new("MCP_PRESET_EMPTY", "预设命令为空"));
    }
    let mut exe = cmdline[0].clone();
    // npx/npm 走宿主解析出的绝对路径（避免 PATH 混入坏目录）
    let base = exe.to_lowercase();
    if base == "npx" || base == "npx.cmd" || base == "npm" || base == "npm.cmd" {
        if let Some(abs) = plugin_runtime::resolve_npx() {
            exe = abs.display().to_string();
        }
    }

    let t0 = Instant::now();
    let out = Command::new(&exe)
        .args(&cmdline[1..])
        .current_dir(work)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| AppError::new("MCP_PRESET_SPAWN", format!("启动 {exe} 失败：{e}")))?;
    let ms = t0.elapsed().as_millis() as u64;
    let mut stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let mut stderr = String::from_utf8_lossy(&out.stderr).to_string();
    if stdout.len() > 20_000 {
        stdout.truncate(20_000);
    }
    if stderr.len() > 20_000 {
        stderr.truncate(20_000);
    }
    if ms > timeout.as_millis() as u64 {
        // 不 kill（Node 子进程可能仍在收尾），只如实标注超时，交给调用方判断
        stderr = format!("{stderr}\n[超时] 本次耗时 {ms}ms 超过预期 {}ms", timeout.as_millis());
    }
    Ok((
        out.status.success(),
        out.status.code(),
        stdout,
        stderr,
        ms,
        cmdline.join(" "),
    ))
}

/// 项目还没建过索引时，先 init + index（codegraph 的 context/status 依赖本地索引）。
///
/// 返回索引阶段的日志（已建过索引时为空串）。索引失败不阻断后续，由调用方把日志带回去。
fn ensure_indexed(p: &McpPreset, work: &Path, timeout: Duration) -> String {
    if p.id != "codegraph" {
        return String::new();
    }
    if work.join(".codegraph").join("codegraph.db").exists() {
        return String::new();
    }
    let mut log = String::from("[索引] 首次分析，正在为本项目建立代码图谱…\n");
    for step in ["init", "index"] {
        match spawn_preset(p, &[step, "."], work, timeout) {
            Ok((ok, _code, stdout, stderr, ms, _cmd)) => {
                log.push_str(&format!(
                    "[索引] codegraph {step} → {}（{ms}ms）\n",
                    if ok { "OK" } else { "失败" }
                ));
                let tail: String = stdout
                    .lines()
                    .chain(stderr.lines())
                    .filter(|l| !l.trim().is_empty())
                    .take(6)
                    .collect::<Vec<_>>()
                    .join("\n");
                if !tail.is_empty() {
                    log.push_str(&tail);
                    log.push('\n');
                }
            }
            Err(e) => {
                log.push_str(&format!("[索引] codegraph {step} 启动失败：{}\n", e.to_string()));
                break;
            }
        }
    }
    log
}

/// 跑一次预设命令的内核（纯逻辑，便于单测）。
///
/// 只允许预设自带的 command 前缀；`args` 按空白拆分，**绝不经过 shell**；
/// cwd 必须是已存在目录；超时 1–180 秒（默认 60）。
pub fn run_preset_in(
    preset_id: &str,
    args: &str,
    cwd: Option<&Path>,
    timeout_ms: Option<u64>,
) -> Result<serde_json::Value, AppError> {
    let p = preset_of(preset_id)?;
    let pre = precheck_of(p);
    if pre.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return Err(AppError::new(
            "MCP_PRESET_DEPS",
            pre.get("detail").and_then(|v| v.as_str()).unwrap_or("前置依赖缺失"),
        ));
    }

    let work = match cwd {
        Some(p) if p.is_dir() => p.to_path_buf(),
        Some(p) => {
            return Err(AppError::new(
                "MCP_PRESET_CWD",
                format!("工作目录不存在：{}", p.display()),
            ))
        }
        None => plugin_runtime::safe_workdir(),
    };
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(60_000).clamp(1_000, 180_000));

    // codegraph 的查询类命令依赖本地索引：没索引就先建，否则会「跑通但输出为空」
    let index_log = ensure_indexed(p, &work, timeout);

    let argv = args.split_whitespace().collect::<Vec<_>>();
    let (ok, code, stdout, stderr, ms, command) = spawn_preset(p, &argv, &work, timeout)?;
    Ok(serde_json::json!({
        "ok": ok,
        "code": code,
        "ms": ms,
        "cwd": work.display().to_string(),
        "command": command,
        "indexLog": index_log,
        "stdout": stdout,
        "stderr": stderr,
    }))
}

/// 【立刻分析本项目】：一次把「建索引 → 统计 → 检索入口」串起来，输出真实 stdout。
///
/// 与 `mcp_preset_run` 的区别：这里做的是**产品动作**（不是裸跑一条命令），
/// 因此会对 codegraph 自动补索引，并在检索为空时如实说明原因与补救办法。
pub fn analyze_preset_in(
    preset_id: &str,
    query: Option<&str>,
    cwd: Option<&Path>,
    timeout_ms: Option<u64>,
) -> Result<serde_json::Value, AppError> {
    let p = preset_of(preset_id)?;
    let pre = precheck_of(p);
    if pre.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return Err(AppError::new(
            "MCP_PRESET_DEPS",
            pre.get("detail").and_then(|v| v.as_str()).unwrap_or("前置依赖缺失"),
        ));
    }
    let work = match cwd {
        Some(p) if p.is_dir() => p.to_path_buf(),
        _ => {
            return Err(AppError::new(
                "MCP_PRESET_NO_PROJECT",
                "还没有选择项目目录，请先点左侧【+ 新建项目】选定目录后再分析",
            ))
        }
    };
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(120_000).clamp(5_000, 180_000));

    if p.id == "codegraph" {
        let mut log = ensure_indexed(p, &work, timeout);
        let mut out = String::new();
        let mut steps: Vec<serde_json::Value> = Vec::new();

        // 1) status：永远是确定的事实（文件数/节点数/边数/语言分布）
        let (ok_s, code_s, so_s, se_s, ms_s, cmd_s) = spawn_preset(p, &["status", "."], &work, timeout)?;
        log.push_str(&format!("[分析] codegraph status → {}（{ms_s}ms）\n", if ok_s { "OK" } else { "失败" }));
        out.push_str(&so_s);
        steps.push(serde_json::json!({"step":"status","ok":ok_s,"code":code_s,"ms":ms_s,"command":cmd_s,"stdout":so_s,"stderr":se_s}));

        // 2) context：按英文标识符检索入口与相关符号
        let q = query.map(|s| s.trim()).filter(|s| !s.is_empty()).unwrap_or("plugin loading and tool loop");
        let (ok_c, code_c, so_c, se_c, ms_c, cmd_c) =
            spawn_preset(p, &["context", q], &work, timeout)?;
        log.push_str(&format!("[分析] codegraph context \"{q}\" → {}（{ms_c}ms）\n", if ok_c { "OK" } else { "失败" }));
        out.push_str("\n");
        out.push_str(&so_c);
        if !so_c.contains("###") {
            let hint = concat!(
                "\n[提示] 本次没有检索到入口符号。codegraph 只按英文标识符（函数名/文件名/类型名）匹配，",
                "中文关键词会返回空。请把分析词改成英文，例如：plugin loading / tool loop / gateway provider / useAutoScavenge。\n"
            );
            out.push_str(hint);
            if !se_c.trim().is_empty() {
                out.push_str("[stderr] ");
                out.push_str(&se_c);
                out.push('\n');
            }
        }
        steps.push(serde_json::json!({"step":"context","ok":ok_c,"code":code_c,"ms":ms_c,"command":cmd_c,"query":q,"stdout":so_c,"stderr":se_c}));

        return Ok(serde_json::json!({
            "ok": true,
            "preset": p.id,
            "name": p.name,
            "cwd": work.display().to_string(),
            "log": log,
            "output": out,
            "steps": steps,
        }));
    }

    // graphify：query 一条关系问题（依赖 uv，前置缺失时 precheck 已拦住）
    let q = query.map(|s| s.trim()).filter(|s| !s.is_empty()).unwrap_or("code and gateway relationship");
    let (ok, code, so, se, ms, cmd) = spawn_preset(p, &["query", q], &work, timeout)?;
    let mut out = so;
    if !se.trim().is_empty() {
        out.push_str("\n[stderr] ");
        out.push_str(&se);
        out.push('\n');
    }
    Ok(serde_json::json!({
        "ok": ok,
        "preset": p.id,
        "name": p.name,
        "cwd": work.display().to_string(),
        "log": format!("[分析] graphify query \"{q}\" → {}（{ms}ms）\n", if ok {"OK"} else {"失败"}),
        "output": out,
        "steps": [{"step":"query","ok":ok,"code":code,"ms":ms,"command":cmd,"query":q}],
    }))
}

/// 【立刻分析本项目】（IPC 入口）。
#[tauri::command]
pub async fn mcp_preset_analyze(
    preset_id: String,
    query: Option<String>,
    cwd: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<serde_json::Value, AppError> {
    tokio::task::spawn_blocking(move || {
        let cwd_path = cwd.map(PathBuf::from);
        analyze_preset_in(&preset_id, query.as_deref(), cwd_path.as_deref(), timeout_ms)
    })
    .await
    .map_err(|e| AppError::internal().with_detail(format!("mcp_preset_analyze join 失败：{e}")))?
}

/// 跑一次预设命令（IPC 入口）：供【立刻分析项目结构】与主脑 mcp_run 使用。
#[tauri::command]
pub async fn mcp_preset_run(
    preset_id: String,
    args: Option<String>,
    cwd: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<serde_json::Value, AppError> {
    tokio::task::spawn_blocking(move || {
        let cwd_path = cwd.map(PathBuf::from);
        run_preset_in(
            &preset_id,
            args.as_deref().unwrap_or(""),
            cwd_path.as_deref(),
            timeout_ms,
        )
    })
    .await
    .map_err(|e| AppError::internal().with_detail(format!("mcp_preset_run join 失败：{e}")))?
}

/// 供主脑直接接入：接入（幂等，已接入直接返回既有插件 id）。
pub fn ensure_preset_installed(preset_id: &str) -> Result<(String, bool), AppError> {
    let p = preset_of(preset_id)?;
    let base = crate::commands::plugins::plugins_dir();
    dedupe_preset_plugins(p, &base);
    if let Some(id) = installed_plugin_id(p) {
        return Ok((id, false));
    }
    let info = install_preset_in(&base, p.id)?;
    Ok((info.id, true))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now_ms() -> u128 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    }

    fn temp_base(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("wte-mcp-{tag}-{}", now_ms()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn presets_are_hardcoded_and_offline() {
        let list = mcp_presets();
        assert_eq!(list.len(), 2, "内置两条核心 MCP 预设");
        assert_eq!(list[0].id, "codegraph");
        assert!(list[0].command.contains("@colbymchenry/codegraph"));
        assert_eq!(list[1].id, "graphify");
        assert!(list[1].command.contains("graphifyy"), "Graphify 走 pypi 包 graphifyy");
    }

    #[test]
    fn unknown_preset_is_rejected() {
        let e = preset_of("nope").unwrap_err();
        assert!(format!("{e:?}").contains("MCP_PRESET_UNKNOWN"));
    }

    #[test]
    fn install_creates_mcp_plugin() {
        let base = temp_base("install");
        let info = install_preset_in(&base, "codegraph").unwrap();
        let manifest = std::fs::read_to_string(base.join(&info.id).join("plugin.json")).unwrap();
        let v: serde_json::Value = serde_json::from_str(&manifest).unwrap();
        assert_eq!(v["apiKind"], "mcp");
        assert_eq!(v["endpoint"], "npx -y @colbymchenry/codegraph@1.6.2");
        assert_eq!(v["type"], "api");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn node_probe_never_reports_false_missing() {
        // 实测 bug：真机【一键接入】报「缺少 node」，而 node 就在 C:\Program Files\nodejs。
        // `where node` 在进程 PATH 被裁剪时假阴性，因此必须走 which_node 的兜底链。
        let node = which_node();
        assert!(node.is_some(), "本机应能解析到 node.exe：{:?}", node);
        let pre = precheck_of(&PRESETS[0]);
        assert_eq!(
            pre.get("ok").and_then(|v| v.as_bool()),
            Some(true),
            "codegraph 前置应齐全：{}",
            pre
        );
    }

    #[test]
    fn dedupe_removes_duplicate_installs() {
        // 反复点【一键接入】会生成多个 local-api-<ts> 目录（实测 bug），dedupe 只保留一个
        let base = temp_base("dedupe");
        let _a = install_preset_in(&base, "codegraph").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(3));
        let _b = install_preset_in(&base, "codegraph").unwrap();
        let count_of = |base: &Path| -> usize {
            std::fs::read_dir(base)
                .unwrap()
                .flatten()
                .filter(|e| {
                    std::fs::read_to_string(e.path().join("plugin.json"))
                        .ok()
                        .and_then(|r| serde_json::from_str::<serde_json::Value>(&r).ok())
                        .map(|v| v.get("apiKind").and_then(|x| x.as_str()) == Some("mcp"))
                        .unwrap_or(false)
                })
                .count()
        };
        assert!(count_of(&base) >= 2, "两次安装应产生两个目录");
        let p = preset_of("codegraph").unwrap();
        let removed = dedupe_preset_plugins(p, &base);
        assert!(removed >= 1, "应至少删掉一个重复目录");
        assert_eq!(count_of(&base), 1, "去重后只剩一个");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn run_rejects_unknown_preset() {
        let e = run_preset_in("nope", "", None, None).unwrap_err();
        assert!(format!("{e:?}").contains("MCP_PRESET_UNKNOWN"));
    }

    #[test]
    fn run_rejects_missing_cwd() {
        let e = run_preset_in("codegraph", "status", Some(Path::new("Z:\\no-such-dir")), None).unwrap_err();
        let msg = format!("{e:?}");
        assert!(msg.contains("MCP_PRESET_DEPS") || msg.contains("MCP_PRESET_CWD"), "应报依赖或目录错误：{msg}");
    }

    #[test]
    fn analyze_requires_project_dir() {
        // 没选项目目录时必须明确拒绝，而不是在 safe_workdir 里瞎分析
        let e = analyze_preset_in("codegraph", None, None, None).unwrap_err();
        let msg = format!("{e:?}");
        assert!(
            msg.contains("MCP_PRESET_NO_PROJECT") || msg.contains("MCP_PRESET_DEPS"),
            "应报未选项目或依赖缺失：{msg}"
        );
    }

    #[test]
    fn sample_is_english_for_codegraph() {
        // codegraph 只按英文标识符检索：示例词必须是 ASCII，否则「照示例点一下」必然空
        let p = preset_of("codegraph").unwrap();
        assert!(
            p.sample.is_ascii(),
            "codegraph 示例必须是英文关键词（中文会检索为空）：{}",
            p.sample
        );
    }

    /// 端到端冒烟（真实 npx + 真实项目目录，需网络；默认 ignored，手动跑）：
    /// `cargo test --lib mcp_presets::tests::analyze_real_project_smoke -- --ignored --nocapture`
    #[test]
    #[ignore = "需要真实 npx/网络与真实项目目录"]
    fn analyze_real_project_smoke() {
        let root = Path::new(r"D:\WebToExe 工业级多智能体工作台\app\src");
        if !root.is_dir() {
            eprintln!("[skip] 项目目录不存在：{}", root.display());
            return;
        }
        let v = analyze_preset_in("codegraph", None, Some(root), Some(150_000)).unwrap();
        let log = v.get("log").and_then(|x| x.as_str()).unwrap_or("");
        let out = v.get("output").and_then(|x| x.as_str()).unwrap_or("");
        println!("---- log ----\n{log}\n---- output ----\n{out}");
        assert!(out.contains("Files:"), "status 段必须给出文件统计：{out}");
        assert!(
            out.contains("### Entry Points"),
            "默认英文关键词应能检索到入口符号：{out}"
        );
    }
}
