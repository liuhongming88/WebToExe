// 对话纪律层（纯函数、零 token、可单测）。
//
// 只借「先识别对话模式 → 再看信息够不够 → 推断只当假设 → 用户控制语照做」这套
// 人话处理顺序，不引入任何外部内容、不复制任何第三方文本、不改变协议帧 / 工具循环 / 执行层。
//
// 它解决的是「AI 抢答、瞎猜、把半句话当结论」：
//   1. classifyConversationMode —— 用户这句话是倾听 / 要交付 / 要分析 / 要文案 / 问概念 / 说不清；
//   2. parseUserDirectives      —— 「只问我一个问题」「先听我说」「别套模板」「这个假设不对」等显式控制；
//   3. decideInformationState   —— 信息够就答、缺就问最关键一问、暂不推进；
//   4. buildHypothesisSentence  —— 平台推断统一以「假设」呈现，用户否定立即撤回。
//
// 设计边界：这里只产出「判断 + 可拼 prompt 的文本」，不发请求、不写盘、不动 store。

import { classifyIntentRules } from "./intentClassifier";
import { contentSlotFilled, isBareDeliveryRequest, normalizeIntentText, type SlotId } from "./intentUnderstanding";
import { nextClarifySlot, shouldClarifyByGaps } from "./intentLedger";

/** 对话姿态：与「代码动作」正交，决定这一轮该怎么回应，而不是怎么执行。 */
export type ConversationMode =
  | "listen" // 倾诉 / 闲聊 / 问候：先回应，不推进执行
  | "action" // 要平台动手：做 / 改 / 构建
  | "research" // 要分析 / 调研 / 评估
  | "content" // 要文案 / 文章 / 脚本内容
  | "learn" // 问概念 / 怎么用 / 是什么
  | "clarify"; // 话没说清：先问最关键的一问

export const CONVERSATION_MODE_LABEL: Record<ConversationMode, string> = {
  listen: "倾听",
  action: "执行",
  research: "分析",
  content: "内容创作",
  learn: "方法解释",
  clarify: "澄清",
};

export interface ModeDecision {
  mode: ConversationMode;
  /** 0-100：规则置信度，低置信不硬判 */
  confidence: number;
  /** 命中的信号（日志里可解释「为什么这么判」） */
  signals: string[];
  /** 是否在要一个可运行 / 可交付的产物（false = 不该进写码流水线） */
  wantsDeliverable: boolean;
}

export interface UserDirectives {
  /** 先停在倾听，不给建议 / 方案 */
  listenOnly: boolean;
  /** 本轮只问一个问题 */
  oneQuestion: boolean;
  /** 不要套模板 / 公式 / 固定清单 */
  noTemplate: boolean;
  /** 用户否定上一轮假设，要求撤回 */
  retractHypothesis: boolean;
  /** 不要生成总结 / 续谈摘要 */
  noSummary: boolean;
  /** 到此结束，不制造继续对话的压力 */
  endHere: boolean;
  /** 用户要求切换到的对话模式（无则 null） */
  switchTo: ConversationMode | null;
  /** 去掉控制语后的需求文本；只有控制语时为空串 */
  cleanText: string;
  /** 命中的控制语原词（供日志解释） */
  matched: string[];
  /** 是否命中任何控制语 */
  any: boolean;
}

export interface InformationDecision {
  /** answer = 信息够，直接推进；clarify = 只问最关键一问；hold = 先不推进 */
  state: "answer" | "clarify" | "hold";
  /** 需要澄清的槽位（answer / hold 时为 null） */
  slot: SlotId | null;
  reason: string;
}

export interface DisciplineResult {
  directives: UserDirectives;
  mode: ModeDecision;
  info: InformationDecision;
  /** 可直接用于路由的需求文本；只有控制语时回退为原话，避免变成空需求 */
  text: string;
  /** 这句话除了控制语之外还有没有真实内容 */
  hasContent: boolean;
  /** 可直接拼进 prompt 的纪律块；无控制语时为空串（老行为不变） */
  block: string;
}

// ---------------------------------------------------------------------------
// 用户控制语
// ---------------------------------------------------------------------------

/** 先倾听、不要建议 / 方案 / 动手 */
const LISTEN_ONLY_RE =
  /先(?:停|别|不要)(?:再)?(?:听|说|分析|建议|动手)|只听我说|先听我说|先让我说|先别(?:给|出|说)(?:我)?(?:建议|方案|结论)|不要(?:给|出)(?:我)?(?:建议|方案)|别急着(?:分析|给建议|动手|下结论)|先不要动手|先别动手|先停(?:在)?倾听/;

/** 本轮只问一个问题 */
const ONE_QUESTION_RE =
  /(?:只|就)(?:问|提)(?:我)?(?:一)?个(?:问题)?|一次只(?:问|提)(?:一)?个|别一次问(?:一堆|多个|几个)|不要一次问(?:一堆|多个|几个)/;

