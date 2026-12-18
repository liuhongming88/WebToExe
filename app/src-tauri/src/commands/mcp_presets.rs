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
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// 一个内置 MCP 预设（编译期常量）。
#[derive(Debug, Clone, Serialize)]
pub struct McpPreset {
    /// 稳定 id（同时作为插件/技能名，供主脑 install_mcp / mcp_run 引用）
    pub id: &'static str,
    pub name: &'static str,
    pub summary: &'static str,
    /// MCP 服务启动命令（stdio JSON-RPC；作为插件 endpoint，是真 MCP 服务）
    pub command: &'static str,
    /// CLI 前缀（【立刻分析】与主脑 mcp_run 用，一次性执行、不启动服务）
    pub cli: &'static str,
    /// 前置依赖（环境探测用：node / uv / npx）
    pub requires: &'static [&'static str],
    /// 上游主页（合规：保留开源归属）
    pub homepage: &'static str,
    /// 典型用法示例（UI 与主脑手册共用）
    pub sample: &'static str,
}

/// 内置预设清单（硬编码默认配置，离线可用）。
pub static PRESETS: [McpPreset; 5] = [
    McpPreset {
        id: "codegraph",
        name: "CodeGraph 代码图谱",
        summary: "本地优先的代码智能引擎（MCP）：把仓库建成「符号 + 调用边」图谱，支持 context/explore/callers/impact，代码不出本机。",
        // 真 MCP：codegraph 自带 `serve --mcp`（stdio JSON-RPC），不是「跑一条 CLI 就当 MCP」。
        command: "npx -y @colbymchenry/codegraph@1.6.2 serve --mcp",
        cli: "npx -y @colbymchenry/codegraph@1.6.2",
        requires: &["node", "npx"],
        homepage: "https://github.com/colbymchenry/codegraph",
        // codegraph 的检索层只认英文标识符；中文由平台在 analyze/mcp_run 前自动映射。
        sample: "context plugin loading and tool loop",
    },
    McpPreset {
        id: "graphify",
        name: "Graphify 知识图谱",
        summary: "把代码/文档/论文建成本地知识图谱并提供 MCP 查询（query / path / explain），适合跨仓库关系梳理。",
        // 真 MCP：graphifyy 包自带 graphify-mcp 控制台入口（stdio）。
        command: "uvx --from graphifyy graphify-mcp",
        cli: "uvx --from graphifyy graphify",
        // 依赖二选一：uv 直接用；没有 uv 时平台用 Python venv + pip 兜底。
        requires: &["uv"],
        homepage: "https://github.com/Graphify-Labs/graphify",
        sample: "query 平台与网关之间的调用关系",
    },
    McpPreset {
        id: "context7",
        name: "Context7 最新文档",
        summary: "实时拉取任意库的最新官方文档与代码示例（resolve-library-id + query-docs），让主脑写代码时读到「当前版本」的 API，不被过期记忆误导。",
        // 真 MCP：upstash/context7 自带 stdio JSON-RPC 服务入口。
        command: "npx -y @upstash/context7-mcp",
        cli: "npx -y @upstash/context7-mcp",
        requires: &["node", "npx"],
        homepage: "https://github.com/Upstash/context7",
        sample: "query 当前版本 Tauri v2 的 window effect 用法",
    },
    McpPreset {
        id: "fetch",
        name: "Fetch 网页抓取",
        summary: "把任意 URL 抓成 Markdown 文本，供主脑读网页/文档/接口说明（官方 @modelcontextprotocol/server-fetch）。",
        // 真 MCP：官方 fetch 服务器（stdio），子命令 fetch 一次性抓取。
        command: "npx -y @modelcontextprotocol/server-fetch",
        cli: "npx -y @modelcontextprotocol/server-fetch",
        requires: &["node", "npx"],
        homepage: "https://github.com/modelcontextprotocol/servers",
        sample: "fetch https://tauri.app/docs 提取 v2 关键能力",
    },
    McpPreset {
        id: "memory",
        name: "Memory 本地知识图",
        summary: "在本地建一张持久化知识图谱（实体/关系/搜索），跨会话记住项目约定与决策（官方 @modelcontextprotocol/server-memory）。",
        // 真 MCP：官方 memory 服务器（stdio），落盘本地 graph.json。
        command: "npx -y @modelcontextprotocol/server-memory",
        cli: "npx -y @modelcontextprotocol/server-memory",
        requires: &["node", "npx"],
        homepage: "https://github.com/modelcontextprotocol/servers",
        sample: "remember 本项目网关默认端口 8787；search 网关",
    },
];

fn preset_of(preset_id: &str) -> Result<&'static McpPreset, AppError> {
    let id = preset_id.trim().to_lowercase();
    PRESETS.iter().find(|p| p.id == id).ok_or_else(|| {
        AppError::new(
            "MCP_PRESET_UNKNOWN",
            format!("未知的内置 MCP 预设：{preset_id}"),
        )
    })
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
            cli: p.cli,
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

/// 探测 python.exe（uv 缺失时 Graphify 的兜底运行时）。
fn which_python() -> Option<PathBuf> {
    if let Ok(raw) = std::env::var("WTE_PYTHON") {
        let p = PathBuf::from(raw.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    for name in ["python", "python3"] {
        if let Some(p) = which(name) {
            return Some(p);
        }
    }
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let base = PathBuf::from(local).join("Programs").join("Python");
        if let Ok(rd) = std::fs::read_dir(&base) {
            for e in rd.flatten() {
                let p = e.path().join("python.exe");
                if p.is_file() {
                    cands.push(p);
                }
            }
        }
    }
    for c in [r"C:\Python312\python.exe", r"C:\Python311\python.exe"] {
        let p = PathBuf::from(c);
        if p.is_file() {
            cands.push(p);
        }
    }
    // 版本目录名升序 → 取最新
    cands.sort();
    cands.pop()
}

/// Python 的「用户级 Scripts」目录（pip install --user 会把 graphify.exe 放这里）。
fn user_scripts_dir(py: &Path) -> Option<PathBuf> {
    let out = Command::new(py)
        .args([
            "-c",
            "import sysconfig;print(sysconfig.get_path('scripts','nt_user'))",
        ])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(PathBuf::from(s))
    }
}

