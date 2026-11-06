//! 副大脑：本地 OpenAI 兼容网关（如 dsh-our-free-model）的轻量调度模块。
//!
//! 设计原则：
//! - 只做「可失败」的辅助任务（当前是编译报错清洗），失败绝不影响主流程；
//! - 5 秒超时 + 本地正则兜底，网关未启动/超时/报错时自动降级；
//! - 配置持久化到 `%APPDATA%/WebToExe/brain.json`，不进入前端 localStorage。

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::Duration;

pub const DEFAULT_BASE_URL: &str = "http://127.0.0.1:3000/v1";
pub const DEFAULT_MODEL: &str = "deepseek-chat";
pub const DEFAULT_TIMEOUT_MS: u64 = 5000;

// ---------- 内置免费池（free-pool）：免 Key · 免配置 · 自动降级 ----------
/// 激活 Provider 的 model/id 为这个值时，走免费池逻辑（不读 base_url/api_key）。
pub const FREE_POOL_MARKER: &str = "free-pool";
/// 首选：Pollinations 免 Key 网关（OpenAI 兼容路径）。
const FREE_POLL_URL: &str = "https://text.pollinations.ai/openai";
const FREE_POLL_MODEL: &str = "openai-fast";
/// 备选：OVH 匿名档免密钥端点。
const FREE_OVH_URL: &str = "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions";
const FREE_OVH_MODEL: &str = "gpt-oss-20b";
/// 免费池单次请求超时（毫秒）。公共池不稳定，超时即静默降级。
const FREE_POOL_TIMEOUT_MS: u64 = 4000;

const MAX_INPUT_CHARS: usize = 6000;
const MAX_OUTPUT_LINES: usize = 6;
const MAX_OUTPUT_CHARS: usize = 1200;

/// 全局并发闸门：同一时间只允许一个副大脑请求在飞。
/// 免费/轻量网关（智谱 GLM 等）对并发极其敏感，两个请求同时发出就会撞 429。
static CHAT_GATE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

/// 副大脑连续失败计数：连续 3 次不可用后自动切到本地正则清洗，
/// 直到某次请求成功才清零。避免在网关长时间挂掉时反复撞墙。
static BRAIN_FAIL_STREAK: AtomicI32 = AtomicI32::new(0);
const BRAIN_FAIL_FASTFALL: i32 = 3;

/// 副大脑 429 限流后的退避等待时间。
const RATE_LIMIT_BACKOFF_MS: u64 = 3000;

/// API 兜底生成配置：自动路由（网页版）全部失败时，改用 OpenAI 兼容接口直接生成代码。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiFallback {
    pub enabled: bool,
    pub base_url: String,
    pub model: String,
    /// 云端网关的 Bearer Key；本地免 Key 服务留空即可
    #[serde(default)]
    pub api_key: String,
    /// 代码生成比报错清洗慢得多，单独给出更长超时（毫秒）
    #[serde(default = "default_api_timeout_ms")]
    pub timeout_ms: u64,
}

fn default_api_timeout_ms() -> u64 {
    60_000
}

impl Default for ApiFallback {
    fn default() -> Self {
        Self {
            enabled: false,
            base_url: String::new(),
            model: String::new(),
            api_key: String::new(),
            timeout_ms: default_api_timeout_ms(),
        }
    }
}

/// 一个 OpenAI 兼容网关配置。`providers.json` 以数组形式保存多条，
/// 前端可随时切换激活项（激活 id 保存在 brain.json）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(alias = "base_url")]
    pub base_url: String,
    #[serde(default, alias = "api_key")]
    pub api_key: String,
    #[serde(default)]
    pub model: String,
}

/// providers.json 兼容两种写法：裸数组（手写）或带 activeId 的对象。
#[derive(Deserialize)]
#[serde(untagged)]
enum ProvidersDoc {
    List(Vec<Provider>),
    Wrapped {
        #[serde(default, alias = "activeId")]
        active_id: String,
        #[serde(default)]
        providers: Vec<Provider>,
    },
}

/// 多智体辩论：编译失败时先让「审查员」给出修改建议，再把建议 + 原始报错回传主脑。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DebateConfig {
    pub enabled: bool,
    /// 审查员模型名（走同一个网关）；留空表示使用主模型
    #[serde(default)]
    pub reviewer_model: String,
    /// 最多辩论轮数（1~3，默认 2）
    #[serde(default = "default_debate_rounds")]
    pub max_rounds: u32,
}

fn default_debate_rounds() -> u32 {
    2
}

impl Default for DebateConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            reviewer_model: String::new(),
            max_rounds: default_debate_rounds(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrainConfig {
    pub enabled: bool,
    /// 副脑引擎：rpa（默认，走右侧网页 AI，30s 超时）/ api（OpenAI 兼容网关）
    #[serde(default = "default_brain_engine")]
    pub engine: String,
    pub base_url: String,
    pub model: String,
    /// 云端网关的 Bearer Key；本地 Ollama 等免 Key 服务留空即可
    #[serde(default)]
    pub api_key: String,
    /// 交叉审查：主模型生成代码后先交给备选模型审查，再进入本地编译
    #[serde(default)]
    pub cross_review: bool,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    /// 网页路由全部失败时的 API 兜底生成（与上面的网关独立配置）
    #[serde(default)]
    pub api_fallback: ApiFallback,
    /// 多智体辩论（编译失败时引入审查员）
    #[serde(default)]
    pub debate: DebateConfig,
    /// 多供应商网关列表（持久化到 providers.json，brain.json 不保存该字段）
    #[serde(default)]
    pub providers: Vec<Provider>,
    /// 当前激活的 Provider id
    #[serde(default)]
    pub active_provider_id: String,
}

fn default_timeout_ms() -> u64 {
    DEFAULT_TIMEOUT_MS
}

fn default_brain_engine() -> String {
    "rpa".to_string()
}

impl Default for BrainConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            engine: default_brain_engine(),
            base_url: DEFAULT_BASE_URL.to_string(),
            model: DEFAULT_MODEL.to_string(),
            api_key: String::new(),
            cross_review: false,
            timeout_ms: DEFAULT_TIMEOUT_MS,
            api_fallback: ApiFallback::default(),
            debate: DebateConfig::default(),
            providers: Vec::new(),
            active_provider_id: String::new(),
        }
    }
}

fn config_path() -> std::path::PathBuf {
    crate::toolchain::manager::app_data_root().join("brain.json")
}

fn providers_path() -> std::path::PathBuf {
    crate::toolchain::manager::app_data_root().join("providers.json")
}

/// 读取 providers.json；文件缺失/损坏时返回空列表，不阻塞启动。
fn load_providers_doc() -> (Vec<Provider>, String) {
    let Ok(raw) = std::fs::read_to_string(providers_path()) else {
        return (Vec::new(), String::new());
    };
    match serde_json::from_str::<ProvidersDoc>(&raw) {
        Ok(ProvidersDoc::List(list)) => (list, String::new()),
        Ok(ProvidersDoc::Wrapped { active_id, providers }) => (providers, active_id),
        Err(_) => (Vec::new(), String::new()),
    }
}

/// 规范化 Provider 列表：去空格、补 id、保证 id 唯一、去掉误粘贴的端点后缀。
pub fn normalize_providers(list: &mut Vec<Provider>) {
    let mut seen: HashSet<String> = HashSet::new();
    for (i, p) in list.iter_mut().enumerate() {
        p.name = p.name.trim().to_string();
        p.api_key = p.api_key.trim().to_string();
        p.model = p.model.trim().to_string();
        p.base_url = normalize_endpoint_addr(&p.base_url);
        let id = p.id.trim().to_string();
        let base = if id.is_empty() {
            format!("provider-{}", i + 1)
        } else {
            id
        };
        let mut candidate = base.clone();
        let mut n = 2;
        while seen.contains(&candidate) {
            candidate = format!("{base}-{n}");
            n += 1;
        }
        seen.insert(candidate.clone());
        p.id = candidate;
    }
}

/// 当前激活项：优先匹配 id，找不到则退回第一条。
fn active_provider_index(cfg: &BrainConfig) -> Option<usize> {
    cfg.providers
        .iter()
        .position(|p| p.id == cfg.active_provider_id)
        .or(if cfg.providers.is_empty() { None } else { Some(0) })
}

/// 把激活 Provider 的地址 / Key / 模型同步到顶层字段，
/// 让报错清洗、路由改写、辩论审查等旧调用点无需改动即可走同一个网关。
pub fn apply_active_provider(cfg: &mut BrainConfig) {
    let Some(idx) = active_provider_index(cfg) else { return };
    let (id, base, model, key) = {
        let p = &cfg.providers[idx];
        (
            p.id.clone(),
            normalize_endpoint_addr(&p.base_url),
            p.model.trim().to_string(),
            p.api_key.trim().to_string(),
        )
    };
    cfg.active_provider_id = id;
    if !base.is_empty() {
        cfg.base_url = base;
    }
    if !model.is_empty() {
        cfg.model = model;
    }
    cfg.api_key = key;
}

