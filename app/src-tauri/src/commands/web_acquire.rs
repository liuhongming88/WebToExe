//! web_acquire：统一网页采集路由层。
//!
//! 目标：把 10 个开源采集项目按「能力」收敛成一条平台命令，主脑只调一次
//! `web_acquire`，由 Rust 侧自动选择当前机器上真正可用的引擎：
//!
//! | 引擎 | 角色 | 接入方式 |
//! |---|---|---|
//! | builtin_http | 静态 HTML 快速抓取 | 内置 reqwest |
//! | wte | JS 渲染 / 反爬兜底 | 内置 resources/bin/wte_hunter.exe（缺失自动降级） |
//! | scrapling | 隐形浏览器 / Cloudflare | 本地 8888 微服务 |
//! | crawl4ai | JS 渲染 → Markdown | Python 包 |
//! | markitdown | PDF / Office / 图片 → Markdown | Python 包 |
//! | autoscraper | 给示例自动学规则 | Python 包 |
//! | scrapy | 百万级爬虫工程 | Python 包（需项目，不内联） |
//! | crawlee | Node 爬虫工程 | npx（需项目，不内联） |
//! | firecrawl | 托管抓取 API | FIRECRAWL_API_KEY |
//! | browser_use | 真人式浏览器 Agent | Python 包（需 LLM，不内联） |
//! | curl_impersonate | 浏览器 TLS 指纹 | 本地二进制 |
//! | scrcpy | 安卓真机数据源 | 本地二进制（配合 adb 命令） |
//!
//! 设计原则：
//! - 不强制安装任何依赖；不可用的引擎在 `web_capabilities` 里明确标注 installHint；
//! - `auto` 只在「已可用」的引擎里选，绝不让用户因缺环境而直接失败；
//! - 所有失败返回结构化结果，不 panic；网络/子进程都有硬超时。

use crate::error::AppError;
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::{Duration, Instant};

const MAX_CONTENT_BYTES: usize = 256 * 1024;
const DEFAULT_TIMEOUT_SECS: u64 = 30;
const MAX_TIMEOUT_SECS: u64 = 120;

/// 单个采集引擎的能力与可用状态
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct EngineInfo {
    pub id: String,
    pub name: String,
    /// builtin / sidecar / python / binary / framework / api
    pub kind: String,
    pub available: bool,
    pub one_line: String,
    pub best_for: Vec<String>,
    pub install_hint: String,
    pub license: String,
    pub repo: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WebCapabilities {
    pub engines: Vec<EngineInfo>,
    /// auto 模式当前会优先选择的引擎
    pub recommended: String,
    /// Python 解释器（未安装时为空）
    pub python: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WebAcquireResult {
    pub ok: bool,
    pub engine: String,
    pub engine_name: String,
    pub url: String,
    /// markdown / text / html / code / json
    pub content_type: String,
    pub content: String,
    pub title: Option<String>,
    pub truncated: bool,
    pub elapsed_ms: u64,
    /// auto 降级原因
    pub degraded_reason: Option<String>,
    /// 下一步建议（不可用 / 需要工程化时）
    pub notes: Vec<String>,
}

/// Python 启动器（Windows 上 `py -3` 与 `python` 都可能存在）
#[derive(Clone, Debug)]
struct PyLauncher {
    prog: String,
    pre: Vec<String>,
}

impl PyLauncher {
    fn label(&self) -> String {
        if self.pre.is_empty() {
            self.prog.clone()
        } else {
            format!("{} {}", self.prog, self.pre.join(" "))
        }
    }
}

fn py_candidates() -> Vec<PyLauncher> {
    vec![
        PyLauncher {
            prog: "python".into(),
            pre: vec![],
        },
        PyLauncher {
            prog: "python3".into(),
            pre: vec![],
        },
        PyLauncher {
            prog: "py".into(),
            pre: vec!["-3".into()],
        },
    ]
}

/// 在 PATH 与 resources/bin 中查找可执行文件
fn find_tool(names: &[&str]) -> Option<PathBuf> {
    let mut bases: Vec<PathBuf> = Vec::new();
    if let Ok(path) = std::env::var("PATH") {
        bases.extend(std::env::split_paths(&path));
    }
    if let Ok(cur) = std::env::current_exe() {
        if let Some(dir) = cur.parent() {
            bases.push(dir.join("resources").join("bin"));
            bases.push(dir.join("bin"));
        }
    }
    bases.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("bin"),
    );
    for name in names {
        for base in &bases {
            let p = base.join(name);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn validate_url(url: &str) -> Result<String, AppError> {
    let url = url.trim();
    if url.is_empty() {
        return Err(AppError::new("WEB_BAD_URL", "url 不能为空"));
    }
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(AppError::new(
            "WEB_BAD_URL",
            "只支持 http/https 网址（不支持 file:// / data: / 本地路径）",
        )
        .with_detail(url));
    }
    Ok(url.to_string())
}

fn clamp_timeout(secs: Option<u64>) -> u64 {
    secs.unwrap_or(DEFAULT_TIMEOUT_SECS)
        .clamp(3, MAX_TIMEOUT_SECS)
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

async fn run_program(
    prog: &str,
    args: &[String],
    timeout: Duration,
) -> Result<(i32, String, String), String> {
    let mut cmd = tokio::process::Command::new(prog);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    // 超时后丢弃 future 时自动 kill，避免子进程悬挂。
    let child = cmd
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("启动 {prog} 失败：{e}"))?;
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(out)) => Ok((
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stdout).to_string(),
            String::from_utf8_lossy(&out.stderr).to_string(),
        )),
        Ok(Err(e)) => Err(format!("等待 {prog} 失败：{e}")),
        Err(_) => Err(format!("{prog} 执行超时（{}s）", timeout.as_secs())),
    }
}

