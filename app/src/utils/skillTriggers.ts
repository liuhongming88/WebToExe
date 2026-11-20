// 技能触发句解析（融入 mattpocock/skills 的 "description 写成 Use when… 可枚举触发条件" 实践）。
//
// 为什么需要：外部通用技能（~/.agents/skills 下标准 SKILL.md）的 description 都是
// "Use when the user wants to ... , mentions 'xxx', or wants ..." 这种可枚举触发句。
// 平台原生的 RULES 正则只认内置技能的技术栈关键词（大屏/Qt/网页…），读不到外部技能的
// 真实用途。本模块把 description 里的触发条件抽成一组可匹配的子句，喂给技能匹配评分，
// 让「装一个 SKILL.md 就能被自动路由命中」成立。
//
// 设计约束：
// - 纯函数、零依赖，可在 node 测试环境直接跑；
// - 只做「加分信号」，不覆盖内置 RULES 的强特征，避免外部技能抢跑内置大屏/Qt 硬锁；
// - 中英文触发词都认（Use when / 当用户 / 适用于 / 用于）。

/** 触发句最大条数：防止一个超长 description 冲刷评分 */
const MAX_TRIGGERS = 24;
/** 单条触发短语最小长度（字符），过滤 "or"/"和" 之类噪声 */
const MIN_PHRASE_LEN = 2;

/**
 * 从技能 description 里抽出可枚举的触发短语。
 *
 * 支持的写法：
 *   "Use when the user wants to build features, mentions 'red-green-refactor', or wants integration tests."
 *   "当用户想要调试性能问题时使用。诊断某个崩溃、报错或变慢的程序。"
 *   "适用于：数据大屏 / 可视化看板；用于实时监控场景。"
 *
 * @returns 归一化后的触发短语数组（小写、去引号、去重）；无 Use when 结构时返回 []。
 */
