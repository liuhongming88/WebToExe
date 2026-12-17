//! 网关模型目录（V6.2.0 网关引擎原生化 · 模块 1 之模型目录）
//!
//! 内置免 Key 免费模型池 seed（kilo / pollinations / OVH / OpenRouter-透传）。
//! 数据来源：现有 Node 网关（free-gateway v1.0.0）实测运行中的 `/v1/models`
//! 权威目录（21 款），逐条对齐 source / endpoint / inputModalities。
//!
//! V9.0.3（2026-12-02）按线上实测清理失效条目：kilo-auto/free、cohere/north-mini-code、
//! gemma-4-31b、gemma-4-26b、lfm-2.5、inkling-2-small、dots-3-note 已 404 / 下架 / 要登录，
//! 留在池里只会每次先撞一次失败、把「免费池」拖成「什么都超时」。仍可用的 kilo 免费条目保留。
//!
//! 上游端点映射（对齐 model-pool.js）：
//! - kilo        → KILO_CHAT        （免凭证网关，无鉴权）
//! - pollinations→ POLLI_CHAT       （免 Key）
//! - ovh         → OVH_CHAT         （匿名档免 Key）
//! - openrouter  → KILO_CHAT        （发现用，实际经 kilo 网关透传执行）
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
//! 免 Key 渠道直连；需要 Key 的私有渠道经 `apiKeyRef` 指向 DPAPI 密文注入 Bearer。
//!
//! V8.1【本地 AI 算力总控台 · 多源聚合】：
//! - 渠道可带 `apiKeyRef`：指向 `%APPDATA%/WebToExeLhm/secrets/<ref>.bin`（DPAPI 密文），
//!   upstream 调用时解密并注入 `Authorization: Bearer`，明文永不落盘/不写日志；
//! - 用户私有 Key / 付费中转站与内置免费池同池聚合，统一由 auto 调度与自动降级；
//! - `reload_pool()` 支持保存模型源后热重载，无需重启网关。

use std::path::PathBuf;
use std::sync::{Arc, OnceLock, RwLock};

use serde_json::Value;

/// kilo 免凭证网关（免 Key 透传）
pub const KILO_CHAT: &str = "https://api.kilo.ai/api/gateway/chat/completions";
/// pollinations 免 Key
pub const POLLI_CHAT: &str = "https://text.pollinations.ai/openai";
/// OVHcloud AI Endpoints 匿名档免 Key
pub const OVH_CHAT: &str = "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions";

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
    /// 用户私有渠道 id；None = 系统内置免费节点。仅作身份与跳转标识，不含任何凭据。
    pub channel_id: Option<String>,
    /// 私有 Key 引用（`secrets/<ref>.bin`，DPAPI 密文）；None = 免 Key 直连。
    pub api_key_ref: Option<String>,
    /// 上游协议：openai（默认，OpenAI 兼容）/ anthropic（原生 Messages API）。
    /// anthropic 渠道由 upstream 层自动转换请求体、改用 x-api-key，并把 SSE 翻译回 OpenAI 帧。
    pub api_kind: String,
    /// 发给上游的真实 model id；None = 直接用池内 id（内置 / 私有渠道的常态）。
    /// 雷达发现池的池内 id 是 `disc-xxx`（用于事件与健康度身份），
    /// 上游只认探活时拿到的模型名，必须分开存，否则请求会带着 `disc-xxx` 404。
    pub upstream_model: Option<String>,
}

/// 动态模型池（内置 seed + upstreams.json overlay）。
/// V8.1：OnceLock 只守「槽位」，池内容用 RwLock<Arc<...>> 持有，支持热重载；
/// Arc 让读侧零拷贝拿到快照，重载时原子换指针，调用中的请求不受影响。
static POOL: OnceLock<RwLock<Arc<Vec<ModelEntry>>>> = OnceLock::new();

fn pool_slot() -> &'static RwLock<Arc<Vec<ModelEntry>>> {
    POOL.get_or_init(|| RwLock::new(Arc::new(build_pool())))
}

