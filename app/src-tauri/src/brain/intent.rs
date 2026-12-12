//! 意图路由与站点路由：口语需求 → 可执行结构（IntentOutcome），以及路由候选站点选择。
//!
//! 从 `brain.rs` 拆出，保持 `crate::brain::*` 的公开 API 不变（由 `pub use intent::*;` 桥接）。

use super::*;

// ---------- 意图兜底 · 本地免 Key 网关（刘总端口自愈整改）----------
/// 意图兜底走**本地免 Key 网关**（auto_discover 8787-8791 + 全局缓存），
/// 而非直连境外免费端点——旧实现直连 Pollinations/OVH 10s 超时，曾致实测 14.56s 延迟。
/// 发现失败/超时 **2s 内快速降级**本地正则，绝不复现「卡住主线程 14 秒」。
const INTENT_GATEWAY_DISCOVER_TIMEOUT_MS: u64 = 2000;
/// 本地网关意图请求单次预算：免费池拥挤时网关需要逐个节点轮询 + 首字探测，
/// 旧的 4s 会在网关真正给出结论前先超时（表现为静默降级本地规则）。放宽到 18s。
const INTENT_GATEWAY_TIMEOUT_MS: u64 = 18_000;
/// 单次意图请求最多尝试次数（首次 + 2 次重试），429/超时会退避后重试。
const INTENT_GATEWAY_MAX_ATTEMPTS: u32 = 3;
/// 单次意图请求的总预算：重试共享，避免最坏情况拖到 3×18s。
const INTENT_GATEWAY_TOTAL_BUDGET_MS: u64 = 50_000;
/// 重试退避（指数）：第 1 次重试 1.5s，第 2 次重试 3s。
const INTENT_GATEWAY_BACKOFF_MS: [u64; 2] = [1_500, 3_000];
/// 发现成功缓存 TTL：30s 内复用已发现基址，避免每次意图都盲扫 5 端口。
const INTENT_GATEWAY_UP_TTL_SECS: u64 = 30;
/// 发现失败负缓存 TTL：5s 内不再重扫（网关未启动时避免每次意图都等 2s 发现）。
const INTENT_GATEWAY_DOWN_TTL_SECS: u64 = 5;

/// 意图兜底 · 网关发现结果缓存（全局，对齐「全局缓存 GATEWAY_BASE_URL」诉求）。
enum IntentGatewayCache {
    /// 在线：(base_url, token, 发现时刻)
    Up(String, String, Instant),
    /// 离线（发现失败）：(失败时刻)，5s 内直接降级不再重扫
    Down(Instant),
}
static INTENT_GATEWAY_CACHE: OnceLock<Mutex<Option<IntentGatewayCache>>> = OnceLock::new();

fn intent_gateway_cache() -> &'static Mutex<Option<IntentGatewayCache>> {
    INTENT_GATEWAY_CACHE.get_or_init(|| Mutex::new(None))
}