/// 定位已安装的 graphify 控制台脚本目录（含 graphify.exe / graphify-mcp.exe）。
fn graphify_scripts_dir(py: Option<&Path>) -> Option<PathBuf> {
    if let Ok(raw) = std::env::var("WTE_GRAPHIFY_SCRIPTS") {
        let p = PathBuf::from(raw.trim());
        if p.join("graphify.exe").is_file() {
            return Some(p);
        }
    }
    if let Some(py) = py {
        if let Some(dir) = user_scripts_dir(py) {
            if dir.join("graphify.exe").is_file() {
                return Some(dir);
            }
        }
    }
    if let Some(p) = which("graphify") {
        if let Some(dir) = p.parent() {
            if dir.join("graphify-mcp.exe").is_file() {
                return Some(dir.to_path_buf());
            }
        }
    }
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(appdata) = std::env::var("APPDATA") {
        let base = PathBuf::from(appdata).join("Python");
        if let Ok(rd) = std::fs::read_dir(&base) {
            for e in rd.flatten() {
                roots.push(e.path().join("Scripts"));
            }
        }
    }
    roots.into_iter().find(|d| d.join("graphify.exe").is_file())
}

/// Graphify 的运行形态：uvx 直跑，或 pip --user 装出的控制台脚本。
#[derive(Debug, Clone)]
enum GraphifyKind {
    Uvx(PathBuf),
    /// pip --user 形态：`dir` 是 Scripts 目录，`py` 是该包真正所属的解释器（可能拿不到）。
    ///
    /// 为什么不直接用 `dir/graphify.exe`：pip 生成的 console script 在 Windows 上是
    /// 「shebang 走 PATH 的 python」的小启动器 —— 一旦 PATH 上的 `python` 不是装
    /// graphifyy 的那一个（例如同时装了另一个 Python），就会 `No module named 'graphify'`，
    /// 表现为「命令跑完了但输出没有图谱」。改用 `py -m graphify` 明确钉死解释器（P-9 环境耦合）。
    Scripts {
        py: Option<PathBuf>,
        dir: PathBuf,
    },
}

/// 从 `%APPDATA%\Roaming\Python\Python3xx\Scripts` 反推标准的解释器路径
/// （`%LOCALAPPDATA%\Programs\Python\Python3xx\python.exe`）；推不出就返回 None。
fn scripts_py_interpreter(dir: &Path) -> Option<PathBuf> {
    let tag = dir.parent()?.file_name()?.to_string_lossy().to_string(); // e.g. Python312
    let local = std::env::var("LOCALAPPDATA").ok()?;
    let p = Path::new(&local)
        .join("Programs")
        .join("Python")
        .join(&tag)
        .join("python.exe");
    if p.is_file() {
        Some(p)
    } else {
        None
    }
}

static GRAPHIFY_KIND: OnceLock<Mutex<Option<GraphifyKind>>> = OnceLock::new();

fn graphify_cached() -> Option<GraphifyKind> {
    GRAPHIFY_KIND
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|g| g.clone())
}

fn graphify_store(kind: &GraphifyKind) {
    if let Ok(mut g) = GRAPHIFY_KIND.get_or_init(|| Mutex::new(None)).lock() {
        *g = Some(kind.clone());
    }
}

/// 解析 Graphify 运行形态。
///
/// 优先级：uvx（官方推荐）→ 已装好的 graphify.exe → `pip install --user graphifyy`（兜底）。
/// `install=false` 时不做任何安装动作（precheck / 只读探测用）。
fn graphify_kind(install: bool) -> Result<GraphifyKind, AppError> {
    if let Some(k) = graphify_cached() {
        return Ok(k);
    }
    if let Some(uvx) = which("uvx") {
        let k = GraphifyKind::Uvx(uvx);
        graphify_store(&k);
        return Ok(k);
    }
    let py = which_python();
    if let Some(dir) = graphify_scripts_dir(py.as_deref()) {
        // 优先用「该包所属解释器」的绝对路径：先按 Scripts 目录反推，再退回 PATH 上的 python。
        let interp = scripts_py_interpreter(&dir).or(py.clone());
        let k = GraphifyKind::Scripts { py: interp, dir };
        graphify_store(&k);
        return Ok(k);
    }
    if !install {
        return Err(AppError::new(
            "MCP_PRESET_DEPS",
            "Graphify 尚未安装：点【一键接入】由平台自动用 pip 安装（或先装 uv / 执行 pip install graphifyy）",
        ));
    }
    let py = py.ok_or_else(|| {
        AppError::new(
            "MCP_PRESET_DEPS",
            "Graphify 需要 uv 或 Python 3.10+：本机两者都没找到，请先安装其一",
        )
    })?;
    // 必须带 [mcp] extra：graphify-mcp 入口依赖 mcp/starlette；[chinese] 补中文分词。
    // 国内默认 PyPI 拉 25 个 tree-sitter 包会卡十几分钟，用镜像（可用 WTE_PIP_INDEX 覆盖）。
    let index = std::env::var("WTE_PIP_INDEX")
        .unwrap_or_else(|_| "https://pypi.tuna.tsinghua.edu.cn/simple".to_string());
    let out = Command::new(&py)
        .args([
            "-m",
            "pip",
            "install",
            "--user",
            "--disable-pip-version-check",
            "-q",
            "-i",
            &index,
            "graphifyy[mcp,chinese]",
        ])
        .env("PIP_DEFAULT_TIMEOUT", "30")
        .output()
        .map_err(|e| AppError::new("MCP_PRESET_DEPS", format!("启动 pip 失败：{e}")))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let tail: String = err
            .lines()
            .rev()
            .take(6)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join("\n");
        return Err(AppError::new(
            "MCP_PRESET_DEPS",
            format!("pip 安装 graphifyy 失败（可手动执行 pip install graphifyy）：{tail}"),
        ));
    }
    let dir = graphify_scripts_dir(Some(&py)).ok_or_else(|| {
        AppError::new(
            "MCP_PRESET_DEPS",
            "graphifyy 已安装，但未找到 graphify.exe；请确认 Python Scripts 目录在 PATH 中，或设置 WTE_GRAPHIFY_SCRIPTS",
        )
    })?;
    let k = GraphifyKind::Scripts {
        py: scripts_py_interpreter(&dir).or(Some(py)),
        dir,
    };
    graphify_store(&k);
    Ok(k)
}

