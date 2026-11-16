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
use std::time::Duration;

/// cloudflared 官方 Windows amd64 发布地址（永远指向 latest）。
const CF_URL: &str =
    "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe";
/// 体积下限：真实文件约 60MB，小于此值视为下载到错误页/被劫持。
const CF_MIN_BYTES: u64 = 5_000_000;
/// 启动到拿到域名的等待上限。
const URL_WAIT: Duration = Duration::from_secs(40);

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

/// 杀掉当前子进程（幂等）。
fn kill_current() {
    if let Ok(mut slot) = child_slot().lock() {
        if let Some(mut child) = slot.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// 确保 cloudflared 就绪：已存在直接用；否则从官方地址下载。
async fn ensure_binary() -> Result<PathBuf, String> {
    let path = cloudflared_path();
    if path.is_file() {
        return Ok(path);
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建 bin 目录失败：{e}"))?;
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|e| format!("初始化下载器失败：{e}"))?;
    let resp = client
        .get(CF_URL)
        .send()
        .await
        .map_err(|e| format!("下载 cloudflared 失败（网络不可达？）：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "下载 cloudflared 失败：HTTP {}（可能是 GitHub 不可达，请挂代理后重试）",
            resp.status()
        ));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("读取 cloudflared 数据失败：{e}"))?;
    if (bytes.len() as u64) < CF_MIN_BYTES {
        return Err(format!(
            "cloudflared 下载异常：仅 {} 字节（应 >{} 字节），已丢弃",
            bytes.len(),
            CF_MIN_BYTES
        ));
    }
    let tmp = path.with_extension("exe.tmp");
    std::fs::write(&tmp, &bytes).map_err(|e| format!("写入 cloudflared 失败：{e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("替换 cloudflared 失败：{e}"))?;
    Ok(path)
}

/// 从一行日志里抽出 trycloudflare 域名。
fn extract_tunnel_url(line: &str) -> Option<String> {
    let idx = line.find("https://")?;
    let tail = &line[idx..];
    let url: String = tail
        .chars()
        .take_while(|c| c.is_ascii_graphic() && *c != '"' && *c != '>')
        .collect();
    let host_end = url.find(".trycloudflare.com")?;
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
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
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

    let host = url
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .to_string();
    let pair_page = format!(
        "http://127.0.0.1:{port}/v1/multimodal?host={host}&tls=1"
    );
    if let Ok(mut slot) = child_slot().lock() {
        *slot = Some(child);
    }
    println!("[WebToExeLhm] 零安装临时通道已就绪：{url}");
    Ok(TunnelInfo {
        url,
        host,
        port,
        pair_page,
    })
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tunnel_url_from_cloudflared_log() {
        let line = "2026-11-16T21:00:00Z INF |  https://brave-cat-tries-again.trycloudflare.com  |";
        assert_eq!(
            extract_tunnel_url(line).as_deref(),
            Some("https://brave-cat-tries-again.trycloudflare.com")
        );
        assert_eq!(extract_tunnel_url("no url here"), None);
    }
}