async fn run_python(
    py: &PyLauncher,
    code: &str,
    args: &[String],
    timeout: Duration,
) -> Result<(i32, String, String), String> {
    let mut all = py.pre.clone();
    all.push("-c".into());
    all.push(code.into());
    all.extend(args.iter().cloned());
    run_program(&py.prog, &all, timeout).await
}

/// 一次 Python 启动同时探测所有依赖模块，避免起 5 个子进程。
async fn probe_python() -> (Option<PyLauncher>, HashMap<String, bool>) {
    const MODULES: [&str; 5] = [
        "crawl4ai",
        "markitdown",
        "autoscraper",
        "scrapy",
        "browser_use",
    ];
    let code = format!(
        "import importlib.util,json,sys\n\
         mods={mods:?}\n\
         print(json.dumps({{'version':sys.version.split()[0],\
         'mods':{{m: importlib.util.find_spec(m) is not None for m in mods}}}}))",
        mods = MODULES
    );
    for py in py_candidates() {
        if let Ok((0, stdout, _)) = run_python(&py, &code, &[], Duration::from_secs(6)).await {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(stdout.trim()) {
                let mut mods = HashMap::new();
                for m in MODULES {
                    mods.insert(
                        m.to_string(),
                        v.get("mods")
                            .and_then(|x| x.get(m))
                            .and_then(|x| x.as_bool())
                            .unwrap_or(false),
                    );
                }
                return (Some(py), mods);
            }
        }
    }
    (None, HashMap::new())
}

fn is_document_url(url: &str) -> bool {
    let path = url
        .split(['?', '#'])
        .next()
        .unwrap_or(url)
        .to_ascii_lowercase();
    [
        ".pdf", ".docx", ".doc", ".pptx", ".xlsx", ".xls", ".csv", ".md", ".txt",
    ]
    .iter()
    .any(|ext| path.ends_with(ext))
}

/// 纯函数路由：方便单测，不涉及 IO。
fn pick_engine(
    url: &str,
    mode: &str,
    requested: &str,
    available: &HashMap<String, bool>,
) -> String {
    let req = requested.trim().to_ascii_lowercase();
    if !req.is_empty() && req != "auto" {
        return req;
    }
    let has = |id: &str| available.get(id).copied().unwrap_or(false);
    if is_document_url(url) && has("markitdown") {
        return "markitdown".into();
    }
    match mode {
        "browser" | "stealth" | "anti-bot" => {
            if has("scrapling") {
                return "scrapling".into();
            }
            if has("wte") {
                return "wte".into();
            }
        }
        "code" => {
            if has("wte") {
                return "wte".into();
            }
            if has("scrapling") {
                return "scrapling".into();
            }
        }
        "markdown" => {
            if has("wte") {
                return "wte".into();
            }
            if has("crawl4ai") {
                return "crawl4ai".into();
            }
        }
        _ => {}
    }
    "builtin_http".into()
}