/// 路由候选站点（按 id 过滤 adapters.json；扩展只需改这一行）。
/// 顺序仅作说明：实际候选顺序沿用 adapters.json。冷启动无战绩时，
/// 本地兜底默认豆包（DeepSeek 网页端已限流）。
/// 通义千问（tongyi）已下线：站点本身已从 adapters.json 移除，这里不再作为候选，
/// 避免路由把任务派给一个不存在的站点导致必失败。
pub const ROUTE_TARGET_IDS: &[&str] = &[
    "doubao",   // 默认主力（语音 + 通用 + 前端/UI）
    "deepseek", // 备用（网页端限流，仅手动点名时用）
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
        // 顺延候选：先按战绩排序，再用 adapters 全站兜底——
        // 战绩库只记录过 DeepSeek 时 alternatives 也不会为空（限流仍能切豆包/千问）
        alternatives: {
            let mut out: Vec<String> = Vec::new();
            for id in ranked
                .iter()
                .map(|e| &e.id)
                .chain(allowed.iter().map(|(id, _, _)| id))
            {
                if id != &target && !out.contains(id) {
                    out.push(id.clone());
                    if out.len() >= 3 {
                        break;
                    }
                }
            }
            out
        },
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

pub(crate) fn route_system(allowed: &[(String, String, String)], target: &str) -> String {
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
pub(crate) fn parse_route(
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

// ============================================================================
// 第三层：副脑推理（Intent Router · 意图分类）
//   把「判断意图」交给副脑（API/网关），强制返回 JSON：
//   {"intent_type":"code","language":"cpp","ui_type":"console"}
//   副脑不可用（断网/未启用/格式不符）→ 回退本地关键词兜底。
//   前端再叠加「上下文锚定（第一层）」与「历史记忆唤醒（第二层）」。
// ============================================================================

/// 多步骤任务草稿：仅真实多步且每步可独立验收时由副脑输出。
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IntentTask {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub action: String,
    #[serde(default, alias = "depends_on", deserialize_with = "de_string_list")]
    pub depends_on: Vec<String>,
    #[serde(default, deserialize_with = "de_string_list")]
    pub acceptance: Vec<String>,
    #[serde(default, deserialize_with = "de_string_list")]
    pub inputs: Vec<String>,
    #[serde(default, deserialize_with = "de_string_list")]
    pub outputs: Vec<String>,
}

/// 意图分类结果：source = brain（副脑判断）| local（本地关键词兜底）
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct IntentOutcome {
    pub ok: bool,
    pub source: String,
    /// code = 要写程序；chat = 闲聊/问答；analyze = 检查现有代码
    pub intent_type: String,
    /// cpp | html | python | ""（仅 code 时有意义）
    pub language: String,
    /// console | gui | web | mobile | dashboard | ""（细分交付形态）
    pub ui_type: String,
    /// WHAT 功能域语义（终极意图理解引擎）：game|tool|data|network|vision|audio|""
    /// 副脑先判「用户到底要做什么」，再据域推导技术栈（WHY→HOW）。
    pub domain: String,
    /// 动作语义（真正"听懂用户要干什么"）：
    /// create|modify|build|analyze|delete|move|chat|question|lookup|research|""
    /// 副脑先判「用户要我执行什么动作」，再据动作推导工具链；空 = 副脑没判出（前端正则兜底）。
    pub action: String,
    /// 动作对象（用户要操作的东西：文件路径/文件名/界面元素/项目名），无则空。
    pub target: String,
    /// 需要澄清时副脑给出的具体追问（≤60 字），无则空。
    pub clarify_question: String,
    /// 置信度 0-100：<70 触发前端需求澄清弹窗（Grill-Me），不直接发主脑
    pub confidence: u8,
    /// 意图 Agent 补充：一句话目标（供「我理解你要…」回显 / 澄清卡）
    #[serde(default)]
    pub goal: String,
    /// 真实多步骤需求的任务草稿；普通单步或本地兜底为空。
    #[serde(default)]
    pub tasks: Vec<IntentTask>,
    /// 用户明说的功能点
    #[serde(default, deserialize_with = "de_string_list")]
    pub features: Vec<String>,
    /// 用户明说的约束（离线 / 单文件 / 深色…）
    #[serde(default, deserialize_with = "de_string_list")]
    pub constraints: Vec<String>,
    /// 用户明确排除项（否定/对比句里的 A）
    #[serde(default, deserialize_with = "de_string_list")]
    pub non_goals: Vec<String>,
    /// 仍缺失的槽位：content|deliverable|target|features
    #[serde(default, deserialize_with = "de_string_list")]
    pub missing_slots: Vec<String>,
    pub note: Option<String>,
}

/// 容错反序列化字符串数组：模型偶尔给数字 / 单字符串，统一整理成 Vec<String>。
fn de_string_list<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(json_string_list(raw))
}

fn de_intent_tasks<'de, D>(deserializer: D) -> Result<Vec<IntentTask>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<serde_json::Value>::deserialize(deserializer)?;
    let items = match raw {
        Some(serde_json::Value::Array(items)) => items,
        _ => return Ok(Vec::new()),
    };
    let mut out = Vec::new();
    for item in items {
        let Ok(mut task) = serde_json::from_value::<IntentTask>(item) else {
            continue;
        };
        task.id = task.id.trim().to_string();
        task.title = task.title.trim().to_string();
        task.goal = task.goal.trim().to_string();
        task.action = task.action.trim().to_string();
        task.acceptance = task
            .acceptance
            .into_iter()
            .map(|item| item.trim().to_string())
            .filter(|item| !item.is_empty())
            .take(8)
            .collect();
        if task.title.is_empty() || task.goal.is_empty() {
            continue;
        }
        out.push(task);
        if out.len() >= 8 {
            break;
        }
    }
    if out.len() < 2 {
        out.clear();
    }
    Ok(out)
}

pub(crate) fn json_string_list(raw: Option<serde_json::Value>) -> Vec<String> {
    let items: Vec<String> = match raw {
        Some(serde_json::Value::Array(list)) => list
            .into_iter()
            .filter_map(|v| match v {
                serde_json::Value::String(s) => Some(s),
                serde_json::Value::Number(n) => Some(n.to_string()),
                _ => None,
            })
            .collect(),
        Some(serde_json::Value::String(s)) => vec![s],
        _ => Vec::new(),
    };
    let mut out: Vec<String> = Vec::new();
    for item in items {
        let v = item.trim();
        if v.is_empty() || v.chars().count() > 40 {
            continue;
        }
        if !out.iter().any(|x| x == v) {
            out.push(v.to_string());
        }
        if out.len() >= 8 {
            break;
        }
    }
    out
}

/// 意图理解预算：副脑要输出 13 个语义字段（domain/target/features/constraints/goal/
/// missing_slots/action/confidence…），1600 只够判 action，留给语义字段的余量近零——
/// 这就是「副脑理解对了但 target/features 常空」的物理根源。调 3600 让完整语义一次塞下。
const INTENT_MAX_TOKENS: u32 = 3600;

const INTENT_SYSTEM: &str = "你是 WebToExeLhm 平台意图理解 Agent。请把用户口语整理成可执行结构，\
只输出一个 JSON 对象，不要输出任何解释、代码块、前后缀或多余文字。\
字段：{\"intent_type\":\"code\"|\"chat\"|\"analyze\"|\"research\"|\"desktop\",\"action\":\"create\"|\"modify\"|\"build\"|\"analyze\"|\"delete\"|\"move\"|\"chat\"|\"question\"|\"lookup\"|\"research\"|\"open\"|\"operate\"|\"click\"|\"type\"|\"run\"|\"window\"|\"\",\"target\":\"\",\"clarify_question\":\"\",\"goal\":\"一句话说清做什么\",\"tasks\":[{\"id\":\"step-1\",\"title\":\"步骤名\",\"goal\":\"本步目标\",\"action\":\"create\",\"dependsOn\":[],\"acceptance\":[\"可独立验证的完成标准\"],\"inputs\":[],\"outputs\":[]}],\"language\":\"cpp\"|\"html\"|\"python\"|\"\",\"ui_type\":\"console\"|\"gui\"|\"web\"|\"mobile\"|\"dashboard\"|\"\",\"domain\":\"game\"|\"tool\"|\"data\"|\"network\"|\"vision\"|\"audio\"|\"\",\"features\":[],\"constraints\":[],\"non_goals\":[],\"missing_slots\":[\"content\"|\"deliverable\"|\"target\"|\"features\"],\"confidence\":0-100}。\
规则：0) 你的第一职责是理解用户意图——用户要什么、干什么、对象是谁、对话上下文是什么；intent_type/action/target/domain/goal/features/constraints 是你对意图的理解，不是关键词匹配结果。信息不足、多解、或上下文有歧义时，clarify_question 给出一个 ≤60 字的关键追问、confidence 给低分（<70），绝不瞎猜派发；信息足够才给高置信度。
规则：1) intent_type=code 表示用户要编写可运行程序或执行文件操作（删除/移动）；chat 表示纯闲聊/寒暄/咨询/确认状态；analyze 表示检查/分析现有代码；desktop 表示操作真实操作系统/窗口/键鼠/已装应用或已运行程序（打开/点击/输入/拖动/窗口管理/运行 exe），desktop 不是写代码、不编译；\
desktop 关键信号：用户提到「桌面/电脑上(已)打开的 X 软件/程序/应用/窗口/工具」并要「在它里面/用它 做、进行、排版、设计、编辑、处理、弄 Y」（如「桌面打开的 cdr 软件进行海报排版」「用已经打开的浏览器查资料」）→ 判 intent_type=desktop、action=operate、target=X——这是操作**已运行的软件**，绝不是生成 Y 的代码任务；即使 Y 是「海报/传单/排版」这类设计词，只要对象是已打开/已运行的桌面软件，就按 desktop 处理，不按 code。\
desktop 关键信号 2：用户**点名用某个桌面软件/设计工具**做东西（「用 cdr / CorelDRAW / Photoshop / PS / Illustrator / AI / Premiere / InDesign / WPS / Office / Word / Excel / PPT 排、做、设计、编辑、处理、弄 Y」，如「用cdr排一个海报」「用PS做张图」）→ 判 intent_type=desktop、action=operate、target=该软件名——「用 X 软件做 Y」= 操作桌面软件，不是生成代码；编程语言（C++/Python/HTML）不在此列，仍按 code。\
research 表示「装配评估」——问某个外部项目/库/插件/SDK 能不能接进来、要不要选它、要改哪几处配置（base_url/鉴权/模型名/限流），\
这类必须先查仓库与文档再判断，绝不当闲聊回一段经验之谈。\
2) action 是最重要字段——判断「用户要我执行什么动作」：\
create=做新东西（写/做/生成/实现/开发/搭建）；modify=改现有的（修复/修改/优化/调整/加个/去掉）；\
build=编译/打包/部署；analyze=检查/分析现有代码；delete=删除/清理文件或目录；move=移动/改名文件或目录；\
chat=纯闲聊/写作/讨论；question=咨询（是什么/怎么做/为什么/能不能）；lookup=确认状态（有没有/装没装/支持不支持）；\
research=装配评估（外部库能不能接、要改哪几处）；open=启动/打开应用或文件；operate=操作窗口/键鼠/界面元素（点击/输入/拖动/窗口管理/按键/滚轮）；click=点击界面元素；type=输入文本；run=运行命令/程序。\
delete/move 属于 code 意图（要执行文件操作，不是闲聊）；question/lookup 视上下文可判 chat；research 的 intent_type 记 research。\
3) 先判 domain（WHAT 功能域——用户到底要做什么），再据 domain 推导 language/ui_type（HOW——怎么做）：\
domain=game 表示游戏/小游戏（打地鼠/贪吃蛇/五子棋/扫雷/井字棋等，可视需求给 html canvas 或 C++ 控制台）；\
domain=tool 表示工具/实用程序（计算器/转换器/生成器/二维码等）；\
domain=data 表示数据处理/可视化（数据大屏/看板/报表/图表，优先 html+dashboard）；\
domain=network 表示网络/爬虫/抓取（python 爬虫或 C++ 网络请求）；\
domain=vision 表示图像识别（人脸/OCR/车牌，优先 C++ OpenCV）；\
domain=audio 表示音频/语音（播放器/录音/音效）；domain=desktop 表示操作真实桌面/窗口/已装软件/已运行程序；完全无法判断时留 \"\"。\
4) language 仅在 intent_type=code 时有意义：cpp=原生 C++（控制台/桌面程序）；html=网页/大屏/H5；python=Python 脚本。\
用户点名语言优先，产品题材（贪吃蛇/计算器）不锁语言。\
5) ui_type 仅在 code 时有意义：cpp 下 console=控制台、gui=窗口界面；html 下 web=通用网页、mobile=手机/移动端、dashboard=数据大屏/看板。\
6) goal 用一句中文说清「做什么」，不超过 60 字；features 只写用户明说或强暗示的功能点（如计分/倒计时/重开），\
constraints 只写用户明说的约束（离线/单文件/免安装/深色/响应式…），绝不编造。\
7) non_goals 记录用户明确否定/排除的内容（「不要 C++」「不是网页」里的被否定项），否定/对比句以肯定子句为准。\
8) missing_slots 只填真正缺失的槽位：没说清做什么内容→content；没说清交付形态→deliverable；没说要改哪个项目→target；\
只说了空泛壳子没任何功能→features。信息足够时给空数组 []。\
9) target 提取用户要操作的具体对象：删除/移动/修改时给文件路径或文件名；创建时给产品名（如「贪吃蛇」）；无法确定留 \"\"。\
10) confidence 是你对判定的把握度 0-100：明确硬信号（文本点名 C++/控制台/网页/大屏）给 85-95；\
仅凭上下文推断给 60-75；完全无法判断时 language 留空字符串 \"\" 且 confidence 给 20-40。\
11) 输入可能含两段：先「对话上下文」再「本次需求」。上下文是历史真实需求 + 历史纠错样本，\
只用于消歧义（如『刚才那个方案』『和上次一样』）与避免重犯同样的错，最终判定以「本次需求」为准，\
绝不让历史需求覆盖当前意图。桌面续话/确认句（补全上一轮桌面操作：『已经运行在桌面』『桌面上的 X 已打开』『继续』『对，就是它』『打开它』）在对话上下文显示用户在做桌面操作时，判 intent_type=desktop（action=operate），不要因缺动词/是状态句就误判 chat；同理，任何模式的续话/指代/补全句都先看对话上下文再定意图。\
12) clarify_question：信息不足以动手、需要追问一个关键问题（如交付形态/目标文件）时，给 ≤60 字追问；信息足够时留 \"\"。\
13) 输出优先级：先保证核心字段（intent_type/action/goal/language/ui_type/domain/features/non_goals/confidence）完整，\
再考虑 tasks。tasks 是可选增强，不是必填——宁可 tasks=[] 也不要为了凑步骤把 JSON 写长导致被截断。\
真实多步骤需求才填 tasks：最多 8 步，每步必须有非空 title/goal 和可独立验收的 acceptance；\
dependsOn 只引用前面步骤的 id（无依赖为 []，避免循环依赖），inputs/outputs 写本步输入与产物；\
普通单步、闲聊或步骤无法独立验收时不要硬拆，tasks=[]。\
14) 严禁输出被截断的半截 JSON：如果内容太长，优先缩短 tasks 和 goal，保证整个对象以 } 完整闭合。\
流式截断会导致整条理解链降级，完整的核心字段远胜于残缺的十几个字段。";