/// 读取配置；文件缺失/损坏时返回默认（关闭），不阻塞启动。
/// 额外自动修正：enabled=true 但没有 key 且不是本地免 Key 服务时，静默关掉。
pub fn load_config() -> BrainConfig {
    let mut cfg: BrainConfig = std::fs::read_to_string(config_path())
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    cfg.base_url = normalize_base_url(&cfg.base_url);
    if cfg.model.trim().is_empty() {
        cfg.model = DEFAULT_MODEL.to_string();
    }
    cfg.timeout_ms = cfg.timeout_ms.clamp(1000, 15000);
    normalize_fallback(&mut cfg.api_fallback);
    normalize_debate(&mut cfg.debate);

    // 多 Provider：providers.json 是唯一数据源；文件缺失时把旧顶层配置迁移成一条
    let (mut providers, file_active) = load_providers_doc();
    if providers.is_empty() && !cfg.providers.is_empty() {
        providers = cfg.providers.clone();
    }
    if providers.is_empty() && !cfg.base_url.trim().is_empty() {
        providers.push(Provider {
            id: "default".to_string(),
            name: "默认网关".to_string(),
            base_url: cfg.base_url.clone(),
            api_key: cfg.api_key.clone(),
            model: cfg.model.clone(),
        });
    }
    normalize_providers(&mut providers);
    cfg.providers = providers;
    if !file_active.trim().is_empty() {
        cfg.active_provider_id = file_active;
    }
    apply_active_provider(&mut cfg);

    // 没有 API Key 且网关不是本机免 Key 服务时，静默关闭副大脑 —— 避免每次报错刷屏
    // 免费池（free-pool）天生免 Key，不受此规则影响。
    if cfg.enabled && cfg.api_key.trim().is_empty() && !is_free_pool(&cfg) {
        let host = cfg.base_url.trim().trim_start_matches("http://").trim_start_matches("https://");
        let local = host.starts_with("127.0.0.1")
            || host.starts_with("localhost")
            || host.starts_with("0.0.0.0");
        if !local {
            cfg.enabled = false;
        }
    }
    cfg
}

/// 保存配置；地址必须带 http(s) 前缀，模型名不能为空。
pub fn save_config(mut cfg: BrainConfig) -> Result<BrainConfig, AppError> {
    // 旧客户端只传顶层字段时，升级成一条 Provider，保证前端列表始终可渲染
    if cfg.providers.is_empty() {
        cfg.providers.push(Provider {
            id: "default".to_string(),
            name: "默认网关".to_string(),
            base_url: normalize_endpoint_addr(&cfg.base_url),
            api_key: cfg.api_key.trim().to_string(),
            model: cfg.model.trim().to_string(),
        });
        cfg.active_provider_id = "default".to_string();
    }
    normalize_providers(&mut cfg.providers);
    // 顶层字段 = 激活 Provider（id 失效时回退第一条）
    apply_active_provider(&mut cfg);

    for p in &cfg.providers {
        let label = if p.name.is_empty() { p.id.clone() } else { p.name.clone() };
        // 免费池：无需 base_url / api_key，跳过该校验
        if p.id != FREE_POOL_MARKER {
            if !(p.base_url.starts_with("http://") || p.base_url.starts_with("https://")) {
                return Err(AppError::new(
                    "BRAIN_CONFIG_INVALID",
                    format!("Provider「{label}」的地址必须以 http:// 或 https:// 开头"),
                ));
            }
            if p.model.is_empty() {
                return Err(AppError::new(
                    "BRAIN_CONFIG_INVALID",
                    format!("Provider「{label}」的模型名称不能为空"),
                ));
            }
        }
    }
    cfg.base_url = normalize_base_url(&cfg.base_url);
    cfg.model = cfg.model.trim().to_string();
    if cfg.model.is_empty() {
        return Err(AppError::new("BRAIN_CONFIG_INVALID", "模型名称不能为空"));
    }
    cfg.timeout_ms = cfg.timeout_ms.clamp(1000, 15000);
    normalize_fallback(&mut cfg.api_fallback);
    normalize_debate(&mut cfg.debate);
    // 没有 API Key 且网关不是本机免 Key 服务时，静默关闭副大脑 —— 避免每次报错刷屏
    // 免费池（free-pool）天生免 Key，不受此规则影响。
    if cfg.enabled && cfg.api_key.trim().is_empty() && !is_free_pool(&cfg) {
        let host = cfg.base_url.trim().trim_start_matches("http://").trim_start_matches("https://");
        let local = host.starts_with("127.0.0.1")
            || host.starts_with("localhost")
            || host.starts_with("0.0.0.0");
        if !local {
            cfg.enabled = false;
        }
    }
    if cfg.api_fallback.enabled {
        if !(cfg.api_fallback.base_url.starts_with("http://")
            || cfg.api_fallback.base_url.starts_with("https://"))
        {
            return Err(AppError::new(
                "BRAIN_CONFIG_INVALID",
                "API 兜底地址必须以 http:// 或 https:// 开头",
            ));
        }
        if cfg.api_fallback.model.is_empty() {
            return Err(AppError::new(
                "BRAIN_CONFIG_INVALID",
                "API 兜底模型名称不能为空",
            ));
        }
    }

    // 1) providers.json：裸数组，便于用户手写与外部工具读取
    let ppath = providers_path();
    if let Some(dir) = ppath.parent() {
        std::fs::create_dir_all(dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    let pbody = serde_json::to_string_pretty(&cfg.providers)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(&ppath, pbody).map_err(|e| AppError::internal().with_detail(e.to_string()))?;

    // 2) brain.json：保留其余字段（providers 已移出，避免两份数据不同步）
    let path = config_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    }
    let mut value = serde_json::to_value(&cfg)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    if let Some(map) = value.as_object_mut() {
        map.remove("providers");
    }
    let body = serde_json::to_string_pretty(&value)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::write(&path, body).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    diag(&format!(
        "[brain] saved {} providers={} active={} base_url={} model={} keyLen={} fallback={:?}",
        path.display(),
        cfg.providers.len(),
        cfg.active_provider_id,
        cfg.base_url,
        cfg.model,
        cfg.api_key.len(),
        cfg.api_fallback.base_url
    ));
    Ok(cfg)
}

/// 去掉末尾斜杠与误粘贴的 `/chat/completions`，保证拼出唯一端点。
fn normalize_base_url(raw: &str) -> String {
    let mut s = raw.trim().trim_end_matches('/').to_string();
    if let Some(prefix) = s.strip_suffix("/chat/completions") {
        s = prefix.trim_end_matches('/').to_string();
    }
    if s.is_empty() {
        s = DEFAULT_BASE_URL.to_string();
    }
    s
}

/// 地址规范化：去掉尾部斜杠与误粘贴的 `/chat/completions`，允许为空。
/// 用于 Provider 与 API 兜底的地址（空值交给上层校验，不自动填默认）。
fn normalize_endpoint_addr(raw: &str) -> String {
    let mut s = raw.trim().trim_end_matches('/').to_string();
    if let Some(prefix) = s.strip_suffix("/chat/completions") {
        s = prefix.trim_end_matches('/').to_string();
    }
    s
}

/// API 兜底地址：同样去掉端点后缀，但允许为空（表示用户还没填写）。
fn normalize_fallback_addr(raw: &str) -> String {
    normalize_endpoint_addr(raw)
}

fn normalize_fallback(fb: &mut ApiFallback) {
    fb.base_url = normalize_fallback_addr(&fb.base_url);
    fb.model = fb.model.trim().to_string();
    fb.api_key = fb.api_key.trim().to_string();
    fb.timeout_ms = fb.timeout_ms.clamp(5_000, 180_000);
}

fn normalize_debate(db: &mut DebateConfig) {
    db.reviewer_model = db.reviewer_model.trim().to_string();
    db.max_rounds = db.max_rounds.clamp(1, 3);
}

/// 实际请求地址的决策顺序：
/// 1) 前端传参（用户当前表单值）优先；
/// 2) 传参为空时才读 brain.json 中保存的地址；
/// 3) 仍然为空才回退默认 `127.0.0.1:3000/v1`。
fn resolve_base(cfg: &BrainConfig) -> String {
    let raw = cfg.base_url.trim();
    if !raw.is_empty() {
        return normalize_base_url(raw);
    }
    let saved = load_config().base_url;
    let saved = saved.trim();
    if !saved.is_empty() {
        return normalize_base_url(saved);
    }
    DEFAULT_BASE_URL.to_string()
}

/// 当前激活的是否是「内置免费池」（免 Key · 免配置）。
/// 命中后 chat() 改走免费池降级链路，不读 base_url / api_key。
pub fn is_free_pool(cfg: &BrainConfig) -> bool {
    cfg.model.trim() == FREE_POOL_MARKER || cfg.active_provider_id.trim() == FREE_POOL_MARKER
}

/// 测试连通性前记录前端实际传入的参数，便于确认没有回退到默认地址。
pub fn diag_test_request(cfg: &BrainConfig) {
    diag(&format!(
        "[brain] test received base_url={:?} model={:?} keyLen={} timeout={}ms -> {}",
        cfg.base_url,
        cfg.model,
        cfg.api_key.len(),
        cfg.timeout_ms,
        format!("{}/chat/completions", resolve_base(cfg)),
    ));
}

/// 清洗结果：`used_brain=false` 表示走的是本地正则兜底，`note` 说明原因。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SquashOutcome {
    pub text: String,
    pub used_brain: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

const SQUASH_SYSTEM: &str = "你是 C++ 编译错误分析器。请从给定的 g++ / MinGW 编译输出中提炼最核心的错误原因。\
要求：1) 只保留 3-5 行；2) 每行写成 `文件:行号: 错误原因`；3) 删除重复行、无关警告与冗长模板信息；\
4) 不要输出解释、标题或代码块。";

/// 报错清洗：优先副大脑，未启用/超时/报错时回退本地正则压缩。
pub async fn squash_errors(raw: &str) -> SquashOutcome {
    squash_with_config(&load_config(), raw).await
}

async fn squash_with_config(cfg: &BrainConfig, raw: &str) -> SquashOutcome {
    let fallback = local_squash(raw);
    if !cfg.enabled {
        return SquashOutcome {
            text: fallback,
            used_brain: false,
            note: Some("副大脑未启用".to_string()),
        };
    }
    if raw.trim().is_empty() {
        return SquashOutcome {
            text: fallback,
            used_brain: false,
            note: None,
        };
    }

    // 连续 3 次失败 → 本次直接走本地正则，不再撞墙
    let streak = BRAIN_FAIL_STREAK.load(Ordering::Relaxed);
    if streak >= BRAIN_FAIL_FASTFALL {
        diag(&format!(
            "[brain] 连续失败 {streak} 次，快速回退本地清洗"
        ));
        return SquashOutcome {
            text: fallback,
            used_brain: false,
            note: Some(format!(
                "副大脑连续失败 {streak} 次，已自动切回本地正则清洗"
            )),
        };
    }

    let clipped = clip_chars(raw, MAX_INPUT_CHARS);
    let mut result = chat(cfg, SQUASH_SYSTEM, &clipped, 300).await;
    // 429 限流：后台静默退避 3 秒重试一次，绝不把红字抛给前端刷屏
    if let Err(e) = &result {
        if e.code == "BRAIN_RATE_LIMITED" {
            diag("[brain] 429 rate limited, backing off 3s then retrying once");
            tokio::time::sleep(Duration::from_millis(RATE_LIMIT_BACKOFF_MS)).await;
            result = chat(cfg, SQUASH_SYSTEM, &clipped, 300).await;
        }
    }
    match result {
        Ok(text) => {
            // 成功一次清零连续失败计数
            BRAIN_FAIL_STREAK.store(0, Ordering::Relaxed);
            SquashOutcome {
                text: limit_output(&text),
                used_brain: true,
                note: None,
            }
        }
        Err(e) => {
            // 失败 +1，达到阈值就快速回退
            let new_streak = BRAIN_FAIL_STREAK.fetch_add(1, Ordering::Relaxed) + 1;
            let note = if e.code == "BRAIN_RATE_LIMITED" {
                "[Brain] 限流，已使用本地清洗".to_string()
            } else {
                format!("{}，已回退本地正则清洗", e.message)
            };
            let extra = if new_streak >= BRAIN_FAIL_FASTFALL {
                format!("（连续失败 {new_streak} 次，后续请求将自动跳过副大脑）")
            } else {
                String::new()
            };
            SquashOutcome {
                text: fallback,
                used_brain: false,
                note: Some(format!("{note}{extra}")),
            }
        }
    }
}

// ---------- RPA 自愈：网页改版时让副脑 API 修复选择器 ----------

const HEAL_SYSTEM: &str = "你是 Web 前端专家。用户会给你一段网页的精简 DOM 树和一个失效的 CSS 选择器。\
请从 DOM 中找出最可能匹配目标元素的新 CSS 选择器（优先稳定特征：id、placeholder、aria-label、data-*、标签类型；\
避免使用容易变化的层级下标如 :nth-child）。\
只输出一行 JSON：{\"new_selector\": \"...\"}，不要输出解释、不要使用代码块。";

/// 自愈问答：把精简 DOM + 失效选择器发给副脑 API，解析返回的新选择器。
/// 必须走 API 通道（此时 RPA 网页已失效）；副脑未启用/未配置时返回 Err，前端提示手动干预。
pub async fn heal_selector(kind: &str, old_selector: &str, dom: &str) -> Result<String, AppError> {
    let cfg = load_config();
    if !cfg.enabled || cfg.base_url.trim().is_empty() {
        return Err(AppError::new(
            "BRAIN_DISABLED",
            "副脑 API 未配置，无法自愈：请在设置页填入网关地址与 Key",
        ));
    }
    let target = if kind == "input" {
        "聊天输入框（textarea / input / contenteditable 元素）"
    } else {
        "AI 回复消息容器（承载模型回复文本的列表项或气泡）"
    };
    let user = format!(
        "目标元素：{target}\n失效选择器：{}\n\n精简 DOM：\n{}",
        if old_selector.trim().is_empty() {
            "(未知)"
        } else {
            old_selector
        },
        clip_chars(dom, 5000)
    );
    let text = chat(&cfg, HEAL_SYSTEM, &user, 200).await?;
    parse_new_selector(&text)
}

/// 从副脑回复中提取 {"new_selector": "..."}；容错掉代码块围栏与前后解释文字。
fn parse_new_selector(text: &str) -> Result<String, AppError> {
    let start = text
        .find('{')
        .ok_or_else(|| AppError::new("HEAL_PARSE", "副脑未返回 JSON，自愈失败"))?;
    let end = text
        .rfind('}')
        .ok_or_else(|| AppError::new("HEAL_PARSE", "副脑返回的 JSON 不完整，自愈失败"))?;
    if end <= start {
        return Err(AppError::new("HEAL_PARSE", "副脑返回的 JSON 不完整，自愈失败"));
    }
    let v: serde_json::Value = serde_json::from_str(&text[start..=end])
        .map_err(|e| AppError::new("HEAL_PARSE", "副脑返回的 JSON 无法解析").with_detail(e.to_string()))?;
    let sel = v
        .get("new_selector")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::new("HEAL_PARSE", "副脑返回的 JSON 缺少 new_selector 字段"))?;
    if sel.len() > 300 || sel.contains('\n') || sel.contains('\r') {
        return Err(AppError::new("HEAL_PARSE", "副脑返回的选择器不合法（过长或含换行）"));
    }
    Ok(sel.to_string())
}

