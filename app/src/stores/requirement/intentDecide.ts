/**
 * 意图决策（requirement 子模块，P2-10 第六步）：
 * 三层叠加意图路由（decideIntent）+ 分维置信度 + 澄清闸门 + 技术栈意图识别。
 * 纯函数 + 可单测；唯一 store 触碰是 memoryDominantLanguage 的 useMemoryStore（memory 不反向依赖 requirement，无环）。
 *
 * 依赖：intentTypes.ts（共享类型）/ lang.ts / constants.ts / intentUnderstanding / memory / skills（仅类型）。
 */
import { detectExplicitLanguage, resolveNegatedLanguage, stripNegatedWebHints, GUI_RE, CPP_NAME_RE, PY_NAME_RE } from "./lang";
import { MOBILE_INTENT_RE, BOARD_INTENT_RE } from "./constants";
import { useMemoryStore } from "../memory";
import { buildIntentAgentPrompt, parseIntentAgentReply, resolveContrast } from "../../utils/intentUnderstanding";
import type { CodeLanguage } from "../skills";
import type { IntentResult } from "../../api/invoke";
import type { IntentDecision, IntentCtx, IntentSource, IntentDomain } from "./intentTypes";
/** 只说了交付形态、没有任何内容对象：「做个网页」「来个网站」。
 *  信息量不足以直接开工（做什么内容？给谁用？），应触发澄清而不是按 90 分硬猜。 */
const BARE_DELIVERY_RE =
  /^(帮我|请|麻烦|给我|我要|我想|需要你)?\s*(做|写|生成|创建|搭建|搞|整|来)(一个|个|一下|下)?\s*(网页|网站|web|h5|页面|游戏|工具|软件|程序|应用|app)[。.!！]?$/i;

/** 裸交付形态请求（缺内容槽位）→ 压置信度，逼出 Grill-Me 澄清 */
export function isBareDeliveryRequest(text: string): boolean {
  return BARE_DELIVERY_RE.test(String(text || "").trim());
}
/** 网页 AI 兜底提示词：直接复用平台意图 Agent 的 schema（只许输出一行 JSON）。 */
export function buildWebAiIntentPrompt(text: string, context?: string): string {
  return buildIntentAgentPrompt(text, context);
}

/**
 * 解析意图 Agent 返回的 JSON：容忍 ```json 围栏和前后解释，字段非法则返回 null。
 * 除了老字段（语言/形态/领域/动作/对象/追问），同时带回 goal / features / constraints / missing_slots，
 * 让理解回显与槽位追问在网页 AI 通道也能拿到结构化结果。
 */
export function parseWebAiIntent(raw: string): IntentResult | null {
  const ir = parseIntentAgentReply(raw);
  if (!ir) return null;
  return {
    ok: true,
    // 网页 AI 是独立通道，绝不冒充主副脑（source=brain）——
    // 否则 mergeBrainAction 会把网页 AI 的动作当成「主模型语义」压过正则，降级当代理人。
    source: "web-ai",
    // action 缺失时沿用老口径：非 analyze 一律按 code
    intent_type: ir.action === "analyze" ? "analyze" : ir.action === "chat" ? "chat" : "code",
    language: ir.language ?? "",
    ui_type: ir.ui_type ?? "",
    domain: ir.domain ?? "",
    action: ir.action ?? "",
    target: "",
    clarify_question: "",
    confidence: Math.max(0, Math.min(100, ir.confidence ?? 76)),
    goal: ir.goal,
    features: ir.features,
    constraints: ir.constraints,
    missing_slots: ir.missing_slots,
    tasks: ir.tasks ?? [],
  };
}

/** 技能名 → 目标语言（cpp_gui/cpp_qt/cpp_console → cpp；mobile/bigdata/kid/css/svg/gsap → html；python → python） */
export function skillLanguageOf(skill: string): CodeLanguage | null {
  const s = (skill || "").toLowerCase();
  if (/python/.test(s)) return "python";
  if (/mobile|bigdata|dashboard|kid|game|html|web|css|svg|gsap|animation|explainer|anatomy/.test(s))
    return "html";
  if (/cpp|qt|gui|console/.test(s)) return "cpp";
  return null;
}

/** 技能名 → 交付形态（ui_type 细分，供卡片展示） */
export function uiTypeFromSkill(skill: string): IntentDecision["ui_type"] {
  const s = (skill || "").toLowerCase();
  if (/qt|gui/.test(s)) return "gui";
  if (/console/.test(s)) return "console";
  if (/mobile/.test(s)) return "mobile";
  if (/bigdata|dashboard/.test(s)) return "dashboard";
  if (/kid|game|html|web|css|svg|gsap|animation|explainer|anatomy/.test(s)) return "web";
  return "";
}

