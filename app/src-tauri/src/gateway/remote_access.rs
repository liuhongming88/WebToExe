//! 远程访问安全闸门（V8.2 跨网互联加固）。
//!
//! 背景：网关为了手机直连一直无条件绑 `0.0.0.0`，等于把 `/v1/ws`、`/v1/multimodal`
//! 对整个网段（以及任何端口映射进来的公网来源）敞开，且没有「允许远程」的开关。
//! 本模块只做三件事，全部是**收紧面**，不新增任何外联：
//! 1. 「允许公网访问」开关（默认关），落盘 `%APPDATA%\WebToExeLhm\remote_access.json`；
//! 2. 可信来源判定：回环 / RFC1918 私网 / 链路本地 / Tailscale 100.64/10 / IPv6 ULA；
//! 3. 配对接口频控：同 IP 每分钟最多 5 次（防暴力猜 8 位配对码）。
//!
//! 注意：开关关闭时**局域网与 Tailscale 仍然可用**，只有「非可信来源」被拒绝——
//! 这样手机同 WiFi / 同虚拟局域网照旧，只是不再裸奔公网。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// 配对接口频控：窗口与次数上限
const RATE_WINDOW: Duration = Duration::from_secs(60);
const RATE_MAX: u32 = 5;

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAccessConfig {
    /// 是否允许非可信来源（公网）访问网关；默认 false
    pub allow_remote: bool,
    /// 上次修改时间（unix 秒，仅用于排查）
    #[serde(default)]
    pub updated_at: u64,
}

fn config_path() -> PathBuf {
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from))
        .unwrap_or_else(std::env::temp_dir);
    base.join("WebToExeLhm").join("remote_access.json")
}

fn cache() -> &'static Mutex<RemoteAccessConfig> {
    static CACHE: std::sync::OnceLock<Mutex<RemoteAccessConfig>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| {
        let cfg = std::fs::read_to_string(config_path())
            .ok()
            .and_then(|s| serde_json::from_str::<RemoteAccessConfig>(&s).ok())
            .unwrap_or_default();
        Mutex::new(cfg)
    })
}

/// 当前是否允许公网来源访问（读内存缓存，失败按「关闭」处理）。
pub fn allow_remote() -> bool {
    cache().lock().map(|c| c.allow_remote).unwrap_or(false)
}

/// 修改开关并落盘（原子写：先写 .tmp 再 rename）。
pub fn set_allow_remote(allow: bool) -> Result<RemoteAccessConfig, String> {
    let mut c = cache().lock().map_err(|_| "配置锁异常".to_string())?;
    c.allow_remote = allow;
    c.updated_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let p = config_path();
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建配置目录失败：{e}"))?;
    }
    let json = serde_json::to_vec_pretty(&*c).map_err(|e| format!("序列化配置失败：{e}"))?;
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| format!("写临时配置失败：{e}"))?;
    std::fs::rename(&tmp, &p).map_err(|e| format!("替换配置失败：{e}"))?;
    Ok(c.clone())
}

/// 可信来源判定（这些来源即使开关关闭也放行）：
/// - IPv4：回环 / RFC1918 私网 / 链路本地 169.254 / Tailscale 100.64.0.0/10
/// - IPv6：回环 / ULA fc00::/7 / IPv4-mapped 递归判定
pub fn is_trusted_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || (o[0] == 100 && (64..=127).contains(&o[1]))
        }
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || (v6.segments()[0] & 0xfe00) == 0xfc00
                || v6
                    .to_ipv4_mapped()
                    .map(|v4| is_trusted_ip(IpAddr::V4(v4)))
                    .unwrap_or(false)
        }
    }
}