fn engine_info(
    id: &str,
    name: &str,
    kind: &str,
    available: bool,
    one_line: &str,
    best_for: &[&str],
    install_hint: &str,
    license: &str,
    repo: &str,
) -> EngineInfo {
    EngineInfo {
        id: id.into(),
        name: name.into(),
        kind: kind.into(),
        available,
        one_line: one_line.into(),
        best_for: best_for.iter().map(|s| s.to_string()).collect(),
        install_hint: install_hint.into(),
        license: license.into(),
        repo: repo.into(),
    }
}

/// 实际探测（每次都起 Python/健康检查，带 30s 缓存供高频调用复用）
async fn detect_capabilities() -> WebCapabilities {
    let (py, mods) = probe_python().await;
    let py_label = py.as_ref().map(|p| p.label());
    let has_mod = |m: &str| mods.get(m).copied().unwrap_or(false);
    let scrapling_ok = crate::commands::scrapling_bridge::scrapling_health()
        .await
        .map(|h| h.reachable)
        .unwrap_or(false);
    let wte_ok = crate::commands::wte_engine::resolve_binary().is_some();
    let curl_ok = find_tool(&[
        "curl-impersonate.exe",
        "curl-impersonate-chrome.exe",
        "curl_chrome116.bat",
        "curl_chrome110.bat",
    ])
    .is_some();
    let scrcpy_ok = find_tool(&["scrcpy.exe", "scrcpy"]).is_some();
    let npx_ok = find_tool(&["npx.cmd", "npx.exe", "npx"]).is_some();
    let firecrawl_ok = std::env::var("FIRECRAWL_API_KEY")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);

    let engines = vec![
        engine_info(
            "builtin_http",
            "内置 HTTP 抓取",
            "builtin",
            true,
            "极速抓静态 HTML / 纯文本，零依赖，永远是最后兜底",
            &["静态页面", "文本提取", "快速探测"],
            "无需安装",
            "Apache-2.0",
            "",
        ),
        engine_info(
            "wte",
            "WTE Browser（内置渲染引擎）",
            "binary",
            wte_ok,
            "Rust 无头渲染，JS 渲染后抓 Markdown/HTML，10 秒硬超时",
            &["SPA 渲染", "JS 数据", "批量抓取"],
            "把 wte_hunter.exe 放入 resources/bin/",
            "Apache-2.0",
            "h4ckf0r0day/obscura",
        ),
        engine_info(
            "scrapling",
            "Scrapling",
            "sidecar",
            scrapling_ok,
            "隐形浏览器 + 自适应选择器，抗 Cloudflare / 页面改版",
            &["反爬", "Cloudflare", "隐形抓取"],
            "启动本地 Scrapling 微服务（127.0.0.1:8888）",
            "BSD-3-Clause",
            "D4Vinci/Scrapling",
        ),
        engine_info(
            "markitdown",
            "Microsoft MarkItDown",
            "python",
            has_mod("markitdown"),
            "PDF / Office / 图片 / 网页统一转干净 Markdown",
            &["PDF", "Office 文档", "图片 OCR", "知识库"],
            "pip install markitdown[all]",
            "MIT",
            "microsoft/markitdown",
        ),
        engine_info(
            "crawl4ai",
            "Crawl4AI",
            "python",
            has_mod("crawl4ai"),
            "异步浏览器渲染 + 正文清洗，直接输出 LLM 友好 Markdown",
            &["批量页面", "Markdown 语料", "JS 渲染"],
            "pip install crawl4ai && playwright install chromium",
            "Apache-2.0",
            "unclecode/crawl4ai",
        ),
        engine_info(
            "autoscraper",
            "AutoScraper",
            "python",
            has_mod("autoscraper"),
            "给几个示例，自动学习列表规则，无需写选择器",
            &["列表页", "重复结构", "免维护规则"],
            "pip install autoscraper",
            "MIT",
            "alirezamika/autoscraper",
        ),
        engine_info(
            "curl_impersonate",
            "curl-impersonate",
            "binary",
            curl_ok,
            "模拟 Chrome 的 TLS/JA3 指纹，绕过基础指纹识别",
            &["指纹伪装", "轻量请求", "反爬探测"],
            "下载 curl-impersonate 二进制放入 resources/bin/",
            "MIT",
            "lwthiker/curl-impersonate",
        ),
        engine_info(
            "firecrawl",
            "Firecrawl",
            "api",
            firecrawl_ok,
            "托管抓取 API，支持全站爬取与结构化抽取",
            &["全站爬取", "结构化数据", "托管服务"],
            "配置 FIRECRAWL_API_KEY，或自托管 Firecrawl",
            "AGPL-3.0",
            "firecrawl/firecrawl",
        ),
        engine_info(
            "scrapy",
            "Scrapy",
            "framework",
            has_mod("scrapy"),
            "工业级爬虫框架：队列、重试、代理轮转、百万级规模",
            &["大规模爬取", "工程化爬虫", "数据管道"],
            "pip install scrapy；适合生成独立爬虫项目，不走内联抓取",
            "BSD-3-Clause",
            "scrapy/scrapy",
        ),
        engine_info(
            "crawlee",
            "Crawlee",
            "framework",
            npx_ok,
            "Node 爬虫框架：代理轮转、指纹伪装、队列管理",
            &["Node 工程", "代理池", "浏览器指纹"],
            "npx crawlee create my-crawler；适合生成独立 Node 爬虫项目",
            "Apache-2.0",
            "apify/crawlee",
        ),
        engine_info(
            "browser_use",
            "browser-use",
            "framework",
            has_mod("browser_use"),
            "LLM 驱动的真人式浏览器 Agent：点击、滚动、登录、填表",
            &["登录后数据", "复杂交互", "未知站点"],
            "pip install browser-use && playwright install chromium；需配置 LLM",
            "MIT",
            "browser-use/browser-use",
        ),
        engine_info(
            "scrcpy",
            "scrcpy",
            "binary",
            scrcpy_ok,
            "远程控制安卓真机，抓取只有 App 没有网页的数据源",
            &["安卓 App", "真机数据", "无网页平台"],
            "下载 scrcpy 放入 resources/bin/，并开启 adb 调试",
            "Apache-2.0",
            "Genymobile/scrcpy",
        ),
    ];

    let available: HashMap<String, bool> = engines
        .iter()
        .map(|e| (e.id.clone(), e.available))
        .collect();
    let recommended = pick_engine("", "markdown", "auto", &available);
    WebCapabilities {
        engines,
        recommended,
        python: py_label,
    }
}