/// 内置免费池请求：Pollinations（首选）→ OVH（备选），两级降级。
/// 两级都失败时返回 Err，由调用方（squash_with_config）走本地正则兜底，绝不阻塞主流程。
async fn chat_free_pool(system: &str, user: &str, max_tokens: u32) -> Result<String, AppError> {
    // 同一个 CHAT_GATE 闸门：避免免费池被并发打爆
    let _permit = CHAT_GATE.acquire().await;

    let body = serde_json::json!({
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": user },
        ],
        "temperature": 0.1,
        "max_tokens": max_tokens,
        "stream": false,
    });

    // 首选 Pollinations
    match free_pool_once(FREE_POLL_URL, FREE_POLL_MODEL, &body).await {
        Ok(text) if !text.trim().is_empty() => {
            diag(&format!("[brain] free-pool Pollinations OK ({} chars)", text.len()));
            return Ok(text);
        }
        Ok(_) => diag("[brain] free-pool Pollinations 返回空内容，切 OVH"),
        Err(e) => diag(&format!("[brain] free-pool Pollinations 失败，切 OVH：{}", e.message)),
    }

    // 备选 OVH
    match free_pool_once(FREE_OVH_URL, FREE_OVH_MODEL, &body).await {
        Ok(text) if !text.trim().is_empty() => {
            diag(&format!("[brain] free-pool OVH OK ({} chars)", text.len()));
            return Ok(text);
        }
        Ok(_) => diag("[brain] free-pool OVH 返回空内容"),
        Err(e) => diag(&format!("[brain] free-pool OVH 失败：{}", e.message)),
    }

    // 两级都挂了：返回超时/不可用，调用方静默走本地正则
    Err(AppError::new(
        "BRAIN_FREE_POOL_DOWN",
        "[Brain] 免费池响应超时，已使用本地正则清洗",
    ))
}

/// 免费池单次请求：POST 到 OpenAI 兼容端点，解析 `choices[0].message.content`。
async fn free_pool_once(url: &str, model: &str, body: &serde_json::Value) -> Result<String, AppError> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(FREE_POOL_TIMEOUT_MS))
        .build()
        .map_err(|e| AppError::new("BRAIN_UNAVAILABLE", "免费池客户端初始化失败").with_detail(e.to_string()))?;

    let mut payload = body.clone();
    payload["model"] = serde_json::Value::String(model.to_string());

    let resp = client
        .post(url)
        .header("Content-Type", "application/json")
        .body(payload.to_string())
        .send()
        .await
        .map_err(|e| {
            let kind = if e.is_timeout() {
                "请求超时"
            } else if e.is_connect() {
                "无法建立连接"
            } else {
                "请求失败"
            };
            AppError::new("BRAIN_UNAVAILABLE", kind)
        })?;

    let status = resp.status();
    if status == 429 {
        return Err(AppError::new("BRAIN_RATE_LIMITED", "免费池限流 (429)"));
    }
    if !status.is_success() {
        return Err(AppError::new(
            "BRAIN_UNAVAILABLE",
            format!("免费池 HTTP {}", status.as_u16()),
        ));
    }

    let json: serde_json::Value = resp.json().await.map_err(|e| {
        AppError::new("BRAIN_UNAVAILABLE", "免费池响应解析失败").with_detail(e.to_string())
    })?;

    let text = json
        .get("choices")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("content"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    Ok(text)
}

