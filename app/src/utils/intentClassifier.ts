// P0 意图分类器（纯函数，可单测，零模型调用）：
// 跟 routeSkill / analyzeIntent 互补——analyzeIntent 判「交付形态 + 技术栈」，
// 本模块判「动作类型 + 置信度 + 是否需要澄清」，是 Grill-Me 的前置信号源。
//
// 7 类动作：
//   create   —— 做新东西（写个/做个/生成/实现/开发/搭建/搭个）
//   modify   —— 改现有（修复/修改/优化/重构/调整/新增/完善/改一下/加个/去掉）
//   build    —— 构建/打包（编译/构建/打包/发布/部署/上线）
//   analyze  —— 看/分析（分析/检查/评估/审查/评审/看看/了解一下/这个XX怎么样）
//   chat     —— 纯对话/讨论/寒暄/写作类
//   question —— 咨询（是什么/怎么做/能不能/为什么/是不是/如何/哪个/有没有）
//   lookup   —— 查找确认（有没/是不是/能不能/有没有/还在不在）
//
// 排除词（出现即压低置信度，绝不判成 create/modify）：
//   纯写作类（自我介绍/文案/简历/诗/故事/周报/总结）、
//   长文讨论（>400 字且开头 400 字无执行信号）、
//   代码块（``` → 讨论/引用，非新任务）。
//
// 与 classifyUserIntent / isAnalyzeIntent 的关系：
//   本模块是 P0 轻量版（纯规则、O(1)、不发请求），
//   上游 routeSkill 拿它的「needsClarify + 建议问句」提前决定要不要弹 Grill-Me；
//   下游 classifyUserIntent 仍是完整规则版（覆盖更多长文/路径场景），两者不互斥。

import { stripTargetBlock } from "./targetBlock";

export type IntentAction =
  | "create"
  | "modify"
  | "build"
  | "analyze"
  | "chat"
  | "question"
  | "lookup";

/** 副脑结果的最小形状（只取动作分类需要两列，避免把整个 api 类型拖进纯函数） */
export interface BrainActionHint {
  intent_type: "code" | "chat" | "analyze" | "research" | "desktop";
  /** 副脑判断的动作语义：create|modify|build|analyze|delete|move|chat|question|lookup|research|"" */
  action?: string;
  /** 动作对象（文件路径/文件名/元素/产品名），无则空 */
  target?: string;
  /** WHAT 功能域：game|tool|data|network|vision|audio|"" —— 副脑先判「做什么」再推技术栈 */
  domain?: string;
  /** 用户明说/强暗示的功能点（计分/倒计时/通关动画…） */
  features?: string[];
  /** 用户明说的约束（离线/单文件/免安装/深色/响应式…） */
  constraints?: string[];
  /** 一句话目标（≤60字），无则空 */
  goal?: string;
  confidence: number;
  /**
   * 判定来源：brain=真实副脑模型；free-pool=免费池模型；web-ai=网页 AI 兜底模型；
   * local=本地关键词降级（≠模型，只是关键词，不能当语义权威）。
   * 平台大脑「用模型判意图」的关键：只有真实模型命中才可压过正则高置信。
   */
  source?: "brain" | "free-pool" | "web-ai" | "local" | "";
}

export interface IntentClassifyResult {
  /** 动作类型（7 类之一，兜底 chat） */
  action: IntentAction;
  /** 0-100 置信度（<70 视为「瞎猜」需澄清） */
  confidence: number;
  /** 命中的信号词（日志里给用户看「因为你说要 XX」） */
  signals: string[];
  /** 是否需要澄清（confidence < 70 → true） */
  needsClarify: boolean;
  /** 需要澄清时给 UI 的建议问句（≤50 字，直接展示） */
  clarifyHint?: string;
  /** 命中的排除信号（长文/代码块/写作类） */
  exclusions: string[];
  /**
   * WHAT 功能域（副脑/文本判定，纯分类器兜底为空）：game|tool|data|network|vision|audio|""。
   * 分类器层不能只吞 action——domain 决定技术栈推导（HOW），是「理解用户要做什么」的上层语义。
   */
  domain?: string;
  /** 副脑理解的功能点（计分/倒计时…），供执行层注入提示词，非回显专用 */
  features?: string[];
  /** 副脑理解的约束（离线/单文件…），供执行层注入提示词 */
  constraints?: string[];
  /** 副脑的一句话目标（≤60字） */
  goal?: string;
  /** 副脑判定的动作对象（target），执行层据此命名产物 */
  target?: string;
}

// ---------- 动作词库（按命中优先级：build > modify > create > analyze > question > lookup > chat） ----------

// 只保留稳定的动词形态：单字「建/搞/整/搭」会把「建议 / 搞清 / 整理 / 搭建指南」误判成创建，
// 必须带「一个/个」这类量词才算创建动作。
// 注意：「搞/整/搭」必须成对量词（搞个/整一个/搭个），不能写成「搞一?个?」（? 让 搞 单独命中「搞清」）。
const CREATE_VERBS =
  /(写|做|生成|实现|开发|制作|构建|搭建|建一?个|搞[个一]|整[个一]|搭[个一]|做一?个|写一?个|给我一?个|来一?个|(?:build|make|create|write|implement|develop)\s+(?:me\s+)?(?:a|an)\b)/i;

// ---------- 视觉设计出稿（V9.6 海报/宣传单/易拉宝/主视觉/名片…）----------
// 用户要的是「一张设计成品」，不是讨论设计本身。此前「设计一张海报」落到兜底 chat(55)，
// 被 classifyUserIntent 判成 CHAT → 只回一段设计描述、不产出（12-09 真机「设计一张海报」）。
const VISUAL_DESIGN_OBJECTS =
  /(海报|宣传单|宣传图|易拉宝|展架|展板|x展架|横幅|banner|主视觉|kv|封面图|朋友圈图|公众号首图|长图|名片|菜单|价目表|证书|请柬|邀请函|logo|标志|图标)/i;
