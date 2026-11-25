// 意图层固定评测集（V8.5 · 零模型 / 可复现）
//
// 解决的问题：现有 evalTaskset 评的是「模型写出来的东西」，需要真跑构建与 API；
// 但「平台有没有听懂用户」发生在模型之前，完全可以用纯规则零成本测。
// 这里冻结一批「用户真实会怎么说」的句子 + 期望契约（语言 / 交付形态 / 交付物 /
// 是否应该澄清 / 必须包含的验收项），对 decideIntent + buildIntentContract 直接打分。
//
// 铁律：
//   1. 语料与期望一旦冻结就不要随手改——改了准确率就不可比；
//   2. 模糊需求只断言「应该澄清」，不断言它猜出的语言（猜对是本事，不是契约）；
//   3. 纯函数、不联网、不调模型、不读文件，vitest 里可跑，也能在面板里复跑。

import {
  decideIntent,
  shouldClarifyIntent,
  detectExplicitLanguage,
  type IntentCtx,
  type IntentDecision,
} from "../stores/requirement";
import { normalizeIntentText } from "./intentUnderstanding";
import type { CodeLanguage } from "../stores/skills";
import { buildIntentContract, type CheckKind, type DeliverableKind, type IntentContract } from "./intentContract";

export const INTENT_CASESET_VERSION = "v2";
// v2（2026-11-24）：修正交付形态口径——「网页」≠「大屏」。
// v1 把「打地鼠网页小游戏」「网页计算器」期望成 dashboard，实际是靠 BOARD_INTENT_RE 里的
// 「网页」二字硬撑；现收窄大屏词表后，这两条按真实语义改为 web。语料 prompt 未改动。

export interface IntentExpect {
  /** 期望语言；undefined = 模糊需求，不作断言（只看要不要澄清） */
  language?: CodeLanguage;
  /** 期望交付形态；undefined = 不作断言 */
  uiType?: IntentDecision["ui_type"];
  /** 期望交付物类型；undefined = 不作断言 */
  deliverable?: DeliverableKind;
  /** 是否应触发澄清；undefined = 不作断言 */
  clarify?: boolean;
  /** 契约里必须包含的机械验收项 */
  checks?: CheckKind[];
  /** 契约里必须不包含的机械验收项 */
  notChecks?: CheckKind[];
}

export interface IntentEvalCase {
  /** 稳定 id：改 prompt 必须同时改 id，避免历史分数混比 */
  id: string;
  /** 用户原话（冻结） */
  prompt: string;
  expect: IntentExpect;
  /** 人工备注：这条主要考什么 */
  focus: string;
}

/** 决策用的空上下文：不借技能、不借预览、不借记忆、不借副脑，只看用户这句话 */
const EMPTY_CTX: IntentCtx = {
  contextLang: null,
  previewLang: null,
  memoryLang: null,
  brain: null,
  freePool: null,
};

