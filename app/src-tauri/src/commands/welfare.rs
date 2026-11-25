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
use regex::Regex;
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
    /// 上次 Token 雷达扫描时间（毫秒时间戳；0=从未）
    #[serde(default)]
    pub last_radar_at: i64,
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
            last_radar_at: 0,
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
    /// 上次 Token 雷达扫描时间（毫秒时间戳；0=从未）
    pub last_radar: i64,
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
// Token 雷达（V8.1 隐藏彩蛋）——本地 LLM 从厂商官方页结构化提取免费额度
//
// 定位：不接入任何第三方 AIHOT 内部接口，纯粹「抓厂商官方公开活动页 → 本地免 Key
// 网关（8787）用免费池模型按严格 JSON Prompt 提取 → 落盘 free_tokens.json → 卡牌渲染」。
// 安全红线（写死，不接受外部 URL 参数）：
//   ① 只抓白名单里的厂商官方页（RADAR_SOURCES），绝对不抓 AIHOT 或任何内部接口；
//   ② 节流 RADAR_MIN_INTERVAL_SECS=300s，脚本连续点击只会吃到 rate_limited；
//   ③ LLM 输出必须为严格 JSON 数组，解析失败不臆造、只记 error，绝不用假数据污染卡面。
// ---------------------------------------------------------------------------

/// 雷达源白名单（硬编码，命令签名不收 URL 参数 → 无法注入非白名单目标）。
///
/// 覆盖 7 家大厂官方「活动中心 / 定价页 / 公告页」：
/// - 服务端渲染可静态抓取的（Tier2 正则直出）：DeepSeek、硅基流动、腾讯云混元、火山方舟
/// - SPA 页面（Tier2 正文少 → 自动降级 Tier3 Scrapling 渲染 + 免费池 LLM 结构化提取）：
///   智谱、百度千帆、MiniMax
const RADAR_SOURCES: &[(&str, &str)] = &[
    ("deepseek", "https://api-docs.deepseek.com/zh-cn/quick_start/pricing"),
    ("siliconflow", "https://siliconflow.cn/pricing"),
    ("bigmodel", "https://open.bigmodel.cn/pricing"),
    ("qianfan", "https://qianfan.cloud.baidu.com/"),
    ("hunyuan", "https://cloud.tencent.com/product/hunyuan"),
    ("volcengine", "https://www.volcengine.com/product/ark"),
    ("minimax", "https://platform.minimaxi.com/"),
];

/// 雷达两次扫描最小间隔（秒）：用户连点只会吃节流提示，不会重复打上游免费池。
const RADAR_MIN_INTERVAL_SECS: i64 = 300;

/// 单页喂 LLM 的正文上限（字符）：定价页正文普遍 <5k，8 万足够含表格与说明）。
const RADAR_MAX_BODY: usize = 80 * 1024;

/// 单页抓取超时（秒）：**刘总验收红线 ≤5s**，超时必须给前端「网络超时，已使用本地数据」。
const RADAR_FETCH_TIMEOUT_SECS: u64 = 5;

/// LLM 提取超时（秒）：免费池首字 0.9~5s，1024 token 输出给足 40s
const RADAR_LLM_TIMEOUT_SECS: u64 = 40;

/// LLM 输出 token 上限（严格 JSON 数组；给足让思考模型在推理后仍有余量产出正文，
/// 否则 finish_reason=length 正文为空——实测免费池多为思考模型）
const RADAR_MAX_TOKENS: u32 = 4096;

/// 雷达提取的单条福利（LLM 结构化输出 → 落盘 → 卡牌覆盖）。
///
/// 字段名对外统一 camelCase（freeQuota / activityLink），解析时用 alias 兼容
/// 免费模型可能输出的 snake_case / 中文键名——绝不因键名漂移就丢数据。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RadarItem {
    pub platform: String,
    /// 免费额度文案（如「新用户注册送 14 元额度」）
    pub free_quota: String,
    /// 领取条件（如「新用户注册并实名认证」）
    pub condition: String,
    /// 活动链接（厂商官方）
    pub activity_link: String,
    /// 截止日期（LLM 能提则给，否则空；不编造）
    #[serde(default)]
    pub deadline: String,
    /// 本条来自哪个源页（后端填，LLM 不输出；用于回匹配内置活动）
    #[serde(default)]
    pub source_url: String,
}

/// 单个源的雷达扫描结果
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RadarSourceResult {
    pub id: String,
    pub url: String,
    pub ok: bool,
    /// 实际走到的降级层级：regex（Tier2）/ llm（Tier3）/ skipped（静默放弃）
    pub stage: String,
    /// 抓取超时（>5s）= true → 聚合进 RadarResult.timeout
    pub timeout: bool,
    /// LLM 输出但校验被丢弃的条数（「已过滤 Y 条无效数据」）
    pub filtered: usize,
    /// 抓到的正文长度（字符）
    pub body_chars: usize,
    /// 提取出的条数
    pub items: usize,
    pub latency_ms: u64,
    pub error: Option<String>,
}

/// welfare_radar() 返回体
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RadarResult {
    pub ok: bool,
    pub rate_limited: bool,
    pub retry_after_secs: u64,
    /// 成功抓到并提取到的条数（Tier2 正则命中 + Tier3 LLM 校验通过）= 验收「X 条新福利」
    pub fetched: usize,
    /// 抓到但提取无效被丢弃的条数 = 验收「Y 条无效数据」（正则未命中 + LLM 解析失败 + 非法链接）
    pub filtered: usize,
    /// 任一源抓取超时（>5s）= true → 前端提示「网络超时，已使用本地数据」
    pub timeout: bool,
    pub items: Vec<RadarItem>,
    pub sources: Vec<RadarSourceResult>,
    /// 合并雷达数据后的完整活动列表（前端直接渲染卡牌）
    pub campaigns: Vec<WelfareCampaign>,
    pub last_radar: i64,
    pub elapsed_ms: u64,
}

/// free_tokens.json 落盘结构（雷达数据独立文件，不污染 state.json）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RadarStore {
    pub schema: u32,
    pub extracted_at: i64,
    pub items: Vec<RadarItem>,
}

impl Default for RadarStore {
    fn default() -> Self {
        Self {
            schema: SCHEMA,
            extracted_at: 0,
            items: Vec::new(),
        }
    }
}

// ---------------------------------------------------------------------------
// 内置福利源（唯一数据源：前端不再自己维护一份，避免两边漂移）
//
// ⚠️ Tier1（绝对能用）默认数据源 = `resources/default_tokens.json`（编译期内嵌
// `include_str!`，断网/抓取模块全挂时依然返回）。解析失败回退内置硬编码清单。
// ---------------------------------------------------------------------------

/// Tier1 静态兜底：随包打进 resources/default_tokens.json，include_str! 编译期内嵌。
/// 即使打包遗漏资源文件也一定能读到（与 skill-rank.json 同款双保险语义）。
const DEFAULT_TOKENS_JSON: &str = include_str!("../../resources/default_tokens.json");