/** 不要套模板 / 公式 / 固定套路 */
const NO_TEMPLATE_RE =
  /(?:先)?(?:不要|别|不用)(?:再)?(?:套|用)?(?:公式|模板|套路)|先不要(?:用)?公式/;

/** 用户否定上一轮假设，要求撤回 */
const RETRACT_RE =
  /(?:这个|那个|你的)?假设(?:就)?不对|你理解错(?:了|我的意思)|我不是(?:这个|这)意思|不是这个意思|撤回(?:这个|刚才的)?(?:假设|理解|判断)|先撤回假设/;

/** 不要总结 / 续谈摘要 */
const NO_SUMMARY_RE =
  /(?:不要|不用|别|不需要|不)(?:再)?(?:生成|写|给)?(?:续谈)?摘要|(?:不用|不要|别|不需要)(?:再)?总结/;

/** 到此结束（明确短语，或句末的「结束 / 先到这里」，避免误伤「结束对话按钮」这类需求） */
const END_HERE_RE =
  /结束这里|就到这里|到此为止|到此结束|停止本轮|本轮结束|(?:^|[，,。；;])\s*(?:先到这里|结束(?:对话|这里)?|停止对话)\s*[。.!！]?\s*$/;

/** 切换对话模式 */
const SWITCH_RE =
  /(?:换|切|转)(?:到|成|为)?\s*(倾听|行动建议|行动|研究|调研|文案|学习|讲解|方法解释)(?:模式)?/;

const SWITCH_TARGET: Record<string, ConversationMode> = {
  倾听: "listen",
  行动: "action",
  行动建议: "action",
  研究: "research",
  调研: "research",
  文案: "content",
  学习: "learn",
  讲解: "learn",
  方法解释: "learn",
};

const DIRECTIVE_RES: RegExp[] = [
  LISTEN_ONLY_RE,
  ONE_QUESTION_RE,
  NO_TEMPLATE_RE,
  RETRACT_RE,
  NO_SUMMARY_RE,
  END_HERE_RE,
  SWITCH_RE,
];

function firstMatch(text: string, re: RegExp): string {
  const m = text.match(re);
  return m?.[0]?.trim() ?? "";
}

/** 去掉控制语，只留真实需求；保留原标点结构，最后清理首尾标点。 */
function stripDirectives(text: string): string {
  let out = text;
  for (const re of DIRECTIVE_RES) {
    out = out.replace(new RegExp(re.source, "g"), " ");
  }
  return out
    .replace(/[ \t]{2,}/g, " ")
    .replace(/^[\s，,。；;：:、]+/, "")
    .replace(/[\s，,。；;：:、]+$/, "")
    .trim();
}

/**
 * 识别用户显式控制语，并剥离出真实需求。
 * 没有控制语时 any=false、cleanText=原文，调用方行为完全不变。
 */
export function parseUserDirectives(raw: string): UserDirectives {
  const t = normalizeIntentText(raw);
  const matched: string[] = [];
  const hit = (re: RegExp) => {
    const m = firstMatch(t, re);
    if (m) matched.push(m);
    return !!m;
  };
  const listenOnly = hit(LISTEN_ONLY_RE);
  const oneQuestion = hit(ONE_QUESTION_RE);
  const noTemplate = hit(NO_TEMPLATE_RE);
  const retractHypothesis = hit(RETRACT_RE);
  const noSummary = hit(NO_SUMMARY_RE);
  const endHere = hit(END_HERE_RE);
  const switchRaw = firstMatch(t, SWITCH_RE);
  if (switchRaw) matched.push(switchRaw);
  const switchTo = switchRaw ? SWITCH_TARGET[switchRaw.replace(/^(?:换|切|转)(?:到|成|为)?\s*/, "").replace(/模式$/, "")] ?? null : null;
  return {
    listenOnly,
    oneQuestion,
    noTemplate,
    retractHypothesis,
    noSummary,
    endHere,
    switchTo,
    cleanText: stripDirectives(t),
    matched: [...new Set(matched)],
    any: matched.length > 0,
  };
}

// ---------------------------------------------------------------------------
// 对话模式
// ---------------------------------------------------------------------------

/** 文案 / 内容创作信号 */
const CONTENT_SIGNAL_RE =
  /(文案|软文|口播稿|推文|公众号文章|广告语|宣传语|slogan|卖点|产品描述|朋友圈文案|短视频脚本)/i;
/** 真·代码交付物信号：命中则不判文案（「做个生成文案的工具」仍是执行） */
const CODE_DELIVERABLE_RE =
  /(工具|程序|软件|应用|系统|页面|网页|网站|组件|插件|接口|api|界面|窗口|exe|app|代码)/i;