/// 构建一次完整模型池（内置 seed + 外部渠道 overlay + 巡航发现池）。
fn build_pool() -> Vec<ModelEntry> {
    let mut pool = builtin_seed();
    match load_upstreams() {
        Some(ext) => overlay(&mut pool, ext),
        None => eprintln!("[gateway-rust] upstreams.json 未找到或解析失败，使用内置免费池（21 款）"),
    }
    // V9.0 巡航引擎：把雷达发现并探活通过的免费节点并入池（priority=6，兜底不抢内置）。
    // id 前缀 disc- 保证不与内置/用户节点碰撞，直接 append 即可。
    let discovered = crate::gateway::cruise::discovered_model_entries();
    if !discovered.is_empty() {
        eprintln!("[cruise] 并入 {} 个雷达发现池节点", discovered.len());
        pool.extend(discovered);
    }
    // V9.0.4 免费模型目录自动同步：上游目录里仍在免费档、且 1-token 探活通过的模型
    // （priority=5）。内置/配置/发现池已有的 id 不重复并入。
    let mut ids: std::collections::HashSet<String> =
        pool.iter().map(|m| m.id.clone()).collect();
    let synced = crate::gateway::sync::synced_model_entries();
    let mut merged = 0usize;
    for m in synced {
        if ids.insert(m.id.clone()) {
            pool.push(m);
            merged += 1;
        }
    }
    if merged > 0 {
        eprintln!("[cruise] 并入 {merged} 个自动同步免费模型");
    }
    pool
}

/// 当前模型池快照（首次调用时初始化；找不到 upstreams.json 则纯内置池）。
pub fn pool() -> Arc<Vec<ModelEntry>> {
    pool_slot().read().unwrap_or_else(|e| e.into_inner()).clone()
}

/// 重新读取 upstreams.json 并原子换池（保存「我的模型源」后调用，免重启）。
/// 返回新池条目数。
pub fn reload_pool() -> usize {
    let fresh = Arc::new(build_pool());
    let len = fresh.len();
    *pool_slot().write().unwrap_or_else(|e| e.into_inner()) = fresh;
    len
}

/// 按 id 查池目录条目（返回克隆，调用方不受热重载影响）。
pub fn find_pool_model(id: &str) -> Option<ModelEntry> {
    pool().iter().find(|m| m.id == id).cloned()
}

/// 免 Key 自动切换候选链（按 priority 稳定排序）。
/// 内置 seed priority = source 先验 + 1（ovh=1 < kilo=2 < pollinations=3 < 其他=4）；
/// 外部渠道（upstreams.json）默认 priority=0，可完全控制排序位置（越小越前）。
/// 熔断的「健康缓存」加分在 upstream.rs 层做。
pub fn auto_candidates() -> Vec<ModelEntry> {
    let mut v: Vec<ModelEntry> = pool().iter().cloned().collect();
    // 稳定排序：只按 priority，同优先级保持池内插入顺序
    v.sort_by_key(|m| m.priority);
    v
}

