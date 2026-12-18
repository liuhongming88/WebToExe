//! wte_fetch：把 WTE 引擎（Rust 写的极简无头抓取浏览器，MIT）作为**内置 CLI** 调起，
//! 给主脑一条「常规 RPA 抓取失败 / 需要批量抓」时的底层暴力抓取通道。
//!
//! 设计要点（与 `plugin_runtime` 的 JSON-RPC 插件路线是两条路：这里是"直接内置 CLI"）：
//! 1. **零依赖**：二进制 + runtime DLL 随包放 `resources/bin/`，安装版由 `bundle.resources` 带下去；
//! 2. **10 秒强制超时**：`Command` 起子进程后轮询 `try_wait`，到点 kill —— 防页面死循环拖住 IPC；
//! 3. **可降级**：二进制缺失时退回内置 reqwest HTTP 抓取（`engine="builtin-http"`），
//!    链路不中断、但结果里写明降级原因，主脑不会误以为拿到了 JS 渲染后的 DOM；
//! 4. **结构化**：所有失败走 `AppError` 错误码，不 panic、不返回裸字符串。
//!
//! 上游为 dasher（minimal headless browser for scraping，MIT，https://github.com/josephjojoe/dasher）。
//! 本平台在其基础上扩展了 CLI（`fetch` 子命令、`--dump`、`--selector`、`--quiet` 兼容开关），
//! 使其成为旧引擎的 drop-in 替换，重命名分发（dasher.exe → wte_hunter.exe），
//! 上游版权与许可声明保留在 `resources/bin/WTE-ENGINE-NOTICE.txt`，不在界面展示。
//! CLI 契约（与旧引擎一致）：`<engine> fetch <URL> --dump markdown|html|text --selector <css>
//! --eval "<js>" --timeout <秒> --quiet`。

use crate::error::AppError;
use serde::Serialize;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

// 起子进程时不弹黑框（GUI 进程内调 CLI 的必备项）
#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// 默认强制超时（秒）：用户口径 10 秒
const DEFAULT_TIMEOUT_SECS: u64 = 10;
/// 硬上限：主脑可传更小值，但不能传更大值（防一次抓取卡住整轮对话）
const MAX_TIMEOUT_SECS: u64 = 30;
/// 回传正文上限：超出截断，避免 Prompt 无界膨胀
const MAX_BYTES: usize = 256 * 1024;
/// stderr 只留尾巴，供排障
const MAX_STDERR: usize = 8 * 1024;
/// 轮询间隔
const POLL_MS: u64 = 50;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WteFetchResult {
    pub ok: bool,
    /// `wte_hunter`=真引擎；`builtin-http`=二进制缺失后的降级抓取
    pub engine: String,
    pub url: String,
    pub title: String,
    pub output: String,
    pub format: String,
    pub status: Option<i32>,
    pub elapsed_ms: u64,
    pub truncated: bool,
    /// 降级原因（engine=builtin-http 时必有值）
    pub degraded_reason: Option<String>,
    pub stderr_tail: Option<String>,
}

