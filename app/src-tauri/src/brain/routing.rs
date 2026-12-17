//! 通道路由与熔断：自动择优（`auto` 模式）的选路、健康度评分、402 冻结与轮询环。
//!
//! 从 `brain.rs`（God File）切出的第二块边界（2026-12-17，紧接 `free_pool.rs`）：
//! 这里只回答"这一条请求该发给哪个 Provider"，不碰请求体构造与 SSE 解析。
//!
//! 依赖父模块（`use super::*`）：`Provider` / `BrainConfig` / `diag` / `host_of` /
//! `is_local_host` / `AUTO_PROVIDER_MARKER`，以及 `free_pool::free_pool_cfg`（无 Key 落到内置免费池）。
//!
//! 冻结落盘：`%APPDATA%/WebToExeLhm/provider_block.json`（TTL 600s，重启后依然生效）。

use super::*;

// —— 自动择优路由（active_provider_id == "auto"）——
// 请求时按任务类型（文本 / 多模态）+ 通道健康度动态选一条，而不是配置加载时锁死第一条。

#[derive(Clone, Copy, Default)]
pub(super) struct ApiProviderStat {
    success: u32,
    fail: u32,
    total_latency_ms: u64,
}

pub(super) static API_PROVIDER_STATS: OnceLock<Mutex<HashMap<String, ApiProviderStat>>> = OnceLock::new();

pub(super) fn api_provider_stats() -> &'static Mutex<HashMap<String, ApiProviderStat>> {
    API_PROVIDER_STATS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 记录一次通道请求结果（成功/失败 + 总延迟），供自动择优评分。
pub(super) fn record_api_provider(id: &str, ok: bool, latency_ms: u64) {
    if id.is_empty() || id == AUTO_PROVIDER_MARKER {
        return;
    }
    let mut map = api_provider_stats().lock().unwrap_or_else(|e| e.into_inner());
    let s = map.entry(id.to_string()).or_default();
    if ok {
        s.success += 1;
    } else {
        s.fail += 1;
    }
    s.total_latency_ms += latency_ms;
}

/// 健康度评分：成功率优先、平均延迟次之；无记录返回 0（按配置顺序兜底）。
///
/// 【为什么必须扣「净失败数」】原公式 `(succ_rate*1000 - latency/100).max(0.0)` 把
/// 「试过但全失败」和「从没试过」都算成 0 分，并列时按配置顺序取第一个 —— 于是自动择优
/// 永远撞在列表第一条欠费通道上，每次都 402、次次重试还是它。净失败（fail 超出 success
/// 的部分）必须显式扣分，才能让「刚失败过的通道」真实低于「没试过的通道」。
///
/// 说明：`auto_route_cfg` 目前走**轮询环**（`auto_channel_ring`）而不是评分择优，
/// 所以本函数当前只有单元测试在用（`dead_code` 仅指非测试构建）——保留是因为
/// 「按健康度择优」是既定路线，评分公式已被 402 事故验证过，删了要重新踩一遍。
#[allow(dead_code)]
pub(super) fn provider_score(id: &str) -> i64 {
    let map = api_provider_stats().lock().unwrap_or_else(|e| e.into_inner());
    let Some(s) = map.get(id) else { return 0 };
    let total = s.success + s.fail;
    if total == 0 {
        return 0;
    }
    let succ_rate = s.success as f64 / total as f64;
    let avg_latency = s.total_latency_ms as f64 / total as f64;
    let net_fail = s.fail.saturating_sub(s.success) as f64;
    // 下限 -1200：失败通道沉底但留一口气，等它恢复成功后靠 success 自然回升
    (succ_rate * 1000.0 - avg_latency / 100.0 - net_fail * 120.0)
        .round()
        .max(-1200.0) as i64
}

/// 402 / 余额不足是**账户级终态**，重试无意义。命中即冻结该通道，
/// 否则自动择优在重试链里会反复选回同一条欠费通道（实测硅基流动 402 连撞）。
/// **冻结要落盘**：只存内存的话重启软件第一条请求又会撞一次欠费通道，
/// 用户看到的就是「每次开机第一条都失败」。
pub(super) static PROVIDER_BLOCK: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();

/// 冻结时长：10 分钟。太短会继续白烧请求，太长会让刚充值的通道迟迟回不来。
pub(super) const PROVIDER_BLOCK_TTL_SECS: u64 = 600;

pub(super) fn now_unix_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub(super) fn block_store_path() -> std::path::PathBuf {
    crate::toolchain::manager::app_data_root().join("provider_block.json")
}

pub(super) fn load_blocks() -> HashMap<String, u64> {
    let Ok(raw) = std::fs::read_to_string(block_store_path()) else {
        return HashMap::new();
    };
    serde_json::from_str::<HashMap<String, u64>>(&raw).unwrap_or_default()
}

pub(super) fn save_blocks(map: &HashMap<String, u64>) {
    if let Ok(raw) = serde_json::to_string_pretty(map) {
        let _ = std::fs::write(block_store_path(), raw);
    }
}

