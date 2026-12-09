// utils/skillBrain.ts —— 技能大脑的纯打分/排序函数（V9.6）
//
// 定位：agent 大脑在「内置路由拿不准」时，自动在三个仓库搜用户需求相关的技能：
//   repo1 内置技能库（skills.list，40 个）
//   repo2 内置子技能仓库（gamedev/eng/shortdrama，本机随包，Rust skill_brain_catalog 列目录）
//   repo3 社区插件市场（dsh_market_search，联网，只出候选不自动安装——用户红线）
//
// 本文件只做「分词 + 打分 + 选优」，不含 IPC / 副作用，方便单测。
// 打分统一放 TS 侧（Rust 只列目录+解析 frontmatter），避免 Rust/TS 双份评分逻辑漂移。
//
// 打分公式（归一 0-100，2026-12-09 真实语料校正）：
//   - 每个域（title/description/name）用**重叠系数** overlap = |需求∩域| / min(|需求|,|域|)：
//     只要一方包含另一方就算高分，对长描述/长需求都稳健——「代码审查」(3 token 需求)
//     对 eng/code-review 的长中文描述应得满分，而不是被分母稀释到 2 分。
//   - title/description 用 noisy-OR 合并（权重 0.7 / 0.6，证据可叠加、单项封顶不互斥）：
//     combined = 1 - (1 - 0.7×ot) × (1 - 0.6×od)。
//   - name（技能 id，如 cpp_console / godot-2d-movement）是**加成**不是分母：
//     id 极少出现在自然语言需求里，若把它当分母会把所有候选都压到 0；命中加成最高 +10。
//   - score = clamp(100 × combined + nameBonus, 0, 100)。

/** 技能来源：内置技能库 / 内置子技能仓库 / 社区插件市场 */
export type BrainSource = "builtin" | "sub" | "market";

/** 技能大脑的候选条目（三仓库归一后的统一形状） */
export interface BrainCandidate {
  id: string;
  repo: string;
  source: BrainSource;
  title: string;
  description: string;
  /** 0-100，scoreSkill 产出 */
  score: number;
  /** 社区插件市场的 npm/git 包名（source="market" 时才有；只出候选，不自动安装） */
  pluginName?: string;
}

/** 供 scoreSkill 的候选文本域 */
export interface BrainFields {
  name: string;
  title: string;
  description: string;
}

/** 打分权重（见文件头注释）：noisy-OR 合并，单项封顶、可叠加 */
const TITLE_W = 0.7;
const DESC_W = 0.6;
const NAME_BONUS_MAX = 10;

/** 选优默认阈值：低于它不自动接管（保守：只在置信时自动执行/注入，否则交给下游请示） */
export const BRAIN_THRESHOLD = 40;

/** 社区插件市场搜索超时兜底（网络慢/无索引时不让大脑拖住主流程） */
export const BRAIN_MARKET_TIMEOUT_MS = 2000;

/** 同一需求最近一次搜索的缓存有效期（秒）：routeSkill 与 generateWithTools 都会触发，避免重复搜市场 */
export const BRAIN_CACHE_MS = 30_000;

/** 把 "c++"→"cpp"、"c#"→"csharp" 归一，让 id/标题里的常见词能和需求对上 */
const LATIN_ALIAS: Record<string, string> = {
  "c++": "cpp",
  "c#": "csharp",
};

/**
 * 分词：CJK 连续串产出二元组（单字串产出单字）+ 拉丁/数字词（≥2 字符）。
 * 需求与候选共用同一套分词，保证打分口径一致。
 */
export function tokenize(text: string): string[] {
  const out = new Set<string>();
  let lower = String(text ?? "").toLowerCase();
  // 别名归一：让 "C++" 与 "cpp" 能互相命中
  for (const [from, to] of Object.entries(LATIN_ALIAS)) {
    lower = lower.split(from).join(to);
  }
  // CJK 连续串：len>=2 产出所有二元组；len==1 产出单字
  const cjkRuns = lower.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    const chars = Array.from(run);
    if (chars.length === 1) {
      out.add(chars[0]);
    } else {
      for (let i = 0; i + 1 < chars.length; i++) out.add(chars[i] + chars[i + 1]);
    }
  }
  // 拉丁/数字词（≥2 字符；丢弃单字母噪音 "a"/"I"）
  const words = lower.match(/[a-z0-9]{2,}/g) ?? [];
  for (const w of words) out.add(w);
  return Array.from(out);
}

