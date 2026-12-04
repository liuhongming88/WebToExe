//! 多站点网页适配器：统一维护站点元信息与 DOM 选择器。
//!
//! 配置源为 `resources/adapters.json`，编译期内嵌进 exe：
//! - 前端通过 `get_web_sites` 读取站点清单（名称、分类、URL）；
//! - 创建 `web-chat` 窗口时把整份配置注入 `window.__WTE_ADAPTERS__`，
//!   桥接脚本按当前 `location.hostname` 匹配站点并读取对应选择器。

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

const ADAPTERS_JSON: &str = include_str!("../resources/adapters.json");

/// 默认网页就绪等待超时：12 秒（DeepSeek/豆包等快站点）
fn default_ready_timeout() -> u64 { 12000 }
/// 默认发送确认等待超时：10 秒
fn default_send_timeout() -> u64 { 10000 }

/// 自愈覆盖层文件：%APPDATA%/WebToExeLhm/adapters_override.json
/// 结构：{ "doubao": { "input_selector": "...", "reply_selector": "...", "send_selector": "..." } }
fn overrides_path() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("adapters_override.json")
}

/// 自愈允许覆盖的选择器字段白名单
const OVERRIDABLE_FIELDS: [&str; 3] = ["input_selector", "send_selector", "reply_selector"];

/// 用户「一键添加网页」落盘文件：%APPDATA%/WebToExeLhm/custom_sites.json
/// 与内置 adapters.json 合并生效（内置站点永远优先，自定义站点只追加）。
fn custom_sites_path() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("custom_sites.json")
}

/// 自定义站点的通用选择器：覆盖主流对话页的输入框 / 发送按钮 / 回复容器。
/// 页面改版导致失效时，仍可走 RPA 自愈（写 adapters_override.json）修正。
const GENERIC_INPUT_SELECTOR: &str = "textarea[placeholder*='输入'], textarea[placeholder*='提问'], textarea[placeholder*='发送'], textarea[placeholder*='消息'], textarea[placeholder*='Ask'], textarea[placeholder*='Message'], textarea, div[contenteditable='true'], div[contenteditable='plaintext-only'], [class*='editor'] [contenteditable]";
const GENERIC_SEND_SELECTOR: &str = "button[aria-label*='发送'], button[aria-label*='Send'], button[title*='发送'], button[type='submit'], [class*='send']";
const GENERIC_REPLY_SELECTOR: &str = "div[class*='markdown-body'], div[class*='markdown'], div[class*='message-content'], div[class*='message'], div[class*='answer'], div[class*='prose'], article, pre";
const GENERIC_NEW_CHAT_SELECTOR: &str = "button[aria-label*='新建对话'], button[aria-label*='新建会话'], [class*='new-chat'], [class*='newConversation']";

/// 读取自定义站点（文件缺失/损坏/逐条非法一律忽略，绝不拖垮启动）。
pub fn load_custom_sites() -> Vec<SiteAdapter> {
    let Ok(body) = std::fs::read_to_string(custom_sites_path()) else {
        return Vec::new();
    };
    let Ok(list) = serde_json::from_str::<Vec<SiteAdapter>>(&body) else {
        return Vec::new();
    };
    list.into_iter().filter(is_valid_custom_site).collect()
}

fn is_valid_custom_site(site: &SiteAdapter) -> bool {
    !site.id.trim().is_empty()
        && !site.name.trim().is_empty()
        && (site.url.starts_with("https://") || site.url.starts_with("http://"))
        && !site.hosts.is_empty()
        && !site.input_selector.trim().is_empty()
        && !site.send_selector.trim().is_empty()
        && !site.reply_selector.trim().is_empty()
}

/// 写回自定义站点清单。
fn write_custom_sites(sites: &[SiteAdapter]) -> Result<(), AppError> {
    let body = serde_json::to_string_pretty(sites)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(custom_sites_path(), body)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))
}

