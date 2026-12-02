//! 零安装临时公网通道（Cloudflare Quick Tunnel）。
//!
//! 目的：手机不装任何 App、也不用和电脑同一 WiFi，扫码即可连本机网关。
//!
//! 做法（全部本地可控，不写注册表、不开机自启、不常驻服务）：
//! 1. 首次使用时按需把 `cloudflared.exe` 下到 `%APPDATA%\WebToExeLhm\bin\`（校验体积下限）；
//! 2. `cloudflared tunnel --url http://127.0.0.1:{网关端口}` 拉起临时通道；
//! 3. 从 stderr 里解析 `https://xxx.trycloudflare.com`（约 30s 超时）；
//! 4. 停止时 kill 子进程并回收，通道立即失效。
//!
//! 边界说明（实话实说）：Quick Tunnel 是 Cloudflare 的免费临时通道，域名每次随机、
//! 无 SLA，国内可达性会波动；稳定长连需要自建中继或命名隧道（本模块不做）。

use serde::Serialize;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// cloudflared 官方 Windows amd64 发布地址（永远指向 latest）。
const CF_URL: &str =
    "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe";
/// GitHub 加速前缀。国内直连 GitHub 实测只有 ~10 KB/s（55 MB 要一个多小时），
/// 所以按「镜像优先、官方兜底」尝试；镜像只是中转同一个官方文件，不改内容。
/// 也可用环境变量 `WTE_CLOUDFLARED_URL` 指定自有源。
const MIRROR_PREFIXES: &[&str] = &["https://ghfast.top/", "https://gh-proxy.com/"];
/// 体积下限：真实文件约 55MB，小于此值视为下载到错误页/被劫持。
const CF_MIN_BYTES: u64 = 5_000_000;
/// 启动到拿到域名的等待上限。
const URL_WAIT: Duration = Duration::from_secs(40);
/// 单源测速窗口：这个时间内没下够 `CF_SPEED_GATE_BYTES` 就换源。
const CF_SPEED_WINDOW: Duration = Duration::from_secs(20);
const CF_SPEED_GATE_BYTES: u64 = 3_000_000;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TunnelInfo {
    /// 公网 https 地址（不带路径），如 https://random-words.trycloudflare.com
    pub url: String,
    /// 主机名（供配对页 ?host= 使用）
    pub host: String,
    /// 本机网关端口
    pub port: u16,
    /// 手机端可直接打开的配对页地址（含 tls=1）
    #[serde(rename = "pairPage")]
    pub pair_page: String,
}

fn data_dir() -> PathBuf {
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from))
        .unwrap_or_else(std::env::temp_dir);
    base.join("WebToExeLhm")
}

fn cloudflared_path() -> PathBuf {
    data_dir().join("bin").join("cloudflared.exe")
}

/// 子进程句柄（全局单例，只允许一条临时通道）。
fn child_slot() -> &'static Mutex<Option<Child>> {
    static SLOT: std::sync::OnceLock<Mutex<Option<Child>>> = std::sync::OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

/// 当前通道的地址信息（与 child_slot 同生命周期）。
///
/// 前端「手机遥控」面板每次打开都要重画二维码，如果只有 bool 状态，
/// 重开后会丢失 trycloudflare 域名、退化成局域网地址；这里把 TunnelInfo 一并记住。
fn info_slot() -> &'static Mutex<Option<TunnelInfo>> {
    static SLOT: std::sync::OnceLock<Mutex<Option<TunnelInfo>>> = std::sync::OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

