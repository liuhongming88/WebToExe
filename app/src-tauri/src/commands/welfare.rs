//! Token 福利聚合与卡牌养成（V8.0 用户增长模块）—— 后端三件事：
//!
//! 1. **本地落盘**：`%APPDATA%/WebToExeLhm/welfare/state.json`，
//!    存「活动列表缓存 + 领取状态 + 连续天数 + 上次同步时间」。原子写（tmp + rename），
//!    损坏时当作空库（福利数据缺失绝不能阻断启动）。
//! 2. **福利源抓取**：并发 GET 各平台活动页，抽取标题 / 截止日期 / 关键词判定，
//!    把「活动是否还活着」这件事变成结构化数据落盘缓存。
//! 3. **自动核实**：单条重新探测（`welfare_verify`），给前端「✅在线 / ⛔已结束 / ❓待确认 / 🔌不可达」。
//!
//! 设计边界（重要）：
//! - 只做 HTTP 层面的核实，**不做模拟点击代领**。各平台领额度必须登录（短信/扫码/实名），
//!   视觉代领在登录态缺失时必然失败，还会污染主脑的视觉闭环。代领走「打开官方页 + 三步指引」，
//!   指引文本随活动下发（`guide` 字段），用户/OSWorker 照走即可。
//! - 抓不到不等于活动结束：SPA 页面正文靠 JS 渲染，reqwest 拿到的是空壳。
//!   这种情况一律 `unknown`（前端提示「未识别，建议手动确认」），绝不臆造「已结束」。

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// 单源抓取超时（秒）：8 个平台并发，整体耗时≈最慢一条
const PROBE_TIMEOUT_SECS: u64 = 8;

/// 落盘 schema 版本：后续加字段时用来判断是否需要迁移
const SCHEMA: u32 = 1;

/// 抓取正文上限（只用于关键词判定，10 万字符足够）
const MAX_BODY: usize = 100 * 1024;

/// 活动「已结束」判定词（命中任一即判死，优先级高于在线词）
///
/// **必须带「活动/额度/赠送」语境**：长页面上「已下线」「已过期」常指别的旧模型或旧接口，
/// 裸词会让整页误判成活动结束（实测 DeepSeek 文档页 / 千帆首页就被「已下线」误伤）。
/// 判死是最重的结论，宁严不宽——不确定就留给 unknown 让用户自己看。
const ENDED_WORDS: &[&str] = &[
    "活动已结束",
    "活动结束",
    "活动已过期",
    "活动已下线",
    "活动已停止",
    "活动已截止",
    "本活动已下线",
    "免费额度已结束",
    "赠送活动已结束",
    "活动不在有效期内",
    "已领完",
    "已抢完",
    "名额已满",
];

/// 活动「在线」判定词（命中任一即视为有效活动）
const LIVE_WORDS: &[&str] = &[
    "免费",
    "额度",
    "token",
    "领取",
    "福利",
    "赠送",
    "试用",
    "体验金",
    "补贴",
    "新用户",
    "注册即送",
    "代金券",
];

// ---------------------------------------------------------------------------
// 数据结构
// ---------------------------------------------------------------------------

/// 一条福利活动（前端一张卡牌）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WelfareCampaign {
    pub id: String,
    pub platform: String,
    pub emoji: String,
    /// 额度文案（展示用，如「注册送 14 元额度」）
    pub quota: String,
    /// 领取（跳转）链接
    pub claim_url: String,
    /// 截止日期文案（抓取命中会覆盖为 YYYY-MM-DD）
    pub deadline: String,
    pub desc: String,
    pub tags: Vec<String>,
    /// 分步领取指引（代领照着走，1-5 步）
    #[serde(default)]
    pub guide: Vec<String>,
    /// 核实用页面（默认取 claim_url；活动页与领取页不同时填这里）
    #[serde(default)]
    pub probe_url: String,
    /// 额外判定词（平台专属，如「百炼」）
    #[serde(default)]
    pub probe_keywords: Vec<String>,
}

impl WelfareCampaign {
    fn probe_target(&self) -> &str {
        if self.probe_url.trim().is_empty() {
            &self.claim_url
        } else {
            &self.probe_url
        }
    }
}

