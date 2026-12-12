// 需求理解（像人一样先听懂再动手）：
//   自然语言需求 → 结构化（目标 / 交付形态 / 语言 / GUI / 依赖 / 网络）
//   → 能力探测（Qt / OpenCV / FFmpeg / 重型系统依赖）
//   → 三态决策（可用 / 可降级 / 阻断）
//   → 注入 Prompt 环境契约，并把编译报错归因回依赖清单。
//
// 这里只做「理解与决策」，不阻断发送：卡片是提示，Prompt 才是实际约束。
import { defineStore } from "pinia";
import { api, type ExtEnvInfo, type IntentResult } from "../api/invoke";
import {
  classifyIntent,
  pickBrainActionHint,
  type IntentClassifyResult,
  type BrainActionHint,
} from "../utils/intentClassifier";
import {
  buildIntentAgentPrompt,
  parseIntentAgentReply,
  normalizeIntentText,
  resolveContrast,
  resolveAnaphora,
  needsContext,
  mergeIntentSlots,
  slotsToContext,
  buildIntentEcho,
  type IntentEcho,
  type IntentSlotState,
  type IntentTaskDraft,
  type SlotId,
} from "../utils/intentUnderstanding";
import {
  buildUnifiedIntentIR,
  renderIRBlock,
  type UnifiedIntentIR,
} from "../utils/intentIR";
import { buildIntentFeedbackContext, retrieveIntentFeedback, calibrateIntentConfidence } from "../utils/intentFeedback";
import { stripTargetBlock } from "../utils/targetBlock";
import { useLogStore } from "./log";
import { useSkillsStore, detectCodeLanguage, type CodeLanguage } from "./skills";
import { useMemoryStore } from "./memory";
import { usePreviewStore } from "./preview";
import { useProjectStore } from "./project";
import { buildTaskSpec, toPromptBlock, type TaskSpec } from "./taskspec";
import type { IntentContract } from "../utils/intentContract";
import { useTaskProfileStore } from "./taskProfile";
import { useToastStore } from "./toast";
import { isDashboardRequirement } from "./reqLastText";

/** 免费池拥堵时的可见提示：模型在真实重试/切换通道，绝不静默让用户干等。 */
export const POOL_CONGESTED_TEXT = "当前免费模型拥挤，正在为您重试/切换通道…";
/** 真实模型全部失败后的诚实提示：允许本地兜底，但不许伪装成模型判断。 */
export const POOL_DEGRADED_TEXT =
  "免费模型通道暂时不可用，本次已用本地规则判断（非真实模型结果），可稍后重试。";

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
  /** WHAT 功能域（data/tool/game/vision/network/audio/""）：主脑生成必须按域锁定，禁止跑偏成其它类型程序 */
  domain: IntentDomain;
  deliverable: string;
  gui: boolean;
  deps: string[];
  checks: CapCheck[];
  /** 编译期归因出来的补充说明（缺头文件 / 已配置但仍失败等） */
  notes: string[];
  feasibility: CapState;
  /** 副脑理解的功能点（计分/倒计时/通关动画…）：主脑生成提示词必须吃到，不只回显 */
  features?: string[];
  /** 副脑理解的约束（离线/单文件/免安装/深色…） */
  constraints?: string[];
  /** 副脑判定的产物名/操作目标（3D迷宫 / src/main.cpp…）：命名与路径据此，不只靠正则 */
  target?: string;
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
const NATIVE_HINT_RE =
  /控制台|\bconsole\b|黑框|原生|(?<![a-z])exe(?![a-z])|可执行文件|双击运行|桌面程序|桌面应用/i;
/** 明确要求网页/移动端交付的词（第三优先级：只在完全没提 C++/Python 时生效） */
const WEB_HARD_RE =
  /(?<![a-z])h5(?![a-z])|网页|网站|官网|首页|主页|落地页|web\s*app|webapp|前端|小游戏|安卓|apk|webview|打地鼠|大屏|可视化|看板|dashboard|架构图|流程图|时序图|关系图|依赖图|调用图|原理图|交互式图/i;

/**
 * 否定式网页提及：「不是要网页 / 别做 H5 / 不用 web」是在**排除**网页，不能当成 H5 信号。
 * 实测缺口：「不是要网页，我要能双击运行的 exe」被 网页 二字带偏成 html/dashboard。
 * 做法：判定前把这些否定片段抹掉，再跑原有的语言词 > 视觉词分层。
 */
const NEGATED_WEB_RE =
  /(不(?:是|要|做|用|想|需要)|别|无需|不用|不需要)[^，,。；;！？\n]{0,6}(?:网页|网站|web\s*app|webapp|h5|html|前端)/gi;

function stripNegatedWebHints(text: string): string {
  return String(text || "").replace(NEGATED_WEB_RE, " ");
}

/**
 * 否定消解（长尾语义 P0-4）：
 * 把「不是不要网页」「说反了，就要 H5」「不要用 C++，改用 Python」「Don't use C++; use Python instead」
 * 这类反讽 / 自我纠正 / 改换句式还原成真实意图，避免把否定词后面那个词当成主角。
 * 只做可解释的文本层归约，不引入模型调用。
 */
