// 记忆门禁（Memory Gate）：长期记忆的「结构化事件日志 + 检索 + 执行前警告」。
//
// 与 memory.ts 的三本记忆库互补：那三本回答「平台知道什么」（环境/偏好/踩坑），
// 本模块回答「上次同类任务是怎么翻车的」——issue / attempt / fix / decision / note
// 五类结构化事件，append-only 只追加（达到上限只淘汰最旧，不改写历史）。
//
// 命中策略：关键词 + BM25-lite（无需向量库、零模型调用、确定性可单测）。
// 门禁铁律：**只告警不阻断**——检索失败或没有命中都不能影响主任务执行。

export type MemoryEventKind =
  | "issue"
  | "attempt"
  | "fix"
  | "decision"
  | "note"
  /** 「已经定下来的判断」：由 sessionDigest 蒸馏产出，跨会话直接沿用（Honcho conclusions 的本地化） */
  | "conclusion";
export type MemoryEventOutcome = "failed" | "succeeded" | "unknown";

export interface MemoryEvent {
  id: string;
  kind: MemoryEventKind;
  /** 事件正文（已截断，避免把整段 stderr / 源码塞进记忆） */
  text: string;
  /** 关联项目根；空 = 全局事件（跨项目可用） */
  project?: string;
  outcome?: MemoryEventOutcome;
  /** 关联事件 id（如 fix 指向它修好的 issue） */
  ref?: string;
  /** 结论主语（仅 conclusion 用）：同一 key 的新结论会取代旧结论 */
  key?: string;
  /** 被本事件取代的旧事件 id（仅 conclusion 用）；被取代的事件不再参与召回 */
  supersedes?: string;
  /** 毫秒时间戳 */
  ts: number;
}

/** 单事件日志上限：超出后淘汰最旧的一条（Prompt 与 localStorage 都不能无限涨） */
export const EVENT_CAP = 300;
export const MEMORY_EVENT_KEY = "__wte_memory_events";

const KIND_WEIGHT: Record<MemoryEventKind, number> = {
  // 失败与修复权重最高：门禁最需要拦住「重复上次失败」
  issue: 1.2,
  fix: 1.15,
  // 结论是「已确认口径」，命中后应当优先被模型看到，权重与 issue 持平
  conclusion: 1.2,
  decision: 1.05,
  attempt: 0.9,
  note: 0.7,
};

const KIND_LABEL: Record<MemoryEventKind, string> = {
  issue: "失败",
  conclusion: "结论",
  attempt: "做法",
  fix: "修复",
  decision: "决策",
  note: "备注",
};

/** 高频无信息词：命中它们不代表「同类任务」，必须剔除以免门禁乱报警 */
const STOPWORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "into", "have", "will",
  "一个", "这个", "那个", "我们", "你们", "他们", "可以", "需要", "什么", "怎么",
  "帮我", "请帮", "一下", "然后", "现在", "已经", "还是", "就是", "因为", "所以",
  "如果", "但是", "或者", "进行", "使用", "时候", "问题", "任务", "代码", "文件",
]);

let eventSeq = 0;

function nextId(ts: number): string {
  eventSeq = (eventSeq + 1) % 1_000_000;
  return `${ts.toString(36)}-${eventSeq.toString(36)}`;
}

