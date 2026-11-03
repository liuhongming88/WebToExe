//! 多站点网页适配器：统一维护站点元信息与 DOM 选择器。
//!
//! 配置源为 `resources/adapters.json`，编译期内嵌进 exe：
//! - 前端通过 `get_web_sites` 读取站点清单（名称、分类、URL）；
//! - 创建 `web-chat` 窗口时把整份配置注入 `window.__WTE_ADAPTERS__`，
//!   桥接脚本按当前 `location.hostname` 匹配站点并读取对应选择器。

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

const ADAPTERS_JSON: &str = include_str!("../resources/adapters.json");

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
    pub input_selector: String,
    pub send_selector: String,
    pub reply_selector: String,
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
    pub fn resolve(&self, id: Option<&str>) -> Result<&SiteAdapter, AppError> {
        let target = id.filter(|v| !v.trim().is_empty()).unwrap_or(&self.default_site);
        self.sites.iter().find(|s| s.id == target).ok_or_else(|| {
            AppError::new("WEB_SITES_INVALID", "未找到对应的网页站点")
                .with_detail(format!("未知站点 id: {target}"))
        })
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
            })
            .collect()
    }

    /// 注入到网页窗口的初始化脚本前缀。
    pub fn bridge_prelude(&self) -> String {
        let json = serde_json::to_string(self).unwrap_or_else(|_| "{\"sites\":[]}".to_string());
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
}
