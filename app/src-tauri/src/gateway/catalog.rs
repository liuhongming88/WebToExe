//! 网关模型目录（V6.2.0 网关引擎原生化 · 模块 1 之模型目录）
//!
//! 内置免 Key 免费模型池 seed（kilo / pollinations / OVH / OpenRouter-透传）。
//! 数据来源：现有 Node 网关（free-gateway v1.0.0）实测运行中的 `/v1/models`
//! 权威目录（28 款），逐条对齐 source / endpoint / inputModalities。
//!
//! 上游端点映射（对齐 model-pool.js）：
//! - kilo        → KILO_CHAT        （免凭证网关，无鉴权）
//! - pollinations→ POLLI_CHAT       （免 Key）
//! - ovh         → OVH_CHAT         （匿名档免 Key）
//! - openrouter  → KILO_CHAT        （发现用，实际经 kilo 网关透传执行）
//! - siliconflow → SILICONFLOW_CHAT （需 API Key，POC 仅在配置了 key 时启用）
//!
//! V6.3 #1【upstreams.json 配置化】：
//! 外部渠道配置经 `upstreams.json` 注入，与内置池按 id overlay 合并
//! （同名模型外部覆盖，新模型追加），实现「渠道配置化、免改代码加渠道」。
//! 配置查找顺序（`pool()` 首次初始化时读取一次，改配置需重启网关生效）：
//!   1. 环境变量 `WTE_GATEWAY_UPSTREAMS`（upstreams.json 绝对路径）
//!   2. 可执行文件同目录 `upstreams.json`
//!   3. 当前工作目录 `upstreams.json`
//! 找不到/解析失败 → 静默回退内置池（打印一次警告）。
//!
//! 格式（channels 数组，渠道级 endpoint/source/priority + 模型级条目）：
//! ```json
//! {
//!   "version": 1,
//!   "channels": [
//!     {
//!       "id": "my-ovh", "source": "ovh",
//!       "endpoint": "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions",
//!       "priority": 0,
//!       "models": [
//!         { "id": "my-model", "name": "My Model", "description": "自定义模型", "vision": false }
//!       ]
//!     }
//!   ]
//! }
//! ```
//! `source` 决定上游鉴权方式：`"siliconflow"` 才会带 `Authorization: Bearer <key>`
//! （key 来自环境变量 SILICONFLOW_API_KEY）；其余渠道免 Key 直连。

use std::path::PathBuf;
use std::sync::OnceLock;

use serde_json::Value;

/// kilo 免凭证网关（免 Key 透传）
pub const KILO_CHAT: &str = "https://api.kilo.ai/api/gateway/chat/completions";
/// pollinations 免 Key
pub const POLLI_CHAT: &str = "https://text.pollinations.ai/openai";
/// OVHcloud AI Endpoints 匿名档免 Key
pub const OVH_CHAT: &str = "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions";
/// 硅基流动（需 API Key）
pub const SILICONFLOW_CHAT: &str = "https://api.siliconflow.cn/v1/chat/completions";

/// 单条模型目录条目（owned：`upstreams.json` 注入后不再依赖静态字面量）。
#[derive(Clone, Debug)]
pub struct ModelEntry {
    pub id: String,
    pub name: String,
    pub description: String,
    /// 实际上游 chat 端点（OpenRouter 条目指向 kilo 透传端点）
    pub endpoint: String,
    /// 展示来源标记（kilo / pollinations / ovh / openrouter / 自定义）
    pub source: String,
    /// 是否识图模型（inputModalities 含 image）
    pub vision: bool,
    /// auto/fast 排序优先级（越小越优先；内置池按 source 先验推导，外部可覆盖）
    pub priority: u8,
}

/// 动态免 Key 免费模型池（内置 seed + upstreams.json overlay，惰性初始化一次）。
static POOL: OnceLock<Vec<ModelEntry>> = OnceLock::new();