/// 向 OpenAI 兼容网关发起一次 `chat/completions` 请求（非流式）。
///
/// 国内接口（智谱 / DeepSeek / 硅基流动等）默认直连：即使系统设置了 HTTP(S)_PROXY
/// 也不走代理，避免代理节点把请求带到错误出口导致「无响应」。
pub async fn chat(
    cfg: &BrainConfig,
    system: &str,
    user: &str,
    max_tokens: u32,
) -> Result<String, AppError> {
    // 内置免费池：免 Key · 免配置，优先 Pollinations，失败静默切 OVH，再失败返回 Err（调用方走本地正则兜底）
    if is_free_pool(cfg) {
        return chat_free_pool(system, user, max_tokens).await;
    }
    // 并发锁：排队等前一个请求完成，防止免费网关直接返回 429
    let _permit = CHAT_GATE.acquire().await;
    let endpoint = format!("{}/chat/completions", resolve_base(cfg));
    let host = host_of(&endpoint);
    let direct = is_direct_host(&host);
    let mut builder = reqwest::Client::builder().timeout(Duration::from_millis(cfg.timeout_ms));
    if direct {
        builder = builder.no_proxy();
    }
    let client = builder
        .build()
        .map_err(|e| AppError::new("BRAIN_UNAVAILABLE", "副大脑客户端初始化失败").with_detail(e.to_string()))?;

    diag(&format!(
        "[brain] POST {endpoint} host={host} direct={direct} timeout={}ms",
        cfg.timeout_ms
    ));

    let body = serde_json::json!({
        "model": cfg.model,
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": user },
        ],
        "temperature": 0.1,
        "max_tokens": max_tokens,
        "stream": false,
    });

    let key = cfg.api_key.trim();
    let mut req = client
        .post(&endpoint)
        .header("Content-Type", "application/json");
    if !key.is_empty() {
        req = req.header("Authorization", format!("Bearer {key}"));
    }
    let resp = req
        .body(body.to_string())
        .send()
        .await
        .map_err(|e| {
            let kind = if e.is_timeout() {
                "请求超时"
            } else if e.is_connect() {
                "无法建立连接"
            } else {
                "请求失败"
            };
            diag(&format!("[brain] POST {endpoint} -> {kind}: {e}"));
            // 本地网关连不上时给人话：大概率是服务没启动，而不是玄学网络问题
            let hint = if e.is_connect() && (host == "localhost" || host.starts_with("127.")) {
                "本地网关未启动。请在设置中切换为云端 API，或确保本地服务已运行。"
            } else {
                "提示：若本机开着 VPN/代理，请确认该域名可直连；国内接口已自动绕过系统代理。"
            };
            AppError::new("BRAIN_UNAVAILABLE", format!("{kind}（{endpoint}）")).with_detail(format!(
                "{e}\n目标地址：{endpoint}\n代理：{}\n{hint}",
                if direct { "已绕过（直连）" } else { "沿用系统环境变量" }
            ))
        })?;

    let status = resp.status();
    let raw = resp.text().await.map_err(|e| {
        AppError::new("BRAIN_UNAVAILABLE", format!("响应读取失败（{endpoint}）"))
            .with_detail(e.to_string())
    })?;
    diag(&format!(
        "[brain] POST {endpoint} -> HTTP {} ({} B)",
        status.as_u16(),
        raw.len()
    ));

    if !status.is_success() {
        diag(&format!(
            "[brain] HTTP {} body={}",
            status.as_u16(),
            clip_chars(&raw, 200)
        ));
        // 429 单独归类：上层（squash）会对它做退避重试与静默降级，而不是直接抛红字
        let code = if status.as_u16() == 429 {
            "BRAIN_RATE_LIMITED"
        } else {
            "BRAIN_HTTP_ERROR"
        };
        return Err(AppError::new(
            code,
            format!("网关返回 HTTP {}（{endpoint}）", status.as_u16()),
        )
        .with_detail(clip_chars(&raw, 300)));
    }

    let value: serde_json::Value = serde_json::from_str(&raw).map_err(|e| {
        AppError::new("BRAIN_BAD_RESPONSE", format!("返回的不是兼容 OpenAI 的 JSON（{endpoint}）"))
            .with_detail(format!("{e}\n{}", clip_chars(&raw, 300)))
    })?;
    let content = value["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_string();
    if content.is_empty() {
        return Err(AppError::new(
            "BRAIN_BAD_RESPONSE",
            format!("返回内容为空（{endpoint}），请检查模型名称"),
        )
        .with_detail(clip_chars(&raw, 300)));
    }
    Ok(content)
}

/// 从端点里取主机名（小写，去掉端口），用于判断是否直连。
fn host_of(url: &str) -> String {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    let host = authority.split(':').next().unwrap_or(authority);
    host.trim_matches(['[', ']']).to_lowercase()
}

/// 国内接口与本地网关直连，不受系统代理环境变量影响。
fn is_direct_host(host: &str) -> bool {
    const DIRECT_DOMAINS: &[&str] = &[
        "bigmodel.cn",
        "zhipuai.cn",
        "deepseek.com",
        "siliconflow.cn",
        "siliconflow.com",
        "aliyun.com",
        "aliyuncs.com",
        "moonshot.cn",
        "baidu.com",
        "bytedance.com",
        "volcengine.com",
        "xfyun.cn",
        "sensetime.com",
        "inscode.net",
        "volces.com",
    ];
    if host.is_empty() {
        return false;
    }
    if host == "localhost" || host == "::1" || host.starts_with("127.") {
        return true;
    }
    if host.ends_with(".cn") {
        return true;
    }
    DIRECT_DOMAINS
        .iter()
        .any(|d| host == *d || host.ends_with(&format!(".{d}")))
}

/// 请求诊断日志：GUI 进程没有可见 stderr，写入 `%APPDATA%/WebToExe/logs/brain.log`。
fn diag(line: &str) {
    use std::io::Write;
    let dir = crate::toolchain::manager::app_data_root().join("logs");
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("brain.log");
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = writeln!(f, "{line}");
    }
}

/// API 兜底生成的系统提示：约束与网页侧 CODE_CONSTRAINTS 保持一致。
const CODE_SYSTEM: &str = "你是 C++17 代码生成器。请根据用户需求输出一个完整、可直接用 g++ -std=c++17 编译的单文件程序。\
【环境铁律 - 最高优先级】本平台使用纯 MinGW-w64 编译，绝对禁止使用任何第三方图形库（如 Qt、EasyX、wxWidgets、ImGui、SFML、raylib 等）。禁止生成任何带有窗口、按钮、鼠标点击的 GUI 代码。所有程序必须是标准的纯控制台（Console）程序，仅使用 C++ 标准库 + <windows.h>。如果用户需求涉及图形界面，请统一使用 ASCII 字符或控制台字符画来模拟实现。\
要求：1) 只输出一个 ```cpp 代码块，不要输出其他语言代码块或多余解释；\
2) 代码需要输出中文时，在 main 第一行调用 SetConsoleOutputCP(65001); 并 #include <windows.h>；\
3) 不要用 std::wcout / std::wstring；\
4) 交互输入只用 std::cin，读取前先打印提示语，读到 EOF 时退出循环，不得空转刷屏。";

/// API 兜底生成结果：`code` 为已提取的单个 C++ 源文件。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiGenerateOutcome {
    pub ok: bool,
    pub code: String,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// 网页路由全部失败时，按用户保存的 API 兜底配置直接生成代码。
pub async fn generate_code(requirement: &str) -> Result<ApiGenerateOutcome, AppError> {
    let cfg = load_config();
    let fb = cfg.api_fallback.clone();
    if !fb.enabled {
        return Err(AppError::new("API_FALLBACK_DISABLED", "API 兜底未启用")
            .with_detail("请在设置页「副大脑 / 自动路由」中启用并保存 API 兜底配置"));
    }
    let base = normalize_fallback_addr(&fb.base_url);
    if !(base.starts_with("http://") || base.starts_with("https://")) {
        return Err(AppError::new(
            "BRAIN_CONFIG_INVALID",
            "API 兜底地址必须以 http:// 或 https:// 开头",
        ));
    }
    let model = fb.model.trim().to_string();
    if model.is_empty() {
        return Err(AppError::new("BRAIN_CONFIG_INVALID", "API 兜底模型名称不能为空"));
    }
    let req = requirement.trim();
    if req.is_empty() {
        return Err(AppError::new("API_FALLBACK_EMPTY", "需求为空，无法调用 API 兜底"));
    }

    let api_cfg = BrainConfig {
        enabled: true,
        engine: default_brain_engine(),
        base_url: base,
        model: model.clone(),
        api_key: fb.api_key,
        cross_review: false,
        timeout_ms: fb.timeout_ms.clamp(5_000, 180_000),
        api_fallback: ApiFallback::default(),
        debate: DebateConfig::default(),
        providers: Vec::new(),
        active_provider_id: String::new(),
    };
    let text = chat(&api_cfg, CODE_SYSTEM, req, 8000).await?;
    let code = extract_cpp(&text).ok_or_else(|| {
        AppError::new("API_FALLBACK_NO_CODE", "API 返回中没有找到 C++ 代码块")
            .with_detail(clip_chars(&text, 300))
    })?;
    Ok(ApiGenerateOutcome {
        ok: true,
        code,
        model,
        note: None,
    })
}

/// 从模型回复中提取最后一个 C++ 代码块；没有围栏时退到整段文本。
fn extract_cpp(text: &str) -> Option<String> {
    let mut blocks: Vec<(String, String)> = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("```") {
        let after = &rest[start + 3..];
        let Some(nl) = after.find('\n') else { break };
        let lang = after[..nl].trim().to_lowercase();
        let body = &after[nl + 1..];
        let Some(end) = body.find("```") else { break };
        blocks.push((lang, body[..end].trim().to_string()));
        rest = &body[end + 3..];
    }
    let is_cpp = |lang: &str, code: &str| {
        matches!(lang, "cpp" | "c++" | "cc" | "cxx" | "c" | "")
            || code.contains("#include")
            || code.contains("int main")
    };
    if let Some(code) = blocks
        .iter()
        .rev()
        .find(|b| !b.1.is_empty() && is_cpp(&b.0, &b.1))
        .map(|b| b.1.clone())
    {
        return Some(code);
    }
    let trimmed = text.trim();
    if trimmed.contains("#include") || trimmed.contains("int main") {
        return Some(trimmed.to_string());
    }
    None
}

/// 连通性测试结果：供设置页「测试连通性」按钮展示。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionOutcome {
    pub ok: bool,
    pub latency_ms: u64,
    pub message: String,
}

