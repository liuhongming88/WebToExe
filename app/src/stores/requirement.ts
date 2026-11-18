// 需求理解（像人一样先听懂再动手）：
//   自然语言需求 → 结构化（目标 / 交付形态 / 语言 / GUI / 依赖 / 网络）
//   → 能力探测（Qt / OpenCV / FFmpeg / 重型系统依赖）
//   → 三态决策（可用 / 可降级 / 阻断）
//   → 注入 Prompt 环境契约，并把编译报错归因回依赖清单。
//
// 这里只做「理解与决策」，不阻断发送：卡片是提示，Prompt 才是实际约束。
import { defineStore } from "pinia";
import { api, type ExtEnvInfo, type IntentResult } from "../api/invoke";
import { useSkillsStore, detectCodeLanguage, type CodeLanguage } from "./skills";
import { useMemoryStore } from "./memory";
import { usePreviewStore } from "./preview";
import { buildTaskSpec, toPromptBlock, type TaskSpec } from "./taskspec";

/** 能力三态：available = 直接可用；pending = 等待用户决定部署还是降级；degradable = 已同意降级；blocked = 环境阻断 */
export type CapState = "available" | "pending" | "degradable" | "blocked";

export interface CapCheck {
  id: string;
  name: string;
  state: CapState;
  /** 探测结果（为什么可用 / 为什么不可用） */
  detail: string;
  /** 平台将采用的做法（可用路径 / 降级方案 / 阻断提示） */
  plan: string;
  /** 降级时是否硬性禁止引用该依赖（默认 true；可先尝试、失败再降级的设 false） */
  forbid?: boolean;
}

export interface RequirementSpec {
  goal: string;
  language: CodeLanguage;
  deliverable: string;
  gui: boolean;
  deps: string[];
  checks: CapCheck[];
  /** 编译期归因出来的补充说明（缺头文件 / 已配置但仍失败等） */
  notes: string[];
  feasibility: CapState;
}

export interface BuildDepNote {
  /** 是否有新信息（新依赖 / 新备注 / 状态变化），有则下一轮 Prompt 需要更新 */
  touched: boolean;
  /** 命中的依赖里是否包含已配置环境 */
  configured: boolean;
  /** 是否触发了降级 */
  degraded: boolean;
  names: string[];
}

interface EnvState {
  qt: boolean;
  opencv: boolean;
  ffmpeg: boolean;
  whisper: boolean;
  qtRoot: string;
  opencvRoot: string;
  ffmpegRoot: string;
}

/** 需要用户决定「部署 or 降级」的重型依赖（前端弹窗用） */
export interface DeployAsk {
  /** 依赖 id（opencv / ffmpeg / whisper） */
  id: string;
  /** 展示名（OpenCV 图像处理库 …） */
  name: string;
  /** install_missing_env 的 libName（opencv / ffmpeg / whisper.cpp） */
  libName: string;
  /** 预估大小（MB），未知省略 */
  sizeMB?: number;
}

/** 降级 Prompt 话术：只有用户明确拒绝部署时才允许出现 */
export const DEGRADE_RULE =
  "用户当前环境缺少该库且拒绝部署。请写出 UI 完整、但用占位逻辑模拟该库功能的代码，并在界面标明[演示模式]。";

const DEP_META: Record<string, { name: string; kind: "env" | "heavy" }> = {
  qt: { name: "Qt6 桌面框架", kind: "env" },
  opencv: { name: "OpenCV 图像处理库", kind: "env" },
  ffmpeg: { name: "FFmpeg 音视频库", kind: "env" },
  wasapi: { name: "WASAPI 系统音频捕获（COM 接口）", kind: "heavy" },
  whisper: { name: "Whisper 语音识别模型", kind: "heavy" },
};

const HTML_RE =
  /\b(html|css|javascript?|typescript)\b|\b(h5|前端|网页|web\s*app|webapp|web\s*game|小游戏|手机游戏|安卓|apk|webview|canvas|画布|3d|特效|打地鼠)\b/i;
/**
 * 语言名（第一优先级）：「用 C++ 写个带大屏 UI 的程序」必须锁定 cpp17，
 * 「大屏 / 网页 / 好看」只能作为视觉约束注入 Prompt，绝不允许把 C++ 改道 H5。
 */
const CPP_NAME_RE = /c\+\+|(?<![a-z])cpp(?![a-z])|win\s*32/i;
/** Python 语言名：与 C++ 同级，同样优先于任何视觉词 */
const PY_NAME_RE = /\bpython\b|\.py\b|pyinstaller/i;
/** 原生倾向词（第二优先级）：没点名语言时，控制台 / 黑框 / console 仍视为原生交付 */
const NATIVE_HINT_RE = /控制台|\bconsole\b|黑框|原生/i;
/** 明确要求网页/移动端交付的词（第三优先级：只在完全没提 C++/Python 时生效） */
const WEB_HARD_RE =
  /(?<![a-z])h5(?![a-z])|网页|web\s*app|webapp|前端|小游戏|安卓|apk|webview|打地鼠|数据大屏|可视化|看板|dashboard/i;

/**
 * 文本里的显式语言（null = 没点名）。
 * 严格按「语言词 > 视觉词 > 兜底」分层：
 *   ① C++ / Python 语言名（用户亲口点名，最高优先）
 *   ② 原生倾向词（控制台 / 黑框 / console）—— 仅在没点名 Python 时生效
 *   ③ 网页 / H5 / 大屏等视觉词（只有完全没提原生语言时才走 H5 引擎）
 */
export function detectExplicitLanguage(text: string): CodeLanguage | null {
  if (CPP_NAME_RE.test(text)) return "cpp";
  if (PY_NAME_RE.test(text)) return "python";
  if (NATIVE_HINT_RE.test(text)) return "cpp";
  if (WEB_HARD_RE.test(text) || HTML_RE.test(text)) return "html";
  return null;
}
/** UI 形态词（含「大屏 UI」这类只有 UI 没有「窗口/界面」的写法） */
const GUI_RE = /(窗口|界面|按钮|gui|可视化|窗体|对话框|桌面程序|桌面应用|大屏|看板|仪表盘|面板|(?<![a-z])ui(?![a-z]))/i;
const NET_RE = /(联网|网络请求|http|https|下载|爬虫|socket|websocket|请求接口|接口调用|api\s*调用)/i;

/** 依赖探测规则（顺序稳定，便于卡片展示） */
const DEP_RULES: Array<{ id: string; re: RegExp }> = [
  { id: "qt", re: /(qt6?|qt\s*quick|qwidget|qapplication|qml)/i },
  { id: "opencv", re: /(opencv|cv::|图像识别|人脸识别|视觉识别|车牌识别)/i },
  {
    id: "ffmpeg",
    re: /(ffmpeg|libavcodec|libavformat|libavutil|libswscale|视频转码|音视频转码|视频抽帧|录像转码)/i,
  },
  {
    id: "wasapi",
    re: /(wasapi|mmdeviceapi|audioclient|音频捕获|音频采集|采集系统声音|系统音频|声卡|录音|麦克风|loopback)/i,
  },
  { id: "whisper", re: /(whisper|语音识别|语音转文字|语音转写|转写文字)/i },
];

/** 当前语言：手动锁定技能时尊重用户选择；自动模式按「语言词 > 视觉词 > 兜底」嗅探 */
export function detectRequirementLanguage(text: string, locked?: CodeLanguage): CodeLanguage {
  if (locked) return locked;
  // ① 语言词优先：点名 C++/Python 就锁定该语言，绝不被大屏/网页等视觉词覆盖
  if (CPP_NAME_RE.test(text)) return "cpp";
  if (PY_NAME_RE.test(text)) return "python";
  // ② 原生倾向词：没点名 Python 时，控制台/黑框/console 仍判原生
  if (NATIVE_HINT_RE.test(text)) return "cpp";
  // ③ 视觉词兜底：只有完全没提 C++/Python 才允许走 H5
  if (WEB_HARD_RE.test(text) || HTML_RE.test(text)) return "html";
  return "cpp";
}