/// 当前模型池（首次调用时初始化；找不到 upstreams.json 则纯内置池）。
pub fn pool() -> &'static Vec<ModelEntry> {
    POOL.get_or_init(|| {
        let mut pool = builtin_seed();
        match load_upstreams() {
            Some(ext) => overlay(&mut pool, ext),
            None => eprintln!("[gateway-rust] upstreams.json 未找到或解析失败，使用内置免费池（28 款）"),
        }
        pool
    })
}

/// 按 id 查免 Key 池目录条目。
pub fn find_pool_model(id: &str) -> Option<&'static ModelEntry> {
    pool().iter().find(|m| m.id == id)
}

/// 免 Key 自动切换候选链（按 priority 稳定排序）。
/// 内置 seed priority = source 先验 + 1（ovh=1 < kilo=2 < pollinations=3 < 其他=4）；
/// 外部渠道（upstreams.json）默认 priority=0，可完全控制排序位置（越小越前）。
/// 熔断的「健康缓存」加分在 upstream.rs 层做。
pub fn auto_candidates() -> Vec<&'static ModelEntry> {
    let mut v: Vec<&'static ModelEntry> = pool().iter().collect();
    sort_candidates(&mut v);
    v
}

/// 候选链排序：只按 priority（稳定排序保持同优先级的插入顺序）。
fn sort_candidates(v: &mut Vec<&ModelEntry>) {
    v.sort_by_key(|m| m.priority);
}

