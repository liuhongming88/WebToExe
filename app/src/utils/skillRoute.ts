// 第三方 / 知识类技能路由表（skillRoute.json）。
//
// 背景：平台内置技能的意图路由写在 requirement.ts，第三方技能（uizze-ui、grilling、tdd…）
// 一个入口都没有，用户不打 @ 就永远命中不了。本模块把「技能名 → 触发词」外置成数据文件，
// 让新增技能不必改代码；只在算分、白名单、优先级三件事上做逻辑。
//
// 安全边界：
// - 只认**已安装**的技能（installed 列表里的 id，或外部目录的 ext__<id>），装了才会被命中；
// - negative 词命中直接扣分（避免「优化这块界面」误触发 cpp-coding-standards 之类）；
// - 纯函数，不读盘、不碰 store，单测直接喂参数。
import raw from "../data/skillRoute.json";

export type SkillRouteMode = "prompt-mount" | "select";

export interface SkillRouteRule {
  id: string;
  title?: string;
  kind?: "skill-package" | "external" | "builtin";
  mode: SkillRouteMode;
  priority?: number;
  /** 命中后注入正文的字符预算（缺省 900）：索引/路由类技能需要更长入口，按规则单独放宽。 */
  budget?: number;
  triggers: { strong?: string[]; weak?: string[] };
  negative?: string[];
}

export interface SkillRouteMatch {
  id: string;
  title: string;
  mode: SkillRouteMode;
  score: number;
  strong: string[];
  weak: string[];
  budget?: number;
}

const RULES: SkillRouteRule[] = ((raw as { rules?: SkillRouteRule[] }).rules ?? []).filter(
  (r) => r && typeof r.id === "string" && r.id.trim() && r.triggers,
);

export const SKILL_ROUTE_RULES: SkillRouteRule[] = RULES;

/** 外部技能目录在平台侧带 ext__ 前缀；路由表只写裸 id，匹配时两种都认。 */
export function normalizeSkillId(name: string): string {
  return (name || "").replace(/^ext__/i, "").trim();
}

function installedIdSet(installed: string[]): Set<string> {
  const s = new Set<string>();
  for (const n of installed ?? []) {
    const id = normalizeSkillId(n).toLowerCase();
    if (id) s.add(id);
  }
  return s;
}

/** 词命中：英文按词边界，中文按子串（CJK 没有词边界）。 */
function hits(text: string, words: string[] | undefined): string[] {
  const t = (text ?? "").toLowerCase();
  if (!t || !words?.length) return [];
  const out: string[] = [];
  for (const w of words) {
    const kw = w.toLowerCase().trim();
    if (!kw) continue;
    const isAscii = /^[\w\s.+#/-]+$/.test(kw);
    if (isAscii) {
      const re = new RegExp(`(^|[^a-z0-9])${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`, "i");
      if (re.test(t)) out.push(w);
    } else if (t.includes(kw)) {
      out.push(w);
    }
  }
  return out;
}

/**
 * 命中最高分的第三方技能。
 * 只返回**已安装**且得分 > 0 的规则；同分按 priority 再按 strong 数量决胜。
 */
export function matchSkillRoute(
  text: string,
  installed: string[],
  rules: SkillRouteRule[] = SKILL_ROUTE_RULES,
): SkillRouteMatch | null {
  const present = installedIdSet(installed);
  const t = (text ?? "").trim();
  if (!t || !present.size) return null;
  let best: SkillRouteMatch | null = null;
  let bestPriority = -1;
  for (const rule of rules) {
    const id = normalizeSkillId(rule.id);
    if (!present.has(id.toLowerCase())) continue; // 没装 = 不可用，绝不给模型幻觉入口
    const strong = hits(t, rule.triggers.strong);
    const weak = hits(t, rule.triggers.weak);
    const neg = hits(t, rule.negative);
    const score = strong.length * 3 + weak.length * 1 - neg.length * 3;
    if (score <= 0) continue;
    const priority = rule.priority ?? 0;
    if (
      !best ||
      score > best.score ||
      (score === best.score && (priority > bestPriority || (priority === bestPriority && strong.length > best.strong.length)))
    ) {
      best = { id, title: rule.title ?? id, mode: rule.mode, score, strong, weak, budget: rule.budget };
      bestPriority = priority;
    }
  }
  return best;
}

/** 全文本 @ 标签里，命中已安装技能的那些（@uizze-ui / @tdd / @Grilling 都认）。 */
export function taggedSkills(text: string, installed: string[], max = 3): string[] {
  const present = installedIdSet(installed);
  const out: string[] = [];
  for (const id of parseAtTags(text)) {
    const norm = normalizeSkillId(id).toLowerCase();
    if (!present.has(norm)) continue;
    const real = (installed ?? []).find((n) => normalizeSkillId(n).toLowerCase() === norm);
    if (real && !out.includes(real)) out.push(real);
    if (out.length >= max) break;
  }
  return out;
}

/** 抽取文本里所有 @token（任意位置，去重；不判白名单）。中文标签同样有效（@架构师）。 */
export function parseAtTags(text: string, max = 8): string[] {
  const out: string[] = [];
  const re = /@([^\s@，。！？；：、,.!?;:()（）[\]【】"“”'‘’]{1,24})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text ?? "")) && out.length < max) {
    const t = m[1].replace(/[^\p{L}\p{N}_.\-/#]/gu, "");
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}