/** 按语言 + 需求文本推导交付形态（无技能上下文时用） */
export function uiTypeFromLang(lang: CodeLanguage, text: string): IntentDecision["ui_type"] {
  // 先做否定消解：「别给我控制台程序，我要网页」不能因为出现「控制台」就判 console。
  // 语言侧已有 stripNegatedWebHints，形态侧此前漏了，实测被考卷 negation 层抓出来。
  const t = stripNegatedWebHints(text);
  if (lang === "cpp") return GUI_RE.test(t) ? "gui" : "console";
  if (lang === "html") {
    if (MOBILE_INTENT_RE.test(t)) return "mobile";
    if (BOARD_INTENT_RE.test(t)) return "dashboard";
    return "web";
  }
  return "";
}

/**
 * WHAT 功能域语义（纯函数，与 Rust local_intent 同套关键词）：
 * 从需求文本推导「用户到底要做什么」，先判域、再推技术栈（WHY→HOW）。
 * 优先级：vision > game > audio > network > data > tool（越靠前语义越具体，首个命中即定域）。
 * 游戏必须排在 network/audio 之前：「贪吃蛇，纯 Win32 API」里的 “api” 曾把游戏误判成网络/爬虫，
 * 结果注入「严禁生成游戏」的功能域锁定，模型当场自相矛盾、拒绝写码；「带音效的小游戏」同理。
 */
export function domainFromText(text: string): IntentDomain {
  const lower = (text || "").toLowerCase();
  const has = (words: string[]) => words.some((k) => lower.includes(k));
  if (has(["人脸", "图像", "识别", "摄像头", "视觉", "opencv", "车牌", "ocr", "文字识别"])) return "vision";
  if (has(["打地鼠", "贪吃蛇", "五子棋", "扫雷", "井字棋", "小游戏", "游戏", "俄罗斯方块", "飞机大战", "跳一跳", "2048"])) return "game";
  if (has(["音乐", "音频", "声音", "语音", "播放器", "录音", "音效", "midi", "唱歌"])) return "audio";
  // 不收录裸 “api”：Win32 API / 系统 API 是本地调用，不是网络需求（真机误判来源）。
  if (has(["爬虫", "抓取", "网络", "请求", "下载", "http", "接口", "网页抓取"])) return "network";
  if (has(["数据", "大屏", "看板", "dashboard", "驾驶舱", "可视化", "报表", "图表", "统计", "可视化看板", "数据可视化"])) return "data";
  if (has(["计算器", "工具", "记事本", "转换器", "二维码", "生成器", "编辑器", "闹钟", "倒计时"])) return "tool";
  return "";
}

/**
 * P3 分维置信度：按判定分支给三个维度各自标定（语言 / WHAT 域 / 交付形态）。
 * 供 Grill-Me 展示「哪一维最弱」，让澄清更有针对性；不改变聚合 confidence（闸门仍用它）。
 * 维度缺失（domain/ui_type 为空）→ 该维给低分，如实反映「不知道做什么」。
 */
export function dimConfs(
  branch: "explicit" | "context" | "brain" | "memory" | "local" | "free-pool",
  domain: IntentDomain,
  ui_type: IntentDecision["ui_type"],
  brainConf = 60,
): Pick<IntentDecision, "language_conf" | "domain_conf" | "ui_type_conf"> {
  const lang = {
    explicit: 95,
    context: 90,
    brain: clampConfidence(brainConf),
    memory: 80,
    local: 60,
    "free-pool": 82,
  }[branch];
  // 域/形态：文本或上下文明确给出 → 高；否则低（如实反映该维不确定）
  const confident = branch === "explicit" || branch === "context";
  const domainConf = domain ? (confident ? 95 : 80) : 30;
  const uiTypeConf = ui_type ? (confident ? 92 : 82) : 40;
  return { language_conf: lang, domain_conf: domainConf, ui_type_conf: uiTypeConf };
}

/**
 * 历史记忆主导语言：memory 偏好里 C++ 类技能占绝对多数（>60% 且 ≥2 条）→ "cpp"。
 * P2 增强：`topics`（最近几轮真实需求）作为「真实对话记忆」一同加权——
 * 不只是「这哥们是个 C++ 程序员」的技能偏好先验，还看最近聊了什么主题。
 * 仅在输入模棱两可时兜底（decideIntent 只在无点名/无锚定/无副脑时用记忆）。
 */