/// 发一个极简请求验证网关、模型名与 Key 是否可用，并返回往返延迟。
/// 返回文案里带上实际请求的完整端点，便于确认 UI 配置没有回退到默认地址。
pub async fn test_connection(cfg: &BrainConfig) -> ConnectionOutcome {
    let started = std::time::Instant::now();
    let endpoint = if is_free_pool(cfg) {
        "内置免费池（Pollinations → OVH 自动降级）".to_string()
    } else {
        format!("{}/chat/completions", resolve_base(cfg))
    };
    let result = chat(cfg, "你是连通性检测器，请只回复 OK。", "ping", 8).await;
    let latency_ms = started.elapsed().as_millis() as u64;
    match result {
        Ok(text) => ConnectionOutcome {
            ok: true,
            latency_ms,
            message: format!(
                "连接成功 · {endpoint} · 模型返回：{}",
                clip_chars(text.trim(), 40)
            ),
        },
        Err(e) => ConnectionOutcome {
            ok: false,
            latency_ms,
            message: e.message,
        },
    }
}

/// 拉取模型列表的结果：`ok=false` 时只作为提示，不阻断用户手动填写模型名。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsOutcome {
    pub ok: bool,
    pub models: Vec<String>,
    pub message: String,
    pub endpoint: String,
}

/// GET `{base_url}/models`：兼容 OpenAI 协议（`data[].id`）与 Ollama（`models[].name`）。
/// 404/405 视为「网关不支持该接口」，返回温和提示，由前端允许手动输入模型名。
pub async fn fetch_models(base_url: &str, api_key: &str) -> ModelsOutcome {
    // 免费池：无需 /models 探测，直接返回两级降级对应的模型名
    if base_url.trim().is_empty() || base_url.trim() == FREE_POOL_MARKER {
        return ModelsOutcome {
            ok: true,
            models: vec![FREE_POLL_MODEL.to_string(), FREE_OVH_MODEL.to_string()],
            message: "内置免费池：首选 openai-fast（Pollinations），失败自动降级 gpt-oss-20b（OVH）".to_string(),
            endpoint: "内置免费池".to_string(),
        };
    }
    let base = normalize_endpoint_addr(base_url);
    let endpoint = format!("{base}/models");
    let fail = |msg: &str| ModelsOutcome {
        ok: false,
        models: Vec::new(),
        message: msg.to_string(),
        endpoint: endpoint.clone(),
    };
    if !(base.starts_with("http://") || base.starts_with("https://")) {
        return fail("网关地址必须以 http:// 或 https:// 开头");
    }

    let host = host_of(&endpoint);
    let direct = is_direct_host(&host);
    let mut builder = reqwest::Client::builder().timeout(Duration::from_secs(10));
    if direct {
        builder = builder.no_proxy();
    }
    let client = match builder.build() {
        Ok(c) => c,
        Err(e) => return fail(&format!("客户端初始化失败：{e}")),
    };
    let mut req = client.get(&endpoint).header("Accept", "application/json");
    let key = api_key.trim();
    if !key.is_empty() {
        req = req.header("Authorization", format!("Bearer {key}"));
    }
    let resp = match req.send().await {
        Ok(r) => r,
        Err(e) => {
            diag(&format!("[brain] GET {endpoint} -> {e}"));
            let hint = if e.is_connect() && (host == "localhost" || host.starts_with("127.")) {
                "本地网关未启动，请确认服务已运行"
            } else {
                "请检查网关地址与网络连接"
            };
            return fail(&format!("请求失败（{hint}）"));
        }
    };
    let status = resp.status();
    let raw = match resp.text().await {
        Ok(t) => t,
        Err(e) => return fail(&format!("响应读取失败：{e}")),
    };
    diag(&format!(
        "[brain] GET {endpoint} -> HTTP {} ({} B)",
        status.as_u16(),
        raw.len()
    ));

    // 兼容性降级：不支持 /models 的网关不报错，前端静默允许手动填写
    if status.as_u16() == 404 || status.as_u16() == 405 {
        return fail("该网关未提供 /models 接口，请手动填写模型名");
    }
    if status.as_u16() == 401 || status.as_u16() == 403 {
        return fail("鉴权失败，请检查 API Key");
    }
    if !status.is_success() {
        return fail(&format!("网关返回 HTTP {}", status.as_u16()));
    }
    let models = parse_models(&raw);
    if models.is_empty() {
        return fail("接口返回成功，但未解析到模型名，请手动填写");
    }
    ModelsOutcome {
        ok: true,
        message: format!("已获取 {} 个模型", models.len()),
        models,
        endpoint,
    }
}

/// 解析模型列表：支持 OpenAI（`data[].id`）、Ollama（`models[].name`）、
/// `data` 为字符串数组以及裸数组；去重并保持原始顺序。
pub fn parse_models(raw: &str) -> Vec<String> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    let items = value
        .get("data")
        .and_then(|v| v.as_array())
        .or_else(|| value.get("models").and_then(|v| v.as_array()))
        .or_else(|| value.as_array());
    let Some(items) = items else { return Vec::new() };

    let mut out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for item in items {
        let name = match item {
            serde_json::Value::String(s) => s.trim().to_string(),
            serde_json::Value::Object(o) => o
                .get("id")
                .or_else(|| o.get("name"))
                .or_else(|| o.get("model"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string(),
            _ => String::new(),
        };
        if name.is_empty() || !seen.insert(name.clone()) {
            continue;
        }
        out.push(name);
        if out.len() >= 500 {
            break;
        }
    }
    out
}

/// 路由可选的站点（按 id 过滤 adapters.json；扩展只需改这一行）。
/// 路由候选站点顺序：冷启动时 DeepSeek 为主力，
/// 其余站点按列表顺序作为备用池；当战绩库有数据时按胜率/延迟动态排序覆盖。
pub const ROUTE_TARGET_IDS: &[&str] = &[
    "deepseek", // 主力
    "doubao",   // 备用
    "tongyi",   // 备用
];

const ROUTE_MAX_TOKENS: u32 = 800;

use crate::model_stats::RankEntry;

/// 路由结果：`used_brain=false` 表示 Prompt 未经过副大脑改写，但 target 仍按战绩库选择。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteOutcome {
    pub target: String,
    pub prompt: String,
    pub used_brain: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// 按得分顺延的备选站点：首选发送失败 / 10 秒无响应时自动降级。
    pub alternatives: Vec<String>,
    pub rating: f64,
    pub win_rate: f64,
    pub avg_latency_ms: f64,
}

/// 自动路由：战力优先，但用户明确点名站点或选择语音模式时定向到对应站点。
/// 战绩库为空时按传入顺序兜底，永不抛错。
pub async fn route_prompt(
    raw: &str,
    allowed: &[(String, String, String)],
    ranked: &[RankEntry],
) -> RouteOutcome {
    let fallback = local_route(raw, allowed);
    let requirement = raw.trim();
    let top = ranked.first();
    // 明确点名 / 语音模式 > 战绩评分：豆包语音优先，DeepSeek 代码优先
    let explicit = explicit_target(requirement, allowed);
    let target = explicit
        .clone()
        .or_else(|| top.map(|e| e.id.clone()))
        .unwrap_or_else(|| fallback.0.clone());
    let base = RouteOutcome {
        target: target.clone(),
        prompt: requirement.to_string(),
        used_brain: false,
        note: None,
        alternatives: ranked
            .iter()
            .map(|e| e.id.clone())
            .filter(|id| id != &target)
            .take(3)
            .collect(),
        rating: ranked
            .iter()
            .find(|e| e.id == target)
            .map(|e| e.rating)
            .unwrap_or(0.5),
        win_rate: ranked
            .iter()
            .find(|e| e.id == target)
            .map(|e| e.win_rate)
            .unwrap_or(0.5),
        avg_latency_ms: ranked
            .iter()
            .find(|e| e.id == target)
            .map(|e| e.avg_latency_ms)
            .unwrap_or(0.0),
    };

    let cfg = load_config();
    if !cfg.enabled || requirement.is_empty() {
        return RouteOutcome {
            note: Some("副大脑未启用".to_string()),
            ..base
        };
    }

    match chat(&cfg, &route_system(allowed, &target), requirement, ROUTE_MAX_TOKENS).await {
        Ok(text) => match parse_route(&text, allowed) {
            // Prompt 采用副大脑改写结果，但 target 仍以战绩库为准
            Some((_, prompt)) => RouteOutcome {
                prompt,
                used_brain: true,
                ..base
            },
            None => RouteOutcome {
                note: Some("副大脑返回格式不符合要求".to_string()),
                ..base
            },
        },
        Err(e) => RouteOutcome {
            note: Some(e.message),
            ..base
        },
    }
}

fn route_system(allowed: &[(String, String, String)], target: &str) -> String {
    let list = allowed
        .iter()
        .map(|(id, name, desc)| format!("- {id}（{name}）：{desc}"))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "你是多智能体调度员。调度器已按历史战绩选定站点 `{target}`，请把用户需求改写为最适合该站点的高质量中文 Prompt。\n\
         站点：\n{list}\n\
         规则：1) target 必须原样输出 `{target}`；2) prompt 必须保留用户全部功能要求，可补充必要约束\
         （单文件 C++17，中文输出需设置 UTF-8 代码页，避免清屏闪烁）；3) 只输出一个 JSON 对象，\
         格式为 {{\"target\":\"{target}\",\"prompt\":\"改写后的完整需求\"}}，不要输出解释、代码块或多余文字。"
    )
}

/// 从副大脑回复里解析路由 JSON（容忍 ```json 围栏与前后说明文字）。
fn parse_route(
    content: &str,
    allowed: &[(String, String, String)],
) -> Option<(String, String)> {
    #[derive(Deserialize)]
    struct Reply {
        target: String,
        #[serde(default)]
        prompt: String,
    }

    let start = content.find('{')?;
    let end = content.rfind('}')?;
    if end <= start {
        return None;
    }
    let reply: Reply = serde_json::from_str(&content[start..=end]).ok()?;
    let target = allowed
        .iter()
        .find(|(id, _, _)| id.eq_ignore_ascii_case(reply.target.trim()))?
        .0
        .clone();
    let prompt = reply.prompt.trim().to_string();
    if prompt.is_empty() {
        return None;
    }
    Some((target, prompt))
}