// ============================================================================
// 三层叠加认知架构 · 意图路由（Intent Router）
//   第一层 上下文锚定（Context）：技能挂载 / 预览代码强制锁定语言
//   第二层 历史记忆唤醒（Memory）：历史 C++ 占绝对多数时，模棱两可词优先 C++
//   第三层 副脑推理（Brain · 核心）：判断权交给副脑，强制 JSON；不可用回退本地正则
// ============================================================================

/** 意图来源（前端日志 / 卡片展示用） */
export type IntentSource = "context" | "brain" | "brain-local" | "memory" | "local" | "free-pool";

/**
 * WHAT 功能域语义（终极意图理解引擎 · 骨架）：
 * 副脑/本地先判「用户到底要做什么」，再据域推导技术栈（WHY→HOW）。
 * "" = 无法确定（交回语言兜底，不硬判域）。
 */
export type IntentDomain = "game" | "tool" | "data" | "network" | "vision" | "audio" | "";

export interface IntentDecision {
  /** 最终语言（code 意图才有意义） */
  language: CodeLanguage;
  /** 意图类型：所有需求一律进入开发流水线（保留 analyze 供能力探测复用） */
  intent_type: "code" | "analyze";
  /** 交付形态细分：console / gui / web / mobile / dashboard / "" */
  ui_type: "console" | "gui" | "web" | "mobile" | "dashboard" | "";
  /** WHAT 功能域语义（先判「做什么」，再推「怎么做」） */
  domain: IntentDomain;
  /** 判定来源 */
  source: IntentSource;
  /** 副脑原始结果（source=brain 时存在，便于卡片展示「副脑判断」） */
  brain: IntentResult | null;
  /**
   * 置信度 0-100（终极意图理解引擎）：
   * - <70 视为「瞎猜」，触发需求澄清面板（Grill-Me），AI 主动问而不是赌。
   * - 显式点名 90 / 上下文锚定 85 / 记忆唤醒 75 / 副脑透传 / 本地兜底 55（故意低于 70）。
   */
  confidence: number;
  /** P3 分维置信度：语言维度 0-100（独立校准，Grill-Me 展示哪一维最弱） */
  language_conf: number;
  /** P3 分维置信度：WHAT 功能域维度 0-100 */
  domain_conf: number;
  /** P3 分维置信度：交付形态维度 0-100 */
  ui_type_conf: number;
}

/** 三层决策的上下文输入（由 store 组装，纯函数只做组合逻辑，便于单测） */
export interface IntentCtx {
  /** 第一层：当前挂载技能对应的语言（manual 模式） */
  contextLang: CodeLanguage | null;
  /** 第一层：当前挂载技能名（决定 ui_type 细分） */
  contextSkill?: string;
  /** 第一层：中间终端当前预览代码的语言（auto 模式强信号） */
  previewLang: CodeLanguage | null;
  /** 第二层：历史记忆主导语言（C++ 占绝对多数时非空） */
  memoryLang: CodeLanguage | null;
  /** 第三层：副脑返回的意图结果（null = 副脑不可用/未调用） */
  brain: IntentResult | null;
  /** ③.5 层：免 Key 免费池兜底结果（方案①：副脑未命中语言时免费池静默判断；null = 未调用/失败） */
  freePool?: IntentResult | null;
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
  if (lang === "cpp") return GUI_RE.test(text) ? "gui" : "console";
  if (lang === "html") {
    if (MOBILE_INTENT_RE.test(text)) return "mobile";
    if (BOARD_INTENT_RE.test(text)) return "dashboard";
    return "web";
  }
  return "";
}

/**
 * WHAT 功能域语义（纯函数，与 Rust local_intent 同套关键词）：
 * 从需求文本推导「用户到底要做什么」，先判域、再推技术栈（WHY→HOW）。
 * 优先级：vision > network > audio > game > data > tool（越靠前语义越具体，首个命中即定域）。
 */
export function domainFromText(text: string): IntentDomain {
  const lower = (text || "").toLowerCase();
  const has = (words: string[]) => words.some((k) => lower.includes(k));
  if (has(["人脸", "图像", "识别", "摄像头", "视觉", "opencv", "车牌", "ocr", "文字识别"])) return "vision";
  if (has(["爬虫", "抓取", "网络", "请求", "下载", "http", "api", "接口", "网页抓取"])) return "network";
  if (has(["音乐", "音频", "声音", "语音", "播放器", "录音", "音效", "midi", "唱歌"])) return "audio";
  if (has(["打地鼠", "贪吃蛇", "五子棋", "扫雷", "井字棋", "小游戏", "游戏", "俄罗斯方块", "飞机大战", "跳一跳", "2048"])) return "game";
  if (has(["数据", "大屏", "看板", "dashboard", "驾驶舱", "可视化", "报表", "图表", "统计", "可视化看板", "数据可视化"])) return "data";
  if (has(["计算器", "工具", "记事本", "转换器", "二维码", "生成器", "编辑器", "闹钟", "倒计时"])) return "tool";
  return "";
}

/**
 * P3 分维置信度：按判定分支给三个维度各自标定（语言 / WHAT 域 / 交付形态）。
 * 供 Grill-Me 展示「哪一维最弱」，让澄清更有针对性；不改变聚合 confidence（闸门仍用它）。
 * 维度缺失（domain/ui_type 为空）→ 该维给低分，如实反映「不知道做什么」。
 */