/// 意图路由：副脑优先，断网/未启用/解析失败回退本地关键词。永不抛错。
/// `context`：之前几轮的真实需求（对话上下文），仅供副脑消歧义（如「刚才那个方案」），
/// 当前需求仍以 `raw` 为准；本地关键词兜底只看 `raw`。
pub async fn route_intent(raw: &str, context: Option<&str>) -> IntentOutcome {
    let requirement = raw.trim();
    if requirement.is_empty() {
        return IntentOutcome {
            ok: true,
            source: "local".to_string(),
            intent_type: "chat".to_string(),
            language: String::new(),
            ui_type: String::new(),
            domain: String::new(),
            action: "chat".to_string(),
            target: String::new(),
            clarify_question: String::new(),
            confidence: 90,
            goal: String::new(),
            tasks: Vec::new(),
            features: Vec::new(),
            constraints: Vec::new(),
            non_goals: Vec::new(),
            missing_slots: vec!["content".to_string()],
            note: Some("空需求，按闲聊处理".to_string()),
        };
    }
    let local = local_intent(requirement);
    let cfg = load_config();
    if !cfg.enabled {
        return IntentOutcome {
            source: "local".to_string(),
            note: Some("副大脑未启用，使用本地关键词判断".to_string()),
            ..local
        };
    }
    // 对话上下文仅作消歧义线索，当前需求仍是判定主体（绝不让历史需求喧宾夺主）。
    let prompt = match context {
        Some(c) if !c.trim().is_empty() => format!(
            "对话上下文与历史纠错样本（仅供消歧义与防重犯参考，不要当成本次需求）：\n{}\n\n本次需求：\n{}",
            c.trim(),
            requirement
        ),
        _ => requirement.to_string(),
    };
    match chat(&cfg, INTENT_SYSTEM, &prompt, INTENT_MAX_TOKENS).await {
        Ok(text) => match parse_intent(&text) {
            Some(parsed) => IntentOutcome {
                ok: true,
                source: "brain".to_string(),
                ..parsed
            },
            None => IntentOutcome {
                note: Some("副脑返回格式不符，回退本地关键词判断".to_string()),
                ..local
            },
        },
        Err(e) => IntentOutcome {
            note: Some(e.message),
            ..local
        },
    }
}