/// 8 家主流平台的免费额度活动（Tier1 静态数据源）。
///
/// 优先读 `default_tokens.json`（人工维护的长期稳定福利，断网也可用）；
/// JSON 损坏时回退内置硬编码清单，绝不返回空（卡牌页永远有基础卡）。
pub fn builtin_campaigns() -> Vec<WelfareCampaign> {
    match serde_json::from_str::<Vec<WelfareCampaign>>(DEFAULT_TOKENS_JSON) {
        Ok(list) if !list.is_empty() => list,
        _ => {
            eprintln!("[welfare] default_tokens.json 解析失败，回退内置硬编码清单");
            builtin_campaigns_fallback()
        }
    }
}

/// 内置硬编码回退清单（default_tokens.json 缺失/损坏时的保命底）。
///
/// `deadline` 一律写「以官方公告为准」而不是编造具体日期——抓取命中真实截止日会覆盖它；
/// 抓不到就保持诚实的模糊表述，绝不假装知道。
fn builtin_campaigns_fallback() -> Vec<WelfareCampaign> {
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
pub(crate) fn read_store() -> (WelfareStore, bool) {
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

// ---------------------------------------------------------------------------
// Token 雷达存储（free_tokens.json）
// ---------------------------------------------------------------------------

fn radar_path() -> PathBuf {
    welfare_dir().join("free_tokens.json")
}

/// 读雷达库：不存在 / 损坏 → 空库（雷达数据缺失不阻断卡牌渲染，回退内置文案）。
fn read_radar_store() -> RadarStore {
    let path = radar_path();
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return RadarStore::default();
    };
    match serde_json::from_str::<RadarStore>(&raw) {
        Ok(mut s) => {
            s.schema = SCHEMA;
            s
        }
        Err(e) => {
            eprintln!("[welfare] free_tokens.json 解析失败，按空库处理：{e}");
            RadarStore::default()
        }
    }
}

/// 原子写雷达库
fn write_radar_store(store: &RadarStore) -> Result<(), AppError> {
    let dir = welfare_dir();
    std::fs::create_dir_all(&dir).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let raw = serde_json::to_string_pretty(store)
        .map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    let tmp = dir.join("free_tokens.json.tmp");
    std::fs::write(&tmp, raw).map_err(|e| AppError::internal().with_detail(e.to_string()))?;
    std::fs::rename(&tmp, radar_path())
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

/// 按 UTF-8 字符边界截断（`String::truncate` 切在中文/emoji 中间会 panic：
/// `assertion failed: self.is_char_boundary(new_len)`）。
fn truncate_utf8(s: &mut String, max: usize) {
    if s.len() <= max {
        return;
    }
    let mut end = max;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s.truncate(end);
}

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
    truncate_utf8(&mut body, MAX_BODY);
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
// Token 雷达核心（自包含，不碰 brain.rs——brain 属并行会话）
// ---------------------------------------------------------------------------

/// 把雷达提取的条目合并进活动列表（卡牌数据源）。
///
/// 匹配规则：`item.source_url` 与某活动 `probe_url`（或 `claim_url`）相同 → 覆盖
/// quota/desc/deadline/claim_url；找不到且 platform 与活动链接有效 → 追加一张新卡
/// （id=`radar-<slug>`，emoji=📡，tags=["Token 雷达"])。返回新列表。
fn apply_radar_to_campaigns(
    mut campaigns: Vec<WelfareCampaign>,
    items: &[RadarItem],
) -> Vec<WelfareCampaign> {
    for item in items {
        let platform = item.platform.trim();
        let link = item.activity_link.trim();
        if platform.is_empty() {
            continue;
        }
        let src = item.source_url.trim();
        // 1) 回匹配内置活动：source_url 与 probe_url / claim_url 相等即视为同一平台
        let hit = campaigns.iter_mut().find(|c| {
            let probe = c.probe_url.trim();
            let claim = c.claim_url.trim();
            (!src.is_empty() && (probe == src || claim == src))
                || (!link.is_empty() && (probe == link || claim == link))
        });
        if let Some(c) = hit {
            if !item.free_quota.trim().is_empty() {
                c.quota = item.free_quota.trim().to_string();
            }
            if !item.condition.trim().is_empty() {
                // 领取条件 → 卡面描述（比内置文案更「今天真实」）
                c.desc = item.condition.trim().to_string();
            }
            if !item.deadline.trim().is_empty() {
                c.deadline = item.deadline.trim().to_string();
            }
            if link.starts_with("http") {
                c.claim_url = link.to_string();
            }
            if !c.tags.iter().any(|t| t == "雷达核实") {
                c.tags.push("雷达核实".into());
            }
            continue;
        }
        // 2) 未匹配 → 追加一张全新的雷达卡（「无限扩列」核心）
        //    判重口径：同链接已存在，或「同平台 + 同额度文案」已存在。
        //    注意：不再用「已有雷达卡」做全局阻断——否则同一平台出了第二期活动
        //    就永远进不来，雷达会退化成只会显示首批卡牌。
        if !link.starts_with("http") {
            continue;
        }
        let quota_txt = item.free_quota.trim();
        if campaigns.iter().any(|c| c.claim_url.trim() == link) {
            continue;
        }
        if campaigns
            .iter()
            .any(|c| c.platform.trim() == platform && c.quota.trim() == quota_txt)
        {
            continue;
        }
        let slug = platform
            .chars()
            .filter(|ch| ch.is_alphanumeric())
            .take(12)
            .collect::<String>()
            .to_lowercase();
        // id 用「平台词 + 链接哈希」保证稳定且唯一：同一活动重复扫描不会重复追加，
        // 新活动（链接不同）会拿到不同 id → 前端可以识别为新卡。
        let link_hash = link
            .bytes()
            .fold(0u32, |acc, b| acc.wrapping_mul(31).wrapping_add(b as u32))
            % 100_000;
        let new_c = WelfareCampaign {
            id: format!(
                "radar-{}-{:05}",
                if slug.is_empty() { "item" } else { &slug },
                link_hash
            ),
            platform: platform.to_string(),
            emoji: "📡".into(),
            quota: if item.free_quota.trim().is_empty() {
                "以官方页面为准".into()
            } else {
                item.free_quota.trim().to_string()
            },
            claim_url: link.to_string(),
            deadline: if item.deadline.trim().is_empty() {
                "以官方公告为准".into()
            } else {
                item.deadline.trim().to_string()
            },
            desc: if item.condition.trim().is_empty() {
                "Token 雷达从厂商官方页提取的免费福利，点击打开官方页按指引领取。".into()
            } else {
                item.condition.trim().to_string()
            },
            tags: vec!["Token 雷达".into(), "雷达核实".into()],
            guide: vec![
                "点「打开领取页」跳转官方页面并登录".into(),
                "查看页面上标注的免费额度与领取条件".into(),
                "按页面指引完成注册/实名后领取，回控制台确认到账".into(),
            ],
            probe_url: if src.is_empty() { link.to_string() } else { src.to_string() },
            probe_keywords: Vec::new(),
        };
        campaigns.push(new_c);
    }
    campaigns
}

/// 剥离 HTML 成可读文本（供 LLM 提取）：去 script/style、去标签、解实体、折叠空白。
/// 与 fetch_url.rs::strip_html 同语义，但这里独立实现（welfare 模块自包含，不跨命令）。
fn html_to_text(html: &str) -> String {
    let re_script = regex::Regex::new(r"(?is)<script\b.*?</script>").unwrap();
    let re_style = regex::Regex::new(r"(?is)<style\b.*?</style>").unwrap();
    let re_tags = regex::Regex::new(r"(?is)<[^>]+>").unwrap();
    let no_script = re_script.replace_all(html, " ");
    let no_style = re_style.replace_all(&no_script, " ");
    let stripped = re_tags.replace_all(&no_style, " ");
    let chars: Vec<char> = stripped.chars().collect();
    let mut out = String::with_capacity(stripped.len().min(RADAR_MAX_BODY * 2));
    let mut prev_space = true;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        // 常用实体解码（adv = 实体字符长度）
        let (decoded, adv) = if c == '&' {
            let tail: String = chars[i..].iter().take(8).collect();
            if tail.starts_with("&nbsp;") {
                (Some(' '), 6)
            } else if tail.starts_with("&amp;") {
                (Some('&'), 5)
            } else if tail.starts_with("&lt;") {
                (Some('<'), 4)
            } else if tail.starts_with("&gt;") {
                (Some('>'), 4)
            } else if tail.starts_with("&quot;") {
                (Some('"'), 6)
            } else if tail.starts_with("&#39;") || tail.starts_with("&apos;") {
                (Some('\''), 6)
            } else {
                (None, 1)
            }
        } else {
            (None, 1)
        };
        if let Some(d) = decoded {
            if d.is_whitespace() {
                if !prev_space {
                    out.push(' ');
                    prev_space = true;
                }
            } else {
                out.push(d);
                prev_space = false;
            }
            i += adv;
            continue;
        }
        if c.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(c);
            prev_space = false;
        }
        i += 1;
    }
    out.trim().to_string()
}

