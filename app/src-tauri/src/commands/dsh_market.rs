//! DSH Market（dsh 生态社区插件市场）索引接入「技能发现」体系。
//!
//! 数据源：DSH Market format 1 索引 JSON（免 Key，索引内容 CC BY 4.0，署名 dsh.so）
//!   - `https://cdn.dsh.so/market/top-rank.json`（精选 ~1200 条，858KB）
//!   - `https://cdn.dsh.so/market/index.json`（全量 ~10k 条，7MB 级）
//!
//! ## 设计红线
//!   1. **只在 Rust 侧拉取 + 解析 + 精简**：条目压到 ~300B 的 `DshPluginLite`，
//!      绝不把 858KB/7MB 原始 JSON 透传给前端；
//!   2. **双层缓存**：内存 300s（进程级单例）→ 磁盘 `%APPDATA%/WebToExeLhm/cache/dsh/{source}.json`
//!      （`.tmp` + rename 原子写）；网络失败回退过期磁盘文件并标 `stale: true`；
//!   3. **HTTP 必须直接 200**：no_proxy 境外直连（对齐 plugins.rs 502 修复先例）+
//!      `redirect::Policy::none()`（DSH 规范要求，遇重定向直接报 `DSH_REDIRECT`）；
//!   4. **只读元数据，绝不执行安装**：npm 源接入由前端走 `api_to_plugin`
//!      （`npx -y <name>@<version>` 生成 MCP 插件），本模块不 spawn 任何进程。
//!
//! 单测注入点：`load_index_impl` 的 `cache_dir`（tempdir）与 `mock_fetch`（不碰真实网络）。

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/// DSH 索引两源（白名单：同时用作磁盘缓存文件名，杜绝路径注入）。
pub const SOURCE_TOP_RANK: &str = "top-rank";
pub const SOURCE_INDEX: &str = "index";
const SOURCES_ALLOWED: [&str; 2] = [SOURCE_TOP_RANK, SOURCE_INDEX];

const BASE_URL: &str = "https://cdn.dsh.so/market";
/// 内存缓存 TTL（对齐上游 Cache-Control: max-age=300）
const MEMORY_TTL_SECS: u64 = 300;
/// 磁盘缓存 TTL（同上游；过期文件仅在断网时作 stale 回退）
const DISK_TTL_SECS: u64 = 300;
/// 单次请求超时
const FETCH_TIMEOUT_SECS: u64 = 15;
/// 关键词最多透传 5 个（控制条目体积）
const KEYWORDS_MAX: usize = 5;
/// 搜索结果上限
const SEARCH_LIMIT_MAX: usize = 50;
/// 分页大小上限
const PAGE_SIZE_MAX: u32 = 100;

// ---------------------------------------------------------------------------
// 数据结构（camelCase，对齐前端 GithubRepoCandidate 风格）
// ---------------------------------------------------------------------------

/// 精简条目（~300B）：只保留「技能发现」列表/搜索所需元数据。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DshPluginLite {
    /// DSH 包名（npm 包名 / git 仓库名），唯一标识
    pub name: String,
    /// 标题（本地化 zh 优先，en 回退）
    pub title: String,
    /// 描述（本地化 zh 优先，en 回退）
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub author: String,
    /// 分类（metadata.category；空 = 未分类）
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub keywords: Vec<String>,
    /// 风险/验证标签：risk-low / install-verified / install-unverified / risk-*
    #[serde(default)]
    pub labels: Vec<String>,
    /// 首选来源：npm（可一键 npx 接入）/ git（引导去仓库页）
    #[serde(default)]
    pub source_type: String,
    /// 最新版本号（publishTimestamp 最大的一条）
    #[serde(default)]
    pub latest_version: String,
    /// 最新版本发布时刻（Unix 秒）
    #[serde(default)]
    pub latest_publish_ts: u64,
    #[serde(default)]
    pub repository_url: String,
    #[serde(default)]
    pub stars: u64,
    #[serde(default)]
    pub downloads: u64,
    #[serde(default)]
    pub rank: u64,
}

/// 防线三 · MCP 插件隔离：DSH 插件风险分级（供前端标红与接入拦截）。
///
/// DSH 市场约定 labels 语义：`risk-low` / `install-verified`（已验证安装）/
/// `install-unverified`（未验证）/ `risk-*`（其他风险标签）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PluginRisk {
    /// 高危：请求最高级 Shell 权限 / 疑似后门 → 标红拒绝接入
    High,
    /// 低危：已验证或明确标 risk-low → 放行
    Low,
    /// 未验证：需用户谨慎确认
    Unverified,
}

/// 按 DSH labels 判定插件风险级别（纯函数，防线三高危拦截的判定底座）。
pub fn plugin_risk(labels: &[String]) -> PluginRisk {
    let has = |k: &str| labels.iter().any(|l| l.eq_ignore_ascii_case(k));
    if has("risk-high") || has("risk-dangerous") || has("risk-malicious") {
        return PluginRisk::High;
    }
    if has("risk-low") || has("install-verified") {
        return PluginRisk::Low;
    }
    if has("install-unverified")
        || labels
            .iter()
            .any(|l| l.to_ascii_lowercase().starts_with("risk-"))
    {
        return PluginRisk::Unverified;
    }
    PluginRisk::Low
}