/** 情绪表达信号：没有动作词时，先倾听而不是追问「要做什么」。 */
const VENTING_RE =
  /(焦虑|内耗|压力|委屈|难受|崩溃|睡不着|失眠|郁闷|烦躁|心烦|想哭|累死|气死|受不了|emo|心情不好|不想活|没意思|孤独|害怕)/;
/** 动作词：出现就说明用户在提需求，不是单纯倾诉。 */
const ACTION_HINT_RE =
  /(写|做|生成|实现|开发|制作|构建|搭建|修复|修改|优化|重构|打包|编译|分析|检查|评估)/;

function isContentRequest(text: string): boolean {
  return CONTENT_SIGNAL_RE.test(text) && !CODE_DELIVERABLE_RE.test(text);
}

/**
 * 判断这一轮用户「想怎么对话」。
 * 复用既有 P0 动作分类器作为底层信号，只把 action 映射成对话姿态，不另造一套意图识别。
 */
export function classifyConversationMode(raw: string): ModeDecision {
  const t = normalizeIntentText(raw);
  if (!t) {
    return { mode: "clarify", confidence: 90, signals: ["空输入"], wantsDeliverable: false };
  }
  if (isContentRequest(t)) {
    return { mode: "content", confidence: 88, signals: ["内容创作"], wantsDeliverable: false };
  }
  // 纯情绪表达（没有动作词）：先听见，不追问「要做什么」。
  // 只打名词（如「贪吃蛇」）不在此列——那是省略动词的创建请求，仍交给下游澄清。
  if (VENTING_RE.test(t) && !ACTION_HINT_RE.test(t) && !CODE_DELIVERABLE_RE.test(t)) {
    return { mode: "listen", confidence: 85, signals: ["情绪表达"], wantsDeliverable: false };
  }

  const c = classifyIntentRules(t);
  const signals = [...c.signals];
  const decide = (mode: ConversationMode, extra?: string): ModeDecision => ({
    mode,
    confidence: Math.max(0, Math.min(100, c.confidence)),
    signals: extra && !signals.includes(extra) ? [...signals, extra] : signals,
    wantsDeliverable: mode === "action",
  });

  switch (c.action) {
    case "create":
      // 「做个网页」这类只有形态、没有内容的请求：先澄清，不直接开工。
      if (isBareDeliveryRequest(t) || !contentSlotFilled(t)) return decide("clarify", "缺内容");
      return decide("action", "要交付");
    case "modify":
    case "build":
      return decide("action", "要改动");
    case "analyze":
      return decide("research", "要分析");
    case "question":
    case "lookup":
      return decide("learn", "问概念");
    case "chat":
    default:
      return decide("listen", "对话");
  }
}

// ---------------------------------------------------------------------------
// 信息充分度
// ---------------------------------------------------------------------------

/**
 * 三态信息判断：
 *   answer  —— 目标明确、信息够，直接推进（不为了走流程而追问）；
 *   clarify —— 缺的信息会实质改变结论，只问最关键一问；
 *   hold    —— 用户明确要求先别推进 / 先撤回假设 / 只想被听见。
 */
export function decideInformationState(input: {
  mode: ConversationMode;
  missing?: SlotId[];
  confidence?: number;
  directives?: UserDirectives | null;
}): InformationDecision {
  const { mode, missing = [], confidence, directives } = input;
  if (directives?.retractHypothesis) {
    return { state: "hold", slot: null, reason: "用户否定上一轮假设：先撤回，不继续按旧假设推进" };
  }
  if (directives?.listenOnly || mode === "listen") {
    return { state: "answer", slot: null, reason: "用户在表达/闲聊：先回应，不推进执行" };
  }
  if (mode === "content" || mode === "learn") {
    return { state: "answer", slot: null, reason: "内容/解释类请求：直接回应，不套执行槽位" };
  }
  if (mode === "clarify" || missing.includes("content")) {
    return { state: "clarify", slot: nextClarifySlot(missing, []) ?? "content", reason: "还不知道具体做什么，先问最关键的一问" };
  }
  if (shouldClarifyByGaps(missing)) {
    return { state: "clarify", slot: nextClarifySlot(missing, []), reason: "缺口会影响交付形态或验收，先问一个" };
  }
  if (typeof confidence === "number" && confidence < 60) {
    return { state: "clarify", slot: missing[0] ?? "deliverable", reason: "意图置信度偏低，先确认一句再动手" };
  }
  return { state: "answer", slot: null, reason: "信息足够，直接推进" };
}

// ---------------------------------------------------------------------------
// 假设呈现 / 纪律块
// ---------------------------------------------------------------------------