const CAP_TTL: Duration = Duration::from_secs(30);

/// 30 秒缓存，避免每次 web_acquire 都重新探测 Python / Scrapling。
async fn cached_capabilities(force: bool) -> WebCapabilities {
    use tokio::sync::Mutex as AsyncMutex;
    static CACHE: std::sync::OnceLock<AsyncMutex<Option<(Instant, WebCapabilities)>>> =
        std::sync::OnceLock::new();
    let cache = CACHE.get_or_init(|| AsyncMutex::new(None));
    if !force {
        let guard = cache.lock().await;
        if let Some((at, caps)) = guard.as_ref() {
            if at.elapsed() < CAP_TTL {
                return caps.clone();
            }
        }
    }
    let fresh = detect_capabilities().await;
    *cache.lock().await = Some((Instant::now(), fresh.clone()));
    fresh
}

/// 列出 10 个开源采集项目 + 2 个平台内置引擎的可用状态。
/// `force=true` 跳过 30 秒缓存（设置页「重新探测」用）。
#[tauri::command]
pub async fn web_capabilities(force: Option<bool>) -> WebCapabilities {
    cached_capabilities(force.unwrap_or(false)).await
}

/// 统一采集入口：主脑只需给 URL 和想要的形态，平台自动选引擎。
#[tauri::command]
pub async fn web_acquire(
    url: String,
    engine: Option<String>,
    mode: Option<String>,
    examples: Option<Vec<String>>,
    timeout_secs: Option<u64>,
) -> Result<WebAcquireResult, AppError> {
    let url = validate_url(&url)?;
    let started = Instant::now();
    let requested = engine.unwrap_or_else(|| "auto".into());
    let mode = mode
        .unwrap_or_else(|| "markdown".into())
        .to_ascii_lowercase();
    let timeout = clamp_timeout(timeout_secs);
    let caps = cached_capabilities(false).await;
    let available: HashMap<String, bool> = caps
        .engines
        .iter()
        .map(|e| (e.id.clone(), e.available))
        .collect();
    let picked = pick_engine(&url, &mode, &requested, &available);
    let name = caps
        .engines
        .iter()
        .find(|e| e.id == picked)
        .map(|e| e.name.clone())
        .unwrap_or_else(|| picked.clone());

    let mut degraded_reason = None;
    let mut notes: Vec<String> = Vec::new();
    let mut content_type = "text".to_string();
    let mut content = String::new();
    let mut title: Option<String> = None;
    let mut ok = true;

    match picked.as_str() {
        "builtin_http" => {
            let r = crate::commands::fetch_url::fetch_url_text(url.clone()).await?;
            ok = r.ok;
            content = r.text;
            content_type = "text".into();
            if let Some(e) = r.error {
                notes.push(e);
            }
        }
        "wte" => {
            // wte 的 output 只接受 markdown / text / html / code；
            // browser/stealth 是路由语义，这里统一落成 markdown。
            let wte_mode = match mode.as_str() {
                "browser" | "stealth" | "anti-bot" | "markdown" => "markdown",
                "code" => "code",
                "html" => "html",
                _ => "text",
            };
            let r = crate::commands::wte_engine::wte_fetch(
                url.clone(),
                None,
                None,
                Some(wte_mode.to_string()),
                Some(timeout),
            )
            .await?;
            ok = r.ok;
            content = r.output;
            title = Some(r.title);
            content_type = if r.format == "markdown" {
                "markdown".into()
            } else {
                r.format
            };
            degraded_reason = r.degraded_reason;
        }
        "scrapling" => {
            let r = crate::commands::scrapling_bridge::fetch_via_scrapling(
                url.clone(),
                Some(mode.clone()),
            )
            .await?;
            ok = r.ok;
            content = r.text;
            title = r.title;
            content_type = r.content_type;
            if r.blocks.iter().any(|b| !b.code.trim().is_empty()) {
                let joined = r
                    .blocks
                    .iter()
                    .map(|b| format!("```{}\n{}\n```", b.lang, b.code))
                    .collect::<Vec<_>>()
                    .join("\n\n");
                content = joined;
                content_type = "code".into();
            }
            if let Some(e) = r.error {
                notes.push(e);
            }
        }
        "markitdown" => {
            let downloaded = download_to_temp(&url, timeout).await?;
            let py = py_candidates();
            let mut output = String::new();
            let mut last_err = String::new();
            for p in &py {
                match run_python(
                    p,
                    "import sys, markitdown\nmd = markitdown.MarkItDown()\nprint(md.convert(sys.argv[1]).text_content)",
                    &[downloaded.to_string_lossy().to_string()],
                    Duration::from_secs(timeout),
                )
                .await
                {
                    Ok((0, stdout, _)) => {
                        output = stdout;
                        break;
                    }
                    Ok((code, _, stderr)) => {
                        last_err = format!("markitdown 退出码 {code}：{stderr}");
                    }
                    Err(e) => last_err = e,
                }
            }
            let _ = std::fs::remove_file(&downloaded);
            if output.trim().is_empty() {
                ok = false;
                notes.push(if last_err.is_empty() {
                    "MarkItDown 未安装或未返回内容".into()
                } else {
                    last_err
                });
            } else {
                content = output;
                content_type = "markdown".into();
            }
        }
        "crawl4ai" => {
            let py = py_candidates();
            let script = "import asyncio,sys\n\
                from crawl4ai import AsyncWebCrawler\n\
                async def main():\n\
                    async with AsyncWebCrawler(verbose=False) as c:\n\
                        r = await c.arun(url=sys.argv[1])\n\
                        md = getattr(r, 'markdown', '') or getattr(r, 'cleaned_html', '') or getattr(r, 'html', '')\n\
                        print(md if isinstance(md, str) else str(md))\n\
                asyncio.run(main())";
            match run_first_python(&py, script, &[url.clone()], timeout).await {
                Ok(out) => {
                    content = out;
                    content_type = "markdown".into();
                }
                Err(e) => {
                    ok = false;
                    notes.push(e);
                }
            }
        }
        "autoscraper" => {
            let wanted = examples.unwrap_or_default();
            if wanted.is_empty() {
                ok = false;
                notes.push(
                    "AutoScraper 需要至少 1 个示例值（examples），例如商品标题 / 价格 / 链接"
                        .into(),
                );
            } else {
                let py = py_candidates();
                let script = "import json,sys\n\
                    from autoscraper import AutoScraper\n\
                    s = AutoScraper()\n\
                    s.build(sys.argv[1], json.loads(sys.argv[2]))\n\
                    print(json.dumps(s.get_result_similar(sys.argv[1], grouped=False), ensure_ascii=False))";
                let args = vec![
                    url.clone(),
                    serde_json::to_string(&wanted).unwrap_or_else(|_| "[]".into()),
                ];
                match run_first_python(&py, script, &args, timeout).await {
                    Ok(out) => {
                        content = out;
                        content_type = "json".into();
                    }
                    Err(e) => {
                        ok = false;
                        notes.push(e);
                    }
                }
            }
        }
        "curl_impersonate" => {
            let tool = find_tool(&[
                "curl-impersonate.exe",
                "curl-impersonate-chrome.exe",
                "curl_chrome116.bat",
                "curl_chrome110.bat",
            ]);
            match tool {
                Some(bin) => {
                    let args = vec![
                        "--impersonate".to_string(),
                        "chrome".to_string(),
                        "--compressed".to_string(),
                        "-sL".to_string(),
                        "--max-time".to_string(),
                        timeout.to_string(),
                        url.clone(),
                    ];
                    match run_program(&bin.to_string_lossy(), &args, Duration::from_secs(timeout))
                        .await
                    {
                        Ok((0, out, _)) => {
                            content = out;
                            content_type = "html".into();
                        }
                        Ok((code, _, err)) => {
                            ok = false;
                            notes.push(format!("curl-impersonate 退出码 {code}：{err}"));
                        }
                        Err(e) => {
                            ok = false;
                            notes.push(e);
                        }
                    }
                }
                None => {
                    ok = false;
                    notes.push(
                        "curl-impersonate 未安装；下载二进制放入 resources/bin/ 后即可启用".into(),
                    );
                }
            }
        }
        "firecrawl" => {
            let key = std::env::var("FIRECRAWL_API_KEY").unwrap_or_default();
            if key.trim().is_empty() {
                ok = false;
                notes.push("Firecrawl 需要 FIRECRAWL_API_KEY（或自托管实例）".into());
            } else {
                let client = reqwest::Client::builder()
                    .timeout(Duration::from_secs(timeout))
                    .build()
                    .map_err(|e| {
                        AppError::new("WEB_HTTP_BUILD", format!("构建 HTTP 客户端失败：{e}"))
                    })?;
                let resp = client
                    .post("https://api.firecrawl.dev/v1/scrape")
                    .bearer_auth(key)
                    .json(&serde_json::json!({ "url": url, "formats": ["markdown"] }))
                    .send()
                    .await
                    .map_err(|e| {
                        AppError::new("WEB_FIRECRAWL", format!("Firecrawl 请求失败：{e}"))
                    })?;
                let status = resp.status();
                let text = resp.text().await.unwrap_or_default();
                if !status.is_success() {
                    ok = false;
                    notes.push(format!("Firecrawl HTTP {}：{}", status.as_u16(), text));
                } else {
                    let v: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
                    content = v
                        .get("data")
                        .and_then(|d| d.get("markdown"))
                        .and_then(|m| m.as_str())
                        .unwrap_or("")
                        .to_string();
                    title = v
                        .get("data")
                        .and_then(|d| d.get("metadata"))
                        .and_then(|m| m.get("title"))
                        .and_then(|t| t.as_str())
                        .map(|s| s.to_string());
                    content_type = "markdown".into();
                    ok = !content.trim().is_empty();
                }
            }
        }
        "scrapy" => {
            ok = false;
            notes.push("Scrapy 是工程化框架，不适合单次内联抓取；请用 `scrapy startproject` 生成独立爬虫项目，或改用 wte/crawl4ai 做单页抓取".into());
        }
        "crawlee" => {
            ok = false;
            notes.push("Crawlee 是 Node 工程化框架；请用 `npx crawlee create` 生成项目，或改用 wte/crawl4ai 做单页抓取".into());
        }
        "browser_use" => {
            ok = false;
            notes.push("browser-use 需要 LLM + Playwright 会话；适合生成自动化脚本或接入开发者模式工具链，不建议单次内联调用".into());
        }
        "scrcpy" => {
            ok = false;
            notes.push(
                "scrcpy 用于安卓真机镜像，不是网页采集器；请配合 ADB 命令抓取 App 内数据".into(),
            );
        }
        other => {
            return Err(AppError::new(
                "WEB_BAD_ENGINE",
                format!("未知采集引擎：{other}"),
            ));
        }
    }

    let truncated = content.len() > MAX_CONTENT_BYTES;
    if truncated {
        truncate_utf8(&mut content, MAX_CONTENT_BYTES);
    }
    if !ok && content.trim().is_empty() && notes.is_empty() {
        notes.push("采集未返回内容".into());
    }
    Ok(WebAcquireResult {
        ok,
        engine: picked,
        engine_name: name,
        url,
        content_type,
        content,
        title,
        truncated,
        elapsed_ms: started.elapsed().as_millis() as u64,
        degraded_reason,
        notes,
    })
}

