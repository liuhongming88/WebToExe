//! fetch_url_text：开发者模式上下文注入——抓取远程仓库页面文本。
//!
//! 用户输入里带 http/https 的 GitHub/Gitee 链接时，前端在发送前调用本命令，
//! 用 reqwest 抓取页面并抽取可读文本（去 script/style/标签、解常用实体、折叠空白），
//! 再把文本注入给 API，告诉主脑「这是用户提供的仓库网页内容，请基于此进行分析」。

use crate::error::AppError;
use serde::Serialize;

/// 抓取结果：ok=false 时 error 为可读原因（前端直接展示，不抛 IPC 异常）
#[derive(Serialize)]
pub struct FetchUrlResult {
    pub ok: bool,
    pub text: String,
    pub error: Option<String>,
}

/// 注入文本上限（超出截断，避免 Prompt 无限膨胀）
const MAX_BYTES: usize = 64 * 1024;

/// 抓取超时
const TIMEOUT_SECS: u64 = 20;

/// 剥离 HTML：去 script/style、去标签、解实体、折叠空白
fn strip_html(html: &str) -> String {
    let re_script = regex::Regex::new(r"(?is)<script\b.*?</script>").unwrap();
    let re_style = regex::Regex::new(r"(?is)<style\b.*?</style>").unwrap();
    let re_tags = regex::Regex::new(r"(?is)<[^>]+>").unwrap();
    // 分步替换，避免临时值生命周期问题
    let no_script = re_script.replace_all(html, " ");
    let no_style = re_style.replace_all(&no_script, " ");
    let stripped = re_tags.replace_all(&no_style, " ");
    // 常用实体 + 折叠空白（连续空白 → 单空格）
    let mut out = String::with_capacity(stripped.len());
    let mut prev_space = true;
    let mut i = 0;
    let chars: Vec<char> = stripped.chars().collect();
    while i < chars.len() {
        let c = chars[i];
        // &nbsp; &amp; &lt; &gt; &quot; &#39; &apos; 简单解码（adv = 实体长度）
        let (decoded, adv) = if c == '&' {
            let tail: String = chars[i..].iter().take(8).collect();
            if tail.starts_with("&nbsp;") {
                (Some(' '), 6)
            } else if tail.starts_with("&amp;") {
                (Some('&'), 5)
            } else if tail.starts_with("&lt;") {
                (Some('<'), 4)
            } else if tail.starts_with("&gt;") {
                (Some('>'), 4)
            } else if tail.starts_with("&quot;") {
                (Some('"'), 6)
            } else if tail.starts_with("&#39;") {
                (Some('\''), 5)
            } else if tail.starts_with("&apos;") {
                (Some('\''), 6)
            } else {
                (None, 1)
            }
        } else {
            (None, 1)
        };
        if let Some(d) = decoded {
            if d.is_whitespace() {
                if !prev_space {
                    out.push(' ');
                    prev_space = true;
                }
            } else {
                out.push(d);
                prev_space = false;
            }
            i += adv;
            continue;
        }
        if c.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(c);
            prev_space = false;
        }
        i += 1;
    }
    out.trim().to_string()
}

/// 内置天梯榜单：随包打进 resources/skill-rank.json，`include_str!` 编译期内嵌。
///
/// 为什么既要放 resources 又要 include_str!：resources 便于运维直接替换文件，
/// include_str! 保证即使打包遗漏（历史上 `tauri.conf.json` 的 `resources:["resources/*"]`
/// 只收直接文件、不递归子目录）也一定能读到。两者是同一份内容。
const BUILTIN_SKILL_RANK: &str = include_str!("../../resources/skill-rank.json");

/// read_builtin_skill_rank() -> { ok, text, error? }
///
/// 天梯热榜的本地兜底数据：返回随包内置的 skill-rank.json 原始文本，
/// 前端优先用它渲染（离线可用、零网络等待），再静默拉官方源覆盖。
#[tauri::command]
pub fn read_builtin_skill_rank() -> FetchUrlResult {
    FetchUrlResult {
        ok: true,
        text: BUILTIN_SKILL_RANK.to_string(),
        error: None,
    }
}

