// 澄清结果沉淀（Grill-Me → 项目记忆 → 下次复用）。
//
// 解决的问题：用户澄清过「这个项目要网页大屏」，换个说法再做同类任务时，
// 意图置信度又会掉到 70 以下，平台再次弹窗问一遍——同一个项目被反复问同一件事。
//
// 闭环：
//   澄清完成 → clarifyFactsFromChoice 抽成项目事实（stack / ui / clarify）
//   → 写入项目记忆（memory.rememberProjectFacts）
//   → 下次同类任务（clarifyReuseText 判定相似且当前没说死交付形态）直接用上次答案补全需求，
//     不再重复弹窗。
//
// 铁律：只在「本次意图确实模糊」且「上次澄清过」且「两次需求相似」时才复用；
// 用户这次亲口说了网页 / C++ 之类显式交付形态时，永远以用户本次为准。

import { tokenize } from "./memoryGate";
import { buildIntentContract, type IntentContract } from "./intentContract";

/** 固定 4 种交付形态的显式点名短语（与 ClarifyModal 保持一致） */
const UI_PHRASE: Record<string, string> = {
  控制台: "用 C++ 写个控制台程序",
  桌面窗口: "用 C++ 写个桌面窗口程序",
  网页大屏: "用 HTML 写个网页大屏",
  安卓APK: "用 HTML 写个安卓 App",
};

/** 本次需求是否已经说死交付形态（说死了就不该复用旧答案） */
const EXPLICIT_DELIVERY =
  /c\+\+|cpp|控制台|win\s*32|桌面|窗口|qt|qml|网页|html|h5|大屏|看板|可视化|安卓|apk|android|python|\.py\b/i;