/// 按字节上限截断，但必须落在 UTF-8 字符边界，避免 String::truncate panic。
fn truncate_utf8(s: &mut String, max_bytes: usize) {
    if s.len() <= max_bytes {
        return;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s.truncate(end);
}

async fn run_first_python(
    py: &[PyLauncher],
    code: &str,
    args: &[String],
    timeout: u64,
) -> Result<String, String> {
    let mut last = String::from("未找到可用的 Python 解释器");
    for p in py {
        match run_python(p, code, args, Duration::from_secs(timeout)).await {
            Ok((0, out, _)) => return Ok(out),
            Ok((code, _, err)) => last = format!("Python 退出码 {code}：{err}"),
            Err(e) => last = e,
        }
    }
    Err(last)
}

/// 下载到临时文件（MarkItDown 按扩展名判断文件类型）
async fn download_to_temp(url: &str, timeout: u64) -> Result<PathBuf, AppError> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout))
        .build()
        .map_err(|e| AppError::new("WEB_HTTP_BUILD", format!("构建 HTTP 客户端失败：{e}")))?;
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| AppError::new("WEB_DOWNLOAD", format!("下载失败：{e}")))?;
    if !resp.status().is_success() {
        return Err(AppError::new(
            "WEB_DOWNLOAD",
            format!("下载返回 HTTP {}", resp.status().as_u16()),
        ));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| AppError::new("WEB_DOWNLOAD", format!("读取响应失败：{e}")))?;
    if bytes.len() > 64 * 1024 * 1024 {
        return Err(AppError::new(
            "WEB_DOWNLOAD",
            "文件超过 64MB，已拒绝下载；请改用专用下载器或缩小目标",
        ));
    }
    let ext = url
        .split(['?', '#'])
        .next()
        .unwrap_or(url)
        .rsplit('.')
        .next()
        .filter(|e| e.len() <= 6)
        .unwrap_or("bin");
    let path = std::env::temp_dir().join(format!(
        "wte-acquire-{}-{}.{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
        ext
    ));
    std::fs::write(&path, &bytes)
        .map_err(|e| AppError::new("WEB_TEMP", format!("写临时文件失败：{e}")))?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn avail(ids: &[&str]) -> HashMap<String, bool> {
        ids.iter().map(|s| (s.to_string(), true)).collect()
    }

    #[test]
    fn auto_prefers_markitdown_for_documents() {
        let a = avail(&["markitdown", "wte"]);
        assert_eq!(
            pick_engine("https://x.com/a.pdf", "markdown", "auto", &a),
            "markitdown"
        );
    }

    #[test]
    fn auto_prefers_scrapling_for_stealth() {
        let a = avail(&["scrapling", "wte"]);
        assert_eq!(
            pick_engine("https://x.com", "browser", "auto", &a),
            "scrapling"
        );
    }

    #[test]
    fn auto_falls_back_to_builtin() {
        let a = HashMap::new();
        assert_eq!(
            pick_engine("https://x.com", "markdown", "auto", &a),
            "builtin_http"
        );
    }

    #[test]
    fn explicit_engine_wins() {
        let a = avail(&["wte"]);
        assert_eq!(
            pick_engine("https://x.com", "markdown", "crawl4ai", &a),
            "crawl4ai"
        );
    }

    #[test]
    fn document_detection_ignores_query() {
        assert!(is_document_url("https://x.com/a.pdf?token=1"));
        assert!(!is_document_url("https://x.com/a"));
    }

    #[test]
    fn truncation_never_splits_utf8() {
        let mut s = "中文内容abc".to_string();
        truncate_utf8(&mut s, 4);
        assert_eq!(s, "中");
        let mut ascii = "abcdef".to_string();
        truncate_utf8(&mut ascii, 3);
        assert_eq!(ascii, "abc");
    }
}
