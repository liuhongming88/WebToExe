// 用户纠正样本库（P0-6）：把「平台判错 → 用户真正想要」沉到本地，下次同类需求先看历史纠错。
//
// 约束：
//   - 零新依赖，复用项目现有 localStorage 约定（webtoexe.* 前缀）；
//   - 按项目根隔离（不同项目互不污染），未选项目时落全局桶；
//   - 只存用户原话 + 纠正结论，不存代码、不存 Key；
//   - 检索用本地字符/词二元组相似度，不发请求。

import { normalizeIntentText } from "./intentUnderstanding";

export interface IntentFeedbackSample {
  /** 用户原话（触发误判的那句） */
  text: string;
  /** 平台当时的错误理解（语言 / 形态 / 回显结论，可空） */
  wrong?: string;
  /** 用户纠正后的正确答案（可空，二者至少有一个） */
  right?: string;
  /** 来源说明：澄清卡改选 / 手动纠正语言 / 用户否定… */
  note?: string;
  /** 记录时间（毫秒） */
  ts: number;
}

const LS_BASE = "webtoexe.intent.feedback.v1";
const MAX_SAMPLES = 200;
const MAX_FIELD_CHARS = 200;
/** 纠正样本有效期（天）：太久以前的一次性误判参考价值低，自动淘汰，避免污染 few-shot。 */
export const INTENT_FEEDBACK_TTL_DAYS = 180;

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    // 隐私模式 / 单测 node 环境：静默降级，绝不影响主流程
    return null;
  }
}

/** 项目根 → 稳定短键（djb2）：避免把整条路径写进 localStorage 键名。 */
function storageKey(scope?: string): string {
  const s = String(scope ?? "").trim().replace(/[\\/]+$/, "");
  if (!s) return LS_BASE;
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return `${LS_BASE}.${h.toString(36)}`;
}

function clip(v: unknown, max = MAX_FIELD_CHARS): string {
  return String(v ?? "").trim().slice(0, max);
}

function isSample(v: unknown): v is IntentFeedbackSample {
  if (!v || typeof v !== "object") return false;
  const s = v as IntentFeedbackSample;
  return typeof s.text === "string" && s.text.trim().length > 0 && typeof s.ts === "number";
}

/** 读取某个项目（或全局）桶里的纠正样本，最新在前。 */
export function loadIntentFeedback(scope?: string): IntentFeedbackSample[] {
  const ls = storage();
  if (!ls) return [];
  try {
    const raw = JSON.parse(ls.getItem(storageKey(scope)) ?? "[]");
    return Array.isArray(raw) ? raw.filter(isSample) : [];
  } catch {
    return [];
  }
}

function saveIntentFeedback(list: IntentFeedbackSample[], scope?: string): void {
  const ls = storage();
  if (!ls) return;
  try {
    ls.setItem(storageKey(scope), JSON.stringify(list.slice(0, MAX_SAMPLES)));
  } catch {
    // 配额满等写入失败：静默，不影响意图主流程
  }
}

/**
 * 样本治理：淘汰过期样本 + 去重（同原话 + 同结论只留最新）。
 * 返回清理掉的条数（0 = 无需变更）。recordIntentFeedback 落库前自动调用。
 */