/// 落盘整体结构
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WelfareStore {
    pub schema: u32,
    /// id -> 领取日期（YYYY-MM-DD，本地时区）
    pub claimed: BTreeMap<String, String>,
    /// 连续领取天数
    pub streak: u32,
    /// 最后一次领取日期（YYYY-MM-DD）
    pub last_claim_date: String,
    /// 上次同步时间（毫秒时间戳）
    pub last_sync: i64,
    /// 活动缓存（抓取后的 deadline/quota 覆盖用）
    pub campaigns: Vec<WelfareCampaign>,
}

impl Default for WelfareStore {
    fn default() -> Self {
        Self {
            schema: SCHEMA,
            claimed: BTreeMap::new(),
            streak: 0,
            last_claim_date: String::new(),
            last_sync: 0,
            campaigns: Vec::new(),
        }
    }
}

/// welfare_load() 返回体：状态平铺，前端直接喂 store
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WelfareLoad {
    pub campaigns: Vec<WelfareCampaign>,
    pub claimed: BTreeMap<String, String>,
    pub streak: u32,
    pub last_claim_date: String,
    pub last_sync: i64,
    /// state.json 绝对路径（前端展示「数据落在哪」）
    pub store_path: String,
    /// 首次运行（文件不存在）时为 true
    pub fresh: bool,
}

/// welfare_save() 入参：只回写「状态」，活动缓存由后端维护，前端不需要回传
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WelfareStateIn {
    #[serde(default)]
    pub claimed: BTreeMap<String, String>,
    #[serde(default)]
    pub streak: u32,
    #[serde(default)]
    pub last_claim_date: String,
}

/// 单条核实结果
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub id: String,
    /// live | ended | unknown | unreachable
    pub status: String,
    pub http: u16,
    pub title: String,
    pub latency_ms: u64,
    /// 命中的判定词（空=未命中任何词）
    pub matched: String,
    /// 从页面抽到的截止日期（YYYY-MM-DD）
    pub deadline: Option<String>,
    pub error: Option<String>,
}

/// welfare_sync() 结果
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WelfareSyncResult {
    pub checked: usize,
    pub live: usize,
    pub ended: usize,
    pub unknown: usize,
    pub unreachable: usize,
    pub results: Vec<ProbeResult>,
    /// 合并后的活动列表（deadline 可能被刷新）
    pub campaigns: Vec<WelfareCampaign>,
    pub last_sync: i64,
    pub elapsed_ms: u64,
}

// ---------------------------------------------------------------------------
// 内置福利源（唯一数据源：前端不再自己维护一份，避免两边漂移）
// ---------------------------------------------------------------------------