/// 组装 Graphify 命令：mcp_server=true 启动 stdio MCP 服务，否则走一次性 CLI。
fn graphify_argv(install: bool, mcp_server: bool, sub: &[&str]) -> Result<Vec<String>, AppError> {
    let kind = graphify_kind(install)?;
    let mut v: Vec<String> = match kind {
        GraphifyKind::Uvx(uvx) => vec![
            uvx.display().to_string(),
            "--from".to_string(),
            "graphifyy".to_string(),
            if mcp_server {
                "graphify-mcp"
            } else {
                "graphify"
            }
            .to_string(),
        ],
        GraphifyKind::Scripts { py, dir } => {
            if mcp_server {
                // MCP 服务由客户端（Claude/Trae 等）自己拉起，保持 exe 形态不动：
                // `python -m graphify_mcp` 的模块名不稳定，这里不猜。
                vec![dir.join("graphify-mcp.exe").display().to_string()]
            } else if let Some(p) = py {
                // 分析/查询：用明确解释器跑 `-m graphify`，绕开 exe shebang 对 PATH python 的依赖。
                vec![
                    p.display().to_string(),
                    "-m".to_string(),
                    "graphify".to_string(),
                ]
            } else {
                vec![dir.join("graphify.exe").display().to_string()]
            }
        }
    };
    v.extend(sub.iter().map(|s| s.to_string()));
    Ok(v)
}

fn npx_exe() -> String {
    plugin_runtime::resolve_npx()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| "npx".to_string())
}

/// 预设的一次性 CLI 命令（不是 MCP 服务）：codegraph 的 status/context、graphify 的 query。
fn preset_argv(p: &McpPreset, sub: &[&str], install: bool) -> Result<Vec<String>, AppError> {
    if p.id == "graphify" {
        return graphify_argv(install, false, sub);
    }
    // npx 类预设（codegraph / context7 / fetch / memory）：argv = <npx> -y <pkg> [sub...]。
    // pkg 从预设 command 字段确定性提取（command 形如 `npx -y <pkg> ...`），不引入新字段。
    let pkg = preset_npx_pkg(p)?;
    let mut v = vec![npx_exe(), "-y".to_string(), pkg];
    v.extend(sub.iter().map(|s| s.to_string()));
    Ok(v)
}

/// 从 npx 类预设的 command（形如 `npx -y <pkg> ...`）确定性提取 `<pkg>`。
fn preset_npx_pkg(p: &McpPreset) -> Result<String, AppError> {
    let parts: Vec<&str> = p.command.split_whitespace().collect();
    // command 前缀形如 [npx, -y, <pkg>]，pkg 是第 3 段（0/1 下标是 npx 与 -y）。
    let pkg = parts
        .iter()
        .find(|s| !matches!(s.as_ref(), "npx" | "-y" | "npm"))
        .ok_or_else(|| AppError::new("MCP_PRESET_ARGV", "无法从预设命令解析 npx 包名"))?;
    Ok(pkg.to_string())
}

/// 预设的真 MCP 服务启动命令（插件 endpoint）。
fn preset_mcp_command(p: &McpPreset) -> Result<String, AppError> {
    if p.id == "graphify" {
        return Ok(graphify_argv(true, true, &[])?.join(" "));
    }
    // npx 类预设：直接复用预设自带的 command（已是「npx -y <pkg> ...」完整服务命令）。
    Ok(p.command.to_string())
}

/// 中文关键词 → codegraph 能命中的英文标识符。
///
/// codegraph 的检索层只认英文符号（函数名/文件名/类型名），中文 query 必空。
/// 这里做确定性词表映射（不联网、不猜），映射后仍为空才回落默认英文查询并明示。
const CJK_TO_EN: &[(&str, &str)] = &[
    ("主脑工具循环", "brain tool loop"),
    ("代码图谱", "code graph"),
    ("知识图谱", "knowledge graph"),
    ("依赖关系", "dependency relationship"),
    ("调用关系", "call relationship"),
    ("项目结构", "project structure"),
    ("网页插件", "web plugin"),
    ("热更新", "hot update"),
    ("提示词", "prompt"),
    ("工具循环", "tool loop"),
    ("自举", "bootstrap"),
    ("插件", "plugin"),
    ("主脑", "brain"),
    ("网关", "gateway"),
    ("加载", "loading"),
    ("循环", "loop"),
    ("工具", "tool"),
    ("依赖", "dependency"),
    ("关系", "relationship"),
    ("结构", "structure"),
    ("项目", "project"),
    ("代码", "code"),
    ("图谱", "graph"),
    ("编译", "compile"),
    ("构建", "build"),
    ("索引", "index"),
    ("搜索", "search"),
    ("文件", "file"),
    ("配置", "config"),
    ("权限", "permission"),
    ("安全", "security"),
    ("模型", "model"),
    ("会话", "session"),
    ("路由", "route"),
    ("数据库", "database"),
    ("缓存", "cache"),
    ("日志", "log"),
    ("错误", "error"),
    ("用户", "user"),
    ("界面", "ui"),
    ("组件", "component"),
    ("状态", "state"),
    ("服务", "service"),
    ("命令", "command"),
    ("任务", "task"),
    ("模板", "template"),
    ("网络", "network"),
    ("请求", "request"),
    ("响应", "response"),
    ("上传", "upload"),
    ("下载", "download"),
    ("浏览器", "browser"),
    ("窗口", "window"),
    ("手机", "mobile"),
    ("更新", "update"),
    ("安装", "install"),
    ("卸载", "uninstall"),
    ("分析", "analyze"),
    ("测试", "test"),
    ("入口", "entry"),
    ("调用", "call"),
    ("函数", "function"),
    ("类型", "type"),
    ("变量", "variable"),
    ("节点", "node"),
];