/// 用户明确点名站点或选择语音模式时的定向规则：
/// - 「豆包 / doubao / 语音 / 麦克风 / voice」→ 语音首选站点（doubao）
/// - 「深度求索 / deepseek」→ deepseek；「千问 / 通义 / qwen」→ tongyi
fn explicit_target(raw: &str, allowed: &[(String, String, String)]) -> Option<String> {
    const VOICE_WORDS: &[&str] = &["语音", "麦克风", "口述", "说话", "voice", "mic"];
    const DOUBAO_WORDS: &[&str] = &["豆包", "doubao"];
    const DEEPSEEK_WORDS: &[&str] = &["深度求索", "deepseek"];
    const TONGYI_WORDS: &[&str] = &["千问", "通义", "qwen"];

    let lower = raw.to_lowercase();
    let pick = |id: &str| {
        allowed
            .iter()
            .find(|(s, _, _)| s.eq_ignore_ascii_case(id))
            .map(|(s, _, _)| s.clone())
    };
    if DOUBAO_WORDS.iter().any(|k| lower.contains(*k))
        || VOICE_WORDS.iter().any(|k| lower.contains(*k))
    {
        return pick("doubao");
    }
    if DEEPSEEK_WORDS.iter().any(|k| lower.contains(*k)) {
        return pick("deepseek");
    }
    if TONGYI_WORDS.iter().any(|k| lower.contains(*k)) {
        return pick("tongyi");
    }
    None
}

/// 本地兜底路由：明确点名/语音优先；否则 UI 类需求给通义千问，C++ / 算法类给 DeepSeek。
fn local_route(raw: &str, allowed: &[(String, String, String)]) -> (String, String) {
    const UI_WORDS: &[&str] = &[
        "前端", "界面", "网页", "页面", "html", "css", "javascript", "js", "交互", "动画",
        "样式", "布局", "原型", "设计稿", "长文", "文档", "报告",
    ];
    const ALGO_WORDS: &[&str] = &[
        "c++", "cpp", "算法", "控制台", "命令行", "游戏", "数据结构", "排序", "编译", "exe",
        "贪吃蛇", "五子棋", "井字棋", "扫雷", "计算器",
    ];

    if let Some(id) = explicit_target(raw, allowed) {
        return (id, raw.trim().to_string());
    }

    let lower = raw.to_lowercase();
    let ui = UI_WORDS.iter().filter(|k| lower.contains(*k)).count();
    let algo = ALGO_WORDS.iter().filter(|k| lower.contains(*k)).count();

    let preferred = if ui > algo { "tongyi" } else { "deepseek" };
    let target = allowed
        .iter()
        .find(|(id, _, _)| id.eq_ignore_ascii_case(preferred))
        .or_else(|| allowed.first())
        .map(|(id, _, _)| id.clone())
        .unwrap_or_else(|| preferred.to_string());
    (target, raw.trim().to_string())
}

/// Project RAG 文件选择结果：`used_brain=false` 时前端走本地启发式兜底。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectFilesOutcome {
    pub files: Vec<String>,
    pub used_brain: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// 让副大脑根据「目录树 + 签名」从候选文件里挑出与本需求相关的文件。
/// 永不抛错：副大脑未启用 / 不可用 / 返回格式不对时返回空列表，由前端降级。
pub async fn select_project_files(
    requirement: &str,
    tree: &str,
    candidates: &[String],
) -> SelectFilesOutcome {
    let empty = |note: &str| SelectFilesOutcome {
        files: Vec::new(),
        used_brain: false,
        note: Some(note.to_string()),
    };
    let cfg = load_config();
    if !cfg.enabled {
        return empty("副大脑未启用");
    }
    if requirement.trim().is_empty() || candidates.is_empty() {
        return empty("需求或候选文件为空");
    }
    let system = "你是代码库导航员。根据用户需求和项目结构（文件路径 + 函数/类签名），\
        选出为了实现该需求【需要读取并可能被修改】的文件。\n\
        规则：1) 只输出一个 JSON 数组，元素为文件相对路径（必须原样取自给定列表），\
        如 [\"src/main.cpp\",\"src/game.h\"]；2) 不要输出解释、代码块或多余文字；\
        3) 拿不准的文件不要选，入口 main.cpp 通常需要；4) 最多选 8 个文件。";
    let user = format!("【项目结构】\n{tree}\n\n【用户需求】{requirement}");
    let text = match chat(&cfg, system, &user, 600).await {
        Ok(t) => t,
        Err(e) => return empty(&e.message),
    };
    let Some(start) = text.find('[') else {
        return empty("副大脑返回中没有 JSON 数组");
    };
    let Some(end) = text.rfind(']') else {
        return empty("副大脑返回中没有 JSON 数组");
    };
    if end <= start {
        return empty("副大脑返回格式不符合要求");
    }
    let picked: Vec<String> = serde_json::from_str::<Vec<String>>(&text[start..=end])
        .map(|v| {
            v.into_iter()
                .map(|p| p.trim().replace('\\', "/").trim_start_matches("./").to_string())
                .filter(|p| candidates.iter().any(|c| c == p))
                .collect()
        })
        .unwrap_or_default();
    if picked.is_empty() {
        return empty("副大脑未选出有效文件");
    }
    SelectFilesOutcome {
        files: picked,
        used_brain: true,
        note: None,
    }
}