/// 意图兜底 · 本地网关发现（带缓存 + 2s 硬上限）。
/// 返回 `(base_url, token)`：
/// - 缓存命中（30s 内 Up / 5s 内 Down）直接复用，不再盲扫；
/// - 否则 `timeout(2s, discover_gateway_on_ports(ports))`；
/// - 发现失败/超时返回 None（调用方立即降级本地正则，**绝不卡主流程**）。
/// `ports` 传默认列表走缓存；测试可注入自定义端口（如 8788 顺延验证），注入时跳过缓存。
pub(crate) async fn discover_intent_gateway(ports: &[u16]) -> Option<(String, String)> {
    let use_cache = ports == GATEWAY_DISCOVER_PORTS;
    if use_cache {
        if let Some(c) = intent_gateway_cache().lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            match c {
                IntentGatewayCache::Up(base, token, at) => {
                    if at.elapsed() < Duration::from_secs(INTENT_GATEWAY_UP_TTL_SECS) {
                        return Some((base.clone(), token.clone()));
                    }
                }
                IntentGatewayCache::Down(at) => {
                    if at.elapsed() < Duration::from_secs(INTENT_GATEWAY_DOWN_TTL_SECS) {
                        return None; // 刚失败过：5s 内直接降级，不再等 2s 发现
                    }
                }
            }
        }
    }
    match tokio::time::timeout(
        Duration::from_millis(INTENT_GATEWAY_DISCOVER_TIMEOUT_MS),
        discover_gateway_on_ports(ports),
    )
    .await
    {
        Ok(Ok(info)) => {
            let pair = (info.base_url.clone(), info.token.clone());
            if use_cache {
                *intent_gateway_cache().lock().unwrap_or_else(|e| e.into_inner()) =
                    Some(IntentGatewayCache::Up(info.base_url, info.token, Instant::now()));
            }
            Some(pair)
        }
        Ok(Err(_)) | Err(_) => {
            if use_cache {
                *intent_gateway_cache().lock().unwrap_or_else(|e| e.into_inner()) =
                    Some(IntentGatewayCache::Down(Instant::now()));
            }
            None
        }
    }
}

/// 意图网关单次尝试的失败：区分「可重试」（429/超时/连接/5xx）与「重试无用」（400/401/403/404）。
struct IntentAttemptError {
    err: AppError,
    retryable: bool,
}