/// 跨 source 兜底混合（V6.6 能力 6 · 502 根治）：
/// 旧逻辑只按 priority 取前 N 个，而 OVH（priority=1）占满前 6 → 单模型
/// 候选链全是 OVH，OVH 上游间歇故障时「免费池全部失败 → 502」且轮不到
/// kilo/pollinations 兜底。此函数把候选重排为：
///   用户私有源前 2 → kilo 前 2 → OVH 前 2 → pollinations 前 2 → 其余原序。
/// V8.1：私有源（付费 Key / 中转站）必须进入 AUTO_ATTEMPTS 窗口内，
/// 否则用户配的源永远轮不到；同时保留跨源兜底，任何单一 source 抖动都不全灭。
pub fn interleave_candidates(v: &[ModelEntry]) -> Vec<ModelEntry> {
    let mut ovh: Vec<&ModelEntry> = Vec::new();
    let mut kilo: Vec<&ModelEntry> = Vec::new();
    let mut polli: Vec<&ModelEntry> = Vec::new();
    let mut other: Vec<&ModelEntry> = Vec::new();
    for m in v {
        // 私有身份由 channel_id 判定，不能看 source：用户私有源也允许命名为 ovh/kilo。
        if m.channel_id.is_some() {
            other.push(m);
            continue;
        }
        match m.source.as_str() {
            "ovh" => ovh.push(m),
            // openrouter 条目实际经 kilo 网关透传，与 kilo 同组
            "kilo" | "openrouter" => kilo.push(m),
            "pollinations" => polli.push(m),
            _ => other.push(m),
        }
    }
    let mut out: Vec<ModelEntry> = Vec::with_capacity(v.len());
    out.extend(other.iter().take(2).map(|m| (*m).clone()));
    out.extend(kilo.iter().take(2).map(|m| (*m).clone()));
    // v9.0.2：OVH 在本机 IP 全模型 429，且它一家就有 28 款，前窗口给 3 个等于把名额全浪费。
    // 收到 2 个（其余靠 cap_same_source_in_window 兜底），腾出的位子留给 pollinations（现已恢复可达）。
    out.extend(ovh.iter().take(2).map(|m| (*m).clone()));
    out.extend(polli.iter().take(2).map(|m| (*m).clone()));
    // 补充剩余候选（保持各自 source 内原序），填满至原候选数
    out.extend(other.iter().skip(2).map(|m| (*m).clone()));
    out.extend(ovh.iter().skip(2).map(|m| (*m).clone()));
    out.extend(kilo.iter().skip(2).map(|m| (*m).clone()));
    out.extend(polli.iter().skip(2).map(|m| (*m).clone()));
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

/// 经济路由能力档（L6 能力 6）：0 = 轻量、1 = 中档、2 = 强档。
///
/// 内置 21 款**逐一定档**（照池子里真实的质量分层写死，不靠"名字里有数字就大"去猜）；
/// 用户私有渠道（id 由用户自配）走关键词兜底，认不出来的一律当中档——
/// 宁可多花一点，也不把强模型误当小模型去省。
pub fn capability_tier(id: &str) -> u8 {
    match id {
        // 强档：能单独扛一次大改或长链推理的旗舰
        "Qwen3.5-397B-A17B"
        | "gpt-oss-120b"
        | "nvidia/nemotron-3-ultra-550b-a55b:free"
        | "Qwen2.5-VL-72B-Instruct"
        | "Meta-Llama-3_3-70B-Instruct" => 2,
        // 轻量档：小参数 / flash / mini / 守栏模型，够干单点活
        "gpt-oss-20b"
        | "Qwen3.5-9B"
        | "openai-fast"
        | "liquid/lfm-3-1.7b:free"
        | "baidu/ernie-5.5-flash-preview:free"
        | "nvidia/nemotron-3.5-lightning:free"
        | "Qwen3Guard-Gen-8B"
        | "Qwen3Guard-Gen-0.6B" => 0,
        // 中档：27B~31B 与综合路由条目
        "Qwen3.6-27B"
        | "Qwen3.8-27B"
        | "Mistral-Small-3.2-24B-Instruct-2506"
        | "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free"
        | "nvidia/nemotron-3.5-super-vl:free"
        | "stealth/glyph-cluster"
        | "openrouter/free"
        | "recursive/flint-v1.1:free" => 1,
        _ => heuristic_tier(id),
    }
}

/// 私有渠道 id 的能力档兜底：按 id 里的参数规模/命名关键词粗判。
fn heuristic_tier(id: &str) -> u8 {
    let low = id.to_ascii_lowercase();
    const STRONG: [&str; 7] = ["397b", "550b", "120b", "72b", "70b", "ultra", "opus"];
    const CHEAP: [&str; 8] = ["mini", "small", "flash", "nano", "20b", "9b", "8b", "1.7b"];
    if STRONG.iter().any(|k| low.contains(k)) {
        return 2;
    }
    if CHEAP.iter().any(|k| low.contains(k)) {
        return 0;
    }
    1
}

/// 是否为「推理模型」（生成正文前先吐大段思考链的模型）。
///
/// 为什么要单独判：思考链 token 一样计入用量、一样占免费额度，首字延迟天然高。
/// `FEATURE_SUMMARY` §十六-15 实测一次请求吞 31.7 万 token、单日超配额 75 倍触发 429，
/// 就是 auto/fast 候选链第一位撞上推理模型造成的。判定分两层（与 `capability_tier`
/// 同样写死名单，不靠猜）：
///
/// 1. 显式名单：内置池里已知的推理模型，含**名字里看不出来的**——
///    `openai-fast` 名字带 fast，实际是 GPT-OSS 20B Reasoning；`gpt-oss-*` 全系默认带思考链。
/// 2. 关键词兜底：覆盖用户自配渠道（upstreams.json）与雷达发现池里新出现的推理模型。
///
/// 取舍：宁可把非推理模型误判进来（代价只是候选顺序后移，仍能兜底跑通），
/// 也不要把推理模型漏过去（代价是一次请求烧掉几万 token 的免费额度）。
pub fn is_reasoning_model(id: &str) -> bool {
    // 1) 内置池显式名单（名字里看不出推理属性的那批）
    if matches!(
        id,
        "openai-fast"
            | "gpt-oss-20b"
            | "gpt-oss-120b"
            | "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free"
    ) {
        return true;
    }
    // 2) 关键词兜底（自配渠道 / 发现池 / 自动同步池）
    let low = id.to_ascii_lowercase();
    const KEYS: [&str; 7] = [
        "reason",     // -reasoning / reasoning-*
        "gpt-oss",    // OpenAI 开源推理系列
        "deepseek-r", // deepseek-r1 及蒸馏
        "-r1",
        "qwq",
        "thinking",
        "-think",
    ];
    if KEYS.iter().any(|k| low.contains(k)) {
        return true;
    }
    // OpenAI o 系列（o1/o3/o4-mini…）：前缀匹配，避免误伤 "openai-fast" 之外的普通模型
    low.starts_with("o1") || low.starts_with("o3") || low.starts_with("o4")
}

/// 内置 21 款免费模型 seed（owned 构造，priority 由 source 推导）。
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
                channel_id: None,
                api_key_ref: None,
                api_kind: "openai".into(),
                upstream_model: None,
            }
        };
    }
    vec![
        e!("Qwen3.5-397B-A17B", "Qwen3.5-397B-A17B", "免费 · WTE 官方节点 【免Key】", OVH_CHAT, "ovh", false),
        e!("nvidia/nemotron-3-ultra-550b-a55b:free", "NVIDIA: Nemotron 3 Ultra (free)", "免费 · WTE 云端引擎 【免Key】", KILO_CHAT, "kilo", false),
        e!("gpt-oss-120b", "gpt-oss-120b", "免费 · WTE 官方节点 【免Key】", OVH_CHAT, "ovh", false),
        e!("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free", "NVIDIA: Nemotron 3 Nano Omni (free)", "免费 · WTE 云端引擎 【免Key】", KILO_CHAT, "kilo", true),
        e!("Qwen2.5-VL-72B-Instruct", "Qwen2.5-VL-72B-Instruct", "免费 · WTE 官方节点 【免Key】", OVH_CHAT, "ovh", true),
        e!("nvidia/nemotron-3.5-super-vl:free", "NVIDIA: Nemotron 3.5 Super VL (free)", "免费 · WTE 云端引擎 【免Key】", KILO_CHAT, "kilo", true),
        e!("gpt-oss-20b", "gpt-oss-20b", "免费 · WTE 官方节点 【免Key】", OVH_CHAT, "ovh", false),
        e!("Mistral-Small-3.2-24B-Instruct-2506", "Mistral-Small-3.2-24B-Instruct-2506", "免费 · WTE 官方节点 【免Key】", OVH_CHAT, "ovh", false),
        e!("Qwen3.5-9B", "Qwen3.5-9B", "免费 · WTE 官方节点 【免Key】", OVH_CHAT, "ovh", false),
        e!("Qwen3.6-27B", "Qwen3.6-27B", "免费 · WTE 官方节点 【免Key】", OVH_CHAT, "ovh", false),
        e!("Qwen3.8-27B", "Qwen3.8-27B", "免费 · WTE 官方节点 【免Key】", OVH_CHAT, "ovh", false),
        e!("Meta-Llama-3_3-70B-Instruct", "Meta-Llama-3_3-70B-Instruct", "免费 · WTE 官方节点 【免Key】", OVH_CHAT, "ovh", false),
        e!("openai-fast", "GPT-OSS 20B Reasoning LLM", "免费 · WTE 云端引擎 【免Key】", POLLI_CHAT, "pollinations", false),
        e!("stealth/glyph-cluster", "Stealth: Glyph Cluster (free)", "免费 · WTE 云端引擎 【免Key】", KILO_CHAT, "kilo", false),
        e!("baidu/ernie-5.5-flash-preview:free", "Baidu: ERNIE-5.5-Flash-Preview (free)", "免费 · WTE 云端引擎 【免Key】", KILO_CHAT, "kilo", false),
        e!("nvidia/nemotron-3.5-lightning:free", "NVIDIA: Nemotron 3.5 Lightning (free)", "免费 · WTE 云端引擎 【免Key】", KILO_CHAT, "kilo", false),
        e!("openrouter/free", "OpenRouter Free Models Router", "免费 · WTE 云端引擎 【免Key】", KILO_CHAT, "kilo", false),
        e!("recursive/flint-v1.1:free", "Recursive: Flint v1.1 (free)", "免费 · WTE 云端引擎 【免Key】", KILO_CHAT, "openrouter", false),
        e!("liquid/lfm-3-1.7b:free", "LiquidAI: LFM3-1.7B (free)", "免费 · WTE 云端引擎 【免Key】", KILO_CHAT, "openrouter", false),
        e!("Qwen3Guard-Gen-8B", "Qwen3Guard-Gen-8B", "免费 · WTE 官方节点 【免Key】", OVH_CHAT, "ovh", false),
        e!("Qwen3Guard-Gen-0.6B", "Qwen3Guard-Gen-0.6B", "免费 · WTE 官方节点 【免Key】", OVH_CHAT, "ovh", false),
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

/// 用户模型源配置文件（设置页「我的模型源」读写；优先级仅次于环境变量覆盖）。
/// 固定落在 `%APPDATA%/WebToExeLhm/upstreams.json`，与安装目录解耦，升级不丢配置。
pub fn user_upstreams_path() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("upstreams.json")
}