/// AI 自动测试用例（模块三）：input 通过 stdin 喂给程序，expected_output 与 stdout 比对。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestCase {
    pub input: String,
    pub expected_output: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestCasesOutcome {
    pub cases: Vec<TestCase>,
    pub used_brain: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// 让副大脑根据源码生成黑盒测试用例（JSON）。
/// 永不抛错：未启用 / 不可用 / 格式不对时返回空列表，前端跳过逻辑测试。
pub async fn generate_test_cases(code: &str, language: &str) -> TestCasesOutcome {
    let empty = |note: &str| TestCasesOutcome {
        cases: Vec::new(),
        used_brain: false,
        note: Some(note.to_string()),
    };
    let cfg = load_config();
    if !cfg.enabled {
        return empty("副大脑未启用");
    }
    if code.trim().is_empty() {
        return empty("源码为空");
    }

    let lang = if language.eq_ignore_ascii_case("python") {
        "Python"
    } else {
        "C++"
    };
    let system = format!(
        "你是软件测试工程师。阅读这段 {lang} 程序源码，设计 3~5 组可通过 stdin/stdout 自动执行的测试用例。\n\
         只输出一个 JSON 对象，格式：{{\"cases\":[{{\"input\":\"1 2\\n\",\"expected_output\":\"3\"}}]}}\n\
         规则：1) input 必须严格按程序实际的输入顺序提供（每行一个输入，多个值按程序读取方式用空格或换行）；\n\
         2) expected_output 只写判定结果的关键行（数字/字符串），不要包含提示语、不要多余空行；\n\
         3) 如果程序是交互菜单、需要文件/网络、或无法通过一次输入结束，返回 {{\"cases\":[]}}；\n\
         4) 不要输出代码块标记或任何解释文字。"
    );
    let user = format!("【源码】\n{}", squeeze_code(code));
    let text = match chat(&cfg, &system, &user, 700).await {
        Ok(t) => t,
        Err(e) => return empty(&e.message),
    };

    // 从回复里截取最外层 JSON 对象
    let Some(start) = text.find('{') else {
        return empty("副大脑返回中没有 JSON");
    };
    let Some(end) = text.rfind('}') else {
        return empty("副大脑返回中没有 JSON");
    };
    if end <= start {
        return empty("副大脑返回格式不符合要求");
    }
    let value: serde_json::Value = match serde_json::from_str(&text[start..=end]) {
        Ok(v) => v,
        Err(_) => return empty("副大脑返回的 JSON 无法解析"),
    };
    let raw = value
        .get("cases")
        .and_then(|c| c.as_array())
        .cloned()
        .unwrap_or_default();
    let mut cases: Vec<TestCase> = Vec::new();
    for item in raw.into_iter().take(5) {
        let input = item
            .get("input")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let expected = item
            .get("expected_output")
            .or_else(|| item.get("expectedOutput"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if input.len() > 500 || expected.len() > 500 || expected.is_empty() {
            continue;
        }
        cases.push(TestCase {
            input,
            expected_output: expected,
        });
    }
    if cases.is_empty() {
        return TestCasesOutcome {
            cases,
            used_brain: true,
            note: Some("副大脑未给出可自动化执行的用例".to_string()),
        };
    }
    TestCasesOutcome {
        cases,
        used_brain: true,
        note: None,
    }
}

/// 审查员（多智体辩论）回传结果：`used_brain=false` 时前端直接走普通重试。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewOutcome {
    pub advice: String,
    pub used_brain: bool,
    /// 实际使用的审查员模型名（便于日志展示）
    pub reviewer: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// 把过长源码压成「头 + 尾」，保留错误所在区域。
fn squeeze_code(code: &str) -> String {
    const HEAD: usize = 6_000;
    const TAIL: usize = 16_000;
    if code.chars().count() <= HEAD + TAIL {
        return code.to_string();
    }
    let head: String = code.chars().take(HEAD).collect();
    let tail: String = code
        .chars()
        .rev()
        .take(TAIL)
        .collect::<Vec<char>>()
        .into_iter()
        .rev()
        .collect();
    format!("{head}\n\n/* …（中间部分已省略）… */\n\n{tail}")
}

/// 多智体辩论第一步：把「报错 + 当前代码」交给审查员，拿回可落地的修改建议。
/// 永不抛错：未启用 / 网关不可用时返回 used_brain=false，由前端降级为普通重试。
pub async fn review_code(code: &str, error: &str) -> ReviewOutcome {
    let mut cfg = load_config();
    let reviewer = if cfg.debate.reviewer_model.trim().is_empty() {
        cfg.model.clone()
    } else {
        cfg.debate.reviewer_model.clone()
    };
    let fail = |note: &str, reviewer: &str| ReviewOutcome {
        advice: String::new(),
        used_brain: false,
        reviewer: reviewer.to_string(),
        note: Some(note.to_string()),
    };
    // 辩论开关由前端控制（设置页默认值 + 中栏 ⚔️ 开关），后端只要求副大脑网关可用
    if !cfg.enabled {
        return fail("副大脑未启用", &reviewer);
    }
    if code.trim().is_empty() || error.trim().is_empty() {
        return fail("代码或报错为空", &reviewer);
    }

    // 审查需要读完整代码，单次留 20 秒以上（普通清洗只有 5~15 秒）
    cfg.timeout_ms = cfg.timeout_ms.max(20_000);
    cfg.model = reviewer.clone();

    let system = "你是一位极其严格的资深 C++ 代码审查员，专门审查在 Windows MinGW-w64 (g++ 13.2.0) \
        下编译失败的 C++17 程序。\n\
        请只输出一份精炼的审查意见，格式如下：\n\
        1. 【根因】一句话指出最可能的出错原因（必须引用报错里的关键行）；\n\
        2. 【修改点】分条列出具体要改的代码位置与改法（最多 3 条）；\n\
        3. 【注意】如果报错源于头文件缺失 / 使用了 MSVC 专有语法 / 使用了 Qt 等第三方库，必须明确指出。\n\
        要求：不要输出完整代码，不要重复报错原文，总字数不超过 400 字。";
    let user = format!(
        "【编译器报错】\n{}\n\n【当前完整代码】\n```cpp\n{}\n```",
        clip_chars(error.trim(), 3_000),
        squeeze_code(code)
    );

    match chat(&cfg, system, &user, 1_200).await {
        Ok(text) => {
            let advice = text.trim().trim_matches('`').trim().to_string();
            if advice.is_empty() {
                return fail("审查员返回为空", &reviewer);
            }
            ReviewOutcome {
                advice: clip_chars(&advice, 2_000),
                used_brain: true,
                reviewer,
                note: None,
            }
        }
        Err(e) => fail(&e.message, &reviewer),
    }
}

/// 本地兜底：优先保留 error/fatal error/undefined reference 行，去重并截断。
pub fn local_squash(raw: &str) -> String {
    let mut seen: HashSet<String> = HashSet::new();
    let mut picked: Vec<String> = Vec::new();

    for line in raw.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let lower = t.to_ascii_lowercase();
        if lower.contains("error:") || lower.contains("fatal error") || lower.contains("undefined reference") {
            let line = shorten(t);
            if seen.insert(line.clone()) {
                picked.push(line);
            }
            if picked.len() >= 5 {
                break;
            }
        }
    }

    if picked.is_empty() {
        for line in raw.lines().rev() {
            let t = line.trim();
            if t.is_empty() {
                continue;
            }
            let line = shorten(t);
            if seen.insert(line.clone()) {
                picked.push(line);
            }
            if picked.len() >= 5 {
                break;
            }
        }
        picked.reverse();
    }

    if picked.is_empty() {
        return "（编译器未输出可读的错误信息）".to_string();
    }
    clip_chars(&picked.join("\n"), 800)
}

/// 把 `D:\very\long\path\main.cpp:12:5: error: ...` 压成 `main.cpp:12:5: error: ...`。
fn shorten(line: &str) -> String {
    let t = line.trim();
    let marker = t.find(": error:").or_else(|| t.find(": fatal error:"));
    if let Some(idx) = marker {
        let head = &t[..idx];
        if let Some(sep) = head.rfind(['\\', '/']) {
            return format!("{}{}", &head[sep + 1..], &t[idx..]);
        }
    }
    clip_chars(t, 200)
}

fn limit_output(text: &str) -> String {
    let mut lines: Vec<String> = text
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    lines.truncate(MAX_OUTPUT_LINES);
    clip_chars(&lines.join("\n"), MAX_OUTPUT_CHARS)
}

fn clip_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max).collect();
        out.push('…');
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 极简报错清洗场景：长路径压短、重复行去重、只留核心 error 行。
    #[test]
    fn local_squash_keeps_core_error_lines() {
        let raw = "D:\\very\\long\\path\\main.cpp:12:5: error: 'x' was not declared in this scope\n\
                   D:\\very\\long\\path\\main.cpp:12:5: error: 'x' was not declared in this scope\n\
                   g++.exe: error: 1 error(s) generated\n";
        let out = local_squash(raw);
        assert!(out.contains("main.cpp:12:5: error:"), "out = {out}");
        assert_eq!(out.lines().count(), 2, "out = {out}");
    }

    /// 粘贴完整端点时也要能拼出唯一 `/chat/completions`。
    #[test]
    fn normalize_base_url_strips_endpoint() {
        assert_eq!(
            normalize_base_url(" http://127.0.0.1:3000/v1/chat/completions/ "),
            "http://127.0.0.1:3000/v1"
        );
    }

    /// 未启用副大脑时不发请求，直接返回本地清洗结果。
    #[tokio::test]
    async fn squash_errors_without_brain_uses_local_fallback() {
        let outcome =
            squash_with_config(&BrainConfig::default(), "main.cpp:3:1: error: expected ';'\n").await;
        assert!(!outcome.used_brain);
        assert!(outcome.text.contains("error:"));
        assert_eq!(outcome.note.as_deref(), Some("副大脑未启用"));
    }

    /// 旧版 brain.json 没有 debate 字段时仍能反序列化（向后兼容，默认关闭）
    #[test]
    fn brain_config_without_debate_uses_defaults() {
        let raw = r#"{"enabled":true,"baseUrl":"http://127.0.0.1:3000/v1","model":"deepseek-chat","apiKey":"","crossReview":false,"timeoutMs":5000}"#;
        let cfg: BrainConfig = serde_json::from_str(raw).unwrap();
        assert!(!cfg.debate.enabled);
        assert_eq!(cfg.debate.max_rounds, 2);
        assert!(cfg.debate.reviewer_model.is_empty());
    }

    /// 辩论轮数越界时夹到 1~3，审查员模型名去空格
    #[test]
    fn debate_config_is_normalized() {
        let mut db = DebateConfig {
            enabled: true,
            reviewer_model: "  kimi  ".to_string(),
            max_rounds: 9,
        };
        normalize_debate(&mut db);
        assert_eq!(db.max_rounds, 3);
        assert_eq!(db.reviewer_model, "kimi");
    }

    fn allowed() -> Vec<(String, String, String)> {
        vec![
            ("deepseek".to_string(), "DeepSeek".to_string(), "C++ / 算法".to_string()),
            ("tongyi".to_string(), "通义千问".to_string(), "前端 / 界面原型".to_string()),
        ]
    }

    /// 副大脑不可用时：前端 UI 需求给通义千问，C++ / 算法需求给 DeepSeek。
    #[test]
    fn local_route_picks_site_by_keywords() {
        let list = allowed();
        let ui = local_route("帮我做一个登录页面，带 CSS 动画", &list);
        assert_eq!(ui.0, "tongyi");
        assert_eq!(ui.1, "帮我做一个登录页面，带 CSS 动画");

        let algo = local_route("写个 C++ 控制台五子棋", &list);
        assert_eq!(algo.0, "deepseek");
    }

    /// 语音模式 / 明确点名豆包时优先路由到豆包，未点名时保持既有规则。
    #[test]
    fn voice_or_explicit_doubao_wins_routing() {
        let list = vec![
            ("deepseek".to_string(), "DeepSeek".to_string(), "C++ / 算法".to_string()),
            (
                "doubao".to_string(),
                "豆包".to_string(),
                "语音交互（强项：语音交互、快速响应）".to_string(),
            ),
            ("tongyi".to_string(), "通义千问".to_string(), "前端 / 界面原型".to_string()),
        ];
        assert_eq!(local_route("用语音说：写个 C++ 贪吃蛇", &list).0, "doubao");
        assert_eq!(local_route("让豆包帮我写个贪吃蛇", &list).0, "doubao");
        assert_eq!(explicit_target("写个 C++ 控制台贪吃蛇", &list), None);
        assert_eq!(explicit_target("用千问做个登录页", &list).as_deref(), Some("tongyi"));
        assert_eq!(
            explicit_target("还是用 deepseek 来修一下", &list).as_deref(),
            Some("deepseek")
        );
    }

    /// 解析副大脑回复：容忍 ```json 围栏与 target 大小写差异。
    #[test]
    fn parse_route_accepts_fenced_json() {
        let content = "```json\n{\"target\":\"Tongyi\",\"prompt\":\"做一个登录页\"}\n```";
        let parsed = parse_route(content, &allowed()).expect("应能解析路由 JSON");
        assert_eq!(parsed.0, "tongyi");
        assert_eq!(parsed.1, "做一个登录页");
    }

    /// target 不在白名单 / prompt 为空时判定为无效，触发本地兜底。
    #[test]
    fn parse_route_rejects_invalid() {
        let list = allowed();
        assert!(parse_route("{\"target\":\"kimi\",\"prompt\":\"x\"}", &list).is_none());
        assert!(parse_route("{\"target\":\"deepseek\",\"prompt\":\"  \"}", &list).is_none());
    }

    /// API 兜底默认关闭，且地址允许为空（未配置时不影响主流程）。
    #[test]
    fn api_fallback_defaults_are_off() {
        let fb = ApiFallback::default();
        assert!(!fb.enabled);
        assert!(fb.base_url.is_empty());
        assert_eq!(fb.timeout_ms, 60_000);
    }

    /// 不同写法的 base_url 都必须拼出同一个端点，且不出现双斜杠。
    #[test]
    fn endpoint_join_has_no_double_slash() {
        for raw in [
            "https://open.bigmodel.cn/api/paas/v4",
            "https://open.bigmodel.cn/api/paas/v4/",
            "https://open.bigmodel.cn/api/paas/v4/chat/completions/",
        ] {
            let endpoint = format!("{}/chat/completions", normalize_base_url(raw));
            assert_eq!(endpoint, "https://open.bigmodel.cn/api/paas/v4/chat/completions");
            assert!(!endpoint["https://".len()..].contains("//"), "endpoint = {endpoint}");
        }
    }

    /// 前端传参优先：即使 brain.json 存了别的地址，也只用当前表单值。
    #[test]
    fn resolve_base_prefers_passed_value() {
        let mut cfg = BrainConfig::default();
        cfg.base_url = "https://open.bigmodel.cn/api/paas/v4/".to_string();
        assert_eq!(resolve_base(&cfg), "https://open.bigmodel.cn/api/paas/v4");
    }

    /// 国内与本地地址直连（绕过系统代理），海外地址保持默认代理策略。
    #[test]
    fn domestic_hosts_go_direct() {
        assert_eq!(host_of("https://open.bigmodel.cn/api/paas/v4"), "open.bigmodel.cn");
        assert!(is_direct_host("open.bigmodel.cn"));
        assert!(is_direct_host("chat.deepseek.com"));
        assert!(is_direct_host("127.0.0.1"));
        assert!(is_direct_host("localhost"));
        assert!(!is_direct_host("api.openai.com"));
        assert!(!is_direct_host(""));
    }

    /// 兜底生成只取最后一个 C++ 围栏块，忽略无关的其它语言块。
    #[test]
    fn extract_cpp_prefers_last_fenced_block() {
        let text = "先说明一下：\n```python\nprint('hi')\n```\n然后代码：\n```cpp\n#include <iostream>\nint main(){return 0;}\n```\n完成。";
        let code = extract_cpp(text).expect("应能提取 cpp 代码块");
        assert!(code.contains("int main"));
        assert!(!code.contains("print"));
    }

    /// 没有围栏时退到整段文本（只要看起来像 C++）。
    #[test]
    fn extract_cpp_accepts_plain_code() {
        let text = "  #include <iostream>\nint main(){return 0;}  ";
        assert_eq!(
            extract_cpp(text).as_deref(),
            Some("#include <iostream>\nint main(){return 0;}")
        );
        assert!(extract_cpp("抱歉，我无法完成这个请求。").is_none());
    }

    /// 自愈解析：容忍代码块围栏和前后解释文字，只认 new_selector 字段。
    #[test]
    fn parse_new_selector_accepts_fenced_json() {
        let raw = "分析完毕：\n```json\n{\"new_selector\": \"textarea.chat-input\"}\n```\n希望对你有帮助。";
        assert_eq!(
            parse_new_selector(raw).unwrap(),
            "textarea.chat-input"
        );
        // 纯 JSON 也能解析
        assert_eq!(
            parse_new_selector("{\"new_selector\":\"div[contenteditable=true]\"}").unwrap(),
            "div[contenteditable=true]"
        );
    }

    /// 自愈解析：缺字段、非 JSON、选择器含换行都要拒绝（防注入脚本）。
    #[test]
    fn parse_new_selector_rejects_invalid() {
        assert!(parse_new_selector("没有找到合适的选择器").is_err());
        assert!(parse_new_selector("{\"selector\":\"textarea\"}").is_err());
        assert!(parse_new_selector("{\"new_selector\":\"\"}").is_err());
        assert!(parse_new_selector("{\"new_selector\":\"a\nb\"}").is_err());
    }

    /// 旧版 brain.json 没有 engine 字段时默认 rpa（向后兼容）。
    #[test]
    fn brain_config_without_engine_defaults_rpa() {
        let raw = r#"{"enabled":true,"baseUrl":"http://127.0.0.1:3000/v1","model":"deepseek-chat"}"#;
        let cfg: BrainConfig = serde_json::from_str(raw).unwrap();
        assert_eq!(cfg.engine, "rpa");
    }

    /// 旧版 brain.json 没有 providers 字段时仍能解析（列表为空，等待迁移）。
    #[test]
    fn brain_config_without_providers_uses_defaults() {
        let raw = r#"{"enabled":true,"baseUrl":"http://127.0.0.1:3000/v1","model":"deepseek-chat"}"#;
        let cfg: BrainConfig = serde_json::from_str(raw).unwrap();
        assert!(cfg.providers.is_empty());
        assert!(cfg.active_provider_id.is_empty());
    }

    /// OpenAI / Ollama / 裸数组三种 /models 响应都能解析、去重且保持顺序。
    #[test]
    fn parse_models_supports_openai_and_ollama_shapes() {
        let openai = r#"{"object":"list","data":[{"id":"free-pool"},{"id":"siliconflow-free"},{"id":"Qwen3-30B"},{"id":"free-pool"}]}"#;
        assert_eq!(
            parse_models(openai),
            vec!["free-pool", "siliconflow-free", "Qwen3-30B"]
        );

        let ollama = r#"{"models":[{"name":"llama3:latest"},{"name":"qwen2.5:7b"}]}"#;
        assert_eq!(parse_models(ollama), vec!["llama3:latest", "qwen2.5:7b"]);

        let bare = r#"["free-pool","Qwen3-30B"]"#;
        assert_eq!(parse_models(bare), vec!["free-pool", "Qwen3-30B"]);

        assert!(parse_models("not json").is_empty());
        assert!(parse_models(r#"{"data":[]}"#).is_empty());
    }

    /// Provider 规范化：去空格、补 id、id 唯一、地址去掉误粘贴的端点后缀。
    #[test]
    fn providers_are_normalized_and_ids_unique() {
        let mut list = vec![
            Provider {
                id: "".to_string(),
                name: " 本地 DSH ".to_string(),
                base_url: " http://127.0.0.1:3000/v1/chat/completions/ ".to_string(),
                api_key: "  ".to_string(),
                model: " auto ".to_string(),
            },
            Provider {
                id: "siliconflow".to_string(),
                name: "硅基流动".to_string(),
                base_url: "https://api.siliconflow.cn/v1/".to_string(),
                api_key: " sk-x ".to_string(),
                model: " Qwen/Qwen3-14B ".to_string(),
            },
            Provider {
                id: "siliconflow".to_string(),
                name: "重复".to_string(),
                base_url: "https://api.siliconflow.cn/v1".to_string(),
                api_key: "".to_string(),
                model: "x".to_string(),
            },
        ];
        normalize_providers(&mut list);
        assert_eq!(list[0].id, "provider-1");
        assert_eq!(list[0].base_url, "http://127.0.0.1:3000/v1");
        assert_eq!(list[0].model, "auto");
        assert_eq!(list[1].api_key, "sk-x");
        assert_eq!(list[1].model, "Qwen/Qwen3-14B");
        assert_eq!(list[2].id, "siliconflow-2");
    }

    /// 激活 Provider 会覆盖顶层字段；id 失效时回退第一条。
    #[test]
    fn active_provider_overrides_legacy_fields() {
        let mut cfg = BrainConfig::default();
        cfg.providers = vec![
            Provider {
                id: "dsh-local".to_string(),
                name: "本地 DSH".to_string(),
                base_url: "http://127.0.0.1:3000/v1".to_string(),
                api_key: "".to_string(),
                model: "free-pool".to_string(),
            },
            Provider {
                id: "ollama".to_string(),
                name: "Ollama".to_string(),
                base_url: "http://127.0.0.1:11434/v1".to_string(),
                api_key: "".to_string(),
                model: "llama3".to_string(),
            },
        ];
        cfg.active_provider_id = "ollama".to_string();
        apply_active_provider(&mut cfg);
        assert_eq!(cfg.base_url, "http://127.0.0.1:11434/v1");
        assert_eq!(cfg.model, "llama3");

        cfg.active_provider_id = "missing".to_string();
        apply_active_provider(&mut cfg);
        assert_eq!(cfg.active_provider_id, "dsh-local");
        assert_eq!(cfg.model, "free-pool");
    }

    /// providers.json 支持裸数组与带 activeId 的对象两种写法。
    #[test]
    fn providers_doc_accepts_array_and_wrapped() {
        let list = r#"[{"id":"dsh-local","name":"本地 DSH 引擎","base_url":"http://127.0.0.1:3000/v1","api_key":"","model":"auto"}]"#;
        let doc: ProvidersDoc = serde_json::from_str(list).unwrap();
        match doc {
            ProvidersDoc::List(items) => {
                assert_eq!(items.len(), 1);
                assert_eq!(items[0].base_url, "http://127.0.0.1:3000/v1");
            }
            ProvidersDoc::Wrapped { .. } => panic!("裸数组应解析为 List"),
        }

        let wrapped = r#"{"activeId":"siliconflow","providers":[{"id":"siliconflow","name":"硅基流动","baseUrl":"https://api.siliconflow.cn/v1","apiKey":"sk-x","model":"Qwen/Qwen3-14B"}]}"#;
        let doc: ProvidersDoc = serde_json::from_str(wrapped).unwrap();
        match doc {
            ProvidersDoc::Wrapped { active_id, providers } => {
                assert_eq!(active_id, "siliconflow");
                assert_eq!(providers[0].model, "Qwen/Qwen3-14B");
            }
            ProvidersDoc::List(_) => panic!("对象应解析为 Wrapped"),
        }
    }
}