export const INTENT_CASES: readonly IntentEvalCase[] = [
  {
    id: "explicit-cpp-console",
    prompt: "用 C++ 写个控制台贪吃蛇并编译",
    expect: {
      language: "cpp",
      uiType: "console",
      deliverable: "console",
      clarify: false,
      checks: ["compile_ok", "run_no_error", "no_todo", "has_required_words"],
    },
    focus: "点名语言 + 交付形态：必须零澄清，且契约要求编译与占位检查",
  },
  {
    id: "ambiguous-snake",
    prompt: "写个贪吃蛇",
    expect: { clarify: true },
    focus: "没说交付形态：应主动澄清，而不是赌一个语言",
  },
  {
    id: "ambiguous-tool",
    prompt: "写个批量改名工具",
    expect: { clarify: true },
    focus: "连功能域都不明确：应主动澄清",
  },
  {
    id: "vague-anything",
    prompt: "帮我做个东西",
    expect: { clarify: true },
    focus: "口水需求：绝不假装听懂",
  },
  {
    id: "web-whack",
    prompt: "做一个打地鼠网页小游戏",
    expect: {
      language: "html",
      uiType: "web",
      deliverable: "web",
      clarify: false,
      checks: ["has_required_words", "no_todo"],
      notChecks: ["compile_ok"],
    },
    focus: "网页小游戏=web 形态；不误判大屏，不强制编译；点名词要进契约",
  },
  {
    id: "dashboard-sales",
    prompt: "做一个销售数据大屏看板",
    expect: {
      language: "html",
      uiType: "dashboard",
      deliverable: "web",
      clarify: false,
      checks: ["has_required_words"],
      notChecks: ["compile_ok"],
    },
    focus: "大屏需求：网页交付 + 不误要求编译",
  },
  {
    id: "web-calculator",
    prompt: "做一个计算器网页，四则运算，除零要有提示",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "明确网页工具：语言锁定，形态 web（不是大屏），不触发澄清",
  },
  {
    id: "explicit-python",
    prompt: "用 Python 写个批量改名脚本",
    expect: { language: "python", uiType: "", deliverable: "console", clarify: false },
    focus: "Python 点名：语言锁定，交付形态未指定时不硬猜 GUI",
  },
  {
    id: "explicit-cpp-gui",
    prompt: "用 C++ 写个带窗口的计算器",
    expect: {
      language: "cpp",
      uiType: "gui",
      deliverable: "exe",
      clarify: false,
      checks: ["compile_ok", "run_no_error"],
    },
    focus: "带窗口 = GUI：交付物判 exe，而不是控制台",
  },
  {
    id: "clarify-answer-console",
    prompt: "用 C++ 写个控制台程序，需求：写个贪吃蛇",
    expect: {
      language: "cpp",
      uiType: "console",
      deliverable: "console",
      clarify: false,
      checks: ["compile_ok", "has_required_words"],
    },
    focus: "澄清答案（控制台）：置信度必须过闸，契约带点名词",
  },
  {
    id: "clarify-answer-web",
    prompt: "用 HTML 写个网页大屏，需求：做销售看板",
    expect: {
      language: "html",
      uiType: "dashboard",
      deliverable: "web",
      clarify: false,
      checks: ["has_required_words"],
      notChecks: ["compile_ok"],
    },
    focus: "澄清答案（网页大屏）：不再重复追问",
  },
  {
    id: "clarify-answer-desktop",
    prompt: "用 C++ 写个桌面窗口程序，需求：做个记事本",
    expect: { language: "cpp", uiType: "gui", deliverable: "exe", clarify: false },
    focus: "澄清答案（桌面窗口）：语言/形态双锁定",
  },
  {
    id: "clarify-answer-mobile",
    prompt: "用 HTML 写个安卓 App，需求：做个点餐页",
    expect: { language: "html", uiType: "mobile", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "澄清答案（安卓 APK）：移动端形态不被大屏词带偏",
  },
  {
    id: "html-landing",
    prompt: "生成一个 HTML 落地页",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "通用网页：不误判大屏",
  },
  {
    id: "web-game-plain",
    prompt: "写个贪吃蛇小游戏",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false },
    focus: "小游戏 → 网页交付；不因「游戏」改判原生",
  },
];

// ============================================================================
// 纠正样本 → 考卷回流
// 用户纠正过的误判不能只躺在 localStorage 里当 few-shot，它应该沉淀成可复现的考卷：
// 下次规则退化时回归测试能抓住，而不是等用户再骂一遍。
// 铁律：这里只产出「候选用例草稿」，绝不自动改写冻结的 INTENT_CASES
// （改了 hash 就不可比）；人工复核后粘进 INTENT_CASES 并升级版本号。
// ============================================================================

/** 与 intentFeedback.IntentFeedbackSample 结构兼容（type-only 解耦，避免运行期循环依赖） */
export interface IntentFeedbackLike {
  text: string;
  right?: string;
  wrong?: string;
  note?: string;
  ts: number;
}

/** 纠正结论里的交付形态线索（按特异性从高到低） */
const FB_UI_HINTS: Array<{ re: RegExp; ui: IntentDecision["ui_type"] }> = [
  { re: /(大屏|看板|dashboard|仪表盘|驾驶舱)/i, ui: "dashboard" },
  { re: /(安卓|apk|手机|移动端)/i, ui: "mobile" },
  { re: /(窗口|桌面|gui|窗体|exe)/i, ui: "gui" },
  { re: /(控制台|console|命令行|黑框)/i, ui: "console" },
  { re: /(网页|网站|web|html|h5|前端)/i, ui: "web" },
];

/**
 * 把用户纠正样本转成考卷候选用例草稿（零模型）。
 * - 只保留「纠正结论里有明确语言/形态」的样本，产不出断言的直接跳过，不造空考卷；
 * - prompt 用用户原话（考的就是这句话当初被误判），expect 从纠正结论推导；
 * - id 用 prompt 指纹，天然去重、可复现。
 */