/**
 * 把平台推断统一写成「假设」，而不是事实：
 *   根据你目前说的情况，有一种可能是……；也可能与……有关。我还不能确定。
 *   你觉得哪部分贴近，哪部分不对？
 * 没有候选时返回空串（不硬编）。
 */
export function buildHypothesisSentence(candidates: string[], max = 3): string {
  const list: string[] = [];
  for (const raw of candidates ?? []) {
    const v = String(raw ?? "").trim();
    if (!v || v.length > 60) continue;
    if (list.includes(v)) continue;
    list.push(v);
    if (list.length >= Math.max(1, max)) break;
  }
  if (!list.length) return "";
  const body =
    list.length === 1
      ? `有一种可能是：${list[0]}。`
      : `有一种可能是：${list[0]}；也可能与${list[1]}有关${
          list[2] ? `；还有一种可能是：${list[2]}` : ""
        }。`;
  return `根据你目前说的情况，${body}我还不能确定。你觉得哪部分贴近，哪部分不对？`;
}

/** 把控制语变成可拼进 prompt 的纪律块；没有控制语返回空串（老行为不变）。 */
export function buildDisciplineBlock(d: UserDirectives): string {
  if (!d.any) return "";
  const rules: string[] = [];
  if (d.listenOnly) rules.push("用户要求先倾听：只复述你听到的事实与感受，不给建议、方案或行动项，不推进执行。");
  if (d.oneQuestion) rules.push("本轮只问一个问题：只提出最关键的一个问题，不要列清单、不要一次问多个。");
  if (d.noTemplate) rules.push("不要套模板 / 公式：用普通对话表达，不要输出固定模板或格式化清单。");
  if (d.retractHypothesis) rules.push("用户已否定上一轮假设：立即撤回该假设并询问真实情况，不得继续把旧假设当事实。");
  if (d.noSummary) rules.push("不要生成续谈摘要或总结。");
  if (d.endHere) rules.push("用户要求到此结束：简短收尾即可，不要制造继续对话的压力。");
  if (d.switchTo) rules.push(`用户要求切换到「${CONVERSATION_MODE_LABEL[d.switchTo]}」模式，按该模式回应。`);
  return ["【对话纪律（用户明确要求，必须照做）】", ...rules.map((r, i) => `${i + 1}. ${r}`)].join("\n");
}

// ---------------------------------------------------------------------------
// 会话级纪律块（供 prompt 组装读取）
// ---------------------------------------------------------------------------
//
// 入口（agent）识别完控制语后把「清洗后的需求文本 + 纪律块」记在这里；
// prompt 组装（buildProtocol / devmode.generate）按同一份文本取回。
// 用文本做键而不是全局开关：换需求自动失效，重试同一需求仍然有效，不会跨轮残留。

let activeDiscipline: { text: string; block: string } = { text: "", block: "" };

/**
 * 记录本轮纪律块。
 * 已被上层清洗过的文本再次进入（如网页提交 → 总控 → routeAndSend）时，
 * 空块不会覆盖本轮已识别的纪律，避免「识别到了又被下一层清掉」。
 */
export function setActiveDisciplineBlock(text: string, block: string): void {
  // 用归一化文本做键：入口传进来的原文可能带全角空格 / 弯引号，
  // 而下游 buildProtocol 拿到的仍是原文，两边必须能对上。
  const t = normalizeIntentText(text);
  const b = String(block ?? "");
  if (!b && activeDiscipline.text === t && activeDiscipline.block) return;
  activeDiscipline = { text: t, block: b };
}

/** 取与给定需求文本匹配的纪律块；文本不一致或没有控制语时返回空串。 */
export function disciplineBlockFor(text: string): string {
  const t = normalizeIntentText(text);
  return t && activeDiscipline.text === t ? activeDiscipline.block : "";
}

// ---------------------------------------------------------------------------
// 一站式入口：agent 前置阶段调用
// ---------------------------------------------------------------------------

/**
 * 把「控制语识别 + 模式判断 + 信息三态 + prompt 纪律块」合成一次调用。
 * 不改变任何执行逻辑，只给调用方提供可解释的判断与清洗后的需求文本。
 */
export function applyConversationDiscipline(
  raw: string,
  opts?: { missing?: SlotId[]; confidence?: number },
): DisciplineResult {
  const original = normalizeIntentText(raw);
  const directives = parseUserDirectives(original);
  const mode = classifyConversationMode(directives.cleanText || original);
  const info = decideInformationState({
    mode: mode.mode,
    missing: opts?.missing,
    confidence: opts?.confidence,
    directives,
  });
  return {
    directives,
    mode,
    info,
    // 只有控制语时回退原话：交给既有的闲聊 / 澄清流程，不制造空需求。
    text: directives.cleanText || original,
    hasContent: !!directives.cleanText,
    block: buildDisciplineBlock(directives),
  };
}