function clip(text: string, max: number): string {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function overlapCount(a: string, b: string): number {
  const right = new Set(tokenize(b));
  if (!right.size) return 0;
  let n = 0;
  for (const t of new Set(tokenize(a))) if (right.has(t)) n++;
  return n;
}

export interface ClarifyFacts {
  stack?: string;
  ui?: string;
  clarify?: string;
}

/**
 * 从 ClarifyModal 的回写文本里抽项目事实。
 * choice 形如「用 C++ 写个控制台程序，需求：写个贪吃蛇」；自由文本也兼容。
 * 抽不出交付形态时只保留 clarify（原始需求），不硬猜。
 */
export function clarifyFactsFromChoice(choice: string, original?: string): ClarifyFacts {
  const raw = String(choice ?? "").trim();
  if (!raw) return {};
  const m = raw.match(/^(.*?)[，,]\s*需求[:：]\s*([\s\S]*)$/);
  const phrase = (m?.[1] ?? raw).trim();
  const demand = (original ?? m?.[2] ?? raw).trim();

  const ui = phrase.includes("控制台")
    ? "控制台"
    : /桌面|窗口|gui/i.test(phrase)
      ? "桌面窗口"
      : /网页|大屏|h5|看板/i.test(phrase)
        ? "网页大屏"
        : /apk|安卓|android/i.test(phrase)
          ? "安卓APK"
          : "";
  const stack = /c\+\+|cpp/i.test(phrase)
    ? "cpp"
    : /html|h5/i.test(phrase)
      ? "html"
      : /python|py\b/i.test(phrase)
        ? "python"
        : "";

  const facts: ClarifyFacts = {};
  if (stack) facts.stack = stack;
  if (ui) facts.ui = ui;
  if (demand) facts.clarify = clip(demand, 120);
  return facts;
}

/**
 * 判断能否用上次澄清结果补全本次需求。
 * 返回补全后的需求文本；不该复用时返回 null（照常弹窗问用户）。
 *
 * 复用条件（全部满足）：
 *   ① 项目记忆里有上次的 ui + clarify（只有构建产出的 stack 不算，避免乱套）；
 *   ② 本次需求没有显式说交付形态；
 *   ③ 本次需求与上次澄清的原需求有 ≥2 个词重合（同类任务，而不是同项目的任意新任务）。
 */
export function clarifyReuseText(
  text: string,
  facts: Record<string, string> | null | undefined,
): string | null {
  const f = facts ?? {};
  const ui = String(f.ui ?? "").trim();
  const prev = String(f.clarify ?? "").trim();
  if (!ui || !prev) return null;
  const demand = String(text ?? "").trim();
  if (!demand) return null;
  if (EXPLICIT_DELIVERY.test(demand)) return null;
  if (overlapCount(demand, prev) < 2) return null;

  const phrase = UI_PHRASE[ui] ?? UI_PHRASE[ui.replace(/\s+/g, "")] ?? "";
  if (!phrase) return null;
  return `${phrase}，需求：${demand}`;
}

/* ---------------------------------------------------------------------------
 * 澄清答案契约化：Grill-Me 的结果落进同一份 IntentContract，
 * 执行 prompt 与构建验收都读这一份，避免「问的时候一套、验收的时候另一套」。
 * ------------------------------------------------------------------------- */

/** 固定交付形态 → 契约里的 uiType / 人话约束 */
const UI_CONTRACT: Record<string, { uiType: string; label: string }> = {
  控制台: { uiType: "console", label: "控制台程序" },
  桌面窗口: { uiType: "gui", label: "桌面窗口程序" },
  网页大屏: { uiType: "web", label: "网页大屏" },
  安卓APK: { uiType: "mobile", label: "安卓 APK" },
};

const LANG_LABEL: Record<string, string> = {
  cpp: "C++",
  html: "HTML",
  python: "Python",
};

/**
 * 把「澄清答案 + 原始需求」落成 IntentContract。
 *
 * 输入兼容 ClarifyModal 的两种回写：
 *   - 构建前闸门：「用 C++ 写个控制台程序，需求：写个贪吃蛇」
 *   - 中途 ask_user / 自由文本：「用 Python 写个爬虫」
 *
 * 抽不出交付形态时如实记进 ambiguities，不硬猜；验收仍按需求原文兜底。
 */
export function clarifyContract(
  choice: string,
  original?: string,
  base: { language?: string; uiType?: string } = {},
): IntentContract {
  const facts = clarifyFactsFromChoice(choice, original);
  const language = facts.stack || base.language || "";
  const uiType = (facts.ui && UI_CONTRACT[facts.ui]?.uiType) || base.uiType || "";
  const demand = clip(original || facts.clarify || choice, 200) || choice;

  const contract = buildIntentContract(demand, { language, uiType });
  contract.source = "clarify";
  contract.goal = clip(demand, 80);

  const constraints: string[] = [];
  if (language) constraints.push(`技术栈：${LANG_LABEL[language] ?? language}`);
  if (uiType) {
    const label = facts.ui ? UI_CONTRACT[facts.ui]?.label : uiType;
    constraints.push(`交付形态：${label ?? uiType}`);
  }
  contract.constraints = constraints;

  const ambiguities: string[] = [];
  if (!language) ambiguities.push("技术栈未确定");
  if (!uiType) ambiguities.push("交付形态未确定");
  if (contract.deliverable === "unknown") ambiguities.push("交付物类型未确定");
  contract.ambiguities = ambiguities;

  return contract;
}

/* ---------------------------------------------------------------------------
 * 澄清体验：只问最弱的那一维 + 用历史问答反馈校准触发阈值。
 * 铁律：样本不足（<3 次）时一律用默认阈值，绝不拿一两次点击就改行为。
 * ------------------------------------------------------------------------- */

export type ClarifyDim = "language" | "domain" | "ui";

export interface ClarifyWeakest {
  dim: ClarifyDim;
  label: string;
  /** 该维置信度 0-100 */
  value: number;
  /** 针对该维的追问（交给 UI 做提示，不改变固定选项的回写格式） */
  question: string;
}

const DIM_LABEL: Record<ClarifyDim, string> = {
  language: "技术栈",
  domain: "功能域",
  ui: "交付形态",
};

const DIM_QUESTION: Record<ClarifyDim, string> = {
  language: "用哪种技术栈实现？（C++ / HTML / Python）",
  domain: "这个工具主要用来做什么？（游戏 / 工具 / 数据看板 / 网络 / 视觉 / 音频）",
  ui: "你想要的交付形态是？（控制台 / 桌面窗口 / 网页大屏 / 安卓 APK）",
};

/**
 * 找最弱维度（分维置信度最低者）。
 * 平手时优先「交付形态」：固定 4 个选项回答的正是这一维。
 */
export function weakestClarifyDimension(
  intent: { language_conf?: number; domain_conf?: number; ui_type_conf?: number } | null | undefined,
): ClarifyWeakest | null {
  if (!intent) return null;
  const dims: Array<{ dim: ClarifyDim; value: number }> = [
    { dim: "ui", value: Math.max(0, Math.min(100, intent.ui_type_conf ?? 0)) },
    { dim: "language", value: Math.max(0, Math.min(100, intent.language_conf ?? 0)) },
    { dim: "domain", value: Math.max(0, Math.min(100, intent.domain_conf ?? 0)) },
  ];
  dims.sort((a, b) => a.value - b.value);
  const weak = dims[0];
  return { dim: weak.dim, label: DIM_LABEL[weak.dim], value: weak.value, question: DIM_QUESTION[weak.dim] };
}

export interface ClarifyStats {
  asked: number;
  answered: number;
  cancelled: number;
  /** 回答率 0-1（answered / asked） */
  answerRate: number;
  /** 取消率 0-1（cancelled / asked） */
  cancelRate: number;
}

/** 事件文本前缀（agent 写入记忆事件日志时统一用这三个） */
export const CLARIFY_EVENT = {
  ask: "澄清请求",
  answer: "澄清答复",
  cancel: "澄清取消",
} as const;

function sameProject(a?: string, b?: string): boolean {
  const norm = (s?: string) => String(s ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

/**
 * 从结构化记忆事件里统计澄清反馈。
 * project 缺省时统计全部；给了项目根只统计本项目 + 全局事件。
 */
export function clarifyStatsFromEvents(
  events: ReadonlyArray<{ kind: string; text: string; project?: string }>,
  project?: string,
): ClarifyStats {
  let asked = 0;
  let answered = 0;
  let cancelled = 0;
  for (const e of events) {
    if (e.kind !== "decision") continue;
    if (project && e.project && !sameProject(e.project, project)) continue;
    const text = String(e.text ?? "");
    if (text.startsWith(CLARIFY_EVENT.ask)) asked++;
    else if (text.startsWith(CLARIFY_EVENT.answer)) answered++;
    else if (text.startsWith(CLARIFY_EVENT.cancel)) cancelled++;
  }
  return {
    asked,
    answered,
    cancelled,
    answerRate: asked ? answered / asked : 0,
    cancelRate: asked ? cancelled / asked : 0,
  };
}

/** 校准阈值时的最小样本量：少于此数只信默认值 */
export const CLARIFY_MIN_SAMPLES = 3;

/**
 * 用历史反馈校准澄清阈值（默认为 70）。
 *   - 取消率 ≥ 50%：问得太烦 → 阈值 -5（少问一点，下限 60）
 *   - 回答率 ≥ 80%：问得有用 → 阈值 +5（多问一点，上限 80）
 *   - 其余 / 样本不足：维持默认
 */
export function recommendedClarifyThreshold(stats: ClarifyStats, base = 70): number {
  if (stats.asked < CLARIFY_MIN_SAMPLES) return base;
  if (stats.cancelRate >= 0.5) return Math.max(60, base - 5);
  if (stats.answerRate >= 0.8) return Math.min(80, base + 5);
  return base;
}