/// 主机名归一化：小写并去掉 `www.` 前缀，便于「同站不同写法」去重。
fn normalize_host(host: &str) -> String {
    let h = host.trim().to_ascii_lowercase();
    h.strip_prefix("www.").unwrap_or(&h).to_string()
}

/// 由主机名生成稳定的站点 id（只保留字母数字与 `-`）。
fn custom_site_id(host: &str) -> String {
    let slug: String = normalize_host(host)
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let slug = slug.trim_matches('-').to_string();
    if slug.is_empty() {
        "custom-site".to_string()
    } else {
        format!("custom-{slug}")
    }
}

/// 用通用选择器构造一个自定义站点（纯函数，便于单测）。
fn custom_site_from(host: &str, url: &str) -> SiteAdapter {
    let bare = normalize_host(host);
    let mut hosts = vec![bare.clone()];
    for candidate in [format!("www.{bare}"), host.trim().to_ascii_lowercase()] {
        if !candidate.is_empty() && !hosts.iter().any(|h| h.eq_ignore_ascii_case(&candidate)) {
            hosts.push(candidate);
        }
    }
    SiteAdapter {
        id: custom_site_id(host),
        name: bare.clone(),
        category: "自定义".to_string(),
        description: "一键添加的网页站点：通用选择器自动适配，页面改版后可自动修复".to_string(),
        strengths: vec!["自定义".to_string(), "通用适配".to_string()],
        voice_preferred: false,
        url: url.to_string(),
        hosts,
        max_input_chars: 2000,
        ready_timeout_ms: 30000,
        send_timeout_ms: 30000,
        input_selector: GENERIC_INPUT_SELECTOR.to_string(),
        send_selector: GENERIC_SEND_SELECTOR.to_string(),
        reply_selector: GENERIC_REPLY_SELECTOR.to_string(),
        new_chat_selector: GENERIC_NEW_CHAT_SELECTOR.to_string(),
        chat_entry_selector: String::new(),
    }
}

/// 读取覆盖层（文件缺失/损坏视为空覆盖）
fn load_overrides() -> HashMap<String, HashMap<String, String>> {
    let Ok(body) = std::fs::read_to_string(overrides_path()) else {
        return HashMap::new();
    };
    serde_json::from_str(&body).unwrap_or_default()
}

/// 把覆盖层叠加到站点副本上（仅白名单字段、非空值生效）
fn apply_overrides(site: &mut SiteAdapter, ovr: &HashMap<String, String>) {
    for (field, value) in ovr {
        if value.trim().is_empty() {
            continue;
        }
        match field.as_str() {
            "input_selector" => site.input_selector = value.clone(),
            "send_selector" => site.send_selector = value.clone(),
            "reply_selector" => site.reply_selector = value.clone(),
            _ => {}
        }
    }
}

/// 自愈成功后写入覆盖层（下次启动/重新挂载自动生效）。
/// 校验：字段必须在白名单内；选择器非空、≤300 字符、不含换行（防脚本注入）。
pub fn save_adapter_override(site_id: &str, field: &str, value: &str) -> Result<(), AppError> {
    if !OVERRIDABLE_FIELDS.contains(&field) {
        return Err(AppError::new("HEAL_INVALID", "该字段不允许覆盖"));
    }
    let v = value.trim();
    if v.is_empty() || v.len() > 300 || v.contains('\n') || v.contains('\r') {
        return Err(AppError::new("HEAL_INVALID", "选择器不合法（为空、过长或含换行）"));
    }
    let mut ovr = load_overrides();
    ovr.entry(site_id.to_string())
        .or_default()
        .insert(field.to_string(), v.to_string());
    let body = serde_json::to_string_pretty(&ovr)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(overrides_path(), body)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(())
}