/** 强设计动词：出现即代表「要动手做视觉」，不是讨论设计本身 */
const VISUAL_DESIGN_VERB = /(设计|排版|出稿|绘制|制作|生成)/i;
/** 弱祈使 + 量词：做一张 / 出一版 / 来一份 / 要一套（「海报怎么做」无量词，不算） */
const VISUAL_MAKE_VERB = /(做|画|出|来|要|整|设计)\s*(?:一\s*)?[张个份版套]/i;
/** 讨论设计/排版本身（不是出稿）：设计取舍、排版规范、设计思路、海报怎么… */
const VISUAL_DISCUSS =
  /(设计|排版)(取舍|思路|方案|建议|原则|规范|技巧|趋势|对比|心得|思考|风格)|(海报|banner|主视觉)(怎么|如何|为什么|哪里|哪种|风格|类型)/i;
const CREATE_OBJECTS =
  /(程序|软件|工具|游戏|脚本|页面|网站|应用|项目|exe|代码|功能|模块|界面|窗口|接口|api|大屏|看板|组件|插件|系统|计算器|编辑器|播放器|浏览器|管理器|查看器|贪吃蛇|俄罗斯方块|扫雷|2048|迷宫|播放器|计算器|闹钟|倒计时|app|game|website|webpage|page|tool|script|calculator|snake|dashboard|plugin|ui)/i;

const MODIFY_VERBS =
  /(修复|修改|优化|重构|调整|新增|添加|完善|更新|改造|改成|改为|换成|去掉|移除|删掉|放大|缩小|加大|减小|加个|加一个|换个|换一个|改一下|改下|调大|调小|调成|不?兼容|整份覆盖|整份重写|覆盖成|覆盖为|重写(?!率)|重写成|替换成|替换为|fix|update|change|add|remove|refactor|optimize)/i;
const MODIFY_OBJECTS =
  /(按钮|标题|字号|字体|颜色|配色|主题|背景|圆角|边框|阴影|间距|边距|宽度|高度|图标|文案|首页|页面|界面|窗口|项目|程序|表单|导航|菜单|列表|卡片|布局|对齐|居中|透明|深色|浅色|暗色|源文件|入口文件|main\.(?:cpp|py|c|cc|cxx|hpp|h)|index\.html|src\/[^\s，。]*|package\.json|cargo\.toml|button|page|ui|style|theme|layout|form|login)/i;

const BUILD_VERBS =
  /(编译|构建|打包|发布|部署|上线|重新打|再打|构建一?下|打包一?下|编译一?下|compile|rebuild|package|deploy|publish|ship|release|build(?=\s+(?:the|this|it|project|app|exe|version|binaries)))/i;

const ANALYZE_VERBS =
  /(分析|检查|评估|审查|评审|走查|体检|看下|看看|看一下|了解|熟悉|理解|总结|梳理|摸清|盘点|摸底|解读|研究|诊断|review|code\s*review)/i;
/**
 * 句首分析祈使（「请分析…」「帮我检查…」）。
 * 真机 12-05：用户说「请分析当前项目结构，说明关键实现和可改进点」，
 * 因为对象描述里同时出现 `实现`（CREATE_VERBS）和 `项目`（CREATE_OBJECTS），
 * 被 create 分支抢先判成「创建」并建了执行检查点，实际却走只读分析。
 * 句首就是分析动词时，后面的「关键实现 / 代码 / 项目」只是分析对象，不构成生成请求。
 * 只收强分析动词：`看看/了解` 这类弱词容易把「看看能不能做个计算器」误判成分析。
 */
const LEADING_ANALYZE =
  /^(?:(?:请|请你|帮我|帮忙|麻烦|给我|劳驾|可以)\s*)*(?:分析|检查|评估|审查|评审|走查|体检|梳理|摸清|盘点|摸底|诊断|总结|review|code\s*review)/i;
/** 句首分析后又明确要求落地执行：仍按 create/modify/build 处理，不能只分析不干活。 */
const ANALYZE_THEN_EXEC =
  /(然后|接着|并且|并|再|之后|最后)\s*(实现|写|做|生成|开发|搭建|创建|加|修复|修改|优化|编译|打包)/;
const ANALYZE_OBJECTS =
  /(项目|代码|源码|工程|仓库|repo|架构|结构|依赖|健康|质量|状态|情况|bug|缺陷|异常|错误|问题|bug|报错|崩溃|卡顿|大屏|看板|目录|文件)/i;

const QUESTION_MARKERS =
  /(是什么|怎么做|为什么|是不是|如何|哪个|哪一|哪种|是否|可不可以|怎么实现|怎么搭|怎么配|怎么用|怎么搞|有啥|有没得|怎么|为何|啥意思|啥用|啥情况|啥回事|什么意思|能不能|what|how|why|which|is\s+there)/i;

const LOOKUP_MARKERS =
  /(有没有|有没|还在不在|是否已|是否已经|装没装|安装了?吗|能不能装|能装吗|支持不支持)/;
/** lookup 的对象词：有这些才说明是「确认状态」而不是泛泛提问 */
const LOOKUP_OBJECTS =
  /(装|安装|配置|启用|支持|内置|集成|codegraph|插件|依赖|模型|接口|api|版本|环境)/i;

/** 咨询句式：要建议/方案/思路，不是让平台直接动手 */
const CONSULT_RE =
  /(建议|方案|思路|想法|意见|推荐|选型|评估一下|怎么选|哪种好|值不值|优缺点|有什么办法)/;
