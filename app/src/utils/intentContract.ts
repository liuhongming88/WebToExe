// 意图契约（V8.3）：把用户一句话落成「可机械检验的验收条件」。
//
// 为什么需要：
//   平台现有验收是「同一个脑自己判本轮通过/不通过」——作者兼裁判，瞎写也能自评过关。
//   治这个毛病的通用做法是先把意图写成契约：
//   交付物是什么、必须有哪些功能、哪些行为属于「瞎写」、能用什么机械手段判死。
//
// 本模块只做两件事，都是纯函数、$0、可复现：
//   1. buildIntentContract()：需求文本 → 契约（交付物 / 硬需求 / 禁止项 / 验收检查）
//   2. mechanicalCheck()：对产物跑机械检查，不合格直接判死（不消耗 LLM，也不给"我觉得还行"留口子）
//
// 语义判定（"像不像用户要的东西"）交给 independentVerifier，不在这里做。

import { stripNegatedDeliverableHints } from "./intentUnderstanding";

/** 交付物类型 */
export type DeliverableKind =
  | "exe"
  | "console"
  | "web"
  | "dashboard"
  | "game"
  | "script"
  | "pdf"
  | "plugin"
  | "unknown";

/** 机械检查种类：只放能确定性判死的项 */
export type CheckKind =
  | "artifact_exists"
  | "artifact_nonempty"
  | "compile_ok"
  | "run_no_error"
  | "no_todo"
  | "no_placeholder_code"
  | "contains_symbol"
  | "has_required_words";

export interface AcceptanceCheck {
  id: string;
  kind: CheckKind;
  /** 目标符号 / 必须出现的词 / 路径片段 */
  target?: string;
  /** 人话描述，会原样进日志与失败说明 */
  desc: string;
}

export interface IntentContract {
  /** 归一后的交付物类型 */
  deliverable: DeliverableKind;
  /** 语言：cpp / html / python / "" */
  language: string;
  /** 交付形态补充：console / gui / web / mobile / dashboard / "" */
  uiType: string;
  /** 一句话目标（用户原话摘要）；旧调用方不传时为 undefined */
  goal?: string;
  /** 澄清锁定的约束（技术栈 / 交付形态的人话，执行与验收都认这几条） */
  constraints?: string[];
  /** 仍未消除的歧义（空 = 已澄清充分；非空时执行前应继续追问或明确标注假设） */
  ambiguities?: string[];
  /** 契约来源：requirement = 需求原文；clarify = 用户澄清答案 */
  source?: "requirement" | "clarify";
  /** 用户明确要的功能点（按领域模板 + 文本抽取） */
  hardRequirements: string[];
  /**
   * 用户在需求里「点名」的具体对象词（贪吃蛇 / 看板 / 图表 / 「xxx」）。
   * 只有这些才做字面查产物；domain 模板里的「中文字体可用」「方向键可控」是
   * 做得对不对的要求，不是必须有这几个字，拿去字面匹配必然误判（2026-11-18 实测：
   * PDF 报告生成成功，却因产物里没有「中文字体可用」这六个字被判不通过）。
   */
  namedWords?: string[];
  /** 需求原文里「必须 / 还要 / 支持…」明确点出的必做项（逐条查产物，缺一条报一条） */
  mustHave?: string[];
  /** 明确禁止的「瞎写」行为（固定集合，按场景裁剪） */
  forbidden: string[];
  /** 机械验收检查 */
  acceptanceChecks: AcceptanceCheck[];
}

/** 产物快照（由调用方在落盘 / 编译 / 运行后填充） */
export interface ArtifactSnapshot {
  /** 产物文件（相对或绝对路径 + 字节大小 + 可选内容） */
  files: Array<{ path: string; size: number; content?: string }>;
  /** 编译/打包是否成功（未执行编译时留 undefined） */
  compiled?: boolean;
  /** 运行是否成功（未运行留 undefined） */
  runOk?: boolean;
  /** 运行/编译的末次错误（用于失败说明） */
  lastError?: string;
}

export interface MechanicalResult {
  ok: boolean;
  /** 未通过的检查（空数组 = 全通过） */
  failures: Array<{ id: string; desc: string; detail?: string }>;
  /** 因缺少上下文而没跑的检查（诚实记录，不算通过） */
  skipped: string[];
}

