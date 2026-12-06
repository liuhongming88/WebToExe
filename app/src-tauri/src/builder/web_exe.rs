//! H5 → Windows 桌面 Web 应用（安卓打包环境不可用时的降级流水线）。
//!
//! 不依赖 WebView2 SDK：用 MinGW 编一个极小的 Win32 启动器，把 src/index.html 以
//! RCDATA 资源嵌进单文件 exe；运行时释放到 exe 同目录，再用 Edge 的应用窗口打开
//! （没有 Edge 时交给系统默认浏览器）。产物 `<项目>/dist/<项目名>.exe`，双击即用。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use regex::Regex;
use tauri::AppHandle;
use tokio::process::Command;

use crate::builder::cpp17::BuildDone;
use crate::error::AppError;
use crate::toolchain::{Manifest, ToolchainManager, ToolchainState};

/// 启动器源码：编译期内嵌，构建时写到临时目录
const LOADER_CPP: &str = include_str!("web_exe_loader.cpp");
/// 资源脚本：把 index.html 以 RCDATA 嵌进 exe
const APP_RC: &str = "APP_HTML RCDATA \"index.html\"\n";
/// 启动屏资源行：assets/splash.png 存在时追加，启动器先显示再拉起浏览器
const SPLASH_RC: &str = "APP_SPLASH RCDATA \"splash.png\"\n";
/// 单个外部资源的大小上限：超过就不本地化（避免把几十 MB 的模型/字体打进 exe）
const MAX_ASSET_BYTES: usize = 8 * 1024 * 1024;
/// 显式放开内联脚本 / eval：file:// 页面本身没有 CSP，这里只做加法，防止任何宿主 CSP 拦截大屏的 <script>
const CSP_META: &str = r#"<meta http-equiv="Content-Security-Policy" content="default-src * data: blob: 'unsafe-inline' 'unsafe-eval'; script-src * 'unsafe-inline' 'unsafe-eval'; style-src * 'unsafe-inline'; img-src * data: blob:; media-src * data: blob:; connect-src *;">"#;
/// ECharts 兜底：首屏容器宽度可能还是 0，load 后强制触发一次 resize 让它重新测量
const RESIZE_FALLBACK_JS: &str = r#"<script>window.addEventListener('load',function(){setTimeout(function(){window.dispatchEvent(new Event('resize'));},300);});</script>"#;

// ---- 模式专属图标：构建时按当前模式注入对应 Logo（kid=儿童 / pro=专业 / dev=开发者） ----
/// 三套 exe 图标（多尺寸 ICO，编译期内嵌，构建时落盘到临时目录）
const KID_ICO: &[u8] = include_bytes!("../../icons/kid.ico");
const PRO_ICO: &[u8] = include_bytes!("../../icons/pro.ico");
const DEV_ICO: &[u8] = include_bytes!("../../icons/dev.ico");
/// 三套 32px favicon（HTML <head> 以 Base64 注入，避免产物依赖外部文件）
const KID_FAVICON: &[u8] = include_bytes!("../../icons/kid-32.png");
const PRO_FAVICON: &[u8] = include_bytes!("../../icons/pro-32.png");
const DEV_FAVICON: &[u8] = include_bytes!("../../icons/dev-32.png");

/// mode -> 应用图标字节（缺省/未知一律 pro）
fn mode_ico(mode: &str) -> &'static [u8] {
    match mode {
        "kid" => KID_ICO,
        "dev" => DEV_ICO,
        _ => PRO_ICO,
    }
}
/// mode -> 32px favicon 字节
fn mode_favicon(mode: &str) -> &'static [u8] {
    match mode {
        "kid" => KID_FAVICON,
        "dev" => DEV_FAVICON,
        _ => PRO_FAVICON,
    }
}

