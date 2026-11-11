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

/// kilo 免凭证网关（免 Key 透传）
pub const KILO_CHAT: &str = "https://api.kilo.ai/api/gateway/chat/completions";
/// pollinations 免 Key
pub const POLLI_CHAT: &str = "https://text.pollinations.ai/openai";
/// OVHcloud AI Endpoints 匿名档免 Key
pub const OVH_CHAT: &str = "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions";
/// 硅基流动（需 API Key）
pub const SILICONFLOW_CHAT: &str = "https://api.siliconflow.cn/v1/chat/completions";

/// 单条模型目录条目。
#[derive(Clone, Copy)]
pub struct ModelEntry {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    /// 实际上游 chat 端点（OpenRouter 条目指向 kilo 透传端点）
    pub endpoint: &'static str,
    /// 展示来源标记（kilo / pollinations / ovh / openrouter）
    pub source: &'static str,
    /// 是否识图模型（inputModalities 含 image）
    pub vision: bool,
}

/// 内置免 Key 免费模型池 seed（对齐运行中网关 28 款权威目录）。
pub const POOL_MODELS: &[ModelEntry] = &[
    ModelEntry { id: "Qwen3.5-397B-A17B", name: "Qwen3.5-397B-A17B", description: "免费 · OVH 【免Key】", endpoint: OVH_CHAT, source: "ovh", vision: false },
    ModelEntry { id: "nvidia/nemotron-3-ultra-550b-a55b:free", name: "NVIDIA: Nemotron 3 Ultra (free)", description: "免费 · kilo 网关 【免Key】", endpoint: KILO_CHAT, source: "kilo", vision: false },
    ModelEntry { id: "gpt-oss-120b", name: "gpt-oss-120b", description: "免费 · OVH 【免Key】", endpoint: OVH_CHAT, source: "ovh", vision: false },
    ModelEntry { id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free", name: "NVIDIA: Nemotron 3 Nano Omni (free)", description: "免费 · kilo 网关 【免Key】", endpoint: KILO_CHAT, source: "kilo", vision: true },
    ModelEntry { id: "Qwen2.5-VL-72B-Instruct", name: "Qwen2.5-VL-72B-Instruct", description: "免费 · OVH 【免Key】", endpoint: OVH_CHAT, source: "ovh", vision: true },
    ModelEntry { id: "nvidia/nemotron-3.5-super-vl:free", name: "NVIDIA: Nemotron 3.5 Super VL (free)", description: "免费 · kilo 网关 【免Key】", endpoint: KILO_CHAT, source: "kilo", vision: true },
    ModelEntry { id: "gpt-oss-20b", name: "gpt-oss-20b", description: "免费 · OVH 【免Key】", endpoint: OVH_CHAT, source: "ovh", vision: false },
    ModelEntry { id: "kilo-auto/free", name: "Auto Free", description: "免费 · kilo 网关 【免Key】", endpoint: KILO_CHAT, source: "kilo", vision: false },
    ModelEntry { id: "Mistral-Small-3.2-24B-Instruct-2506", name: "Mistral-Small-3.2-24B-Instruct-2506", description: "免费 · OVH 【免Key】", endpoint: OVH_CHAT, source: "ovh", vision: false },
    ModelEntry { id: "Qwen3.5-9B", name: "Qwen3.5-9B", description: "免费 · OVH 【免Key】", endpoint: OVH_CHAT, source: "ovh", vision: false },
    ModelEntry { id: "google/gemma-4-31b-it:free", name: "Google: Gemma 4 31B (free)", description: "免费 · OpenRouter 【免Key】", endpoint: KILO_CHAT, source: "openrouter", vision: false },
    ModelEntry { id: "Qwen3.6-27B", name: "Qwen3.6-27B", description: "免费 · OVH 【免Key】", endpoint: OVH_CHAT, source: "ovh", vision: false },
    ModelEntry { id: "Qwen3.8-27B", name: "Qwen3.8-27B", description: "免费 · OVH 【免Key】", endpoint: OVH_CHAT, source: "ovh", vision: false },
    ModelEntry { id: "cohere/north-mini-code:free", name: "Cohere: North Mini Code (free)", description: "免费 · kilo 网关 【免Key】", endpoint: KILO_CHAT, source: "kilo", vision: false },
    ModelEntry { id: "google/gemma-4-26b-a4b-it:free", name: "Google: Gemma 4 26B A4B  (free)", description: "免费 · OpenRouter 【免Key】", endpoint: KILO_CHAT, source: "openrouter", vision: false },
    ModelEntry { id: "Meta-Llama-3_3-70B-Instruct", name: "Meta-Llama-3_3-70B-Instruct", description: "免费 · OVH 【免Key】", endpoint: OVH_CHAT, source: "ovh", vision: false },
    ModelEntry { id: "openai-fast", name: "GPT-OSS 20B Reasoning LLM (OVH)", description: "免费 · pollinations 【免Key】", endpoint: POLLI_CHAT, source: "pollinations", vision: false },
    ModelEntry { id: "liquid/lfm-2.5-2.6b:free", name: "LiquidAI: LFM2.5-2.6B (free)", description: "免费 · OpenRouter 【免Key】", endpoint: KILO_CHAT, source: "openrouter", vision: false },
    ModelEntry { id: "thinkingmachines/inkling-2-small:free", name: "Thinking Machines: Inkling 2 Small (free)", description: "免费 · kilo 网关 【免Key】", endpoint: KILO_CHAT, source: "kilo", vision: false },
    ModelEntry { id: "stealth/glyph-cluster", name: "Stealth: Glyph Cluster (free)", description: "免费 · kilo 网关 【免Key】", endpoint: KILO_CHAT, source: "kilo", vision: false },
    ModelEntry { id: "baidu/ernie-5.5-flash-preview:free", name: "Baidu: ERNIE-5.5-Flash-Preview (free)", description: "免费 · kilo 网关 【免Key】", endpoint: KILO_CHAT, source: "kilo", vision: false },
    ModelEntry { id: "dots-studio/dots-3-note-preview:free", name: "Dots Studio: Dots3-Note Preview (free)", description: "免费 · kilo 网关 【免Key】", endpoint: KILO_CHAT, source: "kilo", vision: false },
    ModelEntry { id: "nvidia/nemotron-3.5-lightning:free", name: "NVIDIA: Nemotron 3.5 Lightning (free)", description: "免费 · kilo 网关 【免Key】", endpoint: KILO_CHAT, source: "kilo", vision: false },
    ModelEntry { id: "openrouter/free", name: "OpenRouter Free Models Router", description: "免费 · kilo 网关 【免Key】", endpoint: KILO_CHAT, source: "kilo", vision: false },
    ModelEntry { id: "recursive/flint-v1.0:free", name: "Recursive: Flint (free)", description: "免费 · OpenRouter 【免Key】", endpoint: KILO_CHAT, source: "openrouter", vision: false },
    ModelEntry { id: "liquid/lfm-3-1.7b:free", name: "LiquidAI: LFM3-1.7B (free)", description: "免费 · OpenRouter 【免Key】", endpoint: KILO_CHAT, source: "openrouter", vision: false },
    ModelEntry { id: "Qwen3Guard-Gen-8B", name: "Qwen3Guard-Gen-8B", description: "免费 · OVH 【免Key】", endpoint: OVH_CHAT, source: "ovh", vision: false },
    ModelEntry { id: "Qwen3Guard-Gen-0.6B", name: "Qwen3Guard-Gen-0.6B", description: "免费 · OVH 【免Key】", endpoint: OVH_CHAT, source: "ovh", vision: false },
];

/// 按 id 查免 Key 池目录条目。
pub fn find_pool_model(id: &str) -> Option<&'static ModelEntry> {
    POOL_MODELS.iter().find(|m| m.id == id)
}

/// 免 Key 自动切换候选链（按实测健康/速度先验排序）。
/// POC 用固定先验：OVH 匿名档最快（gpt-oss-120b 首字 ~400ms），其次 kilo，再次 pollinations。
/// 后续可升级为按实测统计（record_success/failure）动态排序。
pub fn auto_candidates() -> Vec<&'static ModelEntry> {
    let mut v: Vec<&'static ModelEntry> = POOL_MODELS.iter().collect();
    v.sort_by_key(|m| match m.source {
        "ovh" => 0,
        "kilo" => 1,
        "pollinations" => 2,
        _ => 3,
    });
    v
}