/**
 * 对单个候选打分（0-100）。见文件头注释的公式。
 * query 为用户需求；fields 为该候选的 name（id）/ title / description。
 */
export function scoreSkill(query: string, fields: BrainFields): number {
  const qTokens = new Set(tokenize(query));
  if (qTokens.size === 0) return 0;
  // 重叠系数：|需求∩域| / min(|需求|,|域|)——一方包含另一方即高分，对长域/长需求都稳健
  const overlap = (raw: string): number => {
    const toks = tokenize(raw);
    if (toks.length === 0) return 0;
    let shared = 0;
    for (const t of toks) if (qTokens.has(t)) shared++;
    const denom = Math.min(qTokens.size, toks.length);
    return denom > 0 ? shared / denom : 0;
  };
  const ot = overlap(fields.title);
  const od = overlap(fields.description);
  const on = overlap(fields.name);
  // noisy-OR：title/desc 证据可叠加、单项封顶不互斥（避免 desc-only 被 1/2.5 压到 40 以下）
  const combined = 1 - (1 - TITLE_W * ot) * (1 - DESC_W * od);
  const score = Math.round(Math.min(100, Math.max(0, combined * 100 + NAME_BONUS_MAX * on)));
  return score;
}

/**
 * 从候选中选优：得分最高的候选，且必须 ≥ threshold。
 * 同分时按 source 优先级（builtin > sub > market）稳定排序，再按 id 字典序。
 */
export function pickWinner(
  candidates: BrainCandidate[],
  threshold: number = BRAIN_THRESHOLD,
): BrainCandidate | null {
  if (!candidates || candidates.length === 0) return null;
  const priority: Record<BrainSource, number> = { builtin: 3, sub: 2, market: 1 };
  const sorted = [...candidates].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const pa = priority[a.source] ?? 0;
    const pb = priority[b.source] ?? 0;
    if (pb !== pa) return pb - pa;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const top = sorted[0];
  if (!top) return null;
  return top.score >= threshold ? top : null;
}

/** 生成 BrainCandidate（打分），供 store 把三仓库条目归一后排序。 */
export function toCandidate(
  input: { id: string; repo: string; source: BrainSource; title: string; description: string; pluginName?: string },
  query: string,
): BrainCandidate {
  return {
    ...input,
    score: scoreSkill(query, { name: input.id, title: input.title, description: input.description }),
  };
}

/** 常见中文虚词/泛动词（单字），社区市场关键词推导时剥掉，让剩余片段更可能 substring 命中插件元数据 */
const CJK_FILLER = /[的了和与及或是在有就都而个为我对你他要能会可这那之来去用把被还很说想等做请帮让给出]+/g;

/**
 * 推导社区插件市场的搜索关键词。
 *
 * dsh_market_search 的 filter_dsh 是「整串 substring 包含匹配」，而我们的需求常是
 * 一整句中文（如「帮我写一个控制台程序统计文本字数」），整串不可能出现在插件元数据里。
 * 所以这里抽一个**短的、substring 可行的**关键词：
 *   - 有英文/数字词 → 取最长者（pdf / excel / chart 这类最可能命中）；
 *   - 否则剥掉中文虚词后取最长连续片段（截 8 字）；
 *   - 兜底取原需求前 8 字。
 * 只影响 repo3 的「预 surface 候选」，不影响 repo1/repo2 打分（那用完整需求）。
 */
export function marketKeyword(text: string): string {
  const s = String(text ?? "").trim();
  if (!s) return "";
  const words = s.match(/[a-zA-Z0-9]{2,}/g) ?? [];
  const longestWord = words.sort((a, b) => b.length - a.length)[0];
  if (longestWord) return longestWord.toLowerCase();
  const stripped = s.replace(CJK_FILLER, " ").trim();
  const frags = stripped.split(/\s+/).filter(Boolean);
  const longestFrag = [...frags].sort((a, b) => b.length - a.length)[0];
  if (longestFrag) return longestFrag.slice(0, 8);
  return s.slice(0, 8);
}