/** 固定的「瞎写」清单：每条都对应一次真实翻车 */
export const FORBIDDEN_AI_CODE_SINS: readonly string[] = [
  "用 TODO / 占位符 / 「此处省略」冒充已完成",
  "只把代码贴在回复里、不落盘成真实文件",
  "未编译或未运行就声称已完成/已通过",
  "编造不存在的 API、字段、命令行参数或依赖",
  "把示例模板原文当成本次产出",
  "用假数据/假接口冒充真实联调结果",
  "改动用户未要求的文件或删除既有功能",
];

/** 领域模板：常见需求的「必须做到」清单（来自反复实测的验收口径） */
const DOMAIN_REQUIREMENTS: Array<{ match: RegExp; reqs: string[] }> = [
  {
    match: /(贪吃蛇|snake)/i,
    reqs: ["蛇身随方向移动", "吃到食物后长度增加", "撞墙或撞自身后结束", "分数/长度有可见反馈", "方向键可控"],
  },
  {
    match: /(打地鼠|whack)/i,
    reqs: ["随机出现地鼠", "点击命中后计分", "计时或轮次结束有结算", "有开始/重开交互"],
  },
  {
    match: /(计算器|calculator)/i,
    reqs: ["四则运算可用", "除零有处理", "连续运算不清屏", "有清空/退格"],
  },
  {
    match: /(大屏|看板|dashboard|驾驶舱)/i,
    reqs: ["有真实数据源或明确的本地示例数据", "至少 3 个可视化区块", "数字有单位与时间标注", "异常/空数据有兜底显示"],
  },
  {
    match: /(爬虫|crawler|抓取)/i,
    reqs: ["目标 URL 可配置", "有超时与重试", "结果落盘（json/csv）", "失败有明确错误输出"],
  },
  {
    match: /(pdf|报告)/i,
    reqs: ["生成真实 PDF 文件（非纯文本伪装）", "中文字体可用", "页面可打开且不空白"],
  },
];

/** 交付物判定（与前端技能/构建口径对齐，不新造词） */
export function detectDeliverable(text: string, language = "", uiType = ""): DeliverableKind {
  // 先做否定消解：「不是要网页，我要能双击运行的 exe」不能因为出现「网页」二字判成 web。
  // 只抹被否定的形态词，不影响正常正向提及。
  const t = stripNegatedDeliverableHints(text);
  // 文件/能力型交付（无歧义，最优先）
  if (/(pdf|报告文档)/i.test(t)) return "pdf";
  if (/(插件|plugin|mcp|skill)/i.test(t)) return "plugin";
  // 题材型「大屏/看板」与「网页/H5」形态优先于语言：它们天生是 web 载体（deliverable=web，
  // 「dashboard」只是 ui_type 形态细分，不是交付物类型）。
  // （2026-11-24 真机：大屏 + 残留 cpp 字段被语言短路成 console/exe）
  if (/(大屏|看板|dashboard|驾驶舱)/i.test(t)) return "web";
  if (uiType === "web" || uiType === "mobile") return "web";
  if (/^html$/.test(language)) return "web";
  if (/(网页|h5|前端|html|落地页|网站|站点|页面)/i.test(t)) return "web";
  // 到这里才是纯语言/壳决定：控制台还是窗口 exe（游戏题材仍可 console/exe/web，不覆盖语言）
  if (/^cpp$|^python$/.test(language)) return uiType === "gui" ? "exe" : "console";
  // 题材型「游戏」：没有语言/形态覆盖时才落到这里
  if (/(游戏|贪吃蛇|打地鼠|五子棋|扫雷|俄罗斯方块)/i.test(t)) return "game";
  if (/(脚本|script)/i.test(t)) return "script";
  return "unknown";
}

/**
 * 具体对象名词表：需求里出现它们，说明用户点名了「要做出这个东西」。
 * 字面验收只认这一类词（产物标题/文案里通常会出现），不认抽象能力描述。
 */
const NAMED_OBJECTS = [
  "贪吃蛇", "打地鼠", "五子棋", "扫雷", "俄罗斯方块", "计算器", "看板", "大屏", "仪表盘", "驾驶舱",
  "柱状图", "折线图", "饼图", "表格", "图表", "日历", "待办", "登录", "注册", "购物车", "商城",
  "排行榜", "表单", "导航", "播放器", "编辑器", "天气", "聊天", "搜索",
];