export function pruneIntentFeedback(opts: { scope?: string; ttlDays?: number } = {}): number {
  const list = loadIntentFeedback(opts.scope);
  if (!list.length) return 0;
  const ttl = Math.max(1, opts.ttlDays ?? INTENT_FEEDBACK_TTL_DAYS) * 86_400_000;
  const cutoff = Date.now() - ttl;
  const seen = new Set<string>();
  const kept: IntentFeedbackSample[] = [];
  for (const s of list) {
    if (s.ts < cutoff) continue;
    const key = `${s.text}##${s.right ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(s);
  }
  if (kept.length !== list.length) saveIntentFeedback(kept, opts.scope);
  return list.length - kept.length;
}

/**
 * 记录一条纠正样本（去重：同原话 + 同纠正结论只保留最新一条）。
 * 返回落库后的样本；信息不足（只有原话、没有任何纠正结论）时返回 null。
 */
export function recordIntentFeedback(input: {
  text: string;
  wrong?: string;
  right?: string;
  note?: string;
  scope?: string;
}): IntentFeedbackSample | null {
  const text = clip(input.text);
  const wrong = clip(input.wrong);
  const right = clip(input.right);
  if (!text || (!wrong && !right)) return null;
  const sample: IntentFeedbackSample = {
    text,
    wrong: wrong || undefined,
    right: right || undefined,
    note: clip(input.note, 40) || undefined,
    ts: Date.now(),
  };
  // 先治理（过期 + 重复）再落库，保证样本库长期可用
  pruneIntentFeedback({ scope: input.scope });
  const list = loadIntentFeedback(input.scope).filter(
    (s) => !(s.text === text && (s.right ?? "") === (sample.right ?? "")),
  );
  list.unshift(sample);
  saveIntentFeedback(list, input.scope);
  return sample;
}

/** 清空某个项目（或全局）桶；scope 不传 = 全局桶。 */
export function clearIntentFeedback(scope?: string): void {
  const ls = storage();
  if (!ls) return;
  try {
    ls.removeItem(storageKey(scope));
  } catch {
    // 忽略
  }
}

/** 文本 → 特征集合：英文/数字词 + 中文二元组（中文单字太泛，二元组更能区分主题）。 */
function grams(text: string): Set<string> {
  const t = normalizeIntentText(text).toLowerCase();
  const out = new Set<string>();
  for (const w of t.match(/[a-z0-9][a-z0-9_+#.-]{1,}/g) ?? []) out.add(w);
  const cjk = t.replace(/[^\u4e00-\u9fff]/g, "");
  for (let i = 0; i + 1 < cjk.length; i++) out.add(cjk.slice(i, i + 2));
  return out;
}

/** 本地相似度（Jaccard）：0~1，纯函数便于单测。 */
export function intentFeedbackSimilarity(a: string, b: string): number {
  const A = grams(a);
  const B = grams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  A.forEach((x) => {
    if (B.has(x)) inter += 1;
  });
  return inter / (A.size + B.size - inter);
}

/** 检索与本次需求最像的历史纠正样本（默认 top-3，低相似度直接丢弃）。 */
export function retrieveIntentFeedback(
  text: string,
  opts: { scope?: string; limit?: number; minScore?: number } = {},
): IntentFeedbackSample[] {
  const query = normalizeIntentText(text);
  if (!query) return [];
  const minScore = opts.minScore ?? 0.12;
  const limit = Math.max(1, opts.limit ?? 3);
  return loadIntentFeedback(opts.scope)
    .map((s) => ({ s, score: intentFeedbackSimilarity(query, s.text) }))
    .filter((x) => x.score >= minScore)
    .sort((a, b) => b.score - a.score || b.s.ts - a.s.ts)
    .slice(0, limit)
    .map((x) => x.s);
}

/**
 * 组装可注入副脑 context / 网页 AI 提示的 few-shot 片段。
 * 无命中时返回空串（调用方直接跳过，不额外占 token）。
 */
export function buildIntentFeedbackContext(
  text: string,
  opts: { scope?: string; limit?: number; minScore?: number } = {},
): string {
  const samples = retrieveIntentFeedback(text, opts);
  if (!samples.length) return "";
  const lines = samples.map((s) => {
    const parts = [s.right ? `正确：${s.right}` : "", s.wrong ? `曾误判：${s.wrong}` : ""].filter(Boolean);
    return `- 「${clip(s.text, 60)}」→ ${parts.join("；")}`;
  });
  return [
    "历史纠错样本（同类需求，用户纠正过平台判断，请优先按「正确」理解，不要重犯「曾误判」）：",
    ...lines,
  ].join("\n");
}

/**
 * 置信度校准（⑤ · 像语义模型一样看待「自评置信度」）：
 * 模型自评的 confidence 不是真实准确率——平台不能拿它当校准用阈值（55/70/90 是拍脑袋）。
 * 用「与本次需求最像的历史纠错样本」做证据加权：
 *   - 历史同类样本曾被用户纠正过（检索到 ≥minScore 的样本）→ 说明这个需求类型平台常判错，
 *     按命中强度降置信度（最多降 `maxPenalty`），逼出澄清/追问而不是硬开工；
 *   - 无历史纠错 → 维持模型自评（首次见，无证据，不惩罚也不拔高）。
 * 纯函数便于单测；只在 resolveIntent 产出 intentAction 后调用一次。
 *
 * @param confidence   模型/规则自评置信度 0-100
 * @param text         本次需求（归一化后）
 * @param samples      检索到的历史纠错样本（retrieveIntentFeedback 结果，可为空）
 * @param minPenalty   单条样本最小降分（避免命中却几乎不降）
 * @param maxPenalty   最多降多少分（保留模型主体地位，只做纠偏）
 */
export function calibrateIntentConfidence(
  confidence: number,
  text: string,
  samples: IntentFeedbackSample[],
  opts: { minScore?: number; minPenalty?: number; maxPenalty?: number } = {},
): number {
  const base = Number.isFinite(confidence) ? Math.max(0, Math.min(100, Math.round(confidence))) : 55;
  if (!samples.length) return base;
  const minScore = opts.minScore ?? 0.12;
  const minPenalty = opts.minPenalty ?? 8;
  const maxPenalty = opts.maxPenalty ?? 30;
  // 命中强度（Jaccard 相似度）加权：越像历史误判，越该降
  const hits = samples
    .map((s) => ({ s, score: intentFeedbackSimilarity(normalizeIntentText(text), s.text) }))
    .filter((x) => x.score >= minScore)
    .sort((a, b) => b.score - a.score);
  if (!hits.length) return base;
  const top = hits[0].score;
  // 强度映射：score 0.12→minPenalty，1.0→maxPenalty（线性）
  const penalty = Math.round(minPenalty + (maxPenalty - minPenalty) * Math.min(1, top));
  return Math.max(0, Math.min(100, base - penalty));
}
