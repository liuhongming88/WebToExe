//! 跨网互联探测（手机远控 · 不在同一 WiFi 场景）。
//!
//! 现状问题：原有「跨网远程」只让用户手填虚拟 IP/域名，穿透一步全靠用户自己完成。
//! 本模块只做**探测与地址计算**，不启动任何隧道进程：
//! - 本机局域网 IPv4（同 WiFi 直连用）
//! - Tailscale 虚拟局域网（装了就用，自动读 100.x 地址，用户无需手填）
//! - cloudflared 是否存在（临时公网隧道能力预留，本轮不启动）
//!
//! 安全边界：本模块只读取运行 `tailscale status --json` 的输出，不修改任何
//! Tailscale 状态，也不把地址发往任何外部服务。

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Tailscale 探测结果。
#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct TailscaleInfo {
    /// 是否找到 tailscale 可执行文件
    pub installed: bool,
    /// 是否已登录并处于 Running（能拿到 100.x 地址才算真正可用）
    pub online: bool,
    /// 虚拟局域网地址（100.x.y.z / fd7a:…）
    pub ip: Option<String>,
    /// MagicDNS 主机名（如 my-pc.tailxxxx.ts.net）
    pub dns_name: Option<String>,
    /// 实际使用的可执行文件路径
    pub exe: Option<String>,
}

/// 跨网探测总结果。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProbe {
    /// 网关真实端口（8787 被占时会顺延，必须用这个而不是硬编码）
    pub gateway_port: u16,
    /// 本机局域网 IPv4
    pub lan_ip: Option<String>,
    /// Tailscale 虚拟局域网信息
    pub tailscale: TailscaleInfo,
    /// 是否找到 cloudflared（临时公网隧道预留能力）
    pub cloudflared: bool,
    /// 给用户看的一句话建议（前端直接展示，避免各处分叉文案）
    pub recommend: String,
}

/// 探测本机跨网互联能力。前端在「手机遥控 → 跨网远程」页签打开时调用。
#[tauri::command]
pub async fn remote_probe() -> Result<RemoteProbe, String> {
    let gateway_port = crate::gateway::active_port();
    // 外部进程调用放阻塞线程池，避免 `tailscale status` 卡住 async 运行时。
    let probe = tokio::task::spawn_blocking(move || {
        let tailscale = tailscale_info();
        let lan_ip = lan_ip();
        let cloudflared = find_exe(
            "cloudflared",
            &[
                r"C:\Program Files\cloudflared\cloudflared.exe",
                r"C:\Program Files (x86)\cloudflared\cloudflared.exe",
                r"C:\Windows\System32\cloudflared.exe",
            ],
        )
        .is_some();
        let recommend = match (&tailscale.online, tailscale.ip.as_deref()) {
            (true, Some(ip)) => format!(
                "已检测到 Tailscale（{ip}）：手机装 Tailscale 并登录同一账号，即可在 4G/5G 下直连本机，无需再手填地址。"
            ),
            (false, _) if tailscale.installed => {
                "检测到 Tailscale 但未登录：请在电脑上登录同一账号（tailscale up），手机端装同一账号后即可跨网直连。"
                    .to_string()
            }
            _ => "未检测到 Tailscale。装好后本页会自动识别虚拟 IP，无需手填（Windows 可用 winget install Tailscale.Tailscale）。"
                .to_string(),
        };
        RemoteProbe {
            gateway_port,
            lan_ip,
            tailscale,
            cloudflared,
            recommend,
        }
    })
    .await
    .map_err(|e| format!("探测任务失败：{e}"))?;
    Ok(probe)
}

/// 读取 Tailscale 状态（失败一律降级为「未安装/未登录」，绝不 panic）。
fn tailscale_info() -> TailscaleInfo {
    let Some(exe) = find_exe(
        "tailscale",
        &[
            r"C:\Program Files\Tailscale\tailscale.exe",
            r"C:\Program Files (x86)\Tailscale\tailscale.exe",
        ],
    ) else {
        return TailscaleInfo::default();
    };
    let mut info = TailscaleInfo {
        installed: true,
        exe: Some(exe.to_string_lossy().to_string()),
        ..Default::default()
    };
    // `tailscale status --json` 在未登录时也会返回 JSON（BackendState=NeedsLogin）。
    let Ok(out) = Command::new(&exe).args(["status", "--json"]).output() else {
        return info;
    };
    if !out.status.success() {
        return info;
    }
    let Ok(v) = serde_json::from_slice::<serde_json::Value>(&out.stdout) else {
        return info;
    };
    let running = v
        .get("BackendState")
        .and_then(|s| s.as_str())
        .map(|s| s.eq_ignore_ascii_case("Running"))
        .unwrap_or(false);
    let self_obj = v.get("Self");
    let ip = self_obj
        .and_then(|s| s.get("TailscaleIPs"))
        .and_then(|a| a.as_array())
        .and_then(|a| a.first())
        .and_then(|x| x.as_str())
        .map(|s| s.to_string());
    let dns_name = self_obj
        .and_then(|s| s.get("DNSName"))
        .and_then(|x| x.as_str())
        .map(|s| s.trim_end_matches('.').to_string());
    info.online = running && ip.is_some();
    if info.online {
        info.ip = ip;
        info.dns_name = dns_name;
    }
    info
}

/// 取本机出口 IPv4（UDP connect 不真正发包；离线时返回 None）。
fn lan_ip() -> Option<String> {
    use std::net::UdpSocket;
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("8.8.8.8:80").ok()?;
    let ip = sock.local_addr().ok()?.ip();
    if ip.is_loopback() {
        None
    } else {
        Some(ip.to_string())
    }
}

/// 先按 PATH 查找，再查常见安装路径（不用 shell，避免注入面）。
fn find_exe(name: &str, extra: &[&str]) -> Option<PathBuf> {
    let file = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    };
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            let cand = dir.join(&file);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    extra
        .iter()
        .map(Path::new)
        .find(|p| p.is_file())
        .map(|p| p.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn find_exe_returns_none_for_missing_name() {
        assert!(find_exe("wte-definitely-missing-binary-xyz", &[]).is_none());
    }

    #[test]
    fn tailscale_info_never_panics_when_missing() {
        // 未安装时应返回默认值（installed=false），而不是 panic。
        let info = tailscale_info();
        if !info.installed {
            assert!(info.ip.is_none());
            assert!(!info.online);
        }
    }
}