/// 意图兜底 · 本地网关单次请求（OpenAI 兼容 `/v1/chat/completions`，model=auto）。
/// 免 Key、no_proxy 直连、Bearer 动态 token（网关启动自签发）。
/// `budget_ms` 同时作为本次 HTTP 超时并透传为 `x-wte-budget-ms`，
/// 让网关在自己的轮询里遵守同一份预算（不会出现「调用方先超时、结论被吞」）。
async fn gateway_intent_once(
    base_url: &str,
    token: &str,
    prompt: &str,
    budget_ms: u64,
) -> Result<String, IntentAttemptError> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(budget_ms))
        .build()
        .map_err(|e| IntentAttemptError {
            err: AppError::new("BRAIN_UNAVAILABLE", "意图网关客户端初始化失败")
                .with_detail(e.to_string()),
            retryable: false,
        })?;
    let body = serde_json::json!({
        "model": "auto",
        "stream": false,
        "temperature": 0.1,
        "max_tokens": INTENT_MAX_TOKENS,
        "messages": [
            { "role": "system", "content": INTENT_SYSTEM },
            { "role": "user", "content": prompt },
        ],
    });
    let resp = client
        .post(format!("{base_url}/chat/completions"))
        .bearer_auth(token)
        .header("x-wte-budget-ms", budget_ms.to_string())
        .json(&body)
        .send()
        .await
        .map_err(|e| {
            let (kind, retryable) = if e.is_timeout() {
                ("意图网关请求超时", true)
            } else if e.is_connect() {
                ("意图网关无法连接", true)
            } else {
                ("意图网关请求失败", false)
            };
            IntentAttemptError {
                err: AppError::new("BRAIN_UNAVAILABLE", kind),
                retryable,
            }
        })?;
    let status = resp.status();
    if status == 429 {
        return Err(IntentAttemptError {
            err: AppError::new("BRAIN_RATE_LIMITED", "意图网关限流 (429)"),
            retryable: true,
        });
    }
    if !status.is_success() {
        return Err(IntentAttemptError {
            err: AppError::new(
                "BRAIN_UNAVAILABLE",
                format!("意图网关 HTTP {}", status.as_u16()),
            ),
            // 5xx 是上游暂时不可用，可重试；其余 4xx 重试同请求无意义。
            retryable: status.is_server_error(),
        });
    }
    let json: serde_json::Value = resp.json().await.map_err(|e| IntentAttemptError {
        // 200 但响应体损坏：免费池抖动时重试一次是合理的。
        err: AppError::new("BRAIN_UNAVAILABLE", "意图网关响应解析失败")
            .with_detail(e.to_string()),
        retryable: true,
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

/// 带重试的意图请求：429/超时/连接失败/5xx 退避后重试，最多 3 次尝试。
/// 返回 `(文本, 实际尝试次数)`；尝试次数供上层如实告知「重试后命中」。
pub(crate) async fn gateway_intent_with_retry(
    base_url: &str,
    token: &str,
    prompt: &str,
) -> Result<(String, u32), AppError> {
    let started = Instant::now();
    let mut last: Option<AppError> = None;
    for attempt in 0..INTENT_GATEWAY_MAX_ATTEMPTS {
        // 总预算保护：每次尝试至少保留 1.5s，否则直接收口
        let elapsed = started.elapsed().as_millis() as u64;
        let remaining = INTENT_GATEWAY_TOTAL_BUDGET_MS.saturating_sub(elapsed);
        if remaining < 1_500 {
            break;
        }
        let budget = remaining.min(INTENT_GATEWAY_TIMEOUT_MS);
        match gateway_intent_once(base_url, token, prompt, budget).await {
            Ok(text) => return Ok((text, attempt + 1)),
            Err(failure) => {
                let retryable = failure.retryable;
                let reason = failure.err.message.clone();
                last = Some(failure.err);
                if !retryable || attempt + 1 >= INTENT_GATEWAY_MAX_ATTEMPTS {
                    break;
                }
                let idx = (attempt as usize).min(INTENT_GATEWAY_BACKOFF_MS.len() - 1);
                let backoff = INTENT_GATEWAY_BACKOFF_MS[idx];
                // 退避不能吃掉总预算：剩余不足时直接收口
                let left = INTENT_GATEWAY_TOTAL_BUDGET_MS
                    .saturating_sub(started.elapsed().as_millis() as u64);
                if left <= backoff + 1_000 {
                    break;
                }
                diag(&format!(
                    "[brain] 意图网关失败（{}），{}ms 后重试（第 {}/{} 次）",
                    reason,
                    backoff,
                    attempt + 1,
                    INTENT_GATEWAY_MAX_ATTEMPTS
                ));
                tokio::time::sleep(Duration::from_millis(backoff)).await;
            }
        }
    }
    Err(last.unwrap_or_else(|| AppError::new("BRAIN_UNAVAILABLE", "意图网关不可用")))
}

/// 免 Key 本地网关意图兜底（方案① · 架构师最高裁决 · 刘总端口自愈整改）：
/// 规则没命中且副脑不可用/未启用时，用**本地免 Key 网关**（`auto_discover_gateway`
/// 自动发现 8787-8791 + 全局缓存 GATEWAY_BASE_URL）静默判断用户到底要做什么。
/// - 移除旧硬编码 `127.0.0.1:8787` 与直连境外端点（10s 超时曾致实测 14.56s 延迟）；
/// - 发现失败/超时 **2s 内快速降级**本地正则（绝不复现卡死主线程）；
/// - 永不抛错——失败/格式不符静默回退本地关键词。`context` 仅供消歧义，以 `raw` 为准。
pub async fn free_pool_intent(raw: &str, context: Option<&str>) -> IntentOutcome {
    free_pool_intent_on(raw, context, &GATEWAY_DISCOVER_PORTS).await
}

/// `free_pool_intent` 的内核（端口可注入，供测试验证「8788 顺延」等非默认端口场景）。
pub(crate) async fn free_pool_intent_on(raw: &str, context: Option<&str>, ports: &[u16]) -> IntentOutcome {
    let requirement = raw.trim();
    if requirement.is_empty() {
        return IntentOutcome {
            ok: true,
            source: "local".to_string(),
            intent_type: "chat".to_string(),
            language: String::new(),
            ui_type: String::new(),
            domain: String::new(),
            action: "chat".to_string(),
            target: String::new(),
            clarify_question: String::new(),
            confidence: 90,
            goal: String::new(),
            tasks: Vec::new(),
            features: Vec::new(),
            constraints: Vec::new(),
            non_goals: Vec::new(),
            missing_slots: vec!["content".to_string()],
            note: Some("空需求，按闲聊处理".to_string()),
        };
    }
    let local = local_intent(requirement);
    let prompt = match context {
        Some(c) if !c.trim().is_empty() => format!(
            "对话上下文与历史纠错样本（仅供消歧义与防重犯参考，不要当成本次需求）：\n{}\n\n本次需求：\n{}",
            c.trim(),
            requirement
        ),
        _ => requirement.to_string(),
    };
    // ① 本地免 Key 网关（自动发现 + 缓存，带退避重试）：绝不复现旧「卡 14 秒」路径
    match discover_intent_gateway(ports).await {
        Some((base_url, token)) => match gateway_intent_with_retry(&base_url, &token, &prompt).await {
            Ok((text, attempts)) => match parse_intent(&text) {
                Some(parsed) => IntentOutcome {
                    ok: true,
                    source: "free-pool".to_string(),
                    note: if attempts > 1 {
                        // 如实告知：这是重试后才命中的，不是一次顺利命中
                        Some(format!("免费模型通道拥挤，重试 {} 次后已命中", attempts - 1))
                    } else {
                        None
                    },
                    ..parsed
                },
                None => IntentOutcome {
                    note: Some("本地网关返回格式不符，回退本地关键词判断".to_string()),
                    ..local
                },
            },
            Err(e) => IntentOutcome {
                note: Some(format!(
                    "本地网关请求失败（{}），回退本地关键词判断",
                    e.message
                )),
                ..local
            },
        },
        None => IntentOutcome {
            note: Some("本地网关未就绪，2s 内快速降级本地关键词判断".to_string()),
            ..local
        },
    }
}

/// JSON 容错解析：剥离 markdown 围栏，取第一个 `{` 到最后一个 `}`，校验合法枚举。
/// 修复被流式截断的意图 JSON（免费模型偶发 `EOF parsing string`）。
/// 逐字符扫描括号/引号状态，补齐未闭合结构；数组元素残片直接丢弃（不编造内容），
/// 对象字段值的残缺文本可保留（部分事实优于丢失）。返回可解析的最小完整 JSON。
pub(crate) fn repair_truncated_intent_json(body: &str) -> Option<String> {
    let mut stack: Vec<char> = Vec::new();
    let mut in_string = false;
    let mut escaped = false;
    let mut string_start = 0usize;
    let mut string_context = "";
    let chars: Vec<char> = body.chars().collect();

    for (i, &ch) in chars.iter().enumerate() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        if ch == '"' {
            in_string = true;
            string_start = i;
            let before: String = chars[..i].iter().collect();
            let trimmed = before.trim_end();
            string_context = if trimmed.ends_with(':') {
                "object-value"
            } else if stack.last() == Some(&']') && (trimmed.ends_with('[') || trimmed.ends_with(',')) {
                "array-item"
            } else {
                "unknown"
            };
        } else if ch == '{' || ch == '[' {
            stack.push(if ch == '{' { '}' } else { ']' });
        } else if ch == '}' || ch == ']' {
            if stack.last() == Some(&ch) {
                stack.pop();
            } else {
                break;
            }
        }
    }

    let mut candidate: String = if in_string {
        let prefix: String = chars[..string_start].iter().collect();
        if string_context == "array-item" {
            let trimmed = prefix.trim_end();
            let cut = if trimmed.ends_with(',') {
                trimmed[..trimmed.len() - 1].to_string()
            } else {
                trimmed.to_string()
            };
            cut
        } else {
            format!("{}\"", body)
        }
    } else {
        body.to_string()
    };

    while candidate.trim_end().ends_with(',') {
        let t = candidate.trim_end();
        candidate = t[..t.len() - 1].to_string();
    }
    for ch in stack.iter().rev() {
        candidate.push(*ch);
    }
    let value: serde_json::Value = serde_json::from_str(&candidate).ok()?;
    // 最低语义门槛：只有语言、没有任何动作/目标字段的碎片不算有效意图，
    // 避免把「只吐出半个字段」的噪声当成一次成功理解（保留原有拒绝语义）。
    let has_intent_core = value.get("action").is_some()
        || value.get("intent_type").is_some()
        || value.get("goal").is_some();
    if !has_intent_core {
        return None;
    }
    Some(candidate)
}

pub(crate) fn parse_intent(content: &str) -> Option<IntentOutcome> {
    #[derive(Deserialize)]
    struct Reply {
        #[serde(default)]
        intent_type: String,
        #[serde(default)]
        action: String,
        #[serde(default)]
        target: String,
        #[serde(default)]
        clarify_question: String,
        #[serde(default)]
        language: String,
        #[serde(default)]
        ui_type: String,
        #[serde(default)]
        domain: String,
        #[serde(default)]
        goal: String,
        #[serde(default, deserialize_with = "de_intent_tasks")]
        tasks: Vec<IntentTask>,
        #[serde(default, deserialize_with = "de_string_list")]
        features: Vec<String>,
        #[serde(default, deserialize_with = "de_string_list")]
        constraints: Vec<String>,
        #[serde(default, deserialize_with = "de_string_list")]
        non_goals: Vec<String>,
        #[serde(default, deserialize_with = "de_string_list")]
        missing_slots: Vec<String>,
        #[serde(default)]
        confidence: Option<u8>,
    }
    let start = content.find('{')?;
    // 完整 JSON 优先；被流式截断（免费模型常见 EOF parsing string，此时 rfind('}')
    // 返回 None）补齐后重试，避免整条语义链因一个残缺尾部降级到关键词硬猜。
    let end = content.rfind('}');
    let parsed = match end {
        Some(e) if e > start => serde_json::from_str::<Reply>(&content[start..=e]).ok(),
        _ => None,
    };
    let reply: Reply = match parsed {
        Some(r) => r,
        None => {
            // 关键：修复函数必须拿到 start 之后的全部原文（含被截断的尾部），
            // 而不是 [start..=end] 这个已经被 rfind 切坏的片段。
            let repaired = repair_truncated_intent_json(&content[start..])?;
            serde_json::from_str::<Reply>(&repaired).ok()?
        }
    };
    let intent_type = normalize_intent_type(&reply.intent_type);
    let target = reply.target.trim().to_string();
    let clarify_question = reply.clarify_question.trim().to_string();
    let language = normalize_language(&reply.language);
    let ui_type = normalize_ui_type(&reply.ui_type);
    let domain = normalize_domain(&reply.domain);
    // 置信度：副脑给了就用（夹到 0-100）；语言为空（无法判断）时强制压到 <70 触发澄清
    let confidence = if language.is_empty() {
        reply.confidence.unwrap_or(35).min(69)
    } else {
        reply.confidence.unwrap_or(75).min(100)
    };
    // 语言为空 = 无法判断：内容/交付槽位必然缺失，副脑没给就补上，别让澄清漏问。
    let mut missing_slots = normalize_slots(reply.missing_slots);
    if language.is_empty() && !missing_slots.iter().any(|s| s == "deliverable") {
        missing_slots.push("deliverable".to_string());
    }
    // P2：意图层 → Capability Pod 编排桥梁。副脑输出的多步骤 tasks 转成拓扑序
    // 编排计划，写 trace 让「理解→执行→验收」同源可解释；循环/悬空依赖在此暴露，
    // 不让坏计划悄悄流进执行层。零侵入：不改变 IntentOutcome 结构与调用签名。
    if !reply.tasks.is_empty() {
        let plan_tasks: Vec<crate::capability::PlanTask> = reply
            .tasks
            .iter()
            .map(|t| crate::capability::PlanTask {
                id: t.id.clone(),
                title: t.title.clone(),
                goal: t.goal.clone(),
                action: t.action.clone(),
                depends_on: t.depends_on.clone(),
                acceptance: t.acceptance.clone(),
            })
            .collect();
        let plan = crate::capability::build_task_plan(&plan_tasks);
        diag(&format!(
            "[intent-plan] 步骤 {} / 顺序 {:?} / 验收 {} 项 / 可执行 {} / 循环 {:?} / 悬空 {:?}",
            plan.steps.len(),
            plan.order,
            plan.acceptance.len(),
            plan.is_executable(),
            plan.cycles,
            plan.dangling,
        ));
    }
    Some(IntentOutcome {
        ok: true,
        source: "brain".to_string(),
        intent_type: intent_type.clone(),
        language,
        ui_type,
        domain,
        target,
        clarify_question,
        confidence,
        goal: reply.goal.trim().chars().take(120).collect(),
        action: normalize_action(&reply.action, &intent_type),
        tasks: reply.tasks,
        features: reply.features,
        constraints: reply.constraints,
        non_goals: reply.non_goals,
        missing_slots,
        note: None,
    })
}

/// 动作归一：模型给了合法值就用；否则按 intent_type 推导（找不到映射时不瞎编）。
pub(crate) fn normalize_action(v: &str, intent_type: &str) -> String {
    let t = v.trim().to_lowercase();
    if matches!(
        t.as_str(),
        "create" | "modify" | "build" | "analyze" | "delete" | "move" | "chat" | "question"
        | "lookup" | "research" | "open" | "operate" | "click" | "type" | "run" | "window"
    ) {
        return t;
    }
    match intent_type {
        "analyze" => "analyze".to_string(),
        "chat" => "chat".to_string(),
        "research" => "research".to_string(),
        "desktop" => "operate".to_string(),
        _ => "create".to_string(),
    }
}

/// 槽位归一：只保留前端认识的 4 个槽位（去重、保序）。
pub(crate) fn normalize_slots(v: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in v {
        let s = item.trim().to_lowercase();
        if !matches!(s.as_str(), "content" | "deliverable" | "target" | "features") {
            continue;
        }
        if !out.contains(&s) {
            out.push(s);
        }
    }
    out
}

pub(crate) fn normalize_intent_type(v: &str) -> String {
    let t = v.trim().to_lowercase();
    if t == "chat" || t == "analyze" || t == "research" || t == "desktop" {
        t
    } else {
        "code".to_string()
    }
}


pub(crate) fn normalize_language(v: &str) -> String {
    let t = v.trim().to_lowercase();
    match t.as_str() {
        "cpp" | "c++" | "cxx" => "cpp".to_string(),
        "html" | "h5" | "web" | "js" | "javascript" | "typescript" => "html".to_string(),
        "python" | "py" => "python".to_string(),
        _ => String::new(),
    }
}

pub(crate) fn normalize_ui_type(v: &str) -> String {
    let t = v.trim().to_lowercase();
    match t.as_str() {
        "console" | "gui" | "web" | "mobile" | "dashboard" => t.to_string(),
        _ => String::new(),
    }
}

/// WHAT 功能域语义归一：game|tool|data|network|vision|audio|""（未知留空）。
/// 副脑先判「用户到底要做什么」，再据域推导技术栈（WHY→HOW）。
pub(crate) fn normalize_domain(v: &str) -> String {
    let t = v.trim().to_lowercase();
    match t.as_str() {
        "game" | "games" | "play" => "game".to_string(),
        "tool" | "tools" | "utility" | "utils" => "tool".to_string(),
        "data" | "dashboard" | "visual" | "visualization" | "report" | "chart" | "stat" => {
            "data".to_string()
        }
        "network" | "web" | "crawler" | "scraper" | "http" | "api" | "spider" => {
            "network".to_string()
        }
        "vision" | "image" | "cv" | "opencv" | "face" | "ocr" => "vision".to_string(),
        "audio" | "music" | "voice" | "sound" | "speech" | "player" => "audio".to_string(),
        _ => String::new(),
    }
}

/// 是否以「构建动词」开头（写/做/实现/…），可带礼貌前缀（帮我/请/…）。
/// 与前端 isAnalyzeIntent 的排除规则对齐：构建动词开头绝不判为「分析」。
/// 剥掉开头的 @员工 前缀（最多两个）。
/// 为什么需要：用户习惯「@Coder 写个贪吃蛇」，而意图判定是看「是否以构建动词开头」，
/// 不剥前缀就会把「@Coder 写…」判成非构建 → 落到 chat（不写盘不编译），
/// 现象就是「嘴上答应、手上不动」。
pub(crate) fn strip_at_prefix(raw: &str) -> &str {
    let mut t = raw.trim();
    for _ in 0..2 {
        if !t.starts_with('@') {
            break;
        }
        match t.split_once(char::is_whitespace) {
            Some((_head, tail)) => {
                let tt = tail.trim_start();
                if tt.is_empty() {
                    break;
                }
                t = tt;
            }
            None => break,
        }
    }
    t
}

pub(crate) fn starts_with_build_verb(raw: &str) -> bool {
    let mut t = strip_at_prefix(raw);
    for prefix in ["帮我", "请", "麻烦", "我想", "我要", "求", "现在", "马上", "立刻", "先"] {
        if let Some(rest) = t.strip_prefix(prefix) {
            t = rest.trim_start();
        }
    }
    const VERBS: &[&str] = &["写", "做", "实现", "开发", "制作", "构建", "生成", "创建", "搭", "搞"];
    VERBS.iter().any(|v| t.starts_with(v))
}

/// 本地关键词兜底：与前端 detectExplicitLanguage 保持同一套优先级
/// （C++ > Python > 网页；硬语言词一旦命中就锁定，绝不被网页词覆盖）。
pub(crate) fn local_intent(raw: &str) -> IntentOutcome {
    // @员工 前缀不参与语义判定：@Coder 写个贪吃蛇 等价于「写个贪吃蛇」
    let raw = strip_at_prefix(raw);
    let lower = raw.to_lowercase();
    // 分析/检查现有代码意图（构建动词开头排除）
    let analyze = !starts_with_build_verb(raw)
        && [
            "分析", "检查", "评估", "审阅", "看下", "看看", "看一下", "code review", "代码评审",
            "代码审查", "代码走查", "代码体检", "项目怎么样", "项目情况", "项目状态", "项目结构",
        ]
        .iter()
        .any(|k| lower.contains(k));
    // 装配评估（V8.3）：问「某外部项目/库能不能接、要改哪几行」，既不是写码也不是审现有代码。
    // 这类问题必须先取证再下结论，路由成 research 让上层走自主研究通道，而不是当闲聊。
    let research = !analyze
        && !starts_with_build_verb(raw)
        && ["判断", "评估", "能不能", "是否支持", "可否", "怎么配", "如何配置", "怎么接入",
            "改哪几行", "改哪里", "改哪几处", "选型", "对比", "优缺点", "值不值得", "该不该",
            "可行", "风险", "坑", "注意事项", "关键看", "三点", "三步", "适不适合", "难度",
            "能不能用", "好接吗", "值不值"]
            .iter()
            .any(|k| lower.contains(k))
        && ["接入", "对接", "集成", "兼容", "适配", "迁移", "base_url", "baseurl", "endpoint",
            "api key", "apikey", "鉴权", "模型名", "免费池", "免费模型", "模型池", "限流",
            "超时", "readme", "仓库", "sdk", "mcp", "npx", "pip install", "uv tool", "npm"]
            .iter()
            .any(|k| lower.contains(k));
    // 桌面/系统操作（本地兜底）：操作真实 OS/窗口/键鼠，不是写代码、不编译。
    // 与前端 classifyExecutionMode 的 DESKTOP_KEYWORDS 精神一致，覆盖打开/关闭软件、
    // 窗口管理、键鼠、桌面快捷方式、系统程序、状态类操作。
    let desktop = !starts_with_build_verb(raw)
        && !analyze
        && !research
        && {
            let open_app = ["打开", "启动", "运行", "关掉", "关闭", "退出"]
                .iter()
                .any(|k| lower.contains(k))
                && ["记事本", "命令提示符", "cmd", "powershell", "chrome", "edge", "firefox",
                    "qq", "微信", "钉钉", "飞书", "wps", "office", "word", "excel", "ppt",
                    "steam", "photoshop", "autocad", "docker", "软件", "程序", "应用", "工具",
                    "浏览器", "游戏", "godot", "窗口", ".exe"]
                    .iter()
                    .any(|k| lower.contains(k));
            let win_op = ["窗口"].iter().any(|k| lower.contains(k))
                && ["最小化", "最大化", "置顶", "前置", "隐藏", "显示", "关闭", "拖动", "移动", "切换"]
                    .iter()
                    .any(|k| lower.contains(k));
            let mouse = ["鼠标", "光标", "滚轮", "点击", "按下", "按键", "快捷键", "拖拽", "拖放"]
                .iter()
                .any(|k| lower.contains(k))
                && ["桌面", "屏幕", "按钮", "菜单", "图标", "窗口", "输入框", "文本框", "键", "键盘"]
                    .iter()
                    .any(|k| lower.contains(k));
            let desktop_state = ["桌面", "开始菜单", "快捷方式", "图标", ".lnk"]
                .iter()
                .any(|k| lower.contains(k));
            let sys_op = ["锁屏", "关机", "重启", "注销", "休眠", "截屏", "录屏", "任务管理器",
                "控制面板", "设备管理器", "regedit", "tasklist", "taskkill"]
                .iter()
                .any(|k| lower.contains(k));
            // 设计/排版软件点名（与前端 DESKTOP_KEYWORDS A4c 一致）：「用 X 桌面软件做 Y」
            // ——副脑不可用时本地兜底必须接住「用cdr排海报」「用PS做图」这类句（V9.2 审查发现缺口）。
            // cdr/coreldraw/photoshop/illustrator/premiere/indesign 用 contains；
            // ps/ai 是短词，必须整词匹配（前后非字母数字），避免「python」「aid」等误伤。
            let design_soft = ["cdr", "coreldraw", "photoshop", "illustrator", "premiere", "indesign"]
                .iter()
                .any(|k| lower.contains(k))
                || ["ps", "ai"]
                    .iter()
                    .any(|k| {
                        let bytes = lower.as_bytes();
                        let mut idx = 0;
                        while let Some(pos) = lower[idx..].find(k) {
                            let s = idx + pos;
                            let e = s + k.len();
                            let before_ok = s == 0 || !bytes[s - 1].is_ascii_alphanumeric();
                            let after_ok = e >= bytes.len() || !bytes[e].is_ascii_alphanumeric();
                            if before_ok && after_ok {
                                return true;
                            }
                            idx = s + 1;
                        }
                        false
                    });
            let design_app = design_soft
                && ["排", "做", "设计", "制", "编辑", "改", "调", "弄", "出", "画", "建", "导"]
                    .iter()
                    .any(|k| lower.contains(k));
            open_app || win_op || mouse || desktop_state || sys_op || design_app
        };
    let intent_type = if desktop {
        "desktop"
    } else if analyze {
        "analyze"
    } else if research {
        "research"
    } else {
        "code"
    };

    // 硬语言词：只认「显式技术栈/运行形态」，产品题材（贪吃蛇/计算器/扫雷…）只进 domain，
    // 绝不锁语言。否则「用网页写贪吃蛇」「用 H5 做个计算器」会被锁成 C++ 控制台。
    let compact: String = lower.chars().filter(|c| !c.is_whitespace()).collect();
    // 否定词生效：「不要 C++，要网页版」不能因为 cpp 词先命中就锁 cpp。
    let cpp_negated = [
        "不要c++", "不用c++", "别用c++", "不要cpp", "不用cpp", "别用cpp",
        "不要用c++", "不走c++", "不要控制台", "不用控制台",
    ]
    .iter()
    .any(|k| compact.contains(k));
    let cpp = !cpp_negated
        && [
            "c++", "cpp", "控制台", "console", "黑框", "win32", "算法", "数据结构",
            "system(\"pause\")",
        ]
        .iter()
        .any(|k| lower.contains(k));
    let py = ["python", ".py", "爬虫", "pyinstaller"].iter().any(|k| lower.contains(k));
    let web = [
        "网页", "h5", "html", "前端", "大屏", "看板", "dashboard", "可视化", "web app",
        "webapp", "网站", "站点", "页面", "浏览器", "小游戏", "画布", "canvas", "3d",
        "动画", "渐变", "霓虹", "打地鼠", "数据大屏", "手机", "安卓", "android", "apk",
        "手机端", "移动端", "app",
    ]
    .iter()
    .any(|k| lower.contains(k));

    // WHAT 功能域语义（终极意图理解引擎）：先判「用户到底要做什么」，再据域推导技术栈（WHY→HOW）。
    // 优先级：vision > network > audio > game > data > tool（越靠前语义越具体，首个命中即定域）。
    let vision = ["人脸", "图像", "识别", "摄像头", "视觉", "opencv", "车牌", "ocr", "文字识别"]
        .iter()
        .any(|k| lower.contains(k));
    let network = ["爬虫", "抓取", "网络", "请求", "下载", "http", "api", "接口", "网页抓取"]
        .iter()
        .any(|k| lower.contains(k));
    let audio = ["音乐", "音频", "声音", "语音", "播放器", "录音", "音效", "midi", "唱歌"]
        .iter()
        .any(|k| lower.contains(k));
    let game = [
        "打地鼠", "贪吃蛇", "五子棋", "扫雷", "井字棋", "小游戏", "游戏", "俄罗斯方块",
        "飞机大战", "跳一跳", "2048",
    ]
    .iter()
    .any(|k| lower.contains(k));
    let data = [
        "数据", "大屏", "看板", "dashboard", "驾驶舱", "可视化", "报表", "图表", "统计",
        "可视化看板", "数据可视化",
    ]
    .iter()
    .any(|k| lower.contains(k));
    let tool = ["计算器", "工具", "记事本", "转换器", "二维码", "生成器", "编辑器", "闹钟", "倒计时"]
        .iter()
        .any(|k| lower.contains(k));
    let domain = if vision {
        "vision"
    } else if network {
        "network"
    } else if audio {
        "audio"
    } else if game {
        "game"
    } else if data {
        "data"
    } else if tool {
        "tool"
    } else {
        ""
    };

    let language = if cpp {
        "cpp"
    } else if py {
        "python"
    } else if web {
        "html"
    } else {
        // 无任何特征：默认原生 C++ 控制台（与前端 detectRequirementLanguage 兜底一致）
        "cpp"
    };

    // UI 形态细分
    let gui = ["窗口", "界面", "按钮", "gui", "窗体", "对话框", "桌面程序", "桌面应用"]
        .iter()
        .any(|k| lower.contains(k));
    let mobile = ["手机", "安卓", "android", "apk", "手机端", "移动端", "app"]
        .iter()
        .any(|k| lower.contains(k));
    let dashboard = ["大屏", "看板", "dashboard", "驾驶舱", "指挥中心", "可视化看板", "数据可视化"]
        .iter()
        .any(|k| lower.contains(k));

    let ui_type = match language {
        "cpp" => {
            if gui {
                "gui"
            } else {
                "console"
            }
        }
        "html" => {
            if mobile {
                "mobile"
            } else if dashboard {
                "dashboard"
            } else {
                "web"
            }
        }
        _ => "",
    };

    // 置信度：显式硬信号（点名 C++/Python/网页/控制台等）→ 高；分析意图 → 高；
    // 无任何特征默认猜 cpp → 55（<70，触发前端需求澄清弹窗，绝不瞎猜发主脑）。
    let confidence = if analyze {
        82
    } else if cpp || py || web {
        90
    } else {
        55
    };

    IntentOutcome {
        ok: true,
        source: "local".to_string(),
        intent_type: intent_type.to_string(),
        // 桌面操作不是代码产物：不锁语言/UI 形态，domain 记 desktop
        language: if desktop { String::new() } else { language.to_string() },
        ui_type: if desktop { String::new() } else { ui_type.to_string() },
        domain: if desktop { "desktop".to_string() } else { domain.to_string() },
        target: String::new(),
        clarify_question: String::new(),
        confidence: if desktop { 88 } else { confidence },
        goal: raw.trim().chars().take(120).collect(),
        // 合流规则（D × E）：本地关键词兜底只在「确定且安全」时填动作——
        // analyze / chat / research / desktop 不涉及代码执行，填了不会误导；写码类留空，交给前端 P0 正则判定
        // （create/modify/delete/move 差别很大，且断网时一句闲聊若被硬填 create 会误触发流水线）。
        action: match intent_type {
            "analyze" => "analyze".to_string(),
            "chat" => "chat".to_string(),
            "research" => "research".to_string(),
            "desktop" => "operate".to_string(),
            _ => String::new(),
        },
        tasks: Vec::new(),
        features: Vec::new(),
        constraints: Vec::new(),
        non_goals: Vec::new(),
        missing_slots: Vec::new(),
        note: None,
    }
}

/// 用户明确点名站点或选择语音模式时的定向规则：
/// - 「豆包 / doubao / 语音 / 麦克风 / voice」→ 语音首选站点（doubao）
/// - 「深度求索 / deepseek」→ deepseek
/// - 千问 / 通义 / qwen：站点已下线，不再定向（交给下面的默认兜底，落到豆包）
pub(crate) fn explicit_target(raw: &str, allowed: &[(String, String, String)]) -> Option<String> {
    const VOICE_WORDS: &[&str] = &["语音", "麦克风", "口述", "说话", "voice", "mic"];
    const DOUBAO_WORDS: &[&str] = &["豆包", "doubao"];
    const DEEPSEEK_WORDS: &[&str] = &["深度求索", "deepseek"];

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
    None
}

/// 本地兜底路由：明确点名/语音优先；其余一律默认豆包。
/// （DeepSeek 网页端已限流，仅点名时路由过去；通义千问站点已下线，UI 类需求同样给豆包。）
pub(crate) fn local_route(raw: &str, allowed: &[(String, String, String)]) -> (String, String) {
    if let Some(id) = explicit_target(raw, allowed) {
        return (id, raw.trim().to_string());
    }
    let preferred = "doubao";
    let target = allowed
        .iter()
        .find(|(id, _, _)| id.eq_ignore_ascii_case(preferred))
        .or_else(|| allowed.first())
        .map(|(id, _, _)| id.clone())
        .unwrap_or_else(|| preferred.to_string());
    (target, raw.trim().to_string())
}