pub(super) fn provider_block() -> &'static Mutex<HashMap<String, u64>> {
    PROVIDER_BLOCK.get_or_init(|| Mutex::new(load_blocks()))
}

pub(super) fn block_provider(id: &str) {
    let id = id.trim();
    if id.is_empty() || id == AUTO_PROVIDER_MARKER {
        return;
    }
    let mut map = provider_block().lock().unwrap_or_else(|e| e.into_inner());
    map.insert(id.to_string(), now_unix_secs());
    save_blocks(&map);
    drop(map);
    diag(&format!(
        "[brain] 通道冻结 {id}（上游余额不足 / 402，{PROVIDER_BLOCK_TTL_SECS}s 内自动择优不再选它）"
    ));
}

pub(super) fn is_provider_blocked(id: &str) -> bool {
    let id = id.trim();
    if id.is_empty() {
        return false;
    }
    let mut map = provider_block().lock().unwrap_or_else(|e| e.into_inner());
    let Some(t) = map.get(id).copied() else {
        return false;
    };
    if now_unix_secs().saturating_sub(t) >= PROVIDER_BLOCK_TTL_SECS {
        map.remove(id);
        save_blocks(&map);
        return false;
    }
    true
}

/// 按「实际发出去的地址」反查 Provider 并冻结。路由后的 cfg 顶层 base_url 已被换成
/// 命中通道的地址，providers 列表保持原样，所以这里能准确认出是谁欠费。
pub(super) fn block_by_base(cfg: &BrainConfig, base: &str) {
    let b = base.trim().trim_end_matches('/').to_lowercase();
    if b.is_empty() {
        return;
    }
    if let Some(p) = cfg
        .providers
        .iter()
        .find(|p| p.base_url.trim().trim_end_matches('/').to_lowercase() == b)
    {
        block_provider(&p.id);
        return;
    }
    // 地址没对上时退回 active id（非 auto 场景一定对得上）
    let active = cfg.active_provider_id.trim();
    if !active.is_empty() && active != AUTO_PROVIDER_MARKER {
        block_provider(active);
    }
}

/// 成功即解冻：用户充值/改 Key 后不必等 TTL 到期，下一次轮询立刻能轮到它。
pub(super) fn unblock_provider(id: &str) {
    let id = id.trim();
    if id.is_empty() {
        return;
    }
    let mut map = provider_block().lock().unwrap_or_else(|e| e.into_inner());
    if map.remove(id).is_some() {
        save_blocks(&map);
        drop(map);
        diag(&format!("[brain] 通道解冻 {id}（请求已成功）"));
    }
}

/// 自动模式的轮询游标：每条请求都往后挪一格，保证所有通道被轮流使用，
/// 而不是永远压在配置顺序第一条上。
pub(super) static AUTO_CURSOR: AtomicUsize = AtomicUsize::new(0);

/// 轮询环：从当前游标开始，把所有「有 Key 且未被冻结」的通道按顺序排一圈。
/// 返回空表示没有可用通道（调用方落内置免费池）。
pub(super) fn auto_channel_ring(cfg: &BrainConfig) -> Vec<Provider> {
    let all: Vec<&Provider> = cfg
        .providers
        .iter()
        .filter(|p| !p.api_key.trim().is_empty())
        .collect();
    if all.is_empty() {
        return Vec::new();
    }
    // 冻结的排到最后而不是直接剔除：全都冻结时仍有一条能试，不至于空转
    let mut live: Vec<&Provider> = Vec::new();
    let mut blocked: Vec<&Provider> = Vec::new();
    for p in all {
        if is_provider_blocked(p.id.as_str()) {
            blocked.push(p);
        } else {
            live.push(p);
        }
    }
    if live.is_empty() {
        // 全冻结：解除本轮所有冻结再轮到它，否则永远没人试、通道再也不会恢复
        for p in &blocked {
            unblock_provider(&p.id);
        }
        live = blocked;
    }
    // 自有 API 通道（非本地）优先，本地免费网关排最后：用户明确「我走自己的 API」，
    // 免费池额度本来就有限，不该排在自有 Key 前面先被撞掉。
    live.sort_by_key(|p| {
        let host = host_of(&format!("{}/chat/completions", p.base_url.trim()));
        if is_local_host(&host) {
            1
        } else {
            0
        }
    });
    // 分段轮换：只在「自有 API 组」内轮转，本地免费网关固定压在最后，
    // 否则旋转会把免费池转到队首，又变成先烧免费额度。
    let split = live
        .iter()
        .position(|p| {
            let host = host_of(&format!("{}/chat/completions", p.base_url.trim()));
            is_local_host(&host)
        })
        .unwrap_or(live.len());
    let mut ring: Vec<Provider> = Vec::with_capacity(live.len());
    if split > 0 {
        let start = AUTO_CURSOR.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % split;
        for i in 0..split {
            ring.push(live[(start + i) % split].clone());
        }
    }
    for p in &live[split..] {
        ring.push((*p).clone());
    }
    diag(&format!(
        "[brain] auto 轮询环 -> {}",
        ring.iter()
            .map(|p| p.name.as_str())
            .collect::<Vec<_>>()
            .join(" → ")
    ));
    ring
}