function dimConfs(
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
  // WHAT 功能域语义：文本点名（用户亲口说「做什么」）最可靠，其次副脑判断；都不明则留空。
  // 与语言判定正交——先定域、再据域推导技术栈（WHY→HOW）。
  const domain: IntentDomain =
    domainFromText(text) || ctx.brain?.domain || (ctx.freePool?.domain as IntentDomain) || "";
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
      // 用户亲口点名语言：零歧义，绝不触发澄清弹窗
      confidence: 90,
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
  // ③ 副脑推理（副脑返回了语言 → 采用）
  const brainLang = ctx.brain?.language ?? "";
  if (brainLang) {
    const ui_type = ctx.brain?.ui_type ?? uiTypeFromLang(brainLang, text);
    const brainConf = clampConfidence(ctx.brain?.confidence ?? 60);
    return {
      language: brainLang,
      intent_type: "code",
      ui_type,
      domain,
      source: ctx.brain?.source === "brain" ? "brain" : "brain-local",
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
  if (freeLang) {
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
): boolean {
  if (!intent) return false;
  return intent.intent_type === "code" && (intent.confidence < 70 || !intent.language);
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

/** H5 / 美化倾向词：命中即认为用户更在意「好看」，应当走网页渲染而不是原生重绘 */
const H5_INTENT_RULES: IntentWordRule[] = [
  { word: "好看", re: /好看/ },
  { word: "漂亮", re: /漂亮/ },
  { word: "炫酷", re: /炫酷/ },
  { word: "3D", re: /3\s*d/i },
  { word: "大屏", re: /大屏/ },
  { word: "动画", re: /动画/ },
  { word: "小游戏", re: /小游戏/ },
  { word: "网页", re: /网页/ },
  { word: "App", re: /(?<![a-z])app(?![a-z])/i },
  { word: "渐变", re: /渐变/ },
  { word: "霓虹", re: /霓虹/ },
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
  const t = text.trim();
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

// ---------- 前置意图路由 v2：明确区分「桌面大屏」与「移动端 H5」----------
// 需求必须在「落盘前」定好技能与产物目标，绝不能等抓取到代码后才事后切换
// （事后 content 嗅探会把大屏 HTML 误判成 mobile_web → 错误打包成安卓 APK）。

/** 桌面网页大屏 / 看板 / Dashboard / 可视化 / H5 意图词：命中即强制走桌面 Web 套壳（web_exe → .exe） */
export const BOARD_INTENT_RE =
  /(数据大屏|可视化大屏|监控大屏|大屏|数据可视化|可视化看板|数据看板|看板|驾驶舱|指挥中心|报表看板|dashboard|bi\s*看板|网页|h5|可视化)/i;

/** 明确移动端意图词：只有命中才允许 html_apk 打包成安卓 APK */
export const MOBILE_INTENT_RE =
  /(手机|安卓|android|apk|手机端|移动端|(?<![a-z])app(?![a-z]))/i;

/** 分析/检查现有项目代码的意图词（命中后：自动注入本地项目源码 + 纯文本回复按分析结果处理、不编译） */
export const ANALYZE_INTENT_RE =
  /((项目|代码|源码|工程|仓库|repo)(怎么样|如何|情况|状态|结构|概览|介绍|好不好|健康)|code\s*review|代码(评审|审查|走查|体检))|(分析|检查|评估|审阅|看下|看看|看一下|了解|熟悉)(一下|下|看)?(当前|这个|我的)?(项目|代码|源码|工程|仓库|repo)?/i;

/**
 * 是否「分析/检查现有代码」意图。
 * 关键：与「写/做 XX」构建意图区分——「帮我分析下这个项目」是分析；
 * 「写个代码分析工具」是构建（以写/做/实现等构建动词开头的请求绝不判为分析）。
 */
export function isAnalyzeIntent(text: string): boolean {
  const t = String(text || "").trim();
  if (!t) return false;
  // 明确以构建动词开头的请求（写/做/实现/开发/制作/构建/生成/创建/搭/搞）→ 构建意图，排除
  if (/^(帮我|请|麻烦|我想|我要|求|现在|马上|立刻|先)?\s*(写|做|实现|开发|制作|构建|生成|创建|搭|搞)/i.test(t))
    return false;
  return ANALYZE_INTENT_RE.test(t);
}

// ---------- 纯聊天（CHAT_ONLY）判定：大段纯文本绝不触发工具链 ----------

/** 启用 CHAT_ONLY 判定的最小字数（去空白后）：短指令一律按原流程走 */
export const CHAT_ONLY_MIN_CHARS = 100;

/**
 * 命令式执行短语：「请/帮我 + 动词」。
 * 只收录明确的命令式搭配，避免技术文章里顺带出现的「生成」「执行」被误判成任务。
 */
const EXEC_PHRASE_RE =
  /(帮我|请|麻烦|给我|替我|我要|我想|需要你|现在|立刻|马上|直接)\s*(写|做|实现|开发|制作|构建|生成|创建|搭建|搭|搞|运行|执行|编译|打包|修复|修改|优化|重构|部署|安装|跑)/;

/** 「动词 + 交付物」：如「生成一个贪吃蛇游戏」「写个工具」 */
const EXEC_OBJECT_RE =
  /(写|做|实现|开发|制作|构建|生成|创建|搭建|运行|编译|打包|修复|修改|优化|重构|部署|安装)(一个|个|一下|下|一份|一套|整套|完整|新的)?\s*[A-Za-z0-9_\u4e00-\u9fa5]{0,12}(程序|软件|工具|游戏|脚本|页面|网站|应用|项目|exe|代码|功能|模块|界面|窗口|接口|api)/i;

/** 长文只在「开头窗口」里找执行信号（刘总实测：粘贴的技术讨论末尾出现「实现 XX 工具」被当成任务） */
const CHAT_ONLY_HEAD_CHARS = 400;

/** 「需要/想要 + 交付物」：用户写「我需要一个库存管理系统」这类需求不能当讨论放走 */
const NEED_DELIVERABLE_RE =
  /(需要|想要|希望|要求)[^。；\n]{0,24}(系统|软件|工具|游戏|脚本|页面|网站|应用|项目|exe|程序|模块|界面|接口|api)/i;

/**
 * 是否「纯聊天」意图（CHAT_ONLY）。
 *
 * 判定规则（刘总反馈：粘贴技术分析文本竟触发 [BUILD]）：
 * - 只拦大段纯文本（去空白后 > 100 字），短指令不受影响；
 * - 出现代码块 → 仍是执行任务；
 * - 执行信号只看**开头 400 字**：真正的需求/指令都写在开头，长文后半段出现的
 *   「实现 XX 工具」「改造校验逻辑」属于讨论正文，不能据此判成生成任务；
 * - 其余（技术说明、架构讨论、长段提问）判定为纯聊天：只回复对话，
 *   严禁进入 toolLoop、严禁写盘、严禁调用编译器。
 */
export function isChatOnlyIntent(text: string): boolean {
  const t = String(text || "").trim();
  if (!t) return false;
  // 铁律：输入包含本地代码/页面文件绝对路径 → 绝对不是纯聊天，直接放行
  if (LOCAL_SOURCE_FILE_RE.test(t)) return false;
  const chars = t.replace(/\s+/g, "").length;
  if (chars <= CHAT_ONLY_MIN_CHARS) return false;
  if (/```/.test(t)) return false;
  const head = t.slice(0, CHAT_ONLY_HEAD_CHARS);
  // 强代码信号（动词 + 交付物）一旦命中，绝不当成聊天放走：
  // 「用 HTML 写一个…大屏，直接给完整代码」这类长需求也必须在开头被认出来。
  if (CODE_REQUEST_RE.test(head)) return false;
  if (EXEC_PHRASE_RE.test(head) || EXEC_OBJECT_RE.test(head) || NEED_DELIVERABLE_RE.test(head))
    return false;
  return true;
}

/** 开发者终端统一意图：默认 CHAT，只有明确执行信号才允许进入写盘或构建链路。 */
export type UserIntent = "CHAT" | "ANALYZE" | "CREATE" | "MODIFY" | "BUILD";

const CREATE_PREFIX_RE =
  /^(帮我|请|麻烦|给我|替我|我要|我想|需要你|现在|立刻|马上|直接|先)?\s*(写|做|实现|开发|制作|生成|创建|搭建|搭|搞)(一个|个|一下|下|一份|一套|整套|完整|新的)?/i;
const CREATE_BUILD_OBJECT_RE =
  /^(帮我|请|麻烦|给我|替我|我要|我想|需要你)?\s*构建(一个|个|一份|一套|整套|完整|新的)/i;
const MODIFY_PREFIX_RE =
  /^(帮我|请|麻烦|给我|替我|我要|我想|需要你|现在|立刻|马上|直接|先)?\s*(再|继续|接着)?\s*(修复|修改|优化|重构|调整|新增|添加|完善|更新|改造|改一下|改下)/i;
const MODIFY_OBJECT_RE = /^(把|将).{0,40}(修复|修改|优化|重构|调整|新增|添加|完善|更新|改造|改成|改为)/i;
/**
 * 样式微调（用户口语最常见的改 UI 方式）：
 *   「给这个按钮加个圆角」「把标题字号调大一点」「配色换成深色」
 * 这类句子没有「修复/优化」这种大词，旧规则会整句判成 CHAT 而不干活
 * （intent-matrix 基线实测：expected MODIFY, got CHAT）。
 * 约束：必须同时出现「改动动词 + 样式属性」，单纯评论颜色好不好看不算。
 */
const UI_STYLE_TWEAK_RE =
  /((加|改成|改为|换成|换为|调成|调整|修改|去掉|去除|移除|删掉|放大|缩小|变)[^。！？\n]{0,10}(圆角|边框|阴影|配色|颜色|字号|字体|间距|边距|宽度|高度|图标|文案|标题|主题|深色|浅色|暗色|背景|布局|对齐|居中|透明))|((圆角|边框|阴影|配色|颜色|字号|字体|间距|边距|图标|文案|标题|主题|背景|布局|对齐|透明)[^。！？\n]{0,10}(调大|调小|改大|改小|加大|减小|换掉|去掉|换成|改成))/i;
const BUILD_PREFIX_RE =
  /^(帮我|请|麻烦|给我|替我|我要|我想|需要你|现在|立刻|马上|直接|先)?\s*(重新|再次|再|继续)?\s*(编译|构建|打包)(一下|下)?/i;
const BUILD_OBJECT_RE =
  /^(把|将)(当前|这个|已有|现有)?(项目|工程|代码|源码|程序|应用)?(重新|再次|再)?(编译|构建|打包)(一下|下)?/i;

/**
 * 本地文件绝对路径硬信号（Windows 风格）：
 * 匹配 D:\...\*.html / C:\path\to\main.cpp / E:/project/test.py 等。
 * 后缀覆盖所有常见代码/页面文件：html/htm/css/js/jsx/ts/tsx/vue/svelte/c/cpp/h/hpp/py/java/rs/go/json/yaml/yml/xml/txt
 * 路径允许含空格、中文（用 [^\/\\:\*\?\"<>\|\r\n]+ 匹配任意合法路径段）。
 * 命中此正则 = 100% 执行任务，绝对禁止判为 CHAT。
 */
export const LOCAL_SOURCE_FILE_RE =
  /[A-Za-z]:[\\\/](?:[^\/\\:\*\?"<>\|\r\n]+[\\\/])*[^\/\\:\*\?"<>\|\r\n]+\.(html?|css|jsx?|tsx?|vue|svelte|c|cpp|h|hpp|py|java|rs|go|json|ya?ml|xml|txt)/i;

/**
 * 强代码需求信号（修复「用 HTML 写一个…大屏」被判成纯聊天）。
 *
 * 中文需求常把技术名词放在动词前（「用 HTML 写一个…大屏，直接给完整代码」），
 * 句首前缀正则匹配不到任何构建动词，于是整条需求掉进 CHAT 只回话。
 * 这里改为「构建动词 + 20 字内出现交付物/技术名词」：既能抓住这类句式，
 * 又不会把技术讨论里孤立的「代码」「生成」当成任务（长文讨论另有 isChatOnlyIntent 拦截）。
 */
const CODE_REQUEST_RE =
  /(写|做|实现|开发|制作|生成|创建|搭建|输出|给我|提供|来|整|搞)[^。；\n]{0,20}(代码|源码|html|css|javascript|js|页面|网页|大屏|看板|图表|折线图|柱状图|可视化|组件|程序|脚本|工具|游戏|应用|app|api|界面|窗口|模块)/i;

/**
 * 统一意图分类（同步、确定性、可单测）：
 * 1. 创建 / 修改优先于构建，避免「写代码并编译」被截成只编译旧项目；
 * 2. 显式构建指令优先于长文本聊天判定；
 * 3. 分析优先于强代码信号：确保「分析一下这段代码」不会变成生成任务；
 * 4. 强代码信号（动词 + 交付物）一律 CREATE，绝不掉进纯聊天分支；
 * 5. 没有明确执行信号时一律 CHAT，绝不靠猜测触发工具链。
 */
export function classifyUserIntent(text: string): UserIntent {
  const t = String(text || "").trim();
  if (!t) return "CHAT";
  // 铁律·最高优先级：输入包含本地代码/页面文件绝对路径 → 强制 BUILD
  // （用户给了 D:\...\dashboard.html + 编译/打包，100% 是执行任务，绝对禁止判为 CHAT）
  if (LOCAL_SOURCE_FILE_RE.test(t)) return "BUILD";
  if (CREATE_PREFIX_RE.test(t) || CREATE_BUILD_OBJECT_RE.test(t)) return "CREATE";
  if (MODIFY_PREFIX_RE.test(t) || MODIFY_OBJECT_RE.test(t) || UI_STYLE_TWEAK_RE.test(t))
    return "MODIFY";
  if (BUILD_PREFIX_RE.test(t) || BUILD_OBJECT_RE.test(t)) return "BUILD";
  if (isAnalyzeIntent(t)) return "ANALYZE";
  if (CODE_REQUEST_RE.test(t)) return "CREATE";
  return "CHAT";
}

/** 纯寒暄 / 致谢 / 身份询问：短句也应当只回话，不进开发流水线 */
const GREETING_RE =
  /^(你好|您好|hi|hello|在吗|在不在|谢谢|多谢|辛苦了|早上好|晚上好|你是谁|你能做什么)[!！?？。.~\s]*$/i;

/**
 * 三模式共享的「纯聊天回合」判定。
 *
 * 为什么不直接用 `classifyUserIntent(...) === "CHAT"`：
 * 专业 / 儿童模式的用户习惯只打一个名词（如「贪吃蛇」）就要求出码，
 * 这类极短输入交给既有网页流水线仍然是对的。因此只有两类才判定为纯聊天：
 *   ① 长段纯文本且没有执行信号（`isChatOnlyIntent`，粘贴技术分析文本的典型场景）；
 *   ② 明确的寒暄 / 致谢 / 身份询问。
 * 其余 CHAT 结果保持原流水线，避免把「只打名词」误伤成聊天。
 */
export function isPureChatTurn(text: string): boolean {
  const t = String(text || "").trim();
  if (!t) return false;
  // 长文且「开头 400 字」没有任何执行信号 → 讨论/说明文本。
  // 不再要求 classifyUserIntent 返回 CHAT：粘贴的技术讨论后半段常出现「实现 XX 工具」，
  // 会被判成 CREATE，从而误触发代码流水线（刘总实测：发给网页 AI 的讨论被生成成代码）。
  if (isChatOnlyIntent(t)) return true;
  if (classifyUserIntent(t) !== "CHAT") return false;
  return GREETING_RE.test(t);
}

/* ---------------- 复杂任务拆解 ---------------- */

/** 行首枚举：1. / 1、/ 1) / （1）/ ① / - / * / • */
const ENUM_LINE_RE = /^\s*(?:\d{1,2}[.、)）]|[(（]\d{1,2}[)）]|[①②③④⑤⑥⑦⑧⑨⑩]|[-*•·])\s*(.+)$/;

/**
 * 把复杂需求拆成可逐步执行的子任务（不调模型，纯规则，稳定可测）。
 *
 * 只认**显式枚举**，不猜语义：
 *   ① 多行枚举列表（1. / 一、/ ① / - 开头）；
 *   ② 单行分号枚举（「支持 A；支持 B；支持 C」，至少 3 段且每段足够长）。
 * 拿不准时返回空数组 —— 宁可整段交给模型，也不要把一句话切碎成假的待办。
 */
export function decomposeRequirement(text: string, max = 6): string[] {
  const src = String(text || "");
  let items: string[] = [];

  for (const line of src.split(/\r?\n/)) {
    const m = line.match(ENUM_LINE_RE);
    if (m) items.push(m[1]);
  }

  if (items.length < 2) {
    const parts = src
      .split(/[；;]/)
      .map((s) => s.trim())
      .filter(Boolean);
    // 分号兜底要求 3 段以上：两段分号往往只是一句正常的话，不是任务清单
    if (parts.length >= 3) items = parts;
  }

  const cleaned = [...new Set(items.map((s) => s.replace(/[。.；;，,\s]+$/, "").trim()))]
    .filter((s) => s.length >= 4 && s.length <= 120);
  return cleaned.length >= 2 ? cleaned.slice(0, max) : [];
}

export interface WebTargetPick {
  target: string;
  /** 给用户看的 [Router] 提示文案 */
  msg: string;
  /** 命中的意图词 */
  words: string[];
}

/**
 * 网页类需求的产物目标解析（发送前，零延迟）：
 * - 明确移动端（手机/安卓/App/apk）→ mobile_web（html_apk → 安卓 APK）；
 * - 桌面大屏/看板/可视化/H5 → bigdata_dashboard（web_exe → Windows 桌面 .exe），
 *   大屏需求绝不静默落回移动端技能，防止「抓到大屏却打包成 APK」；
 * - 未命中（通用视觉需求）→ 由调用方按「桌面优先」兜底。
 */
export function resolveWebTarget(requirement: string, available: string[]): WebTargetPick | null {
  const has = (n: string) => available.includes(n);
  const mobile = requirement.match(MOBILE_INTENT_RE);
  const board = requirement.match(BOARD_INTENT_RE);
  if (mobile && has("mobile_web")) {
    return {
      target: "mobile_web",
      msg: "[Router] 检测到移动端需求，已为您切换至 H5 移动端打包引擎（安卓 APK）。",
      words: [mobile[0]],
    };
  }
  if (board && has("bigdata_dashboard")) {
    return {
      target: "bigdata_dashboard",
      msg: "[Router] 检测到网页大屏需求，已自动为您切换至桌面端 Web 套壳编译引擎。",
      words: [board[0]],
    };
  }
  if (board && has("mobile_web")) {
    return {
      target: "mobile_web",
      msg: "[Router] 检测到网页大屏需求，但本机未安装「大数据大屏」桌面技能，暂用移动端 H5 技能（产物为 APK，建议安装大屏技能）。",
      words: [board[0]],
    };
  }
  return null;
}

/** 从需求文本探测依赖 id（去重） */
export function detectRequirementDeps(text: string): string[] {
  const out: string[] = [];
  for (const rule of DEP_RULES) {
    if (rule.re.test(text) && !out.includes(rule.id)) out.push(rule.id);
  }
  return out;
}

/** 交付形态（给用户看的通俗说法）；skill 用于区分「桌面大屏」与「通用 H5」 */
export function deliverableOf(language: CodeLanguage, gui: boolean, skill = ""): string {
  if (language === "html") {
    // 桌面大屏 / 看板技能 → 明确是 Windows 桌面 Web 应用（.exe），不再含含糊糊说成「手机 APK / 桌面 Web」
    if (/bigdata|dashboard/i.test(skill)) return "Windows 桌面 Web 大屏应用（.exe）";
    if (/css|svg|gsap|animation|explainer|anatomy/i.test(skill))
      return "Windows 桌面 Web 动画演示（.exe）";
    return "单文件 H5（手机 APK / Windows 桌面 Web 应用）";
  }
  if (language === "python") return "Windows 可执行程序（PyInstaller 打包 .exe）";
  return gui ? "Windows 桌面程序（原生 GUI，.exe）" : "Windows 控制台程序（.exe）";
}

/** 能力探测 → 三态决策：按语言给出每条依赖的实际做法
 *  degradeMissing=true 表示用户已同意（或设置里强制）降级，缺库直接判 degradable；
 *  否则缺库判 pending —— 先问用户要不要部署，绝不默认阉割功能。 */
export function buildCapChecks(
  language: CodeLanguage,
  deps: string[],
  env: EnvState,
  network: boolean,
  degradeMissing = false,
): CapCheck[] {
  const checks: CapCheck[] = [];
  const push = (c: CapCheck) => checks.push(c);

  for (const id of deps) {
    const meta = DEP_META[id];
    if (!meta) continue;
    if (language === "html") {
      if (id === "qt") continue; // H5 不涉及 Qt
      const how =
        id === "opencv"
          ? "改用 Canvas / 纯 JavaScript 实现同等效果，禁止引用任何外部库"
          : id === "ffmpeg"
            ? "改用浏览器内置视频/音频能力与纯 JS 处理，禁止外部转码库"
            : "用浏览器内置 Web Audio / 文本模拟，禁止加载模型文件或调用本地 COM";
      push({
        id,
        name: meta.name,
        state: "degradable",
        detail: "H5 产物必须离线可用，不能引用本地库或模型",
        plan: how,
      });
      continue;
    }
    if (language === "python") {
      if (id === "qt") {
        push({
          id,
          name: meta.name,
          state: "degradable",
          detail: "Python 端只允许标准库与 tkinter 文字/简单界面",
          plan: "改用 tkinter 或文字菜单实现，禁止 PySide/PyQt",
        });
        continue;
      }
      push({
        id,
        name: meta.name,
        state: "degradable",
        detail: "Python 打包只使用标准库，第三方库无法随 exe 稳定携带",
        plan: "改用标准库模拟同等逻辑，禁止 import 该第三方库",
      });
      continue;
    }
    // C++ 语言
    if (id === "qt") {
      push({
        id,
        name: meta.name,
        state: env.qt ? "available" : "blocked",
        detail: env.qt ? `已配置：${env.qtRoot}` : "当前未配置 Qt 环境",
        plan: env.qt
          ? "使用已配置的 Qt6 环境，编译自动注入 include/lib 路径"
          : "自动模式会改用 Win32 原生 GUI；也可到「设置 → 环境向导」配置 Qt 后重发",
      });
      continue;
    }
    if (id === "opencv") {
      push({
        id,
        name: meta.name,
        state: env.opencv ? "available" : degradeMissing ? "degradable" : "pending",
        detail: env.opencv ? `已配置：${env.opencvRoot}` : "本地 toolchains/ 未部署 OpenCV",
        plan: env.opencv
          ? "使用已配置的 OpenCV，编译自动注入 -I/-L 与导入库"
          : degradeMissing
            ? DEGRADE_RULE
            : "等待用户决定：一键部署 OpenCV（约 95MB）后使用真实图像处理能力",
      });
      continue;
    }
    if (id === "ffmpeg") {
      push({
        id,
        name: meta.name,
        state: env.ffmpeg ? "available" : degradeMissing ? "degradable" : "pending",
        detail: env.ffmpeg ? `已配置：${env.ffmpegRoot}` : "本地 toolchains/ 未部署 FFmpeg",
        plan: env.ffmpeg
          ? "使用已配置的 FFmpeg，编译自动注入 -I/-L 与导入库"
          : degradeMissing
            ? DEGRADE_RULE
            : "等待用户决定：一键部署 FFmpeg（约 80MB）后使用真实音视频能力",
      });
      continue;
    }
    if (id === "wasapi") {
      push({
        id,
        name: meta.name,
        state: "available",
        detail: "Windows 自带 WASAPI；平台会自动补 ole32 / uuid / mmdevapi / ksuser / avrt，并在需要时启用 INITGUID",
        plan: "按标准 COM 方式实现即可；链接库与 IID 符号由平台自动补齐，无需手写 -l 参数",
        forbid: false,
      });
      continue;
    }
    if (id === "whisper") {
      push({
        id,
        name: meta.name,
        state: env.whisper ? "available" : degradeMissing ? "degradable" : "pending",
        detail: env.whisper
          ? "头文件/库已部署到 toolchains/"
          : "本地 toolchains/ 未部署 whisper.cpp；模型文件仍需另行导入",
        plan: env.whisper
          ? "使用已部署的 whisper.cpp，编译自动注入 -I/-L；模型缺失时保留演示模式兜底"
          : degradeMissing
            ? DEGRADE_RULE
            : "等待用户决定：一键部署 whisper.cpp 头文件与库，模型文件可之后再导入",
        forbid: false,
      });
    }
  }

  if (network) {
    if (language === "html") {
      push({
        id: "network",
        name: "网络请求",
        state: "degradable",
        detail: "H5 产物要求完全离线，不能依赖任何网络接口",
        plan: "全部逻辑本地实现，禁止 fetch/XHR 请求外部服务",
      });
    } else if (language === "cpp") {
      push({
        id: "network",
        name: "网络请求",
        state: "available",
        detail: "平台已自动链接 WinSock（-lws2_32）",
        plan: "可使用 <winsock2.h> / <ws2tcpip.h>，无需手写链接参数",
      });
    } else {
      push({
        id: "network",
        name: "网络请求",
        state: "available",
        detail: "Python 标准库自带 urllib / socket",
        plan: "只使用标准库 urllib / socket，禁止 requests 等第三方库",
      });
    }
  }
  return checks;
}

/** 三态汇总：阻断 > 待部署 > 可降级 > 可用 */
export function feasibilityOf(checks: CapCheck[]): CapState {
  if (checks.some((c) => c.state === "blocked")) return "blocked";
  if (checks.some((c) => c.state === "pending")) return "pending";
  if (checks.some((c) => c.state === "degradable")) return "degradable";
  return "available";
}

function goalSummary(goal: string): string {
  const t = goal.replace(/\s+/g, " ").trim();
  return t.length > 200 ? `${t.slice(0, 200)}…` : t;
}

/** 外部模型缺失时的降维编译约束：保证没有模型也能编译、启动并显示 UI */
export const MODEL_FALLBACK_RULE = [
  "【外部模型降维 · 编译期硬约束】",
  "如果代码依赖外部模型/权重文件（ggml-*.bin、*.gguf、*.onnx、*.pt、*.tflite、*.safetensors 等）：",
  "① 启动时先检测模型是否存在；缺失就进入内置演示模式（示例文本 / 演示数据 / 进度条），UI 与按钮必须完整可用；",
  "② 绝不能因缺模型而编译失败、启动崩溃或直接退出；真实模型代码路径保留并隔离；",
  "③ 界面明确提示「演示模式（未检测到模型文件）」；",
  "④ 禁止把模型二进制写死进源码，也禁止依赖平台自动下载超大模型。",
].join("\n");

/** 生成给 AI 的环境契约：替代过去「一刀切」的重型依赖拦截 */
export function buildPromptBlock(spec: RequirementSpec): string {
  const lines = [
    "【需求理解 · 环境契约（平台已完成能力探测，必须严格遵守）】",
    `目标：${goalSummary(spec.goal)}`,
    `交付形态：${spec.deliverable}`,
  ];
  const avail = spec.checks.filter((c) => c.state === "available");
  const degraded = spec.checks.filter((c) => c.state === "degradable");
  const blocked = spec.checks.filter((c) => c.state === "blocked");
  if (avail.length) {
    lines.push(`已确认可用：${avail.map((c) => c.name).join("、")}（按现有约束正常使用）`);
  }
  // 降级只可能来自「用户点了强制降级」或「设置里强制降级」，话术必须如实说明，避免模型自行阉割
  for (const c of degraded) {
    lines.push(
      c.forbid === false
        ? `降级 · ${c.name}：${DEGRADE_RULE}`
        : `降级 · ${c.name}：${DEGRADE_RULE}；禁止 #include 其头文件、禁止调用其 API/COM 接口。`,
    );
  }
  for (const c of blocked) {
    lines.push(`环境阻断 · ${c.name}：${c.plan}；禁止依赖该能力，输出不依赖它的替代实现。`);
  }
  if (spec.notes.length) {
    lines.push(`平台备注：${spec.notes.join("；")}`);
  }
  return lines.join("\n");
}

const LS_DEPLOYED = "webtoexe.dep.deployed";
const LS_FORCE_DEGRADE = "webtoexe.dep.forceDegrade";

/** 部署弹窗的决策回调：analyze 会挂起等待用户点「部署」或「强制降级」 */
let deployResolver: ((choice: "deploy" | "degrade") => void) | null = null;

/** 依赖 id → install_missing_env 入参（与 Rust header_for_lib 的 libName 对齐） */
const DEPLOY_META: Record<string, { libName: string; sizeMB?: number }> = {
  opencv: { libName: "opencv", sizeMB: 95 },
  ffmpeg: { libName: "ffmpeg", sizeMB: 80 },
  whisper: { libName: "whisper.cpp" },
};

/** 读取已一键部署成功的依赖 id（跨会话记忆，避免重复询问） */
function readDeployed(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_DEPLOYED) ?? "[]");
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export const useRequirementStore = defineStore("requirement", {
  state: () => ({
    spec: null as RequirementSpec | null,
    /** 卡片展开/收起（新需求自动展开） */
    visible: true,
    qtReady: false,
    opencvReady: false,
    ffmpegReady: false,
    qtRoot: "",
    opencvRoot: "",
    ffmpegRoot: "",
    /** 最近一次编译失败命中的依赖 id（熔断提示只说这些，避免张冠李戴） */
    lastFailIds: [] as string[],
    /** 设置里的「强制降级」总开关：默认关 —— 第一反应永远是帮用户装环境 */
    forceDegrade: localStorage.getItem(LS_FORCE_DEGRADE) === "1",
    /** 本轮任务用户在弹窗里选择了「强制降级」（只影响当前任务） */
    degradeOnce: false,
    /** 已通过一键部署装好的依赖 id */
    deployed: readDeployed(),
    /** 正在等待用户决策的部署请求（null = 无） */
    deployAsk: null as DeployAsk | null,
    /** 三层叠加意图路由：最近一次决策（UI 展示判定来源 / 语言下拉） */
    intentDecision: null as IntentDecision | null,
    /** 判定来源标签（context / brain / memory / local），卡片展示用 */
    intentSource: null as IntentSource | null,
    /** 🧠 意图拆解在途（主脑正在思考）：路由/兜底未返回时置真，
     *  UI 据此显示流式「思考气泡」，让用户知道主脑在思考而非死机（14.56s 延迟修复） */
    intentThinking: false,
    /** P0：意图结构化产物（目标 / 必须满足 / 禁止 / 验收标准 / 未确定项） */
    taskSpec: null as TaskSpec | null,
    /** P2：最近几轮真实需求（对话上下文，供副脑消歧义 + 记忆主题加权），去重、最多 5 条 */
    recentDialogue: [] as string[],
  }),
  getters: {
    promptBlock: (s): string => (s.spec ? buildPromptBlock(s.spec) : ""),
    /** P0：注入系统协议的任务规格块（空 = 尚未结构化） */
    taskSpecBlock: (s): string => (s.taskSpec ? toPromptBlock(s.taskSpec) : ""),
    /** 是否允许向 Prompt 注入降级约束：设置总开关 或 本轮明确选择降级 */
    shouldDegrade: (s): boolean => s.forceDegrade || s.degradeOnce,
    /** Qt 被阻断：发送前可据此把 cpp_qt 技能降级为 Win32 GUI */
    qtUnavailable: (s): boolean => {
      const qt = s.spec?.checks.find((c) => c.id === "qt");
      return !!qt && qt.state === "blocked";
    },
    /** 熔断时的友好提示：区分「环境已配置但不通」与「环境缺失」 */
    fuseHint: (s): string => {
      const failed = (s.spec?.checks ?? []).filter((c) => s.lastFailIds.includes(c.id));
      const blocked = failed.find((c) => c.state === "blocked");
      if (blocked) return `${blocked.name} 当前不可用（${blocked.detail}），建议先配置环境或改用替代方案。`;
      const env = failed.find((c) => DEP_META[c.id]?.kind === "env" && c.state === "available");
      if (env) {
        return `${env.name} 环境已配置但仍无法编译，请检查环境路径，或导出代码到 Visual Studio 继续开发。`;
      }
      if (failed.length) {
        return `${failed.map((c) => c.name).join("、")} 无法在当前环境编译，建议配置环境或导出到 Visual Studio 继续开发。`;
      }
      return "该需求依赖高级系统库，当前平台暂不支持。建议使用 Visual Studio 或补充本地环境后编译。";
    },
  },
  actions: {
    envState(): EnvState {
      const has = (id: string) => this.deployed.includes(id);
      return {
        qt: this.qtReady,
        opencv: this.opencvReady || has("opencv"),
        ffmpeg: this.ffmpegReady || has("ffmpeg"),
        whisper: has("whisper"),
        qtRoot: this.qtRoot,
        opencvRoot: this.opencvRoot || (has("opencv") ? "toolchains/（一键部署）" : ""),
        ffmpegRoot: this.ffmpegRoot || (has("ffmpeg") ? "toolchains/（一键部署）" : ""),
      };
    },

    /** 按当前环境 + 降级决策重建能力清单（部署 / 降级 / 切语言后立即生效） */
    rebuildChecks(): void {
      const spec = this.spec;
      if (!spec) return;
      const checks = buildCapChecks(
        spec.language,
        spec.deps,
        this.envState(),
        NET_RE.test(spec.goal),
        this.shouldDegrade,
      );
      this.spec = { ...spec, checks, feasibility: feasibilityOf(checks) };
      this.refreshTaskSpec();
    },

    /**
     * P0-1：按最新 spec / 意图决策重建 TaskSpec。
     * 语言改判、部署 / 降级、环境缺失、编译归因后都必须调用，否则 Prompt 里的验收标准会过期。
     */
    refreshTaskSpec(): void {
      const spec = this.spec;
      if (!spec) {
        this.taskSpec = null;
        return;
      }
      const skillName = useSkillsStore().current;
      this.taskSpec = buildTaskSpec(spec.goal, {
        language: spec.language,
        ui: uiTypeFromSkill(skillName) || this.intentDecision?.ui_type || uiTypeFromLang(spec.language, spec.goal),
        domain: domainFromText(spec.goal) || this.intentDecision?.domain || "",
        deliverable: spec.deliverable,
        deps: spec.deps,
        gui: spec.gui,
        confidence: this.intentDecision?.confidence ?? this.taskSpec?.confidence,
        source: this.intentDecision?.source ?? this.taskSpec?.source,
        unavailableDeps: spec.checks.filter((c) => c.state !== "available").map((c) => c.name),
      });
    },

    /**
     * 前置环境嗅探：缺库时挂起当前任务，等用户在部署弹窗里做选择。
     * 返回 "deploy" = 用户要装环境（调用方随后按真实环境重建清单）；
     * 返回 "degrade" = 用户拒绝部署（调用方标记本轮降级）。
     */
    askDeploy(check: CapCheck): Promise<"deploy" | "degrade"> {
      const meta = DEPLOY_META[check.id] ?? { libName: check.id };
      this.deployAsk = {
        id: check.id,
        name: check.name,
        libName: meta.libName,
        sizeMB: meta.sizeMB,
      };
      return new Promise((resolve) => {
        deployResolver = resolve;
      });
    },

    /** 部署弹窗回传用户选择（只负责唤醒挂起的 analyze，不直接改环境） */
    answerDeploy(choice: "deploy" | "degrade"): void {
      this.deployAsk = null;
      const fn = deployResolver;
      deployResolver = null;
      fn?.(choice);
    },

    /** 一键部署成功：记住该库已就位，按新环境重建清单（此后按真实完整代码编译，绝不降级） */
    markDeployed(id: string): void {
      if (!this.deployed.includes(id)) {
        this.deployed = [...this.deployed, id];
        localStorage.setItem(LS_DEPLOYED, JSON.stringify(this.deployed));
      }
      this.rebuildChecks();
    },

    /** 用户拒绝部署：本轮改为降级，重建清单让下一轮 Prompt 带上降级约束 */
    markDegraded(): void {
      this.degradeOnce = true;
      this.rebuildChecks();
    },

    /** 设置页「强制降级」开关（默认关：优先引导部署环境） */
    setForceDegrade(on: boolean): void {
      this.forceDegrade = on;
      localStorage.setItem(LS_FORCE_DEGRADE, on ? "1" : "0");
      this.rebuildChecks();
    },

    /**
     * P2：记一轮真实需求进对话上下文（去重、最多 5 条，最新在尾）。
     * 供副脑消歧义（route_intent context）与记忆主题加权（memoryDominantLanguage）。
     * 只记用户亲口发的需求，不记「澄清回写」变体，避免污染历史。
     */
    rememberDialogue(text: string): void {
      const t = (text || "").trim();
      if (!t) return;
      const next = this.recentDialogue.filter((x) => x !== t);
      next.push(t);
      this.recentDialogue = next.slice(-5);
    },

    /**
     * 三层叠加意图路由：组装上下文（技能挂载 / 预览代码 / 历史记忆），
     * 调副脑（第三层）拿强制 JSON 判断，再经 decideIntent 组合出最终语言。
     * 副脑不可用（断网/未启用）时 routeIntent 已在 Rust 端回退本地关键词，
     * 前端 decideIntent 再叠加上下文锚定与记忆唤醒，绝不让意图判断落空。
     * P2：把之前几轮需求作为对话上下文传给副脑，用于多轮消歧义（「刚才那个方案」）。
     */
    async resolveIntent(text: string): Promise<IntentDecision> {
      const skills = useSkillsStore();
      // 🧠 思考气泡：意图拆解在途（路由 + 兜底可能数秒），让 UI 显示「主脑思考中」
      this.intentThinking = true;
      try {
        // 第三层：副脑推理（判断权交给 API；失败/异常静默，由 decideIntent 兜底）
        let brain: IntentResult | null = null;
        // P2：传入之前几轮真实需求（排除当前这条）作为多轮消歧义上下文
        const context = this.recentDialogue.filter((x) => x.trim() !== text.trim()).join("\n");
        try {
          const r = await api.routeIntent(text, context || undefined);
          if (r && typeof r === "object" && "ok" in r) brain = r;
        } catch {
          brain = null;
        }
        // ③.5 免 Key 免费池兜底（方案① · 架构师最高裁决）：副脑未命中语言
        // （不可用/未启用/空判断）时，免费池静默判断用户到底要做什么——零成本、免配置。
        // 只有在规则也没命中时才可能走到这里（副脑命中则 brain.language 非空，直接采用）。
        let freePool: IntentResult | null = null;
        if (!brain || !brain.language) {
          try {
            const fr = await api.freePoolIntent(text, context || undefined);
            if (fr && typeof fr === "object" && "ok" in fr) freePool = fr;
          } catch {
            freePool = null;
          }
        }
        // 第一层：上下文锚定（manual 模式 = 用户锁定技能；auto 模式 = 预览代码强信号）
        const contextLang = skills.mode === "manual" ? skills.language : null;
        const previewCode = usePreviewStore().code || "";
        const previewLang = previewCode ? detectCodeLanguage(previewCode) : null;
        // 第二层：历史记忆主导语言（技能偏好 + 最近对话主题共同加权 → 模棱两可词兜底）
        const memoryLang = memoryDominantLanguage(this.recentDialogue);
        const decision = decideIntent(text, {
          contextLang,
          contextSkill: skills.mode === "manual" ? skills.current : undefined,
          previewLang,
          memoryLang,
          brain,
          freePool,
        });
        this.intentDecision = decision;
        this.intentSource = decision.source;
        return decision;
      } finally {
        // 意图拆解完成/异常：收起思考气泡（无论命中/降级/异常）
        this.intentThinking = false;
      }
    },

    /**
     * 分析需求：结构化 + 能力探测 + 三态决策。
     * langOverride 用于开发者模式（语言由终端选择，而不是从文本推断）。
     */
    async analyze(text: string, langOverride?: CodeLanguage): Promise<void> {
      const clean = text.trim();
      if (!clean) {
        this.spec = null;
        this.taskSpec = null;
        return;
      }
      // 新需求 = 新决策：上一轮弹窗里的「强制降级」不延续（设置总开关除外）
      this.degradeOnce = false;
      let ext: ExtEnvInfo[] = [];
      let qt: { qtRoot: string } | null = null;
      try {
        ext = await api.getExtEnvs();
      } catch {
        ext = [];
      }
      try {
        qt = await api.getQtEnv();
      } catch {
        qt = null;
      }
      const ocv = ext.find((e) => e.id === "opencv");
      const ff = ext.find((e) => e.id === "ffmpeg");
      this.qtReady = !!qt?.qtRoot;
      this.qtRoot = qt?.qtRoot ?? "";
      this.opencvReady = ocv?.configured === true;
      this.opencvRoot = ocv?.root ?? "";
      this.ffmpegReady = ff?.configured === true;
      this.ffmpegRoot = ff?.root ?? "";

      const skills = useSkillsStore();
      // 三层叠加认知架构：上下文锚定 > 副脑推理 > 记忆唤醒 > 本地正则。
      // 开发者模式指定（langOverride）永远最高优先级；否则走三层叠加决策。
      const decision = langOverride
        ? {
            language: langOverride,
            intent_type: "code" as const,
            ui_type: uiTypeFromLang(langOverride, clean),
            domain: domainFromText(clean) || ("" as const),
            source: "local" as const,
            brain: null,
            // 开发者模式：语言由终端硬性指定，置信度拉满，绝不触发澄清弹窗
            confidence: 100,
            ...dimConfs("explicit", domainFromText(clean) || "", uiTypeFromLang(langOverride, clean)),
          }
        : await this.resolveIntent(clean);
      const language = decision.language;
      const deps = detectRequirementDeps(clean);
      const gui = language === "cpp" && GUI_RE.test(clean);
      const network = NET_RE.test(clean);
      const checks = buildCapChecks(language, deps, this.envState(), network, this.shouldDegrade);
      this.spec = {
        goal: clean,
        language,
        deliverable: deliverableOf(language, gui, skills.current),
        gui,
        deps,
        checks,
        notes: [],
        feasibility: feasibilityOf(checks),
      };
      this.intentDecision = decision;
      // P0-1 意图结构化：把「语言 / UI / 依赖 / 能力三态 / 置信度」压成可验收的 TaskSpec。
      // TaskSpec 只是路由结果的上层产物，不改变原有决策；发送前由 buildProtocol 注入 Prompt。
      this.refreshTaskSpec();
      this.lastFailIds = [];
      // 正常分析完成后默认收起：只在右侧保留一条窄条，绝不挤压代码预览区
      this.visible = false;
      // 前置环境嗅探（核心顺序）：缺库先挂起任务问用户「部署 or 降级」，
      // 绝不默认注入降级约束；只有用户拒绝部署（或设置里强制降级）才允许阉割代码。
      const pending = checks.find((c) => c.state === "pending");
      if (pending && !this.shouldDegrade) {
        const choice = await this.askDeploy(pending);
        if (choice === "deploy") this.markDeployed(pending.id);
        else this.markDegraded();
      }
    },

    /** 技能路由完成后校正语言（自动模式可能把需求判成 H5 / Python） */
    applyLanguage(language: CodeLanguage): void {
      const spec = this.spec;
      if (!spec || spec.language === language) return;
      const skillName = useSkillsStore().current;
      const checks = buildCapChecks(
        language,
        spec.deps,
        this.envState(),
        NET_RE.test(spec.goal),
        this.shouldDegrade,
      );
      const gui = language === "cpp" && GUI_RE.test(spec.goal);
      const deliverable = deliverableOf(language, gui, skillName);
      this.spec = {
        ...spec,
        language,
        gui,
        deliverable,
        checks,
        feasibility: feasibilityOf(checks),
      };
      // P0-1：技能路由把语言改判成 H5 / Python 时，TaskSpec 必须同步重建，
      // 否则 Prompt 里的验收标准仍停留在旧语言（例如让 H5 去通过 g++ 编译）。
      this.refreshTaskSpec();
    },

    /** 构建时直接报「环境未配置」：把对应依赖标为阻断，并给出配置指引 */
    markEnvMissing(code: string): void {
      const spec = this.spec;
      if (!spec) return;
      const ids = code === "MISSING_QT_ENV" ? ["qt"] : ["opencv", "ffmpeg"];
      let changed = false;
      const checks = spec.checks.map((c) => {
        if (!ids.includes(c.id)) return c;
        changed = true;
        return {
          ...c,
          state: "blocked" as CapState,
          detail: "构建阶段检测到该环境未配置",
          plan: `请到「设置 → 环境向导」配置 ${DEP_META[c.id]?.name ?? c.id} 后重新发送需求`,
        };
      });
      if (!changed) return;
      const note = `构建时检测到环境未配置（${code}），已暂停自动重试`;
      const notes = spec.notes.includes(note) ? spec.notes : [...spec.notes, note];
      this.spec = { ...spec, checks, notes, feasibility: feasibilityOf(checks) };
      this.refreshTaskSpec();
      this.visible = true;
    },

    /**
     * 编译报错归因：缺头文件 / undefined reference → 反查依赖清单。
     * 已配置 → 说明平台会自动补 -I/-L；未配置 → 切换降级方案，下一轮 Prompt 生效。
     */
    noteBuildError(detail: string): BuildDepNote {
      const spec = this.spec;
      const empty: BuildDepNote = { touched: false, configured: false, degraded: false, names: [] };
      if (!spec || !detail.trim()) return empty;

      const found = new Set<string>();
      if (/opencv2\//i.test(detail) || /undefined reference to `[^\n]*cv::/i.test(detail)) {
        found.add("opencv");
      }
      if (/libav(codec|format|util|swscale)|undefined reference to `[^\n]*av(codec|format|util)_/i.test(detail)) {
        found.add("ffmpeg");
      }
      if (/mmdeviceapi|audioclient|IAudioClient|IMMDevice/i.test(detail)) found.add("wasapi");
      if (/whisper\.h|whisper_|undefined reference to `[^\n]*whisper/i.test(detail)) found.add("whisper");
      if (/QtCore|QtWidgets|QtGui|QApplication|QWidget|undefined reference to `[^\n]*Q[A-Z]/i.test(detail)) {
        found.add("qt");
      }

      // 未命中的缺失头文件：交给平台依赖自寻址，卡片只做备注
      if (found.size === 0) {
        const missing = [...detail.matchAll(/fatal error:\s*([^\s:]+):\s*No such file or directory/gi)].map(
          (m) => m[1],
        );
        const header = missing.find((h) => !/opencv2|libav|whisper|mmdeviceapi|audioclient/i.test(h));
        if (!header) return empty;
        const note = `缺失头文件 ${header}：平台会先自动寻址下载 MinGW 兼容包，失败后再降级`;
        if (spec.notes.includes(note)) return empty;
        this.spec = { ...spec, notes: [...spec.notes, note] };
        this.visible = true;
        return { touched: true, configured: false, degraded: false, names: [header] };
      }

      const names: string[] = [];
      let configured = false;
      let degraded = false;
      let touched = false;
      this.lastFailIds = [...found];
      const notes = [...spec.notes];
      const pushNote = (note: string) => {
        if (notes.includes(note)) return;
        notes.push(note);
        touched = true;
      };

      for (const id of found) {
        const meta = DEP_META[id];
        if (!meta) continue;
        names.push(meta.name);
        const isConfigured =
          (id === "qt" && this.envState().qt) ||
          (id === "opencv" && this.envState().opencv) ||
          (id === "ffmpeg" && this.envState().ffmpeg) ||
          (id === "whisper" && this.envState().whisper);
        if (isConfigured) {
          configured = true;
          pushNote(`${meta.name} 环境已配置：编译会自动追加 include/lib，若仍缺头文件请检查环境路径`);
        } else {
          degraded = true;
          // 后置兜底顺序：编译器报缺库 → 先暂停降级，等部署弹窗（missing_env_detected）问用户；
          // 用户点「强制降级」后 markDegraded() 会把这里改成真正的降级约束。
          pushNote(`${meta.name} 不可用：已暂停降级，先询问是否一键部署环境`);
        }
      }

      const deps = [...new Set([...spec.deps, ...found])];
      const checks = buildCapChecks(
        spec.language,
        deps,
        this.envState(),
        NET_RE.test(spec.goal),
        this.shouldDegrade,
      );
      const feasibility = feasibilityOf(checks);
      if (
        notes.length !== spec.notes.length ||
        deps.length !== spec.deps.length ||
        feasibility !== spec.feasibility
      ) {
        this.spec = { ...spec, deps, checks, notes, feasibility };
        this.refreshTaskSpec();
        this.visible = true;
        touched = true;
      }
      return { touched, configured, degraded, names };
    },

    clear(): void {
      this.spec = null;
      this.taskSpec = null;
      this.visible = false;
      this.lastFailIds = [];
    },
  },
});