/// 查询站点当前生效的选择器（内置值 + 覆盖层），供自愈提示与调试。
pub fn effective_selector(adapters: &Adapters, site_id: &str, field: &str) -> Option<String> {
    let site = adapters.resolve(Some(site_id)).ok()?;
    Some(match field {
        "input_selector" => site.input_selector,
        "send_selector" => site.send_selector,
        "reply_selector" => site.reply_selector,
        _ => return None,
    })
}

/// 单个站点的适配规则（字段名与 adapters.json 保持一致，使用 snake_case）。
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SiteAdapter {
    pub id: String,
    pub name: String,
    pub category: String,
    pub description: String,
    /// 站点强项标签：用于路由说明与 UI 展示（如 doubao 的「语音交互」）
    #[serde(default)]
    pub strengths: Vec<String>,
    /// 是否语音首选站点：用户选择语音模式时优先路由到这里
    #[serde(default)]
    pub voice_preferred: bool,
    pub url: String,
    pub hosts: Vec<String>,
    /// 输入框可安全承载的最大字符数；长文本超出该值时桥接脚本会拆段发送
    #[serde(default)]
    pub max_input_chars: usize,
    /// 网页加载就绪等待超时（毫秒）；千问等慢站点首次启动需要更长时间
    #[serde(default = "default_ready_timeout")]
    pub ready_timeout_ms: u64,
    /// 发送提示词后等待「已发送」确认的超时（毫秒）；滑块验证场景需要更长等待
    #[serde(default = "default_send_timeout")]
    pub send_timeout_ms: u64,
    pub input_selector: String,
    pub send_selector: String,
    pub reply_selector: String,
    /// 「新建对话」按钮选择器：每个生成任务开始前点击，隔离历史对话（可缺省）
    #[serde(default)]
    pub new_chat_selector: String,
    /// 进入聊天界面的入口选择器：站点打开后停留在「工作台」时，发送前点击它切回对话页（可缺省）
    #[serde(default)]
    pub chat_entry_selector: String,
}

/// adapters.json 的完整结构。
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Adapters {
    pub schema_version: u32,
    pub default_site: String,
    pub sites: Vec<SiteAdapter>,
}

/// 暴露给前端的站点信息（不含 DOM 选择器）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSiteInfo {
    pub id: String,
    pub name: String,
    pub category: String,
    pub description: String,
    /// 综合强项（深拷贝自适配器配置，供切换模型弹窗展示）
    pub strengths: Vec<String>,
    /// 语音首选标记：UI 上展示「🎙️ 语音首选」
    pub voice_preferred: bool,
    pub url: String,
    pub hosts: Vec<String>,
    /// 网页加载就绪等待超时（毫秒）
    pub ready_timeout_ms: u64,
    /// 发送确认等待超时（毫秒）
    pub send_timeout_ms: u64,
    /// 是否为用户自定义站点（true=一键添加网页加的，可以删除；false=内置的豆包/DeepSeek，不能删）
    #[serde(default)]
    pub is_custom: bool,
}

impl Adapters {
    /// 解析并校验编译期内嵌的适配器清单。
    pub fn builtin() -> Result<Self, AppError> {
        let parsed: Adapters = serde_json::from_str(ADAPTERS_JSON).map_err(|e| {
            AppError::new("WEB_SITES_INVALID", "网页适配器配置损坏")
                .with_detail(format!("adapters.json 解析失败: {e}"))
        })?;
        parsed.validate()?;
        Ok(parsed)
    }