export function draftIntentCasesFromFeedback(
  samples: readonly IntentFeedbackLike[],
  opts: { max?: number } = {},
): IntentEvalCase[] {
  const max = Math.max(1, opts.max ?? 20);
  const out: IntentEvalCase[] = [];
  const seen = new Set<string>();
  for (const s of samples) {
    const prompt = String(s.text ?? "").trim();
    const right = String(s.right ?? "").trim();
    if (!prompt || !right) continue;
    const key = normalizeIntentText(prompt);
    if (seen.has(key)) continue;
    const lang = detectExplicitLanguage(right);
    const ui = FB_UI_HINTS.find((h) => h.re.test(right))?.ui;
    const expect: IntentExpect = {};
    if (lang) expect.language = lang;
    if (ui) expect.uiType = ui;
    // 用户已给出纠正结论 = 意图明确，不应再触发澄清
    if (lang || ui) expect.clarify = false;
    if (!Object.keys(expect).length) continue;
    seen.add(key);
    out.push({
      id: `fb-${fnv1a(prompt)}`,
      prompt,
      expect,
      focus: `用户纠正样本回流：曾误判「${s.wrong || "未知"}」→ 正确「${right}」${s.note ? `（${s.note}）` : ""}`,
    });
    if (out.length >= max) break;
  }
  return out;
}

/** 命中率统计：拿当前平台规则回跑纠正样本，衡量「纠错是否已被内化」 */
export function intentFeedbackCoverage(
  samples: readonly IntentFeedbackLike[],
  opts: { max?: number } = {},
): { total: number; passed: number; accuracy: number; misses: string[] } {
  const drafts = draftIntentCasesFromFeedback(samples, opts);
  const misses: string[] = [];
  let passed = 0;
  for (const c of drafts) {
    if (evaluateIntentCase(c).pass) passed++;
    else misses.push(`${c.prompt}（期望 ${JSON.stringify(c.expect)}）`);
  }
  return {
    total: drafts.length,
    passed,
    accuracy: drafts.length ? passed / drafts.length : 1,
    misses,
  };
}

/** 稳定 hash（FNV-1a 32bit）：只用于指纹，不用于安全 */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** 当前意图考卷指纹：版本 + id + prompt */
export function intentCaseSetHash(cases: readonly IntentEvalCase[] = INTENT_CASES): string {
  const payload = cases.map((c) => `${c.id}|${c.prompt}`).join("\n");
  return `${INTENT_CASESET_VERSION}:${fnv1a(payload)}`;
}

/** 考卷自检：空 prompt / 重复 id / 没有断言都会让准确率失真 */
export function validateIntentCaseset(cases: readonly IntentEvalCase[] = INTENT_CASES): string[] {
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const c of cases) {
    if (!c.id?.trim()) issues.push(`用例缺少 id（prompt：${c.prompt?.slice(0, 20) ?? ""}）`);
    else if (seen.has(c.id)) issues.push(`用例 id 重复：${c.id}`);
    else seen.add(c.id);
    if (!c.prompt?.trim()) issues.push(`用例 ${c.id} 的 prompt 为空`);
    if (!c.focus?.trim()) issues.push(`用例 ${c.id} 缺少 focus 说明`);
    const e = c.expect ?? {};
    if (
      e.language === undefined &&
      e.uiType === undefined &&
      e.deliverable === undefined &&
      e.clarify === undefined &&
      !e.checks?.length
    ) {
      issues.push(`用例 ${c.id} 没有任何可断言项`);
    }
  }
  if (!cases.length) issues.push("考卷为空");
  return issues;
}

export interface IntentCaseGot {
  language: string;
  uiType: string;
  deliverable: string;
  clarify: boolean;
  contract: IntentContract;
}

export interface IntentCaseResult {
  id: string;
  pass: boolean;
  misses: string[];
  got: IntentCaseGot;
}