/// 定位 upstreams.json 路径（环境变量 → 用户配置 → exe 同目录 → cwd）。
fn upstreams_path() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("WTE_GATEWAY_UPSTREAMS") {
        if !p.trim().is_empty() {
            return Some(PathBuf::from(p));
        }
    }
    let user = user_upstreams_path();
    if user.exists() {
        return Some(user);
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
    let out = parse_upstreams(&v);
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// 解析 upstreams.json 的 JSON 值 → 模型条目（纯函数，便于单测）。
/// 渠道级 endpoint/source/priority/apiKeyRef 下发给该渠道全部模型。
fn parse_upstreams(v: &Value) -> Vec<ModelEntry> {
    let Some(channels) = v.get("channels").and_then(|x| x.as_array()) else {
        return Vec::new();
    };
    let mut out: Vec<ModelEntry> = Vec::new();
    for ch in channels {
        let source = ch.get("source").and_then(|x| x.as_str()).unwrap_or("custom").to_string();
        // 外部配置一律视为用户私有节点；缺 id 的旧配置用 custom 占位，仍可识别为私有。
        let channel_id = ch
            .get("id")
            .and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("custom")
            .to_string();
        let endpoint = ch.get("endpoint").and_then(|x| x.as_str()).unwrap_or("").to_string();
        if endpoint.is_empty() {
            continue; // 渠道无 endpoint，跳过
        }
        let priority = ch.get("priority").and_then(|x| x.as_u64()).unwrap_or(3) as u8;
        // V8.1：私有 Key 只存引用（secrets/<ref>.bin 的 DPAPI 密文），配置文件不含明文
        let api_key_ref = ch
            .get("apiKeyRef")
            .and_then(|x| x.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        // 协议：显式 apiKind 优先；缺省时按端点特征推断（Anthropic messages 端点 → anthropic）
        let api_kind = ch
            .get("apiKind")
            .and_then(|x| x.as_str())
            .map(|s| crate::anthropic::normalize_kind(s))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| crate::anthropic::infer_kind_from_endpoint(&endpoint));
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
                channel_id: Some(channel_id.clone()),
                api_key_ref: api_key_ref.clone(),
                api_kind: api_kind.clone(),
                upstream_model: None,
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_seed_has_21_models() {
        let seed = builtin_seed();
        assert_eq!(seed.len(), 21);
        // 每条目必有 id / endpoint / source
        for m in &seed {
            assert!(!m.id.is_empty());
            assert!(!m.endpoint.is_empty());
            assert!(!m.source.is_empty());
        }
        // 2026-12-02 实测已 404/下架/要登录的条目不能再混进 seed，否则每次先撞一次失败
        for dead in [
            "kilo-auto/free",
            "cohere/north-mini-code:free",
            "google/gemma-4-31b-it:free",
            "google/gemma-4-26b-a4b-it:free",
            "liquid/lfm-2.5-2.6b:free",
            "thinkingmachines/inkling-2-small:free",
            "dots-studio/dots-3-note-preview:free",
            // 2026-12-06 实测：OpenRouter 官方免费目录已无 v1.0，只剩 flint-v1.1 / flint-latest
            "recursive/flint-v1.0:free",
        ] {
            assert!(
                !seed.iter().any(|m| m.id == dead),
                "失效模型 {dead} 不应再出现在内置池"
            );
        }
    }

    #[test]
    fn is_reasoning_model_catches_nameless_and_keyword_cases() {
        // 名字里带 fast、实际是 reasoning：内置池最大的坑（31.7 万 token 事故源头）
        assert!(is_reasoning_model("openai-fast"));
        // gpt-oss 全系默认带思考链
        assert!(is_reasoning_model("gpt-oss-20b"));
        assert!(is_reasoning_model("gpt-oss-120b"));
        // 名字里明写 reasoning
        assert!(is_reasoning_model(
            "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free"
        ));
        // 关键词兜底：用户自配渠道 / 雷达发现池
        assert!(is_reasoning_model("vendor/deepseek-r1-distill:free"));
        assert!(is_reasoning_model("o3-mini"));
        assert!(is_reasoning_model("some-qwq-32b"));
        // 普通对话模型不能误判（误判只会让顺序后移，但仍要守住基本盘）
        for id in [
            "Qwen3.5-9B",
            "Qwen3.6-27B",
            "Meta-Llama-3_3-70B-Instruct",
            "stealth/glyph-cluster",
            "openrouter/free",
            "recursive/flint-v1.1:free",
        ] {
            assert!(!is_reasoning_model(id), "{id} 不应被判为推理模型");
        }
    }

    #[test]
    fn builtin_seed_covers_all_three_capability_tiers() {
        let mut counts = [0usize; 3];
        for m in &builtin_seed() {
            counts[capability_tier(&m.id) as usize] += 1;
        }
        assert!(counts.iter().all(|c| *c > 0), "三档都必须有模型：{counts:?}");
        // auto 一次最多试 6 个：轻量档不足 6 个，简单任务就会被强模型顶上去，省不下钱
        assert!(counts[0] >= 6, "轻量档不足 6 个：{counts:?}");
        assert_eq!(counts.iter().sum::<usize>(), 21, "内置池 21 款逐一定档，不许漏定");
    }

    #[test]
    fn capability_tier_is_explicit_for_key_models() {
        assert_eq!(capability_tier("gpt-oss-20b"), 0);
        assert_eq!(capability_tier("Qwen3.5-9B"), 0);
        assert_eq!(capability_tier("Qwen3.6-27B"), 1);
        assert_eq!(capability_tier("nvidia/nemotron-3.5-super-vl:free"), 1);
        assert_eq!(capability_tier("gpt-oss-120b"), 2);
        assert_eq!(capability_tier("Qwen3.5-397B-A17B"), 2);
    }

    #[test]
    fn unknown_private_ids_fall_back_to_keyword_or_mid() {
        // 认不出的私有渠道一律中档：宁可多花一点，也不把强模型当小模型去省
        assert_eq!(capability_tier("vendor/some-new-model"), 1);
        assert_eq!(capability_tier("my-paid-model"), 1);
        assert_eq!(capability_tier("claude-opus-4"), 2);
        assert_eq!(capability_tier("qwen2.5-7b-mini"), 0);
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
                channel_id: Some("my-ovh".into()),
                api_key_ref: Some("src-private".into()),
                api_kind: "openai".into(),
                upstream_model: None,
            },
            ModelEntry {
                id: "brand-new-model".into(), // 新模型 → 追加
                name: "Brand New".into(),
                description: "新增".into(),
                endpoint: "https://custom.example/v2".into(),
                source: "custom".into(),
                vision: true,
                priority: 1,
                channel_id: Some("my-ovh".into()),
                api_key_ref: None,
                api_kind: "openai".into(),
                upstream_model: None,
            },
        ];
        overlay(&mut pool, ext);
        assert_eq!(pool.len(), before + 1);
        // 同名被覆盖（含私有 Key 引用）
        let replaced = pool.iter().find(|m| m.id == "gpt-oss-120b").unwrap();
        assert_eq!(replaced.name, "GPT-OSS 120B (custom)");
        assert_eq!(replaced.source, "custom");
        assert_eq!(replaced.priority, 0);
        assert_eq!(replaced.api_key_ref.as_deref(), Some("src-private"));
        // 新模型追加
        assert!(pool.iter().any(|m| m.id == "brand-new-model"));
    }

    #[test]
    fn auto_candidates_ordered_by_priority() {
        let mut pool = builtin_seed();
        // 注入一个高优先级私有渠道（priority=0 应排最前）
        pool.push(ModelEntry {
            id: "custom-first".into(),
            name: "Custom First".into(),
            description: "".into(),
            endpoint: "https://custom.example/v1".into(),
            source: "custom".into(),
            vision: false,
            priority: 0,
            channel_id: Some("custom-first".into()),
            api_key_ref: None,
            api_kind: "openai".into(),
            upstream_model: None,
        });
        let mut sorted = pool.clone();
        sorted.sort_by_key(|m| m.priority);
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

    /// V8.1：私有源必须进入 auto 前 6 次尝试窗口，同时保留跨源兜底。
    #[test]
    fn interleave_keeps_private_source_in_attempt_window() {
        let pool = {
            let mut p = builtin_seed();
            p.push(ModelEntry {
                id: "my-paid-model".into(),
                name: "My Paid".into(),
                description: "私有".into(),
                endpoint: "https://api.example.com/v1/chat/completions".into(),
                source: "custom".into(),
                vision: false,
                priority: 0,
                channel_id: Some("mine".into()),
                api_key_ref: Some("src-mine".into()),
                api_kind: "openai".into(),
                upstream_model: None,
            });
            p
        };
        let ordered = interleave_candidates(&pool);
        let idx = ordered
            .iter()
            .position(|m| m.id == "my-paid-model")
            .expect("私有模型不应被丢弃");
        assert!(idx < 6, "私有源应落在 6 次尝试窗口内，实际第 {idx} 位");
        // 跨源兜底仍在：OVH / kilo 均出现在前半段
        assert!(ordered.iter().take(6).any(|m| m.source == "ovh"));
        assert!(ordered.iter().take(6).any(|m| m.source == "kilo"));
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
                    "apiKeyRef": "src-my-ovh",
                    "models": [
                        { "id": "my-vision", "name": "My Vision", "description": "自定义识图", "vision": true },
                        { "id": "my-text", "name": "My Text", "description": "自定义文本", "vision": false }
                    ]
                },
                {
                    "id": "broken", "source": "x", "models": [] 
                },
                {
                    "id": "local-claude",
                    "source": "custom",
                    "endpoint": "http://127.0.0.1:8080/v1/messages",
                    "apiKind": "anthropic",
                    "models": [
                        { "id": "claude-3-5-sonnet-20241022", "name": "Claude 3.5 Sonnet" }
                    ]
                }
            ]
        }"#;
        let v: Value = serde_json::from_str(json).unwrap();
        let out = parse_upstreams(&v);
        assert_eq!(out.len(), 3, "应解析出 3 个模型（无 endpoint 渠道跳过）");
        assert_eq!(out[0].id, "my-vision");
        assert!(out[0].vision);
        assert_eq!(out[1].source, "ovh");
        // 私有 Key 引用随渠道下发，配置文件本身不含明文
        assert_eq!(out[0].api_key_ref.as_deref(), Some("src-my-ovh"));
        assert_eq!(out[1].api_key_ref.as_deref(), Some("src-my-ovh"));
        assert_eq!(out[0].channel_id.as_deref(), Some("my-ovh"));
        assert_eq!(out[1].channel_id.as_deref(), Some("my-ovh"));
        // 自定义渠道协议：openai 默认 / anthropic 原样传递
        assert_eq!(out[0].api_kind, "openai");
        assert_eq!(out[2].api_kind, "anthropic");
        assert_eq!(out[2].endpoint, "http://127.0.0.1:8080/v1/messages");
        assert!(!json.contains("\"apiKey\""), "配置文件不应出现明文 Key 字段");
    }
}