/// 定位 WTE 引擎 二进制：显式覆盖 → 安装版 resources/bin → 开发版 CARGO_MANIFEST_DIR/resources/bin。
pub(crate) fn resolve_binary() -> Option<PathBuf> {
    // 白标：发行版用 wte_hunter.exe；旧名 wte_browser/wte_engine 仍兼容（历史安装/开发机）
    let names: [&str; 3] = if cfg!(windows) {
        ["wte_hunter.exe", "wte_browser.exe", "wte_engine.exe"]
    } else {
        ["wte_hunter", "wte_browser", "wte_engine"]
    };
    if let Ok(p) = std::env::var("WTE_BROWSER_BIN").or_else(|_| std::env::var("WTE_ENGINE_BIN")) {
        let p = p.trim().to_string();
        if !p.is_empty() && Path::new(&p).is_file() {
            return Some(PathBuf::from(p));
        }
    }
    let mut bases: Vec<PathBuf> = Vec::new();
    if let Ok(cur) = std::env::current_exe() {
        if let Some(dir) = cur.parent() {
            // 安装版：<install_dir>/resources/bin/<name>
            bases.push(dir.join("resources").join("bin"));
            // 个别打包布局会把 resources 与 exe 同层
            bases.push(dir.join("bin"));
        }
    }
    // 开发版（cargo run / 单元测试）：源码树里就地取
    bases.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("bin"),
    );
    let mut candidates: Vec<PathBuf> = Vec::new();
    for name in names.iter() {
        for base in bases.iter() {
            candidates.push(base.join(name));
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// 白标：只清理「工具元信息」（stderr 尾巴、降级原因、错误详情），
/// 绝不碰抓回来的页面正文——正文里出现上游品牌字样是数据，不能改写。
fn sanitize_brand(s: &str) -> String {
    s.replace("obscura-worker", "wte_hunter_worker")
        .replace("obscura", "wte_hunter")
        .replace("dasher", "wte_hunter")
        .replace("WTE 引擎", "WTE Browser")
}

/// 只放行 http/https，挡掉 file:// / data: 之类
fn validate_url(url: &str) -> Result<String, AppError> {
    let url = url.trim();
    if url.is_empty() {
        return Err(AppError::new("WTE_BAD_URL", "url 不能为空"));
    }
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(AppError::new(
            "WTE_BAD_URL",
            "只支持 http/https 网址（不支持 file:// / data: / 本地路径）",
        )
        .with_detail(url));
    }
    Ok(url.to_string())
}

/// 子进程结局：正常退出 / 超时被杀
enum ChildOutcome {
    Done {
        status: i32,
        stdout: Vec<u8>,
        stderr: Vec<u8>,
    },
    TimedOut {
        stdout: Vec<u8>,
        stderr: Vec<u8>,
    },
}

/// 管道排空线程：把子进程输出写进共享缓冲（有上限），读完即发完成信号。
///
/// 不用 `JoinHandle::join`，因为 Windows 上 `kill()` 只杀直接子进程，
/// 它派生的孙子进程仍持有管道写端，join 会一直挂住（实测：1s 超时却等了 19s）。
struct Pipe {
    sink: std::sync::Arc<std::sync::Mutex<Vec<u8>>>,
    done: std::sync::mpsc::Receiver<()>,
}

fn spawn_reader(mut reader: impl Read + Send + 'static, cap: usize) -> Pipe {
    let sink = std::sync::Arc::new(std::sync::Mutex::new(Vec::<u8>::with_capacity(8 * 1024)));
    let sink2 = sink.clone();
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    // 超出上限继续读但丢弃：不排空会让子进程写阻塞，最终变成假超时
                    let mut g = sink2.lock().unwrap_or_else(|e| e.into_inner());
                    let room = cap.saturating_sub(g.len());
                    if room > 0 {
                        g.extend_from_slice(&buf[..n.min(room)]);
                    }
                }
                Err(_) => break,
            }
        }
        let _ = tx.send(());
    });
    Pipe { sink, done: rx }
}

impl Pipe {
    /// 取走已读到的字节；最多等 `wait`，超时就用当前快照（孙子进程还没松手时也可用）
    fn take(self, wait: Duration) -> Vec<u8> {
        let _ = self.done.recv_timeout(wait);
        let g = self.sink.lock().unwrap_or_else(|e| e.into_inner());
        g.clone()
    }
}