/// 防线三：插件是否属高危（请求最高级 Shell / 后门嫌疑），应标红拒绝接入。
pub fn plugin_is_high_risk(labels: &[String]) -> bool {
    plugin_risk(labels) == PluginRisk::High
}

/// 版本条目（详情页专用，不进列表/搜索传输体）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DshVersionInfo {
    pub version: String,
    #[serde(rename = "publishTimestamp", default)]
    pub publish_ts: u64,
    /// npm / git
    #[serde(default)]
    pub source_type: String,
    /// git 源的仓库地址（npm 源无此字段）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    /// DSH 宿主版本要求（engines.dsh）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engines_dsh: Option<String>,
}

/// 单插件详情：精简条目 + 全部版本（发布时间倒序）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DshPluginDetail {
    #[serde(flatten)]
    pub lite: DshPluginLite,
    pub versions: Vec<DshVersionInfo>,
}

/// 分页列表页。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DshMarketPage {
    /// 固定 1（DSH format 1；解析时强校验）
    pub format: u32,
    /// 索引标题（本地化）
    pub title: String,
    /// 分类目录（供前端下拉筛选）
    pub categories: Vec<String>,
    /// 过滤后的总条数
    pub total: usize,
    pub page: u32,
    pub page_size: u32,
    pub plugins: Vec<DshPluginLite>,
    /// 索引拉取/落盘时刻（Unix 秒）
    pub cached_at: u64,
    /// true = 命中缓存（内存或磁盘）
    pub cache_hit: bool,
    /// true = 网络失败，回退了过期磁盘缓存（前端可提示「数据可能过期」）
    pub stale: bool,
}

/// 解析后的整份索引（内存缓存单位）。
#[derive(Debug, Clone)]
struct DshIndex {
    title: String,
    categories: Vec<String>,
    plugins: Vec<DshPluginLite>,
    /// name → 全部版本（详情命令用；不进列表/搜索传输体）
    versions_map: HashMap<String, Vec<DshVersionInfo>>,
}

/// 磁盘缓存文件结构（`cache/dsh/{source}.json`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DshCacheFile {
    fetched_at: u64,
    title: String,
    categories: Vec<String>,
    plugins: Vec<DshPluginLite>,
    versions_map: HashMap<String, Vec<DshVersionInfo>>,
}

/// 内存缓存条目（进程级单例，MEMORY_TTL_SECS 内直接命中）。
struct MemEntry {
    fetched_at: Instant,
    fetched_at_unix: u64,
    index: DshIndex,
}

static MEM_CACHE: tokio::sync::Mutex<Option<MemEntry>> = tokio::sync::Mutex::const_new(None);

/// 加载结果（内部）：索引 + 缓存元信息。
#[derive(Debug, Clone)]
struct CachedIndex {
    index: DshIndex,
    cached_at: u64,
    cache_hit: bool,
    stale: bool,
}

/// 网络层失败（code 直接映射 AppError.code，便于区分 DSH_REDIRECT / DSH_FETCH）。
struct FetchFail {
    code: &'static str,
    msg: String,
}

impl FetchFail {
    fn new(code: &'static str, msg: impl Into<String>) -> Self {
        Self {
            code,
            msg: msg.into(),
        }
    }
}

// ---------------------------------------------------------------------------
// 解析（纯函数，单测目标）
// ---------------------------------------------------------------------------

/// 本地化字段取值：zh 优先（zh / zh-CN / zh-Hans），en 回退；纯字符串直接用。
fn localized_of(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::String(s) => {
            let s = s.trim();
            if s.is_empty() {
                None
            } else {
                Some(s.to_string())
            }
        }
        Value::Object(m) => {
            let get = |k: &str| {
                m.get(k)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            };
            get("zh")
                .or_else(|| get("zh-CN"))
                .or_else(|| get("zh-Hans"))
                .or_else(|| get("en"))
        }
        _ => None,
    }
}

/// 宽松数值提取：u64 / f64 / 数字字符串 → u64（负数截 0，失败给 0）。
fn num_u64(v: Option<&Value>) -> u64 {
    v.and_then(|x| {
        x.as_u64()
            .or_else(|| x.as_f64().map(|f| f.max(0.0) as u64))
            .or_else(|| x.as_str().and_then(|s| s.trim().parse().ok()))
    })
    .unwrap_or(0)
}

/// author 兼容字符串与 `{name}` 对象两种形态。
fn author_of(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Object(m)) => m
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        _ => String::new(),
    }
}