/// 8 家主流平台的免费额度活动。
///
/// `deadline` 一律写「以官方公告为准」而不是编造具体日期——抓取命中真实截止日会覆盖它；
/// 抓不到就保持诚实的模糊表述，绝不假装知道。
pub fn builtin_campaigns() -> Vec<WelfareCampaign> {
    vec![
        WelfareCampaign {
            id: "deepseek".into(),
            platform: "DeepSeek 开放平台".into(),
            emoji: "🐋".into(),
            quota: "新用户赠送余额（额度以控制台为准）".into(),
            claim_url: "https://platform.deepseek.com/top_up".into(),
            deadline: "以官方公告为准".into(),
            desc: "DeepSeek 官方 API，推理与代码能力强，单价低。注册后在「充值」页可看到赠送余额与用量明细。".into(),
            tags: vec!["官方直连".into(), "代码强".into()],
            guide: vec![
                "点「打开领取页」跳转 platform.deepseek.com 并登录（手机号/邮箱）".into(),
                "左侧「充值 / 账单」页查看赠送余额是否到账".into(),
                "回到「API keys」新建密钥，粘贴到扩展中心 · 模型接入即可".into(),
            ],
            // 控制台是 SPA 空壳（2.7KB），核实锚点改文档站价格页（静态、含「赠送」文案）
            probe_url: "https://api-docs.deepseek.com/zh-cn/quick_start/pricing".into(),
            probe_keywords: vec!["deepseek".into(), "赠送".into()],
        },
        WelfareCampaign {
            id: "siliconflow".into(),
            platform: "硅基流动 SiliconFlow".into(),
            emoji: "🌊".into(),
            quota: "新用户赠送额度（约 14 元等价 Token）".into(),
            claim_url: "https://cloud.siliconflow.cn/".into(),
            deadline: "以官方公告为准".into(),
            desc: "聚合 Qwen / DeepSeek / DeepSeek 等开源模型，OpenAI 兼容接口，免费额度覆盖多数小模型。".into(),
            tags: vec!["OpenAI 兼容".into(), "模型多".into()],
            guide: vec![
                "打开 cloud.siliconflow.cn 注册并完成实名（部分模型需实名）".into(),
                "「账户充值 / 余额」页确认赠送额度已入账".into(),
                "「API 密钥」新建密钥，模型名填 Qwen/Qwen2.5-7B-Instruct 之类".into(),
            ],
            probe_url: "https://siliconflow.cn/pricing".into(),
            probe_keywords: vec!["siliconflow".into(), "免费".into()],
        },
        WelfareCampaign {
            id: "bailian".into(),
            platform: "阿里云百炼".into(),
            emoji: "☁️".into(),
            quota: "各模型 100 万 Token 免费额度（新用户）".into(),
            claim_url: "https://bailian.console.aliyun.com/".into(),
            deadline: "以官方公告为准".into(),
            desc: "通义千问全系 + 第三方模型，新用户按模型逐个开通即可领免费额度，适合批量跑长文本。".into(),
            tags: vec!["按模型领".into(), "长文本".into()],
            guide: vec![
                "打开百炼控制台并用阿里云账号登录（需实名）".into(),
                "「模型广场」逐个点开通，开通即自动发放免费额度".into(),
                "「API-KEY 管理」创建密钥（注意地域：北京/新加坡分开）".into(),
            ],
            // 控制台要登录（未登录只剩壳），核实锚点改帮助文档「模型大全」（含免费额度表）
            probe_url: "https://help.aliyun.com/zh/model-studio/getting-started/models".into(),
            probe_keywords: vec!["百炼".into(), "通义".into()],
        },
        WelfareCampaign {
            id: "moonshot".into(),
            platform: "月之暗面 Kimi".into(),
            emoji: "🌙".into(),
            quota: "新用户赠送体验额度".into(),
            claim_url: "https://platform.moonshot.cn/console/info".into(),
            deadline: "以官方公告为准".into(),
            desc: "Kimi 长上下文（128K+）优势明显，适合整仓代码审阅与长文档摘要。".into(),
            tags: vec!["长上下文".into(), "文档友好".into()],
            guide: vec![
                "打开 platform.moonshot.cn 注册（手机号 + 验证码）".into(),
                "「账户总览」查看赠送余额与有效期".into(),
                "「API Key 管理」新建密钥后填入模型接入".into(),
            ],
            probe_url: "https://platform.moonshot.cn/docs/pricing/chat".into(),
            probe_keywords: vec!["moonshot".into(), "kimi".into()],
        },
        WelfareCampaign {
            id: "volcengine".into(),
            platform: "火山方舟".into(),
            emoji: "🌋".into(),
            quota: "每个模型 50 万 Token 免费（新用户）".into(),
            claim_url: "https://console.volcengine.com/ark".into(),
            deadline: "以官方公告为准".into(),
            desc: "豆包系模型 + 部分 DeepSeek 托管版，推理速度快，适合做实时交互场景。".into(),
            tags: vec!["低延迟".into(), "豆包系".into()],
            guide: vec![
                "打开火山方舟控制台，用火山引擎账号登录并实名".into(),
                "「开通管理」逐个开通模型，勾选即送免费额度".into(),
                "「API Key 管理」创建密钥（需先创建推理接入点）".into(),
            ],
            // 产品落地页无正文（纯营销壳），核实锚点改方舟文档（含免费额度章节）
            probe_url: "https://www.volcengine.com/docs/82379/1099320".into(),
            probe_keywords: vec!["方舟".into(), "豆包".into()],
        },
        WelfareCampaign {
            id: "bigmodel".into(),
            platform: "深度求索 BigModel".into(),
            emoji: "🧠".into(),
            quota: "DeepSeek 系列新用户免费额度 / 轻量模型长期免费".into(),
            claim_url: "https://open.bigmodel.cn/".into(),
            deadline: "以官方公告为准".into(),
            desc: "DeepSeek-4-Flash 等轻量模型长期免费，中文理解好，适合当本地网关的默认兜底模型。".into(),
            tags: vec!["Flash 免费".into(), "中文强".into()],
            guide: vec![
                "打开 open.bigmodel.cn 注册（手机号）并完成实名".into(),
                "「财务中心 / 资源包」查看赠送额度到账情况".into(),
                "「API Keys」新建密钥；免费模型名形如 glm-4-flash".into(),
            ],
            probe_url: "https://docs.bigmodel.cn/cn/guide/start/model-overview".into(),
            probe_keywords: vec!["glm".into(), "深度求索".into()],
        },
        WelfareCampaign {
            id: "qianfan".into(),
            platform: "百度千帆".into(),
            emoji: "⛵".into(),
            quota: "ERNIE 系列新用户免费额度".into(),
            claim_url: "https://qianfan.cloud.baidu.com/".into(),
            deadline: "以官方公告为准".into(),
            desc: "文心一言系列，中文知识问答稳；控制台里按模型分别领免费资源包。".into(),
            tags: vec!["文心系".into(), "中文问答".into()],
            guide: vec![
                "打开千帆控制台，用百度智能云账号登录并实名".into(),
                "「模型服务 → 在线服务」开通需要的模型".into(),
                "「应用接入 → API Key」创建密钥后填入模型接入".into(),
            ],
            probe_url: "https://qianfan.cloud.baidu.com/".into(),
            probe_keywords: vec!["千帆".into(), "文心".into(), "ernie".into()],
        },
        WelfareCampaign {
            id: "hunyuan".into(),
            platform: "腾讯混元".into(),
            emoji: "🐧".into(),
            quota: "混元 lite 等模型免费额度".into(),
            claim_url: "https://cloud.tencent.com/product/hunyuan".into(),
            deadline: "以官方公告为准".into(),
            desc: "混元 lite 长期低价/免费，接入腾讯云 API 体系，适合已有腾讯云账号的用户顺手领。".into(),
            tags: vec!["腾讯云".into(), "lite 便宜".into()],
            guide: vec![
                "打开腾讯云混元产品页，登录并实名认证".into(),
                "「控制台 → 混元大模型 → 开通服务」".into(),
                "「API 密钥管理」创建 SecretId/SecretKey（注意是 CAM 密钥）".into(),
            ],
            probe_url: "https://cloud.tencent.com/product/hunyuan".into(),
            probe_keywords: vec!["混元".into(), "hunyuan".into()],
        },
    ]
}