/**
 * 从需求原文抽「用户点名的具体对象」：引号/书名号里点名的最可信，其次命中对象名词表。
 * 抽不到就返回空数组 —— 空数组意味着「不做字面校验」，而不是「一律判失败」。
 */
function extractNamedWords(raw: string): string[] {
  const out = new Set<string>();
  for (const m of raw.matchAll(/「([^」]{2,20})」|"([^"]{2,20})"/g)) {
    const w = (m[1] || m[2] || "").trim();
    if (w) out.add(w);
  }
  for (const w of NAMED_OBJECTS) if (raw.includes(w)) out.add(w);
  return Array.from(out).slice(0, 6);
}

/**
 * 需求原文里的「必须项」：必须 / 还要 / 需要 / 同时 / 而且 后面点出的具体功能，
 * 逐条抽成可机械核对的要求——「必须支持按月统计、导出 CSV，还要能离线使用」→ 三条。
 * 只抽原文明确要求的，不猜；抽不到返回空数组（不做字面校验，交给语义校验员）。
 */
function extractMustHaves(raw: string): string[] {
  const out: string[] = [];
  const segs = raw.split(/必须|需要|还要|并且|同时|而且|务必/).slice(1);
  for (const seg of segs) {
    for (const part of seg.split(/[、，,；;。\n]|以及/)) {
      const t = part
        .replace(/^[\s「」"']+/, "")
        .replace(/^(?:支持|能|可以|实现|做|有|包含|带|要|提供)\s*/, "")
        .replace(/[\s「」"']+$/, "")
        .trim();
      if (t.length >= 2 && t.length <= 20 && /[\u4e00-\u9fa5a-zA-Z]/.test(t)) out.push(t);
    }
  }
  return Array.from(new Set(out)).slice(0, 6);
}

/**
 * 需求 → 契约。规则化、无 LLM 依赖：同一句话永远得到同一份契约（可复现才可 A/B）。
 */
export function buildIntentContract(
  text: string,
  ctx: { language?: string; uiType?: string } = {},
): IntentContract {
  const raw = (text || "").trim();
  const language = ctx.language ?? "";
  const uiType = ctx.uiType ?? "";
  const deliverable = detectDeliverable(raw, language, uiType);

  const hardRequirements: string[] = [];
  for (const d of DOMAIN_REQUIREMENTS) {
    if (d.match.test(raw)) hardRequirements.push(...d.reqs);
  }
  // 文本里点名「必须有」的东西（引号/顿号列举），最多取 3 条，防噪声
  const quoted = Array.from(raw.matchAll(/「([^」]{2,20})」|"([^"]{2,20})"/g))
    .map((m) => (m[1] || m[2] || "").trim())
    .filter(Boolean)
    .slice(0, 3);
  hardRequirements.push(...quoted);
  // 需求原文的「必须项」：逐条抽出（去掉「支持 / 能 / 包含」等虚词），既进 hardRequirements 也进 mustHave
  const mustHave = extractMustHaves(raw);
  hardRequirements.push(...mustHave);
  if (!hardRequirements.length) {
    hardRequirements.push("交付物可启动且功能与需求描述一致");
  }

  const acceptanceChecks: AcceptanceCheck[] = [
    { id: "artifact_exists", kind: "artifact_exists", desc: "产出的文件真实存在（不是只在回复里贴代码）" },
    { id: "artifact_nonempty", kind: "artifact_nonempty", desc: "产物文件非空（大小 > 0）" },
    { id: "no_todo", kind: "no_todo", desc: "代码里没有 TODO / 此处省略 / 占位实现" },
    { id: "no_placeholder_code", kind: "no_placeholder_code", desc: "没有空函数体冒充实现（如 function xxx() {}）" },
    { id: "has_required_words", kind: "has_required_words", desc: "需求点名的具体对象要出现在产物里" },
  ];
  // 需要编译的交付物：编译必须真跑过（cpp / exe / console / game 常见）
  if (["exe", "console", "game", "plugin"].includes(deliverable) || language === "cpp") {
    acceptanceChecks.push({ id: "compile_ok", kind: "compile_ok", desc: "编译/打包真实执行且成功" });
    acceptanceChecks.push({ id: "run_no_error", kind: "run_no_error", desc: "运行无立即报错/无空白界面" });
  }

  return {
    deliverable,
    language,
    uiType,
    goal: raw.slice(0, 80),
    source: "requirement",
    hardRequirements,
    namedWords: extractNamedWords(raw),
    mustHave,
    forbidden: [...FORBIDDEN_AI_CODE_SINS],
    acceptanceChecks,
  };
}

/** 占位实现特征：空函数体 / pass / 空洞 return */
const PLACEHOLDER_PATTERNS: RegExp[] = [
  /function\s+\w+\s*\([^)]*\)\s*\{\s*\}/,
  /\bpass\b\s*(?:#.*)?$/m,
  /\bTODO\b|\bFIXME\b|此处省略|待实现|尚未实现|placeholder/i,
];

/** 中文名词 → 英文标识符别名（只在「有没有体现这个对象」时用，不做语义评判） */
export const NAMED_ALIAS: Record<string, string[]> = {
  贪吃蛇: ["snake"],
  俄罗斯方块: ["tetris"],
  扫雷: ["minesweeper", "mine"],
  打砖块: ["breakout"],
  五子棋: ["gomoku", "five"],
  计算器: ["calculator", "calc"],
  时钟: ["clock"],
  日历: ["calendar"],
  待办: ["todo"],
  番茄钟: ["pomodoro"],
  大屏: ["dashboard"],
  看板: ["dashboard"],
  图表: ["chart"],
  折线图: ["line", "chart"],
  柱状图: ["bar", "chart"],
  饼图: ["pie", "chart"],
  音乐: ["music", "audio"],
  天气: ["weather"],
  图片: ["image", "img"],
};

/** 机械验收：只判能确定判死的项；上下文缺失记 skipped（不冒充通过） */
export function mechanicalCheck(contract: IntentContract, snap: ArtifactSnapshot): MechanicalResult {
  const failures: Array<{ id: string; desc: string; detail?: string }> = [];
  const skipped: string[] = [];
  const files = snap.files ?? [];

  for (const check of contract.acceptanceChecks) {
    switch (check.kind) {
      case "artifact_exists": {
        if (!files.length) {
          failures.push({ id: check.id, desc: check.desc, detail: "没有任何落盘产物" });
        }
        break;
      }
      case "artifact_nonempty": {
        const empty = files.filter((f) => (f.size ?? 0) <= 0);
        if (empty.length) {
          failures.push({ id: check.id, desc: check.desc, detail: `空文件：${empty.map((f) => f.path).join(", ")}` });
        }
        break;
      }
      case "compile_ok": {
        if (snap.compiled === undefined) skipped.push(check.id);
        else if (!snap.compiled) {
          failures.push({ id: check.id, desc: check.desc, detail: snap.lastError?.slice(0, 200) });
        }
        break;
      }
      case "run_no_error": {
        if (snap.runOk === undefined) skipped.push(check.id);
        else if (!snap.runOk) {
          failures.push({ id: check.id, desc: check.desc, detail: snap.lastError?.slice(0, 200) });
        }
        break;
      }
      case "no_todo":
      case "no_placeholder_code": {
        const withContent = files.filter((f) => typeof f.content === "string" && f.content.length > 0);
        if (!withContent.length) {
          skipped.push(check.id);
          break;
        }
        for (const f of withContent) {
          const hit = PLACEHOLDER_PATTERNS.find((re) => re.test(f.content as string));
          if (hit) {
            failures.push({
              id: check.id,
              desc: check.desc,
              detail: `${f.path} 命中占位特征：${hit.source.slice(0, 60)}`,
            });
          }
        }
        break;
      }
      case "contains_symbol": {
        const target = check.target ?? "";
        const withContent = files.filter((f) => typeof f.content === "string");
        if (!target || !withContent.length) {
          skipped.push(check.id);
          break;
        }
        const hit = withContent.some((f) => (f.content as string).includes(target));
        if (!hit) failures.push({ id: check.id, desc: check.desc, detail: `产物里找不到「${target}」` });
        break;
      }
      case "has_required_words": {
        const withContent = files.filter((f) => typeof f.content === "string");
        // 只有「文本即产物」的交付物（网页/大屏/H5）才查需求词：
        // C++ 控制台代码里不会出现「方向键可控」这类中文词，硬查必然误判。
        // 【V8.4.16 真机】项目里只要残留一个 index.html，就会被判成文本交付物，
        // 于是 C++ 贪吃蛇（类名是 Snake）被要求产物里出现「贪吃蛇」三字 → 误杀。
        // 判据用「本轮真的写了 C/C++/Python 源码」+ language，而不是交付物名字：
        // 网页小游戏（打地鼠）同样交付 game，但它必须查词，不能一起放过。
        // 【真机二次】language 有时仍报 html（技能状态没跟上流水线），但只要本轮落了 .cpp，
        // 就以源码为准 —— 否则 C++ 产物照样被拿去查「贪吃蛇」三个中文字。
        const hasSrc = withContent.some((f) => /\.(c|cc|cpp|cxx|h|hpp|py)$/i.test(f.path));
        const codeDeliverable = hasSrc || contract.language === "cpp";
        const textual =
          !codeDeliverable &&
          (["web", "dashboard", "pdf"].includes(contract.deliverable) ||
            contract.language === "html" ||
            withContent.some((f) => /\.(html?|vue|js|ts|css|json|md)$/i.test(f.path)));
        if (!textual || !withContent.length) {
          skipped.push(check.id);
          break;
        }
        const joined = withContent.map((f) => f.content as string).join("\n");
        // 【真机三次 · 决定性】devmode.buildExisting 这条路径（已有项目直接编译）压根没把本轮源码
        // 传进验收，files 只有一条「产物路径 + 空内容」，等于拿零证据去查中文词 ——
        // 必将判死。上下文缺失按既有原则记 skipped，不冒充通过，也不冤杀。
        if (!joined.trim()) {
          skipped.push(check.id);
          break;
        }
        // 只校验「用户点名的具体对象词」：domain 模板里的抽象要求（中文字体可用 /
        // 方向键可控 / 除零有处理）是评判做得对不对，不是必须出现的字面串。
        // 抽不到点名词 → 直接 skip，交给独立校验员按语义判，不让机械规则一票否决。
        const named = (contract.namedWords ?? []).filter((w) => w && w.length <= 6);
        // 「必须项」也要查：用户在原文里点名要的功能（必须支持 X / 还要 Y），
        // 缺一条就报一条，不能因为产物里出现了别的字就整体放行。
        const must = (contract.mustHave ?? []).filter((w) => w && w.length >= 2);
        if (!named.length && !must.length) {
          skipped.push(check.id);
          break;
        }
        // 中文名词 → 英文标识符别名：网页/H5 里 AI 经常把「贪吃蛇」写成 snake/class Snake，
        // 只按原文查会冤杀（真机 11-19：贪吃蛇代码已编译成功，却因缺三个中文字被判不通过）。
        const hay = joined.toLowerCase();
        const hitWord = (w: string) => {
          const low = w.toLowerCase();
          if (hay.includes(low)) return true;
          const alias = NAMED_ALIAS[w] ?? [];
          return alias.some((a) => hay.includes(a));
        };
        // 必须项：逐条判定，缺哪条报哪条（desc 带原词，验收报告能直接读出缺什么）
        for (const w of must) {
          if (!hitWord(w)) {
            failures.push({
              id: `${check.id}:${w}`,
              desc: `需求明确要求「${w}」，产物里没有体现`,
              detail: w,
            });
          }
        }
        const missing = named.filter((r) => !hitWord(r));
        if (named.length && missing.length === named.length) {
          failures.push({
            id: check.id,
            desc: check.desc,
            detail: `以下需求词在产物里一个都找不到：${missing.join(" / ")}`,
          });
        }
        break;
      }
      default:
        skipped.push(check.id);
    }
  }

  return { ok: failures.length === 0, failures, skipped };
}

/** 契约 -> 给独立校验员的人话（判语义用，不喂全文，喂要点） */
export function contractBrief(contract: IntentContract): string {
  return [
    `交付物：${contract.deliverable}${contract.language ? `（${contract.language}）` : ""}`,
    `必须做到：${contract.hardRequirements.map((r) => `- ${r}`).join(" ")}`,
    `禁止：${contract.forbidden.map((f) => `- ${f}`).join(" ")}`,
  ].join("\n");
}