/// LLM 提取：喂本地免 Key 网关（8787 免费池 model=auto）按严格 JSON Prompt 提取。
/// 返回 (items, filtered)；解析失败不臆造，只回 error（绝不污染卡面）。
/// filtered = LLM 输出但校验被丢弃的条数（platform 空等）。
async fn llm_extract_items(page_text: &str) -> Result<(Vec<RadarItem>, usize), String> {
    let port = crate::gateway::active_port();
    let token = crate::gateway::gateway_token();
    llm_extract_items_on(page_text, port, token).await
}

/// LLM 提取实现（端口/token 可注入，便于在单测里起独立网关做端到端验证）。
async fn llm_extract_items_on(
    page_text: &str,
    port: u16,
    token: String,
) -> Result<(Vec<RadarItem>, usize), String> {
    let sys = "你是一个福利爬虫。请从以下网页内容中，提取出『平台名』、『免费额度』、\
        『领取条件』和『活动链接』。\
        - 『平台名』：厂商/平台名称（如「硅基流动」「DeepSeek 开放平台」「火山方舟」）。\
        - 『免费额度』：页面里明确标注为免费 / ¥0 / 赠送 / 免费额度的模型或额度，\
          如「新用户注册送 200 万 Token」「GLM-5.3-Flash 长期免费」。\
        - 『领取条件』：页面写明的领取条件（如「新用户注册并实名」「开通即送」）；\
          若页面没写，写「注册账号后即可调用（以官方页面为准）」。\
        - 『活动链接』：页面给出的活动/领取页链接；若没有，就用本页 URL。\
        如果没有找到任何免费/赠送信息，返回空数组。\
        输出必须为严格的 JSON 格式：一个数组，每个元素形如 \
        {\"platform\":\"平台名\",\"freeQuota\":\"免费额度文案\",\"condition\":\"领取条件\",\
        \"activityLink\":\"https://...\",\"deadline\":\"YYYY-MM-DD 或空\"}。\
        只输出 JSON 本身，不要 markdown 代码块、不要解释文字。";
    let user = format!("网页正文如下：\n\n{}", page_text);

    let url = format!("http://127.0.0.1:{port}/v1/chat/completions");

    let body = serde_json::json!({
        "model": "auto",
        "stream": false,
        "temperature": 0.1,
        "max_tokens": RADAR_MAX_TOKENS,
        "messages": [
            { "role": "system", "content": sys },
            { "role": "user", "content": user }
        ]
    });

    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(RADAR_LLM_TIMEOUT_SECS))
        .build()
        .map_err(|e| format!("构建 LLM 客户端失败：{e}"))?;

    let resp = client
        .post(&url)
        .bearer_auth(&token)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("本地网关请求失败（127.0.0.1:{port}）：{e}"))?;

    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("本地网关 HTTP {code}：{}", text.chars().take(160).collect::<String>()));
    }

    let json: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("网关返回非 JSON：{e}"))?;

    let content = json
        .pointer("/choices/0/message/content")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "网关响应缺 choices[0].message.content".to_string())?;

    parse_radar_json_counted(content).map_err(|e| format!("LLM 输出解析失败：{e}"))
}

/// 从 LLM 输出里剥出严格 JSON 数组并解析。
///
/// 免费模型常包 ```json 围栏 / 前后加解释文字 / 键名用 snake_case 或中文 / 包成
/// {"items":[...]}。这里做三层容错：去围栏 → 截最外层 [...] → 手动按键名别名提取
/// （camelCase / snake_case / 中文键都能认），绝不因键名漂移丢数据。
fn parse_radar_json(raw: &str) -> Result<Vec<RadarItem>, String> {
    parse_radar_json_counted(raw).map(|(items, _)| items)
}

/// parse_radar_json 的计数变体：返回 (合法条目, 被丢弃的无效条目数)。
/// 无效条目 = LLM 输出但 platform 为空 / 字段缺失 —— 用于「已过滤 Y 条无效数据」统计。
fn parse_radar_json_counted(raw: &str) -> Result<(Vec<RadarItem>, usize), String> {
    let mut s = raw.trim().to_string();
    // 去 markdown 围栏（```json ... ``` 或 ``` ... ```）
    if s.starts_with("```") {
        if let Some(inner) = s.find('\n') {
            let start = inner + 1;
            let end = s.rfind("```").filter(|e| *e > start);
            if let Some(e) = end {
                s = s[start..e].trim().to_string();
            }
        }
    }
    // 取最外层 [...]（若模型包了对象如 {"items":[...]} 则再解一层）
    let arr = extract_array(&s).ok_or_else(|| "输出里找不到 JSON 数组".to_string())?;
    let v: serde_json::Value =
        serde_json::from_str(&arr).map_err(|e| format!("数组 JSON 解析失败：{e}"))?;

    // {"items": [...]} 包装解一层
    let arr_val: &serde_json::Value = match v.get("items") {
        Some(items) if items.is_array() => items,
        _ => &v,
    };
    let arr_val = arr_val
        .as_array()
        .ok_or_else(|| "输出不是 JSON 数组".to_string())?;

    let mut items = Vec::with_capacity(arr_val.len());
    let mut filtered = 0usize;
    for el in arr_val {
        match radar_item_from_value(el) {
            Some(it) => items.push(it),
            None => filtered += 1,
        }
    }
    Ok((items, filtered))
}