export function memoryDominantLanguage(topics: string[] = []): CodeLanguage | null {
  const mem = useMemoryStore();
  const langOf = (v: string): CodeLanguage | null => {
    const s = (v || "").toLowerCase();
    if (/(c\+\+|cpp|qt|gui|console|控制台|桌面程序|桌面应用)/.test(s)) return "cpp";
    if (/(h5|网页|大屏|mobile|html|前端|web|小游戏|看板)/.test(s)) return "html";
    if (/(python|\.py)/.test(s)) return "python";
    return null;
  };
  const counts: Partial<Record<CodeLanguage, number>> = {};
  for (const p of mem.prefs) {
    const l = langOf(p.value);
    if (l) counts[l] = (counts[l] ?? 0) + 1;
  }
  // P2：真实对话记忆——最近几轮需求主题同样计入加权（与技能偏好同权重）
  for (const t of topics) {
    const l = langOf(t);
    if (l) counts[l] = (counts[l] ?? 0) + 1;
  }
  const entries = Object.entries(counts) as Array<[CodeLanguage, number]>;
  const total = entries.reduce((a, [, n]) => a + n, 0);
  if (total < 2) return null; // 样本不足，不硬套先验
  const top = entries.sort((a, b) => b[1] - a[1])[0];
  return top[1] / total > 0.6 ? top[0] : null;
}

/**
 * 三层叠加决策（纯函数）：
 *   ① 显式语言点名（detectExplicitLanguage）：用户文本明确说了 C++/Python/网页 → 最高优先，
 *      副脑误判 / 上下文残留都不能覆盖「用户点名」（绝不把 C++ 识别成 H5）；
 *   ② 上下文锚定：技能/预览锁定语言，且文本无点名 → 强制锁定（绝不无脑切换）；
 *   ③ 副脑推理：副脑给出语言 → 采用（默认判断源）；
 *   ④ 记忆唤醒：文本模棱两可（无点名）且历史主导语言明确 → 采用；
 *   ⑤ 本地正则兜底：detectExplicitLanguage ?? "cpp"。
 */