    fn validate(&self) -> Result<(), AppError> {
        let invalid = |detail: &str| {
            AppError::new("WEB_SITES_INVALID", "网页适配器配置损坏").with_detail(detail.to_string())
        };

        if self.schema_version != 1 {
            return Err(invalid("schemaVersion 必须为 1"));
        }
        if self.sites.is_empty() {
            return Err(invalid("sites 不能为空"));
        }

        let mut ids = HashSet::new();
        for site in &self.sites {
            if site.id.trim().is_empty() {
                return Err(invalid("站点 id 不能为空"));
            }
            if !ids.insert(site.id.as_str()) {
                return Err(invalid("站点 id 重复"));
            }
            if !site.url.starts_with("https://") {
                return Err(invalid("站点 url 必须使用 https"));
            }
            if site.hosts.is_empty() || site.hosts.iter().any(|h| h.trim().is_empty()) {
                return Err(invalid("站点 hosts 不能为空"));
            }
            if site.input_selector.trim().is_empty()
                || site.send_selector.trim().is_empty()
                || site.reply_selector.trim().is_empty()
            {
                return Err(invalid("站点的 input/send/reply 选择器不能为空"));
            }
        }

        if !ids.contains(self.default_site.as_str()) {
            return Err(invalid("defaultSite 不在 sites 列表中"));
        }
        Ok(())
    }

    /// 内置站点 + 用户一键添加的自定义站点（内置优先，自定义按 id 去重追加）。
    fn all_sites(&self) -> Vec<SiteAdapter> {
        let mut list = self.sites.clone();
        for custom in load_custom_sites() {
            if !list.iter().any(|s| s.id == custom.id) {
                list.push(custom);
            }
        }
        list
    }

    /// 一键添加网页：规范化网址 → 生成通用适配站点 → 落盘 custom_sites.json。
    /// 返回 (站点, 是否已存在)；同域名重复添加时直接复用既有站点。
    pub fn add_custom_site(&self, raw_url: &str) -> Result<(SiteAdapter, bool), AppError> {
        let input = raw_url.trim();
        if input.is_empty() {
            return Err(AppError::new("WEB_SITE_INVALID", "请输入网页网址"));
        }
        let with_scheme = if input.contains("://") {
            input.to_string()
        } else {
            format!("https://{input}")
        };
        let parsed = tauri::Url::parse(&with_scheme)
            .map_err(|_| AppError::new("WEB_SITE_INVALID", "网址格式不正确"))?;
        if parsed.scheme() != "http" && parsed.scheme() != "https" {
            return Err(AppError::new("WEB_SITE_INVALID", "只支持 http / https 网址"));
        }
        let host = parsed
            .host_str()
            .filter(|h| !h.trim().is_empty())
            .ok_or_else(|| AppError::new("WEB_SITE_INVALID", "网址缺少域名"))?
            .to_ascii_lowercase();
        let bare = normalize_host(&host);

        // 已存在同一域名（内置或自定义）：直接复用，不重复添加
        if let Some(existing) = self.all_sites().into_iter().find(|s| {
            s.hosts
                .iter()
                .any(|h| normalize_host(h) == bare)
        }) {
            return Ok((existing, true));
        }

        fold_custom_site(self, host, parsed.as_str())
    }

    /// 按 id 取站点；id 为空时回退到 defaultSite。
    /// 当前生效的站点适配器（内置值 + 自愈覆盖层，返回 owned 副本）。
    pub fn resolve(&self, id: Option<&str>) -> Result<SiteAdapter, AppError> {
        let target = id.filter(|v| !v.trim().is_empty()).unwrap_or(&self.default_site);
        let mut site = self
            .all_sites()
            .into_iter()
            .find(|s| s.id == target)
            .ok_or_else(|| {
                AppError::new("WEB_SITES_INVALID", "未找到对应的网页站点")
                    .with_detail(format!("未知站点 id: {target}"))
            })?;
        if let Some(ovr) = load_overrides().get(&site.id) {
            apply_overrides(&mut site, ovr);
        }
        Ok(site)
    }