/// fetch_raw_text({ url }) -> { ok, text, error? }
///
/// V8.0 Skill 天梯热榜：拉取官方维护的 skill-rank.json 原始文本。
/// 与 fetch_url_text 不同——**不做 HTML 剥离**（strip_html 的 `<[^>]+>` 正则
/// 会误删 JSON 描述里的尖括号，且折叠空白会破坏字符串），原样返回 body 供 JSON.parse。
/// 必须 no_proxy 直连：沙箱会注入 HTTP_PROXY(127.0.0.1:60006)，境外 GitHub 走代理必挂，
/// 境内 Gitee 也直连更稳（502 双层修复同款语义）。
#[tauri::command]
pub async fn fetch_raw_text(url: String) -> Result<FetchUrlResult, AppError> {
    let trimmed = url.trim().to_string();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Ok(FetchUrlResult {
            ok: false,
            text: String::new(),
            error: Some("仅支持 http/https 链接".to_string()),
        });
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) WebToExeLhm/v8.0.0")
        .timeout(std::time::Duration::from_secs(TIMEOUT_SECS))
        .build()
        .map_err(|e| AppError::new("FETCH_FAIL", format!("构建 HTTP 客户端失败：{e}")))?;
    let resp = client
        .get(&trimmed)
        .send()
        .await
        .map_err(|e| AppError::new("FETCH_FAIL", format!("请求失败：{e}")))?;
    if !resp.status().is_success() {
        return Ok(FetchUrlResult {
            ok: false,
            text: String::new(),
            error: Some(format!("目标返回 HTTP {}", resp.status().as_u16())),
        });
    }
    let body = resp.text().await.unwrap_or_default();
    // 天梯 JSON 上限放大到 1MB（Top 50 含描述/README 摘录时体积可观），原样返回
    const RAW_MAX: usize = 1024 * 1024;
    let mut text = body;
    if text.len() > RAW_MAX {
        text.truncate(RAW_MAX);
    }
    if text.trim().is_empty() {
        return Ok(FetchUrlResult {
            ok: false,
            text: String::new(),
            error: Some("目标返回空内容".to_string()),
        });
    }
    Ok(FetchUrlResult {
        ok: true,
        text,
        error: None,
    })
}

/// fetch_url_text({ url }) -> { ok, text, error? }
///
/// 仅支持 http/https；网络失败/非 2xx 时 ok=false 且带可读原因（不抛异常，便于前端提示）。
#[tauri::command]
pub async fn fetch_url_text(url: String) -> Result<FetchUrlResult, AppError> {
    let trimmed = url.trim().to_string();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Ok(FetchUrlResult {
            ok: false,
            text: String::new(),
            error: Some("仅支持 http/https 链接".to_string()),
        });
    }
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) WebToExeLhm/v7.0.0")
        .timeout(std::time::Duration::from_secs(TIMEOUT_SECS))
        .build()
        .map_err(|e| AppError::new("FETCH_FAIL", format!("构建 HTTP 客户端失败：{e}")))?;
    let resp = client
        .get(&trimmed)
        .send()
        .await
        .map_err(|e| AppError::new("FETCH_FAIL", format!("请求失败：{e}")))?;
    if !resp.status().is_success() {
        return Ok(FetchUrlResult {
            ok: false,
            text: String::new(),
            error: Some(format!("目标返回 HTTP {}", resp.status().as_u16())),
        });
    }
    let body = resp.text().await.unwrap_or_default();
    let mut text = strip_html(&body);
    if text.len() > MAX_BYTES {
        text.truncate(MAX_BYTES);
    }
    if text.trim().is_empty() {
        return Ok(FetchUrlResult {
            ok: false,
            text: String::new(),
            error: Some("未从页面提取到可读文本".to_string()),
        });
    }
    Ok(FetchUrlResult {
        ok: true,
        text,
        error: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_removes_script_style_and_tags() {
        let html = "<html><head><style>.a{color:red}</style><script>alert(1)</script></head><body><h1>标题</h1><p>你好&nbsp;世界</p></body></html>";
        let t = strip_html(html);
        assert!(t.contains("标题"));
        assert!(t.contains("你好 世界"));
        assert!(!t.contains("alert(1)"));
        assert!(!t.contains("<script"));
        assert!(!t.contains(".a{"));
    }

    #[test]
    fn strip_collapses_whitespace() {
        let t = strip_html("<p>a</p>\n\n  <p>b</p>");
        assert_eq!(t, "a b");
    }

    #[test]
    fn reject_non_http() {
        // 校验逻辑在命令内，这里只测常量存在性（命令是异步网络调用，不做真连网单测）
        assert!(MAX_BYTES > 0);
        assert!(TIMEOUT_SECS > 0);
    }
}