/// 跨 source 兜底混合（V6.6 能力 6 · 502 根治）：
/// 旧逻辑只按 priority 取前 N 个，而 OVH（priority=1）占满前 6 → 单模型
/// 候选链全是 OVH，OVH 上游间歇故障时「免费池全部失败 → 502」且轮不到
/// kilo/pollinations 兜底。此函数把候选重排为：
///   OVH 前 3 → kilo 前 2 → pollinations 前 1 → 其余原序。
/// 这样任何单一 source 抖动（OVH 限流 / pollinations 超时 / kilo 过载）
/// 都不至于让 auto 链全灭；正常时 OVH 前 3 就命中，几乎不增加延迟。
pub fn interleave_candidates(v: &[&'static ModelEntry]) -> Vec<&'static ModelEntry> {
    let mut ovh: Vec<&ModelEntry> = Vec::new();
    let mut kilo: Vec<&ModelEntry> = Vec::new();
    let mut polli: Vec<&ModelEntry> = Vec::new();
    let mut other: Vec<&ModelEntry> = Vec::new();
    for m in v {
        match m.source.as_str() {
            "ovh" => ovh.push(m),
            "kilo" => kilo.push(m),
            "pollinations" => polli.push(m),
            _ => other.push(m),
        }
    }
    let mut out: Vec<&ModelEntry> = Vec::with_capacity(v.len());
    out.extend(ovh.iter().take(3));
    out.extend(kilo.iter().take(2));
    out.extend(polli.iter().take(1));
    // 补充剩余候选（保持各自 source 内原序），填满至原候选数
    out.extend(ovh.iter().skip(3));
    out.extend(kilo.iter().skip(2));
    out.extend(polli.iter().skip(1));
    out.extend(other);
    out
}

/// 来源先验排名（越小越优先）。
fn source_rank(source: &str) -> u8 {
    match source {
        "ovh" => 0,
        "kilo" => 1,
        "pollinations" => 2,
        _ => 3,
    }
}

/// 内置 28 款免费模型 seed（owned 构造，priority 由 source 推导）。
fn builtin_seed() -> Vec<ModelEntry> {
    macro_rules! e {
        ($id:expr, $name:expr, $desc:expr, $endpoint:expr, $source:expr, $vision:expr) => {
            ModelEntry {
                id: $id.into(),
                name: $name.into(),
                description: $desc.into(),
                endpoint: $endpoint.into(),
                source: $source.into(),
                vision: $vision,
                priority: source_rank($source) + 1,
            }
        };
    }
    vec![
        e!("Qwen3.5-397B-A17B", "Qwen3.5-397B-A17B", "免费 · OVH 【免Key】", OVH_CHAT, "ovh", false),
        e!("nvidia/nemotron-3-ultra-550b-a55b:free", "NVIDIA: Nemotron 3 Ultra (free)", "免费 · kilo 网关 【免Key】", KILO_CHAT, "kilo", false),
        e!("gpt-oss-120b", "gpt-oss-120b", "免费 · OVH 【免Key】", OVH_CHAT, "ovh", false),
        e!("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free", "NVIDIA: Nemotron 3 Nano Omni (free)", "免费 · kilo 网关 【免Key】", KILO_CHAT, "kilo", true),
        e!("Qwen2.5-VL-72B-Instruct", "Qwen2.5-VL-72B-Instruct", "免费 · OVH 【免Key】", OVH_CHAT, "ovh", true),
        e!("nvidia/nemotron-3.5-super-vl:free", "NVIDIA: Nemotron 3.5 Super VL (free)", "免费 · kilo 网关 【免Key】", KILO_CHAT, "kilo", true),
        e!("gpt-oss-20b", "gpt-oss-20b", "免费 · OVH 【免Key】", OVH_CHAT, "ovh", false),
        e!("kilo-auto/free", "Auto Free", "免费 · kilo 网关 【免Key】", KILO_CHAT, "kilo", false),
        e!("Mistral-Small-3.2-24B-Instruct-2506", "Mistral-Small-3.2-24B-Instruct-2506", "免费 · OVH 【免Key】", OVH_CHAT, "ovh", false),
        e!("Qwen3.5-9B", "Qwen3.5-9B", "免费 · OVH 【免Key】", OVH_CHAT, "ovh", false),
        e!("google/gemma-4-31b-it:free", "Google: Gemma 4 31B (free)", "免费 · OpenRouter 【免Key】", KILO_CHAT, "openrouter", false),
        e!("Qwen3.6-27B", "Qwen3.6-27B", "免费 · OVH 【免Key】", OVH_CHAT, "ovh", false),
        e!("Qwen3.8-27B", "Qwen3.8-27B", "免费 · OVH 【免Key】", OVH_CHAT, "ovh", false),
        e!("cohere/north-mini-code:free", "Cohere: North Mini Code (free)", "免费 · kilo 网关 【免Key】", KILO_CHAT, "kilo", false),
        e!("google/gemma-4-26b-a4b-it:free", "Google: Gemma 4 26B A4B  (free)", "免费 · OpenRouter 【免Key】", KILO_CHAT, "openrouter", false),
        e!("Meta-Llama-3_3-70B-Instruct", "Meta-Llama-3_3-70B-Instruct", "免费 · OVH 【免Key】", OVH_CHAT, "ovh", false),
        e!("openai-fast", "GPT-OSS 20B Reasoning LLM (OVH)", "免费 · pollinations 【免Key】", POLLI_CHAT, "pollinations", false),
        e!("liquid/lfm-2.5-2.6b:free", "LiquidAI: LFM2.5-2.6B (free)", "免费 · OpenRouter 【免Key】", KILO_CHAT, "openrouter", false),
        e!("thinkingmachines/inkling-2-small:free", "Thinking Machines: Inkling 2 Small (free)", "免费 · kilo 网关 【免Key】", KILO_CHAT, "kilo", false),
        e!("stealth/glyph-cluster", "Stealth: Glyph Cluster (free)", "免费 · kilo 网关 【免Key】", KILO_CHAT, "kilo", false),
        e!("baidu/ernie-5.5-flash-preview:free", "Baidu: ERNIE-5.5-Flash-Preview (free)", "免费 · kilo 网关 【免Key】", KILO_CHAT, "kilo", false),
        e!("dots-studio/dots-3-note-preview:free", "Dots Studio: Dots3-Note Preview (free)", "免费 · kilo 网关 【免Key】", KILO_CHAT, "kilo", false),
        e!("nvidia/nemotron-3.5-lightning:free", "NVIDIA: Nemotron 3.5 Lightning (free)", "免费 · kilo 网关 【免Key】", KILO_CHAT, "kilo", false),
        e!("openrouter/free", "OpenRouter Free Models Router", "免费 · kilo 网关 【免Key】", KILO_CHAT, "kilo", false),
        e!("recursive/flint-v1.0:free", "Recursive: Flint (free)", "免费 · OpenRouter 【免Key】", KILO_CHAT, "openrouter", false),
        e!("liquid/lfm-3-1.7b:free", "LiquidAI: LFM3-1.7B (free)", "免费 · OpenRouter 【免Key】", KILO_CHAT, "openrouter", false),
        e!("Qwen3Guard-Gen-8B", "Qwen3Guard-Gen-8B", "免费 · OVH 【免Key】", OVH_CHAT, "ovh", false),
        e!("Qwen3Guard-Gen-0.6B", "Qwen3Guard-Gen-0.6B", "免费 · OVH 【免Key】", OVH_CHAT, "ovh", false),
    ]
}

/// 外部模型按 id overlay 合并：同名覆盖内置，新模型追加。
fn overlay(pool: &mut Vec<ModelEntry>, ext: Vec<ModelEntry>) {
    for e in ext {
        if let Some(slot) = pool.iter_mut().find(|m| m.id == e.id) {
            *slot = e;
        } else {
            pool.push(e);
        }
    }
}

/// 定位 upstreams.json 路径（环境变量 → exe 同目录 → cwd）。
fn upstreams_path() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("WTE_GATEWAY_UPSTREAMS") {
        if !p.trim().is_empty() {
            return Some(PathBuf::from(p));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let p = dir.join("upstreams.json");
            if p.exists() {
                return Some(p);
            }
        }
    }
    let cwd = std::env::current_dir().ok()?;
    let p = cwd.join("upstreams.json");
    if p.exists() {
        Some(p)
    } else {
        None
    }
}

/// 读取并解析 upstreams.json → 外部模型条目列表（None = 无配置/解析失败）。
fn load_upstreams() -> Option<Vec<ModelEntry>> {
    let path = upstreams_path()?;
    let text = std::fs::read_to_string(&path).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    let channels = v.get("channels")?.as_array()?;
    let mut out: Vec<ModelEntry> = Vec::new();
    for ch in channels {
        let source = ch.get("source").and_then(|x| x.as_str()).unwrap_or("custom").to_string();
        let endpoint = ch.get("endpoint").and_then(|x| x.as_str()).unwrap_or("").to_string();
        if endpoint.is_empty() {
            continue; // 渠道无 endpoint，跳过
        }
        let priority = ch.get("priority").and_then(|x| x.as_u64()).unwrap_or(3) as u8;
        let Some(models) = ch.get("models").and_then(|x| x.as_array()) else {
            continue;
        };
        for m in models {
            let Some(id) = m.get("id").and_then(|x| x.as_str()) else {
                continue;
            };
            let name = m.get("name").and_then(|x| x.as_str()).unwrap_or(id).to_string();
            let description = m
                .get("description")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            let vision = m.get("vision").and_then(|x| x.as_bool()).unwrap_or(false);
            out.push(ModelEntry {
                id: id.to_string(),
                name,
                description,
                endpoint: endpoint.clone(),
                source: source.clone(),
                vision,
                priority,
            });
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_seed_has_28_models() {
        let seed = builtin_seed();
        assert_eq!(seed.len(), 28);
        // 每条目必有 id / endpoint / source
        for m in &seed {
            assert!(!m.id.is_empty());
            assert!(!m.endpoint.is_empty());
            assert!(!m.source.is_empty());
        }
    }

    #[test]
    fn overlay_replaces_same_id_and_appends_new() {
        let mut pool = builtin_seed();
        let before = pool.len();
        let ext = vec![
            ModelEntry {
                id: "gpt-oss-120b".into(), // 与内置同名 → 覆盖
                name: "GPT-OSS 120B (custom)".into(),
                description: "覆盖版".into(),
                endpoint: "https://custom.example/v1".into(),
                source: "custom".into(),
                vision: false,
                priority: 0,
            },
            ModelEntry {
                id: "brand-new-model".into(), // 新模型 → 追加
                name: "Brand New".into(),
                description: "新增".into(),
                endpoint: "https://custom.example/v2".into(),
                source: "custom".into(),
                vision: true,
                priority: 1,
            },
        ];
        overlay(&mut pool, ext);
        assert_eq!(pool.len(), before + 1);
        // 同名被覆盖
        let replaced = pool.iter().find(|m| m.id == "gpt-oss-120b").unwrap();
        assert_eq!(replaced.name, "GPT-OSS 120B (custom)");
        assert_eq!(replaced.source, "custom");
        assert_eq!(replaced.priority, 0);
        // 新模型追加
        assert!(pool.iter().any(|m| m.id == "brand-new-model"));
    }

    #[test]
    fn auto_candidates_ordered_by_priority() {
        let mut pool = builtin_seed();
        // 注入一个高优先级自定义渠道（priority=0 应排最前）
        pool.push(ModelEntry {
            id: "custom-first".into(),
            name: "Custom First".into(),
            description: "".into(),
            endpoint: "https://custom.example/v1".into(),
            source: "custom".into(),
            vision: false,
            priority: 0,
        });
        let sorted = {
            let mut v: Vec<&ModelEntry> = pool.iter().collect();
            sort_candidates(&mut v);
            v
        };
        assert_eq!(sorted[0].id, "custom-first", "priority=0 应排最前");
        // 内置相对顺序：priority = source_rank+1 → ovh(1) < kilo(2) < pollinations(3) < 其他(4)
        let ranks: Vec<u8> = sorted
            .iter()
            .filter(|m| m.id != "custom-first")
            .map(|m| m.priority)
            .collect();
        let mut expect = ranks.clone();
        expect.sort();
        assert_eq!(ranks, expect, "候选链应按 priority 非降序");
    }

    #[test]
    fn parse_upstreams_json_roundtrip() {
        let json = r#"{
            "version": 1,
            "channels": [
                {
                    "id": "my-ovh",
                    "source": "ovh",
                    "endpoint": "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions",
                    "priority": 0,
                    "models": [
                        { "id": "my-vision", "name": "My Vision", "description": "自定义识图", "vision": true },
                        { "id": "my-text", "name": "My Text", "description": "自定义文本", "vision": false }
                    ]
                },
                {
                    "id": "broken", "source": "x", "models": [] 
                }
            ]
        }"#;
        let v: Value = serde_json::from_str(json).unwrap();
        let channels = v.get("channels").unwrap().as_array().unwrap();
        let mut out = Vec::new();
        for ch in channels {
            let source = ch.get("source").and_then(|x| x.as_str()).unwrap_or("custom").to_string();
            let endpoint = ch.get("endpoint").and_then(|x| x.as_str()).unwrap_or("").to_string();
            if endpoint.is_empty() {
                continue;
            }
            let priority = ch.get("priority").and_then(|x| x.as_u64()).unwrap_or(3) as u8;
            let Some(models) = ch.get("models").and_then(|x| x.as_array()) else {
                continue;
            };
            for m in models {
                let Some(id) = m.get("id").and_then(|x| x.as_str()) else {
                    continue;
                };
                out.push(ModelEntry {
                    id: id.into(),
                    name: m.get("name").and_then(|x| x.as_str()).unwrap_or(id).into(),
                    description: m.get("description").and_then(|x| x.as_str()).unwrap_or("").into(),
                    endpoint: endpoint.clone(),
                    source: source.clone(),
                    vision: m.get("vision").and_then(|x| x.as_bool()).unwrap_or(false),
                    priority,
                });
            }
        }
        assert_eq!(out.len(), 2, "应解析出 2 个模型（无 endpoint 渠道跳过）");
        assert_eq!(out[0].id, "my-vision");
        assert!(out[0].vision);
        assert_eq!(out[1].source, "ovh");
    }
}