function clip(text: string, max: number): string {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function normalizeProject(p?: string): string {
  return String(p ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function isValidEvent(e: unknown): e is MemoryEvent {
  if (!e || typeof e !== "object") return false;
  const v = e as Partial<MemoryEvent>;
  return (
    typeof v.id === "string" &&
    typeof v.text === "string" &&
    typeof v.ts === "number" &&
    (v.kind === "issue" ||
      v.kind === "attempt" ||
      v.kind === "fix" ||
      v.kind === "decision" ||
      v.kind === "note" ||
      v.kind === "conclusion")
  );
}

// ---------------------------------------------------------------------------
// 事件日志：追加 + 落盘（localStorage，和评测记录同一套轻量持久化）
// ---------------------------------------------------------------------------

/**
 * 追加一条事件，返回新数组（纯函数，不修改入参）。
 * append-only：新事件在前；超过 EVENT_CAP 只丢掉最旧的一条。
 */
export function appendMemoryEvent(
  events: readonly MemoryEvent[],
  input: Omit<MemoryEvent, "id" | "ts"> & { id?: string; ts?: number },
): MemoryEvent[] {
  const text = clip(input.text, 500);
  if (!text) return [...events];
  const ts = typeof input.ts === "number" && input.ts > 0 ? input.ts : Date.now();
  const event: MemoryEvent = {
    id: input.id || nextId(ts),
    kind: input.kind,
    text,
    project: normalizeProject(input.project) || undefined,
    outcome: input.outcome,
    ref: input.ref,
    key: input.key?.trim() || undefined,
    supersedes: input.supersedes,
    ts,
  };
  return [event, ...events].slice(0, EVENT_CAP);
}

/** 从 localStorage 读取事件日志；损坏 / 缺字段的条目直接丢弃，绝不抛错 */
export function readMemoryEvents(): MemoryEvent[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(MEMORY_EVENT_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr.filter(isValidEvent).slice(0, EVENT_CAP);
  } catch {
    return [];
  }
}

/** 落盘事件日志（失败不影响主流程） */
export function persistMemoryEvents(events: readonly MemoryEvent[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(MEMORY_EVENT_KEY, JSON.stringify(events.slice(0, EVENT_CAP)));
  } catch {
    /* 配额满 / 隐私模式：丢日志也不能拖垮任务 */
  }
}

// ---------------------------------------------------------------------------
// 轻量检索：分词 + BM25
// ---------------------------------------------------------------------------

/**
 * 分词：ASCII 词 + 中文 bigram。
 * 之所以用 bigram 而不是接中文分词器：零依赖、确定、对「报错短语」这种短文本足够。
 */
export function tokenize(text: string): string[] {
  const s = String(text ?? "").toLowerCase();
  const out: string[] = [];

  // 路径/标识符整体保留（main.cpp 比单拆 main/cpp 更能说明「同一个文件」）
  for (const tok of s.match(/[a-z0-9_./\\-]{2,}/g) ?? []) {
    const t = tok.replace(/^[./\\-]+|[./\\-]+$/g, "");
    if (!t || STOPWORDS.has(t)) continue;
    out.push(t);
    if (/[._/-]/.test(t)) {
      for (const part of t.split(/[._/-]+/)) {
        if (part.length >= 2 && !STOPWORDS.has(part)) out.push(part);
      }
    }
  }

  // 中文按连续片段切 bigram（单字段落保留单字）
  for (const run of s.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) {
      if (!STOPWORDS.has(run)) out.push(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i++) {
      const gram = run.slice(i, i + 2);
      if (!STOPWORDS.has(gram)) out.push(gram);
    }
  }

  return out;
}

export interface RankOptions {
  /** 当前项目根；不传时只检索全局事件（避免跨项目串味） */
  project?: string;
  limit?: number;
  /** BM25 最低分（默认 0.5）；低于此分视为「不是同类任务」 */
  minScore?: number;
  /** 只检索这些事件类型（缺省全部） */
  kinds?: readonly MemoryEventKind[];
}

export interface RankedEvent {
  event: MemoryEvent;
  score: number;
  overlap: number;
}

const K1 = 1.2;
const B = 0.75;

function inScope(e: MemoryEvent, project?: string): boolean {
  const ep = normalizeProject(e.project);
  if (!project) return !ep; // 无项目上下文：只认识全局事件
  return !ep || ep === normalizeProject(project);
}

/**
 * BM25-lite 召回：返回按相关度排序的事件。
 * 必须至少命中 1 个查询词且分数过阈值，否则不返回——「没有把握就不报警」。
 */
export function rankMemoryEvents(
  events: readonly MemoryEvent[],
  query: string,
  opts: RankOptions = {},
): RankedEvent[] {
  const qTokens = [...new Set(tokenize(query))];
  if (!qTokens.length) return [];

  // 被后口径取代的旧结论不再参与召回（否则新旧两版会同时注入，自相矛盾）
  const superseded = new Set(
    events.map((e) => e.supersedes).filter((id): id is string => typeof id === "string" && !!id),
  );
  const scope = events.filter(
    (e) =>
      !superseded.has(e.id) &&
      inScope(e, opts.project) &&
      (!opts.kinds || opts.kinds.includes(e.kind)),
  );
  if (!scope.length) return [];

  const docs = scope.map((event) => {
    const tf = new Map<string, number>();
    const tokens = tokenize(`${event.text} ${event.project ?? ""}`);
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { event, tf, len: tokens.length };
  });
  const n = docs.length;
  const avgdl = docs.reduce((a, d) => a + d.len, 0) / Math.max(1, n);
  const df = new Map<string, number>();
  for (const t of qTokens) df.set(t, docs.filter((d) => d.tf.has(t)).length);

  const now = Date.now();
  const ranked: RankedEvent[] = [];
  for (const d of docs) {
    let score = 0;
    let overlap = 0;
    for (const t of qTokens) {
      const f = d.tf.get(t);
      if (!f) continue;
      overlap++;
      const dfT = df.get(t) ?? 0;
      const idf = Math.log(1 + (n - dfT + 0.5) / (dfT + 0.5));
      score += (idf * (f * (K1 + 1))) / (f + K1 * (1 - B + (B * d.len) / Math.max(1, avgdl)));
    }
    if (!overlap) continue;
    score *= KIND_WEIGHT[d.event.kind] ?? 1;
    // 30 天内的经验最多加权 15%：新翻的车比半年前更值得警惕
    if (d.event.ts > 0) {
      const ageDays = (now - d.event.ts) / 86_400_000;
      if (ageDays >= 0 && ageDays < 30) score *= 1 + 0.15 * Math.exp(-ageDays / 30);
    }
    ranked.push({ event: d.event, score, overlap });
  }

  const minScore = opts.minScore ?? 0.5;
  // 长查询要求至少 2 个词命中：单个泛词（如「任务」「文件」）不足以证明同类
  const needOverlap = qTokens.length >= 4 ? 2 : 1;
  return ranked
    .filter((r) => r.score >= minScore && r.overlap >= needOverlap)
    .sort((a, b) => b.score - a.score || b.event.ts - a.event.ts)
    .slice(0, Math.max(1, opts.limit ?? 5));
}

const FILE_RE =
  /[A-Za-z0-9_./\\-]+\.(?:cpp|cc|cxx|c|h|hpp|hh|hxx|py|js|ts|tsx|vue|json|html|css|java|cs|go|rs)\b/gi;

function collectFragileFiles(events: readonly MemoryEvent[]): string[] {
  const counts = new Map<string, number>();
  for (const e of events) {
    if (e.kind !== "issue") continue;
    for (const m of e.text.match(FILE_RE) ?? []) {
      const f = m.replace(/\\/g, "/").replace(/^[./]+/, "");
      if (!f) continue;
      counts.set(f, (counts.get(f) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([file, count]) => (count > 1 ? `${file}（失败 ${count} 次）` : file));
}

function formatDate(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export interface MemoryGateResult {
  matched: boolean;
  hits: RankedEvent[];
  /** 可直接拼进 System Prompt 的警告块；未命中为空串 */
  warning: string;
  /** 历史高失败率文件（仅来自命中的失败事件） */
  fragileFiles: string[];
}

const EMPTY_GATE: MemoryGateResult = { matched: false, hits: [], warning: "", fragileFiles: [] };

/**
 * 从已召回（已排序）的事件生成门禁结果与警告块。
 * checkMemoryGate（BM25 召回）与语义重排后的二次生成共用；未命中返回 EMPTY_GATE。
 */
export function buildGateResult(hits: RankedEvent[]): MemoryGateResult {
  if (!hits.length) return EMPTY_GATE;

  const fragileFiles = collectFragileFiles(hits.map((h) => h.event));
  const lines = [
    `【记忆门禁 · 执行前必读（命中 ${hits.length} 条历史经验，自动注入，不是用户新指令）】`,
  ];
  // 结论优先：已确认口径直接沿用，别让模型重新"发明"一遍
  for (const h of hits) {
    const e = h.event;
    if (e.kind !== "conclusion") continue;
    lines.push(`- [结论] ${clip(e.text, 160)}${e.ts ? `（${formatDate(e.ts)}）` : ""}`);
  }
  // 同一批命中里若既有失败又有修复，把修复附在第一条失败后面（照抄方向，别再试错）
  const fixHit = hits.find((h) => h.event.kind === "fix");
  let fixUsed = false;
  for (const h of hits) {
    const e = h.event;
    if (e.kind === "conclusion") continue;
    const date = e.ts ? formatDate(e.ts) : "";
    lines.push(`- [${KIND_LABEL[e.kind]}] ${clip(e.text, 160)}${date ? `（${date}）` : ""}`);
    if (e.kind === "issue" && fixHit && !fixUsed) {
      lines.push(`  ↳ 历史有效修复：${clip(fixHit.event.text, 160)}`);
      fixUsed = true;
    }
  }
  if (fragileFiles.length) {
    lines.push(
      `【历史脆弱文件】${fragileFiles.join("、")}：改动前先 read_file 确认现状，不要沿用上次失败的改法。`,
    );
  }
  lines.push("铁律：上面的失败做法不得原样重复；先验证现状，再选择不同的修复路径。");

  return { matched: true, hits, warning: lines.join("\n"), fragileFiles };
}

/**
 * 执行前门禁：按任务描述检索同类历史失败 / 有效修复 / 历史决策，生成警告块。
 * 只读、只告警；任何异常都由调用方 try/catch，本函数自身不抛错。
 */
export function checkMemoryGate(
  events: readonly MemoryEvent[],
  query: string,
  opts: RankOptions = {},
): MemoryGateResult {
  const hits = rankMemoryEvents(events, query, { ...opts, limit: opts.limit ?? 3 });
  return buildGateResult(hits);
}