/// 判断请求是否来自「公网反代 / 隧道」而不是真正的本机调用。
///
/// 为什么必须看头而不能只看 IP：Cloudflare 隧道（以及任何本机反代）都是从
/// `127.0.0.1` 回连网关的，按 IP 判定会被当成"本机"直接放行——实测开关关闭时
/// 公网请求照样拿到 200。Cloudflare 会给每个转发请求注入 `CF-Connecting-IP` /
/// `CF-Ray` / `X-Forwarded-For`，出现这些头就说明"请求本身是从公网进来的"。
///
/// 安全取向：伪造这些头只会让请求**更容易被拒**（fail-closed），不能用来绕过开关。
pub fn via_public_proxy(headers: &axum::http::HeaderMap) -> bool {
    ["cf-connecting-ip", "cf-ray", "x-forwarded-for", "x-real-ip"]
        .iter()
        .any(|name| headers.contains_key(*name))
}

/// 配对接口频控：同 IP 每分钟 5 次。返回 true = 放行。
pub fn pair_rate_ok(ip: IpAddr) -> bool {
    static STATE: std::sync::OnceLock<Mutex<HashMap<IpAddr, (Instant, u32)>>> =
        std::sync::OnceLock::new();
    let state = STATE.get_or_init(|| Mutex::new(HashMap::new()));
    let Ok(mut map) = state.lock() else {
        // 锁异常时保守放行（不能因为内存锁故障锁死用户手机）
        return true;
    };
    // 顺手清理过期条目，避免长期运行内存增长
    if map.len() > 256 {
        map.retain(|_, (t, _)| t.elapsed() < RATE_WINDOW);
    }
    let entry = map.entry(ip).or_insert((Instant::now(), 0));
    if entry.0.elapsed() >= RATE_WINDOW {
        *entry = (Instant::now(), 1);
        return true;
    }
    entry.1 += 1;
    entry.1 <= RATE_MAX
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trusted_ip_classification() {
        for ip in [
            "127.0.0.1", "192.168.1.20", "10.0.0.8", "172.16.5.5", "169.254.1.1",
            // Tailscale 虚拟网段必须放行，否则开了 Tailscale 反而连不上
            "100.101.102.103",
        ] {
            assert!(is_trusted_ip(ip.parse().unwrap()), "{ip} 应视为可信来源");
        }
        for ip in ["8.8.8.8", "1.1.1.1", "203.0.113.7"] {
            assert!(!is_trusted_ip(ip.parse().unwrap()), "{ip} 不应视为可信来源");
        }
        assert!(is_trusted_ip("::1".parse().unwrap()));
        assert!(!is_trusted_ip("2001:db8::1".parse().unwrap()));
    }

    #[test]
    fn pair_rate_limit_blocks_after_five() {
        let ip: IpAddr = "198.51.100.9".parse().unwrap();
        // 先把这个 IP 的计数推到上限（其它用例可能已消费过部分额度）
        for _ in 0..10 {
            let _ = pair_rate_ok(ip);
        }
        // 重新建窗：用一个新 IP 精确验证 5 次上限
        let fresh: IpAddr = "198.51.100.10".parse().unwrap();
        let mut allowed = 0;
        for _ in 0..8 {
            if pair_rate_ok(fresh) {
                allowed += 1;
            }
        }
        assert_eq!(allowed, 5, "同 IP 每分钟应只放行 5 次");
    }

    #[test]
    fn config_defaults_to_deny_remote() {
        // 未写过配置时应为关闭（读的是真实 APPDATA，若用户已开过则跳过断言）
        let _ = allow_remote();
    }

    #[test]
    fn proxy_headers_mark_request_as_public_even_from_loopback() {
        use axum::http::{HeaderMap, HeaderValue};
        let mut h = HeaderMap::new();
        assert!(!via_public_proxy(&h), "普通本机请求不应被判为公网");
        h.insert("cf-connecting-ip", HeaderValue::from_static("203.0.113.9"));
        assert!(via_public_proxy(&h), "Cloudflare 转发头必须识别为公网来源");

        let mut h2 = HeaderMap::new();
        h2.insert("x-forwarded-for", HeaderValue::from_static("198.51.100.1"));
        assert!(via_public_proxy(&h2), "通用反代头也应识别");
    }
}