    /// 删除自定义站点（只有 custom_sites.json 里有的才允许删，内置站点拒绝）。
    /// 返回被删的站点名 + 剩余自定义数量。
    pub fn delete_custom_site(&self, site_id: &str) -> Result<(String, usize), AppError> {
        let custom = load_custom_sites();
        let (kept, removed) = custom.into_iter().partition::<Vec<_>, _>(|s| s.id != site_id);
        let builtin_ids: std::collections::HashSet<&str> =
            self.sites.iter().map(|s| s.id.as_str()).collect();
        let removed_first = removed.first().cloned();
        // 情况 1：custom_sites.json 里有这个 id → 但如果它同时也是 builtin id，
        // partition 虽然移除成功了，但 all_sites() 还会把 builtin 的追加回来
        // （builtin 优先，custom 追加），造成「用户以为删了其实没删」的 false success → 直接拒绝
        if let Some(target) = &removed_first {
            if builtin_ids.contains(target.id.as_str()) {
                return Err(AppError::new(
                    "WEB_SITE_BUILTIN",
                    "这是内置站点，不能删除",
                ));
            }
            write_custom_sites(&kept)?;
            return Ok((target.name.clone(), kept.len()));
        }
        // 情况 2：custom 里没有 → 查 builtin
        if builtin_ids.contains(site_id) {
            return Err(AppError::new(
                "WEB_SITE_BUILTIN",
                "这是内置站点，不能删除",
            ));
        }
        Err(AppError::new(
            "WEB_SITE_NOT_FOUND",
            "未找到对应的自定义站点",
        ))
    }

    /// 前端站点清单（内置顺序在前，自定义站点追加在后）。
    pub fn infos(&self) -> Vec<WebSiteInfo> {
        let custom_ids: std::collections::HashSet<String> =
            load_custom_sites().into_iter().map(|s| s.id).collect();
        self.all_sites()
            .iter()
            .map(|s| WebSiteInfo {
                id: s.id.clone(),
                name: s.name.clone(),
                category: s.category.clone(),
                description: s.description.clone(),
                strengths: s.strengths.clone(),
                voice_preferred: s.voice_preferred,
                url: s.url.clone(),
                hosts: s.hosts.clone(),
                ready_timeout_ms: s.ready_timeout_ms,
                send_timeout_ms: s.send_timeout_ms,
                is_custom: custom_ids.contains(&s.id),
            })
            .collect()
    }

    /// 注入到网页窗口的初始化脚本前缀（已叠加自愈覆盖层）。
    pub fn bridge_prelude(&self) -> String {
        let mut merged = self.clone();
        merged.sites = self.all_sites();
        let ovr = load_overrides();
        for site in &mut merged.sites {
            if let Some(o) = ovr.get(&site.id) {
                apply_overrides(site, o);
            }
        }
        let json = match serde_json::to_string(&merged) {
            Ok(j) => j,
            Err(e) => {
                // 序列化失败极罕见（结构体含非法值才会发生）。旧逻辑静默降级为空站点表，
                // 用户只看到「网页适配全挂」却无任何线索；这里补一条 stderr 便于排查，
                // 同时仍降级为空表，避免把坏数据注入网页导致整页脚本中断。
                eprintln!("[wte] adapters 序列化失败，注入空站点表：{e}");
                "{\"sites\":[]}".to_string()
            }
        };
        format!("window.__WTE_ADAPTERS__ = {json};")
    }
}