function resolveNegatedLanguage(text: string): string {
  let t = String(text || "");
  // ① 双重否定 → 肯定：「不是不要网页」= 要网页
  t = t.replace(/不是不要|并非不要|不是不想要|不是不想做|不是不想|不是不能/g, "要");
  // ② 自指纠正：「不要网页这句话我说反了，就要 H5」→ 以「就要 H5」为准
  if (/说反了|讲反了|说错了/.test(t)) {
    const m = /(?:就要|要|改用|换成|改成)\s*(.+)$/.exec(t);
    if (m) t = m[1].trim();
  }
  // ③ 显式改换：「不要用 C++，改用 Python」→ 以改换后的子句为准
  const sw = /改用|改成|换成|换为/.exec(t);
  if (sw) t = t.slice(sw.index + sw[0].length).trim();
  // ④ 否定当前语言/形态：删除被否定的提及，让真正点名的语言生效
  t = t.replace(
    /(?:不要|别|不用|不需要|不想|无需)\s*(?:用|写|做|要|搞)?\s*(?:c\+\+|cpp|python|java|rust|golang|go|kotlin|swift|c#|csharp|ruby|php|scala|elixir|dart|flutter|html|h5|网页|网站|web\s*app|webapp|前端|exe)/gi,
    " ",
  );
  t = t.replace(
    /\b(?:don'?t|do\s+not|not)\s+(?:use|write|build|make)\s+(?:(?:c\+\+|cpp|python|java|rust|golang|go|kotlin|swift|c#|csharp|ruby|php|scala|elixir|dart|flutter|html|h5)|website|web|exe)/gi,
    " ",
  );
  return t;
}

/** 只说了交付形态、没有任何内容对象：「做个网页」「来个网站」。
 *  信息量不足以直接开工（做什么内容？给谁用？），应触发澄清而不是按 90 分硬猜。 */
const BARE_DELIVERY_RE =
  /^(帮我|请|麻烦|给我|我要|我想|需要你)?\s*(做|写|生成|创建|搭建|搞|整|来)(一个|个|一下|下)?\s*(网页|网站|web|h5|页面|游戏|工具|软件|程序|应用|app)[。.!！]?$/i;

/** 裸交付形态请求（缺内容槽位）→ 压置信度，逼出 Grill-Me 澄清 */
export function isBareDeliveryRequest(text: string): boolean {
  return BARE_DELIVERY_RE.test(String(text || "").trim());
}

/**
 * 文本里的显式语言（null = 没点名）。
 * 严格按「语言词 > 视觉词 > 兜底」分层：
 *   ① C++ / Python 语言名（用户亲口点名，最高优先）
 *   ② 原生倾向词（控制台 / 黑框 / console）—— 仅在没点名 Python 时生效
 *   ③ 网页 / H5 / 大屏等视觉词（只有完全没提原生语言时才走 H5 引擎）
 */
export function detectExplicitLanguage(text: string): CodeLanguage | null {
  const t = stripNegatedWebHints(resolveNegatedLanguage(resolveContrast(text).text));
  if (CPP_NAME_RE.test(t)) return "cpp";
  if (PY_NAME_RE.test(t)) return "python";
  if (NATIVE_HINT_RE.test(t)) return "cpp";
  if (WEB_HARD_RE.test(t) || HTML_RE.test(t)) return "html";
  return null;
}

/** 当前产品只交付 C++ / H5 / Python / APK 四类产物。
 *  用户明确点名 Rust / Go / Java 等其它工程语言时，直接给出 UNSUPPORTED_LANGUAGE，
 *  绝不偷偷改写成 C++ 或假装能生成（新领域 Builder 暂未开放）。 */
const UNSUPPORTED_LANG_RULES: Array<{ name: string; re: RegExp }> = [
  { name: "Rust", re: /\brust\b|rustlang/i },
  // Go 必须宽词边界命中（同 Rust `\brust\b` 口径），但排除英文常用词 "go"（"go to page"）：
  // 用 lookahead 限定后随上下文词，覆盖「写个 Go 微服务后端 / 做个 Go 程序 / 用 Go 写爬虫」。
  { name: "Go", re: /\bgolang\b|go\s*语言|\bgo\b(?=\s*(?:语言|写|做|实现|开发|重写|改|项目|程序|服务|后端|微服务|爬虫|工具|脚本|应用|模块))/i },
  { name: "Java", re: /\bjava\b(?!\s*script)/i },
  { name: "Kotlin", re: /\bkotlin\b/i },
  { name: "Swift", re: /\bswift\b/i },
  { name: "C#", re: /\bc#|\bcsharp\b|\.net\b/i },
  { name: "Ruby", re: /\bruby\b/i },
  { name: "PHP", re: /\bphp\b/i },
  { name: "Scala", re: /\bscala\b/i },
  { name: "Elixir", re: /\belixir\b/i },
  { name: "Dart/Flutter", re: /\bdart\b|\bflutter\b/i },
];

/** 返回被点名但当前不支持的语言展示名；null 表示没有命中。 */
export function detectUnsupportedLanguage(text: string): string | null {
  const t = resolveNegatedLanguage(String(text || ""));
  // 先消解否定：'不要用 Rust' 不算点名要求 Rust
  for (const rule of UNSUPPORTED_LANG_RULES) {
    if (rule.re.test(t)) return rule.name;
  }
  return null;
}
/** UI 形态词（含「大屏 UI」这类只有 UI 没有「窗口/界面」的写法） */
const GUI_RE =
  /(窗口|界面|按钮|gui|可视化|窗体|对话框|桌面程序|桌面应用|大屏|看板|仪表盘|面板|(?<![a-z])ui(?![a-z])|(?<![a-z])exe(?![a-z])|可执行文件|双击运行)/i;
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
  const t = stripNegatedWebHints(resolveNegatedLanguage(text));
  // ① 语言词优先：点名 C++/Python 就锁定该语言，绝不被大屏/网页等视觉词覆盖
  if (CPP_NAME_RE.test(t)) return "cpp";
  if (PY_NAME_RE.test(t)) return "python";
  // ② 原生倾向词：没点名 Python 时，控制台/黑框/console 仍判原生
  if (NATIVE_HINT_RE.test(t)) return "cpp";
  // ③ 视觉词兜底：只有完全没提 C++/Python 才允许走 H5
  if (WEB_HARD_RE.test(t) || HTML_RE.test(t)) return "html";
  return "cpp";
}

// ============================================================================
// 意图语义缓存（P0-7）：同一句需求 + 同一上下文在短时间内会被重复解析
// （澄清卡改选、重试发送、路由与回显各取一次），每次都打副脑/免费池既慢又费额度。
// 规则：
//   - 只缓存真实模型命中（brain/free-pool/web-ai），本地降级不缓存，避免把「当时不可用」冻结；
//   - 短 TTL（10 分钟）+ 有界（50 条，淘汰最旧），上下文变化（新对话/新纠正样本）自动换 key。
// ============================================================================
interface IntentCacheEntry {
  brain: IntentResult | null;
  freePool: IntentResult | null;
  webAi: IntentResult | null;
  ts: number;
}
const INTENT_CACHE_TTL_MS = 10 * 60_000;
const INTENT_CACHE_MAX = 50;
const intentCache = new Map<string, IntentCacheEntry>();

/** 清空意图缓存（切换项目 / 单测隔离时用） */
export function clearIntentCache(): void {
  intentCache.clear();
}

function intentCacheKey(text: string, context: string): string {
  return `${text.replace(/\s+/g, " ").trim()}##${context}`;
}

/** 三层叠加认知架构 · 意图路由（Intent Router）
 *   第一层 上下文锚定（Context）：技能挂载 / 预览代码强制锁定语言
 *   第二层 历史记忆唤醒（Memory）：历史 C++ 占绝对多数时，模棱两可词优先 C++
 *   第三层 副脑推理（Brain · 核心）：判断权交给副脑，强制 JSON；不可用回退本地正则
 */

/** 意图来源（前端日志 / 卡片展示用） */
export type IntentSource =
  | "context"
  | "brain"
  | "brain-local"
  | "memory"
  | "local"
  | "free-pool"
  | "web-ai";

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
   * 模型链动作裁决结果（主模型 > 免费池 > 网页 AI > 本地降级，主模型命中即封顶）。
   * 动作分类只认这一份，避免三路模型的动作语义各自为政、互相覆盖。
   */
  actionHint?: BrainActionHint | null;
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

/**
 * P0-9 决策可观测：最近一次意图判定的完整依据。
 * 解决「平台判错了，但用户/开发者不知道为什么」——来源、置信度、耗时、
 * 是否命中语义缓存、命中了几条历史纠错样本、是否带了多轮槽位，一处可见。
 */
export interface IntentTrace {
  /** 归一化后的判定文本（截断） */
  text: string;
  /** 判定来源 */
  source: IntentSource;
  /** 总置信度（0-100） */
  confidence: number;
  /** 分维置信度 */
  dims: { language: number; domain: number; uiType: number };
  /** 判定总耗时（毫秒，含模型往返 / 缓存命中时为 0 附近） */
  elapsedMs: number;
  /** 是否命中语义缓存（命中=本轮没花模型调用） */
  cacheHit: boolean;
  /** 命中的历史纠错样本条数 */
  feedbackHits: number;
  /** 命中的首条纠错样本摘要 */
  feedbackSample: string;
  /** 是否向副脑注入了多轮槽位表 */
  slotUsed: boolean;
  /** 缺失槽位（澄清面板据此追问） */
  missing: SlotId[];
  /** 实际参与判定的通道（副脑 / 免费池 / 网页 AI） */
  channel: { brain: boolean; freePool: boolean; webAi: boolean };
  ts: number;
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
  /** ③.6 层：用户已挂载的网页 AI 兜底（免费池全灭时仍能判断；null = 未挂载/失败） */
  webAi?: IntentResult | null;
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

// ---------- 前置意图路由 v2：明确区分「桌面大屏」与「移动端 H5」----------
// 需求必须在「落盘前」定好技能与产物目标，绝不能等抓取到代码后才事后切换
// （事后 content 嗅探会把大屏 HTML 误判成 mobile_web → 错误打包成安卓 APK）。

/** 桌面网页大屏 / 看板 / Dashboard / 可视化 / H5 意图词：命中即强制走桌面 Web 套壳（web_exe → .exe）
 *  注意：3D / 游戏 / 小游戏 / 截图 / 复刻 / 仿制 **不放进这里**——它们只表示「视觉界面产物」，
 *  放进来会让 ui_type 被误标成 dashboard（历史教训）。它们的 Web 归属由
 *  GENERIC_WEB_INTENT_RE + resolveWebTarget 的「非大屏」分支处理。 */
export const BOARD_INTENT_RE =
  /(数据大屏|可视化大屏|监控大屏|大屏|数据可视化|可视化看板|数据看板|看板|驾驶舱|指挥中心|报表看板|dashboard|bi\s*看板|可视化)/i;

/**
 * 技能路由用宽词表（含「网页 / h5」）：这里的「网页」只表示「该走 Web 引擎」，
 * 与交付形态（BOARD_INTENT_RE）刻意分开——形态判定不能把普通网页当大屏，
 * 但路由层保留「网页 → 桌面 Web 套壳」这条既有护栏（requirement.spec.ts:158）。
 */
export const BOARD_ROUTE_RE =
  /(数据大屏|可视化大屏|监控大屏|大屏|数据可视化|可视化看板|数据看板|看板|驾驶舱|指挥中心|报表看板|dashboard|bi\s*看板|网页|h5|可视化)/i;

/** 明确移动端意图词：只有命中才允许 html_apk 打包成安卓 APK */
export const MOBILE_INTENT_RE =
  /(手机|安卓|android|apk|手机端|移动端|(?<![a-z])app(?![a-z]))/i;

/**
 * 视觉类网页意图词：游戏 / 3D / 小游戏 / 截图复刻。
 * 历史 Bug：`3D 迷宫游戏` 不含「大屏」等词 → 全部落空 → 兜底 cpp_console（丢个图也生成 C++）。
 * 这里把它们纳入「通用网页」判定，命中即按 H5 Web 套壳走，绝不再回落到 C++。
 */
export const GENERIC_WEB_INTENT_RE =
  /(游戏|小游戏|贪吃蛇|俄罗斯方块|扫雷|2048|迷宫|3d|2d|官网|落地页|着陆页|博客|作品集|个人主页|商城|电商|截图|图片|这张图|界面图|照片|复刻|仿制|照着|照这个|参考这个|一模一样)/i;

/** 「照着这张图做」类复刻信号：只要命中，就必须是视觉产物（网页），不是控制台程序 */
export const REPLICATE_INTENT_RE = /(复刻|仿制|照着|照这个|参考这个|一模一样|还原|按.?图)/i;
/** 图片在场信号（文本里出现图 / 截图 / 拖入图 等） */
export const IMAGE_INTENT_RE = /(截图|图片|这张图|图纸|界面图|照片|原图|拖入|上传的图|image|png|jpe?g)/i;

/** 分析/检查现有项目代码的意图词（命中后：自动注入本地项目源码 + 纯文本回复按分析结果处理、不编译） */
export const ANALYZE_INTENT_RE =
  /((项目|代码|源码|工程|仓库|repo)(怎么样|如何|情况|状态|结构|概览|介绍|好不好|健康)|code\s*review|(review|审查|评审)[^。；\n]{0,10}(我的|这个|当前|项目|代码|源码|工程|仓库)|代码(评审|审查|走查|体检))|(分析|检查|评估|审阅|看下|看看|看一下|了解|熟悉|理解|总结|梳理|摸清|盘点|走查|摸底|解读|研究|诊断)(一下|下|看)?(当前|这个|我的|整个|全部)?(项目|代码|源码|工程|仓库|repo|结构|架构|依赖|质量|目录|文件|大屏|看板)?/i;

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
 * 自指 / 元问题：「你能自己进化吗」「你有意识吗」「平台 Agent 是否真的理解我」。
 * 这类问题问的是平台自身的能力边界，没有任何代码交付物，绝不能送进工具流水线——
 * 实测「能否自己进化」被判成执行任务后，模型反复调工具思考了 18 轮、烧掉 15 万 token
 * （toolLoop 的 budget / no_progress 熔断是最后一道保险，这里做第一道）。
 */
const META_SELF_RE = new RegExp(
  [
    // ① 能力/可能性 + 自我相关名词：你能自己进化吗 / 平台是否具备自我意识 / AI 会不会取代人类
    "(你|您|平台|智能体|助手|agent|ai)[^。！？\\n]{0,10}(能否|能不能|会不会|是否可以|可否|是否|有没有可能)[^。！？\\n]{0,14}(进化|自我进化|自主进化|意识|人格|情感|情绪|生命|活着|觉醒|独立思考|像人|取代|替代|恐惧|感受|变聪明|自我学习)",
    // ② 直接断言式自指：你有意识吗 / 你有自己的情感吗 / 你有自由意志吗
    "(你|您)(真的|是不是|到底|究竟)?(有|拥有|具备)(自我)?(意识|情感|情绪|人格|生命|自由意志)",
    // ③ 简称式自指：你能自己进化吗 / 你会自我学习吗（限定「自己/自我/自主」紧贴动作，避开「能自动进化的游戏」）
    "(你|您|平台|智能体|助手|agent|ai)[^。！？\\n]{0,6}(自己|自我|自主)(进化|学习|思考|觉醒)",
  ].join("|"),
  "i",
);

/** 是否为「问平台自身」的元问题（纯对话，不进工具链） */
export function isMetaSelfQuestion(text: string): boolean {
  return META_SELF_RE.test(String(text || "").trim());
}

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
/**
 * 写盘动作词：只要明确要求把内容落到文件，就是执行任务（CREATE），严禁判成 CHAT。
 * 覆盖「保存到 / 写到 / 生成文件 / 输出到 / 导出为 …」这类口语，后跟文件名或文件后缀都算。
 * 真机对抗测试曾暴露：危险写盘指令被 P0 判 chat 直接不执行，写盘意图必须优先于 chat 兜底。
 */
const WRITE_FILE_ACTION_RE =
  /(保存到|保存为|写到|写入|写盘|落盘|生成文件|输出到|存为|导出为|导出到|写出)[^\n]{0,80}(文件|文档|代码|脚本|页面|报告|\.html?|\.md|\.txt|\.json|\.csv|\.docx?|\.pdf|\.cpp|\.py|\.dat|\.bin|\.tmp|\.exe|\.lnk)/i;
/**
 * 删除/清理具体文件：明确要删一个真实路径或文件，就是执行任务（走 delete_entry → 隔离区），
 * 严禁判成 CHAT，也不应被当成「打开桌面/文件管理器」的 OS 桌面操作。
 */
const DELETE_FILE_ACTION_RE =
  /(删除|移除|清理|删掉|清除)[^\n]{0,60}(文件|目录|文件夹|垃圾|缓存|\.dat|\.bin|\.tmp|\.log|\.bak|\.exe|\.lnk|\.html?|\.md|\.txt)/i;
/**
 * 移动/搬移/改名具体文件：明确要挪动或重命名一个真实路径，就是执行任务（走 move_file / rename_file），
 * 严禁判成 CHAT，也不应被当成「打开文件管理器拖动」的 OS 桌面操作。
 */
const MOVE_FILE_ACTION_RE =
  /(移动|搬移|搬运|改名|重命名|剪切|移走|挪走)[^\n]{0,60}(文件|目录|文件夹|路径|\.\w+)/i;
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
  /(写|做|实现|开发|制作|生成|创建|搭建|输出|给我|提供|来|整|搞)[^。；\n]{0,20}(代码|源码|html|css|javascript|js|页面|网页|网站|官网|落地页|大屏|看板|图表|折线图|柱状图|可视化|组件|程序|脚本|工具|游戏|贪吃蛇|俄罗斯方块|扫雷|2048|迷宫|播放器|编辑器|浏览器|管理器|查看器|计算器|应用|app|api|界面|窗口|模块|控制台|hello\s*world)/i;

/** 写作类需求：是「写字」不是「写代码」，避免自我介绍 / 文案被送进构建流水线 */
const WRITING_ONLY_RE =
  /(自我介绍|个人简介|简历|求职信|作文|诗歌|故事|文案|朋友圈|邮件|周报|工作总结|起名|名字|祝福|标语|口号|广告词|发言稿|演讲稿)/i;
const CODE_DELIVERABLE_RE =
  /(程序|代码|脚本|网页|页面|网站|工具|系统|应用|插件|游戏|api|html|css|javascript|python|c\+\+|生成器|组件|界面|窗口|app)/i;

/** UI 增量修改：「给首页加一个搜索框」这类没有大词、但确实是改界面的需求 */
const UI_ADD_RE =
  /(给|在|往)[^。；\n]{0,12}(首页|页面|界面|窗口|项目|程序|表单|导航|菜单|列表|卡片)[^。；\n]{0,12}(加|添加|增加|新增|去掉|移除|删掉|改|换)|((加|添加|新增)(一个|个)?[^。；\n]{0,10}(框|按钮|菜单|页面|模块|功能|入口|图标|卡片|列表))/i;

/**
 * 统一意图分类（同步、确定性、可单测）：
 * 1. 创建 / 修改优先于构建，避免「写代码并编译」被截成只编译旧项目；
 * 2. 显式构建指令优先于长文本聊天判定；
 * 3. 分析优先于强代码信号：确保「分析一下这段代码」不会变成生成任务；
 * 4. 强代码信号（动词 + 交付物）一律 CREATE，绝不掉进纯聊天分支；
 * 5. 没有明确执行信号时一律 CHAT，绝不靠猜测触发工具链。
 *
 * #22 统一优先级表：真正的动作裁决交给 P0 `classifyIntent`（唯一事实源），
 * 本函数不再维护第二套优先级。只有两种情况下才回退下面的本地铁律：
 *   ① P0 不确定（confidence < 70）——「只打名词」「技术名词前置」等 P0 认不出的表述；
 *   ② P0 判 question / lookup——这类句子是否真的要干活，仍由强代码信号决定
 *      （例如「能不能做个计算器」是请求，不能只回话）。
 */
export function classifyUserIntent(
  text: string,
  /** 副脑结果（可选）：置信度 ≥70 时并入动作裁决，补规则拿不准的句子 */
  brain?: BrainActionHint | null,
): UserIntent {
  // 平台附加的「本次操作目标」只描述作用对象，不参与意图判定。
  // 否则其护栏文案「不要改动…当前构建项目」会被 BUILD 动词命中，误编译旧产物。
  const t = stripTargetBlock(String(text || "")).trim();
  if (!t) return "CHAT";
  // 铁律：本地代码/页面绝对路径仍是执行任务，绝不判 CHAT；
  // 但「把 D:\main.cpp 的循环改成 while」是修改，不能一刀切判成 BUILD。
  if (LOCAL_SOURCE_FILE_RE.test(t)) {
    if (
      MODIFY_PREFIX_RE.test(t) ||
      MODIFY_OBJECT_RE.test(t) ||
      UI_STYLE_TWEAK_RE.test(t) ||
      /(修复|修改|优化|重构|调整|新增|添加|完善|更新|改造|改成|改为)/.test(t)
    ) {
      return "MODIFY";
    }
    return "BUILD";
  }
  // 写盘动作词：明确要求落盘就是执行任务，优先于 P0 的 chat 兜底，严禁判 CHAT。
  if (WRITE_FILE_ACTION_RE.test(t)) return "CREATE";
  // 删除具体文件：执行任务（走 delete_entry → 隔离区），严禁判 CHAT。
  if (DELETE_FILE_ACTION_RE.test(t)) return "CREATE";
  // 移动/改名具体文件：执行任务（走 move_file / rename_file），严禁判 CHAT。
  if (MOVE_FILE_ACTION_RE.test(t)) return "CREATE";
  // 统一优先级表：P0 有把握时直接采用它的结论（两套规则从此同一口径）。
  // 副脑结果（若有）已在 classifyIntent 内并入动作裁决。
  const p0 = classifyIntent(t, brain);
  if (p0.confidence >= 70 && p0.action !== "question" && p0.action !== "lookup") {
    if (p0.action === "create") return "CREATE";
    if (p0.action === "modify") return "MODIFY";
    if (p0.action === "build") return "BUILD";
    if (p0.action === "analyze") return "ANALYZE";
    return "CHAT";
  }
  // 写作类需求（自我介绍/文案/简历）不是写代码；只有同时出现代码交付物才按 CREATE 处理。
  if (WRITING_ONLY_RE.test(t) && !CODE_DELIVERABLE_RE.test(t)) return "CHAT";
  if (CREATE_PREFIX_RE.test(t) || CREATE_BUILD_OBJECT_RE.test(t)) return "CREATE";
  if (
    MODIFY_PREFIX_RE.test(t) ||
    MODIFY_OBJECT_RE.test(t) ||
    UI_STYLE_TWEAK_RE.test(t) ||
    UI_ADD_RE.test(t)
  )
    return "MODIFY";
  if (BUILD_PREFIX_RE.test(t) || BUILD_OBJECT_RE.test(t)) return "BUILD";
  if (isAnalyzeIntent(t)) return "ANALYZE";
  if (CODE_REQUEST_RE.test(t)) return "CREATE";
  return "CHAT";
}

/**
 * 纯寒暄 / 致谢 / 身份询问：短句也应当只回话，不进开发流水线。
 * 放宽：只要句子**开头**是问候/身份问，后面可以跟逗号/顿号/空格 + 续句。
 * 排除：问候后面直接跟创建动词（「你好 世界」这种 Hello World 是真需求，不是闲聊）。
 */
const GREETING_RE =
  /^(你好|您好|hi|hello|在吗|在不在|谢谢|多谢|辛苦了|早上好|晚上好|你是谁|你能做什么|请问)/i;

/** 识别纯闲聊回合，三模式共用（总控 / agent 的唯一闲聊闸门）。
 *
 * 为什么不直接用 classifyUserIntent(text) === "CHAT"：
 *   专业 / 儿童模式的用户习惯只打一个名词（如「贪吃蛇」「数据大屏」）就要求出码，
 *   这类极短输入虽然被 P0 判成 chat(55)，但其实是「省略了动词」的创建请求，
 *   必须交给既有网页流水线，不能误伤成纯对话。
 *
 * 真正该拦截成对话的，只有这三类：
 *   ① 长段纯文本且「开头 400 字」没有任何执行信号（粘贴技术分析文本的典型场景）；
 *   ② 明确的寒暄 / 致谢 / 身份询问（允许后面跟逗号续句）；
 *   ③ P0 classifyIntent 判 action=chat 且 confidence ≥ 70（有明确闲聊信号，不会只是缺动词）。
 */
export function isPureChatTurn(
  text: string,
  /** 副脑结果（可选）：副脑判 chat 且置信度 ≥70 时，连"只打名词"也可以判闲聊 */
  brain?: BrainActionHint | null,
): boolean {
  const t = String(text || "").trim();
  if (!t) return false;
  // ① 问平台自身（能否进化 / 有没有意识）→ 纯对话，先于任何执行信号判定
  if (isMetaSelfQuestion(t)) return true;
  // ② 长文无执行信号 → 讨论/说明文本
  if (isChatOnlyIntent(t)) return true;
  // ② 先看 classifyUserIntent：不是 CHAT 就继续往下走（明确 CREATE/MODIFY/BUILD/ANALYZE 一律放行）
  const intent = classifyUserIntent(t, brain);
  if (intent !== "CHAT") return false;
  // ③ 问 P0：它的 greetings/chat 分支已经带了「问候后是否跟代码请求」的判断，
  //    所以直接信 P0 的结论——chat(confidence ≥ 70) 就是真闲聊。
  const p0 = classifyIntent(t, brain);
  if (p0.action === "chat" && p0.confidence >= 70) return true;
  // 兜底：classifyUserIntent = CHAT 但 P0 也拿不准（confidence < 70）→ 大概率是「只打名词」，放行流水线
  return false;
}

/* ---------------- 复杂任务拆解 ---------------- */

/** 行首枚举：1. / 1、/ 1) / （1）/ ① / - / * / • */
const ENUM_LINE_RE = /^\s*(?:\d{1,2}[.、)）]|[(（]\d{1,2}[)）]|[①②③④⑤⑥⑦⑧⑨⑩]|[-*•·])\s*(.+)$/;

/** 自然语序子任务必须含动作动词，否则只是普通长句，不拆 */
const SEQ_ACTION_RE =
  /(修复|修改|优化|重构|调整|新增|添加|完善|更新|改造|改成|改为|删除|去掉|打包|编译|构建|部署|生成|创建|写|做|实现|开发|制作|测试|运行|安装|上传|下载|分析|检查|设计|接入|集成|迁移|发布|替换|升级)/;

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

  if (items.length < 2) {
    // 自然语序复合意图（I-L5）：「先修复编译错误，再把界面改成深色，最后打包成 exe」
    // 只在「标点 + 顺序词」处切，且每段都必须含动作动词——宁可不拆，也不把正常长句切碎。
    const parts = src
      .split(/[，,；;]\s*(?=(?:再|然后|随后|接着|接下来|最后|其次|之后|下一步|顺便|同时))/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length >= 2 && parts.length <= max && parts.every((p) => SEQ_ACTION_RE.test(p))) {
      items = parts;
    }
  }

  const cleaned = [
    ...new Set(
      items.map((s) =>
        s
          .replace(/^(?:先|首先|再|然后|随后|接着|接下来|最后|其次|之后|下一步|顺便|同时)[，,、\s]*/, "")
          .replace(/[。.；;，,\s]+$/, "")
          .trim(),
      ),
    ),
  ].filter((s) => s.length >= 4 && s.length <= 120);
  return cleaned.length >= 2 ? cleaned.slice(0, max) : [];
}

// ============================================================================
// P2 · 需求可执行性预检（Execution Preflight）：网页 AI 能做吗？
// ============================================================================
//
// 用户说「帮我操作电脑 / 打开记事本 / 点一下屏幕」→ 网页 AI 只在浏览器沙盒里，
// 碰不到操作系统，白跑一轮还以为系统坏了。这个函数**纯规则、零 token**，
// 在提交前就拦住，给用户明确引导：切开发者模式（本地 SendInput 全链路）。
//
// 三种结论：
//   "web"     — 纯生成代码 / 网页交互，网页 AI 能搞定（写代码、网页自动化、H5 页面……）
//   "desktop" — 必须在操作系统层执行（启动/关闭软件、文件管理、鼠标键盘、剪贴板）
//   "hybrid"  — 两者都要（打开软件 → 操作界面 → 存盘；或涉及 .exe 打包 + 配置注册表）
//
// 识别优先级：desktop > hybrid > web
//   只要有 OS 操作词就不可能是纯 web；代码生成词 + OS 操作词 → hybrid；
//   纯代码生成词 → web。
//
// 单测见底部 describe("classifyExecutionMode")。

/** 需求可执行性：网页 AI / 本地开发者模式 / 混合 */
export type ExecutionMode = "web" | "desktop" | "hybrid";

/**
 * OS 操作关键词 —— 覆盖最常见的「操作系统级操作」，命中即认定 desktop-only / hybrid。
 * 故意宽松：宁可把"启动 Chrome 打开网页"判 hybrid，也不要把真 OS 操作漏判成 web 白跑。
 *
 * 分组逻辑（互相 OR）：
 *   A. 动词 + 名词组：显式动作词（打开/启动/关闭/按/拖拽/移动/删除）+ 名词组（软件/窗口/文件/快捷键）
 *      这是主力规则，覆盖 80% 场景
 *   B. 名词 + 名词：直接点名系统程序（regedit/记事本/控制面板/命令提示符）
 *   C. 路径/盘符：C:\、Program Files、桌面、文档、下载 等绝对路径
 *   D. 系统状态词：关机/重启/锁屏/静音/截屏/休眠
 *   E. 明确提"操作系统/电脑/桌面 + 操作"
 */
const DESKTOP_KEYWORDS: RegExp[] = [
  // A1. 启动 / 关闭（动词 + 名词，顺序灵活）
  /(打开|启动|运行|关掉|关闭|退出|停止|结束)\s*(记事本|命令提示符|cmd|powershell|终端|黑框|Chrome?|Edge?|Firefox|QQ|微信|钉钉|飞书|WPS|Office|Word|Excel|PPT|Outlook|Notepad\+\+|VS\s*Code|VSCode|Steam|Photoshop|After\s*Effects|Adobe|AutoCAD|Docker|\.exe|软件|程序|应用|工具|浏览器)/i,
  /(记事本|命令提示符|cmd|powershell|Chrome?|Edge?|QQ|微信|钉钉)\s*(打开|启动|运行|关掉|关闭|退出|停止)/i,
  // A2. 窗口操作（窗口词 + 操作词；或应用名 + 窗口操作词）
  /(窗口|把.+窗口.+)(最小化|最大化|还原|置顶|前置|切到|切回|隐藏|显示|关闭|拖动|移动|调整大小)/i,
  /(切到|切回|切换到).+(窗口|程序|软件|记事本|浏览器|Chrome|QQ|微信|钉钉|飞书)/i,
  /(把|将|给).*?(记事本|浏览器|Chrome|QQ|微信|钉钉|飞书|WPS|Office|Word|Excel|Photoshop|Docker|Steam).*?(最小化|最大化|置顶|前置|隐藏|显示|关闭)/i,
  // A3. 键盘 / 快捷键
  /\b(按|按下|敲|点击)\s*(键|按键|组合键|快捷键|按钮)/i,
  /(ctrl|alt|shift|win)\s*\+\s*(c|v|x|z|s|a|t|w|d|f|r|esc|enter|tab)\b/i,
  /(剪贴板|复制粘贴|复制到剪贴板|粘贴到|复制一下|粘贴一下)/i,
  // A4. 鼠标 / 光标
  /(鼠标|光标|滚轮|拖拽|拖放|拖动|左键|右键|双击|单击)(移动|移到|拖到|点击|操作|控制)?/i,
  /(屏幕|桌面).+(点击|操作|控制)/i,
  // A4b. 桌面/电脑上已打开的软件 + 做设计/排版（「桌面打开的 cdr 软件进行海报排版」）：
  // 操作**已运行**的桌面软件，不是生成代码。副脑-first 为主，正则只做兜底。
  /(桌面|电脑上|屏幕上)(已|已经|正在)?(打开|运行|开着)?的?.{0,24}(软件|程序|应用|工具|窗口).{0,40}(进行|做|排版|设计|编辑|处理|制作|弄)/i,
  // A4c. 点名「用 X 桌面软件做 Y」（「用cdr排一个海报」「用PS做张图」）——操作桌面软件，
  // 不是生成代码；编程语言（C++/Python/HTML）不在此列，仍按 code。
  /用\s*(cdr|coreldraw|photoshop|ps|illustrator|premiere|indesign|wps|office|word|excel|ppt|powerpoint)\b\s*(软件|程序|工具|设计软件)?\s*(排|做|设计|编辑|处理|制作|弄|搞)/i,
  // 反向语序：「点击屏幕上的登录按钮」
  /(点击|按下|点开|操作|控制).*(屏幕|桌面)/i,
  // A5. 文件系统操作
  /(文件|文件夹|目录).+(重命名|移动|删除|复制|剪切|解压|压缩)/i,
  /(重命名|移动|删除|复制|剪切|解压|压缩).+(文件|文件夹|目录|垃圾)/i,
  // A6. 桌面快捷方式 / 图标：用户常只回一句名词补全上一轮（「是桌面上的 CorelDRAW 快捷方式图标」），
  //     这类回答必须继续走桌面通道，不能被判成闲聊后只回话。
  /(桌面|开始菜单).{0,24}(快捷方式|图标|\.lnk)/i,
  /(快捷方式|图标).{0,24}(桌面|开始菜单|双击)/i,
  /\.lnk\b/i,
  // A6b. 「搜索/查找/列出 桌面（电脑/本机）上的软件」= 查本机已装软件（software_list 闭环）。
  // 真机 12-12：这句原被判成 web/CHAT → 模型没有桌面工具，只回「你自己去搜快捷方式」，随后空转卡死。
  // 注意只认「找/列/看」类动词 + 软件名词，不碰「做/写/开发 桌面软件」这类编码需求（含 code 词走 hybrid）。
  /(搜索|搜寻|查找|找|列出|列一下|看看|查看|看下).{0,8}(桌面|电脑|本机|机器|系统).{0,6}(软件|程序|应用)/i,
  /(桌面|电脑|本机|机器).{0,6}(上|里|中)?的?.{0,6}(软件|程序|应用)(有|装了|安装)/i,
  /(装了|安装了|装了哪些|安装了哪些|有哪些).{0,10}(软件|程序|应用)/i,
  // B. 系统程序 / 工具
  /\b(tasklist|taskkill|sc\s+stop|sc\s+start|net\s+stop|net\s+start|msiexec|regedit|gpedit|hosts\s*文件|控制面板|设备管理器|任务管理器|服务管理器|磁盘管理|资源管理器|网络连接)/i,
  // G. 路径 / 盘符（去掉末尾 \b —— 中文边界和 \b 不兼容）
  /\b(c:\\|d:\\|e:\\|program\s*files|appdata|users|public|documents|downloads|桌面|文档|下载)/i,
  // D. 系统状态操作
  /(休眠|睡眠|锁屏|关机|重启|注销|登出|待机)/i,
  /(屏幕截图|截一下屏|截屏|录屏|录一下屏|拍屏)/i,
  /(安装驱动|驱动更新|驱动安装)/i,
  /(网络设置|ip\s*地址|防火墙|ping|tracert|netstat)/i,
  /(声音设置|音量|静音|麦克风|音频设备)/i,
  // E. 明确提"操作系统/电脑/桌面" + "操作"（两种顺序都算，用 .* 允许零字符间隔）
  /(操作系统|电脑|桌面).*(操作|控制|管理|设置)/i,
  /(操作|控制|管理).*(操作系统|电脑|桌面)/i,
  /\bos\s*操作|system\s*操作|desktop\s*操作/i,
  // F. 直接点名 OS 动作 + 代词（"运行它" / "打开一下"）—— hybrid 兜底
  /(运行|执行|打开|启动)(它|这个|那个|一下)/i,
  /(帮我|请|麻烦).*(操作|控制|点开|打开|关掉|关闭)/i,
  // 🔧 V8.5 运维/部署类（部署网关、装服务、配端口）—— 本质是 OS 操作，网页 AI 干不了
  /(部署|搭建|安装|配置|配置).*(网关|服务|服务器|8787|8788|端口|daemon|后台|守护进程)/i,
  /(网关|服务|守护进程).*(部署|搭建|安装|启动|运行)/i,
  /\b(8787|8788|8789|8790)\b/i,  // 裸端口号：用户提端口大概率是网关/服务运维
  // 🔧 V8.5 PowerShell / cmd 执行（比 A1 更精准——用户明确要执行命令）
  /(执行|跑|运行).*(powershell|cmd|命令|脚本|bat|ps1)/i,
];

/** 纯代码 / 网页生成意图词（命中 + 未命中 DESKTOP_KEYWORDS → 纯 web） */
const CODE_ONLY_KEYWORDS: RegExp[] = [
  /\b(c\+\+|\.cpp|\.h\b|\.hpp\b|cpp17|cpp20|visual\s*studio|vc\+\+)\b/i,
  /\b(python|\.py\b|pytest|pip\s+install|flask|django|fastapi|pyinstaller|tkinter|pyqt)\b/i,
  /\b(html|\.html\b|javascript|\.js\b|\.ts\b|vue|react|svelte|angular|tailwind|css|\.css\b)\b/i,
  /(写|做|制作|生成|开发|构建|编译|打包|弄|实现|搭|造).+(游戏|应用|程序|组件|网页|页面|插件|工具|脚本|小程序|网站|系统|软件|app|api|dashboard|看板|数据大屏)/i,
  /(贪吃蛇|俄罗斯方块|扫雷|2048|计算器|浏览器扩展|chrome\s*extension|vs\s*code\s*插件|vscode\s*extension)/i,
  // V8.6：服务端/守护进程是代码任务，不能被 L1 的「后台/守护进程」OS 词误判为纯桌面操作
  /(守护进程|后台服务|daemon|服务端|微服务|中间件|反向代理)/i,
];

/** 快速命中：只扫文本前 300 字（够识别意图，整段扫反而会被代码片段里的关键词误伤） */
function head(text: string, n = 300): string {
  return text.slice(0, n);
}

/**
 * 需求可执行性判定（纯函数，零副作用，便于单测）。
 *
 * 判定规则（优先级从高到低）：
 *   ① 命中 DESKTOP_KEYWORDS 且未命中任何 CODE_ONLY_KEYWORDS → "desktop"
 *   ② 同时命中 DESKTOP_KEYWORDS 和 CODE_ONLY_KEYWORDS → "hybrid"（两边都要）
 *   ③ 命中 CODE_ONLY_KEYWORDS 但未命中 DESKTOP_KEYWORDS → "web"
 *   ④ 两者都未命中 → "web"（保守：不阻断，让网页 AI 先试）
 */
export function classifyExecutionMode(
  text: string,
  /** 副脑结果（可选）：副脑判 desktop（操作真实 OS/窗口/键鼠/已装软件）且高置信（≥70）时，
   * 即使正则漏判也按桌面操作接管——「最大概率理解意图」：判断权交给大模型语义理解，
   * 正则只做断网/低置信兜底，不再让关键词表抢跑。 */
  brain?: BrainActionHint | null,
): ExecutionMode {
  const h = head(String(text || ""));
  if (!h.trim()) return "web";

  // 副脑-first：大模型明确理解是桌面操作且够自信 → 直接 desktop，正则降为兜底。
  // 关键：覆盖「已经运行在桌面上」「打开它」「用 CorelDRAW 搞张传单」这类
  // 正则漏判/无动词的桌面续话与语义句（真机 12-11 反复复现）。
  if (brain?.intent_type === "desktop" && (brain.confidence ?? 0) >= 70) {
    return "desktop";
  }

  // 删除具体文件应走 delete_entry 工具闭环（.wte-quarantine 隔离区 + 审计），
  // 而不是被 A5 判成「打开桌面/文件管理器」的 OS 桌面操作——后者用 SendInput 模拟，
  // 既不产生隔离区，又要 computer_use 审批，真机实测删个废文件也删不掉。
  if (DELETE_FILE_ACTION_RE.test(h)) return "web";
  // 移动/改名具体文件应走 move_file / rename_file 工具闭环，不是桌面拖动操作。
  if (MOVE_FILE_ACTION_RE.test(h)) return "web";

  const hasDesktop = DESKTOP_KEYWORDS.some((re) => re.test(h));
  const hasCode = CODE_ONLY_KEYWORDS.some((re) => re.test(h));

  if (hasDesktop && !hasCode) return "desktop";
  if (hasDesktop && hasCode) return "hybrid";
  return "web";
}

/**
 * 解释器：为什么判了这个 mode？返回给前端作为引导条的原因说明。
 * 纯函数 + 可测；未命中关键词时返回通用说明。
 */
export function explainExecutionMode(mode: ExecutionMode, text: string): string {
  const h = head(String(text || ""));
  const reasons: string[] = [];
  for (const re of DESKTOP_KEYWORDS) {
    const m = h.match(re);
    if (m && m[0] && !reasons.includes(m[0])) reasons.push(m[0]);
    if (reasons.length >= 3) break;
  }
  switch (mode) {
    case "desktop":
      return reasons.length
        ? `检测到操作系统级操作关键词：${reasons.join(" / ")} —— 网页 AI 只在浏览器沙盒里，碰不到真实电脑。`
        : "检测到操作系统级操作需求 —— 网页 AI 只能在浏览器沙盒里运行，无法启动软件、操作鼠标键盘或管理文件。";
    case "hybrid":
      return reasons.length
        ? `既有代码生成又有 OS 操作（${reasons.join(" / ")}） —— 需要先走开发者模式拿到 SendInput 能力。`
        : "既有代码生成又有操作系统操作 —— 建议用开发者模式，SendInput 全链路能同时满足。";
    case "web":
      return "这是纯代码 / 网页交互任务 —— 网页 AI 能搞定。";
  }
}

export interface WebTargetPick {
  target: string;
  /** 给用户看的 [Router] 提示文案 */
  msg: string;
  /** 命中的意图词 */
  words: string[];
}

/**
 * 🧠 V8.5 统一意图分析入口 —— 3 模式（儿童/专业/开发者）共享一份意图识别逻辑，
 * 只在"分派"环节按模式分叉。返回结构化分析结果：mode（执行通道）+ skill（技能）+ reason（命中解释）。
 *
 * 优先级瀑布（短路返回）：
 *   L1 OS 硬拦 → L2 网页 AI 硬拦 → L3 技术栈硬锁 → L4 交付形态 → L5 兜底 cpp_console
 *
 * 纯函数 + 可测 + 零副作用，不调 async、不碰 store、不调 API。
 */
export type DispatchedMode = "web" | "developer" | "hybrid";

export interface IntentAnalysis {
  /** 执行通道：web（网页 AI 托管）/ developer（开发者模式直连）/ hybrid（混合） */
  mode: DispatchedMode;
  /** 建议挂载的技能 name（为空表示无匹配） */
  skill: string;
  /** 中文解释，给用户看日志 */
  reason: string;
  /** 优先级层 L1~L5 */
  layer: string;
  /** 命中的关键词（给调试用） */
  matched: string[];
}

const WEB_AI_HARD_RE = /(用千问|用豆包|用deepseek|用通义|找网页ai|网页ai|浏览器帮我|在网页里)/i;
const QT_INTENT_RE = /\b(qt6?|qt\s*quick|qml)\b/i;
// C++ / C# 末尾是符号，不能用 \b 收尾（\b 在 "+" 与非单词字符之间不成立）。
const CPP_INTENT_RE = /(c\+\+|csharp|c#|g\+\+|win32|mfc|atl|(?<![a-z])cpp(?![a-z]))/i;
const PY_INTENT_RE = /\b(python|\.py\b|pip|pandas|numpy|tensorflow|pytorch)\b|爬虫|pyqt|pyside|pygame/i;
// 库名常带版本号（PyQt5 / PySide6），末尾 \b 在「字母→数字」之间不成立，必须允许数字后缀。
const PY_GUI_INTENT_RE = /\b(pyqt\d*|pyside\d*|pygame\d*|tkinter|wxpython|kivy)\b/i;
const HTML_CODE_INTENT_RE =
  /\b(html|css|javascript|typescript|react|vue|svelte|tailwind|node\.?js)\b|网页|前端|网站|官网|主页|落地页|着陆页|博客|商城|h5/i;

/**
 * 3 模式统一意图分析（纯函数）。
 * @param text 用户原始需求
 * @param available 可用技能列表（技能路由需要知道"有没有装"）
 * @returns 结构化分析结果
 */
function analyzeIntentBase(text: string, available: string[]): IntentAnalysis {
  const t = text.trim();
  if (!t) {
    return { mode: "web", skill: "", reason: "空需求，默认 web", layer: "L0", matched: [] };
  }
  const matched: string[] = [];
  const has = (name: string) => available.includes(name);
  const mode = classifyExecutionMode(t); // "web" | "desktop" | "hybrid"

  // ── L1 OS 硬拦（desktop + 不是 hybrid） ──
  if (mode === "desktop") {
    const reason = explainExecutionMode("desktop", t);
    return { mode: "developer", skill: "", reason, layer: "L1 OS硬拦", matched };
  }
  // ── L2 网页 AI 硬拦 ──
  if (WEB_AI_HARD_RE.test(t)) {
    matched.push(...(t.match(WEB_AI_HARD_RE) ?? []));
    return {
      mode: "web",
      skill: "",
      reason: "用户明确要求网页 AI 通道",
      layer: "L2 网页AI硬拦",
      matched,
    };
  }
  // ── L3 技术栈硬锁（Qt / C++ / Python） ──
  if (QT_INTENT_RE.test(t)) {
    matched.push(...(t.match(QT_INTENT_RE) ?? []));
    return {
      mode: "web", // Qt 3D 用网页 AI 生成 HTML → web_exe 套壳 .exe
      skill: has("cpp_qt") ? "cpp_qt" : has("cpp_gui") ? "cpp_gui" : "",
      reason: "Qt 框架特征（桌面原生 GUI + 3D 都能画）",
      layer: "L3 技术栈",
      matched,
    };
  }
  if (CPP_INTENT_RE.test(t)) {
    matched.push(...(t.match(CPP_INTENT_RE) ?? []));
    const target =
      /(控制台|黑框|console)/i.test(t) && has("cpp_console")
        ? "cpp_console"
        : has("cpp_gui")
          ? "cpp_gui"
          : has("cpp_console")
            ? "cpp_console"
            : "";
    return {
      mode: "developer", // C++ 必须本地编译
      skill: target,
      reason: "点名 C++ 语言",
      layer: "L3 技术栈",
      matched,
    };
  }
  if (PY_INTENT_RE.test(t)) {
    matched.push(...(t.match(PY_INTENT_RE) ?? []));
    const target =
      PY_GUI_INTENT_RE.test(t) && has("python_gui")
        ? "python_gui"
        : has("python")
          ? "python"
          : "";
    return {
      mode: "developer", // Python PyInstaller 打包 .exe 必须本地
      skill: target,
      reason: "点名 Python 语言",
      layer: "L3 技术栈",
      matched,
    };
  }

  // ── L4 领域语义（点名领域 + 隐含技术栈 → 优先级高于 L5 交付形态里的视觉词） ──
  // 🔧 V8.5 知识技能：书籍/文档 → Agent Skill（book-to-skill）
  // 识别「把这本书/这份 PDF 变成技能/知识库」这类诉求，路由到知识通道，
  // 绝不让它掉进代码生成（否则会去编译一本 Markdown）。
  const BOOK_SKILL_RE =
    /(book.?to.?skill|把.{0,12}(书|书籍|电子书|pdf|epub|文档|资料|论文).{0,12}(变成|转成|做成|整理成|生成|变为).{0,8}(技能|skill|知识库)|拆书|书籍.{0,6}(技能|知识库)|文档.{0,6}(技能|知识库))/i;
  if (BOOK_SKILL_RE.test(t) && has("book_to_skill")) {
    matched.push(...(t.match(BOOK_SKILL_RE) ?? []));
    return {
      mode: "developer",
      skill: "book_to_skill",
      reason: "书籍/文档 → Agent Skill 转换（知识通道，不编译）",
      layer: "L4 领域语义",
      matched,
    };
  }

  // 🔧 V9.6 文档交付：PPT / 演示文稿 → ppt_maker（本机 WPS COM，生成可编辑 pptx）
  // 为什么必须在这里拦一手：真机实测「做个汇报PPT」会掉进 L5 兜底的 mobile_web，
  // 被当成 H5 网页去出码，或者进网页 AI → g++ 的代码链路（PPT 根本不是代码任务）。
  // 交付物是 .pptx 文档 ⇒ 只能走本机 COM 落盘，与 book_to_skill 同属「文档通道」。
  const PPT_MAKER_RE =
    /(ppt|pptx|幻灯片|演示文稿|演示稿|汇报材料|路演稿|答辩稿|述职报告|培训课件|项目复盘|客户方案|powerpoint)/i;
  const PPT_MAKER_NEG_RE =
    /(ppt播放器|ppt解析|ppt插件|读取ppt|解析ppt|批量提取|批量导出ppt|ppt转图片脚本|播放器)/i;
  if (PPT_MAKER_RE.test(t) && !PPT_MAKER_NEG_RE.test(t) && has("ppt_maker")) {
    matched.push(...(t.match(PPT_MAKER_RE) ?? []));
    return {
      mode: "developer",
      skill: "ppt_maker",
      reason: "文档交付：PPT 演示文稿（本机 WPS COM 生成可编辑 pptx，先判场景再拆页）",
      layer: "L4 领域语义",
      matched,
    };
  }

  // 🔧 V8.5 新增：运维部署 / 数据分析 / 游戏服务端
  // 纯运维操作（部署网关/端口）已经被 L1 OS 硬拦 → mode=developer。
  // 这里只处理"写代码来做领域事"的情况：用户说"写个守护进程 exe" → 命中 cpp；
  // "写个数据分析脚本" → 命中 python（即使没点名 Python）；
  // "写个游戏匹配服务器" → 命中 cpp_console。
  const OPS_DEPLOY_CODE_RE =
    /(守护进程|后台服务|daemon|反向代理|中间件|网关.*实现|服务器.*exe|服务端.*程序)/i;
  const DATA_ANALYSIS_RE =
    /(数据分析|数据清洗|数据挖掘|BI\b|统计分析|可视化图表|jupyter|数据报表|数据建模|机器学习|深度学习|pandas|numpy|scipy|sklearn|scikit)/i;
  const GAME_SERVER_RE =
    /(游戏服务器|游戏服务端|房间服务器|匹配服务器|游戏网关|MMO|MOBA|Netty|KCP|游戏后端|联机游戏.*后端)/i;

  // 运维部署（代码类）→ cpp_console（守护进程/服务端天然 C++）
  if (OPS_DEPLOY_CODE_RE.test(t)) {
    matched.push(...(t.match(OPS_DEPLOY_CODE_RE) ?? []));
    const target =
      has("cpp_console") ? "cpp_console" : has("cpp_gui") ? "cpp_gui" : "";
    if (target) {
      return {
        mode: "developer",
        skill: target,
        reason: "运维部署领域（守护进程/服务端 → C++ 控制台）",
        layer: "L4 领域语义",
        matched,
      };
    }
  }
  // 数据分析 → python_gui（带界面）或 python（纯脚本）
  if (DATA_ANALYSIS_RE.test(t)) {
    matched.push(...(t.match(DATA_ANALYSIS_RE) ?? []));
    // 带界面/BI/可视化图表 → python_gui；纯分析 → python
    const wantGui = /(BI\b|可视化|图表|看板|界面|桌面应用|GUI|Jupyter)/i.test(t);
    const target =
      wantGui && has("python_gui")
        ? "python_gui"
        : has("python")
          ? "python"
          : "";
    if (target) {
      return {
        mode: "developer", // Python 打包 .exe 必须本地
        skill: target,
        reason: `数据分析领域（${wantGui ? "带 GUI → python_gui" : "脚本 → python"}）`,
        layer: "L4 领域语义",
        matched,
      };
    }
  }
  // 游戏服务端 → cpp_console（高频低延迟天然 C++）
  if (GAME_SERVER_RE.test(t)) {
    matched.push(...(t.match(GAME_SERVER_RE) ?? []));
    const target =
      has("cpp_console") ? "cpp_console" : has("cpp_gui") ? "cpp_gui" : "";
    if (target) {
      return {
        mode: "developer",
        skill: target,
        reason: "游戏服务端领域（高频低延迟 → C++ 控制台）",
        layer: "L4 领域语义",
        matched,
      };
    }
  }

  // 🔧 V8.5 新增领域：区块链/Web3、Go 微服务后端、嵌入式物联网
  // 高星 GitHub 模板已内置到 skills.rs（rust_web3.md / go_backend.md / embedded_c.md）
  const BLOCKCHAIN_WEB3_RE =
    /(区块链|web3|defi|智能合约|以太坊|solidity|solana|polygon|zk-?rollup|跨链|锚定币|稳定币|gas费|合约部署|foundry|anchor|evm)/i;
  // 中文词尾不能用 \b 收尾（CJK 在 JS 里算非单词字符，\b 会失效）。
  const GO_MICROSERVICE_RE =
    /(go\s*(backend|服务端|后端|微服务|api|接口))|(gin\.|fiber\.|gRPC|go-?zero|protobuf|go\.mod|golang)/i;
  const EMBEDDED_IOT_RE =
    /(嵌入式|物联网|stm32|esp32|arduino|freeRTOS|cmsis|平台io|platformio|固件|烧录|交叉编译|arm-?none-?eabi|硬件驱动|外设)/i;

  // 区块链/Web3 → rust_web3（有 Rust skill）或 cpp_console（无 Rust skill 兜底）
  if (BLOCKCHAIN_WEB3_RE.test(t)) {
    matched.push(...(t.match(BLOCKCHAIN_WEB3_RE) ?? []));
    const target = has("rust_web3") ? "rust_web3" : has("cpp_console") ? "cpp_console" : "";
    return {
      mode: "developer",
      skill: target,
      reason: target === "rust_web3"
        ? "区块链/Web3 领域（→ rust_web3，Foundry + Solidity + Rust）"
        : "区块链/Web3 领域（rust_web3 未启用，兜底 cpp_console；建议装 Rust）",
      layer: "L4 领域语义",
      matched,
    };
  }
  // Go 微服务后端 → go_backend（有 Go skill）或 cpp_console（兜底）
  if (GO_MICROSERVICE_RE.test(t)) {
    matched.push(...(t.match(GO_MICROSERVICE_RE) ?? []));
    const target = has("go_backend") ? "go_backend" : has("cpp_console") ? "cpp_console" : "";
    return {
      mode: "developer",
      skill: target,
      reason: target === "go_backend"
        ? "Go 微服务后端领域（→ go_backend，gin/fiber/go-zero）"
        : "Go 微服务后端领域（go_backend 未启用，兜底 cpp_console；建议装 Go）",
      layer: "L4 领域语义",
      matched,
    };
  }
  // 嵌入式物联网 → embedded_c（有 C skill）或 cpp_console（兜底）
  if (EMBEDDED_IOT_RE.test(t)) {
    matched.push(...(t.match(EMBEDDED_IOT_RE) ?? []));
    const target = has("embedded_c") ? "embedded_c" : has("cpp_console") ? "cpp_console" : "";
    return {
      mode: "developer",
      skill: target,
      reason: target === "embedded_c"
        ? "嵌入式/物联网领域（→ embedded_c，STM32/ESP32/Zephyr）"
        : "嵌入式/物联网领域（embedded_c 未启用，兜底 cpp_console；建议装 ARM 交叉编译工具链）",
      layer: "L4 领域语义",
      matched,
    };
  }

  // ── L5 交付形态路由（resolveWebTarget 已只匹配交付词） ──
  const webTarget = resolveWebTarget(t, available);
  if (webTarget) {
    return {
      mode: "web",
      skill: webTarget.target,
      reason: webTarget.msg.replace(/^\[Router\]\s*/, ""),
      layer: "L4 交付形态",
      matched: webTarget.words,
    };
  }
  // 点名前端代码栈 → 也该走 mobile_web
  if (HTML_CODE_INTENT_RE.test(t)) {
    matched.push(...(t.match(HTML_CODE_INTENT_RE) ?? []));
    const target = has("mobile_web") ? "mobile_web" : has("web_exe") ? "web_exe" : "";
    return {
      mode: "web",
      skill: target,
      reason: "点名前端技术栈（HTML/CSS/JS/React/Vue…）",
      layer: "L4 前端技术栈",
      matched,
    };
  }
  // ── L4.5 高频领域词（V8.5.1：把「小程序 / 管理系统 / 报表图表 / 海报 / 算法 / SQL / 修 bug」
  //    这批日常需求从 L5 兜底里救出来；此前它们全部落到 cpp_console，网页需求被当成 C++ 控制台）──
  const MINIAPP_RE = /(小程序|微信小程序|支付宝小程序|抖音小程序|快应用|公众号|公众号页面)/i;
  if (MINIAPP_RE.test(t)) {
    matched.push(...(t.match(MINIAPP_RE) ?? []));
    const target = has("mobile_web") ? "mobile_web" : has("web_exe") ? "web_exe" : "";
    return {
      mode: "web",
      skill: target,
      reason: "小程序类需求 → 先产出可运行的 H5（同一份代码可套壳 APK / 小程序 WebView）",
      layer: "L4 领域语义",
      matched,
    };
  }
  const ADMIN_SYSTEM_RE =
    /(管理系统|后台管理|管理后台|后台系统|考勤|人事|库存|订单管理|工单|台账|会员管理|crm|erp|oa系统|预约|挂号|叫号|点单|订餐|记账|点餐|排班)/i;
  if (ADMIN_SYSTEM_RE.test(t)) {
    matched.push(...(t.match(ADMIN_SYSTEM_RE) ?? []));
    const board = /(大屏|看板|驾驶舱|仪表盘|dashboard)/i.test(t);
    const target = board
      ? has("bigdata_dashboard")
        ? "bigdata_dashboard"
        : has("mobile_web")
          ? "mobile_web"
          : ""
      : has("mobile_web")
        ? "mobile_web"
        : has("web_exe")
          ? "web_exe"
          : "";
    return {
      mode: "web",
      skill: target,
      reason: board ? "业务系统 + 看板形态 → 桌面大屏套壳" : "业务系统 / 管理类需求 → H5 套壳（不再落控制台）",
      layer: "L4 领域语义",
      matched,
    };
  }
  const REPORT_CHART_RE = /(报表|经营报表|统计表|周报|月报|数据图表|可视化图表|图表|统计图|曲线图)/i;
  if (REPORT_CHART_RE.test(t)) {
    matched.push(...(t.match(REPORT_CHART_RE) ?? []));
    const board = /(大屏|看板|驾驶舱|仪表盘|dashboard|可视化)/i.test(t);
    const target = board
      ? has("bigdata_dashboard")
        ? "bigdata_dashboard"
        : has("mobile_web")
          ? "mobile_web"
          : ""
      : has("mobile_web")
        ? "mobile_web"
        : "";
    return {
      mode: "web",
      skill: target,
      reason: board ? "报表 / 可视化需求 → 桌面大屏" : "报表 / 图表需求 → H5 页面（可打印可投屏）",
      layer: "L4 领域语义",
      matched,
    };
  }
  const LOGO_RE = /(logo|标志|商标|字标|图标设计|品牌标志|品牌logo|标识)/i;
  const NON_LOGO_VISUAL =
    /(海报|易拉宝|宣传单|宣传图|主视觉|banner|横幅|名片|菜单|价目表|证书|请柬|邀请函|展架|展板|长图|封面图|朋友圈图)/i;
  if (LOGO_RE.test(t) && !NON_LOGO_VISUAL.test(t) && has("logo_design")) {
    matched.push(...(t.match(LOGO_RE) ?? []));
    return {
      mode: "web",
      skill: "logo_design",
      reason: "品牌标志 / Logo 设计 → 纯矢量 SVG 四套变体 + 预览页（不走海报版式）",
      layer: "L4 领域语义",
      matched,
    };
  }
  const POSTER_VISUAL_RE = /(海报|易拉宝|宣传单|宣传图|banner|封面图|朋友圈图|logo|图标|插画|配图|主视觉|kv|名片|菜单|价目表|证书|请柬|邀请函|展架|展板|长图)/i;
  if (POSTER_VISUAL_RE.test(t)) {
    matched.push(...(t.match(POSTER_VISUAL_RE) ?? []));
    // V9.6：优先走内置「海报/视觉设计」技能（本机排版出 A4 印刷级单文件成品），
    // 不再落到 mobile_web 去出码。没装该技能才退回 web 侧技能兜底。
    const target = has("poster_design")
      ? "poster_design"
      : has("mobile_web")
        ? "mobile_web"
        : has("web_exe")
          ? "web_exe"
          : "";
    return {
      mode: "web",
      skill: target,
      reason: "平面 / 视觉设计类需求 → 出 A4 印刷级单文件海报（内联矢量、可打印可导出 PDF）",
      layer: "L4 领域语义",
      matched,
    };
  }
  const ALGO_RE = /(算法|排序|查找|动态规划|数据结构|链表|二叉树|图论|leetcode|刷题|贪心|递归|dfs|bfs|哈希表|红黑树)/i;  if (ALGO_RE.test(t)) {
    matched.push(...(t.match(ALGO_RE) ?? []));
    const target = has("cpp_console") ? "cpp_console" : has("cpp_console_utf8") ? "cpp_console_utf8" : "";
    return {
      mode: "developer",
      skill: target,
      reason: "算法 / 数据结构问题 → C++ 控制台（可编译可验证）",
      layer: "L4 领域语义",
      matched,
    };
  }
  const SQL_RE = /(sql|联表|建表|索引优化|查询语句|数据库语句|存储过程|视图)/i;
  if (SQL_RE.test(t)) {
    matched.push(...(t.match(SQL_RE) ?? []));
    const target = has("python") ? "python" : has("cpp_console") ? "cpp_console" : "";
    return {
      mode: "developer",
      skill: target,
      reason: "数据库 / SQL 需求 → Python 脚本（可连库执行、便于验证）",
      layer: "L4 领域语义",
      matched,
    };
  }
  const BUG_FIX_RE = /(修一下|修复|报错|崩溃|越界|闪退|异常|bug|bugly|运行不起来|跑不起来|编译失败)/i;  if (BUG_FIX_RE.test(t)) {
    matched.push(...(t.match(BUG_FIX_RE) ?? []));
    const webish = /(网页|页面|前端|h5|小程序|界面|样式|css|浏览器)/i.test(t);
    const target = webish
      ? has("mobile_web")
        ? "mobile_web"
        : ""
      : has("cpp_console")
        ? "cpp_console"
        : has("python")
          ? "python"
          : "";
    return {
      mode: webish ? "web" : "developer",
      skill: target,
      reason: webish ? "网页侧缺陷修复 → 沿用 H5 链路" : "运行期缺陷（崩溃 / 越界 / 报错）→ 本机调试链路",
      layer: "L4 领域语义",
      matched,
    };
  }

  // 桌面本地工具（非网页）：托盘 / 小工具 / WinForm 类诉求走 Win32 原生 GUI
  const DESKTOP_APP_RE = /(桌面小工具|桌面工具|托盘|winform|wpf|win32|系统工具|本地小工具|桌面程序|桌面软件)/i;
  if (DESKTOP_APP_RE.test(t)) {
    matched.push(...(t.match(DESKTOP_APP_RE) ?? []));
    const target = has("cpp_gui") ? "cpp_gui" : has("cpp_console") ? "cpp_console" : "";
    return {
      mode: "developer",
      skill: target,
      reason: "桌面本地工具 → Win32 原生 GUI（不套浏览器壳）",
      layer: "L4 领域语义",
      matched,
    };
  }

  // ── L5 兜底（按 mode 分流，V8.5.1 修复：web 模式绝不再回落 cpp_console）──
  // 走到这里说明上面所有专项特征都没命中。mode 恒为 web（让网页 AI 出 HTML → 套壳），
  // 因此技能也必须是 web 侧产物：大屏词 → bigdata_dashboard，其余 → mobile_web。
  // 历史 Bug：这里曾回落 cpp_console，导致「做个医院预约挂号系统」被当成 C++ 控制台实现。
  const fallbackBoard = /(大屏|看板|仪表盘|驾驶舱|可视化|dashboard)/i.test(t);
  const webFallback = fallbackBoard
    ? has("bigdata_dashboard")
      ? "bigdata_dashboard"
      : has("mobile_web")
        ? "mobile_web"
        : ""
    : has("mobile_web")
      ? "mobile_web"
      : has("web_exe")
        ? "web_exe"
        : "";
  return {
    mode: "web",
    skill: webFallback,
    reason: webFallback
      ? `未命中专项特征，web 模式兜底 ${webFallback}（H5 Web 套壳，不再回落控制台 C++）`
      : "未命中专项特征，且没有可用的 web 技能（请检查技能包安装）",
    layer: "L5 兜底",
    matched,
  };
}

/**
 * 3 模式统一意图分析入口（含 hybrid 收口）。
 *
 * 基础路由只区分「web / developer」；但只要需求同时含代码生成与 OS 操作，
 * `classifyExecutionMode` 会判 hybrid —— 这类任务必须在开发者模式里执行
 * （本地 tool loop 既能写码编译，又能经 computer_use 审批后真实操作键鼠），
 * 不能静默丢给网页 AI（网页 AI 碰不到真实电脑）。
 *
 * 因此这里统一把基础结果里的 mode 改写为 hybrid，同时保留基础路由选出的技能，
 * 让上层「先按技能准备代码，再叠加桌面能力」。
 */
export function analyzeIntent(text: string, available: string[]): IntentAnalysis {
  const base = analyzeIntentBase(text, available);
  // 纯 OS 操作已由 L1 返回 developer，不重复改写
  if (base.layer.startsWith("L1")) return base;
  if (classifyExecutionMode(text) !== "hybrid") return base;
  return {
    ...base,
    mode: "hybrid",
    reason: `混合任务（代码 + OS 操作）：${base.reason}`,
  };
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
  const board = requirement.match(BOARD_ROUTE_RE);
  // 「网页 / H5 / 可视化」是弱信号：游戏、官网、落地页、博客等通用网页需求
  // 不能被误判成数据大屏（实测：「3D 迷宫游戏网页」曾路由到 bigdata_dashboard）。
  const strongBoard =
    /(数据大屏|可视化大屏|监控大屏|大屏|数据可视化|可视化看板|数据看板|看板|驾驶舱|指挥中心|报表看板|dashboard|bi\s*看板)/i;
  const genericSite =
    /(游戏|小游戏|贪吃蛇|俄罗斯方块|扫雷|2048|迷宫|3d|2d|官网|落地页|着陆页|博客|作品集|个人主页|商城|电商|截图|图片|这张图|界面图|照片|复刻|仿制|照着|照这个|参考这个|一模一样)/i;
  // 【图片复刻铁律】带上图片 + 复刻/照着做 的诉求，产物必然是「看得到的界面」，
  // 一律锁 H5 Web 套壳（.exe / APK），绝不允许落回控制台 C++（历史 Bug：丢图 → 写 C++）。
  if (IMAGE_INTENT_RE.test(requirement) && REPLICATE_INTENT_RE.test(requirement)) {
    if (has("mobile_web")) {
      return {
        target: "mobile_web",
        msg: "[Router] 检测到「按图复刻」需求，已锁定 H5 界面产物（不落控制台程序）。",
        words: ["复刻"],
      };
    }
  }
  // 通用网页 / 游戏 / 3D：只要是「看的界面」就不是大屏，按 H5 Web 套壳走（不再要求先命中「大屏」）
  if (!strongBoard.test(requirement) && genericSite.test(requirement)) {
    if (has("mobile_web")) {
      return {
        target: "mobile_web",
        msg: "[Router] 检测到通用网页/游戏/视觉复刻需求，使用 H5 Web 套壳引擎（非数据大屏）。",
        words: [board?.[0] ?? genericSite.exec(requirement)?.[0] ?? "网页"],
      };
    }
  }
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

// ─────────────────────────────────────────────────────────────
// 意图一致性校验（用户直接在网页框输入的场景）：
// 用户绕开平台输入框、直接在网页 AI 里发需求时，平台仍要判断「生成的代码是不是他想要的东西」。
// 只做零 token 的关键词覆盖检查：核心要素一个都没命中，就把需求改写清楚重发，
// 绝不把答非所问的代码继续编译成 exe。
// ─────────────────────────────────────────────────────────────

/** 不参与一致性判断的通用词（否则「写个游戏」会要求代码里出现「游戏」二字） */
const INTENT_GENERIC = new Set([
  "游戏", "软件", "程序", "应用", "网页", "网站", "页面", "系统", "功能", "界面", "工具", "平台", "项目",
  "帮我", "给我", "写个", "写一个", "做一个", "做个", "实现", "生成", "制作", "设计", "开发", "需要",
  "一个", "可以", "能够", "要求", "简单", "好看", "漂亮", "支持", "使用", "通过", "然后", "自己", "这个", "那个",
  "app", "code", "game", "test", "demo", "main", "html", "css", "cpp", "exe", "ui",
]);

/** 中文产品名 → 代码里常见的英文标识（覆盖不到就只比中文原文） */
const INTENT_SYNONYMS: Record<string, string[]> = {
  贪吃蛇: ["snake"], 俄罗斯方块: ["tetris"], 扫雷: ["mine", "minesweeper"], 打地鼠: ["mole", "whack"],
  迷宫: ["maze"], 乒乓球: ["pong"], 飞机大战: ["plane", "shooter"], 五子棋: ["gomoku"],
  计算器: ["calculator", "calc"], 天气: ["weather"], 时钟: ["clock"], 计时器: ["timer"],
  番茄钟: ["pomodoro"], 待办: ["todo"], 备忘录: ["memo", "note"], 记账: ["expense", "ledger"],
  音乐: ["audio", "music"], 画板: ["canvas", "paint"], 地图: ["map"], 聊天: ["chat"],
  登录: ["login", "signin"], 注册: ["register", "signup"], 搜索: ["search"],
};

/** 约束 / 形容词 / 验收口径：不进「代码里必须出现」的字面关键词表 */
const INTENT_CONSTRAINT_WORDS = [
  "可用", "能用", "可用性", "支持", "必须", "需要", "不要", "禁止", "中文字体", "字体",
  "深色", "浅色", "暗色", "简洁", "好看", "美观", "漂亮", "响应式", "圆角", "动画",
  "流畅", "无障碍", "离线", "兼容", "性能", "稳定", "安全", "不崩溃", "字号", "颜色",
  "布局", "适配", "打印", "导出", "保存", "存储", "键盘", "方向键", "触屏", "可打开",
];

function isIntentConstraint(s: string): boolean {
  return INTENT_CONSTRAINT_WORDS.some((w) => s.includes(w));
}

/**
 * 约束 → 实现等价物（只做行为校验，绝不要求代码里出现原字）。
 * 例：要求「深色」时，代码写 `#1e1e1e` / `prefers-color-scheme` 同样算满足；
 * 要求「能打印」时，`window.print()` 才是实现。
 */
export const CONSTRAINT_RULES: Array<{ label: string; re: RegExp; variants: string[] }> = [
  {
    label: "中文字体",
    re: /(中文字体|字体|font)/i,
    variants: ["font-family", "@font-face", "gb2312", "微软雅黑", "simhei", "noto", "font"],
  },
  {
    label: "深色主题",
    re: /(深色|暗色|dark\s*(mode|theme)?)/i,
    variants: ["#1e1e1e", "#121212", "#111", "#1a1a", "#222", "dark", "prefers-color-scheme"],
  },
  {
    label: "响应式",
    re: /(响应式|自适应|适配手机|移动端适配)/i,
    variants: ["@media", "flex", "grid", "viewport"],
  },
  {
    label: "圆角",
    re: /圆角/i,
    variants: ["border-radius", "roundrect", "createroundrectrgn"],
  },
  {
    label: "动画",
    re: /(动画|过渡效果)/i,
    variants: ["@keyframes", "transition", "animation", "settimeout"],
  },
  {
    label: "可打印",
    re: /(能打印|可打印|打印功能|window\.print)/i,
    variants: ["window.print", "print()", "@media print"],
  },
  {
    label: "导出文件",
    re: /(导出|下载文件|保存文件)/i,
    variants: ["blob", "download", "saveas", "createobjecturl", "fwrite", "ofstream"],
  },
  {
    label: "键盘控制",
    re: /(键盘|方向键|按键控制)/i,
    variants: ["keydown", "keyup", "arrow", "getasynckeystate", "wm_keydown"],
  },
];

/** 从需求里提取真正有辨识度的要素（最多 6 个），用于判断代码是否答非所问 */
export function requirementKeywords(text: string): string[] {
  const out: string[] = [];
  const push = (w: string) => {
    const k = String(w || "").trim().toLowerCase();
    if (k.length < 2 || k.length > 8) return;
    if (INTENT_GENERIC.has(k)) return;
    if (isIntentConstraint(k)) return;
    if (out.includes(k)) return;
    out.push(k);
  };
  const src = String(text);
  // ① 已知产品名优先：核心名词不能被前面的「做一个/帮我」等修饰词挤出名单
  for (const key of Object.keys(INTENT_SYNONYMS)) {
    if (src.includes(key)) push(key);
  }
  // ② 英文标识符（snake / calculator / chart …）
  for (const m of src.match(/[A-Za-z][A-Za-z0-9_]{1,}/g) ?? []) push(m);
  // ③ 其余中文段：先认已知名词，再清洗停用词后取名词块，约束词整段跳过
  const cjk = src.match(/[\u4e00-\u9fa5]{2,}/g) ?? [];
  for (const seg of cjk) {
    const known = Object.keys(INTENT_SYNONYMS).filter((k) => seg.includes(k));
    if (known.length) {
      known.forEach(push);
      continue;
    }
    if (isIntentConstraint(seg)) continue;
    const cleaned = seg
      .replace(/(帮我|给我|写个|写一个|做一个|做个|实现|生成|制作|设计|开发|需要|要求|可以|能够|一个)/g, " ")
      .trim();
    const chunks = cleaned
      .split(/[\s的了个一]/)
      .filter((s) => s.length >= 2 && s.length <= 6 && !isIntentConstraint(s));
    if (chunks.length) {
      chunks.slice(0, 2).forEach(push);
      continue;
    }
    if (seg.length <= 6) push(seg);
  }
  return out.slice(0, 6);
}

export interface IntentFitResult {
  ok: boolean;
  /** 硬关键词：名词性交付物，必须出现在产物里（或其英文别名） */
  keys: string[];
  /** 硬缺失：会导致「答非所问」重发 */
  missing: string[];
  /** 软缺失：约束/验收口径未找到行为等价物（只提示，不触发重发） */
  softMissing: string[];
}

/** 意图结论（语言 / 交付形态 / 域）：用于校正字面匹配，避免「明明交付形态对、却按另一套词表判错」 */
export interface IntentFitContext {
  language?: string;
  uiType?: string;
  domain?: string;
}

/** 同一要素在不同交付形态下的实现痕迹（与意图结论共用，而不是各算各的） */
function contextAliases(key: string, ctx?: IntentFitContext): string[] {
  if (!ctx) return [];
  const htmlLike =
    ctx.language === "html" ||
    ctx.uiType === "web" ||
    ctx.uiType === "dashboard" ||
    ctx.uiType === "mobile";
  const out: string[] = [];
  if (htmlLike) {
    if (["界面", "窗口", "页面", "布局"].includes(key)) out.push("<div", "<body", "html", "css");
    if (["图表", "看板", "大屏"].includes(key)) out.push("canvas", "svg", "echarts", "chart");
    if (key === "按钮") out.push("<button", "btn");
  } else if (ctx.language === "cpp") {
    if (["界面", "窗口", "按钮"].includes(key)) out.push("createwindow", "hwnd", "winmain", "button");
    if (["图表", "看板", "大屏"].includes(key)) out.push("gdi", "rectangle", "lineto");
  }
  return out;
}

export function checkIntentFit(
  requirement: string,
  code: string,
  ctx?: IntentFitContext,
): IntentFitResult {
  const keys = requirementKeywords(requirement);
  const hay = String(code || "").toLowerCase();
  const missing: string[] = [];
  for (const k of keys) {
    const variants = [
      k,
      ...(INTENT_SYNONYMS[k] ?? []),
      ...contextAliases(k, ctx),
    ].map((v) => v.toLowerCase());
    if (!variants.some((v) => hay.includes(v))) missing.push(k);
  }
  // 约束走行为等价校验：命中规则但产物里找不到任何实现痕迹 → 软缺失（不打断交付）
  const softMissing: string[] = [];
  for (const rule of CONSTRAINT_RULES) {
    if (!rule.re.test(requirement)) continue;
    if (rule.variants.some((v) => hay.includes(v.toLowerCase()))) continue;
    softMissing.push(rule.label);
  }
  return { ok: missing.length === 0, keys, missing, softMissing };
}

/** 生成给 AI 的环境契约：替代过去「一刀切」的重型依赖拦截 */
/** 功能域锁定块：主脑生成必须按域实现，禁止跑偏成其它类型程序（真机教训：数据看板被写成打地鼠）。 */
export function domainLockBlock(domain: string): string {
  const lock: Record<string, string> = {
    data: "数据处理/可视化：必须生成数据看板/大屏（图表+表格+指标+数据流），严禁生成游戏、计算器、记事本等无关程序。",
    game: "游戏：必须生成可玩的小游戏（交互逻辑+分数/状态+胜负判定），严禁生成数据报表、看板、工具等无关程序。",
    tool: "实用工具：必须生成用户点名的工具（计算器/转换器/生成器等），严禁生成游戏、大屏等无关程序。",
    vision: "图像/视觉：必须围绕图像识别/处理实现，严禁生成无关程序。",
    network: "网络/爬虫：必须围绕网络请求/抓取实现，严禁生成无关程序。",
    audio: "音频/语音：必须围绕音频处理实现，严禁生成无关程序。",
  };
  return lock[domain] ? `\n\n【功能域锁定】${lock[domain]}` : "";
}

export function buildPromptBlock(spec: RequirementSpec): string {
  const lines = [
    "【需求理解 · 环境契约（平台已完成能力探测，必须严格遵守）】",
    `目标：${goalSummary(spec.goal)}`,
    `交付形态：${spec.deliverable}`,
  ];
  if (spec.domain) {
    lines.push(`功能域：${spec.domain}——必须按该域实现，严禁跑偏成其它类型的程序。`);
  }
  // 【语义接住 · 执行侧】副脑理解的功能点/约束/产物名必须进生成提示词，不能只停留在回显。
  // 例：做 3D 迷宫、要通关动画、离线单文件 → 这些写进 prompt，模型照着做，不用再猜。
  if (spec.features?.length) {
    lines.push(`功能点（大脑已理解，必须实现）：${spec.features.join("、")}。`);
  }
  if (spec.constraints?.length) {
    lines.push(`约束（大脑已理解，必须遵守）：${spec.constraints.join("、")}。`);
  }
  if (spec.target) {
    lines.push(`产物名（大脑已理解，按此命名）：${spec.target}。`);
  }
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
    /** 最近一次 P0 动作分类（副脑结果已并入）：供 routeSkill 日志与流水线复用 */
    intentAction: null as IntentClassifyResult | null,
    /** 动作分类实际采信的模型通道（brain / free-pool / web-ai / local / null），用于留痕排障 */
    intentActionSource: null as BrainActionHint["source"] | null,
    /** 判定来源标签（context / brain / memory / local），卡片展示用 */
    intentSource: null as IntentSource | null,
    /** 🧠 意图拆解在途（主脑正在思考）：路由/兜底未返回时置真，
     *  UI 据此显示流式「思考气泡」，让用户知道主脑在思考而非死机（14.56s 延迟修复） */
    intentThinking: false,
    /** P0：意图结构化产物（目标 / 必须满足 / 禁止 / 验收标准 / 未确定项） */
    taskSpec: null as TaskSpec | null,
    /**
     * 本轮意图契约：用户澄清后由 clarifyContract 生成，
     * 执行 prompt（修复闭环）与构建验收共用同一份，杜绝两套口径。
     */
    intentContract: null as IntentContract | null,
    /** P2：最近几轮真实需求（对话上下文，供副脑消歧义 + 记忆主题加权），去重、最多 5 条 */
    recentDialogue: [] as string[],
    /** P0-1：理解回显（我理解你要…），澄清卡与日志共用 */
    intentEcho: null as IntentEcho | null,
    /** P0-2：当前真正缺失的槽位（content 优先），澄清只问缺的 */
    intentSlots: [] as SlotId[],
    /** P0-8 多轮会话槽位表：跨轮保留已确认的语言 / 形态 / 功能，支撑「再大一点」 */
    intentSlotState: null as IntentSlotState | null,
    /** P0-9 决策可观测：最近一次意图判定依据（需求卡展示「为什么这么判」） */
    intentTrace: null as IntentTrace | null,
    /** 意图唯一事实源：动作/语言/语义/排除项一处收敛，供执行层与验收层共同消费 */
    intentIR: null as UnifiedIntentIR | null,
    /** 最近一次真实模型返回的多步骤任务草稿；本地兜底不会编造任务。 */
    intentTasks: [] as IntentTaskDraft[],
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
     * 记录 / 清空本轮意图契约（澄清答案契约化的落点）。
     * 只在澄清闸门与中途 ask_user 回写时调用；普通需求不设置，验收回退到按原话生成。
     */
    setIntentContract(contract: IntentContract | null): void {
      this.intentContract = contract;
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
    async resolveIntent(
      text: string,
      opts?: { brainOnly?: boolean },
    ): Promise<IntentDecision> {
      const skills = useSkillsStore();
      // P0-9 决策可观测：从入口开始计时（含二次模型调用 / 网页兜底）
      const t0 = Date.now();
      // 意图拆解在途（路由 + 兜底可能数秒），让 UI 显示「主脑思考中」
      this.intentThinking = true;
      // 开发者模式「直走 API」：只问副脑（本身走 API 通道），
      // 绝不降级到免费池（单轮预算 50s）/ 网页 AI（45s）——那两条是
      // 儿童/专业模式（网页 + 免费池）专属。副脑也要硬超时，防止慢网关拖住。
      const brainOnly = opts?.brainOnly === true;
      const BRAIN_ONLY_TIMEOUT_MS = 8000;
      // 免费池拥堵提示：只在真正开始调用免费池后才挂 3s 定时器。
      // 不能像以前那样在 resolveIntent 开头无条件启动——开发者模式 brainOnly
      // 根本不走免费池，但副脑有 8s 硬超时，3s 提示会先弹出来，用户看到
      // 「当前免费模型拥挤」却明明选了 API 直连（实测误报，见 2026-12-05 截图）。
      let congestedNotice: ReturnType<typeof setTimeout> | null = null;
      let freePoolTried = false;
      const notify = (msg: string, ms: number) => {
        try {
          useToastStore().push(msg, ms);
        } catch {
          // 单测/无 Pinia 环境不因提示中断意图判定
        }
      };
      try {
        // P0-3：先归一化 + 否定/对比归约 + 指代消解，再交给规则/副脑。
        // 「不是网页，要能双击运行的 exe」「刚才那个改成深色」都在这里变成可判断的文本。
        const normalized = normalizeIntentText(text);
        const contrast = resolveContrast(normalized);
        // P0-8：是不是「接着上一轮改」的跟进轮（再大一点 / 换成深色）——槽位表只在这类轮次注入
        const followUp = needsContext(contrast.text);
        const effective = resolveAnaphora(contrast.text, this.recentDialogue);
        // 第三层：副脑推理（判断权交给 API；失败/异常静默，由 decideIntent 兜底）
        // P2：传入之前几轮真实需求（排除当前这条）作为多轮消歧义上下文
        const dialogue = this.recentDialogue.filter((x) => x.trim() !== text.trim()).join("\n");
        // P0-6：同类需求曾被用户纠正过的样本一并注入（按项目隔离），few-shot 防重犯。
        const feedback = buildIntentFeedbackContext(effective, {
          scope: useProjectStore().root ?? "",
          limit: 3,
        });
        // 可观测：命中几条纠错样本 + 首条摘要（不额外请求，直接解析已生成的片段）
        const feedbackLines = feedback ? feedback.split("\n").filter((l) => l.startsWith("- ")) : [];
        const slotCtx = followUp ? slotsToContext(this.intentSlotState) : "";
        const context = [dialogue, feedback, slotCtx].filter(Boolean).join("\n");
        // 语义缓存命中：同样的句子 + 同样的上下文，10 分钟内不再重复打模型
        const cacheKey = intentCacheKey(effective, context);
        const cached = intentCache.get(cacheKey);
        const cacheHit = !!cached && Date.now() - cached.ts < INTENT_CACHE_TTL_MS;
        let brain: IntentResult | null = cacheHit ? cached!.brain : null;
        let freePool: IntentResult | null = cacheHit ? cached!.freePool : null;
        let webAi: IntentResult | null = cacheHit ? cached!.webAi : null;
        // 规则已能确定的纯寒暄/闲聊（「你好」P0 判 chat 90）不再走
        // 副脑 → 免费池 → 网页 AI 三轮网络兜底。免费池一轮总预算 50s、
        // 网页 AI 兜底 45s，开发者模式一句「你好」会因此卡近一分钟才吐字；
        // 直接落到本地决策，下游照常走纯对话通道，且 intentTasks 会被清空。
        const rulePureChat = isPureChatTurn(effective);
        if (!cacheHit && !rulePureChat) {
          try {
            // 副脑单次判定：本身走 API 通道（load_config 的 BaseURL/Model）。
            // brainOnly 时给它硬超时，慢网关不至于让开发者模式等 cfg.timeout 秒。
            const routePromise = api.routeIntent(effective, context || undefined);
            const r = brainOnly
              ? await Promise.race([
                  routePromise,
                  new Promise<null>((resolve) => setTimeout(() => resolve(null), BRAIN_ONLY_TIMEOUT_MS)),
                ])
              : await routePromise;
            if (r && typeof r === "object" && "ok" in r) brain = r;
          } catch {
            brain = null;
          }
          // ③.5 免 Key 免费池兜底（方案① · 架构师最高裁决）：只有真实副脑命中才跳过免费池；
          // source=local 即使带语言也只是本地降级，仍须尝试真实模型，不能提前收口。
          // 开发者模式直走 API，不降级到免费池（儿童/专业模式才走这条）。
          if (!brainOnly && (!brain || brain.source !== "brain" || !brain.language)) {
            freePoolTried = true;
            // 免费池真的开始跑了：超过 3s 未返回才提示拥挤（绝不误报 API 直连）
            congestedNotice = setTimeout(() => notify(POOL_CONGESTED_TEXT, 8000), 3000);
            try {
              const fr = await api.freePoolIntent(effective, context || undefined);
              if (fr && typeof fr === "object" && "ok" in fr) freePool = fr;
            } catch {
              freePool = null;
            }
          }
          // ③.6 网页 AI 兜底：免费网关/免费池全灭时，只要用户已挂载网页 AI，就还能做出真实判断。
          // 「网关全瘫 ≠ 智能全瘫」——网页还在，就不该被迫退回本地正则。
          // 开发者模式直走 API，不降级到网页 AI。
          //
          // ⚠️ 真机 12-06 06:14 重大修正：网页已挂载且用户可见时，**绝不能**拿它做意图分类。
          // 因为 brainAsk 是把「你是 WebToExeLhm 平台的意图理解 Agent…只输出一行 JSON」
          // 直接注入用户正在看的那个对话窗口 —— 用户亲眼能看到平台内部提示词，
          // 网页 AI 接着吐一行 {"action":"create",…} 被 RPA 当成「回复」去抓代码，
          // 于是连抓 3 次失败中止，用户的需求则根本没发出去（现场日志：670x336 注入 + 3 连 RPA 空转）。
          // 结论：网页车道里，意图分类只能靠 真实副脑 / 免费池 / 本地规则，不许动用户那根网线。
          const realBrainNow = !!brain && brain.source === "brain" && !!brain.language;
          const realPoolNow = !!freePool && freePool.source === "free-pool" && !!freePool.language;
          if (!brainOnly && !realBrainNow && !realPoolNow) {
            const { useWebchatStore } = await import("./webchat");
            const { useDevmodeStore } = await import("./devmode");
            const webchat = useWebchatStore();
            // 网页是用户正在看的对话窗口（专业/儿童模式）→ 禁止污染，直接放弃网页意图通道
            const webIsUserFacing = webchat.mounted && !useDevmodeStore().enabled;
            if (webIsUserFacing) {
              webAi = null;
              notify("主脑与免费池暂不可用：本轮意图按本地规则判定（不改动你的网页对话）", 6000);
            } else {
              try {
                // 开发者模式默认不挂网页，这里按需后台挂载（隐藏），否则会误判成「没有网页可兜底」
                if (!webchat.mounted) {
                  await webchat.attach(true);
                }
                if (webchat.mounted) {
                  notify("免费模型不可用，正在改用网页 AI 兜底判断…", 8000);
                  const raw = await webchat.brainAsk(buildWebAiIntentPrompt(effective, context || undefined), 45000);
                  webAi = parseWebAiIntent(raw);
                }
              } catch {
                webAi = null;
              }
            }
          }
          // 只缓存真实模型命中：本地降级结果不缓存，避免把「当时不可用」冻结 10 分钟
          const realHit =
            brain?.source === "brain" ||
            freePool?.source === "free-pool" ||
            (!!webAi && !!webAi.language);
          if (realHit) {
            if (intentCache.size >= INTENT_CACHE_MAX) {
              let oldestKey = "";
              let oldestTs = Infinity;
              intentCache.forEach((v, k) => {
                if (v.ts < oldestTs) {
                  oldestTs = v.ts;
                  oldestKey = k;
                }
              });
              if (oldestKey) intentCache.delete(oldestKey);
            }
            intentCache.set(cacheKey, { brain, freePool, webAi, ts: Date.now() });
          }
        }
        // 第一层：上下文锚定（manual 模式 = 用户锁定技能；auto 模式 = 预览代码强信号）
        const contextLang = skills.mode === "manual" ? skills.language : null;
        const previewCode = usePreviewStore().code || "";
        const previewLang = previewCode ? detectCodeLanguage(previewCode) : null;
        // 第二层：历史记忆主导语言（技能偏好 + 最近对话主题共同加权 → 模棱两可词兜底）
        const memoryLang = memoryDominantLanguage(this.recentDialogue);
        const decision = decideIntent(effective, {
          contextLang,
          contextSkill: skills.mode === "manual" ? skills.current : undefined,
          previewLang,
          memoryLang,
          brain,
          freePool,
          webAi,
        });
        // 模型链动作裁决（补漏）：三路真实模型的动作语义按「主模型 > 免费池 > 网页 AI > 本地」
        // 收敛成一份，主模型真实命中即封顶，下游不得覆盖；弱判（<55）视为没判出，继续降级。
        const actionHint = pickBrainActionHint([brain, freePool, webAi]);
        decision.actionHint = actionHint;
        // 不静默降级：尝试过真实模型但没命中，且最终靠本地/记忆兜底时，必须明示。
        const realModelHit =
          decision.source === "brain" ||
          decision.source === "free-pool" ||
          decision.source === "web-ai";
        const explicitUserAnchor = decision.confidence >= 70 && decision.source !== "memory";
        if (freePoolTried && !realModelHit && !explicitUserAnchor) {
          notify(POOL_DEGRADED_TEXT, 9000);
        }
        this.intentDecision = decision;
        this.intentTasks = brain?.tasks?.length
          ? brain.tasks
          : freePool?.tasks?.length
            ? freePool.tasks
            : (webAi?.tasks ?? []);
        // 副脑结果并入动作分类：routeSkill / 日志直接用这一份，不再各自重跑纯规则
        // 用模型链裁决结果（不是只喂副脑），免费池 / 网页 AI 的动作语义不再丢失
        this.intentAction = classifyIntent(effective, actionHint ?? decision.brain);
        this.intentActionSource = actionHint?.source ?? null;
        this.intentSource = decision.source;
        // 【置信度校准 ⑤】模型自评 confidence 不是真实准确率，平台不能拿 55/70/90 当校准阈值。
        // 用与本次需求最像的历史纠错样本做证据加权：同类需求曾被用户纠正过 → 降置信度逼出
        // 澄清/追问，而不是硬开工。只降不拔高，保留模型主体地位（不代替模型判断）。
        if (this.intentAction && this.intentAction.confidence >= 55) {
          const scope = useProjectStore().root ?? "";
          const feedbackSamples = retrieveIntentFeedback(effective, { scope, limit: 3 });
          if (feedbackSamples.length) {
            const calibrated = calibrateIntentConfidence(
              this.intentAction.confidence,
              effective,
              feedbackSamples,
            );
            if (calibrated < this.intentAction.confidence) {
              const before = this.intentAction.confidence;
              this.intentAction = {
                ...this.intentAction,
                confidence: calibrated,
                needsClarify: calibrated < 70,
              };
              useLogStore().push(
                "ORCHESTRATOR",
                `⚖️ 置信度校准：命中 ${feedbackSamples.length} 条历史纠错样本，${before}→${calibrated}（逼出澄清）`,
                "warn",
              );
            }
          }
        }
        // P0-1/P0-2：生成理解回显与缺口清单（澄清只问缺的槽位）。
        const echo = buildIntentEcho({
          text: effective,
          originalText: text,
          language: decision.language,
          uiType: decision.ui_type,
          action: this.intentAction?.action,
          agent: webAi
            ? {
                goal: webAi.goal,
                language: webAi.language,
                ui_type: webAi.ui_type,
                domain: webAi.domain,
                features: webAi.features,
                constraints: webAi.constraints,
                missing_slots: webAi.missing_slots as SlotId[],
              }
            : brain &&
                (brain.goal ||
                  brain.features?.length ||
                  brain.constraints?.length ||
                  brain.missing_slots?.length)
              ? {
                  goal: brain.goal,
                  language: brain.language,
                  ui_type: brain.ui_type,
                  domain: brain.domain,
                  features: brain.features,
                  constraints: brain.constraints,
                  missing_slots: (brain.missing_slots ?? []) as SlotId[],
                }
              : null,
        });
        this.intentEcho = echo;
        this.intentSlots = echo.missing;
        // P0-8：把本轮结果并进跨轮槽位表（跟进轮沿用旧槽位，只更新被明确改变的字段）
        this.intentSlotState = mergeIntentSlots(this.intentSlotState, {
          text: effective,
          action: this.intentAction?.action,
          language: decision.language,
          uiType: decision.ui_type,
          features: echo.features,
          constraints: echo.constraints,
          project: useProjectStore().root ?? "",
          followUp,
        });
        // P0-9：把判定依据留痕，需求卡直接展示「来源 / 置信 / 耗时 / 命中样本」
        this.intentTrace = {
          text: effective.slice(0, 80),
          source: decision.source,
          confidence: decision.confidence,
          dims: {
            language: decision.language_conf,
            domain: decision.domain_conf,
            uiType: decision.ui_type_conf,
          },
          elapsedMs: Date.now() - t0,
          cacheHit,
          feedbackHits: feedbackLines.length,
          feedbackSample: feedbackLines[0] ?? "",
          slotUsed: !!slotCtx,
          missing: this.intentSlots,
          channel: { brain: !!brain, freePool: !!freePool, webAi: !!webAi },
          ts: Date.now(),
        };
        // 【智能对齐 · 修复2】构建意图唯一事实源：把规则裁决 + 副脑语义 + 用户回显
        // 收敛为一份 IR，强制走归一化/否定对比/指代消解。执行 prompt 与验收
        // 从同一份取值，杜绝「动作一套、语言一套、契约又一套」的漂移。
        this.intentIR = buildUnifiedIntentIR({
          raw: effective,
          action: this.intentAction?.action ?? "",
          language: decision.language,
          uiType: decision.ui_type,
          domain: decision.domain,
          intentType: decision.intent_type,
          source: decision.source,
          confidence: decision.confidence,
          agent: brain ?? webAi ?? null,
          echo: this.intentEcho,
          recent: this.recentDialogue,
        });
        return decision;
      } finally {
        if (congestedNotice) clearTimeout(congestedNotice);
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
        this.intentEcho = null;
        this.intentSlots = [];
        return;
      }
      // 新需求 = 新决策：上一轮的澄清契约不延续（澄清闸门会在 analyze 之后重新写入）
      this.intentContract = null;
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
      const dashboardWeb = isDashboardRequirement(clean);
      // 大屏/看板/驾驶舱天生 web 载体：语言与交付形态按 HTML 走，压住副脑/记忆/项目文件带来的 cpp 惯性
      const language: CodeLanguage = dashboardWeb ? "html" : decision.language;
      const deps = detectRequirementDeps(clean);
      const gui = language === "cpp" && GUI_RE.test(clean);
      const network = NET_RE.test(clean);
      const checks = buildCapChecks(language, deps, this.envState(), network, this.shouldDegrade);
      this.spec = {
        goal: clean,
        language,
        domain: decision.domain || domainFromText(clean),
        deliverable: deliverableOf(language, gui, skills.current),
        gui,
        deps,
        checks,
        notes: [],
        feasibility: feasibilityOf(checks),
      };
      // 大屏题材：意图卡/日志同步显示 web + html，避免「我理解的需求」仍写成 Windows 桌面程序
      this.intentDecision = dashboardWeb
        ? { ...decision, language: "html", ui_type: "web" }
        : decision;
      // 副脑结果并入动作分类：routeSkill / 日志直接用这一份，不再各自重跑纯规则
      this.intentAction = classifyIntent(clean, decision.actionHint ?? decision.brain);
      this.intentActionSource = decision.actionHint?.source ?? null;
      // 【语义接住 · 执行侧】intentAction 已带 domain/features/constraints/target（副脑理解），
      // 必须灌进 spec——否则执行层拿到的规格对象没有这些字段，功能点/约束/产物名只停留在
      // 回显、进不了生成提示词（真机「3D迷宫要通关动画」的 features 曾在执行层丢失）。
      if (this.intentAction) {
        this.spec.features = this.intentAction.features ?? this.spec.features;
        this.spec.constraints = this.intentAction.constraints ?? this.spec.constraints;
        if (this.intentAction.target) this.spec.target = this.intentAction.target;
      }
      // P0-1/P0-2：开发者模式硬指定语言时也要有理解回显（缺口照常计算）
      const echo = buildIntentEcho({
        text: normalizeIntentText(clean),
        originalText: clean,
        language: decision.language,
        uiType: decision.ui_type,
        action: this.intentAction?.action,
      });
      this.intentEcho = echo;
      this.intentSlots = echo.missing;
      // 开发者模式（终端硬指定语言）不经过 resolveIntent：这里补一条可观测留痕 + 槽位合并
      if (langOverride) {
        this.intentSlotState = mergeIntentSlots(this.intentSlotState, {
          text: clean,
          action: this.intentAction?.action,
          language,
          uiType: decision.ui_type,
          features: echo.features,
          constraints: echo.constraints,
          project: useProjectStore().root ?? "",
        });
        this.intentTrace = {
          text: normalizeIntentText(clean).slice(0, 80),
          source: "local",
          confidence: decision.confidence,
          dims: {
            language: decision.language_conf,
            domain: decision.domain_conf,
            uiType: decision.ui_type_conf,
          },
          elapsedMs: 0,
          cacheHit: false,
          feedbackHits: 0,
          feedbackSample: "",
          slotUsed: false,
          missing: echo.missing,
          channel: { brain: false, freePool: false, webAi: false },
          ts: Date.now(),
        };
      }
      // 常用任务画像：只统计真实进入需求分析的任务，作为「能力升级 / 推荐安装」的唯一依据。
      // 同一句需求重复 analyze（语言校正 / 澄清重跑）由 store 内部 5 分钟去重。
      try {
        useTaskProfileStore().record({
          goal: clean,
          domain: decision.domain || domainFromText(clean),
          uiType: decision.ui_type,
          language,
        });
      } catch {
        /* 画像只是推荐依据，失败绝不影响任务主流程 */
      }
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
      this.intentTrace = null;
    },
  },
});
