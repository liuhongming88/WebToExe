// 会话结论蒸馏（Session Digest）：把「单次会话里的临时信息」炼成「跨会话可复用的结论」。
//
// 只提取 Honcho 的 Deriver 那一环（原始对话 → conclusions），但不引入任何后台服务、
// 不调用模型：纯规则、确定性、可单测。抽取边界收得很死——
//   只沉淀**已经定下来**的东西（决策 / 长期偏好）；
//   「建议 / 可以考虑 / 要不要 / 是否 / 待定」这类未定表述一律丢弃。
// 把犹豫当结论，是记忆系统里代价最高的错误（会长期污染后续所有会话）。
//
// 与 memoryGate 的分工：
//   memoryGate 记「发生过什么」（issue / attempt / fix / decision / note 流水）
//   本模块产出 conclusion（「已经确认的判断」），由 memory.appendConclusion 落库，
//   下次同类任务开始时按既有 BM25 召回，注入 System Prompt。

import { tokenize } from "./memoryGate";

export type DigestKind = "decision" | "preference";

export interface DigestInput {
  /** 用户本轮需求原文 */
  user: string;
  /** 本轮最终答复（模型给出的结论性内容） */
  content?: string;
  /** 本轮真正成功的工具名（不含 finish） */
  tools?: readonly string[];
  /** 本轮是否成功收尾；失败会话不沉淀结论（失败只进 issue） */
  ok: boolean;
  /** 项目根（结论按项目隔离） */
  project?: string;
  /** 已有结论（用于去重，避免同一件事反复沉淀） */
  existing?: ReadonlyArray<{ text: string; project?: string }>;
  /** 单次最多产出几条结论 */
  limit?: number;
}

export interface DigestConclusion {
  kind: DigestKind;
  /** 结论正文（已截断 200 字） */
  text: string;
  /** 归一化主语 token，用于「同一件事后来改了口径」的冲突判定 */
  key: string;
  /** 置信度，用于排序与上限截断 */
  confidence: number;
  project?: string;
}

/** 已经定下来的语气：最终定为 / 改用 / 以后都 / 不再 / 统一为…… */
const DECISION_RE =
  /(最终(?:定为|决定|采用|确定)|定为|确定用|决定(?:用|采用|改成|改为)|改用|换成|改成|以后都|以后一律|不再用|不再|统一用|统一为|一律用|必须用)/;

/** 长期偏好表述（出现在需求原文里才算数） */
const PREF_RE = /(以后都|以后一律|一律|统一|每次都要|默认|不要用|只用|偏好|习惯用)/;

/** 未定 / 建议 / 假设：出现即放弃，不沉淀 */
const TENTATIVE_RE = /(建议|可以考虑|或许|也许|如需|如果你|要不要|是否|待定|再看|先试试|不一定)/;

/** 纯过程性、无复用价值的句子 */
const NOISE_RE = /(已经完成|任务完成|如上|见上|已生成|已修复|谢谢|收到)/;

const MAX_TEXT = 200;
const MAX_KEY_TOKENS = 3;

function clip(text: string, max: number): string {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max) : s;
}

/** 句子切分：只按句末标点与换行，保留原句完整性 */
export function splitSentences(text: string): string[] {
  return String(text ?? "")
    .split(/[。！？!?\n]+/)
    .map((s) => s.replace(/^[\s\-*•·]+/, "").trim())
    .filter((s) => s.length >= 4 && s.length <= MAX_TEXT);
}

/** 归一化主语：取信息量最高的 3 个 token 拼 key（同一件事改口径时 key 相同） */
export function conclusionKey(text: string): string {
  const toks = [...new Set(tokenize(text))];
  if (!toks.length) return "";
  return toks.slice(0, MAX_KEY_TOKENS).join("|");
}

/** 两段文本是否在说同一件事（token 重合率 ≥ 0.7，取较短一方做分母） */
export function sameTopic(a: string, b: string): boolean {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  if (!ta.size || !tb.size) return false;
  let hit = 0;
  for (const t of ta) if (tb.has(t)) hit++;
  return hit / Math.min(ta.size, tb.size) >= 0.7;
}

/**
 * 蒸馏一次会话的结论。
 * 输入只有「用户的诉求」和「最终答复」——工具流水不进结论（那是 attempt 的职责）。
 */
export function digestSession(input: DigestInput): DigestConclusion[] {
  if (!input.ok) return [];
  const limit = Math.max(1, Math.min(6, input.limit ?? 4));
  const out: DigestConclusion[] = [];
  const accepted: string[] = [];
  const existing = input.existing ?? [];

  const scan = (raw: string, kind: DigestKind, confidence: number) => {
    const pattern = kind === "decision" ? DECISION_RE : PREF_RE;
    for (const s of splitSentences(raw)) {
      if (NOISE_RE.test(s)) continue;
      if (TENTATIVE_RE.test(s)) continue;
      if (!pattern.test(s)) continue;
      const text = clip(s, MAX_TEXT);
      const key = conclusionKey(text);
      if (!key) continue;
      // 库里已有同一件事 → 不重复沉淀（只会导致同一结论被反复注入）
      if (existing.some((e) => sameTopic(e.text, text))) continue;
      if (accepted.some((a) => sameTopic(a, text))) continue;
      accepted.push(text);
      out.push({ kind, text, key, confidence, project: input.project });
    }
  };

  // 决策优先（最终答复里定下来的口径），偏好其次（需求原文里的长期约定）
  scan(input.content ?? "", "decision", 0.9);
  scan(input.user, "preference", 0.8);

  return out
    .sort((a, b) => b.confidence - a.confidence || a.text.length - b.text.length)
    .slice(0, limit);
}