/** 跑单条用例：纯函数，无副作用 */
export function evaluateIntentCase(c: IntentEvalCase): IntentCaseResult {
  const intent = decideIntent(c.prompt, EMPTY_CTX);
  const contract = buildIntentContract(c.prompt, {
    language: intent.language,
    uiType: intent.ui_type,
  });
  const clarify = shouldClarifyIntent(intent);
  const got: IntentCaseGot = {
    language: intent.language,
    uiType: intent.ui_type,
    deliverable: contract.deliverable,
    clarify,
    contract,
  };
  const misses: string[] = [];
  const e = c.expect ?? {};
  if (e.language !== undefined && got.language !== e.language) {
    misses.push(`语言：期望 ${e.language || "（空）"}，实际 ${got.language || "（空）"}`);
  }
  if (e.uiType !== undefined && got.uiType !== e.uiType) {
    misses.push(`交付形态：期望 ${e.uiType || "（空）"}，实际 ${got.uiType || "（空）"}`);
  }
  if (e.deliverable !== undefined && got.deliverable !== e.deliverable) {
    misses.push(`交付物：期望 ${e.deliverable}，实际 ${got.deliverable}`);
  }
  if (e.clarify !== undefined && got.clarify !== e.clarify) {
    misses.push(`澄清判定：期望 ${e.clarify ? "应澄清" : "不应澄清"}，实际 ${got.clarify ? "应澄清" : "不应澄清"}`);
  }
  const kinds = new Set(contract.acceptanceChecks.map((x) => x.kind));
  for (const k of e.checks ?? []) {
    if (!kinds.has(k)) misses.push(`契约缺少验收项 ${k}`);
  }
  for (const k of e.notChecks ?? []) {
    if (kinds.has(k)) misses.push(`契约不应包含验收项 ${k}`);
  }
  return { id: c.id, pass: misses.length === 0, misses, got };
}

export interface DimStat {
  /** 参与断言的用例数 */
  total: number;
  correct: number;
  accuracy: number;
}

export interface IntentTasksetReport {
  total: number;
  passed: number;
  accuracy: number;
  /** 分维准确率：语言 / 交付形态 / 交付物 / 澄清判定 */
  dims: {
    language: DimStat;
    ui: DimStat;
    deliverable: DimStat;
    clarify: DimStat;
  };
  /** 契约覆盖率：必须包含的验收项命中比例 */
  contract: DimStat;
  results: IntentCaseResult[];
  misses: Array<{ id: string; misses: string[] }>;
}

function stat(correct: number, total: number): DimStat {
  return { total, correct, accuracy: total ? correct / total : 1 };
}

/**
 * 跑整份意图考卷（零模型）。
 * 分维统计只算「有断言的用例」；契约覆盖率按单条用例内的验收项命中比例累计。
 */
export function runIntentTaskset(cases: readonly IntentEvalCase[] = INTENT_CASES): IntentTasksetReport {
  const results = cases.map(evaluateIntentCase);
  let languageTotal = 0;
  let languageOk = 0;
  let uiTotal = 0;
  let uiOk = 0;
  let deliverableTotal = 0;
  let deliverableOk = 0;
  let clarifyTotal = 0;
  let clarifyOk = 0;
  let checkTotal = 0;
  let checkOk = 0;

  for (let i = 0; i < cases.length; i++) {
    const e = cases[i].expect ?? {};
    const r = results[i];
    const kinds = new Set(r.got.contract.acceptanceChecks.map((x) => x.kind));
    if (e.language !== undefined) {
      languageTotal++;
      if (r.got.language === e.language) languageOk++;
    }
    if (e.uiType !== undefined) {
      uiTotal++;
      if (r.got.uiType === e.uiType) uiOk++;
    }
    if (e.deliverable !== undefined) {
      deliverableTotal++;
      if (r.got.deliverable === e.deliverable) deliverableOk++;
    }
    if (e.clarify !== undefined) {
      clarifyTotal++;
      if (r.got.clarify === e.clarify) clarifyOk++;
    }
    for (const k of e.checks ?? []) {
      checkTotal++;
      if (kinds.has(k)) checkOk++;
    }
  }

  const passed = results.filter((r) => r.pass).length;
  return {
    total: results.length,
    passed,
    accuracy: results.length ? passed / results.length : 1,
    dims: {
      language: stat(languageOk, languageTotal),
      ui: stat(uiOk, uiTotal),
      deliverable: stat(deliverableOk, deliverableTotal),
      clarify: stat(clarifyOk, clarifyTotal),
    },
    contract: stat(checkOk, checkTotal),
    results,
    misses: results.filter((r) => !r.pass).map((r) => ({ id: r.id, misses: r.misses })),
  };
}

/** 一行摘要（日志 / 面板直接用） */
export function intentReportLine(r: IntentTasksetReport): string {
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  return [
    `意图考卷 ${r.passed}/${r.total}（${pct(r.accuracy)}）`,
    `语言 ${pct(r.dims.language.accuracy)}`,
    `形态 ${pct(r.dims.ui.accuracy)}`,
    `交付物 ${pct(r.dims.deliverable.accuracy)}`,
    `澄清 ${pct(r.dims.clarify.accuracy)}`,
    `契约 ${pct(r.contract.accuracy)}`,
  ].join(" · ");
}