// ---------------------------------------------------------------------------
// 存储
// ---------------------------------------------------------------------------

fn welfare_dir() -> PathBuf {
    crate::toolchain::manager::app_data_root().join("welfare")
}

fn store_path() -> PathBuf {
    welfare_dir().join("state.json")
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 读库：文件不存在 / 解析失败 → 默认库（记忆缺失不能阻断启动）
fn read_store() -> (WelfareStore, bool) {
    let path = store_path();
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return (WelfareStore::default(), true);
    };
    match serde_json::from_str::<WelfareStore>(&raw) {
        Ok(mut s) => {
            s.schema = SCHEMA;
            (s, false)
        }
        Err(e) => {
            eprintln!("[welfare] state.json 解析失败，按空库处理：{e}");
            (WelfareStore::default(), false)
        }
    }
}

/// 原子写：先写 .tmp 再 rename，断电/崩溃不会留下半截 JSON
fn write_store(store: &WelfareStore) -> Result<(), AppError> {
    let dir = welfare_dir();
    std::fs::create_dir_all(&dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let raw = serde_json::to_string_pretty(store)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let tmp = dir.join("state.json.tmp");
    std::fs::write(&tmp, raw).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::rename(&tmp, store_path())
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    Ok(())
}

/// 内置为基底、缓存按 id 覆盖易变字段（quota / deadline / desc）。
///
/// 这样新版本新增 `guide` 等字段时，老缓存不会把新字段吃掉。
fn merge_campaigns(builtin: Vec<WelfareCampaign>, cached: &[WelfareCampaign]) -> Vec<WelfareCampaign> {
    builtin
        .into_iter()
        .map(|mut b| {
            if let Some(c) = cached.iter().find(|c| c.id == b.id) {
                if !c.deadline.trim().is_empty() {
                    b.deadline = c.deadline.clone();
                }
                if !c.quota.trim().is_empty() {
                    b.quota = c.quota.clone();
                }
                if !c.desc.trim().is_empty() {
                    b.desc = c.desc.clone();
                }
            }
            b
        })
        .collect()
}

// ---------------------------------------------------------------------------
// 页面判定（纯函数，可单测）
// ---------------------------------------------------------------------------

/// 抽 `<title>` 文本
pub fn extract_title(html: &str) -> String {
    let re = regex::Regex::new(r"(?is)<title[^>]*>(.*?)</title>").unwrap();
    if let Some(c) = re.captures(html) {
        let t = c.get(1).map(|m| m.as_str()).unwrap_or("");
        let t = t.replace('\n', " ").replace('\r', " ");
        let t = t.trim();
        return t.chars().take(120).collect();
    }
    String::new()
}

/// 判定活动状态：ended > live > unknown
pub fn judge_status(text: &str, extra: &[String]) -> (&'static str, String) {
    let lower = text.to_lowercase();
    for w in ENDED_WORDS {
        if text.contains(w) {
            return ("ended", (*w).to_string());
        }
    }
    for w in LIVE_WORDS {
        if lower.contains(&w.to_lowercase()) {
            return ("live", (*w).to_string());
        }
    }
    for w in extra {
        if !w.trim().is_empty() && lower.contains(&w.to_lowercase()) {
            return ("live", w.clone());
        }
    }
    ("unknown", String::new())
}

/// 从文本抽截止日期：`截止/截至/活动时间 … 2026-12-31`、`2026 年 12 月 31 日`
pub fn extract_deadline(text: &str) -> Option<String> {
    let re = regex::Regex::new(
        r"(?:截止|截至|有效期至|活动时间|活动日期)[^\d]{0,12}(\d{4})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})",
    )
    .unwrap();
    let c = re.captures(text)?;
    let y = c.get(1)?.as_str();
    let m: u32 = c.get(2)?.as_str().parse().ok()?;
    let d: u32 = c.get(3)?.as_str().parse().ok()?;
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    Some(format!("{y}-{m:02}-{d:02}"))
}

// ---------------------------------------------------------------------------
// 网络探测
// ---------------------------------------------------------------------------

fn http_client() -> Result<reqwest::Client, AppError> {
    reqwest::Client::builder()
        // 本机常年挂着系统代理，直连国内站点更稳（与 fetch_raw_text 一致）
        .no_proxy()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 WebToExeLhm/v8.0.0")
        .timeout(Duration::from_secs(PROBE_TIMEOUT_SECS))
        .build()
        .map_err(|e| AppError::new("HTTP_CLIENT", format!("构建 HTTP 客户端失败：{e}")))
}

async fn probe_one(client: &reqwest::Client, c: &WelfareCampaign) -> ProbeResult {
    let started = Instant::now();
    let url = c.probe_target().to_string();
    let mut out = ProbeResult {
        id: c.id.clone(),
        status: "unreachable".into(),
        http: 0,
        title: String::new(),
        latency_ms: 0,
        matched: String::new(),
        deadline: None,
        error: None,
    };

    let resp = match tokio::time::timeout(
        Duration::from_secs(PROBE_TIMEOUT_SECS),
        client.get(&url).send(),
    )
    .await
    {
        Err(_) => {
            out.latency_ms = started.elapsed().as_millis() as u64;
            out.error = Some(format!("请求超时（>{PROBE_TIMEOUT_SECS}s）"));
            return out;
        }
        Ok(Err(e)) => {
            out.latency_ms = started.elapsed().as_millis() as u64;
            out.error = Some(format!("网络失败：{e}"));
            return out;
        }
        Ok(Ok(r)) => r,
    };

    out.http = resp.status().as_u16();
    if !resp.status().is_success() {
        out.latency_ms = started.elapsed().as_millis() as u64;
        out.error = Some(format!("HTTP {}", out.http));
        // 403/401 也算「站点在，但拦了机器人」→ unknown 而不是 unreachable
        out.status = if out.http == 401 || out.http == 403 || out.http == 429 {
            "unknown".into()
        } else {
            "unreachable".into()
        };
        return out;
    }

    let mut body = resp.text().await.unwrap_or_default();
    if body.len() > MAX_BODY {
        body.truncate(MAX_BODY);
    }
    out.latency_ms = started.elapsed().as_millis() as u64;
    out.title = extract_title(&body);

    // 判定用「标题 + 正文裁剪」：标题权重高，先拼前面
    let mut hay = String::with_capacity(body.len().min(MAX_BODY) + out.title.len());
    hay.push_str(&out.title);
    hay.push(' ');
    hay.push_str(&body);

    let (status, matched) = judge_status(&hay, &c.probe_keywords);
    out.status = status.into();
    out.matched = matched;
    out.deadline = extract_deadline(&hay);
    out
}

// ---------------------------------------------------------------------------
// Tauri 命令
// ---------------------------------------------------------------------------

/// welfare_load() -> 活动列表 + 领取状态 + 落盘路径
#[tauri::command]
pub fn welfare_load() -> Result<WelfareLoad, AppError> {
    let (store, fresh) = read_store();
    let campaigns = merge_campaigns(builtin_campaigns(), &store.campaigns);
    Ok(WelfareLoad {
        campaigns,
        claimed: store.claimed,
        streak: store.streak,
        last_claim_date: store.last_claim_date,
        last_sync: store.last_sync,
        store_path: store_path().to_string_lossy().to_string(),
        fresh,
    })
}

/// welfare_save({ state }) -> { path }
///
/// 前端每次领取后 fire-and-forget 调用；失败不抛给用户（有 localStorage 兜底）。
#[tauri::command]
pub fn welfare_save(state: WelfareStateIn) -> Result<serde_json::Value, AppError> {
    let (mut store, _fresh) = read_store();
    store.schema = SCHEMA;
    store.claimed = state.claimed;
    store.streak = state.streak;
    store.last_claim_date = state.last_claim_date;
    if store.campaigns.is_empty() {
        store.campaigns = builtin_campaigns();
    }
    write_store(&store)?;
    Ok(serde_json::json!({
        "ok": true,
        "path": store_path().to_string_lossy().to_string(),
    }))
}

/// welfare_sync() -> 并发抓取全部福利源 + 刷新缓存
#[tauri::command]
pub async fn welfare_sync() -> Result<WelfareSyncResult, AppError> {
    let started = Instant::now();
    let (mut store, _fresh) = read_store();
    let campaigns = merge_campaigns(builtin_campaigns(), &store.campaigns);
    let client = http_client()?;

    let futs = campaigns.iter().map(|c| probe_one(&client, c));
    let results: Vec<ProbeResult> = futures_util::future::join_all(futs).await;

    let count = |s: &str| results.iter().filter(|r| r.status == s).count();
    let (live, ended, unknown, unreachable) = (
        count("live"),
        count("ended"),
        count("unknown"),
        count("unreachable"),
    );

    // 抓到真实截止日期就回写缓存（下次启动直接显示，不必再抓）
    let mut merged = campaigns;
    for r in &results {
        if let (Some(dl), Some(c)) = (&r.deadline, merged.iter_mut().find(|c| c.id == r.id)) {
            c.deadline = dl.clone();
        }
    }

    let ts = now_ms();
    store.campaigns = merged.clone();
    store.last_sync = ts;
    // 抓取缓存写失败不影响本次返回（只是下次少一次网络）
    if let Err(e) = write_store(&store) {
        eprintln!("[welfare] 缓存落盘失败：{e}");
    }

    Ok(WelfareSyncResult {
        checked: results.len(),
        live,
        ended,
        unknown,
        unreachable,
        results,
        campaigns: merged,
        last_sync: ts,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

/// welfare_verify({ id }) -> 单条重新核实
#[tauri::command]
pub async fn welfare_verify(id: String) -> Result<ProbeResult, AppError> {
    let (store, _fresh) = read_store();
    let campaigns = merge_campaigns(builtin_campaigns(), &store.campaigns);
    let c = campaigns
        .iter()
        .find(|c| c.id == id)
        .ok_or_else(|| AppError::new("WELFARE_NOT_FOUND", format!("未知福利活动：{id}")))?;
    let client = http_client()?;
    Ok(probe_one(&client, c).await)
}

// ---------------------------------------------------------------------------
// 测试（全部纯函数，不联网）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn title_extracted_and_trimmed() {
        assert_eq!(extract_title("<html><title>\n 硅基流动 - 免费额度 \n</title>"), "硅基流动 - 免费额度");
        assert_eq!(extract_title("<html><body>no title</body>"), "");
    }

    #[test]
    fn ended_beats_live() {
        // 页面里既有「免费」也有「活动已结束」→ 必须判死
        let (s, m) = judge_status("免费额度活动已结束，感谢参与", &[]);
        assert_eq!(s, "ended");
        assert_eq!(m, "活动已结束");
    }

    #[test]
    fn bare_offline_word_does_not_kill_page() {
        // 实测踩坑：DeepSeek 文档页 / 千帆首页都有「某接口已下线」，
        // 不能因此把整页福利判成已结束 → 应回落 live / unknown
        let (s, _) = judge_status("注意：旧版 completions 接口已下线，请迁移到 chat", &[]);
        assert_ne!(s, "ended");
        let (s2, _) = judge_status("旧模型已下线；新用户赠送 token 额度", &[]);
        assert_eq!(s2, "live");
    }

    #[test]
    fn live_on_quota_words() {
        // 词表按序命中：「额度」排在「注册即送」之前
        let (s, m) = judge_status("新用户注册即送 14 元额度", &[]);
        assert_eq!(s, "live");
        assert_eq!(m, "额度");
    }

    #[test]
    fn platform_keyword_marks_live() {
        let (s, m) = judge_status("webtoexe 专属通道", &["WebToExe".to_string()]);
        assert_eq!(s, "live");
        assert_eq!(m, "WebToExe");
    }

    #[test]
    fn unknown_when_nothing_matches() {
        let (s, _) = judge_status("这是一个登录页", &[]);
        // 「登录」不在词表里 → 未识别，绝不臆断活动状态
        assert_eq!(s, "unknown");
    }

    #[test]
    fn deadline_normalized() {
        assert_eq!(extract_deadline("活动时间：2026年12月31日 23:59"), Some("2026-12-31".into()));
        assert_eq!(extract_deadline("截止 2026/1/5"), Some("2026-01-05".into()));
        assert_eq!(extract_deadline("截止日期见公告"), None);
        // 越界月份不接受
        assert_eq!(extract_deadline("截止 2026-13-40"), None);
    }

    #[test]
    fn merge_keeps_new_fields_and_overrides_volatile() {
        let builtin = builtin_campaigns();
        let cached = vec![WelfareCampaign {
            deadline: "2026-12-31".into(),
            quota: "抓到的额度".into(),
            desc: String::new(),
            ..builtin[0].clone()
        }];
        let merged = merge_campaigns(builtin.clone(), &cached);
        assert_eq!(merged.len(), builtin.len());
        assert_eq!(merged[0].deadline, "2026-12-31");
        assert_eq!(merged[0].quota, "抓到的额度");
        // desc 缓存为空 → 保留内置文案
        assert_eq!(merged[0].desc, builtin[0].desc);
        // 新增字段不会被老缓存吃掉
        assert!(!merged[0].guide.is_empty());
    }

    #[test]
    fn probe_target_falls_back_to_claim_url() {
        let mut c = builtin_campaigns()[0].clone();
        c.probe_url = String::new();
        assert_eq!(c.probe_target(), c.claim_url.as_str());
        c.probe_url = "https://example.com/p".into();
        assert_eq!(c.probe_target(), "https://example.com/p");
    }

    #[test]
    fn builtin_ids_unique_and_non_empty() {
        let list = builtin_campaigns();
        assert!(list.len() >= 8);
        let mut ids: Vec<&str> = list.iter().map(|c| c.id.as_str()).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), list.len(), "活动 id 必须唯一");
        for c in &list {
            assert!(c.claim_url.starts_with("https://"), "{} 链接必须 https", c.id);
            assert!(!c.guide.is_empty(), "{} 缺代领指引", c.id);
        }
    }

    /// 联网手动实测（默认 ignore，不进常规单测）：
    /// `cargo test --lib welfare_live -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn welfare_live_probe_all() {
        let client = http_client().unwrap();
        let list = builtin_campaigns();
        let futs = list.iter().map(|c| probe_one(&client, c));
        let results = futures_util::future::join_all(futs).await;
        for r in &results {
            println!(
                "{:12} {:12} http={:<4} {:>5}ms matched={:12} deadline={:?} title={:?} err={:?}",
                r.id, r.status, r.http, r.latency_ms, r.matched, r.deadline, r.title, r.error
            );
        }
        assert_eq!(results.len(), list.len());
    }
}