fn is_cjk(c: char) -> bool {
    matches!(c as u32, 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF)
}

/// 把中文查询确定性地映射成英文标识符。
///
/// 返回 (查询词, 提示)。提示为 None 表示原样英文、无需解释。
pub(crate) fn normalize_codegraph_query(raw: &str) -> (String, Option<String>) {
    const DEFAULT: &str = "plugin loading and tool loop";
    let mut out = raw.to_string();
    let mut hits: Vec<String> = Vec::new();
    for (cn, en) in CJK_TO_EN {
        if out.contains(cn) {
            hits.push(format!("{cn}→{en}"));
            out = out.replace(cn, &format!(" {en} "));
        }
    }
    let cleaned = out
        .chars()
        .map(|c| if is_cjk(c) { ' ' } else { c })
        .collect::<String>();
    let cleaned = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.trim().is_empty() {
        return (
            DEFAULT.to_string(),
            Some("未能把中文关键词映射成英文标识符，已回落到默认英文查询；建议查询里带上函数名/文件名（英文）".to_string()),
        );
    }
    if hits.is_empty() {
        (cleaned, None)
    } else {
        (
            cleaned,
            Some(format!(
                "已自动把中文关键词映射为英文标识符：{}",
                hits.join("、")
            )),
        )
    }
}

/// 目录是否是「项目根」（有构建清单：Cargo.toml / package.json / CMakeLists.txt ...）。
fn has_manifest(dir: &Path) -> bool {
    const FILES: &[&str] = &[
        "package.json",
        "Cargo.toml",
        "pyproject.toml",
        "setup.py",
        "go.mod",
        "CMakeLists.txt",
        "meson.build",
        "pom.xml",
        "build.gradle",
        "build.gradle.kts",
        "composer.json",
        "Gemfile",
        "Makefile",
    ];
    if FILES.iter().any(|f| dir.join(f).is_file()) {
        return true;
    }
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let ext = e
                .path()
                .extension()
                .and_then(|x| x.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if matches!(ext.as_str(), "sln" | "csproj" | "vcxproj") {
                return true;
            }
        }
    }
    false
}