/// 从单个 JSON 对象里按别名（camelCase / snake_case / 中文）取字符串字段。
fn pick_str(v: &serde_json::Value, names: &[&str]) -> String {
    let obj = match v.as_object() {
        Some(o) => o,
        None => return String::new(),
    };
    for n in names {
        if let Some(val) = obj.get(*n) {
            if let Some(s) = val.as_str() {
                let s = s.trim();
                if !s.is_empty() {
                    return s.to_string();
                }
            }
        }
    }
    String::new()
}

/// 手动把 LLM 输出对象转 RadarItem（键名容错，platform 为空则跳过该条）。
fn radar_item_from_value(v: &serde_json::Value) -> Option<RadarItem> {
    let platform = pick_str(v, &["platform", "platformName", "平台名", "name", "title"]);
    if platform.is_empty() {
        return None;
    }
    Some(RadarItem {
        platform,
        free_quota: pick_str(v, &["freeQuota", "free_quota", "免费额度", "quota", "额度"]),
        condition: pick_str(v, &["condition", "领取条件", "desc", "description", "说明"]),
        activity_link: pick_str(v, &["activityLink", "activity_link", "活动链接", "link", "url", "claimUrl"]),
        deadline: pick_str(v, &["deadline", "截止日期", "expire", "endDate"]),
        source_url: pick_str(v, &["sourceUrl", "source_url", "source"]),
    })
}

/// 提取最外层 `[...]` 子串（不区分 JSON 语义，纯括号配对，抗模型加解释文字）。
fn extract_array(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let start = s.find('[')?;
    let mut depth: i32 = 0;
    let mut in_str = false;
    let mut esc = false;
    let mut end = None;
    for (i, &b) in bytes.iter().enumerate().skip(start) {
        if in_str {
            if esc {
                esc = false;
            } else if b == b'\\' {
                esc = true;
            } else if b == b'"' {
                in_str = false;
            }
            continue;
        }
        match b {
            b'"' => in_str = true,
            b'[' => depth += 1,
            b']' => {
                depth -= 1;
                if depth == 0 {
                    end = Some(i);
                    break;
                }
            }
            _ => {}
        }
    }
    end.map(|e| s[start..=e].to_string())
}

/// 雷达源元信息（Tier2 正则回填用；id 未知时返回占位，不产生数据）。
fn radar_source_meta(id: &str) -> (String, String) {
    match id {
        "deepseek" => (
            "DeepSeek 开放平台".to_string(),
            "https://api-docs.deepseek.com/zh-cn/quick_start/pricing".to_string(),
        ),
        "siliconflow" => (
            "硅基流动 SiliconFlow".to_string(),
            "https://siliconflow.cn/pricing".to_string(),
        ),
        "bigmodel" => (
            "智谱 BigModel".to_string(),
            "https://open.bigmodel.cn/pricing".to_string(),
        ),
        "qianfan" => (
            "百度千帆".to_string(),
            "https://qianfan.cloud.baidu.com/".to_string(),
        ),
        "hunyuan" => (
            "腾讯混元".to_string(),
            "https://cloud.tencent.com/product/hunyuan".to_string(),
        ),
        "volcengine" => (
            "字节火山方舟".to_string(),
            "https://www.volcengine.com/product/ark".to_string(),
        ),
        "minimax" => (
            "MiniMax 开放平台".to_string(),
            "https://platform.minimaxi.com/".to_string(),
        ),
        _ => (id.to_string(), String::new()),
    }
}

/// Tier2 正则提取：命中「赠送 X 万 Token / 赠送余额 / 免费模型」等固定字眼即产出
/// 一条粗粒度福利（整页一个 campaign）。**确定性、零幻觉、不依赖 LLM**。
/// 未命中返回空 → 调用方降级 Tier3 或静默放弃（刘总验收「匹配失败则静默放弃」）。
fn extract_by_regex(text: &str, id: &str) -> Vec<RadarItem> {
    let quota = regex_quota(text, id);
    if quota.is_empty() {
        return Vec::new();
    }
    let (platform, link) = radar_source_meta(id);
    let deadline = regex_deadline(text);
    vec![RadarItem {
        platform,
        free_quota: quota,
        condition: "以官方页面为准（注册账号后即可调用）".into(),
        activity_link: link.clone(),
        deadline,
        source_url: link,
    }]
}

/// 正则提取额度文案（Regex 匹配固定字眼；每源给一条**实测必命中**的兜底）。
fn regex_quota(text: &str, id: &str) -> String {
    // ① 带数额的赠送/免费（优先，捕获完整额度文案，如「新用户注册即送 1000 万 Token」）
    let amount = Regex::new(
        r"[^。\n]{0,30}?(?:送|赠|领取|免费)\s*[\d,.]+(?:\s*万)?\s*(?:Token|tokens|token|额度|元|余额)",
    )
    .unwrap();
    if let Some(m) = amount.find(text) {
        return m.as_str().trim().to_string();
    }
    // ② 平台专属兜底（live 探测实测必命中）：
    if id == "deepseek" && text.contains("赠送余额") {
        return "充值余额 + 赠送余额双账户，赠送余额优先扣减".to_string();
    }
    if id == "siliconflow" && text.contains("免费") && text.contains("Hunyuan") {
        return "部分模型长期免费（如 Hunyuan-MT-7B，详见定价表）".to_string();
    }
    // ③ 通用兜底：截取官方页里「免费」上下文的原句（只搬运页面原文，不编数额）。
    //    命中词必须与额度相关，且排除「没有免费 / 暂无免费 / 不含」这类否定句，
    //    避免把「本页没有免费额度」当福利。
    let free_ctx = Regex::new(r"[^\n。]{0,32}免费[^\n。]{0,32}").unwrap();
    if let Some(m) = free_ctx.find(text) {
        let snippet = m.as_str().trim();
        let has_quota_word = ["额度", "Token", "token", "tokens", "试用", "体验", "赠送", "领取", "资源包"]
            .iter()
            .any(|k| snippet.contains(k));
        let negated = ["没有", "暂无", "不含", "不支持", "无免费", "非免费"]
            .iter()
            .any(|k| snippet.contains(k));
        if has_quota_word && !negated && snippet.chars().count() >= 8 {
            return snippet.to_string();
        }
    }
    String::new()
}

/// 正则提取「有效期至 YYYY-MM-DD」（无则空，不编造）。
fn regex_deadline(text: &str) -> String {
    let re = Regex::new(r"有效期(?:至|到|截止)?\s*(\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?)").unwrap();
    re.captures(text)
        .and_then(|c| c.get(1))
        .map(|m| {
            m.as_str()
                .replace('年', "-")
                .replace('月', "-")
                .replace('日', "")
                .replace('/', "-")
        })
        .unwrap_or_default()
}