/// 追加自定义站点并落盘（抽成自由函数，避免与 `all_sites` 的借用纠缠）。
fn fold_custom_site(
    adapters: &Adapters,
    host: String,
    url: &str,
) -> Result<(SiteAdapter, bool), AppError> {
    let mut site = custom_site_from(&host, url);
    let mut custom = load_custom_sites();
    // id 冲突（不同域名归一化后同名）时追加序号，保证唯一
    if custom.iter().any(|s| s.id == site.id) || adapters.sites.iter().any(|s| s.id == site.id) {
        let base = site.id.clone();
        let mut n = 2;
        while custom.iter().any(|s| s.id == format!("{base}-{n}"))
            || adapters.sites.iter().any(|s| s.id == format!("{base}-{n}"))
        {
            n += 1;
        }
        site.id = format!("{base}-{n}");
    }
    custom.push(site.clone());
    write_custom_sites(&custom)?;
    Ok((site, false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_adapters_are_valid() {
        let adapters = Adapters::builtin().expect("内置 adapters.json 应能通过校验");
        // 豆包 + DeepSeek；通义千问（tongyi）已按要求下线，不再随包分发
        assert_eq!(adapters.sites.len(), 2);
        // 默认站点：豆包（平台主力，语音 + 通用）。DeepSeek 网页端已限流，降为手动选用的备用站点。
        assert_eq!(adapters.default_site, "doubao");
        // 默认站点必须存在于站点列表里，防止以后改 default 忘了加站点
        assert!(adapters.sites.iter().any(|s| s.id == adapters.default_site));
        assert!(adapters.resolve(Some("deepseek")).is_ok());
        assert!(adapters.resolve(Some("doubao")).is_ok());
        // 已下线的千问不能再被解析（老配置里残留的 id 一律失效）
        assert!(adapters.resolve(Some("tongyi")).is_err());
        // 已下线 / 未接入站点不能再被解析出来
        assert!(adapters.resolve(Some("kimi")).is_err());
        assert!(adapters.resolve(Some("inscode")).is_err());
        assert!(adapters.resolve(Some("wenxin")).is_err());
        assert!(adapters.resolve(Some("codegeex")).is_err());
        assert!(adapters.resolve(Some("zhipu")).is_err());
        assert!(adapters.resolve(Some("chatglm")).is_err());
        assert!(adapters.resolve(Some("unknown")).is_err());
        // 长文本分段依赖每个站点的输入上限
        for site in &adapters.sites {
            assert!(site.max_input_chars > 0, "{} 未配置 max_input_chars", site.id);
        }
        // 语音首选站点必须唯一，且只有豆包承担这一角色
        let voice = adapters.sites.iter().filter(|s| s.voice_preferred).collect::<Vec<_>>();
        assert_eq!(voice.len(), 1, "语音首选站点应唯一");
        assert_eq!(voice[0].id, "doubao");
        assert!(voice[0].strengths.iter().any(|s| s.contains("语音")));
    }

    /// 一键添加网页：主机名归一化、id 稳定、通用选择器就绪（纯函数，不落盘）。
    #[test]
    fn custom_site_derives_from_host_with_generic_selectors() {
        let site = custom_site_from("www.chatmoonshot.cn", "https://www.chatmoonshot.cn/chat");
        assert_eq!(site.name, "chatmoonshot.cn");
        assert_eq!(site.id, "custom-chatmoonshot-cn");
        assert!(site.hosts.contains(&"chatmoonshot.cn".to_string()));
        assert!(site.hosts.contains(&"www.chatmoonshot.cn".to_string()));
        assert_eq!(site.category, "自定义");
        assert!(site.input_selector.contains("textarea"));
        assert!(site.send_selector.contains("发送"));
        assert!(!site.voice_preferred);
        assert!(is_valid_custom_site(&site));
    }

    /// 自愈覆盖层只叠加白名单字段，空值与未知字段一律忽略。
    #[test]
    fn override_overlay_only_touches_whitelisted_fields() {
        let mut site = Adapters::builtin()
            .unwrap()
            .resolve(Some("doubao"))
            .unwrap();
        let original_input = site.input_selector.clone();
        let original_reply = site.reply_selector.clone();
        let original_url = site.url.clone();
        let mut ovr = HashMap::new();
        ovr.insert("input_selector".to_string(), "textarea.new-class".to_string());
        ovr.insert("reply_selector".to_string(), "   ".to_string()); // 空值不生效
        ovr.insert("url".to_string(), "https://evil.example.com".to_string()); // 非白名单
        apply_overrides(&mut site, &ovr);
        assert_eq!(site.input_selector, "textarea.new-class");
        assert_eq!(site.reply_selector, original_reply); // 未被空值覆盖
        assert_eq!(site.url, original_url, "url 不得被覆盖");
        assert_ne!(original_input, site.input_selector);
    }
}