/// 解析「真正该建索引的根目录」。
///
/// 实测：直接对 `app/src` 建索引只有 120 个前端文件（Rust/C++ 全丢）；真正的项目根是
/// `app`（package.json + src-tauri/Cargo.toml），索引后覆盖 TS/Vue/Rust/C++ 共 300+ 文件。
/// 规则：自身有构建清单 → 自己；否则唯一带清单的直接子目录 → 子目录；
/// 源码目录（src/lib/app...）→ 带清单的父目录；都不满足 → 原目录。
pub(crate) fn resolve_index_root(cwd: &Path) -> PathBuf {
    if has_manifest(cwd) {
        return cwd.to_path_buf();
    }
    let mut subs: Vec<PathBuf> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(cwd) {
        for e in rd.flatten() {
            let p = e.path();
            if !p.is_dir() {
                continue;
            }
            let name = p
                .file_name()
                .and_then(|x| x.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if name.starts_with('.')
                || matches!(
                    name.as_str(),
                    "node_modules"
                        | "target"
                        | "dist"
                        | "build"
                        | "out"
                        | "vendor"
                        | "third_party"
                        | "third-party"
                        | "coverage"
                )
            {
                continue;
            }
            if has_manifest(&p) {
                subs.push(p);
            }
        }
    }
    subs.sort();
    if subs.len() == 1 {
        return subs.remove(0);
    }
    let name = cwd
        .file_name()
        .and_then(|x| x.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(
        name.as_str(),
        "src" | "source" | "sources" | "lib" | "include" | "app" | "apps"
    ) {
        if let Some(parent) = cwd.parent() {
            if has_manifest(parent) {
                return parent.to_path_buf();
            }
        }
    }
    cwd.to_path_buf()
}

/// 前置依赖探测：{ ok, missing[], detail }。
fn precheck_of(p: &McpPreset) -> serde_json::Value {
    // Graphify 是「uv 或 python」二选一：uv 官方路径，python 走 pip 兜底。
    if p.id == "graphify" {
        let uvx = which("uvx");
        let py = which_python();
        let scripts = graphify_scripts_dir(py.as_deref());
        let (ok, detail) = if uvx.is_some() {
            (true, "依赖齐全（uvx），可直接接入".to_string())
        } else if scripts.is_some() {
            (true, "依赖齐全（已安装 graphifyy），可直接接入".to_string())
        } else if py.is_some() {
            (
                true,
                "未装 uv：将用 Python 自动 pip 安装 graphifyy[mcp,chinese]（首次需联网数分钟）；建图走本地 AST，不需要大模型 Key".to_string(),
            )
        } else {
            (
                false,
                "缺少 uv 或 Python 3.10+，请先安装其一后重试".to_string(),
            )
        };
        let missing: Vec<String> = if ok {
            vec![]
        } else {
            vec!["uv|python".to_string()]
        };
        return serde_json::json!({
            "id": p.id,
            "ok": ok,
            "missing": missing,
            "detail": detail,
            "command": p.command,
        });
    }

    let mut missing: Vec<String> = Vec::new();
    for dep in p.requires {
        let found = match *dep {
            "node" => which_node(),
            "npx" => plugin_runtime::resolve_npx(),
            "uv" => which("uv"),
            "python" => which_python(),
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
pub fn install_preset_in(
    base: &Path,
    preset_id: &str,
) -> Result<crate::commands::plugins::PluginInfo, AppError> {
    let p = preset_of(preset_id)?;
    // Graphify 的 endpoint 依赖运行时（uvx 或 pip 装出的 exe）：接入前先把运行时准备好，
    // 否则插件是「指到一个不存在的命令」，点接入成功、调用必失败。
    let endpoint = preset_mcp_command(p)?;
    let info = api_to_plugin_in(
        base,
        &endpoint,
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
    let command = preset_mcp_command(p).unwrap_or_else(|_| p.command.to_string());
    Ok(serde_json::json!({
        "ok": true,
        "pluginId": plugin_id,
        "created": created,
        "name": p.name,
        "command": command,
        "visible": visible,
        "precheck": precheck_of(p),
    }))
}

/// endpoint 是否属于该预设（兼容历史 endpoint 写法：带没带 `serve --mcp` 都算）。
///
/// npx 类预设按预设自带的包名匹配；graphify 按 `graphify` 关键字匹配。
fn endpoint_matches(p: &McpPreset, endpoint: &str) -> bool {
    if p.id == "graphify" {
        return endpoint.contains("graphify");
    }
    // npx 类：endpoint 形如 `npx -y <pkg> ...`，pkg 是第 3 段。
    match preset_npx_pkg(p) {
        Ok(pkg) => endpoint.contains(&pkg),
        Err(_) => endpoint.contains(p.command),
    }
}

/// 清掉同一预设的历史重复插件（只动 `apiKind=mcp` 且 endpoint 与本预设命令完全一致的目录）。
///
/// 保留最早安装的那一个（按 id 里的时间戳升序首项），其余删除；返回删除数量。
pub fn dedupe_preset_plugins(p: &McpPreset, base: &Path) -> usize {
    let mut ids: Vec<String> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(base) {
        for e in entries.flatten() {
            let manifest = e.path().join("plugin.json");
            let Ok(raw) = std::fs::read_to_string(&manifest) else {
                continue;
            };
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else {
                continue;
            };
            if v.get("apiKind").and_then(|x| x.as_str()) != Some("mcp") {
                continue;
            }
            let endpoint = v.get("endpoint").and_then(|x| x.as_str()).unwrap_or("");
            if !endpoint_matches(p, endpoint) {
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
    preset_plugin_entry(&crate::commands::plugins::plugins_dir(), p).map(|(id, _, _)| id)
}

/// 找到预设对应的已装插件（id、目录、当前 endpoint）。
///
/// 单独抽出来是为了「旧插件就地升级」：早期 CodeGraph 的 endpoint 缺 `serve --mcp`，
/// MCP 进程会直接退出 → tools/list 永远 0 个工具。挂载时必须能识别并修正它。
fn preset_plugin_entry(base: &Path, p: &McpPreset) -> Option<(String, std::path::PathBuf, String)> {
    let entries = std::fs::read_dir(base).ok()?;
    for e in entries.flatten() {
        let manifest = e.path().join("plugin.json");
        let Ok(raw) = std::fs::read_to_string(&manifest) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        if v.get("apiKind").and_then(|x| x.as_str()) != Some("mcp") {
            continue;
        }
        let ep = v.get("endpoint").and_then(|x| x.as_str()).unwrap_or("");
        if endpoint_matches(p, ep) {
            return Some((
                v.get("id")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string(),
                e.path(),
                ep.to_string(),
            ));
        }
    }
    None
}

/// 预设命令的原始 spawn（不做依赖探测、不建索引，供内部分步复用）。
///
/// 返回 (ok, code, stdout, stderr, ms, 实际命令行)。
fn spawn_argv(
    cmdline: Vec<String>,
    work: &Path,
    timeout: Duration,
) -> Result<(bool, Option<i32>, String, String, u64, String), AppError> {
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
        stderr = format!(
            "{stderr}\n[超时] 本次耗时 {ms}ms 超过预期 {}ms",
            timeout.as_millis()
        );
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
        let argv = match preset_argv(p, &[step, "."], true) {
            Ok(v) => v,
            Err(e) => {
                log.push_str(&format!(
                    "[索引] codegraph {step} 命令准备失败：{}\n",
                    e.to_string()
                ));
                break;
            }
        };
        match spawn_argv(argv, work, timeout) {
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
                log.push_str(&format!(
                    "[索引] codegraph {step} 启动失败：{}\n",
                    e.to_string()
                ));
                break;
            }
        }
    }
    log
}

/// Graphify 的查询依赖 `graphify-out/graph.json`：没有就先 extract 建图，否则 query 必空。
fn ensure_graphify_graph(work: &Path, timeout: Duration) -> String {
    if work.join("graphify-out").join("graph.json").is_file() {
        return String::new();
    }
    let mut log = String::from("[图谱] 首次分析，正在为本项目建立知识图谱…\n");
    // 必须 --code-only：默认走 semantic LLM backend（ollama/openai），无 Key 时 110 个文件全失败；
    // --code-only 是本地 AST 建图（无需 API Key），--no-viz 跳过 HTML 生成（大仓库更稳）。
    let argv = match graphify_argv(true, false, &["extract", ".", "--code-only", "--no-viz"]) {
        Ok(v) => v,
        Err(e) => {
            log.push_str(&format!(
                "[图谱] graphify extract 命令准备失败：{}\n",
                e.to_string()
            ));
            return log;
        }
    };
    match spawn_argv(argv, work, timeout) {
        Ok((ok, _code, stdout, stderr, ms, _cmd)) => {
            log.push_str(&format!(
                "[图谱] graphify extract → {}（{ms}ms）\n",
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
        Err(e) => log.push_str(&format!(
            "[图谱] graphify extract 启动失败：{}\n",
            e.to_string()
        )),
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
            pre.get("detail")
                .and_then(|v| v.as_str())
                .unwrap_or("前置依赖缺失"),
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
    // 索引根解析：把 src/app 这类子目录归到真正的项目根，避免只索引到前端的那 120 个文件。
    let work = resolve_index_root(&work);
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(60_000).clamp(1_000, 180_000));

    // codegraph 的查询类命令依赖本地索引：没索引就先建，否则会「跑通但输出为空」
    let index_log = ensure_indexed(p, &work, timeout);

    let mut parts: Vec<String> = args.split_whitespace().map(|s| s.to_string()).collect();
    let mut note: Option<String> = None;
    if p.id == "codegraph" && !parts.is_empty() {
        let sub = parts[0].to_ascii_lowercase();
        if matches!(
            sub.as_str(),
            "context" | "query" | "explore" | "node" | "callers" | "callees" | "impact"
        ) && parts[1..].iter().any(|x| x.chars().any(is_cjk))
        {
            let raw = parts[1..].join(" ");
            let (mapped, n) = normalize_codegraph_query(&raw);
            parts = vec![parts[0].clone()];
            parts.extend(mapped.split_whitespace().map(|s| s.to_string()));
            note = n;
        }
    }
    let sub_refs: Vec<&str> = parts.iter().map(|s| s.as_str()).collect();
    let argv = preset_argv(&p, &sub_refs, true)?;
    let graph_log = if p.id == "graphify"
        && parts
            .first()
            .map(|s| matches!(s.as_str(), "query" | "explain" | "path"))
            .unwrap_or(false)
    {
        ensure_graphify_graph(&work, timeout)
    } else {
        String::new()
    };
    let (ok, code, stdout, stderr, ms, command) = spawn_argv(argv, &work, timeout)?;
    Ok(serde_json::json!({
        "ok": ok,
        "code": code,
        "ms": ms,
        "cwd": work.display().to_string(),
        "command": command,
        "indexLog": format!("{index_log}{graph_log}"),
        "queryNote": note,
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
            pre.get("detail")
                .and_then(|v| v.as_str())
                .unwrap_or("前置依赖缺失"),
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
    // 索引根解析（app/src → app），避免「只索引前端 120 个文件、Rust/C++ 全丢」。
    let raw_work = work.clone();
    let work = resolve_index_root(&work);

    if p.id == "codegraph" {
        let mut log = ensure_indexed(p, &work, timeout);
        let mut out = String::new();
        let mut steps: Vec<serde_json::Value> = Vec::new();
        if work != raw_work {
            log.push_str(&format!(
                "[索引] 已把索引根从 {} 上提到项目根 {}（覆盖多语言源码）\n",
                raw_work.display(),
                work.display()
            ));
        }

        // 1) status：永远是确定的事实（文件数/节点数/边数/语言分布）
        let argv = preset_argv(p, &["status", "."], true)?;
        let (ok_s, code_s, so_s, se_s, ms_s, cmd_s) = spawn_argv(argv, &work, timeout)?;
        log.push_str(&format!(
            "[分析] codegraph status → {}（{ms_s}ms）\n",
            if ok_s { "OK" } else { "失败" }
        ));
        out.push_str(&so_s);
        steps.push(serde_json::json!({"step":"status","ok":ok_s,"code":code_s,"ms":ms_s,"command":cmd_s,"stdout":so_s,"stderr":se_s}));

        // 2) context：中文先确定性映射成英文标识符（codegraph 检索层只认英文）
        let raw_q = query
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or("plugin loading and tool loop");
        let (q, note) = normalize_codegraph_query(raw_q);
        if let Some(n) = &note {
            log.push_str(&format!("[分析] {n}\n"));
        }
        let argv = preset_argv(p, &["context", &q], true)?;
        let (ok_c, code_c, so_c, se_c, ms_c, cmd_c) = spawn_argv(argv, &work, timeout)?;
        log.push_str(&format!(
            "[分析] codegraph context \"{q}\" → {}（{ms_c}ms）\n",
            if ok_c { "OK" } else { "失败" }
        ));
        out.push('\n');
        out.push_str(&so_c);
        if !so_c.contains("###") {
            let hint = concat!(
                "\n[提示] 本次没有检索到入口符号。已把中文关键词映射成英文标识符，仍为空说明该项目里没有同名符号；",
                "请改用代码里真实存在的函数名/文件名（例如 plugin loading / tool loop / gateway provider）。\n"
            );
            out.push_str(hint);
            if !se_c.trim().is_empty() {
                out.push_str("[stderr] ");
                out.push_str(&se_c);
                out.push('\n');
            }
        }
        steps.push(serde_json::json!({"step":"context","ok":ok_c,"code":code_c,"ms":ms_c,"command":cmd_c,"query":q,"queryNote":note,"stdout":so_c,"stderr":se_c}));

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

    // graphify：支持中文（自带 jieba），不需要映射；首次 query 前先 extract 建图。
    let mut log = ensure_graphify_graph(&work, timeout);
    let q = query
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("平台与网关之间的调用关系");
    let argv = preset_argv(p, &["query", q], true)?;
    let (ok, code, so, se, ms, cmd) = spawn_argv(argv, &work, timeout)?;
    log.push_str(&format!(
        "[分析] graphify query \"{q}\" → {}（{ms}ms）\n",
        if ok { "OK" } else { "失败" }
    ));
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
        "log": log,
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
        analyze_preset_in(
            &preset_id,
            query.as_deref(),
            cwd_path.as_deref(),
            timeout_ms,
        )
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
    ensure_preset_installed_in(&base, p)
}

/// 接入内核（base 可注入，便于单测）。
///
/// 若已存在旧版插件（endpoint 与当前预设命令不一致，如 CodeGraph 早期缺 `serve --mcp`），
/// 就地升级 plugin.json 的 endpoint，而不是把它们当作「已接入」继续用坏命令。
pub fn ensure_preset_installed_in(base: &Path, p: &McpPreset) -> Result<(String, bool), AppError> {
    dedupe_preset_plugins(p, base);
    let want = preset_mcp_command(p).unwrap_or_else(|_| p.command.to_string());
    if let Some((id, dir, ep)) = preset_plugin_entry(base, p) {
        // 两个都可能过期：endpoint 命令（缺 serve --mcp）与适配器模板（不支持 tools/list）。
        let adapter_ok = std::fs::read_to_string(dir.join("index.mjs"))
            .map(|s| s.contains("tools/list") && s.contains("tools/call"))
            .unwrap_or(false);
        if ep.trim() != want.trim() || !adapter_ok {
            let manifest = dir.join("plugin.json");
            let mut name = p.name.to_string();
            let mut desc = p.summary.to_string();
            if let Ok(raw) = std::fs::read_to_string(&manifest) {
                if let Ok(mut v) = serde_json::from_str::<serde_json::Value>(&raw) {
                    name = v
                        .get("name")
                        .and_then(|x| x.as_str())
                        .unwrap_or(&name)
                        .to_string();
                    desc = v
                        .get("description")
                        .and_then(|x| x.as_str())
                        .unwrap_or(&desc)
                        .to_string();
                    v["endpoint"] = serde_json::Value::String(want);
                    let _ =
                        std::fs::write(&manifest, serde_json::to_string_pretty(&v).unwrap_or(raw));
                }
            }
            // 旧适配器只会 spawn 一次、不产出 tools/list：必须同步换成当前 JSON-RPC 客户端，
            // 否则 endpoint 修好了、扫描仍是 0 个工具（2026-11-22 实测）。
            crate::commands::plugins::rewrite_plugin_adapter(&dir, &id, &name, &desc, "mcp");
            return Ok((id, true));
        }
        return Ok((id, false));
    }
    let info = install_preset_in(base, p.id)?;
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
        assert_eq!(
            list.len(),
            5,
            "内置五条核心 MCP 预设（codegraph/graphify/context7/fetch/memory）"
        );
        assert_eq!(list[0].id, "codegraph");
        assert!(list[0].command.contains("@colbymchenry/codegraph"));
        assert!(
            list[0].command.contains("serve --mcp"),
            "codegraph 必须是真 MCP 服务：{}",
            list[0].command
        );
        assert_eq!(list[1].id, "graphify");
        assert!(
            list[1].command.contains("graphifyy"),
            "Graphify 走 pypi 包 graphifyy"
        );
        assert!(
            list[1].command.contains("graphify-mcp"),
            "Graphify 必须是 MCP 服务入口：{}",
            list[1].command
        );
        assert!(
            list[1].cli.contains("graphify"),
            "CLI 前缀用于一次性 query：{}",
            list[1].cli
        );
        // 新增 npx 类预设：包名正确、依赖是 node+npx。
        for (i, id) in ["context7", "fetch", "memory"].into_iter().enumerate() {
            let p = &list[2 + i];
            assert_eq!(p.id, id);
            assert!(
                p.command.starts_with("npx"),
                "{id} 必须是 npx 类预设：{}",
                p.command
            );
            assert!(
                p.requires.contains(&"node") && p.requires.contains(&"npx"),
                "{id} 依赖 node+npx：{:?}",
                p.requires
            );
        }
    }

    #[test]
    fn graphify_precheck_ok_when_python_only() {
        // F1：本机没有 uv，但只要有 python 就必须放行（走 pip 兜底），不能把卡片置灰。
        let pre = precheck_of(&PRESETS[1]);
        let uv_ok = which("uvx").is_some();
        let py_ok = which_python().is_some();
        assert_eq!(
            pre.get("ok").and_then(|v| v.as_bool()),
            Some(uv_ok || py_ok),
            "Graphify 前置判定应与 uv/python 实际存在一致：{pre}"
        );
        if py_ok && !uv_ok {
            let detail = pre.get("detail").and_then(|v| v.as_str()).unwrap_or("");
            assert!(
                detail.contains("pip") || detail.contains("已安装 graphifyy"),
                "没有 uv 时应说明 pip 兜底或已安装：{detail}"
            );
        }
    }

    #[test]
    fn chinese_query_is_mapped_to_english_identifiers() {
        let (q, note) = normalize_codegraph_query("插件加载与工具循环");
        assert!(q.contains("plugin"), "中文应映射成英文：{q}");
        assert!(
            q.contains("loading") || q.contains("loop"),
            "应保留可检索的英文词：{q}"
        );
        assert!(!q.chars().any(is_cjk), "映射后不应残留中文：{q}");
        assert!(note.is_some(), "发生映射时应给出提示");

        let (plain, note2) = normalize_codegraph_query("gateway provider");
        assert_eq!(plain, "gateway provider");
        assert!(note2.is_none());

        let (fallback, n3) = normalize_codegraph_query("嗯嗯");
        assert_eq!(fallback, "plugin loading and tool loop");
        assert!(n3.is_some(), "无法映射时必须明示回落");
    }

    #[test]
    fn npx_presets_argv_and_endpoint() {
        // 新加的 npx 类预设走通用分支：argv = <npx> -y <pkg> [sub...]，endpoint = 预设自带 command。
        let p = preset_of("context7").unwrap();
        let argv = preset_argv(p, &["docs"], true).unwrap();
        assert_eq!(argv.len(), 4, "argv 应是 [npx, -y, pkg, sub]：{argv:?}");
        assert_eq!(
            argv[2], "@upstash/context7-mcp",
            "包名应确定性提取自 command：{}",
            argv[2]
        );
        let mcp = preset_mcp_command(p).unwrap();
        assert!(
            mcp.contains("@upstash/context7-mcp"),
            "endpoint 复用预设 command：{mcp}"
        );

        // endpoint_matches：带不带 serve --mcp 都算（npx 类按包名匹配）
        assert!(endpoint_matches(
            p,
            &format!("{} -y @upstash/context7-mcp serve", npx_exe())
        ));
        assert!(endpoint_matches(p, "@upstash/context7-mcp"));

        // fetch / memory 同理
        let pf = preset_of("fetch").unwrap();
        assert_eq!(
            preset_npx_pkg(pf).unwrap(),
            "@modelcontextprotocol/server-fetch"
        );
        let pm = preset_of("memory").unwrap();
        assert_eq!(
            preset_npx_pkg(pm).unwrap(),
            "@modelcontextprotocol/server-memory"
        );

        // codegraph 包名仍从 command 提取（写死 1.6.2 的锁版）
        let pc = preset_of("codegraph").unwrap();
        assert_eq!(preset_npx_pkg(pc).unwrap(), "@colbymchenry/codegraph@1.6.2");
    }

    #[test]
    fn index_root_moves_src_to_project_root() {
        // F3：app/src 只有前端文件；真正根是带 package.json 的 app。
        let base = temp_base("root");
        let app = base.join("app");
        std::fs::create_dir_all(app.join("src")).unwrap();
        std::fs::create_dir_all(app.join("src-tauri")).unwrap();
        std::fs::write(app.join("package.json"), "{}").unwrap();
        std::fs::write(
            app.join("src-tauri").join("Cargo.toml"),
            "[package]\nname=\"x\"",
        )
        .unwrap();
        assert_eq!(
            resolve_index_root(&app.join("src")),
            app,
            "src 应上提到项目根"
        );
        assert_eq!(resolve_index_root(&app), app, "本身是项目根时保持不变");

        // 仓库根没有清单、只有一个子项目 → 用子项目（避免根目录扫描漏语言）
        let mono = temp_base("mono");
        std::fs::create_dir_all(mono.join("app").join("src")).unwrap();
        std::fs::write(mono.join("app").join("package.json"), "{}").unwrap();
        assert_eq!(resolve_index_root(&mono), mono.join("app"));

        // 纯 C++ 项目（CMakeLists）保持自身
        let cpp = temp_base("cpp");
        std::fs::write(cpp.join("CMakeLists.txt"), "project(x)").unwrap();
        assert_eq!(resolve_index_root(&cpp), cpp);

        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&mono);
        let _ = std::fs::remove_dir_all(&cpp);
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
        let endpoint = v["endpoint"].as_str().unwrap();
        assert!(endpoint.contains("@colbymchenry/codegraph"), "{endpoint}");
        assert!(
            endpoint.contains("serve --mcp"),
            "接入的必须是真 MCP 服务：{endpoint}"
        );
        assert_eq!(v["type"], "api");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn install_repairs_legacy_endpoint() {
        // 实测 bug：11-17 装的 CodeGraph 插件 endpoint 缺 `serve --mcp`，
        // 挂载复用它 → 进程一启动就退出 → tools/list 永远 0 个工具、路由找不到 server。
        let base = temp_base("repair");
        let dir = base.join("local-api-old");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("plugin.json"),
            serde_json::json!({
                "apiKind": "mcp",
                "id": "local-api-old",
                "name": "CodeGraph 代码图谱",
                "endpoint": "npx -y @colbymchenry/codegraph@1.6.2",
                "entry": "index.mjs",
                "runtime": "node",
                "type": "api",
                "methods": ["get_system_prompt", "callApi"]
            })
            .to_string(),
        )
        .unwrap();
        // 旧的“一次性 spawn”适配器：没有 tools/list，扫描永远是 0 个工具
        std::fs::write(
            dir.join("index.mjs"),
            "import { spawn } from 'node:child_process'; // legacy adapter\n",
        )
        .unwrap();

        let p = mcp_presets()[0].clone();
        let (id, updated) = ensure_preset_installed_in(&base, &p).unwrap();
        assert_eq!(id, "local-api-old");
        assert!(updated, "旧 endpoint 必须被就地升级");
        let raw = std::fs::read_to_string(dir.join("plugin.json")).unwrap();
        let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let ep = v["endpoint"].as_str().unwrap();
        assert!(ep.contains("serve --mcp"), "升级后必须是真 MCP 服务：{ep}");
        // 旧适配器必须同步换成支持 JSON-RPC 的新模板
        let adapter = std::fs::read_to_string(dir.join("index.mjs")).unwrap();
        assert!(adapter.contains("tools/list"), "适配器必须支持 tools/list");
        assert!(adapter.contains("tools/call"), "适配器必须支持 tools/call");

        // 第二次挂载：已修好 → 幂等，不再报告更新
        let (id2, updated2) = ensure_preset_installed_in(&base, &p).unwrap();
        assert_eq!(id2, "local-api-old");
        assert!(!updated2);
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
        let e = run_preset_in(
            "codegraph",
            "status",
            Some(Path::new("Z:\\no-such-dir")),
            None,
        )
        .unwrap_err();
        let msg = format!("{e:?}");
        assert!(
            msg.contains("MCP_PRESET_DEPS") || msg.contains("MCP_PRESET_CWD"),
            "应报依赖或目录错误：{msg}"
        );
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
    #[ignore = "requires-toolchain: 需要真实 npx/网络与真实项目目录"]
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

    /// Graphify 真实链路（本机已装 uv 或 graphifyy 才跑；无依赖自动跳过）：
    /// `cargo test --lib mcp_presets::tests::analyze_real_graphify_smoke -- --ignored --nocapture`
    #[test]
    #[ignore = "requires-toolchain: 需要本机 graphifyy/uv、联网安装与真实项目目录"]
    fn analyze_real_graphify_smoke() {
        let root = Path::new(r"D:\WebToExe 工业级多智能体工作台\app");
        if !root.is_dir() {
            eprintln!("[skip] 项目目录不存在：{}", root.display());
            return;
        }
        if graphify_kind(false).is_err() {
            eprintln!("[skip] 本机未安装 graphifyy/uv");
            return;
        }
        let v = analyze_preset_in(
            "graphify",
            Some("平台与网关之间的调用关系"),
            Some(root),
            Some(300_000),
        )
        .unwrap();
        let log = v.get("log").and_then(|x| x.as_str()).unwrap_or("");
        let out = v.get("output").and_then(|x| x.as_str()).unwrap_or("");
        println!("---- log ----\n{log}\n---- output ----\n{out}");
        assert!(log.contains("graphify query"), "应跑真实 query：{log}");
        assert!(
            out.contains("NODE") || out.contains("nodes") || out.contains("Graph:"),
            "graphify query 应给出真实图谱输出：{out}"
        );
    }
}