/** 否定指令：不要做/别写 → 不是创建任务 */
const NEGATED_ACTION =
  /(不要|不用|别|无需|不需要|先不|暂时不|停止)\s*(再)?\s*(做|写|生成|实现|开发|制作|搭建|加|改|修复|弄|打包|编译)/;
// 「要改」前面不能是否定词（不/无/需/用/别）：否则「不要改动 / 不需要改 / 不用改 / 无需改」
// 会被当成正向切换，否定保护失效后，句尾的「构建项目」会把整句误判成 BUILD。
const POSITIVE_SWITCH = /(改用|改为|改成|换成|换做|改做|而是要|(?<![不无需用别])要改|新的目标是)/;

// ---------- 排除信号（命中即压低置信度） ----------

const WRITING_ONLY =
  /(自我介绍|个人简介|简历|求职信|作文|诗歌|故事|文案|朋友圈|邮件|周报|工作总结|起名|名字|祝福|标语|口号|广告词|发言稿|演讲稿)/;
const GREETING =
  /^(你好|您好|hi|hello|在吗|在不在|谢谢|多谢|辛苦了|早上好|晚上好|你是谁|你能做什么|请问)/i;
// 明确的「闲聊祈使」意图词：用户想对话/倾诉/打发时间，不是要开发聊天软件。
// 「聊天」这类裸动词没有寒暄/疑问/咨询信号，此前落到兜底 chat(55)，
// 被 isPureChatTurn（要求 ≥70）当成「省略动词的开发请求」放进了写码流水线。
const CHAT_HANGOUT =
  /(聊天|闲聊|唠嗑|唠会|扯会|说说话|聊会儿|聊会天|陪我聊|陪我唠|陪我说话|和.{0,4}聊|跟.{0,4}聊|想聊|来聊)/;
/** 闲聊祈使的「代码交付物」排除：命中这些说明是真开发需求（聊天软件/机器人/界面…），照常出码 */
const CHAT_CODE_DELIVERABLE =
  /(软件|程序|代码|脚本|界面|窗口|机器人|房间|聊天室|记录|历史|消息|app|应用|功能|模块|系统|工具|平台|网站|页面|网页|游戏|组件|插件|前端|后端|数据库|api|ui|demo)/i;
/** 否定闲聊（不想聊 / 别聊 / 没聊 / 不聊了）→ 不是闲聊祈使 */
const CHAT_NEGATED = /(不想|不想|别|没|不用|先不|暂时不)[^，。]{0,4}(聊|说)/;
/** 调侃/自嘲（你傻吗 / 还犯傻吗 / 傻不傻…）：用户在调侃 AI，不是真问题，进 question 会卡工具循环 */
const CHAT_TEASE =
  /(你.{0,4}(傻|笨|蠢|呆|犯傻|犯笨|犯蠢)|还.{0,4}(犯傻|犯笨|犯蠢|傻|笨|蠢)|(傻|笨|蠢|呆)不(傻|笨|蠢|呆)|是不是(傻|笨|蠢|呆)|犯傻|犯笨|犯蠢|智障|脑子进水|秀逗)/;
