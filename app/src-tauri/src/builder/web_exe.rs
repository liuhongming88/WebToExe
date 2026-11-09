//! H5 → Windows 桌面 Web 应用（安卓打包环境不可用时的降级流水线）。
//!
//! 不依赖 WebView2 SDK：用 MinGW 编一个极小的 Win32 启动器，把 src/index.html 以
//! RCDATA 资源嵌进单文件 exe；运行时释放到 exe 同目录，再用 Edge 的应用窗口打开
//! （没有 Edge 时交给系统默认浏览器）。产物 `<项目>/dist/<项目名>.exe`，双击即用。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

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
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) WebToExe/5")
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
    match lower.rfind("</body>") {
        Some(i) => out.insert_str(i, RESIZE_FALLBACK_JS),
        None => out.push_str(RESIZE_FALLBACK_JS),
    }

    (out, files)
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
        let index = root.join("src").join("index.html");
        if !index.is_file() {
            return Err(AppError::new(
                "COMPILE_FAILED",
                "未找到 src/index.html：请先在右侧网页让 AI 生成 H5 页面（```html 代码块）",
            ));
        }
        let html = std::fs::read_to_string(&index)
            .map_err(|e| AppError::new("COMPILE_FAILED", "读取 src/index.html 失败").with_detail(e.to_string()))?;
        if html.trim().is_empty() {
            return Err(AppError::new("COMPILE_FAILED", "src/index.html 内容为空"));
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
        let path_env = std::env::join_paths(path_list).unwrap_or_default();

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
        let (html, assets) = prepare_html(app, build_id, &html).await;
        std::fs::write(work.join("index.html"), html.as_bytes())
            .map_err(|e| AppError::new("COMPILE_FAILED", "写入页面资源失败").with_detail(e.to_string()))?;

        // 启动屏：项目 assets/splash.png 存在时一并内嵌（APP_SPLASH RCDATA），
        // 启动器先显示启动屏再拉起浏览器，避免双击后到页面出现前的空白等待。
        let mut rc_body = String::from(APP_RC);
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
        std::fs::write(work.join("app.rc"), &rc_body)
            .map_err(|e| AppError::new("COMPILE_FAILED", "写入资源脚本失败").with_detail(e.to_string()))?;
        std::fs::write(work.join("loader.cpp"), LOADER_CPP)
            .map_err(|e| AppError::new("COMPILE_FAILED", "写入启动器源码失败").with_detail(e.to_string()))?;

        // ---- windres：把 index.html 编成 RCDATA 资源 ----
        let windres = gpp.with_file_name("windres.exe");
        let rc_out = Command::new(&windres)
            .current_dir(&work)
            .env("PATH", &path_env)
            .args(["app.rc", "-o", "app_res.o"])
            .output()
            .await
            .map_err(|e| AppError::new("COMPILE_FAILED", "启动 windres 失败").with_detail(e.to_string()))?;
        if !rc_out.status.success() {
            let _ = std::fs::remove_dir_all(&work);
            return Err(AppError::new("COMPILE_FAILED", "资源编译失败（windres）")
                .with_detail(String::from_utf8_lossy(&rc_out.stderr).trim().to_string()));
        }

        // ---- g++：链接成 GUI 子系统程序（-municode 让 wWinMain 生效）----
        let cc_out = Command::new(&gpp)
            .current_dir(&work)
            .env("PATH", &path_env)
            .args([
                "-std=c++17",
                "-O2",
                "-static",
                "-static-libgcc",
                "-static-libstdc++",
                "-municode",
                "-mwindows",
                "loader.cpp",
                "app_res.o",
                "-lshell32",
                "-lgdiplus",   // 启动屏 GDI+ 渲染
                "-lgdi32",
                "-lole32",     // CreateStreamOnHGlobal（启动屏内存流）
                "-o",
            ])
            .arg(out_exe.to_string_lossy().to_string())
            .output()
            .await
            .map_err(|e| AppError::new("COMPILE_FAILED", "启动 g++ 失败").with_detail(e.to_string()))?;

        let stderr = String::from_utf8_lossy(&cc_out.stderr).to_string();
        let ok = cc_out.status.success() && out_exe.is_file();
        if !ok {
            let _ = std::fs::remove_dir_all(&work);
            let detail = if stderr.trim().is_empty() {
                "构建目录保留失败，未生成 exe".to_string()
            } else {
                stderr
            };
            return Err(AppError::new("COMPILE_FAILED", "Windows Web 桌面应用编译失败").with_detail(detail));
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