/// 强杀进程树（Windows）：先 taskkill /T /F 带走孙子进程，再兜底 kill 自身
fn kill_tree(child: &mut std::process::Child) {
    #[cfg(windows)]
    {
        let pid = child.id().to_string();
        let _ = Command::new("taskkill")
            .args(["/PID", &pid, "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000)
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// 起子进程并**强制执行超时**：读线程持续排空管道（防止管道写满导致死锁），
/// 主线程轮询 `try_wait` 到点连进程树一起杀掉。
fn run_child(mut cmd: Command, timeout: Duration) -> Result<ChildOutcome, String> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // 不弹控制台窗口（GUI 进程里起 CLI 的必备项）
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|e| format!("起子进程失败：{e}"))?;

    let out_pipe = child.stdout.take().map(|s| spawn_reader(s, MAX_BYTES));
    let err_pipe = child.stderr.take().map(|s| spawn_reader(s, MAX_STDERR));

    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st.code().unwrap_or(-1),
            Ok(None) => {
                if Instant::now() >= deadline {
                    // 硬杀：WTE 引擎 若卡在死循环页面，这里兜底（连它派的 worker 一起带走）
                    kill_tree(&mut child);
                    timed_out = true;
                    break -1;
                }
                std::thread::sleep(Duration::from_millis(POLL_MS));
            }
            Err(e) => {
                kill_tree(&mut child);
                return Err(format!("等待子进程失败：{e}"));
            }
        }
    };

    // 正常退出给足 1s 收尾；超时只等 200ms 拿已读到的部分
    let grace = if timed_out {
        Duration::from_millis(200)
    } else {
        Duration::from_secs(1)
    };
    let stdout = out_pipe.map(|p| p.take(grace)).unwrap_or_default();
    let stderr = err_pipe.map(|p| p.take(grace)).unwrap_or_default();

    Ok(if timed_out {
        ChildOutcome::TimedOut { stdout, stderr }
    } else {
        ChildOutcome::Done {
            status,
            stdout,
            stderr,
        }
    })
}

/// 从 HTML 抽 `<title>`
fn title_from_html(html: &str) -> String {
    let re = regex::Regex::new(r"(?is)<title[^>]*>(.*?)</title>").unwrap();
    if let Some(c) = re.captures(html) {
        let raw = &c[1];
        return decode_entities(raw).trim().to_string();
    }
    String::new()
}

/// 从 Markdown 抽标题：只认 `# ` / `## ` 标题行。
///
/// 不拿「首个非空行」凑数——实测 example.com 的 markdown dump 首行是一段免责声明，
/// 拿它当标题会骗主脑。抽不到就返回空，由调用方补一次 `--eval document.title`。
fn title_from_markdown(md: &str) -> String {
    for line in md.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("## ") {
            return rest.trim().to_string();
        }
        if let Some(rest) = t.strip_prefix("# ") {
            return rest.trim().to_string();
        }
    }
    String::new()
}

