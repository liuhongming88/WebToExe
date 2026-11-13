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

    /// 按 id 取站点；id 为空时回退到 defaultSite。
    /// 当前生效的站点适配器（内置值 + 自愈覆盖层，返回 owned 副本）。
    pub fn resolve(&self, id: Option<&str>) -> Result<SiteAdapter, AppError> {
        let target = id.filter(|v| !v.trim().is_empty()).unwrap_or(&self.default_site);
        let mut site = self
            .sites
            .iter()
            .find(|s| s.id == target)
            .cloned()
            .ok_or_else(|| {
                AppError::new("WEB_SITES_INVALID", "未找到对应的网页站点")
                    .with_detail(format!("未知站点 id: {target}"))
            })?;
        if let Some(ovr) = load_overrides().get(&site.id) {
            apply_overrides(&mut site, ovr);
        }
        Ok(site)
    }

    /// 前端站点清单（保持 adapters.json 中的顺序）。
    pub fn infos(&self) -> Vec<WebSiteInfo> {
        self.sites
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
            })
            .collect()
    }

    /// 注入到网页窗口的初始化脚本前缀（已叠加自愈覆盖层）。
    pub fn bridge_prelude(&self) -> String {
        let mut merged = self.clone();
        let ovr = load_overrides();
        for site in &mut merged.sites {
            if let Some(o) = ovr.get(&site.id) {
                apply_overrides(site, o);
            }
        }
        let json = serde_json::to_string(&merged).unwrap_or_else(|_| "{\"sites\":[]}".to_string());
        format!("window.__WTE_ADAPTERS__ = {json};")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_adapters_are_valid() {
        let adapters = Adapters::builtin().expect("内置 adapters.json 应能通过校验");
        assert_eq!(adapters.sites.len(), 3);
        assert_eq!(adapters.default_site, "deepseek");
        assert!(adapters.resolve(Some("deepseek")).is_ok());
        assert!(adapters.resolve(Some("doubao")).is_ok());
        assert!(adapters.resolve(Some("tongyi")).is_ok());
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