const CHAT_LONG_THRESHOLD = 400; // 去空白后 > 400 字 → 长文讨论
const HAS_CODE_BLOCK = /```/;

function hitAll(re: RegExp, text: string): string[] {
  const m = re.exec(text);
  return m ? [m[0]] : [];
}

/**
 * P0 意图分类（纯函数、O(1)、零模型调用）。
 * 输入：用户原始需求文本。
 * 输出：动作类型 + 置信度 + 信号词 + needsClarify 标志 + 建议澄清问句。
 *
 * 规则（按优先级从高到低，唯一事实源；classifyUserIntent 也消费此表）：
 *   ① 寒暄/致谢/身份问 → chat（90）
 *   ② 纯写作类且无代码交付物 → chat（85）
 *   ②.5 疑问语气（吗/呢/吧/么，无构建对象）→ chat（80）
 *   ②.6 咨询句式（建议/方案/思路）→ chat（75）
 *   ②.7 否定指令（不要做/别写）→ chat（80）；带「改成/换成」等正向切换则放行
 *   ③ 长文（>400 字）且开头无执行信号 → 降权 25
 *   ④ 代码块 → 降权 20
 *   ⑤ build 动词（中文祈使 + 英文 deploy/compile/build the…）→ build（90）
 *      叙述句（上周上线…）不判 build；「构建一个 XX」判 create
 *   ⑥ modify 动词 + 对象 → modify（85）；只有动词 → modify（70）
 *   ⑦ create 动词 + 对象 → create（90）；只有动词 → create（60，needsClarify）
 *   ⑧ analyze 动词 + 对象 → analyze（85）；只有动词 → analyze（65，needsClarify）
 *   ⑨ lookup（状态确认）→ lookup（有对象 70 / 无对象 65，needsClarify）
 *   ⑩ question 标记 → question（70）
 *   ⑪ 兜底 → chat（55，needsClarify）
 */
export function classifyIntent(text: string, brain?: BrainActionHint | null): IntentClassifyResult {
  // 平台附加的「本次操作目标」只是作用对象声明，不是需求：先剥掉再分类。
  // 否则其护栏文案「不要改动…当前构建项目」会被误判成 BUILD（张冠李戴根因）。
  return mergeBrainAction(classifyIntentRules(stripTargetBlock(String(text || ""))), brain);
}

/**
 * 把副脑结果并入 P0 动作分类（副脑置信度 <70 时不采信，保持纯规则结论）。
 *
 * 为什么需要：副脑返回的 `intent_type`（code / chat / analyze / research）此前只用于
 * 判语言，动作分类完全由关键词决定，于是「只打名词」「整段粘贴分析文本」这类
 * 规则拿不准的句子仍可能进/不进开发流水线。合并规则：
 *   - analyze / research → analyze（只读检查，不写盘；research 没有独立动作位）
 *   - chat              → 仅当规则也没判出明确执行动作（create/modify/build）时采纳
 *   - code              → 规则判 chat/question/lookup 且置信度 <70 时提升为 create
 * 用户明确的 build / modify 指令不会被副脑的 code 覆盖。
 */
/** 副脑动作语义 → 前端 IntentAction 归一（delete/move 都属"执行任务"，映射 create 走工具闭环）。 */
function normalizeBrainAction(action?: string): IntentAction | "" {
  switch ((action || "").trim().toLowerCase()) {
    case "create": return "create";
    case "modify": return "modify";
    case "build": return "build";
    case "analyze": return "analyze";
    case "delete":
    case "move": return "create";
    case "chat": return "chat";
    case "question": return "question";
    case "lookup": return "lookup";
    case "research": return "analyze";
    default: return "";
  }
}

/**
 * 模型链动作裁决（补漏·第二处）：主模型 > 免费池 > 网页 AI > 本地降级。
 *
 * 为什么需要：resolveIntent 三层兜底里，免费池 / 网页 AI 都是独立真实通道，
 * 此前只把 decision.brain 喂给 classifyIntent，另外两路的 action 语义被直接丢弃，
 * 于是「主模型说 chat、免费池看懂了 create」这类情况仍落回正则，模型链内部互相覆盖。
 *
 * 规则（用户定的优先级）：
 *   - 只有真实模型（brain / free-pool / web-ai）参与裁决，local 永远排最后；
 *   - 主模型真实命中即封顶，免费池 / 网页 AI 不得覆盖它；
 *   - 采信门槛 confidence ≥55（与 mergeBrainAction 同口径）：主模型只给 40 分的弱判
 *     视为「没判出」，继续往下降级，避免弱判一锤定音。
 */
export function pickBrainActionHint(
  candidates: Array<BrainActionHint | null | undefined>,
): BrainActionHint | null {
  const order = ["brain", "free-pool", "web-ai", "local"] as const;
  for (const src of order) {
    const hit = candidates.find(
      (c) => !!c && c.source === src && !!normalizeBrainAction(c.action) && c.confidence >= 55,
    );
    if (hit) return hit;
  }
  return null;
}

export function mergeBrainAction(
  base: IntentClassifyResult,
  brain?: BrainActionHint | null,
): IntentClassifyResult {
  if (!brain || !Number.isFinite(brain.confidence)) return base;
  // 副脑语义透传：domain/features/constraints/goal/target 是「理解用户要做什么」的完整语义，
  // 不能只吞 action 标签——下游（decideIntent 推技术栈 / 执行层注入提示词）要靠它们。
  const withSemantics = (r: IntentClassifyResult): IntentClassifyResult => ({
    ...r,
    domain: brain.domain || r.domain,
    features: brain.features?.length ? brain.features : r.features,
    constraints: brain.constraints?.length ? brain.constraints : r.constraints,
    goal: brain.goal || r.goal,
    target: brain.target || r.target,
  });
  // 只有非「local」来源才算「用模型判意图」；source=local 是 Rust 端断网时退的
  // 本地关键词，本质仍是正则，不能当语义权威（P1-4：此前 local 也走采信路径，
  // 导致「永不当语义权威」的注释与实现不符）。undefined/""（副脑未标注来源）
  // 视为真实模型回复，生产调用方总是设置 source（brain/free-pool/web-ai）。
  const realModel = brain.source !== "local";
  // 核心：副脑给出有效动作语义且够自信（≥55）→ 直接采用副脑动作，正则退为兜底。
  // 这是「懂用户意图」的关键——副脑理解了要做什么动作，就不再靠正则猜词。
  const brainAction = normalizeBrainAction(brain.action);
  if (brainAction && brain.confidence >= 55) {
    // 【主脑 100% 权威】用户意图必须由模型理解，正则只做兜底/护栏。
    // 此前「正则高置信（≥90）压模型」是张冠李戴的病根：正则只认词、不懂语义，
    // 「3D迷宫」不在词表就被正则判错，模型说对了却被压住。
    // 规则（用户口径「意图必须主脑理解」）：
    //   - 真实模型给出有效动作且 ≥60 → 直接采信模型（action/confidence/语义全用），正则退兜底；
    //   - 真实模型 55-59（弱判）→ 不硬压正则高置信，保留正则结论但透传语义；
    //   - source=local（断网退的关键词）→ 永不当语义权威，维持正则为主。
    const settled =
      base.action === "create" || base.action === "modify" || base.action === "build";
    const settledConflict = settled && base.confidence >= 90 && brainAction !== base.action;
    if (settledConflict) {
      // 正则硬信号（≥90）与模型结论冲突：
      if (realModel && brain.confidence >= 70) {
        // 真实模型高置信 → 模型赢（主脑权威）
        return withSemantics({
          ...base,
          action: brainAction,
          confidence: Math.round(brain.confidence),
          signals: [...base.signals, `副脑:${brainAction}`],
          needsClarify: false,
        });
      }
      // 模型弱判（55-69）或非真实来源：不硬压，保留正则结论，但透传语义（target/domain 仍可用）
      return withSemantics({ ...base, signals: [...base.signals, `副脑:${brainAction}`] });
    }
    // 非冲突路径：source=local 是断网关键词降级（本质仍是正则），永不当语义权威——
    // 只透传 domain/features 等语义，不改 action / confidence，避免关键词改动作方向。
    if (!realModel) {
      return withSemantics({ ...base, signals: [...base.signals, `副脑:${brainAction}`] });
    }
    // action 改了就只采信副脑「自己对这个动作」的分，绝不继承正则对另一动作的高分
    // （旧写法 Math.max(base, brain) 是「置信度张冠李戴」的病根：55 分弱判被 85 分背书，
    //  越过 ≥70 澄清闸门、不弹 Grill-Me 直接生成代码）。两者动作一致时才取高分（互相印证）。
    const brainScore = Math.min(100, Math.round(brain.confidence));
    const confidence =
      brainAction === base.action ? Math.max(base.confidence, brainScore) : brainScore;
    return withSemantics({
      ...base,
      action: brainAction,
      confidence,
      signals: [...base.signals, `副脑:${brainAction}`],
      needsClarify: confidence < 70,
      clarifyHint: confidence < 70 ? base.clarifyHint : undefined,
    });
  }
  // 副脑没给有效 action 或不够自信 → 保留旧逻辑（intent_type 映射兜底）
  if (brain.confidence < 70) return withSemantics(base);
  const tag = `副脑:${brain.intent_type}`;
  const signals = base.signals.includes(tag) ? base.signals : [...base.signals, tag];
  const bump = (action: IntentAction): IntentClassifyResult => {
    // intent_type 映射同样改了 action → 只采信副脑分，不继承 base 对另一动作的分
    const confidence =
      action === base.action
        ? Math.max(base.confidence, Math.min(100, Math.round(brain.confidence)))
        : Math.min(100, Math.round(brain.confidence));
    return withSemantics({
      ...base,
      action,
      confidence,
      signals,
      needsClarify: confidence < 70,
      clarifyHint: confidence < 70 ? base.clarifyHint : undefined,
    });
  };
  const settled =
    base.action === "create" || base.action === "modify" || base.action === "build";
  switch (brain.intent_type) {
    case "analyze":
    case "research":
      return bump("analyze");
    case "chat":
      return settled ? withSemantics({ ...base, signals }) : bump("chat");
    case "code":
    default:
      return base.action === "chat" || base.action === "question" || base.action === "lookup"
        ? (base.confidence < 70 ? bump("create") : withSemantics({ ...base, signals }))
        : withSemantics({ ...base, signals });
  }
}

export function classifyIntentRules(text: string): IntentClassifyResult {
  const raw = String(text || "");
  const t = raw.trim();
  const exclusions: string[] = [];
  const signals: string[] = [];

  if (!t) {
    return {
      action: "chat",
      confidence: 55,
      signals: [],
      needsClarify: true,
      clarifyHint: "想让我做什么？写个功能、改点东西、还是分析下项目？",
      exclusions: ["空输入"],
    };
  }

  // ① 寒暄：开头是问候/身份问，但如果问候后面直接跟代码请求（「你好 世界」），
  //    那是 Hello World 需求，不是闲聊——跳过寒暄判断继续往下走。
  if (GREETING.test(t)) {
    const greetTail = t.replace(GREETING, "").trim();
    const codeFollow =
      /^(帮我|做|写|生成|实现|开发|来|给|创建|搭建|做个|写个|程序|代码|世界)/.test(greetTail);
    if (!codeFollow) {
      signals.push("寒暄");
      return {
        action: "chat",
        confidence: 90,
        signals,
        needsClarify: false,
        exclusions,
      };
    }
  }

  // ①.4 调侃/自嘲（你傻吗 / 还犯傻吗 / 傻不傻…）：用户在调侃 AI，不是真问题。
  //     这类疑问句有"吗"，会被 QUESTION_MARKERS 排除出闲聊分支，但它们不是真问题，
  //     进 question 分支会卡工具循环（实测：用户说「还犯傻吗」AI 死劲思考不回复）。
  //     这里提前拦成纯对话，同时守住边界：含代码交付物或创建动词的不拦。
  if (
    CHAT_TEASE.test(t) &&
    !CHAT_CODE_DELIVERABLE.test(t) &&
    !CREATE_VERBS.test(t)
  ) {
    signals.push("调侃/自嘲");
    return {
      action: "chat",
      confidence: 90,
      signals,
      needsClarify: false,
      exclusions,
    };
  }

  // ①.5 明确闲聊祈使（聊天 / 闲聊 / 唠嗑 / 陪我聊…）：用户想对话，不是要开发聊天软件。
  //     「聊天」这类裸动词没有寒暄/疑问/咨询信号，此前落到兜底 chat(55)，被 isPureChatTurn
  //     （要求 ≥70）当成「省略动词的开发请求」放进了写码流水线（实测：用户说「聊天」网页
  //     AI 却开始写代码）。这里给足置信度拦成纯对话；同时守住边界，不误伤真开发需求：
  //     - 含代码交付物（聊天软件/机器人/界面…）→ 照常往下走 create；
  //     - 是疑问句（吗/怎么/怎么导出…）→ 交给 question/lookup 分支；
  //     - 带创建动词（写/做/开发…）或否定（不想聊）→ 交给后续分支判断。
  if (
    CHAT_HANGOUT.test(t) &&
    !CHAT_CODE_DELIVERABLE.test(t) &&
    !QUESTION_MARKERS.test(t) &&
    !CREATE_VERBS.test(t) &&
    !CHAT_NEGATED.test(t)
  ) {
    signals.push("闲聊祈使");
    return {
      action: "chat",
      confidence: 92,
      signals,
      needsClarify: false,
      exclusions,
    };
  }

  // ①.6 视觉设计出稿（海报 / 宣传单 / 易拉宝 / 主视觉 / 名片 / 菜单 / 证书…）：
  // 命中「设计动词 + 视觉对象」或「做一张/出一版 + 视觉对象」即判 create，绝不落 chat。
  // 必须放在 ②.5 疑问句排除之前——「能帮我做张海报吗」带 吗 尾音，但确是出稿请求。
  // 同时守住边界：设计取舍 / 排版规范 / 海报怎么做 这类讨论不抢（VISUAL_DISCUSS）。
  if (VISUAL_DESIGN_OBJECTS.test(t) && !VISUAL_DISCUSS.test(t)) {
    const compactLen = t.replace(/\s+/g, "").length;
    const trailsQuestion = /[吗呢吧么]\s*[？?]?\s*$/.test(t) || /[？?]\s*$/.test(t);
    const isRequest =
      VISUAL_DESIGN_VERB.test(t) ||
      VISUAL_MAKE_VERB.test(t) ||
      (compactLen <= 14 && !trailsQuestion);
    if (isRequest) {
      signals.push("视觉设计出稿");
      return {
        action: "create",
        confidence: 88,
        signals,
        needsClarify: false,
        exclusions,
        domain: "visual",
        features: [...new Set((t.match(VISUAL_DESIGN_OBJECTS) ?? []).map((s) => s.toLowerCase()))].slice(0, 2),
        target: (t.match(/(海报|宣传单|易拉宝|主视觉|名片|banner|封面图|logo|菜单|证书|请柬|展架)/i)?.[0] ?? "海报").toLowerCase(),
      };
    }
  }

  // ② 纯写作类
  if (WRITING_ONLY.test(t)) {
    exclusions.push("写作类");
    const codeDeliverable =
      /程序|代码|脚本|网页|页面|网站|工具|系统|应用|插件|游戏|api|html|css|javascript|python|c\+\+|生成器|组件|界面|窗口|app|src\/|\.(?:cpp|c|h|hpp|cc|py|js|ts|vue|html|css|json|rs|go|java)\b|函数|方法|变量|编译|打印|控制台|终端|日志/i;
    if (!codeDeliverable.test(t)) {
      signals.push("写作类（非代码）");
      return {
        action: "chat",
        confidence: 85,
        signals,
        needsClarify: false,
        exclusions,
      };
    }
  }

  // ②.5 疑问句排除（"有什么建议吗/怎么办/呢"）：
  // 带「吗/呢/啊/吧/么」疑问语气 + 无构建对象 + 句首不是构建动词 + 不含疑问词（什么/怎么/为何/哪个/啥/如何/为什么/有没有）
  // → 一律 chat，绝不进 create。
  // 注意：「C++ 是什么」「有没有免费的模型」含疑问词，仍走 question/lookup，不被 ②.5 抢走。
  const QUEST_TONE_RE = /[吗呢吧么不]\s*[？?]?\s*$/;
  const QUESTION_WORD_RE = /(什么|怎么|为何|哪个|啥|如何|为什么|有没有)/;
  const hasCreateObject =
    /(程序|软件|工具|游戏|脚本|页面|网站|应用|项目|exe|代码|功能|模块|界面|窗口|接口|api|大屏|看板|组件|插件|系统|计算器|编辑器|播放器|浏览器|管理器|查看器|贪吃蛇|俄罗斯方块|扫雷|2048|迷宫|闹钟|倒计时)/i.test(t);
  const STARTS_WITH_CREATE = /^(帮我|请|麻烦|给我|替我|我要|我想|需要你|现在|立刻|马上|直接|先)?\s*(写|做|生成|实现|开发|制作|搭建|建|搞|整)/.test(t);
  if (QUEST_TONE_RE.test(t) && !hasCreateObject && !STARTS_WITH_CREATE && !QUESTION_WORD_RE.test(t)) {
    signals.push("疑问语气（无构建对象）");
    return {
      action: "chat",
      confidence: 80,
      signals,
      needsClarify: false,
      exclusions: [...exclusions, "疑问句排除"],
    };
  }

  // ②.6 咨询句式（建议/方案/思路）：不是让平台直接动手，绝不进 modify/create。
  if (CONSULT_RE.test(t) && !CREATE_VERBS.test(t)) {
    signals.push("咨询句式");
    return {
      action: "chat",
      confidence: 75,
      signals,
      needsClarify: false,
      exclusions: [...exclusions, "咨询"],
    };
  }

  // ②.7 否定指令（不要做计算器了 / 别写贪吃蛇）：创建动词不能吃掉否定词。
  // 若同时出现「改用/换成」等正向切换，则继续按新目标正常判断。
  if (NEGATED_ACTION.test(t) && !POSITIVE_SWITCH.test(t)) {
    signals.push("否定指令");
    return {
      action: "chat",
      confidence: 80,
      signals,
      needsClarify: false,
      clarifyHint: "已收到：这次不做。要改做别的，直接说新目标即可。",
      exclusions: [...exclusions, "否定指令"],
    };
  }

  // ②.8 复述确认句（你是说 / 你的意思是 / 也就是说 / 换言之）：
  // 用户在确认或澄清上一轮说法，不是下执行指令。即使句中带「优化/修改/写/编译」等
  // 动作词，也只是复述对方原话，绝不能被当成 build/modify/create 进开发流水线。
  // 真机教训：问「你是说你不能根据你的代码编译副本进行自我优化？」里的「优化」曾
  // 被 MODIFY_VERBS 命中，判成 modify 后展开 evolve 工具空转 17 轮、烧 14.9 万 token。
  const RESTATE_CONFIRM_RE = /^(你是说|你的意思是|也就是说|换言之|换句话说|那就是说|所以你是说|就是说)/;
  if (RESTATE_CONFIRM_RE.test(t)) {
    signals.push("复述确认");
    return {
      action: "chat",
      confidence: 88,
      signals,
      needsClarify: false,
      exclusions: [...exclusions, "复述确认句"],
    };
  }

  // ②.9 能力/状态问询（会不会 / 能不能 / 还会…不 / 是不是还…）：
  // 「现在写数据看板还会用错工具不？」里的「写数据看板」是复述上一话题，真实意图是
  // 问「还会不会用错」，是能力/状态问询，不是执行指令。绝不能因「写+看板」双命中
  // 就判 create 去生成看板（真机误判：问能力句被功能域锁定成「必须生成数据看板」）。
  // 末尾必须带疑问尾音（吗/呢/吧/么/不），避免「帮我写计算器还会写闹钟」这类并列
  // 祈使被误拦。
  const CAPABILITY_ASK_RE =
    /(会不会|能不能|还能不能|还会不会|会不会再|是否还会|还能再|还会|是不是还)/;
  const ASK_TAIL_RE = /[吗呢吧么不]\s*[？?]?\s*$/;
  if (CAPABILITY_ASK_RE.test(t) && ASK_TAIL_RE.test(t)) {
    signals.push("能力/状态问询");
    return {
      action: "chat",
      confidence: 88,
      signals,
      needsClarify: false,
      exclusions: [...exclusions, "能力问询"],
    };
  }

  // ③ 长文讨论：>400 字且开头没有执行信号 → 真降置信度（不再只记一笔）
  const compact = t.replace(/\s+/g, "");
  let longPenalty = 0;
  if (compact.length > CHAT_LONG_THRESHOLD) {
    exclusions.push(`长文（${compact.length} 字）`);
    const headExec = /^(帮我|请|麻烦|给我|替我|我要|我想)?\s*(写|做|生成|实现|开发|制作|搭建)/.test(
      compact.slice(0, 400),
    );
    if (!headExec) longPenalty = 25;
  }

  // ④ 代码块降权
  let codeBlockPenalty = 0;
  if (HAS_CODE_BLOCK.test(t)) {
    exclusions.push("含代码块");
    codeBlockPenalty = 20;
  }

  // ⑤ build：必须是祈使/明确动作，叙述句（「上周上线的版本有个 bug」）不算构建
  const BUILD_NARRATIVE =
    /(上周|昨天|前天|上次|之前|已经|刚刚|刚才|曾经).{0,8}(上线|发布|部署|构建|打包|编译)/;
  /** 英文叙述句：last week we deployed … / the app was already built */
  const BUILD_NARRATIVE_EN =
    /\b(last|yesterday|previous|previously|already|just)\b.{0,30}\b(compiled|built|packaged|deployed|published|shipped|released)\b/i;
  /** 「构建一个 XX / 打包一个 XX」是创建新东西，不是构建旧项目 */
  const BUILD_AS_CREATE =
    /^(帮我|请|麻烦|给我|替我|我要|我想|需要你|现在|立刻|马上|直接)?\s*(构建|打包)(一个|个|一份|一套|整套|完整|新的)/;
  const BUILD_IMPERATIVE =
    /^(帮我|请|麻烦|把|将|现在|先|直接|重新|再|给我|需要|我要|我想)?\s*(编译|构建|打包|发布|部署|上线|重新打|再打)/.test(
      t,
    ) ||
    // 名词短语「当前构建项目 / 已有构建项目 / 现有构建项目」不是祈使句，不能当 BUILD 指令
    /(?<!当前)(?<!已有)(?<!现有)(编译|构建|打包|发布|部署|上线)(一下|下|吧|它|这个|项目|版本|exe|程序)/i.test(t) ||
    /(把|将).{0,8}(上线|发布|部署|打包|编译)/.test(t) ||
    /^(?:please\s+|now\s+|now\s+let'?s\s+|go\s+ahead\s+and\s+)?(?:re-?)?(?:compile|build|package|deploy|publish|ship|release)\b/i.test(
      t,
    );
  // 疑问 / 问题陈述句不是 BUILD 指令：「编译环境怎么配置」「为什么编译失败」「编译报错」
  // 是咨询 / 分析，不能被编译动词抢占成真实编译（否则问配置会触发一次真实编译旧产物）。
  const BUILD_QUESTION =
    /(怎么|怎样|如何|吗\??$|为什么|为何|能不能|是否可以|会不会|是否成功|报错|错误|失败|原因|日志)/.test(t) &&
    !/(请|麻烦|帮我|把它|将这个|重新打|再打|立即|现在去|执行)/.test(t);
  const buildHit =
    BUILD_IMPERATIVE &&
    !BUILD_NARRATIVE.test(t) &&
    !BUILD_NARRATIVE_EN.test(t) &&
    !BUILD_AS_CREATE.test(t) &&
    !BUILD_QUESTION
      ? hitAll(BUILD_VERBS, t)
      : [];
  if (buildHit.length) {
    signals.push("构建", ...buildHit);
    const conf = Math.max(55, 90 - codeBlockPenalty - longPenalty);
    return {
      action: "build",
      confidence: conf,
      signals,
      needsClarify: conf < 70,
      exclusions,
    };
  }

  // ⑥ modify
  const modVerbs = hitAll(MODIFY_VERBS, t);
  const modObj = hitAll(MODIFY_OBJECTS, t);
  if (modVerbs.length && modObj.length) {
    signals.push("修改", ...modVerbs.slice(0, 2), ...modObj.slice(0, 2));
    const conf = Math.max(55, 85 - codeBlockPenalty - longPenalty);
    return {
      action: "modify",
      confidence: conf,
      signals,
      needsClarify: conf < 70,
      exclusions,
    };
  }
  if (modVerbs.length) {
    signals.push("修改（仅动词）", ...modVerbs.slice(0, 2));
    const conf = Math.max(40, 70 - codeBlockPenalty - longPenalty);
    return {
      action: "modify",
      confidence: conf,
      signals,
      needsClarify: conf < 70,
      clarifyHint:
        conf < 70 ? "要改哪里？给个具体位置（按钮/标题/某文件）我更好动手" : undefined,
      exclusions,
    };
  }

  // ⑥.5 句首分析祈使优先于 create：对象描述里的「实现 / 项目 / 代码」只是分析对象，
  // 不是让平台写代码。真机 12-05「请分析当前项目结构，说明关键实现和可改进点」被误判 create。
  if (LEADING_ANALYZE.test(t) && !ANALYZE_THEN_EXEC.test(t)) {
    signals.push("分析（句首祈使）", ...hitAll(ANALYZE_VERBS, t).slice(0, 2));
    const conf = Math.max(55, 85 - codeBlockPenalty - longPenalty);
    return {
      action: "analyze",
      confidence: conf,
      signals,
      needsClarify: conf < 70,
      exclusions,
    };
  }

  // ⑦ create
  const createVerbs = hitAll(CREATE_VERBS, t);
  const createObj = hitAll(CREATE_OBJECTS, t);
  if (createVerbs.length && createObj.length) {
    signals.push("创建", ...createVerbs.slice(0, 2), ...createObj.slice(0, 2));
    const conf = Math.max(55, 90 - codeBlockPenalty - longPenalty);
    return {
      action: "create",
      confidence: conf,
      signals,
      needsClarify: conf < 70,
      exclusions,
    };
  }
  if (createVerbs.length) {
    signals.push("创建（仅动词）", ...createVerbs.slice(0, 2));
    const conf = Math.max(40, 60 - codeBlockPenalty - longPenalty);
    return {
      action: "create",
      confidence: conf,
      signals,
      needsClarify: conf < 70,
      clarifyHint: conf < 70 ? "要做个什么？（程序/页面/工具/游戏/脚本…）" : undefined,
      exclusions,
    };
  }

  // ⑧ analyze
  const anaVerbs = hitAll(ANALYZE_VERBS, t);
  const anaObj = hitAll(ANALYZE_OBJECTS, t);
  if (anaVerbs.length && anaObj.length) {
    // 疑问前缀 + 分析动词 + 对象（如「能不能帮我看下这个 bug」）→ 实为 question
    if (QUESTION_MARKERS.test(t) && t.startsWith("能不能")) {
      signals.push("提问（疑问+分析）", ...anaVerbs.slice(0, 1), ...anaObj.slice(0, 1));
      return {
        action: "question",
        confidence: 70,
        signals,
        needsClarify: false,
        exclusions,
      };
    }
    signals.push("分析", ...anaVerbs.slice(0, 2), ...anaObj.slice(0, 2));
    const conf = Math.max(55, 85 - codeBlockPenalty - longPenalty);
    return {
      action: "analyze",
      confidence: conf,
      signals,
      needsClarify: conf < 70,
      exclusions,
    };
  }
  if (anaVerbs.length) {
    signals.push("分析（仅动词）", ...anaVerbs.slice(0, 2));
    const conf = Math.max(40, 65 - codeBlockPenalty - longPenalty);
    return {
      action: "analyze",
      confidence: conf,
      signals,
      needsClarify: conf < 70,
      clarifyHint: conf < 70 ? "分析哪个？项目/代码/架构/依赖？" : undefined,
      exclusions,
    };
  }

  // ⑨ lookup（先于 question）：「能不能装 codegraph」是确认状态，不是泛泛提问
  const lHit = hitAll(LOOKUP_MARKERS, t);
  if (lHit.length) {
    const withObject = LOOKUP_OBJECTS.test(t);
    signals.push("确认", ...lHit.slice(0, 2));
    return {
      action: "lookup",
      confidence: withObject ? 70 : 65,
      signals,
      needsClarify: !withObject,
      clarifyHint: withObject ? undefined : "确认什么？说全一点我好判断",
      exclusions,
    };
  }

  // ⑩ question
  const qHit = hitAll(QUESTION_MARKERS, t);
  if (qHit.length) {
    signals.push("提问", ...qHit.slice(0, 2));
    const conf = 70;
    return {
      action: "question",
      confidence: conf,
      signals,
      needsClarify: false,
      exclusions,
    };
  }

  // ⑪ 兜底
  signals.push("无明显动作词");
  return {
    action: "chat",
    confidence: 55,
    signals,
    needsClarify: true,
    clarifyHint: "没看懂要做哪种事——写新东西 / 改现有的 / 构建 / 分析？",
    exclusions,
  };
}

/**
 * 给 routeSkill 前置用：判断「要不要在弹 Grill-Me 前先走一遍 P0」。
 * 返回 true = 该走 P0（非寒暄、非明确 build）；false = 直接进 analyzeIntent。
 */
export function shouldRunIntentClassifier(text: string): boolean {
  const t = String(text || "").trim();
  if (!t) return false;
  if (GREETING.test(t)) return false;
  if (BUILD_VERBS.test(t)) return false;
  return true;
}

/**
 * 把 P0 结果拼进日志行（供 UI 展示）。
 * 格式：`[P0] create(90) 创建 写+个+程序 | 信号：写,个,程序`
 */
export function intentLogLine(r: IntentClassifyResult): string {
  // 去重 + 丢掉空信号：同一句话多种规则会命中同一个词，重复显示没意义
  const seen = new Set<string>();
  const sig = r.signals
    .filter((s) => {
      const k = String(s || "").trim();
      if (!k || seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, 4)
    .join(",");
  return `[P0] ${r.action}(${r.confidence}) ${sig}${r.needsClarify ? " ⚠️需澄清" : ""}`;
}