export function decideIntent(text: string, ctx: IntentCtx): IntentDecision {
  const explicit = detectExplicitLanguage(text);
  // 槽位检查（P0-5）：只说了「做个网页/来个工具」却没有任何内容对象 → 缺内容槽位，
  // 即使交付形态明确也不能按 90 分硬开工，压到 55 让 Grill-Me 追问「做什么内容」。
  const bare = isBareDeliveryRequest(text);
  // WHAT 功能域语义：文本点名（用户亲口说「做什么」）最可靠，其次副脑判断；都不明则留空。
  // 与语言判定正交——先定域、再据域推导技术栈（WHY→HOW）。
  const domain: IntentDomain =
    domainFromText(text) ||
    ctx.brain?.domain ||
    (ctx.freePool?.domain as IntentDomain) ||
    (ctx.webAi?.domain as IntentDomain) ||
    "";
  // 第一层：上下文锚定（anchor = 手动技能 或 预览代码语言）
  const anchor = ctx.contextLang ?? ctx.previewLang;
  // ① 显式语言点名：优先级最高，副脑误判不能覆盖
  if (explicit) {
    const src: IntentSource = anchor === explicit ? "context" : "local";
    const ui_type = ctx.contextSkill
      ? uiTypeFromSkill(ctx.contextSkill)
      : uiTypeFromLang(explicit, text);
    return {
      language: explicit,
      intent_type: "code",
      ui_type,
      domain,
      source: src,
      brain: ctx.brain,
      // 用户亲口点名语言：零歧义，绝不触发澄清弹窗；
      // 但「裸交付形态」（只说要网页/工具，没说做什么内容）例外——压到 55 触发澄清。
      confidence: bare ? 55 : 90,
      ...dimConfs("explicit", domain, ui_type),
    };
  }
  // ② 上下文锚定：文本无点名 → 强制锁定当前语言
  if (anchor) {
    const ui_type = ctx.contextSkill
      ? uiTypeFromSkill(ctx.contextSkill)
      : uiTypeFromLang(anchor, text);
    return {
      language: anchor,
      intent_type: "code",
      ui_type,
      domain,
      source: "context",
      brain: ctx.brain,
      // 用户已手动锁技能 / 中栏正在预览该语言代码：强信号，不打断
      confidence: 85,
      ...dimConfs("context", domain, ui_type),
    };
  }
  // ③ 真实副脑推理优先；本地副脑结果不能抢占后续真实免费池。
  const brainLang = ctx.brain?.language ?? "";
  if (brainLang && ctx.brain?.source === "brain") {
    const ui_type = ctx.brain?.ui_type ?? uiTypeFromLang(brainLang, text);
    const brainConf = clampConfidence(ctx.brain?.confidence ?? 60);
    return {
      language: brainLang,
      intent_type: "code",
      ui_type,
      domain,
      source: "brain",
      brain: ctx.brain,
      // 副脑置信度透传；副脑没给（老字段）→ 保守按 60，仍可能触发澄清
      confidence: brainConf,
      ...dimConfs("brain", domain, ui_type, brainConf),
    };
  }
  // ③.5 免 Key 免费池兜底（方案①）：副脑未命中语言时，免费池 LLM 静默判断命中 → 采用。
  // 免费池判断是「合理线索但非用户亲口」：给 78（≥70 不触发 Grill-Me），
  // 弱于上下文锚定（85）、强于记忆唤醒（75）——规则没命中 + 免费池命中 → 顺畅不弹窗。
  const freeLang = ctx.freePool?.language ?? "";
  if (freeLang && ctx.freePool?.source === "free-pool") {
    const ui_type = ctx.freePool?.ui_type ?? uiTypeFromLang(freeLang as CodeLanguage, text);
    return {
      language: freeLang as CodeLanguage,
      intent_type: "code",
      ui_type,
      domain,
      source: "free-pool",
      brain: ctx.brain,
      confidence: 78,
      ...dimConfs("free-pool", domain, ui_type),
    };
  }
  // ③.6 网页 AI 兜底：免费池全灭时，用用户已挂载的网页 AI 做真实判断。
  // 只要网页还在，就不该被迫退回本地正则——这是「网关全瘫 ≠ 智能全瘫」的最后一道真实模型。
  const webLang = ctx.webAi?.language ?? "";
  if (webLang) {
    const ui_type = ctx.webAi?.ui_type ?? uiTypeFromLang(webLang as CodeLanguage, text);
    return {
      language: webLang as CodeLanguage,
      intent_type: "code",
      ui_type,
      domain,
      source: "web-ai",
      brain: ctx.brain,
      // 网页 AI 是真实模型，但走的是页面抓取，置信度略低于免 Key 网关的 78
      confidence: 76,
      ...dimConfs("free-pool", domain, ui_type),
    };
  }
  // 真实模型均未命中时，才采用本地副脑结果，并明确标注 brain-local。
  if (brainLang) {
    const ui_type = ctx.brain?.ui_type ?? uiTypeFromLang(brainLang, text);
    const brainConf = clampConfidence(ctx.brain?.confidence ?? 60);
    return {
      language: brainLang,
      intent_type: "code",
      ui_type,
      domain,
      source: "brain-local",
      brain: ctx.brain,
      confidence: brainConf,
      ...dimConfs("brain", domain, ui_type, brainConf),
    };
  }
  // ④ 记忆唤醒（模棱两可 + 历史主导语言）
  if (ctx.memoryLang) {
    const ui_type = uiTypeFromLang(ctx.memoryLang, text);
    return {
      language: ctx.memoryLang,
      intent_type: "code",
      ui_type,
      domain,
      source: "memory",
      brain: ctx.brain,
      // 记忆是合理线索但并非用户本意：给 75，超过 70 门槛但不高，不打断
      confidence: 75,
      ...dimConfs("memory", domain, ui_type),
    };
  }
  // ⑤ 本地正则兜底（无任何信号，纯靠关键词猜）
  const lang = "cpp";
  const ui_type = uiTypeFromLang(lang, text);
  return {
    language: lang,
    intent_type: "code",
    ui_type,
    domain,
    source: "local",
    brain: ctx.brain,
    // 无特征默认猜 C++：故意压在 70 以下，逼出「需求澄清面板」问用户
    confidence: 55,
    ...dimConfs("local", domain, ui_type),
  };
}

/** 置信度钳制到 0-100（防御副脑返回越界值） */
function clampConfidence(v: number): number {
  if (!Number.isFinite(v)) return 55;
  return Math.max(0, Math.min(100, Math.round(v)));
}

/**
 * 终极意图理解引擎 · 澄清闸门（Grill-Me 触发条件）：
 * 代码类意图且（置信度 <70 或技术栈判定不了）→ 应弹「需求澄清面板」，AI 主动问而不是赌。
 * 纯函数便于单测；agent.ts 的两处流水线入口（onUserPrompt / routeAndSend）共用同一闸门。
 */