/// 解析全部版本条目并按发布时间倒序（最新在前）。
fn versions_from_value(v: &Value) -> Vec<DshVersionInfo> {
    let mut out: Vec<DshVersionInfo> = v
        .get("versions")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|ver| {
                    let version = ver.get("version")?.as_str()?.trim().to_string();
                    if version.is_empty() {
                        return None;
                    }
                    let source = ver.get("source");
                    Some(DshVersionInfo {
                        publish_ts: num_u64(ver.get("publishTimestamp")),
                        version,
                        source_type: source
                            .and_then(|s| s.get("type"))
                            .and_then(Value::as_str)
                            .unwrap_or("npm")
                            .to_string(),
                        source_url: source
                            .and_then(|s| s.get("url"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                        engines_dsh: ver
                            .get("engines")
                            .and_then(|e| e.get("dsh"))
                            .and_then(Value::as_str)
                            .map(str::to_string),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    out.sort_by(|a, b| b.publish_ts.cmp(&a.publish_ts));
    out
}

/// Value → 精简条目（纯函数）。
///
/// 容错规则：缺 `name`（或为空）的条目直接跳过（返回 None）；
/// 其余字段缺失给安全默认值，绝不让单条坏数据炸掉整份索引。
fn dsh_lite_from_value(v: &Value) -> Option<DshPluginLite> {
    let name = v.get("name").and_then(Value::as_str)?.trim().to_string();
    if name.is_empty() {
        return None;
    }

    let versions = versions_from_value(v);
    let latest = versions.first();
    let meta = v.get("metadata");
    let sort_keys = meta.and_then(|m| m.get("sortKeys"));

    let keywords: Vec<String> = meta
        .and_then(|m| m.get("keywords"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .take(KEYWORDS_MAX)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    let labels: Vec<String> = meta
        .and_then(|m| m.get("labels"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    let repository_url = v
        .get("repository")
        .and_then(|r| r.get("url"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| latest.and_then(|x| x.source_url.clone()))
        .unwrap_or_default();

    Some(DshPluginLite {
        title: localized_of(v.get("title")).unwrap_or_else(|| name.clone()),
        description: localized_of(v.get("description")).unwrap_or_default(),
        author: author_of(v.get("author")),
        category: meta
            .and_then(|m| m.get("category"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        keywords,
        labels,
        source_type: latest
            .map(|x| x.source_type.clone())
            .unwrap_or_else(|| "npm".into()),
        latest_version: latest.map(|x| x.version.clone()).unwrap_or_default(),
        latest_publish_ts: latest.map(|x| x.publish_ts).unwrap_or(0),
        repository_url,
        stars: num_u64(sort_keys.and_then(|s| s.get("stars"))),
        downloads: num_u64(sort_keys.and_then(|s| s.get("downloads"))),
        rank: num_u64(sort_keys.and_then(|s| s.get("rank"))),
        name,
    })
}

/// 解析 DSH format 1 索引原始 JSON。
///
/// - `format != 1`（含缺失）→ 拒收 `DSH_FORMAT`（规范不兼容，绝不做猜测性兼容）；
/// - 逐条容错解析，缺 name 跳过；
/// - 同名条目只保留第一份版本表。
fn parse_dsh_index(raw: &str) -> Result<DshIndex, AppError> {
    let v: Value = serde_json::from_str(raw)
        .map_err(|e| AppError::new("DSH_PARSE", format!("索引 JSON 解析失败：{e}")))?;
    if v.get("format").and_then(Value::as_i64) != Some(1) {
        return Err(AppError::new(
            "DSH_FORMAT",
            format!(
                "索引 format 不是 1，规范不兼容（实际：{:?}）",
                v.get("format").cloned().unwrap_or(Value::Null)
            ),
        ));
    }
    let meta = v.get("metadata");
    let title =
        localized_of(meta.and_then(|m| m.get("title"))).unwrap_or_else(|| "DSH 插件市场".into());
    let categories = meta
        .and_then(|m| m.get("categories"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();

    let mut versions_map = HashMap::new();
    let plugins = v
        .get("plugins")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    let lite = dsh_lite_from_value(item)?;
                    versions_map
                        .entry(lite.name.clone())
                        .or_insert_with(|| versions_from_value(item));
                    Some(lite)
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(DshIndex {
        title,
        categories,
        plugins,
        versions_map,
    })
}

/// 关键词过滤：name/title/description/author/keywords 不分大小写包含匹配；空白 query = 全部。
fn filter_dsh<'a>(plugins: &'a [DshPluginLite], query: &str) -> Vec<&'a DshPluginLite> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return plugins.iter().collect();
    }
    plugins
        .iter()
        .filter(|p| {
            p.name.to_lowercase().contains(&q)
                || p.title.to_lowercase().contains(&q)
                || p.description.to_lowercase().contains(&q)
                || p.author.to_lowercase().contains(&q)
                || p.keywords.iter().any(|k| k.to_lowercase().contains(&q))
        })
        .collect()
}

/// 索引源白名单校验（缺省 top-rank；未知源报错——source 同时用作缓存文件名）。
fn normalize_source(source: Option<&str>) -> Result<&'static str, AppError> {
    let trimmed = source.map(str::trim).filter(|s| !s.is_empty());
    match trimmed {
        None => Ok(SOURCE_TOP_RANK),
        Some(s) => SOURCES_ALLOWED
            .iter()
            .copied()
            .find(|a| a.eq_ignore_ascii_case(s))
            .ok_or_else(|| {
                AppError::new(
                    "DSH_SOURCE",
                    format!("未知索引源：{s}（可选 top-rank / index）"),
                )
            }),
    }
}

/// 索引 → 分页页（category 不分大小写精确匹配；空白 = 不过滤）。
fn build_page(
    cached: &CachedIndex,
    category: Option<&str>,
    page: u32,
    page_size: u32,
) -> DshMarketPage {
    let page = page.max(1);
    let page_size = page_size.clamp(1, PAGE_SIZE_MAX);
    let cat = category.map(str::trim).filter(|c| !c.is_empty());
    let all: Vec<DshPluginLite> = match cat {
        Some(c) => cached
            .index
            .plugins
            .iter()
            .filter(|p| p.category.eq_ignore_ascii_case(c))
            .cloned()
            .collect(),
        None => cached.index.plugins.clone(),
    };
    let total = all.len();
    let start = ((page as usize - 1) * page_size as usize).min(total);
    DshMarketPage {
        format: 1,
        title: cached.index.title.clone(),
        categories: cached.index.categories.clone(),
        total,
        page,
        page_size,
        plugins: all
            .into_iter()
            .skip(start)
            .take(page_size as usize)
            .collect(),
        cached_at: cached.cached_at,
        cache_hit: cached.cache_hit,
        stale: cached.stale,
    }
}

// ---------------------------------------------------------------------------
// 缓存（内存 300s → 磁盘 → 网络 → 过期磁盘 stale 回退）
// ---------------------------------------------------------------------------

/// 生产磁盘缓存目录：`%APPDATA%/WebToExeLhm/cache/dsh`。
fn dsh_cache_dir() -> PathBuf {
    crate::toolchain::manager::app_data_root()
        .join("cache")
        .join("dsh")
}

fn cache_file_path(cache_dir: &Path, source: &str) -> PathBuf {
    cache_dir.join(format!("{source}.json"))
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 磁盘缓存写入：`.tmp` + rename 原子写；best-effort，失败不影响主流程。
fn write_disk_cache(cache_dir: &Path, source: &str, file: &DshCacheFile) {
    if std::fs::create_dir_all(cache_dir).is_err() {
        return;
    }
    let payload = match serde_json::to_string(file) {
        Ok(s) => s,
        Err(_) => return,
    };
    let tmp = cache_dir.join(format!("{source}.json.tmp"));
    let path = cache_file_path(cache_dir, source);
    if std::fs::write(&tmp, payload).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
}

fn read_disk_cache(cache_dir: &Path, source: &str) -> Option<DshCacheFile> {
    let raw = std::fs::read_to_string(cache_file_path(cache_dir, source)).ok()?;
    serde_json::from_str(&raw).ok()
}

/// 生产 HTTP 客户端（进程级单例）：no_proxy 境外直连 + 禁止重定向 + 15s 超时。
static HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn http_client() -> &'static reqwest::Client {
    HTTP_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy() // 对齐 plugins.rs 境外直连先例：系统代理会拦掉 cdn.dsh.so
            .redirect(reqwest::redirect::Policy::none()) // DSH 规范：索引必须直接 200
            .timeout(Duration::from_secs(FETCH_TIMEOUT_SECS))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

/// 拉取索引原文。重定向 → `DSH_REDIRECT`；非 2xx / 网络错误 → `DSH_FETCH`。
async fn fetch_index_url(url: &str) -> Result<String, FetchFail> {
    let resp = http_client()
        .get(url)
        .header("accept", "application/json")
        .send()
        .await
        .map_err(|e| FetchFail::new("DSH_FETCH", format!("请求失败：{e}")))?;
    let status = resp.status();
    if status.is_redirection() {
        return Err(FetchFail::new(
            "DSH_REDIRECT",
            format!("索引地址发生重定向（{status}），违反 DSH 规范，已拒绝"),
        ));
    }
    if !status.is_success() {
        return Err(FetchFail::new(
            "DSH_FETCH",
            format!("索引返回非 2xx 状态：{status}"),
        ));
    }
    resp.text()
        .await
        .map_err(|e| FetchFail::new("DSH_FETCH", format!("读取响应体失败：{e}")))
}

/// 生产入口：真实网络 + `%APPDATA%/WebToExeLhm/cache/dsh` 磁盘缓存。
async fn load_index_in(
    cache_dir: &Path,
    source: &str,
    force: bool,
) -> Result<CachedIndex, AppError> {
    load_index_impl(cache_dir, source, force, None).await
}

/// 带注入点的索引加载核心：
///
/// 1. 内存缓存命中（300s 内且未 force）→ 直接返回；
/// 2. 磁盘缓存新鲜（300s 内且未 force）→ 返回（cache_hit）；
/// 3. 网络（或 mock）拉取 → 解析 → 落盘（.tmp+rename）→ 写内存缓存；
/// 4. 网络失败 → 过期磁盘缓存 stale 回退；两源全无 → `DSH_FETCH`/`DSH_REDIRECT`。
///
/// `mock_fetch`：Some 时不走真实网络且跳过内存缓存读写（单测与进程级单例隔离）。
async fn load_index_impl(
    cache_dir: &Path,
    source: &str,
    force: bool,
    mock_fetch: Option<Result<String, FetchFail>>,
) -> Result<CachedIndex, AppError> {
    debug_assert!(
        SOURCES_ALLOWED.contains(&source),
        "source 必须先经 normalize_source 白名单校验"
    );
    let is_mock = mock_fetch.is_some();

    // 1) 内存缓存（mock 模式跳过：保证 tempdir 测试不被进程级单例串味）
    if !is_mock {
        let hit = {
            let mem = MEM_CACHE.lock().await;
            mem.as_ref().and_then(|entry| {
                if !force && entry.fetched_at.elapsed() < Duration::from_secs(MEMORY_TTL_SECS) {
                    Some(CachedIndex {
                        index: entry.index.clone(),
                        cached_at: entry.fetched_at_unix,
                        cache_hit: true,
                        stale: false,
                    })
                } else {
                    None
                }
            })
        }; //锁在此释放，后续网络 IO 不持锁
        if let Some(hit) = hit {
            return Ok(hit);
        }
    }

    // 2) 磁盘缓存（新鲜即用）
    if !force {
        if let Some(file) = read_disk_cache(cache_dir, source) {
            if now_unix_secs().saturating_sub(file.fetched_at) <= DISK_TTL_SECS {
                return Ok(CachedIndex {
                    index: DshIndex {
                        title: file.title,
                        categories: file.categories,
                        plugins: file.plugins,
                        versions_map: file.versions_map,
                    },
                    cached_at: file.fetched_at,
                    cache_hit: true,
                    stale: false,
                });
            }
        }
    }

    // 3) 网络（或单测 mock）
    let fetched = match mock_fetch {
        Some(res) => res,
        None => fetch_index_url(&format!("{BASE_URL}/{source}.json")).await,
    };
    match fetched {
        Ok(raw) => {
            let index = parse_dsh_index(&raw)?;
            let fetched_at = now_unix_secs();
            write_disk_cache(
                cache_dir,
                source,
                &DshCacheFile {
                    fetched_at,
                    title: index.title.clone(),
                    categories: index.categories.clone(),
                    plugins: index.plugins.clone(),
                    versions_map: index.versions_map.clone(),
                },
            );
            if !is_mock {
                let mut mem = MEM_CACHE.lock().await;
                *mem = Some(MemEntry {
                    fetched_at: Instant::now(),
                    fetched_at_unix: fetched_at,
                    index: index.clone(),
                });
            }
            Ok(CachedIndex {
                index,
                cached_at: fetched_at,
                cache_hit: false,
                stale: false,
            })
        }
        Err(net_err) => {
            // 4) 网络失败：过期磁盘缓存 stale 回退（不写内存缓存——下次调用继续重试网络）
            if let Some(file) = read_disk_cache(cache_dir, source) {
                return Ok(CachedIndex {
                    index: DshIndex {
                        title: file.title,
                        categories: file.categories,
                        plugins: file.plugins,
                        versions_map: file.versions_map,
                    },
                    cached_at: file.fetched_at,
                    cache_hit: true,
                    stale: true,
                });
            }
            Err(AppError::new(
                net_err.code,
                format!("{}；且无本地缓存可回退", net_err.msg),
            ))
        }
    }
}

// ---------------------------------------------------------------------------
// Tauri 命令
// ---------------------------------------------------------------------------

/// 【扩展中心 · 技能发现】DSH 插件市场分页列表。
///
/// `source`：top-rank（默认，精选）/ index（全量）；`force`：跳过缓存强拉。
#[tauri::command]
pub async fn dsh_market_list(
    source: Option<String>,
    page: Option<u32>,
    page_size: Option<u32>,
    category: Option<String>,
    force: Option<bool>,
) -> Result<DshMarketPage, AppError> {
    let source = normalize_source(source.as_deref())?;
    let cached = load_index_in(&dsh_cache_dir(), source, force.unwrap_or(false)).await?;
    Ok(build_page(
        &cached,
        category.as_deref(),
        page.unwrap_or(1),
        page_size.unwrap_or(30),
    ))
}

/// 【扩展中心 · 技能发现】DSH 插件市场关键词搜索（limit 上限 50）。
#[tauri::command]
pub async fn dsh_market_search(
    query: String,
    source: Option<String>,
    category: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<DshPluginLite>, AppError> {
    let source = normalize_source(source.as_deref())?;
    let cached = load_index_in(&dsh_cache_dir(), source, false).await?;
    let limit = limit.unwrap_or(20).clamp(1, SEARCH_LIMIT_MAX);
    let matched = filter_dsh(&cached.index.plugins, &query);
    let cat = category.as_deref().map(str::trim).filter(|c| !c.is_empty());
    let out: Vec<DshPluginLite> = match cat {
        Some(c) => matched
            .into_iter()
            .filter(|p| p.category.eq_ignore_ascii_case(c))
            .cloned()
            .collect(),
        None => matched.into_iter().cloned().collect(),
    };
    Ok(out.into_iter().take(limit).collect())
}

/// 【扩展中心 · 技能发现】单插件详情（含全部版本，发布时间倒序）。
///
/// `source` 未指定时先查 top-rank，未命中兜底全量 index（最多两次加载，均走缓存）。
#[tauri::command]
pub async fn dsh_market_detail(
    name: String,
    source: Option<String>,
) -> Result<DshPluginDetail, AppError> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err(AppError::new("DSH_PARAM", "插件名为空"));
    }
    let explicit = source.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let mut sources = vec![normalize_source(explicit)?];
    if explicit.is_none() && sources[0] == SOURCE_TOP_RANK {
        sources.push(SOURCE_INDEX);
    }
    for src in sources {
        let cached = load_index_in(&dsh_cache_dir(), src, false).await?;
        if let Some(lite) = cached.index.plugins.iter().find(|p| p.name == name) {
            let versions = cached
                .index
                .versions_map
                .get(&name)
                .cloned()
                .unwrap_or_default();
            return Ok(DshPluginDetail {
                lite: lite.clone(),
                versions,
            });
        }
    }
    Err(AppError::new(
        "DSH_NOT_FOUND",
        format!("DSH 市场未找到插件：{name}"),
    ))
}

// ---------------------------------------------------------------------------
// 单测
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// tempdir（无 tempfile 依赖，对齐全仓 uuid 临时目录惯例）。
    fn temp_cache_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("wte-dsh-test-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 样例索引：覆盖 zh/en 本地化、纯字符串描述、npm/git 双源、多版本、坏条目。
    const SAMPLE_INDEX: &str = r#"{
        "format": 1,
        "metadata": {
            "title": {"en": "DSH Market", "zh": "DSH 插件市场"},
            "categories": ["pdf", "browser", "files"]
        },
        "plugins": [
            {
                "name": "pdf-reader",
                "title": {"en": "PDF Reader", "zh": "PDF 阅读器"},
                "description": {"en": "Read PDF files", "zh": "读取 PDF 文件"},
                "author": "dsh-lab",
                "repository": {"url": "https://github.com/dsh-lab/pdf-reader"},
                "metadata": {
                    "category": "pdf",
                    "keywords": ["pdf", "read", "文档", "解析", "提取", "多余应截断"],
                    "labels": ["risk-low", "install-verified"],
                    "sortKeys": {"stars": 120, "downloads": 4300, "rank": 1}
                },
                "versions": [
                    {"version": "1.2.0", "publishTimestamp": 1700000200, "source": {"type": "npm"}, "engines": {"dsh": ">=0.9"}},
                    {"version": "1.1.0", "publishTimestamp": 1699999000, "source": {"type": "npm"}}
                ]
            },
            {
                "name": "git-fetcher",
                "title": {"en": "Git Fetcher"},
                "description": "只有英文的纯字符串描述",
                "author": "community",
                "repository": {"url": "https://github.com/community/git-fetcher"},
                "metadata": {"category": "files", "labels": ["install-unverified"]},
                "versions": [
                    {"version": "0.3.1", "publishTimestamp": 1700000100,
                     "source": {"type": "git", "url": "https://gitee.com/community/git-fetcher", "commit": "abc123"}}
                ]
            },
            {
                "description": {"en": "缺 name 的坏条目，应被跳过"},
                "versions": []
            }
        ]
    }"#;

    fn sample_index() -> DshIndex {
        parse_dsh_index(SAMPLE_INDEX).unwrap()
    }

    fn mock_ok() -> Result<String, FetchFail> {
        Ok(SAMPLE_INDEX.to_string())
    }

    fn mock_err() -> Result<String, FetchFail> {
        Err(FetchFail::new("DSH_FETCH", "模拟网络故障"))
    }

    #[test]
    fn parse_rejects_non_format_1() {
        let raw = json!({"format": 2, "plugins": []}).to_string();
        assert_eq!(parse_dsh_index(&raw).unwrap_err().code, "DSH_FORMAT");
        // format 缺失同样拒收（不做猜测性兼容）
        let raw_missing = json!({"plugins": []}).to_string();
        assert_eq!(
            parse_dsh_index(&raw_missing).unwrap_err().code,
            "DSH_FORMAT"
        );
    }

    #[test]
    fn parse_skips_entries_missing_name() {
        let index = sample_index();
        assert_eq!(index.plugins.len(), 2, "缺 name 的坏条目必须被跳过");
        assert!(index.plugins.iter().all(|p| !p.name.is_empty()));
        assert_eq!(index.title, "DSH 插件市场");
        assert_eq!(index.categories, vec!["pdf", "browser", "files"]);
    }

    #[test]
    fn localized_zh_prefers_en_fallback() {
        let index = sample_index();
        let pdf = index
            .plugins
            .iter()
            .find(|p| p.name == "pdf-reader")
            .unwrap();
        assert_eq!(pdf.title, "PDF 阅读器", "zh 优先");
        assert_eq!(pdf.description, "读取 PDF 文件");
        let git = index
            .plugins
            .iter()
            .find(|p| p.name == "git-fetcher")
            .unwrap();
        assert_eq!(git.title, "Git Fetcher", "只有 en → 回退 en");
        assert_eq!(git.description, "只有英文的纯字符串描述", "纯字符串直接用");
    }

    #[test]
    fn latest_version_picks_max_timestamp() {
        let index = sample_index();
        let pdf = index
            .plugins
            .iter()
            .find(|p| p.name == "pdf-reader")
            .unwrap();
        assert_eq!(
            pdf.latest_version, "1.2.0",
            "不假设 versions 有序，取 publishTimestamp 最大"
        );
        assert_eq!(pdf.latest_publish_ts, 1700000200);
        assert_eq!(pdf.source_type, "npm");
        assert_eq!(pdf.stars, 120);
        assert_eq!(pdf.downloads, 4300);
        assert_eq!(pdf.rank, 1);
        assert_eq!(pdf.keywords.len(), KEYWORDS_MAX, "关键词最多 5 个");

        let git = index
            .plugins
            .iter()
            .find(|p| p.name == "git-fetcher")
            .unwrap();
        assert_eq!(git.source_type, "git");
        assert_eq!(
            git.repository_url,
            "https://github.com/community/git-fetcher"
        );
        assert_eq!(git.stars, 0, "无 sortKeys 给默认 0");
    }

    #[test]
    fn detail_versions_sorted_desc() {
        let index = sample_index();
        let versions = index.versions_map.get("pdf-reader").unwrap();
        assert_eq!(versions.len(), 2);
        assert_eq!(versions[0].version, "1.2.0", "详情版本按发布时间倒序");
        assert_eq!(versions[1].version, "1.1.0");
        assert_eq!(versions[0].engines_dsh.as_deref(), Some(">=0.9"));
        let git = index.versions_map.get("git-fetcher").unwrap();
        assert_eq!(
            git[0].source_url.as_deref(),
            Some("https://gitee.com/community/git-fetcher")
        );
    }

    #[test]
    fn filter_dsh_case_insensitive() {
        let index = sample_index();
        assert_eq!(
            filter_dsh(&index.plugins, "PDF").len(),
            1,
            "不分大小写命中 name/keywords"
        );
        assert_eq!(
            filter_dsh(&index.plugins, "COMMUNITY").len(),
            1,
            "命中 author"
        );
        assert_eq!(filter_dsh(&index.plugins, "不存在的词").len(), 0);
        assert_eq!(
            filter_dsh(&index.plugins, "   ").len(),
            2,
            "空白 query = 全部"
        );
    }

    #[test]
    fn normalize_source_whitelist() {
        assert_eq!(normalize_source(None).unwrap(), SOURCE_TOP_RANK);
        assert_eq!(normalize_source(Some("index")).unwrap(), SOURCE_INDEX);
        assert_eq!(
            normalize_source(Some("Top-Rank")).unwrap(),
            SOURCE_TOP_RANK,
            "大小写不敏感"
        );
        assert_eq!(
            normalize_source(Some("  ")).unwrap(),
            SOURCE_TOP_RANK,
            "空白 = 默认"
        );
        // source 用作缓存文件名，必须杜绝路径注入
        assert_eq!(
            normalize_source(Some("../../etc/passwd")).unwrap_err().code,
            "DSH_SOURCE"
        );
    }

    #[tokio::test]
    async fn disk_cache_fresh_hit_skips_network() {
        let dir = temp_cache_dir("fresh");
        let index = sample_index();
        write_disk_cache(
            &dir,
            SOURCE_TOP_RANK,
            &DshCacheFile {
                fetched_at: now_unix_secs(),
                title: index.title.clone(),
                categories: index.categories.clone(),
                plugins: index.plugins.clone(),
                versions_map: index.versions_map.clone(),
            },
        );
        // 即使网络故障，新鲜磁盘缓存也直接命中（mock Err 若被调用则测试必然失败）
        let cached = load_index_impl(&dir, SOURCE_TOP_RANK, false, Some(mock_err()))
            .await
            .unwrap();
        assert!(cached.cache_hit);
        assert!(!cached.stale);
        assert_eq!(cached.index.plugins.len(), 2);
        assert!(cached.cached_at > 0);
    }

    #[tokio::test]
    async fn stale_disk_cache_fallback_on_network_fail() {
        let dir = temp_cache_dir("stale");
        let index = sample_index();
        let old_ts = now_unix_secs().saturating_sub(3600);
        write_disk_cache(
            &dir,
            SOURCE_TOP_RANK,
            &DshCacheFile {
                fetched_at: old_ts,
                title: index.title.clone(),
                categories: index.categories.clone(),
                plugins: index.plugins.clone(),
                versions_map: index.versions_map.clone(),
            },
        );
        let cached = load_index_impl(&dir, SOURCE_TOP_RANK, false, Some(mock_err()))
            .await
            .unwrap();
        assert!(cached.cache_hit);
        assert!(cached.stale, "过期缓存 + 网络失败 → stale 回退");
        assert_eq!(cached.cached_at, old_ts);
        assert_eq!(cached.index.plugins.len(), 2);
    }

    #[tokio::test]
    async fn network_fail_without_cache_errors() {
        let dir = temp_cache_dir("empty");
        let err = load_index_impl(&dir, SOURCE_TOP_RANK, false, Some(mock_err()))
            .await
            .unwrap_err();
        assert_eq!(err.code, "DSH_FETCH");
        assert!(err.message.contains("无本地缓存"));
    }

    #[tokio::test]
    async fn network_fetch_parses_and_writes_disk() {
        let dir = temp_cache_dir("net");
        let cached = load_index_impl(&dir, SOURCE_TOP_RANK, false, Some(mock_ok()))
            .await
            .unwrap();
        assert!(!cached.cache_hit);
        assert!(!cached.stale);
        assert_eq!(cached.index.plugins.len(), 2);

        // 原始 858KB/7MB JSON 必须落盘为精简缓存，供断网回退
        let file = read_disk_cache(&dir, SOURCE_TOP_RANK).expect("磁盘缓存应已写入");
        assert_eq!(file.plugins.len(), 2);
        assert!(file.fetched_at > 0);
        assert!(file.versions_map.contains_key("pdf-reader"));

        // 二次加载（force=false）命中新鲜磁盘缓存——即使这次网络是坏的
        let again = load_index_impl(&dir, SOURCE_TOP_RANK, false, Some(mock_err()))
            .await
            .unwrap();
        assert!(again.cache_hit);
        assert!(!again.stale);
    }

    #[test]
    fn npx_command_passes_validate_api_endpoint() {
        // 前端一键接入生成的 npx 命令必须能过 api_to_plugin 的端点校验（mcp 形态）
        let cmd = "npx -y @dsh-lab/pdf-reader@1.2.0";
        assert!(crate::commands::plugins::validate_api_endpoint(cmd, "mcp").is_ok());
    }

    #[test]
    fn build_page_categories_and_paging() {
        let index = sample_index();
        let cached = CachedIndex {
            index,
            cached_at: 1700000000,
            cache_hit: true,
            stale: false,
        };
        // 分类过滤（不分大小写）
        let page = build_page(&cached, Some("PDF"), 1, 30);
        assert_eq!(page.total, 1);
        assert_eq!(page.plugins[0].name, "pdf-reader");
        assert_eq!(page.format, 1);
        // 分页边界：页码越界给空页，不 panic
        let empty = build_page(&cached, None, 99, 30);
        assert!(empty.plugins.is_empty());
        assert_eq!(empty.total, 2);
        // page_size 收敛到上限
        let capped = build_page(&cached, None, 1, 9999);
        assert_eq!(capped.page_size, PAGE_SIZE_MAX);
    }

    // —— 防线三 · MCP 插件隔离：高危标签判定 ——
    fn ls(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn risk_high_labels_are_blocked() {
        assert_eq!(plugin_risk(&ls(&["risk-high"])), PluginRisk::High);
        assert_eq!(plugin_risk(&ls(&["risk-dangerous"])), PluginRisk::High);
        assert_eq!(plugin_risk(&ls(&["risk-malicious"])), PluginRisk::High);
        assert!(plugin_is_high_risk(&ls(&["risk-high", "shell"])));
        // 高危标签即使混着 verified 也判高危（防投毒不因单标签放行）
        assert!(plugin_is_high_risk(&ls(&[
            "install-verified",
            "risk-dangerous"
        ])));
    }

    #[test]
    fn risk_low_and_verified_pass() {
        assert_eq!(plugin_risk(&ls(&["risk-low"])), PluginRisk::Low);
        assert_eq!(plugin_risk(&ls(&["install-verified"])), PluginRisk::Low);
        assert_eq!(
            plugin_risk(&ls(&["install-verified", "risk-low"])),
            PluginRisk::Low
        );
        assert!(!plugin_is_high_risk(&ls(&["risk-low"])));
        assert!(!plugin_is_high_risk(&ls(&[])));
    }

    #[test]
    fn risk_unverified_is_caution() {
        assert_eq!(
            plugin_risk(&ls(&["install-unverified"])),
            PluginRisk::Unverified
        );
        assert_eq!(
            plugin_risk(&ls(&["risk-something"])),
            PluginRisk::Unverified
        );
        assert!(!plugin_is_high_risk(&ls(&["install-unverified"])));
    }
}