/// 把配置定到某条通道：**同时改写 active_provider_id**，避免下游 auto_route_cfg 再选一次。
pub(super) fn route_to_provider(cfg: &BrainConfig, p: &Provider) -> BrainConfig {
    let mut out = cfg.clone();
    out.base_url = p.base_url.trim().to_string();
    out.model = p.model.trim().to_string();
    out.api_key = p.api_key.trim().to_string();
    out.api_kind = p.api_kind.clone();
    out.active_provider_id = p.id.clone();
    out
}

/// 请求是否带图片（多模态）——纯文本启发式，作为第一版的路由依据。
pub(super) fn is_multimodal_request(user: &str) -> bool {
    let u = user.to_ascii_lowercase();
    u.contains("data:image")
        || u.contains("base64,")
        || u.contains("![")
        || u.contains("image_url")
        || u.contains("图片")
        || u.contains("截图")
        || u.contains("识别图")
        || u.contains("看图")
        || u.contains("多模态")
}

/// 模型名是否支持多模态（vision）——按命名启发式，后续可改为配置标注。
pub(super) fn model_supports_vision(model: &str) -> bool {
    let m = model.to_ascii_lowercase();
    m.contains("vl")
        || m.contains("vision")
        || m.contains("gpt-4o")
        || m.contains("gpt-4.1")
        || m.contains("gemini")
        || m.contains("claude-3")
        || m.contains("claude-4")
        || m.contains("doubao")
}

/// 本地网关（127.0.0.1 / localhost）：只做文本代理，没有读图能力。
pub(super) fn is_local_gateway(base: &str) -> bool {
    let b = base.to_ascii_lowercase();
    b.contains("127.0.0.1") || b.contains("localhost")
}

/// 自动择优选通道：多模态任务优先 vision 模型；同池内按健康度评分取最优。
///
/// 与 `provider_score` 同状态：实际路由走轮询环，这条「评分择优」路径目前只在单测里跑，
/// 作为后续「按健康度择优」的现成实现保留（vision 筛选逻辑已被 `auto_route_cfg` 复刻）。
#[allow(dead_code)]
pub(super) fn auto_pick_provider<'a>(cfg: &'a BrainConfig, user: &str) -> Option<&'a Provider> {
    let all: Vec<&Provider> = cfg
        .providers
        .iter()
        .filter(|p| !p.api_key.trim().is_empty())
        .collect();
    if all.is_empty() {
        return None;
    }
    // 402/余额不足被冻结的通道本轮不参与择优，否则每次重试都会选回同一条欠费通道
    let mut filled: Vec<&Provider> = all
        .iter()
        .copied()
        .filter(|p| !is_provider_blocked(p.id.as_str()))
        .collect();
    // 全被冻结时不能空转：退回全量按健康度选，宁可再撞一次也不能无通道可用
    if filled.is_empty() {
        filled = all;
    }
    let need_vision = is_multimodal_request(user);
    let pool: Vec<&Provider> = if need_vision {
        let vis: Vec<&Provider> = filled
            .iter()
            .copied()
            .filter(|p| model_supports_vision(&p.model))
            .collect();
        if vis.is_empty() { filled } else { vis }
    } else {
        filled
    };
    // 分数相等时保持配置顺序（取第一个最高分），避免同分时跳到列表末尾
    let mut best: Option<&Provider> = None;
    let mut best_score = i64::MIN;
    for p in pool {
        let s = provider_score(&p.id);
        if s > best_score {
            best_score = s;
            best = Some(p);
        }
    }
    best
}

/// 自动择优的配置副本：auto 模式下按**轮询环**取当前这一条，其余字段不变。
/// 一条已填 Key 的通道都没有时，落到内置免费池（免 Key 免配置）——不能把自动模式打成空地址。
pub(super) fn auto_route_cfg(cfg: &BrainConfig, user: &str) -> BrainConfig {
    if cfg.active_provider_id.trim() != AUTO_PROVIDER_MARKER {
        return cfg.clone();
    }
    let mut ring = auto_channel_ring(cfg);
    if ring.is_empty() {
        // 没有一条已填 Key 的通道：这里决定「免费算力从哪来」
        if free_pool_route(cfg) == FreePoolRoute::Gateway {
            diag("[brain] auto-route -> 本地网关免费算力（free_pool_mode=gateway，不直连境外匿名池）");
            return gateway_free_cfg(cfg);
        }
        diag("[brain] auto-route -> 内置免费池（没有已填 Key 的通道）");
        return free_pool_cfg(cfg);
    }
    // 多模态请求优先 vision 通道，但**不破坏轮询**：在环内筛，筛空了就按原环走
    if is_multimodal_request(user) {
        let vis: Vec<Provider> = ring
            .iter()
            .filter(|p| model_supports_vision(&p.model))
            .cloned()
            .collect();
        if !vis.is_empty() {
            ring = vis;
        }
    }
    let p = &ring[0];
    diag(&format!("[brain] auto-route -> {} / {}", p.name, p.model));
    route_to_provider(cfg, p)
}