/// 杀掉当前子进程（幂等）。
fn kill_current() {
    if let Ok(mut slot) = child_slot().lock() {
        if let Some(mut child) = slot.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
    if let Ok(mut info) = info_slot().lock() {
        *info = None;
    }
}

/// 候选下载地址：环境变量覆盖 > GitHub 加速镜像 > 官方直连。
fn download_candidates() -> Vec<String> {
    if let Ok(custom) = std::env::var("WTE_CLOUDFLARED_URL") {
        if !custom.trim().is_empty() {
            return vec![custom.trim().to_string()];
        }
    }
    let mut out: Vec<String> = MIRROR_PREFIXES
        .iter()
        .map(|p| format!("{p}{CF_URL}"))
        .collect();
    out.push(CF_URL.to_string());
    out
}

/// 从单个源流式下载：边下边测速，20 秒内不足 3MB 就认为该源不可用，交给下一个源。
async fn try_source(url: &str, dest: &std::path::Path) -> Result<u64, String> {
    use futures_util::StreamExt;
    use std::io::Write as _;

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(12))
        .build()
        .map_err(|e| format!("初始化下载器失败：{e}"))?;
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("连接失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }

    let mut file = std::fs::File::create(dest).map_err(|e| format!("创建临时文件失败：{e}"))?;
    let start = Instant::now();
    let mut total: u64 = 0;
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("传输中断：{e}"))?;
        file.write_all(&chunk)
            .map_err(|e| format!("写盘失败：{e}"))?;
        total += chunk.len() as u64;
        if start.elapsed() >= CF_SPEED_WINDOW && total < CF_SPEED_GATE_BYTES {
            return Err(format!(
                "速度过低（{} 秒仅 {} KB）",
                start.elapsed().as_secs(),
                total / 1024
            ));
        }
        if start.elapsed() > Duration::from_secs(600) {
            return Err("下载超时（10 分钟）".into());
        }
    }
    file.flush().map_err(|e| format!("落盘失败：{e}"))?;
    if total < CF_MIN_BYTES {
        return Err(format!("文件过小（{total} 字节），疑似下载到错误页面"));
    }
    Ok(total)
}

/// 确保 cloudflared 就绪：已存在直接用；否则按多源顺序下载，失败给出可手动放置的路径。
async fn ensure_binary() -> Result<PathBuf, String> {
    let path = cloudflared_path();
    if path.is_file() {
        return Ok(path);
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建 bin 目录失败：{e}"))?;
    }
    let tmp = path.with_extension("exe.tmp");
    let mut errors: Vec<String> = Vec::new();
    for url in download_candidates() {
        let source = url
            .split("//")
            .nth(1)
            .map(|s| s.split('/').next().unwrap_or("?").to_string())
            .unwrap_or_else(|| url.clone());
        match try_source(&url, &tmp).await {
            Ok(size) => {
                std::fs::rename(&tmp, &path)
                    .map_err(|e| format!("替换 cloudflared 失败：{e}"))?;
                println!(
                    "[WebToExeLhm] cloudflared 就绪（来源 {source}，{} MB）",
                    size / 1_048_576
                );
                return Ok(path);
            }
            Err(e) => {
                let _ = std::fs::remove_file(&tmp);
                eprintln!("[WebToExeLhm] cloudflared 源 {source} 不可用：{e}");
                errors.push(format!("{source}: {e}"));
            }
        }
    }
    Err(format!(
        "cloudflared 下载失败（已尝试 {} 个源：{}）。\n\
         可手动下载 cloudflared-windows-amd64.exe 并改名 cloudflared.exe 放到：{}",
        errors.len(),
        errors.join("；"),
        path.display()
    ))
}

/// 解析出的域名是否真的能解析到 IP。
///
/// cloudflared 打印地址后才由 Cloudflare 侧创建 quick tunnel 的 DNS 记录，
/// 存在短暂的"打印了但还解析不到"窗口。直接把这种地址交给用户，
/// 手机扫码后就是一条死链（实测出现过 NXDOMAIN 的假地址）。
fn host_resolves(host: &str) -> bool {
    use std::net::ToSocketAddrs;
    let target = format!("{host}:443");
    match target.to_socket_addrs() {
        Ok(mut it) => it.next().is_some(),
        Err(_) => false,
    }
}