export function parseUseWhenTriggers(description: string): string[] {
  const desc = (description ?? "").trim();
  if (!desc) return [];

  // 1) 优先截取 "Use when ..." / "当用户 ... 时使用" 触发段；没有则退回整段（含"适用于/用于"）
  let triggerText = "";
  const useWhen = desc.match(/use\s+when\s+([\s\S]+)/i);
  const whenUser = desc.match(/当用户([\s\S]+?)(?:时使用|时使用|时调用|调用)/);
  if (useWhen) {
    triggerText = useWhen[1];
  } else if (whenUser) {
    triggerText = whenUser[1];
  } else {
    // 没有显式触发引导词时，只在 "适用于/用于/用于诊断" 之后取，避免把整篇介绍当触发词
    const applyTo = desc.match(/(?:适用于|用于|适合)([\s\S]+)/);
    triggerText = applyTo ? applyTo[1] : "";
  }
  if (!triggerText) return [];

  // 2) 去掉句尾户型说明与 markdown 噪声，按中英文分隔切分
  triggerText = triggerText.replace(/[`*_]/g, "");
  const parts = triggerText.split(
    /[,，;；。、/|]|\s+or\s+|\s+或者\s+|\s+或\s+|\band\s+/i,
  );

  // 3) 归一化：小写、去首尾引号/空白、去常见引导动词前缀（让短语更贴近用户原话）
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of parts) {
    let p = raw
      .trim()
      .toLowerCase()
      // 先去掉所有引号/通配符：'red-green-refactor' → red-green-refactor（引导词剥离依赖干净文本）
      .replace(/[`"*_'“”‘’]/g, "")
      .replace(/^[（）()\s]+|[（）()\s]+$/g, "")
      // 英文单句 Trigger 常以后缀句号结束；标点不是需求语义，保留会让 includes 永远漏配。
      .replace(/[.!?]+\s*$/g, "")
      .replace(/^(the user|user)\s+/i, "")
      .replace(/^(mentions?|says?|uses?)\s+/i, "")
      .replace(/^(wants?|needs?)\s+(to\s+)?/i, "")
      .replace(/^trying\s+to\s+/i, "")
      .replace(/^to\s+/i, "")
      .trim();
    if (p.length < MIN_PHRASE_LEN) continue;
    // 中文短语保留；英文短语至少含一个字母，避免纯空格/符号
    if (!/[\u4e00-\u9fa5]/.test(p) && !/[a-z0-9]/.test(p)) continue;
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    if (out.length >= MAX_TRIGGERS) break;
  }
  return out;
}

/** 去掉英文短语里的通配符噪声，便于子串匹配 */
function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_"“”‘’]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 计算触发短语对需求的命中分。
 * 每个被命中的短语 +1；命中「整段长短语」（>=6 字）额外 +1（更具体的触发条件更可信）。
 * 上限 8 分，避免长 description 无限加分。
 */
export function triggerScore(requirement: string, triggers: string[]): number {
  if (!triggers.length) return 0;
  const text = normalizeForMatch(requirement);
  let score = 0;
  for (const t of triggers) {
    const phrase = normalizeForMatch(t);
    if (phrase && text.includes(phrase)) {
      score += 1;
      if (phrase.length >= 6) score += 1;
    }
  }
  return Math.min(score, 8);
}

/** description -> (name, 触发短语) 映射的构建助手，供 skillAgent 评分使用 */
export function buildTriggerIndex(descriptions: Record<string, string>): Record<string, string[]> {
  const index: Record<string, string[]> = {};
  for (const [name, desc] of Object.entries(descriptions ?? {})) {
    const trig = parseUseWhenTriggers(desc);
    if (trig.length) index[name] = trig;
  }
  return index;
}

// ─────────────────────────────────────────────────────────────────────────────
// 思想①（借自 Auto Ontology "Prefer reusing a reviewed artifact over inventing
// one yourself"）：retrieval-before-generation。
// 落地映射：平台的「已审核产物」= 成功闭环自动组装的组合技能（名字以「自动·」开头，
// 每步 result.ok 才打包），以及外部验证过的技能。选技能时先检索这批已审核产物，
// 命中即优先复用，而不是让模型每次重新发明一套步骤。与 FixMemory / 组合技能自组装同理念。
// ─────────────────────────────────────────────────────────────────────────────

/** 已审核产物：成功闭环沉淀的技能/修法 */
export interface ReviewedArtifact {
  name: string;
  description?: string;
  /** 被验证成功的次数，越高越可信（缺省 1） */
  wins?: number;
}

/** 识别技能名是否为「已审核产物」：成功闭环自动组装的组合技能 */
export function isReviewedArtifact(name: string): boolean {
  const n = String(name ?? "").trim();
  return n.startsWith("自动·") || /^auto[\s·:：-]/i.test(n);
}

/**
 * 从可用技能里收集已审核产物池。
 * 名字即需求的浓缩（「自动·<需求前24字>」），即便没有 description 也能靠名称命中。
 */
export function collectReviewedArtifacts(
  available: string[],
  descriptions?: Record<string, string>,
  winsByName?: Record<string, number>,
): ReviewedArtifact[] {
  return (available ?? [])
    .filter(isReviewedArtifact)
    .map((name) => ({
      name,
      description: descriptions?.[name] ?? "",
      wins: Math.max(1, winsByName?.[name] ?? 1),
    }));
}

/** 从「自动·xxx」的名字里抽出用于匹配的词（整词优先，长中文串退化为 2 字滑窗） */
function reuseWords(name: string): string[] {
  const bare = name.replace(/^自动·/, "").replace(/^auto[\s·:：-]/i, "").trim();
  if (!bare) return [];
  const tokens = bare.split(/[\s,，、;；/|·:：-]+/).filter(Boolean);
  const words: string[] = [];
  for (const tok of tokens) {
    const norm = normalizeForMatch(tok);
    if (!norm) continue;
    // 整词命中最可靠：直接收整词（长词也给，匹配时用 includes）
    if (norm.length <= 12) {
      words.push(norm);
      continue;
    }
    // 超长中文串：取 2 字滑窗（去重），供调用方逐个 includes
    for (let i = 0; i + 2 <= norm.length; i += 1) {
      const bigram = norm.slice(i, i + 2);
      if (/[\u4e00-\u9fa5]{2}/.test(bigram) && !words.includes(bigram)) words.push(bigram);
    }
  }
  return words.slice(0, 24);
}

/** 命中门槛：低于此分视为噪声，不复用（避免「自动·」前缀本身刷分） */
const REUSE_HIT_MIN = 3;
/** wins 加成上限（log2 封顶），防止高频技能无限加分 */
const REUSE_WIN_CAP = 4;

/**
 * 检索优先评分：在已审核产物池里找与当前需求最契合的一个。
 * score = 名称词命中(整词 +3 / 2字滑窗 +2) + description 触发句(triggerScore) + log2(wins) 加成(≤4)。
 * @returns 命中则返回最高分产物，未达门槛返回 null。
 */
export function reviewedReuseScore(
  requirement: string,
  artifacts: ReviewedArtifact[],
): { name: string; score: number; reason: string } | null {
  const text = normalizeForMatch(requirement);
  if (!text || !artifacts?.length) return null;
  let best: { name: string; score: number; reason: string } | null = null;
  for (const a of artifacts) {
    let score = 0;
    const hits: string[] = [];
    for (const w of reuseWords(a.name)) {
      if (!text.includes(w)) continue;
      const gain = w.length === 2 ? 2 : 3;
      score += gain;
      if (hits.length < 3) hits.push(w);
    }
    if (a.description) {
      const trig = parseUseWhenTriggers(a.description);
      const ts = triggerScore(requirement, trig);
      if (ts > 0) {
        score += ts;
        for (const t of trig) {
          if (hits.length >= 3) break;
          const p = normalizeForMatch(t);
          if (p && text.includes(p)) hits.push(p);
        }
      }
    }
    if (score < REUSE_HIT_MIN) continue;
    const winBonus = Math.min(REUSE_WIN_CAP, Math.floor(Math.log2(Math.max(1, a.wins ?? 1))));
    score += winBonus;
    const wins = Math.max(1, a.wins ?? 1);
    if (!best || score > best.score) {
      best = {
        name: a.name,
        score,
        reason: `复用已审核技能「${a.name}」（命中 ${hits.join("、") || "语义"}，验证 ${wins} 次）`,
      };
    }
  }
  return best;
}