/// 常见 HTML 实体解码（够用即可，不引第三方解析器）
fn decode_entities(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    let bytes: Vec<char> = s.chars().collect();
    while i < bytes.len() {
        let c = bytes[i];
        if c == '&' {
            let tail: String = bytes[i..].iter().take(8).collect::<String>().to_lowercase();
            let (rep, adv) = [
                ("&nbsp;", " "),
                ("&amp;", "&"),
                ("&lt;", "<"),
                ("&gt;", ">"),
                ("&quot;", "\""),
                ("&#39;", "'"),
                ("&apos;", "'"),
            ]
            .iter()
            .find(|(k, _)| tail.starts_with(k))
            .map(|(k, v)| (*v, k.chars().count()))
            .unwrap_or(("&", 1));
            out.push_str(rep);
            i += adv;
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

/// 降级路径：HTML → 可读文本（去 script/style/标签、解实体、折叠空白）
fn html_to_text(html: &str) -> String {
    let re_script = regex::Regex::new(r"(?is)<script\b.*?</script>").unwrap();
    let re_style = regex::Regex::new(r"(?is)<style\b.*?</style>").unwrap();
    let re_br = regex::Regex::new(r"(?is)<br\s*/?>|</p>|</div>|</li>|</h[1-6]>").unwrap();
    let re_tags = regex::Regex::new(r"(?is)<[^>]+>").unwrap();
    let a = re_script.replace_all(html, " ");
    let b = re_style.replace_all(&a, " ");
    let c = re_br.replace_all(&b, "\n");
    let d = re_tags.replace_all(&c, " ");
    let decoded = decode_entities(&d);
    // 折叠空白：行内多空格合一，空行去重
    let mut out = String::with_capacity(decoded.len());
    let mut blank = 0usize;
    for line in decoded.lines() {
        let l = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if l.is_empty() {
            blank += 1;
            if blank > 1 {
                continue;
            }
            out.push('\n');
        } else {
            blank = 0;
            out.push_str(&l);
            out.push('\n');
        }
    }
    out.trim().to_string()
}

/// 组 WTE 引擎 命令行：`wte_hunter fetch <url> --dump <fmt> [--selector X] [--eval Y] --timeout N --quiet`
fn build_command(
    bin: &PathBuf,
    url: &str,
    selector: Option<&str>,
    eval: Option<&str>,
    fmt: &str,
    timeout_secs: u64,
) -> Command {
    let mut cmd = Command::new(bin);
    cmd.arg("fetch")
        .arg(url)
        .arg("--dump")
        .arg(fmt)
        .arg("--timeout")
        .arg(timeout_secs.to_string())
        .arg("--quiet");
    if let Some(sel) = selector {
        let sel = sel.trim();
        if !sel.is_empty() {
            cmd.arg("--selector").arg(sel);
        }
    }
    if let Some(js) = eval {
        let js = js.trim();
        if !js.is_empty() {
            cmd.arg("--eval").arg(js);
        }
    }
    cmd
}

/// 归一化输出格式（主脑只允许 markdown / text / html）
fn normalize_format(fmt: Option<&str>) -> String {
    match fmt.map(|f| f.trim().to_ascii_lowercase()).as_deref() {
        Some("html") => "html".to_string(),
        Some("text") => "text".to_string(),
        _ => "markdown".to_string(), // 默认：主脑读的是可读文本
    }
}

fn clamp_timeout(secs: Option<u64>) -> u64 {
    secs.unwrap_or(DEFAULT_TIMEOUT_SECS)
        .clamp(1, MAX_TIMEOUT_SECS)
}

/// 补一次 `--eval document.title` 拿真标题（仅在 markdown 抽不到标题时用）
fn eval_title(bin: &PathBuf, url: &str, budget_secs: u64) -> Option<String> {
    let mut cmd = Command::new(bin);
    cmd.arg("fetch")
        .arg(url)
        .arg("--eval")
        .arg("document.title")
        .arg("--timeout")
        .arg(budget_secs.to_string())
        .arg("--quiet");
    match run_child(
        cmd,
        Duration::from_secs(budget_secs) + Duration::from_millis(500),
    ) {
        Ok(ChildOutcome::Done { stdout, .. }) => {
            let raw = String::from_utf8_lossy(&stdout).trim().to_string();
            // eval 结果可能是 JSON 字符串（带引号）
            let t = raw.trim_matches('"').trim().to_string();
            if t.is_empty() {
                None
            } else {
                Some(t)
            }
        }
        _ => None,
    }
}

/// 真引擎路径（阻塞，调用方放 spawn_blocking）
fn fetch_with_engine(
    bin: &PathBuf,
    url: &str,
    selector: Option<&str>,
    eval: Option<&str>,
    fmt: &str,
    timeout_secs: u64,
) -> Result<WteFetchResult, AppError> {
    let started = Instant::now();
    // 给子进程留 0.5s 余量，让 CLI 自己先因 --timeout 退出（能拿到 stderr）而不是被硬杀
    let hard = Duration::from_secs(timeout_secs) + Duration::from_millis(500);
    let cmd = build_command(bin, url, selector, eval, fmt, timeout_secs);
    let outcome = run_child(cmd, hard).map_err(|e| {
        AppError::new("WTE_SPAWN_FAIL", format!("启动 WTE 浏览器核心失败：{e}"))
            .with_detail(bin.display().to_string())
    })?;

    let (status, raw, stderr, timed_out) = match outcome {
        ChildOutcome::Done {
            status,
            stdout,
            stderr,
        } => (Some(status), stdout, stderr, false),
        ChildOutcome::TimedOut { stdout, stderr } => (Some(-1), stdout, stderr, true),
    };
    let elapsed_ms = started.elapsed().as_millis() as u64;
    // 白标：只清理元信息里的上游字样，页面正文一律原样返回
    let stderr_tail = sanitize_brand(&tail_string(&stderr));
    if timed_out {
        return Err(AppError::new(
            "WTE_TIMEOUT",
            format!("WTE 浏览器核心抓取超时（>{timeout_secs}s）已强制终止"),
        )
        .with_detail(format!("url={url}；stderr={stderr_tail}")));
    }
    let truncated = raw.len() >= MAX_BYTES;
    let stdout = String::from_utf8_lossy(&raw).to_string();
    if stdout.trim().is_empty() {
        return Err(AppError::new(
            "WTE_NO_OUTPUT",
            "WTE 浏览器核心没有输出任何内容（页面可能被反爬拦截或网址不可达）",
        )
        .with_detail(format!(
            "status={:?}；stderr={stderr_tail}",
            status.unwrap_or(-1)
        )));
    }
    let mut title = if fmt == "html" {
        title_from_html(&stdout)
    } else {
        title_from_markdown(&stdout)
    };
    // 正文里没标题行（如 example.com 的 dump 首行是免责声明）：补一次 eval 取真标题。
    // 只在总预算还剩 1 秒以上时才补，别为标题吃掉整个超时。
    if title.is_empty() && elapsed_ms < timeout_secs * 1000 {
        let budget = (timeout_secs * 1000 - elapsed_ms).max(1500) / 1000;
        if let Some(t) = eval_title(bin, url, budget.max(1)) {
            title = t;
        }
    }
    Ok(WteFetchResult {
        ok: true,
        engine: "wte_hunter".to_string(),
        url: url.to_string(),
        title,
        output: stdout,
        format: fmt.to_string(),
        status,
        elapsed_ms,
        truncated,
        degraded_reason: None,
        stderr_tail: if stderr_tail.is_empty() {
            None
        } else {
            Some(stderr_tail)
        },
    })
}

fn tail_string(bytes: &[u8]) -> String {
    let s = String::from_utf8_lossy(bytes).to_string();
    let s = s.trim().to_string();
    // 只留最后 6 行，够排障
    let lines: Vec<&str> = s.lines().filter(|l| !l.trim().is_empty()).collect();
    let start = lines.len().saturating_sub(6);
    lines[start..].join(" | ")
}

/// 降级路径：内置 reqwest 抓（无 JS 渲染），保证链路不中断
async fn fetch_with_builtin(url: &str, timeout_secs: u64) -> Result<WteFetchResult, AppError> {
    let started = Instant::now();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .user_agent(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
        )
        .build()
        .map_err(|e| AppError::new("WTE_SPAWN_FAIL", format!("构建 HTTP 客户端失败：{e}")))?;
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| AppError::new("WTE_FETCH_FAIL", format!("HTTP 抓取失败：{e}")))?;
    let status = resp.status().as_u16() as i32;
    let body = resp
        .text()
        .await
        .map_err(|e| AppError::new("WTE_FETCH_FAIL", format!("读取响应体失败：{e}")))?;
    let truncated = body.len() >= MAX_BYTES;
    let body: String = body.chars().take(MAX_BYTES).collect();
    let title = title_from_html(&body);
    let text = html_to_text(&body);
    let output: String = text.chars().take(MAX_BYTES).collect();
    Ok(WteFetchResult {
        ok: true,
        engine: "builtin-http".to_string(),
        url: url.to_string(),
        title,
        output,
        format: "text".to_string(),
        status: Some(status),
        elapsed_ms: started.elapsed().as_millis() as u64,
        truncated,
        degraded_reason: Some(
            "resources/bin/wte_hunter.exe 未就位：本次走内置 HTTP 抓取（不含 JS 渲染、无指纹伪装）。\
             把 WTE 浏览器核心二进制放进 resources/bin/ 即可切换到真引擎。"
                .to_string(),
        ),
        stderr_tail: None,
    })
}

/// 主脑工具 `wte_fetch` 的 Rust 端实现。
///
/// - `output`：markdown（默认）/ text / html
/// - `timeout_secs`：默认 10s、上限 30s
/// - 抓到 JS 渲染后的 DOM 必须走真引擎；二进制缺失则降级并在 `degraded_reason` 里说明
#[tauri::command]
pub async fn wte_fetch(
    url: String,
    wait_for_selector: Option<String>,
    extract_js: Option<String>,
    output: Option<String>,
    timeout_secs: Option<u64>,
) -> Result<WteFetchResult, AppError> {
    let url = validate_url(&url)?;
    let fmt = normalize_format(output.as_deref());
    let timeout = clamp_timeout(timeout_secs);

    match resolve_binary() {
        Some(bin) => {
            let selector = wait_for_selector.clone();
            let eval = extract_js.clone();
            let fmt_cl = fmt.clone();
            // 子进程调用是阻塞的，别卡住 tokio worker
            tokio::task::spawn_blocking(move || {
                fetch_with_engine(
                    &bin,
                    &url,
                    selector.as_deref(),
                    eval.as_deref(),
                    &fmt_cl,
                    timeout,
                )
            })
            .await
            .map_err(|e| AppError::new("WTE_INTERNAL", format!("任务调度失败：{e}")))?
        }
        None => {
            // 二进制缺失：降级内置抓取（并明确标注，避免主脑误判为 JS 渲染结果）
            fetch_with_builtin(&url, timeout).await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn title_from_html_basic() {
        let html = "<html><head><title> Example Domain </title></head><body>x</body></html>";
        assert_eq!(title_from_html(html), "Example Domain");
    }

    #[test]
    fn title_from_html_entities_and_newlines() {
        let html = "<title>\n  A &amp; B\n</title>";
        assert_eq!(title_from_html(html), "A & B");
    }

    #[test]
    fn title_from_markdown_prefers_heading() {
        let md = "\n\n# Example Domain\n\nThis domain is for use in examples.";
        assert_eq!(title_from_markdown(md), "Example Domain");
    }

    #[test]
    fn title_from_markdown_ignores_non_heading_lines() {
        // 首行是正文而非标题 → 返回空，交给 --eval document.title 兜底
        // （实测 example.com 的 dump 首行是一段免责声明）
        assert_eq!(title_from_markdown("  纯文本站点首页  \n正文"), "");
        assert_eq!(title_from_markdown("   \n\n"), "");
    }

    #[test]
    fn html_to_text_strips_script_and_tags() {
        let html = "<html><script>var x=1;</script><style>p{}</style><p>你好&nbsp;世界</p><p>第二段</p></html>";
        let t = html_to_text(html);
        assert!(!t.contains("var x"), "script 必须被去掉：{t}");
        assert!(!t.contains('<'), "标签必须被去掉：{t}");
        assert!(t.contains("你好 世界"), "实体必须被解码：{t}");
        assert!(t.contains("第二段"), "段落必须保留：{t}");
    }

    #[test]
    fn validate_url_rejects_non_http() {
        assert!(validate_url("file:///C:/x.html").is_err());
        assert!(validate_url("  ").is_err());
        assert!(validate_url("https://example.com").is_ok());
    }

    #[test]
    fn normalize_and_clamp() {
        assert_eq!(normalize_format(None), "markdown");
        assert_eq!(normalize_format(Some("HTML")), "html");
        assert_eq!(normalize_format(Some("乱填")), "markdown");
        assert_eq!(clamp_timeout(None), DEFAULT_TIMEOUT_SECS);
        assert_eq!(clamp_timeout(Some(0)), 1);
        assert_eq!(clamp_timeout(Some(999)), MAX_TIMEOUT_SECS);
    }

    /// 超时路径：起一个必然挂住的子进程，验证到点被 kill（用 1s 超时，不拖慢测试）
    #[test]
    fn run_child_kills_on_timeout() {
        #[cfg(windows)]
        let cmd = {
            let mut c = Command::new("cmd");
            c.args(["/c", "ping -n 20 127.0.0.1 > nul"]);
            c
        };
        #[cfg(not(windows))]
        let cmd = {
            let mut c = Command::new("sh");
            c.args(["-c", "sleep 20"]);
            c
        };
        let started = Instant::now();
        let out = run_child(cmd, Duration::from_secs(1)).expect("起进程失败");
        assert!(
            matches!(out, ChildOutcome::TimedOut { .. }),
            "应在 1s 超时被强制终止"
        );
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "超时后必须立刻返回，实际 {:?}",
            started.elapsed()
        );
    }

    /// 降级路径 E2E（纯本地回环，不需要外网）：起一个单发 HTTP 服务，抓标题
    #[tokio::test]
    async fn builtin_fetch_extracts_title_from_local_server() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("绑定本地端口失败");
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                let _ = reader.read_line(&mut line);
                // 读完请求头，避免 RST
                loop {
                    let mut h = String::new();
                    if reader.read_line(&mut h).unwrap_or(0) == 0 || h.trim().is_empty() {
                        break;
                    }
                }
                let body = "<html><head><title>本地假站 · 抓取验证</title></head>\
                            <body><h1>本地假站</h1><p>离线链路验证</p></body></html>";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.as_bytes().len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        let url = format!("http://127.0.0.1:{port}/");
        let r = fetch_with_builtin(&url, 5).await.expect("降级抓取应成功");
        assert_eq!(r.title, "本地假站 · 抓取验证");
        assert_eq!(r.engine, "builtin-http");
        assert!(r.degraded_reason.is_some(), "降级必须写明原因");
    }

    /// 真引擎 E2E：需要 resources/bin/wte_hunter.exe 在位 + 外网。
    /// `cargo test --lib wte_live -- --ignored --nocapture` 手动触发。
    #[test]
    #[ignore = "requires-toolchain: 需要 WTE 引擎 二进制 + 外网，按需手动跑"]
    fn wte_live_fetch_example_com() {
        let bin = resolve_binary().expect("resources/bin/ 下没有 wte_hunter.exe");
        let r = fetch_with_engine(&bin, "https://example.com", None, None, "markdown", 10)
            .expect("真引擎抓取失败");
        println!(
            "\n[DEMO] engine={} status={:?} elapsed={}ms\ntitle={}\n--- 输出前 200 字 ---\n{}",
            r.engine,
            r.status,
            r.elapsed_ms,
            r.title,
            r.output.chars().take(200).collect::<String>()
        );
        assert!(!r.title.is_empty(), "标题不能为空");
    }

    /// 命令层 Demo：直接调 `wte_fetch` 这个 IPC 命令本身（= 主脑 tool_call 打到后端的同一入口），
    /// 走完「定位二进制 → 起 CLI → 抽标题 → 结构化返回」全链。
    #[tokio::test]
    #[ignore = "requires-toolchain: 需要 WTE 引擎 二进制 + 外网，按需手动跑"]
    async fn wte_fetch_command_demo() {
        let r = wte_fetch(
            "https://example.com".to_string(),
            None,
            None,
            Some("markdown".to_string()),
            Some(10),
        )
        .await
        .expect("wte_fetch 命令失败");
        println!(
            "\n[DEMO·IPC] wte_fetch → engine={} format={} status={:?} elapsed={}ms truncated={}\n[DEMO·IPC] title = {}",
            r.engine, r.format, r.status, r.elapsed_ms, r.truncated, r.title
        );
        assert_eq!(r.engine, "wte_hunter", "应命中真引擎而非降级");
        assert!(!r.title.is_empty(), "标题不能为空");
        assert!(r.output.len() > 20, "正文不能是空壳");
        assert!(r.degraded_reason.is_none(), "真引擎路径不应有降级原因");
    }
}