/// 从一行日志里抽出 trycloudflare 随机子域名。
///
/// 两个坑（都实测踩过）：
/// 1. 失败行里也有 https 链接——`failed to request quick Tunnel: Post
///    "https://api.trycloudflare.com/tunnel": dial tcp: lookup api.trycloudflare.com:
///    no such host`。按"取第一个 https://...trycloudflare.com"的写法会把
///    `api.trycloudflare.com` 当成隧道地址，UI 于是显示一个根本不通的地址并谎报"已开启"。
/// 2. 报错行本身要整行跳过，官方文档/API 域名（api / www / developers / docs）一律不是入口。
fn extract_tunnel_url(line: &str) -> Option<String> {
    let low = line.to_ascii_lowercase();
    // 失败/错误行直接放弃（cloudflared 的级别字段是 INF / WRN / ERR，成功行只有 INF）
    if low.contains("failed to request")
        || low.contains("no such host")
        || low.contains("error")
        || low.contains(" err ")
    {
        return None;
    }
    let idx = line.find("https://")?;
    let tail = &line[idx..];
    let url: String = tail
        .chars()
        .take_while(|c| c.is_ascii_graphic() && *c != '"' && *c != '>')
        .collect();
    let host_end = url.find(".trycloudflare.com")?;
    let host = &url["https://".len()..host_end];
    // quick tunnel 的域名是随机词组（形如 brave-cat-tries-again），
    // 官方域名短且不含连字符，直接排除
    if host.is_empty()
        || host.len() < 8
        || host.contains('/')
        || matches!(host, "api" | "www" | "developers" | "docs" | "blog")
    {
        return None;
    }
    Some(url[..host_end + ".trycloudflare.com".len()].to_string())
}

/// 启动临时通道。要求已开启「允许公网访问」，否则隧道通了也会被网关 403。
#[tauri::command]
pub async fn remote_tunnel_start() -> Result<TunnelInfo, String> {
    if !crate::gateway::remote_access::allow_remote() {
        return Err(
            "请先在【手机遥控 → 跨网远程】打开「允许公网访问」，否则隧道会被本机网关拒绝".into(),
        );
    }
    kill_current();
    let bin = ensure_binary().await?;
    let port = crate::gateway::active_port();
    let mut child = Command::new(&bin)
        .args([
            "tunnel",
            "--url",
            &format!("http://127.0.0.1:{port}"),
            "--no-autoupdate",
            "--loglevel",
            "info",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("启动 cloudflared 失败：{e}"))?;

    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "无法读取 cloudflared 日志".to_string())?;

    let parsed = tokio::time::timeout(
        URL_WAIT,
        tokio::task::spawn_blocking(move || {
            let log_path = std::env::var("APPDATA")
                .map(std::path::PathBuf::from)
                .map(|d| d.join("WebToExeLhm").join("logs").join("tunnel.log"))
                .ok();
            let mut sink = log_path
                .as_ref()
                .and_then(|p| {
                    if let Some(dir) = p.parent() {
                        let _ = std::fs::create_dir_all(dir);
                    }
                    std::fs::File::create(p).ok()
                });
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                if let Some(ref mut f) = sink {
                    use std::io::Write as _;
                    let _ = writeln!(f, "{line}");
                }
                if let Some(u) = extract_tunnel_url(&line) {
                    return Some(u);
                }
            }
            None
        }),
    )
    .await;

    let url = match parsed {
        Ok(Ok(Some(u))) => u,
        Ok(Ok(None)) => {
            let _ = child.kill();
            return Err("cloudflared 已退出但未生成域名，请检查网络或代理设置".into());
        }
        Ok(Err(e)) => {
            let _ = child.kill();
            return Err(format!("解析 cloudflared 输出失败：{e}"));
        }
        Err(_) => {
            let _ = child.kill();
            return Err(format!(
                "等待隧道地址超时（{} 秒）。多为 Cloudflare 不可达，请挂代理后重试",
                URL_WAIT.as_secs()
            ));
        }
    };

    // 进程若已经退出，说明通道没建起来——此时绝不能把地址交出去（否则 UI 显示"已开启"
    // 但实际连不通，用户拿到的是一张打不开的二维码）。
    match child.try_wait() {
        Ok(Some(status)) => {
            return Err(format!(
                "cloudflared 已退出（{status}），通道未建立。常见原因：本机解析不到 Cloudflare 域名（tunnel.log 里会写 no such host），请挂代理或改用 Tailscale"
            ))
        }
        Ok(None) => {}
        Err(e) => {
            let _ = child.kill();
            return Err(format!("检查 cloudflared 进程状态失败：{e}"));
        }
    }

    let host = url
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .to_string();

    // 域名真的能解析才交出去：解析不到就重试 ~20s，仍不行则 kill 并明确报错，
    // 绝不把一个打不开的地址/二维码丢给用户。
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        // 进程若在打印域名后、DNS 生效前崩溃退出，立即报真实原因（进程退出），
        // 别傻等满 20s 再对已死进程 kill、误报成「DNS 解析不到」。
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!(
                "隧道进程已提前退出（exit={status}）：{host} 建域后 cloudflared 没能维持连接。\
                 可能是本机到 Cloudflare 的网络被阻断，请换网络重试"
            ));
        }
        if tokio::task::spawn_blocking({
            let h = host.clone();
            move || host_resolves(&h)
        })
        .await
        .unwrap_or(false)
        {
            break;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            return Err(format!(
                "隧道地址未就绪：{host} 在本机 DNS 解析不到（已等待 20 秒）。\
                 常见原因：本机/路由器屏蔽了 Cloudflare 域名（公司网、校园网、hosts 规则），\
                 或 Cloudflare 侧建域失败。请换网络重试，同一局域网内可直接改用 Tailscale"
            ));
        }
        tokio::time::sleep(Duration::from_millis(1500)).await;
    }

    let pair_page = format!(
        "http://127.0.0.1:{port}/v1/multimodal?host={host}&tls=1"
    );
    if let Ok(mut slot) = child_slot().lock() {
        *slot = Some(child);
    }
    let info = TunnelInfo {
        url,
        host,
        port,
        pair_page,
    };
    if let Ok(mut slot) = info_slot().lock() {
        *slot = Some(info.clone());
    }
    println!("[WebToExeLhm] 零安装临时通道已就绪：{}", info.url);
    Ok(info)
}