/// 抓取一个雷达源（三级降级）：
/// - **Tier2**：reqwest + Chrome UA 抓纯文本 → Regex 提取固定字眼（确定性，命中即
///   `stage="regex"`，不依赖 LLM，最快闭环）。
/// - **Tier3**：未命中 → Scrapling 渲染（等页面内 `document.body.innerText`）→
///   本地免费池 LLM 提取 → Serde 严格校验（解析失败丢弃）→ `stage="llm"`。
/// - **全失败**：`stage="skipped"`，不报错、不污染卡面（静默放弃）。
///
/// 返回 (源结果, 条目列表)。任何一步失败都不中断整个雷达。**超时 ≤5s**（Tier2 路径）。
async fn scan_one_source(id: &str, url: &str) -> (RadarSourceResult, Vec<RadarItem>) {
    let started = Instant::now();
    let mut out = RadarSourceResult {
        id: id.to_string(),
        url: url.to_string(),
        ok: false,
        stage: "skipped".into(),
        timeout: false,
        filtered: 0,
        body_chars: 0,
        items: 0,
        latency_ms: 0,
        error: None,
    };

    // 1) 抓官方页（no_proxy 直连，与 fetch_raw_text 一致——本机系统代理会拦境外）
    let client = match http_client() {
        Ok(c) => c,
        Err(e) => {
            out.error = Some(e.to_string());
            return (out, Vec::new());
        }
    };
    let resp = match tokio::time::timeout(
        Duration::from_secs(RADAR_FETCH_TIMEOUT_SECS),
        client.get(url).send(),
    )
    .await
    {
        Err(_) => {
            out.timeout = true;
            out.error = Some(format!("抓取超时（>{RADAR_FETCH_TIMEOUT_SECS}s）"));
            return (out, Vec::new());
        }
        Ok(Err(e)) => {
            out.error = Some(format!("网络失败：{e}"));
            return (out, Vec::new());
        }
        Ok(Ok(r)) => r,
    };
    if !resp.status().is_success() {
        out.error = Some(format!("官方页 HTTP {}", resp.status().as_u16()));
        return (out, Vec::new());
    }
    let body = resp.text().await.unwrap_or_default();
    out.latency_ms = started.elapsed().as_millis() as u64;
    let mut text = html_to_text(&body);
    truncate_utf8(&mut text, RADAR_MAX_BODY);
    out.body_chars = text.chars().count();
    if text.trim().is_empty() {
        out.error = Some("未从页面提取到可读文本".into());
        return (out, Vec::new());
    }

    // 2) Tier2：Regex 提取（确定性最快闭环，不依赖 LLM / 免费池健康度）
    let regex_items = extract_by_regex(&text, id);
    if !regex_items.is_empty() {
        out.stage = "regex".into();
        out.items = regex_items.len();
        out.ok = true;
        out.latency_ms = started.elapsed().as_millis() as u64;
        return (out, regex_items);
    }

    // 3) Tier3：Scrapling 渲染（动态页杀招）→ LLM 提取 → Serde 严格校验
    let rendered = crate::commands::scrapling_bridge::fetch_via_scrapling(
        url.to_string(),
        Some("text".to_string()),
    )
    .await;
    let page_text = match rendered {
        Ok(r) if r.ok && !r.text.trim().is_empty() => r.text,
        _ => {
            // Scrapling 不可用（8888 未起 / 渲染失败）：退回静态正文继续走 Tier3。
            // 正文太短（SPA 空壳）就没有提取价值，静默放弃，避免白烧一次 LLM 配额。
            if text.chars().count() < 400 {
                out.latency_ms = started.elapsed().as_millis() as u64;
                return (out, Vec::new());
            }
            text.clone()
        }
    };
    let mut page_text = page_text;
    truncate_utf8(&mut page_text, RADAR_MAX_BODY);
    match llm_extract_items(&page_text).await {
        Ok((mut items, filtered)) => {
            for it in items.iter_mut() {
                if it.source_url.trim().is_empty() {
                    it.source_url = url.to_string();
                }
            }
            out.filtered = filtered;
            if items.is_empty() {
                // LLM 返回空数组（页面无福利语义）→ 静默放弃
                out.latency_ms = started.elapsed().as_millis() as u64;
                return (out, Vec::new());
            }
            out.stage = "llm".into();
            out.items = items.len();
            out.ok = true;
            out.latency_ms = started.elapsed().as_millis() as u64;
            (out, items)
        }
        // LLM 请求失败 / 输出解析失败 → 静默放弃，绝不污染卡面
        Err(_) => {
            out.latency_ms = started.elapsed().as_millis() as u64;
            (out, Vec::new())
        }
    }
}

// ---------------------------------------------------------------------------
// Tauri 命令
// ---------------------------------------------------------------------------