export function shouldClarifyIntent(
  intent: Pick<IntentDecision, "intent_type" | "language" | "confidence"> | null,
  /** 触发阈值：默认 70；由澄清历史反馈校准后可从 60~80 浮动 */
  threshold = 70,
): boolean {
  if (!intent) return false;
  return intent.intent_type === "code" && (intent.confidence < threshold || !intent.language);
}

// ---------- 意图自动路由（Intent Routing）：小白说大白话，平台自己挑引擎 ----------
/** 路由结论：h5 = 视觉/网页优先；cpp = 原生代码；conflict = 两类词同时命中（视觉优先） */
export type TechIntent = "h5" | "cpp" | "conflict";

export interface TechIntentResult {
  /** null = 两类倾向词都没命中，交回原来的加权技能匹配 */
  intent: TechIntent | null;
  /** 命中的倾向词（日志里告诉用户「因为你说要 XX」） */
  words: string[];
}

interface IntentWordRule {
  word: string;
  re: RegExp;
}

/** H5 交付意图词：仅保留"明确说要网页/H5/看板交付"的词。视觉词（好看/炫酷/3D/动画/渐变/霓虹）已移除——它们不决定交付形态。 */
// H5 交付意图词（仅保留"明确说要网页/H5/看板交付"的词，视觉词已移除）：
//   ✅ 网页 / H5 / 看板 / 大屏 / 可视化 / 小游戏 / App —— 明确交付形态
//   ❌ 3D / 好看 / 炫酷 / 动画 / 渐变 / 霓虹 —— 视觉特征词，不决定交付形态
// 修复：用户说"3D迷宫游戏"被误判成 h5 → 被硬锁到 bigdata_dashboard 深色数据大屏。
// 3D 可以是 H5 WebGL，可以是 C++ Qt6 3D，也可以是 Python pygame —— 它不决定交付形态。
const H5_INTENT_RULES: IntentWordRule[] = [
  { word: "大屏", re: /大屏/ },
  { word: "看板", re: /看板|驾驶舱|指挥中心/ },
  { word: "可视化", re: /可视化/ },
  { word: "小游戏", re: /小游戏/ },
  { word: "网页", re: /网页/ },
  { word: "H5", re: /h\s*5/i },
  { word: "App", re: /(?<![a-z])app(?![a-z])/i },
];

/** C++ / 原生倾向词：命中即认为用户明确要原生实现（只保留原生交付特征，视觉词不在此列） */
const CPP_INTENT_RULES: IntentWordRule[] = [
  { word: "C++", re: /c\+\+/i },
  { word: "cpp", re: /(?<![a-z])cpp(?![a-z])/i },
  { word: "console", re: /\bconsole\b/i },
  { word: "原生", re: /原生/ },
  { word: "控制台", re: /控制台/ },
  { word: "黑框", re: /黑框/ },
  { word: "Win32", re: /win\s*32/i },
];

/**
 * 技术栈意图识别：只做关键词判定，不调用大模型（发送前必须零延迟）。
 * 严格分层「语言词 > 视觉词 > 兜底」：
 *   ① 点名 C++ → 锁定原生，「大屏/网页」仅作为视觉约束留在需求文本里；
 *   ② 点名 Python → 不抢 H5、也不判 C++，交回加权技能匹配（python 技能）；
 *   ③ 原生倾向词（控制台/黑框/console/原生/Win32）→ 原生；
 *   ④ 只有完全没提原生语言时，网页/H5/大屏等视觉词才走 H5 引擎。
 */
export function detectTechIntent(text: string): TechIntentResult {
  const t = stripNegatedWebHints(resolveNegatedLanguage(resolveContrast(text).text.trim()));
  if (!t) return { intent: null, words: [] };
  const hit = (rules: IntentWordRule[]) =>
    rules.filter((r) => r.re.test(t)).map((r) => r.word);
  const h5 = hit(H5_INTENT_RULES);
  const cpp = hit(CPP_INTENT_RULES);
  if (CPP_NAME_RE.test(t)) return { intent: "cpp", words: [...cpp, ...h5] };
  if (PY_NAME_RE.test(t)) return { intent: null, words: [...cpp, ...h5] };
  if (cpp.length) return { intent: "cpp", words: [...cpp, ...h5] };
  if (h5.length) return { intent: "h5", words: h5 };
  return { intent: null, words: [] };
}