/// 停止临时通道（通道域名随之失效）。
#[tauri::command]
pub fn remote_tunnel_stop() -> Result<bool, String> {
    kill_current();
    println!("[WebToExeLhm] 零安装临时通道已停止");
    Ok(true)
}

/// 查询通道是否在运行（前端轮询用）。
#[tauri::command]
pub fn remote_tunnel_status() -> Result<bool, String> {
    let running = child_slot()
        .lock()
        .map(|mut s| {
            if let Some(child) = s.as_mut() {
                matches!(child.try_wait(), Ok(None))
            } else {
                false
            }
        })
        .unwrap_or(false);
    Ok(running)
}

/// 查询通道地址信息（前端重开面板时恢复二维码/直连 APK 的 host）。
/// 通道未运行返回 None，绝不把上一次已经失效的域名交出去。
#[tauri::command]
pub fn remote_tunnel_info() -> Result<Option<TunnelInfo>, String> {
    if !remote_tunnel_status()? {
        return Ok(None);
    }
    Ok(info_slot().lock().ok().and_then(|s| s.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_foreign_urls_in_tunnel_log() {
        // 官方文档/API 链接不是隧道地址，不能被当成域名
        assert_eq!(
            extract_tunnel_url("see https://developers.cloudflare.com/x for docs"),
            None
        );
        assert_eq!(
            extract_tunnel_url("INF |  https://api.cloudflare.com/client/v4  |"),
            None
        );
        // 实测的失败行：里面就有一个 api.trycloudflare.com 的 https 链接，
        // 历史实现把它当成了隧道地址，UI 于是显示假地址并谎报已开启
        assert_eq!(
            extract_tunnel_url(
                "failed to request quick Tunnel: Post \"https://api.trycloudflare.com/tunnel\": dial tcp: lookup api.trycloudflare.com: no such host"
            ),
            None
        );
        assert_eq!(
            extract_tunnel_url("INF |  https://api.trycloudflare.com  |"),
            None
        );
    }

    #[test]
    fn parses_tunnel_url_from_cloudflared_log() {
        let line = "2026-11-16T21:00:00Z INF |  https://brave-cat-tries-again.trycloudflare.com  |";
        assert_eq!(
            extract_tunnel_url(line).as_deref(),
            Some("https://brave-cat-tries-again.trycloudflare.com")
        );
        assert_eq!(extract_tunnel_url("no url here"), None);
    }

    #[test]
    fn tunnel_info_is_none_when_not_running() {
        // 通道未运行时绝不能把上一次失效的域名交出去（前端会拿它画二维码）
        assert!(remote_tunnel_info().unwrap().is_none());
    }
}