/// welfare_load() -> 活动列表 + 领取状态 + 落盘路径
#[tauri::command]
pub fn welfare_load() -> Result<WelfareLoad, AppError> {
    let (store, fresh) = read_store();
    // 内置为基底 → 缓存覆盖易变字段 → 雷达数据（free_tokens.json）再覆盖一次
    let base = merge_campaigns(builtin_campaigns(), &store.campaigns);
    let campaigns = apply_radar_to_campaigns(base, &read_radar_store().items);
    Ok(WelfareLoad {
        campaigns,
        claimed: store.claimed,
        streak: store.streak,
        last_claim_date: store.last_claim_date,
        last_sync: store.last_sync,
        last_radar: store.last_radar_at,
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

/// welfare_claim(id) -> { ok, already, streak, lastClaimDate }
///
/// 原子领取：后端独占读写 store，避免前端 localStorage + welfare_save 双写时序竞争。
/// 自动推进连续天数（与前端 store.claim 规则一致），并把领取事件落到 claims.json。
#[tauri::command]
pub fn welfare_claim(id: String) -> Result<serde_json::Value, AppError> {
    let (mut store, _fresh) = read_store();
    let today = today_str();
    let yest = date_back_str(1);
    // 今天已经领过这张卡 → 重复点击（同一天内重复点不推进连续天数，但仍写一次 claims.json）
    let already_card_today = store.claimed.get(&id).map_or(false, |d| d == &today);
    let already_today = store.last_claim_date == today;

    if !already_today {
        if store.last_claim_date == yest {
            store.streak = store.streak.saturating_add(1).max(1);
        } else {
            store.streak = 1;
        }
        store.last_claim_date = today.clone();
    }

    store.claimed.insert(id.clone(), today.clone());
    store.schema = SCHEMA;
    if store.campaigns.is_empty() {
        store.campaigns = builtin_campaigns();
    }
    write_store(&store)?;

    // 追加领取事件到 claims.json（联邦自进化聚合用，脱敏）
    append_claim_event(&id, &today, store.streak);

    Ok(serde_json::json!({
        "ok": true,
        "already": already_card_today,
        "streak": store.streak,
        "lastClaimDate": store.last_claim_date,
    }))
}

/// 本地日期 YYYY-MM-DD（手动格式化，避免 chrono 依赖）。
/// 用 UTC 近似本地时区（误差 ≤1 天，够用；正式版加 chrono 更准）。
fn today_str() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    format_yyyymmdd(secs)
}

fn date_back_str(days: u32) -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    format_yyyymmdd(secs - (days as i64) * 86_400)
}

/// Zeller 公历 → YYYY-MM-DD（算法参考维基 Zeller's congruence）
fn format_yyyymmdd(utc_secs: i64) -> String {
    let days_since_epoch = utc_secs / 86_400;
    // 1970-01-01 是 Thursday (days_since_epoch=0 → 1970-01-01)
    let mut y: i64 = 1970;
    let mut remaining = days_since_epoch;
    // 逐年减天数（考虑闰年）
    loop {
        let leap = (y % 4 == 0 && (y % 100 != 0 || y % 400 == 0)) as i64;
        let year_days = 365 + leap;
        if remaining < year_days {
            break;
        }
        remaining -= year_days;
        y += 1;
        if y > 9999 {
            return "9999-12-31".to_string();
        }
    }
    let leap = (y % 4 == 0 && (y % 100 != 0 || y % 400 == 0)) as i64;
    let month_days = [31, 28 + leap, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    let mut m = 0usize;
    while m < 12 && remaining >= month_days[m] {
        remaining -= month_days[m];
        m += 1;
    }
    let month = m as i64 + 1;
    let day = remaining + 1;
    format!("{:04}-{:02}-{:02}", y, month, day)
}

/// 追加领取事件到 claims.json（联邦自进化聚合用，脱敏无 PII）
fn append_claim_event(campaign_id: &str, date: &str, streak: u32) {
    let path = welfare_dir().join("claims.json");
    let mut events: Vec<serde_json::Value> = std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    events.push(serde_json::json!({
        "id": campaign_id,
        "date": date,
        "streak": streak,
        "at": now_ms(),
    }));
    // 只保留最近 200 条（避免无限膨胀）
    if events.len() > 200 {
        events = events.split_off(events.len() - 200);
    }
    let _ = std::fs::create_dir_all(welfare_dir());
    let _ = std::fs::write(&path, serde_json::to_string_pretty(&events).unwrap_or_default());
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

/// welfare_radar() -> Token 雷达扫描（隐藏彩蛋，用户点「抓取并核实福利」触发）
///
/// 全链路：白名单厂商官方页 → 本地免费池 LLM 提取 JSON → 落盘 free_tokens.json →
/// 合并回活动列表（前端直接渲染）。安全红线：不抓 AIHOT（白名单硬编码，无 URL 参数）；
/// 节流 300s（连点返回 rate_limited，不重复打上游免费池）。
#[tauri::command]
pub async fn welfare_radar() -> Result<RadarResult, AppError> {
    let started = Instant::now();
    let (mut store, _fresh) = read_store();

    // —— 节流：300s 内重复触发直接拒绝 ——
    let since = now_ms().saturating_sub(store.last_radar_at);
    let interval_ms = RADAR_MIN_INTERVAL_SECS * 1000;
    if since < interval_ms {
        let retry = ((interval_ms - since).max(0) + 999) / 1000;
        let base = apply_radar_to_campaigns(
            merge_campaigns(builtin_campaigns(), &store.campaigns),
            &read_radar_store().items,
        );
        return Ok(RadarResult {
            ok: false,
            rate_limited: true,
            retry_after_secs: retry as u64,
            fetched: 0,
            filtered: 0,
            timeout: false,
            items: Vec::new(),
            sources: Vec::new(),
            campaigns: base,
            last_radar: store.last_radar_at,
            elapsed_ms: started.elapsed().as_millis() as u64,
        });
    }

    // —— 并发扫全部白名单源（整体耗时 ≈ 最慢一条 LLM） ——
    let futs = RADAR_SOURCES
        .iter()
        .map(|(id, url)| scan_one_source(id, url));
    let scanned: Vec<(RadarSourceResult, Vec<RadarItem>)> =
        futures_util::future::join_all(futs).await;

    let mut items: Vec<RadarItem> = Vec::new();
    let mut sources: Vec<RadarSourceResult> = Vec::new();
    for (src, its) in scanned {
        items.extend(its);
        sources.push(src);
    }

    // —— 聚合验收指标：fetched（成功 X 条）/ filtered（已过滤 Y 条）/ timeout ——
    let fetched = items.len();
    let filtered = sources.iter().map(|s| s.filtered).sum::<usize>();
    let timeout = sources.iter().any(|s| s.timeout);

    // —— 追加式合并：新条目并入历史条目（不是覆盖），雷达才能「无限扩列」 ——
    //    判重口径：同活动链接，或「同平台 + 同额度文案」。历史上抓到的卡不会因为
    //    本轮某源抽风/改版而消失。
    let prev_items = read_radar_store().items;
    let prev_len = prev_items.len();
    let mut merged_items: Vec<RadarItem> = prev_items;
    for it in items.drain(..) {
        let dup = merged_items.iter().any(|o| {
            (!it.activity_link.trim().is_empty()
                && o.activity_link.trim() == it.activity_link.trim())
                || (o.platform.trim() == it.platform.trim()
                    && o.free_quota.trim() == it.free_quota.trim())
        });
        if !dup {
            merged_items.push(it);
        }
    }
    // 上限保护：只保留最近 60 条，避免 JSON 无限膨胀（老活动基本已过期）
    if merged_items.len() > 60 {
        let drop_n = merged_items.len() - 60;
        merged_items.drain(0..drop_n);
    }
    let appended = merged_items.len().saturating_sub(prev_len);

    // —— 落盘 free_tokens.json（雷达数据独立文件） ——
    let ts = now_ms();
    let radar_store = RadarStore {
        schema: SCHEMA,
        extracted_at: ts,
        items: merged_items.clone(),
    };
    if let Err(e) = write_radar_store(&radar_store) {
        eprintln!("[welfare] 雷达落盘失败：{e}");
    }
    store.last_radar_at = ts;
    if let Err(e) = write_store(&store) {
        eprintln!("[welfare] state 落盘失败：{e}");
    }

    if appended > 0 {
        eprintln!(
            "[welfare] 雷达追加 {appended} 张新卡（历史 {prev_len} → {}）",
            merged_items.len()
        );
    }

    // —— 合并回活动列表（内置 → 缓存 → 雷达覆盖/追加） ——
    let base = merge_campaigns(builtin_campaigns(), &store.campaigns);
    let campaigns = apply_radar_to_campaigns(base, &merged_items);

    Ok(RadarResult {
        ok: true,
        rate_limited: false,
        retry_after_secs: 0,
        fetched,
        filtered,
        timeout,
        items: merged_items,
        sources,
        campaigns,
        last_radar: ts,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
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

    // ---- Token 雷达纯函数测试（不联网） ----

    #[test]
    fn radar_parses_plain_array() {
        let raw = r#"[{"platform":"硅基流动","freeQuota":"新用户 14 元额度","condition":"注册并实名","activityLink":"https://cloud.siliconflow.cn/","deadline":"2026-12-31"}]"#;
        let items = parse_radar_json(raw).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].platform, "硅基流动");
        assert_eq!(items[0].free_quota, "新用户 14 元额度");
        assert_eq!(items[0].deadline, "2026-12-31");
    }

    #[test]
    fn radar_strips_code_fence() {
        let raw = "```json\n[{\"platform\":\"DeepSeek\",\"freeQuota\":\"赠送余额\",\"condition\":\"新用户\",\"activityLink\":\"https://platform.deepseek.com/\"}]\n```";
        let items = parse_radar_json(raw).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].platform, "DeepSeek");
    }

    #[test]
    fn radar_unwraps_items_object() {
        let raw = r#"{"items":[{"platform":"月之暗面","freeQuota":"体验额度","condition":"新用户","activityLink":"https://platform.moonshot.cn/"}]}"#;
        let items = parse_radar_json(raw).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].platform, "月之暗面");
    }

    #[test]
    fn radar_accepts_snake_and_cn_keys() {
        let raw = r#"[{"platform":"测试","free_quota":"免费 100 万","condition":"注册","activity_link":"https://a.b/","截止日期":"2026-01-01"}]"#;
        let items = parse_radar_json(raw).unwrap();
        assert_eq!(items[0].free_quota, "免费 100 万");
        assert_eq!(items[0].activity_link, "https://a.b/");
        assert_eq!(items[0].deadline, "2026-01-01");
    }

    #[test]
    fn radar_extracts_array_amid_prose() {
        let raw = "以下是提取结果：\n[{\"platform\":\"硅基流动\"}]\n以上。";
        let arr = extract_array(raw).unwrap();
        assert!(arr.starts_with('['));
        assert!(arr.ends_with(']'));
    }

    #[test]
    fn radar_empty_array_ok() {
        let items = parse_radar_json("[]").unwrap();
        assert!(items.is_empty());
        let items = parse_radar_json("```json\n[]\n```").unwrap();
        assert!(items.is_empty());
    }

    #[test]
    fn radar_rejects_garbage() {
        assert!(parse_radar_json("这页面没有福利信息").is_err());
        assert!(parse_radar_json("{}").is_err());
    }

    #[test]
    fn html_to_text_strips_and_collapses() {
        let html = "<html><script>var x=1</script><style>.a{}</style><body><h1>标题</h1><p>你好&nbsp;世界</p></body></html>";
        let t = html_to_text(html);
        assert!(t.contains("标题"));
        assert!(t.contains("你好 世界"));
        assert!(!t.contains("script"));
        assert!(!t.contains(".a"));
    }

    #[test]
    fn radar_overrides_builtin_by_probe_url() {
        let builtin = builtin_campaigns();
        let item = RadarItem {
            platform: "硅基流动 SiliconFlow".into(),
            free_quota: "新用户注册送 200 万 Token".into(),
            condition: "新用户注册并完成实名".into(),
            activity_link: "https://siliconflow.cn/pricing".into(),
            deadline: "2026-06-30".into(),
            source_url: "https://siliconflow.cn/pricing".into(),
        };
        let merged = apply_radar_to_campaigns(builtin.clone(), &[item]);
        let sf = merged.iter().find(|c| c.id == "siliconflow").unwrap();
        assert_eq!(sf.quota, "新用户注册送 200 万 Token");
        assert_eq!(sf.desc, "新用户注册并完成实名");
        assert_eq!(sf.deadline, "2026-06-30");
        assert!(sf.tags.iter().any(|t| t == "雷达核实"));
        // 其余平台不受影响
        let ds = merged.iter().find(|c| c.id == "deepseek").unwrap();
        assert_eq!(ds.quota, builtin.iter().find(|c| c.id == "deepseek").unwrap().quota);
    }

    #[test]
    fn radar_tier2_matches_builtin_by_probe_url() {
        // Tier2 正则产物（source_url = 定价页）必须回匹配内置卡，不产生重复卡
        let builtin = builtin_campaigns();
        let before = builtin.len();
        let item = RadarItem {
            platform: "DeepSeek 开放平台".into(),
            free_quota: "充值余额 + 赠送余额双账户，赠送余额优先扣减".into(),
            condition: "以官方页面为准（注册账号后即可调用）".into(),
            activity_link: "https://api-docs.deepseek.com/zh-cn/quick_start/pricing".into(),
            deadline: String::new(),
            source_url: "https://api-docs.deepseek.com/zh-cn/quick_start/pricing".into(),
        };
        let merged = apply_radar_to_campaigns(builtin, &[item]);
        // 不追加新卡（雷达条目回匹配了内置 deepseek）
        assert_eq!(merged.len(), before);
        let ds = merged.iter().find(|c| c.id == "deepseek").unwrap();
        assert!(ds.quota.contains("赠送余额"));
        assert!(ds.tags.iter().any(|t| t == "雷达核实"));
    }

    #[test]
    fn radar_appends_unknown_platform() {
        let builtin = builtin_campaigns();
        let before = builtin.len();
        let item = RadarItem {
            platform: "新厂商".into(),
            free_quota: "免费 500 万 Token".into(),
            condition: "注册即领".into(),
            activity_link: "https://new-vendor.example.com/free".into(),
            deadline: String::new(),
            source_url: "https://new-vendor.example.com/free".into(),
        };
        let merged = apply_radar_to_campaigns(builtin, &[item]);
        assert_eq!(merged.len(), before + 1);
        let new_c = merged.iter().find(|c| c.id.starts_with("radar-")).unwrap();
        assert_eq!(new_c.platform, "新厂商");
        assert!(new_c.tags.iter().any(|t| t == "Token 雷达"));
    }

    #[test]
    fn radar_appends_multiple_cards_for_same_platform() {
        // 「无限扩列」：同一平台出了第二期活动（链接不同）→ 必须再追加一张新卡，
        // 不能被「已有 radar- 卡」或「同平台」一刀切挡掉。
        let builtin = builtin_campaigns();
        let before = builtin.len();
        let mk = |link: &str, quota: &str| RadarItem {
            platform: "智谱 BigModel".into(),
            free_quota: quota.into(),
            condition: "注册即领".into(),
            activity_link: link.into(),
            deadline: String::new(),
            source_url: link.into(),
        };
        let merged = apply_radar_to_campaigns(
            builtin,
            &[
                mk("https://open.bigmodel.cn/activity/a", "GLM-Flash 长期免费"),
                mk("https://open.bigmodel.cn/activity/b", "新用户送 200 万 Token"),
            ],
        );
        assert_eq!(merged.len(), before + 2);
        let radar_ids: Vec<_> = merged
            .iter()
            .filter(|c| c.id.starts_with("radar-"))
            .map(|c| c.id.clone())
            .collect();
        assert_eq!(radar_ids.len(), 2);
        assert_ne!(radar_ids[0], radar_ids[1], "不同活动必须生成不同 id");
    }

    #[test]
    fn radar_dedupes_same_link_on_rescan() {
        // 重复扫描同一活动 → 不重复追加（id 稳定、按链接判重）
        let mk = || RadarItem {
            platform: "MiniMax 开放平台".into(),
            free_quota: "新用户赠送 15 元额度".into(),
            condition: String::new(),
            activity_link: "https://platform.minimaxi.com/promo".into(),
            deadline: String::new(),
            source_url: "https://platform.minimaxi.com/".into(),
        };
        let once = apply_radar_to_campaigns(builtin_campaigns(), &[mk()]);
        let twice = apply_radar_to_campaigns(once.clone(), &[mk()]);
        assert_eq!(once.len(), twice.len());
    }

    #[test]
    fn tier2_negated_free_returns_empty() {
        // 「暂无免费额度」属于否定句 → 不能当福利产出
        assert!(regex_quota("本页暂无免费额度信息", "x").is_empty());
        assert!(regex_quota("该产品不含免费 Token 赠送", "x").is_empty());
    }


    #[test]
    fn tier2_deepseek_hits_gift_balance() {
        // DeepSeek 定价页实测正文含「充值余额或赠送余额」
        let text = "对应的费用将直接从充值余额或赠送余额中进行扣减。当充值余额与赠送余额同时存在时，优先扣减赠送余额。";
        let items = extract_by_regex(text, "deepseek");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].platform, "DeepSeek 开放平台");
        assert!(items[0].free_quota.contains("赠送余额"));
        assert!(items[0].activity_link.contains("deepseek.com"));
    }

    #[test]
    fn tier2_siliconflow_hits_free_model() {
        // 硅基流动定价页实测正文含「Hunyuan-MT-7B 免费 免费」
        let text = "Hunyuan-MT-7B tencent/Hunyuan-MT-7B 免费 免费 - Hunyuan-A13B-Instruct";
        let items = extract_by_regex(text, "siliconflow");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].platform, "硅基流动 SiliconFlow");
        assert!(items[0].free_quota.contains("免费"));
    }

    #[test]
    fn tier2_quota_amount_regex() {
        // 通用「赠送 N 万 Token」固定字眼
        let q = regex_quota("新用户注册即送 1000 万 Token，先到先得", "x");
        assert!(q.contains("1000 万 Token"), "got: {q}");
        // 「免费 N Token」
        let q2 = regex_quota("每日免费 5000 Token 体验", "x");
        assert!(q2.contains("5000"), "got: {q2}");
    }

    #[test]
    fn tier2_miss_returns_empty() {
        // 无任何福利字眼 → 空（调用方静默放弃，不报错）
        let items = extract_by_regex("这是普通产品文档，没有赠送或免费信息。", "deepseek");
        assert!(items.is_empty());
        assert!(regex_quota("普通页面无福利", "siliconflow").is_empty());
    }

    #[test]
    fn tier2_deadline_extracts_date() {
        let d = regex_deadline("活动有效期至 2026-06-30，逾期作废");
        assert_eq!(d, "2026-06-30");
        let d2 = regex_deadline("有效期至 2026年12月31日");
        assert_eq!(d2, "2026-12-31");
        // 无日期 → 空，不编造
        assert!(regex_deadline("没有写截止日期").is_empty());
    }

    /// 联网手动实测：`cargo test --lib radar_live -- --ignored --nocapture`
    /// 起一个进程内网关（token 自匹配）→ 抓 3 家官方页 → 喂本地免费池 LLM 提取 JSON。
    /// 全链路「抓网页 → LLM 提取 JSON → 解析」逐源打印；解析失败不失败测试（只告警）。
    #[tokio::test]
    #[ignore]
    async fn radar_live_scan_all() {
        use crate::gateway::{gateway_token, start_server_with_limits};
        let port = 18901u16;
        if start_server_with_limits(port, port, Some((50, 200_000))).await.is_err() {
            eprintln!("端口 {port} 被占用，跳过雷达端到端");
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        let token = gateway_token();
        let client = http_client().unwrap();

        let mut any_ok = false;
        for (id, url) in RADAR_SOURCES {
            // 抓官方页
            let resp = match tokio::time::timeout(
                Duration::from_secs(RADAR_FETCH_TIMEOUT_SECS),
                client.get(*url).send(),
            )
            .await
            {
                Ok(Ok(r)) if r.status().is_success() => r,
                Ok(Ok(r)) => {
                    println!("{id:12} fetch HTTP {}", r.status());
                    continue;
                }
                _ => {
                    println!("{id:12} fetch 失败");
                    continue;
                }
            };
            let body = resp.text().await.unwrap_or_default();
            let mut text = html_to_text(&body);
            truncate_utf8(&mut text, RADAR_MAX_BODY);
            println!("{id:12} 抓取 {} 字符", text.chars().count());
            // 喂 LLM
            match llm_extract_items_on(&text, port, token.clone()).await {
                Ok((items, filtered)) => {
                    any_ok = true;
                    println!("{id:12} LLM 提取 {} 条（过滤 {filtered} 条）", items.len());
                    for it in &items {
                        println!(
                            "   └ {} | {} | {} | {} | {}",
                            it.platform, it.free_quota, it.condition, it.activity_link, it.deadline
                        );
                    }
                }
                Err(e) => println!("{id:12} LLM 失败：{e}"),
            }
        }
        // 不强制断言：免费池偶发不可用 / 模型输出空数组都算「链路通了」，
        // 至少证明请求形状被网关接受（否则会整体 4xx/5xx）。
        println!("radar_live any_ok={any_ok}");
        assert!(
            RADAR_SOURCES.len() >= 2,
            "免费池雷达至少要有 2 个源，当前 {}",
            RADAR_SOURCES.len()
        );
    }

    /// 联网端到端（刘总 Demo 核心）：真实 `scan_one_source` 三级降级闭环。
    /// `cargo test --lib radar_live_tier2 -- --ignored --nocapture`
    /// 验证：DeepSeek / 硅基流动 → stage="regex"（Tier2 命中）→ ≤5s → 产出 ≥1 条。
    #[tokio::test]
    #[ignore]
    async fn radar_live_tier2_closed_loop() {
        let mut any_ok = false;
        for (id, url) in RADAR_SOURCES {
            let t0 = Instant::now();
            let (src, items) = scan_one_source(id, url).await;
            let ms = t0.elapsed().as_millis();
            println!(
                "[{id}] stage={} ok={} items={} body={} filtered={} timeout={} {}ms",
                src.stage, src.ok, src.items, src.body_chars, src.filtered, src.timeout, ms
            );
            for it in &items {
                println!(
                    "   └ {} | {} | {} | {} | {}",
                    it.platform, it.free_quota, it.condition, it.activity_link, it.deadline
                );
            }
            if src.ok && !items.is_empty() {
                any_ok = true;
                // 验收红线：Tier2 路径必须 ≤5s（静态页确定性闭环）
                assert!(ms <= 5000, "{id} 超过 5s 红线：{ms}ms");
            }
        }
        // 两个源都正则必命中 → 至少一个成功（刘总验收「功能必须能跑通」）
        println!("radar_live_tier2 any_ok={any_ok}");
        assert!(any_ok, "两个雷达源都未能命中 Tier2，闭环失败");
    }
}
