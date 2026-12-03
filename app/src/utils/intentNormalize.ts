// P0-3 归一化 + 否定作用域标记（设计文档 13-natural-language-understanding.md 承诺的独立入口）。
//
// 职责：把用户原话整理成「平台能执行的结构」，规则先跑、零 token、可解释：
//   - 文本归一化（零宽字符 / 中英文引号 / 全角空格）；
//   - 否定 / 对比归约（「不是 A 要 B」→ 取 B，A 进 excluded）；
//   - 指代消解（「刚才那个 / 再大一点」绑定上一轮）；
//   - 否定作用域标记（「别用 C++」「不用联网」「不需要登录」→ 结构化禁区）。
//
// 本文件是薄封装层：底层正则与既有函数仍住在 intentUnderstanding.ts（唯一实现），
// 这里提供设计文档承诺的稳定公共 API，避免调用方直接依赖内部文件布局。

import {
  normalizeIntentText,
  resolveContrast,
  resolveAnaphora,
  needsContext,
  type SlotId,
} from "./intentUnderstanding";

export type { SlotId } from "./intentUnderstanding";

/** 否定作用域：一条「不要 X」类表达的结构化结果。 */
export interface NegationScope {
  /** 否定词（别用 / 不用 / 不需要 / 禁止 / 不能 …） */
  marker: string;
  /** 被否定的对象（C++ / 联网 / 登录 …） */
  target: string;
  /** 原文片段，便于回显「我理解你不要 X」 */
  raw: string;
}

/** 归一化结果：供 L1 意图判定与副脑 prompt 共同消费。 */
export interface NormalizedIntent {
  /** 归一化后的文本（对比归约 + 指代消解后的最终文本） */
  text: string;
  /** 对比表达里被否定的项（不是 A 的 A），转成「明确排除」 */
  excluded: string[];
  /** 否定作用域列表（别用 C++ / 不用联网 …） */
  negations: NegationScope[];
  /** 是否依赖上一轮上下文（指代 / 裸修改指令） */
  needsContext: boolean;
  /** 原始输入（归一化前），用于回显与纠错样本 */
  original: string;
}

// 否定作用域正则：只匹配「否定词 + 对象」的短表达，不碰「不是 A 要 B」这类对比
// （对比由 resolveContrast 处理，避免双重归约）。
const NEGATION_RE =
  /(别用|不要用|不用|不需要|不必|禁止|不能|不允许|别|不要|不要有)\s*([\u4e00-\u9fa5A-Za-z0-9+#._\-]{1,20})/g;

/** 抽取否定作用域。返回去重后的结构化禁区，供「明确排除」与验收项消费。 */
export function extractNegationScopes(raw: string): NegationScope[] {
  const t = normalizeIntentText(raw);
  const out: NegationScope[] = [];
  const seen = new Set<string>();
  for (const m of t.matchAll(NEGATION_RE)) {
    const marker = m[1];
    const target = m[2].trim();
    if (!target) continue;
    // 「不是 A 要 B」里的 A 由 resolveContrast 收进 excluded，这里不重复标记
    if (/^不是|并非/.test(marker)) continue;
    const key = `${marker}:${target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ marker, target, raw: m[0] });
  }
  return out;
}

/**
 * 统一归一化入口：对比归约 → 指代消解 → 否定作用域标记。
 * 顺序有意为之：先归约对比（「不是 A 要 B」取 B），再绑指代，最后扫否定作用域。
 */
export function normalizeForIntent(
  raw: string,
  recentDialogue: string[] = [],
): NormalizedIntent {
  const original = String(raw ?? "");
  const base = normalizeIntentText(original);
  const contrast = resolveContrast(base);
  const withContext = resolveAnaphora(contrast.text, recentDialogue);
  const negations = extractNegationScopes(withContext);
  // 对比的 excluded 与否定作用域的 target 合并去重，作为「明确排除」的唯一来源
  const excluded = Array.from(
    new Set<string>([
      ...contrast.excluded,
      ...negations.map((n) => n.target),
    ]),
  );
  return {
    text: withContext,
    excluded,
    negations,
    needsContext: needsContext(base),
    original,
  };
}

/** 把归一化结果渲染成给副脑/prompt 的事实块（与设计文档 P0-3 消费方式一致）。 */
export function renderNormalizedBlock(n: NormalizedIntent): string {
  const lines: string[] = ["【意图归一化 · 事实源】"];
  lines.push(`归约后需求：${n.text}`);
  if (n.excluded.length) {
    lines.push(`明确排除（禁止生成）：${n.excluded.join("、")}`);
  }
  if (n.negations.length) {
    lines.push(
      `否定作用域：${n.negations.map((x) => `${x.marker}${x.target}`).join("、")}`,
    );
  }
  if (n.needsContext) {
    lines.push("本轮依赖上一轮上下文（指代/裸修改），须绑定最近产物。");
  }
  return lines.join("\n");
}