/// 向 HTML <head> 注入模式专属 favicon（Base64 data URI，无外部依赖）。
/// 已存在 <link rel="icon"> 时替换其 href，否则在 <head> 末尾新增。
fn inject_favicon(html: &str, mode: &str) -> String {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(mode_favicon(mode));
    let uri = format!("data:image/png;base64,{b64}");
    let link = format!(r#"<link rel="icon" type="image/png" href="{uri}">"#);
    // 已有 favicon link：替换 href（保留原有属性）
    let re = Regex::new(r#"(?is)<link\b[^>]*\brel\s*=\s*["'](?:shortcut\s+)?icon["'][^>]*>"#).unwrap();
    if let Some(m) = re.find(html) {
        let mut new_attr = m.as_str().to_string();
        let href_re = Regex::new(r#"\shref\s*=\s*["'][^"']*["']"#).unwrap();
        if href_re.is_match(&new_attr) {
            new_attr = href_re.replace(&new_attr, format!(r#" href="{uri}""#)).to_string();
        } else {
            new_attr = new_attr.replacen('>', format!(r#" href="{uri}">"#).as_str(), 1);
        }
        return html.replacen(m.as_str(), &new_attr, 1);
    }
    // 无 favicon：插到 </head> 前（无 </head> 则插到开头）
    if let Some(i) = html.find("</head>") {
        return format!("{}{link}</head>{}", &html[..i], &html[i + "</head>".len()..]);
    }
    format!("{link}{html}")
}

/// 儿童模式：把 <title> 加上 🎮 前缀（窗口标题 = 页面标题，差异化体验做到底）。
/// 已含 Emoji / 无 <title> 时不动。
fn inject_kid_title(html: &str) -> String {
    let re = Regex::new(r#"(?is)<title[^>]*>(.*?)</title>"#).unwrap();
    match re.captures(html) {
        Some(c) => {
            let cur = c.get(1).map(|m| m.as_str()).unwrap_or("").trim();
            if cur.is_empty() || cur.starts_with('🎮') {
                return html.to_string();
            }
            html.replacen(c.get(0).unwrap().as_str(), &format!("<title>🎮 {cur}</title>"), 1)
        }
        None => html.to_string(),
    }
}

fn chrono_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn log_line(app: &AppHandle, build_id: &str, stream: &str, msg: impl Into<String>) {
    crate::events::emit_build(
        app,
        build_id,
        "log",
        serde_json::json!({
            "stream": stream, "line": msg.into(), "ts": chrono_ms(),
        }),
    );
}

/// stderr 截尾：只保留最后 n 行并压到一行，避免把几十行红字塞进 toast/message
fn stderr_tail(s: &str, n: usize) -> String {
    if s.trim().is_empty() {
        return "（无 stderr 输出）".to_string();
    }
    let lines: Vec<&str> = s.trim().lines().collect();
    let start = lines.len().saturating_sub(n);
    lines[start..].join(" | ")
}

/// 资源编译的产出方式：正常是 windres 编出的目标文件；windres 彻底不可用时退回
/// 「C++ 数组内嵌」（页面 + meta 编进只读数据段，图标/本地依赖/启动屏降级丢失）。
enum ResPlan {
    Rc(PathBuf),
    Embedded,
}

/// windres 失败的取证块：退出码（十进制 + 十六进制）、输入文件状态、PATH 头、
/// 完整 stdout/stderr。
///
/// 真机出现过「退出码 5 + 零输出」：过去 message 只有一句「（无 stderr 输出）」，
/// Healer 拿不到任何可操作信息，只能猜，猜不中就去改 HTML —— 方向从一开始就错了。
fn rc_diag(
    work: &Path,
    stderr: &str,
    stdout: &str,
    code: Option<i32>,
    path_env: &std::ffi::OsStr,
) -> String {
    let hex = match code {
        Some(c) => format!("{c} (0x{:X})", c as u32),
        None => "无（进程被信号/异常终止）".to_string(),
    };
    let files = ["index.html", "app.rc", "app.ico", "meta.json", "assets.txt"]
        .iter()
        .map(|n| match std::fs::metadata(work.join(n)) {
            Ok(m) => format!("{n}={}B", m.len()),
            Err(_) => format!("{n}=缺失"),
        })
        .collect::<Vec<_>>()
        .join(" ");
    format!(
        "exit={hex} | 文件 {files} | PATH头={} | stdout={} | stderr={}",
        path_env
            .to_string_lossy()
            .chars()
            .take(240)
            .collect::<String>(),
        stdout.trim(),
        stderr.trim()
    )
}

/// 从资源脚本里去掉「1 ICON」行：多尺寸 ico 是 windres 最容易崩的输入，
/// 降级时先舍图标（功能不受影响，只是没有自定义任务栏图标）。
fn strip_icon_line(rc: &str) -> String {
    rc.lines()
        .filter(|l| !l.trim_start().starts_with("1 ICON"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// 只保留页面资源行（去掉图标 / 元数据 / 启动屏 / 本地依赖）。
fn strip_to_html_only(rc: &str) -> String {
    rc.lines()
        .filter(|l| l.trim_start().starts_with("APP_HTML"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// 字节 → C 数组字面量（每行 20 个，避免单行过长拖慢编译）
fn bytes_to_c(b: &[u8]) -> String {
    let mut s = String::with_capacity(b.len() * 6);
    for (i, byte) in b.iter().enumerate() {
        if i % 20 == 0 {
            s.push('\n');
        }
        s.push_str(&format!("0x{byte:02x},"));
    }
    s
}

/// windres 不可用时的兜底：把页面（和 meta.json）生成成 C++ 数组头文件，
/// 由 loader.cpp 在 `-DWTE_EMBED_HTML` 下直接引用，完全绕开 PE 资源节。
fn embed_fallback(app: &AppHandle, build_id: &str, work: &Path) -> Result<ResPlan, AppError> {
    let html = std::fs::read(work.join("index.html")).map_err(|e| {
        AppError::new("COMPILE_FAILED", "读取页面失败（内嵌兜底）").with_detail(e.to_string())
    })?;
    let meta = std::fs::read(work.join("meta.json")).ok();
    let mut h = String::new();
    h.push_str("// 自动生成：windres 不可用时的资源内嵌兜底（仅页面 + 元数据）\n#pragma once\n");
    h.push_str(&format!(
        "static const unsigned char WTE_EMBED_HTML[] = {{{}}};\nstatic const unsigned int WTE_EMBED_HTML_LEN = {}u;\n",
        bytes_to_c(&html),
        html.len()
    ));
    if let Some(m) = &meta {
        h.push_str(&format!(
            "static const unsigned char WTE_EMBED_META[] = {{{}}};\nstatic const unsigned int WTE_EMBED_META_LEN = {}u;\n#define WTE_HAS_EMBED_META 1\n",
            bytes_to_c(m),
            m.len()
        ));
    }
    std::fs::write(work.join("app_embed.h"), h)
        .map_err(|e| AppError::new("COMPILE_FAILED", "写入内嵌资源头文件失败").with_detail(e.to_string()))?;
    log_line(
        app,
        build_id,
        "stderr",
        format!(
            "已生成 C++ 内嵌资源兜底：页面 {}B{}（图标/本地依赖/启动屏本次降级）",
            html.len(),
            if meta.is_some() { "，含 meta.json" } else { "，无 meta.json" }
        ),
    );
    Ok(ResPlan::Embedded)
}

/// 资源编译（windres）的三层保底：完整脚本 → 去掉应用图标 → 只嵌页面，每层重试一次；
/// 全部失败再退到 C++ 数组内嵌。
///
/// windres 是工具链里最脆的一环（真机 06:38 出现退出码 5 + 零输出，进程像是被系统/
/// 安全软件静默终止）。它一旦失败，过去整条 H5 流水线就停在最后一步，而且错误被当成
/// 「用户代码有问题」丢给 Healer 去改 HTML —— 必然是无效修复，还会触发反思重规划。
/// 这里的原则：资源编译失败绝不让构建失败，也绝不伪装成代码错误。
async fn compile_resource(
    app: &AppHandle,
    build_id: &str,
    work: &Path,
    windres: &Path,
    path_env: &std::ffi::OsStr,
    cancel: &Arc<AtomicBool>,
    rc_body: &str,
) -> Result<ResPlan, AppError> {
    if !windres.is_file() {
        log_line(
            app,
            build_id,
            "stderr",
            format!("未找到 windres（{}），直接改用 C++ 内嵌资源", windres.display()),
        );
        return embed_fallback(app, build_id, work);
    }

    let mut variants: Vec<(&str, String)> = vec![("完整资源", rc_body.to_string())];
    let no_icon = strip_icon_line(rc_body);
    if no_icon != rc_body {
        variants.push(("去掉应用图标", no_icon));
    }
    variants.push(("只嵌页面", strip_to_html_only(rc_body)));

    let mut evidence: Vec<String> = Vec::new();
    for (idx, (label, body)) in variants.iter().enumerate() {
        // 同一级重试一次：退出码 5 在真机上是偶发的，一次重试比「立刻判死」便宜得多
        for attempt in 0..2u8 {
            std::fs::write(work.join("app.rc"), body).map_err(|e| {
                AppError::new("COMPILE_FAILED", "写入资源脚本失败").with_detail(e.to_string())
            })?;
            let _ = std::fs::remove_file(work.join("app_res.o"));
            let mut cmd = Command::new(windres.to_string_lossy().to_string());
            cmd.current_dir(work);
            cmd.env("PATH", path_env);
            cmd.args(["app.rc", "-o", "app_res.o"]);
            let out = match run_cancellable(&mut cmd, cancel, Duration::from_secs(120)).await {
                Ok(o) => o,
                Err(e) => {
                    log_line(app, build_id, "stderr", format!("windres 终止：{}", e.message));
                    return Err(e);
                }
            };
            if out.status.success() && work.join("app_res.o").is_file() {
                if idx > 0 || attempt > 0 {
                    log_line(
                        app,
                        build_id,
                        "stderr",
                        format!("⚠ windres 已降级为「{label}」并成功（第 {} 次尝试），产物可用", attempt + 1),
                    );
                }
                return Ok(ResPlan::Rc(PathBuf::from("app_res.o")));
            }
            let diag = rc_diag(
                work,
                &String::from_utf8_lossy(&out.stderr),
                &String::from_utf8_lossy(&out.stdout),
                out.status.code(),
                path_env,
            );
            let line = format!("[{label} 第{}次] {diag}", attempt + 1);
            log_line(app, build_id, "stderr", line.clone());
            evidence.push(line);
            if attempt == 0 {
                tokio::time::sleep(Duration::from_millis(400)).await;
            }
        }
    }

    log_line(
        app,
        build_id,
        "stderr",
        "windres 三级重试全部失败，改走 C++ 内嵌资源（图标/本地依赖/启动屏本次降级）",
    );
    embed_fallback(app, build_id, work).map_err(|e| {
        AppError::new(
            "RESOURCE_FAILED",
            "资源编译不可用（windres 多级降级后仍失败）：这是工具链/系统拦截问题，与页面代码无关，不需要修改 HTML",
        )
        .with_detail(format!(
            "windres 取证：\n{}\n内嵌兜底失败：{}",
            evidence.join("\n"),
            e.detail.unwrap_or_else(|| e.message.clone())
        ))
    })
}

/// 可取消、带超时的子进程执行：spawn + 三选一（完成 / 取消 / 超时），返回与
/// `tokio::process::Command::output()` 相同的 `Output` 结构，下游（`rc_out.status`/
/// `rc_out.stderr`）无需改动。
///
/// 此前 windres / g++ 直接 `.output().await`：既不可取消（用户点「取消」仍跑完报错）
/// 也无超时（g++ 挂起则永久卡死），与 cpp17 的 `run_gpp_invocation`（select! + kill）
/// 不一致。这里对齐该范式。
async fn run_cancellable(
    cmd: &mut Command,
    cancel: &Arc<AtomicBool>,
    timeout: Duration,
) -> Result<std::process::Output, AppError> {
    use tokio::io::AsyncReadExt;

    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());
    cmd.kill_on_drop(true);
    let mut child = cmd
        .spawn()
        .map_err(|e| AppError::spawn_failed().with_detail(e.to_string()))?;

    // 两路管道立即并发排空；主任务不等 EOF，超时/取消才能覆盖整个进程生命周期。
    let mut stdout = child.stdout.take();
    let mut out_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(stream) = stdout.as_mut() {
            let _ = stream.read_to_end(&mut buf).await;
        }
        buf
    });
    let mut stderr = child.stderr.take();
    let mut err_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(stream) = stderr.as_mut() {
            let _ = stream.read_to_end(&mut buf).await;
        }
        buf
    });

    let status = tokio::select! {
        r = child.wait() => r.map_err(|e| AppError::spawn_failed().with_detail(e.to_string()))?,
        _ = tokio::time::sleep(timeout) => {
            let _ = child.kill().await;
            out_task.abort();
            err_task.abort();
            return Err(AppError::build_timeout());
        }
        _ = wait_cancel_pub(cancel) => {
            let _ = child.kill().await;
            out_task.abort();
            err_task.abort();
            return Err(AppError::new("BUILD_CANCELED", "构建已取消"));
        }
    };

    // 正常退出后管道通常立刻 EOF；仍给有界收尾，避免孙进程持有句柄造成二次挂起。
    let stdout = match tokio::time::timeout(Duration::from_secs(1), &mut out_task).await {
        Ok(Ok(bytes)) => bytes,
        _ => {
            out_task.abort();
            Vec::new()
        }
    };
    let stderr = match tokio::time::timeout(Duration::from_secs(1), &mut err_task).await {
        Ok(Ok(bytes)) => bytes,
        _ => {
            err_task.abort();
            Vec::new()
        }
    };
    Ok(std::process::Output { status, stdout, stderr })
}

/// 取消轮询（与 cpp17 的 wait_cancel 同口径）：每 100ms 查一次标志，置位即返回。
async fn wait_cancel_pub(cancel: &Arc<AtomicBool>) {
    while !cancel.load(Ordering::Relaxed) {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// 从 URL 推导安全的本地文件名：去查询串 / 片段、非法字符换 `_`、缺扩展名时按标签补。
fn asset_file_name(url: &str, fallback_ext: &str, idx: usize, used: &mut HashSet<String>) -> String {
    let path = url.split(['?', '#']).next().unwrap_or(url);
    let base = path.rsplit('/').next().unwrap_or("");
    let mut name: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if name.is_empty() || name == "." || name == ".." {
        name = format!("asset{idx}");
    }
    if !name.contains('.') {
        name.push_str(fallback_ext);
    }
    if name.len() > 64 {
        let ext = name.rsplit('.').next().unwrap_or("").to_string();
        let stem: String = name.chars().take(64usize.saturating_sub(ext.len() + 1)).collect();
        name = format!("{stem}.{ext}");
    }
    // 同名不同源：追加序号，避免互相覆盖
    let mut candidate = name.clone();
    let mut n = 1;
    while used.contains(&candidate) {
        let dot = name.rfind('.').unwrap_or(name.len());
        candidate = format!("{}-{n}{}", &name[..dot], &name[dot..]);
        n += 1;
    }
    used.insert(candidate.clone());
    candidate
}

/// 下载单个外部资源（带超时与大小上限）。
async fn download_asset(url: &str) -> Result<Vec<u8>, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) WebToExeLhm/v7.0.0")
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client.get(url).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    if bytes.len() > MAX_ASSET_BYTES {
        return Err(format!("文件过大（{}KB）", bytes.len() / 1024));
    }
    Ok(bytes.to_vec())
}

/// 落盘前的 HTML 加工：
/// 1) 把 `<script src="http...">` / `<link href="http...">` 下载到本地 assets/ 并改写为相对路径；
/// 2) 注入放行内联脚本的 CSP；
/// 3) 注入 ECharts resize 兜底。
/// 返回 (处理后的 HTML, [(资源名, 文件名, 字节)])
async fn prepare_html(
    app: &AppHandle,
    build_id: &str,
    html: &str,
) -> (String, Vec<(String, String, Vec<u8>)>) {
    let script_re =
        Regex::new(r#"(?is)<script\b[^>]*\bsrc\s*=\s*["'](https?://[^"']+)["']"#).expect("script regex");
    let link_re =
        Regex::new(r#"(?is)<link\b[^>]*\bhref\s*=\s*["'](https?://[^"']+)["']"#).expect("link regex");

    // 收集外链（按首次出现顺序去重）；script 默认 .js，link 默认 .css
    let mut targets: Vec<(String, &str)> = Vec::new();
    for cap in script_re.captures_iter(html) {
        targets.push((cap[1].to_string(), ".js"));
    }
    for cap in link_re.captures_iter(html) {
        targets.push((cap[1].to_string(), ".css"));
    }
    let mut seen = HashSet::new();
    targets.retain(|(u, _)| seen.insert(u.clone()));

    let mut out = html.to_string();
    let mut files: Vec<(String, String, Vec<u8>)> = Vec::new();
    let mut rewrites: Vec<(String, String)> = Vec::new();
    let mut used = HashSet::new();
    for (idx, (url, ext)) in targets.iter().enumerate() {
        match download_asset(url).await {
            Ok(bytes) => {
                let name = asset_file_name(url, ext, idx, &mut used);
                let rel = format!("./assets/{name}");
                rewrites.push((url.clone(), rel.clone()));
                log_line(
                    app,
                    build_id,
                    "stdout",
                    format!("已本地化外部依赖：{url} → {rel}（{}KB）", (bytes.len() + 1023) / 1024),
                );
                files.push((format!("ASSET{idx}"), name, bytes));
            }
            Err(e) => log_line(
                app,
                build_id,
                "stderr",
                format!("外部依赖下载失败，保留外链：{url}（{e}）"),
            ),
        }
    }
    // 长 URL 先替换，避免 A 是 B 的前缀时把 B 改坏
    rewrites.sort_by(|a, b| b.0.len().cmp(&a.0.len()));
    for (url, rel) in rewrites {
        out = out.replace(&url, &rel);
    }

    // CSP：页面若自带 CSP 就不动；否则插入一条显式放行 inline/eval 的策略
    if !out.to_ascii_lowercase().contains("content-security-policy") {
        let lower = out.to_ascii_lowercase();
        if let Some(i) = lower.find("<head") {
            if let Some(gt) = out[i..].find('>') {
                out.insert_str(i + gt + 1, CSP_META);
            }
        } else {
            out.insert_str(0, CSP_META);
        }
    }

    // ECharts 等图表库：load 后强制 resize 一次，避免首屏容器宽度为 0 导致空白
    let lower = out.to_ascii_lowercase();
    match lower.rfind("</body>") {        Some(i) => out.insert_str(i, RESIZE_FALLBACK_JS),
        None => out.push_str(RESIZE_FALLBACK_JS),
    }

    (out, files)
}

/// 扫描 HTML 里的相对路径依赖（非 http/https/data/javascript/#），
/// 从项目 src/ 目录读取文件并改写为 ./assets/xxx（与 CDN 处理一致）。
/// 返回 (改写后的 HTML, [(资源名, 文件名, 字节)])。
///
/// 解决场景：CDN 已下线或完全离线的 H5 项目（如 `<script src="vendor/echarts.min.js">`），
/// prepare_html 不处理非 CDN 相对路径时启动器找不到 vendor/ 目录 → 白屏。
fn collect_local_deps(
    html: &str,
    root: &Path,
    start_idx: usize,
) -> (String, Vec<(String, String, Vec<u8>)>) {
    let re =
        Regex::new(r#"(?is)<(?:script|link)\b[^>]*\b(?:src|href)\s*=\s*["']([^"']+)["']"#)
            .expect("collect_local_deps regex");
    let mut out: Vec<(String, String, Vec<u8>)> = Vec::new();
    let mut rewrites: Vec<(String, String)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for cap in re.captures_iter(html) {
        let url = cap[1].to_string();
        let lower = url.to_ascii_lowercase();
        if lower.starts_with("http")
            || lower.starts_with("data:")
            || lower.starts_with("javascript:")
            || lower.starts_with('#')
        {
            continue;
        }
        // 清理路径前缀：./ / / ../
        let clean = url
            .trim_start_matches("./")
            .trim_start_matches('/')
            .trim_start_matches("../")
            .to_string();
        if !seen.insert(clean.clone()) {
            continue;
        }
        let full = root.join("src").join(&clean);
        if !full.is_file() {
            continue;
        }
        let bytes = match std::fs::read(&full) {
            Ok(b) => b,
            Err(_) => continue,
        };
        if bytes.len() > MAX_ASSET_BYTES {
            continue;
        }
        let name = full
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("asset.bin")
            .to_string();
        let res = format!("ASSET{}", start_idx + out.len());
        let rel = format!("./assets/{name}");
        rewrites.push((url, rel));
        out.push((res, name, bytes));
    }
    // 长 URL 先替换（避免短的 URL 恰好是长的的前缀）
    rewrites.sort_by(|a, b| b.0.len().cmp(&a.0.len()));
    let mut new_html = html.to_string();
    for (from, to) in rewrites {
        new_html = new_html.replace(&from, &to);
    }
    (new_html, out)
}

pub struct WebExeBuilder;

impl WebExeBuilder {
    pub async fn run(
        app: &AppHandle,
        build_id: &str,
        root: &Path,
        output_dir: &Path,
        cancel: Arc<AtomicBool>,
        toolchain: &ToolchainManager,
        manifest: &Manifest,
        mode: &str,
        // 可选：直接打包本地已有的 HTML 文件（跳过 AI 生成代码环节的快速通道）。
        // 传入 Some(绝对路径) 时直接读取该文件，否则仍从 root/src/index.html 读取。
        source_html_path: Option<&Path>,
    ) -> Result<BuildDone, AppError> {
        let started = Instant::now();
        let stage = |name: &str, msg: &str| {
            crate::events::emit_build(
                app,
                build_id,
                "progress",
                serde_json::json!({ "stage": name, "message": msg }),
            );
        };

        stage("validating", "检查 H5 页面");
        // 快速通道：用户直接给了本地 HTML 文件路径 → 跳过 AI 生成，直接打包
        let source_html = match source_html_path {
            Some(p) => {
                if !p.is_file() {
                    return Err(AppError::new(
                        "COMPILE_FAILED",
                        format!("指定的 HTML 文件不存在：{}", p.display()),
                    ));
                }
                p.to_path_buf()
            }
            None => {
                let index = root.join("src").join("index.html");
                if !index.is_file() {
                    return Err(AppError::new(
                        "COMPILE_FAILED",
                        "未找到 src/index.html：请先在右侧网页让 AI 生成 H5 页面（```html 代码块），或直接指定本地 HTML 文件路径",
                    ));
                }
                index
            }
        };
        let html = std::fs::read_to_string(&source_html)
            .map_err(|e| AppError::new("COMPILE_FAILED", "读取 HTML 文件失败").with_detail(e.to_string()))?;
        if html.trim().is_empty() {
            return Err(AppError::new("COMPILE_FAILED", "HTML 文件内容为空"));
        }
        if cancel.load(Ordering::SeqCst) {
            return Err(AppError::new("BUILD_CANCELED", "构建已取消"));
        }

        stage("checking_toolchain", "检查 MinGW 工具链");
        let st = toolchain.status("mingw64-cpp17", manifest);
        if st.state != ToolchainState::Ready {
            stage("installing_toolchain", "安装 MinGW 工具链（首次约 40-50MB）");
            toolchain
                .install("mingw64-cpp17", manifest, cancel.clone(), app)
                .await?;
        }
        let gpp = toolchain.gpp_path("mingw64-cpp17", manifest)?;
        // 把 MinGW 的 bin/ 目录 prepend 到 PATH（cc1plus/ld/as 依赖自身 DLL，系统 MinGW 尤为需要）
        let mingw_bin = gpp.parent().unwrap().to_path_buf();
        let mut path_list = vec![mingw_bin.clone()];
        if let Some(p) = std::env::var_os("PATH") {
            path_list.extend(std::env::split_paths(&p));
        }
        let path_env = match std::env::join_paths(path_list) {
            Ok(v) => v,
            // 过去这里 unwrap_or_default()：一旦某段 PATH 含非法字符就整段清空，
            // g++ 子进程拿不到 PATH → 找不到 as/ld/cc1plus → 退出码 1 且 stderr 为空，
            // 前端只能显示"编译失败（无 stderr 输出）"。真机 11-19 05:36 就是这个死胡同。
            Err(e) => {
                log_line(
                    app,
                    build_id,
                    "stderr",
                    format!("构建 PATH 组装失败（已回退为仅 MinGW bin）：{e}"),
                );
                std::ffi::OsString::from(mingw_bin.to_string_lossy().to_string())
            }
        };
        log_line(
            app,
            build_id,
            "stdout",
            format!("MinGW: {} | PATH 已注入 {}", gpp.display(), mingw_bin.display()),
        );

        stage("compiling", "编译 Windows Web 桌面应用");
        let project_name = crate::builder::product_name(&root);
        std::fs::create_dir_all(output_dir)
            .map_err(|e| AppError::new("COMPILE_FAILED", "创建输出目录失败").with_detail(e.to_string()))?;
        let out_exe = output_dir.join(format!("{}.exe", project_name));
        if out_exe.is_file() {
            std::fs::remove_file(&out_exe)
                .map_err(|e| AppError::new("COMPILE_FAILED", "删除旧产物失败").with_detail(e.to_string()))?;
        }

        // 构建目录放临时目录：避开中文项目路径对 windres/g++ 的影响
        let work = work_dir(build_id);
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work)
            .map_err(|e| AppError::new("COMPILE_FAILED", "创建临时构建目录失败").with_detail(e.to_string()))?;
        // ---- 落盘前加工：CDN 依赖本地化 + CSP 放行内联脚本 + ECharts resize 兜底 ----
        stage("collecting", "本地化外部依赖并注入兜底脚本");
        let (html, mut assets) = prepare_html(app, build_id, &html).await;

        // 本地相对路径依赖：扫描 <script src="vendor/xxx"> / <link href="assets/xxx">，
        // 从 src/ 目录读文件并改写为 ./assets/xxx（与 CDN 处理一致）。
        // 这样 CDN 下线或完全离线的 H5 项目也能正常运行。
        let (html, local_assets) = collect_local_deps(&html, root, assets.len());
        if !local_assets.is_empty() {
            log_line(
                app,
                build_id,
                "stdout",
                format!("扫描到 {} 个本地依赖：{}", local_assets.len(),
                    local_assets.iter().map(|(_, n, _)| n.as_str()).collect::<Vec<_>>().join(", ")),
            );
        }
        assets.extend(local_assets);
        // 模式专属 favicon：<link rel="icon"> Base64 注入（产物无需外部图标文件）
        let html = inject_favicon(&html, mode);
        // 儿童模式：窗口标题 = 页面标题，加 🎮 前缀把差异化体验做到底
        let html = if mode == "kid" { inject_kid_title(&html) } else { html };
        std::fs::write(work.join("index.html"), html.as_bytes())
            .map_err(|e| AppError::new("COMPILE_FAILED", "写入页面资源失败").with_detail(e.to_string()))?;

        // 启动屏：项目 assets/splash.png 存在时一并内嵌（APP_SPLASH RCDATA），
        // 启动器先显示启动屏再拉起浏览器，避免双击后到页面出现前的空白等待。
        let mut rc_body = String::from(APP_RC);
        // 模式专属应用图标：把当前模式的 .ico 写入临时目录，以整数资源 ID 1 注入 exe
        // （与 cpp17 加载端 LoadIconW(MAKEINTRESOURCEW(1)) 约定一致；windres current_dir=work，
        //  .rc 里用相对路径 "app.ico"，避免中文项目路径/绝对路径的编码与转义问题）。
        let ico_bytes = mode_ico(mode);
        std::fs::write(work.join("app.ico"), ico_bytes)
            .map_err(|e| AppError::new("COMPILE_FAILED", "写入模式图标失败").with_detail(e.to_string()))?;
        rc_body.push_str("1 ICON \"app.ico\"\n");
        // 本地化资源：逐个以 ASSETn RCDATA 内嵌，并写一份「资源名|文件名」清单供启动器释放
        if !assets.is_empty() {
            let assets_dir = work.join("assets");
            std::fs::create_dir_all(&assets_dir)
                .map_err(|e| AppError::new("COMPILE_FAILED", "创建 assets 目录失败").with_detail(e.to_string()))?;
            let mut manifest = String::new();
            for (res, name, bytes) in &assets {
                std::fs::write(assets_dir.join(name), bytes)
                    .map_err(|e| AppError::new("COMPILE_FAILED", "写入本地化依赖失败").with_detail(e.to_string()))?;
                manifest.push_str(&format!("{res}|{name}\n"));
                rc_body.push_str(&format!("{res} RCDATA \"assets/{name}\"\n"));
            }
            std::fs::write(work.join("assets.txt"), manifest)
                .map_err(|e| AppError::new("COMPILE_FAILED", "写入资源清单失败").with_detail(e.to_string()))?;
            rc_body.push_str("APP_ASSETS RCDATA \"assets.txt\"\n");
        }
        let splash_src = root.join("assets").join("splash.png");
        let has_splash = splash_src.is_file();
        if has_splash {
            let splash_bytes = std::fs::read(&splash_src)
                .map_err(|e| AppError::new("COMPILE_FAILED", "读取启动屏图片失败").with_detail(e.to_string()))?;
            std::fs::write(work.join("splash.png"), &splash_bytes)
                .map_err(|e| AppError::new("COMPILE_FAILED", "写入启动屏资源失败").with_detail(e.to_string()))?;
            rc_body.push_str(SPLASH_RC);
        }
        // 项目 .wte/meta.json：存在则内嵌（APP_META RCDATA），
        // 启动器会从资源里提取 window 段来设置 --window-size 和 --start-maximized。
        // 缺失时启动器用硬编码默认值 1120×760，不影响旧产物兼容性。
        let meta_src = root.join(".wte").join("meta.json");
        let has_meta = meta_src.is_file();
        if has_meta {
            let meta_bytes = std::fs::read(&meta_src)
                .map_err(|e| AppError::new("COMPILE_FAILED", "读取 meta.json 失败").with_detail(e.to_string()))?;
            // windres RCDATA 处理 UTF-8 BOM 可能丢数据（只写资源名、不写数据段）；
            // 这里先 strip BOM，保证 APP_META 资源完整内嵌。
            let meta_bytes = if meta_bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
                meta_bytes[3..].to_vec()
            } else {
                meta_bytes
            };
            std::fs::write(work.join("meta.json"), &meta_bytes)
                .map_err(|e| AppError::new("COMPILE_FAILED", "写入 meta.json 到临时目录失败").with_detail(e.to_string()))?;
            rc_body.push_str("APP_META RCDATA \"meta.json\"\n");
            log_line(app, build_id, "stdout", "已内嵌 meta.json（启动器将读取 window 段配置窗口尺寸）");
        }
        std::fs::write(work.join("app.rc"), &rc_body)
            .map_err(|e| AppError::new("COMPILE_FAILED", "写入资源脚本失败").with_detail(e.to_string()))?;
        std::fs::write(work.join("loader.cpp"), LOADER_CPP)
            .map_err(|e| AppError::new("COMPILE_FAILED", "写入启动器源码失败").with_detail(e.to_string()))?;

        // ---- 资源编译：windres 三级降级 + C++ 内嵌兜底（失败不阻断交付）----
        // 真机 windres 出现「退出码 5 + 零输出」，过去直接 COMPILE_FAILED，被当成代码
        // 错误丢给 Healer 改 HTML → 必然无效 → 反思重规划。现在资源编译永不阻断构建。
        let windres = gpp.with_file_name("windres.exe");
        let res_plan = compile_resource(
            app,
            build_id,
            &work,
            &windres,
            path_env.as_os_str(),
            &cancel,
            &rc_body,
        )
        .await?;

        // ---- g++：链接成 GUI 子系统程序（-municode 让 wWinMain 生效）----
        // -B 显式告诉 g++ 去哪里找 as/ld/cc1plus/libexec：不再依赖 PATH 继承，
        // 平台进程环境被裁剪（或被杀软改 PATH）时也能链接成功。
        let mut cc_cmd = Command::new(gpp.to_string_lossy().to_string());
        cc_cmd.current_dir(&work);
        cc_cmd.env("PATH", &path_env);
        cc_cmd.arg("-B");
        cc_cmd.arg(mingw_bin.as_os_str());
        cc_cmd.args([
            "-std=c++17",
            "-O2",
            "-static",
            "-static-libgcc",
            "-static-libstdc++",
            "-municode",
            "-mwindows",
            "loader.cpp",
        ]);
        // 资源产物：正常吃 windres 的 .o；内嵌兜底时页面走 app_embed.h（无 PE 资源节）
        match &res_plan {
            ResPlan::Rc(obj) => {
                cc_cmd.arg(obj);
            }
            ResPlan::Embedded => {
                cc_cmd.arg("-DWTE_EMBED_PAYLOAD");
            }
        }
        cc_cmd.args([
            "-lshell32",
            "-lgdiplus",   // 启动屏 GDI+ 渲染
            "-lgdi32",
            "-lole32",     // CreateStreamOnHGlobal（启动屏内存流）
            "-o",
        ]);
        cc_cmd.arg(out_exe.to_string_lossy().to_string());
        let cc_out = match run_cancellable(&mut cc_cmd, &cancel, Duration::from_secs(300)).await {
            Ok(o) => o,
            Err(e) => {
                log_line(app, build_id, "stderr", format!("g++ 终止：{}", e.message));
                return Err(e);
            }
        };

        let stderr = String::from_utf8_lossy(&cc_out.stderr).to_string();
        let stdout = String::from_utf8_lossy(&cc_out.stdout).to_string();
        let ok = cc_out.status.success() && out_exe.is_file();
        if !ok {
            // 失败原因必须原样落日志：前端只展示 message，detail 在“查看详情”里才可见，
            // 过去 message 只有一句「编译失败」→ 用户/AI 都拿不到真实红字。这里把 stderr 尾部拼进 message。
            if !stdout.trim().is_empty() {
                log_line(app, build_id, "stdout", stdout.trim().to_string());
            }
            if !stderr.trim().is_empty() {
                log_line(app, build_id, "stderr", stderr.trim().to_string());
            }
            let why = if !cc_out.status.success() {
                format!(
                    "g++ 退出码 {:?}：{}",
                    cc_out.status.code(),
                    stderr_tail(stderr.trim(), 12)
                )
            } else {
                format!("g++ 已返回成功但未生成产物：{}", out_exe.display())
            };
            // 诊断三件套进 message（前端会把 message 显示到主日志，detail 只在“查看详情”里）：
            // g++ 真实路径 / 产物路径 / stdout 头 —— 上次报"无 stderr 输出"就因为没有这三项，
            // 只能靠手工重跑同一命令才能发现"平台环境 vs 手工环境"的差异。
            let head = |s: &str| -> String {
                let one = s.replace(['\r', '\n'], " ");
                let trimmed = one.trim();
                if trimmed.chars().count() > 160 {
                    format!("{}…", trimmed.chars().take(160).collect::<String>())
                } else {
                    trimmed.to_string()
                }
            };
            let diag = format!(
                " | g++={} | out={} | cwd={} | stdout={}",
                gpp.display(),
                out_exe.display(),
                work.display(),
                head(&stdout)
            );
            return Err(AppError::new(
                "COMPILE_FAILED",
                format!("Windows Web 桌面应用编译失败（{}）{}", why, diag),
            )
            .with_detail(format!("{stderr}\n{diag}")));
        }
        let _ = std::fs::remove_dir_all(&work);

        log_line(
            app,
            build_id,
            "stdout",
            format!(
                "已生成 Windows Web 桌面应用：{}（页面已内嵌，双击即用；窗口由 Edge 应用模式承载）",
                out_exe.display()
            ),
        );
        stage("done", "Windows Web 桌面应用已生成");

        Ok(BuildDone {
            build_id: build_id.to_string(),
            ok: true,
            output_path: Some(out_exe.to_string_lossy().to_string()),
            exit_code: Some(0),
            error: None,
            duration_ms: started.elapsed().as_millis() as u64,
            gui: true,
            terminal_reason: None,
            audit_dir: None,
            code: None,
        })
    }
}

/// 临时构建目录（按构建 ID 隔离，互不干扰）
fn work_dir(build_id: &str) -> PathBuf {
    std::env::temp_dir().join(format!("wte-webexe-{build_id}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn favicon_injects_when_absent() {
        let html = "<html><head><title>T</title></head><body></body></html>";
        let out = inject_favicon(html, "pro");
        assert!(out.contains("rel=\"icon\""));
        assert!(out.contains("data:image/png;base64,"));
        assert!(!out.contains("favicon\" href=\"http")); // 不是外链
        // 已存在 favicon：替换而非重复
        let html2 = r#"<html><head><link rel="icon" href="http://a.com/f.ico"><title>T</title></head><body></body></html>"#;
        let out2 = inject_favicon(html2, "kid");
        assert_eq!(out2.matches("rel=\"icon\"").count(), 1);
        assert!(out2.contains("data:image/png;base64,"));
        assert!(!out2.contains("http://a.com/f.ico"));
    }

    #[test]
    fn kid_title_gets_emoji_prefix() {
        let html = "<html><head><title>贪吃蛇</title></head><body></body></html>";
        let out = inject_kid_title(html);
        assert!(out.contains("<title>🎮 贪吃蛇</title>"));
        // 已带 Emoji 不再重复
        let out2 = inject_kid_title(&out);
        assert_eq!(out2.matches("🎮").count(), 1);
        // 无 title 不动
        let no_title = "<html><body></body></html>";
        assert_eq!(inject_kid_title(no_title), no_title);
    }

    /// 资源脚本降级：去图标 / 只留页面必须精确命中，别把别的资源行一起删掉。
    #[test]
    fn resource_script_degrades_line_by_line() {
        let rc = "APP_HTML RCDATA \"index.html\"\n1 ICON \"app.ico\"\nAPP_META RCDATA \"meta.json\"\nASSET0 RCDATA \"assets/a.js\"\n";
        let no_icon = strip_icon_line(rc);
        assert!(!no_icon.contains("1 ICON"));
        assert!(no_icon.contains("APP_HTML"));
        assert!(no_icon.contains("APP_META"));
        assert!(no_icon.contains("ASSET0"));

        let bare = strip_to_html_only(rc);
        assert_eq!(bare, "APP_HTML RCDATA \"index.html\"");
    }

    /// C 数组兜底的数据必须原样可还原（含 0x00 / 0xff 这类字节）。
    #[test]
    fn bytes_to_c_roundtrips_binary() {
        let input = [0x00u8, 0x3c, 0xff, 0x0a];
        let src = bytes_to_c(&input);
        assert!(src.starts_with("\n0x00,"));
        assert!(src.contains("0xff,"));
        let parsed: Vec<u32> = src
            .split(',')
            .filter_map(|t| t.trim().strip_prefix("0x"))
            .filter_map(|h| u32::from_str_radix(h, 16).ok())
            .collect();
        assert_eq!(parsed, vec![0x00, 0x3c, 0xff, 0x0a]);
    }

    /// windres 诊断必须带退出码十六进制与文件状态：真机「退出码 5 + 零输出」就是靠这个定位。
    #[test]
    fn rc_diag_reports_exit_code_and_files() {
        let dir = std::env::temp_dir().join(format!("wte-rc-diag-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("index.html"), b"<html></html>").unwrap();
        let diag = rc_diag(&dir, "", "", Some(5), std::ffi::OsStr::new("C:\\mingw\\bin"));
        assert!(diag.contains("exit=5 (0x5)"), "{diag}");
        assert!(diag.contains("index.html=13B"), "{diag}");
        assert!(diag.contains("app.ico=缺失"), "{diag}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mode_icon_mapping() {
        assert_eq!(mode_ico("kid").len(), KID_ICO.len());
        assert_eq!(mode_ico("dev").len(), DEV_ICO.len());
        assert_eq!(mode_ico("pro").len(), PRO_ICO.len());
        assert_eq!(mode_ico("").len(), PRO_ICO.len()); // 缺省 pro
    }

    /// 正常退出仍需完整保留 stdout/stderr，保证下游编译诊断契约不变。
    #[cfg(windows)]
    #[tokio::test]
    async fn run_cancellable_collects_both_output_pipes() {
        let mut cmd = Command::new("powershell");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "[Console]::Out.Write('std-out'); [Console]::Error.Write('std-err')",
        ]);
        let cancel = Arc::new(AtomicBool::new(false));
        let output = run_cancellable(&mut cmd, &cancel, Duration::from_secs(5))
            .await
            .expect("正常命令必须成功返回");
        assert!(output.status.success());
        assert_eq!(String::from_utf8_lossy(&output.stdout), "std-out");
        assert_eq!(String::from_utf8_lossy(&output.stderr), "std-err");
    }

    /// 子进程仍持有 stdout/stderr 时，超时也必须生效，不能先等管道 EOF。
    #[cfg(windows)]
    #[tokio::test]
    async fn run_cancellable_times_out_before_pipe_eof() {
        let mut cmd = Command::new("powershell");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Start-Sleep -Seconds 3",
        ]);
        let cancel = Arc::new(AtomicBool::new(false));
        let result = tokio::time::timeout(
            Duration::from_secs(1),
            run_cancellable(&mut cmd, &cancel, Duration::from_millis(100)),
        )
        .await
        .expect("超时不能依赖子进程关闭输出管道")
        .expect_err("超过构建时限必须失败");
        assert_eq!(result.code, "BUILD_TIMEOUT");
    }

    /// 用户取消同样优先于管道 EOF，且不能误报为编译器错误。
    #[cfg(windows)]
    #[tokio::test]
    async fn run_cancellable_cancel_wins_before_pipe_eof() {
        let mut cmd = Command::new("powershell");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Start-Sleep -Seconds 3",
        ]);
        let cancel = Arc::new(AtomicBool::new(false));
        let trigger = Arc::clone(&cancel);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            trigger.store(true, Ordering::Relaxed);
        });
        let result = tokio::time::timeout(
            Duration::from_secs(1),
            run_cancellable(&mut cmd, &cancel, Duration::from_secs(5)),
        )
        .await
        .expect("取消不能依赖子进程关闭输出管道")
        .expect_err("取消后必须停止构建");
        assert_eq!(result.code, "BUILD_CANCELED");
    }
}
