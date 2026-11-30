// 语义重排（Semantic Rerank）：把 BM25 关键词粗筛的候选交给免费模型池，
// 判断哪些与当前任务「真正语义相关」（措辞不同 / 换说法也算），解决关键词召回漏召回。
//
// 纯函数：prompt 构造与结果解析都可单测；LLM 调用由 memory store 注入，
// 失败一律降级回 BM25 结果——记忆门禁「只告警不阻断」的铁律不变。

export interface RerankCandidate {
  id: string;
  /** 事件类型（issue / fix / conclusion / decision / attempt / note） */
  kind: string;
  /** 事件正文（已截断，控制 Token） */
  text: string;
}

/** 事件类型 → 中文标签（供 LLM 更准确地理解候选性质） */
const KIND_CN: Record<string, string> = {
  issue: "失败",
  conclusion: "结论",
  attempt: "做法",
  fix: "修复",
  decision: "决策",
  note: "备注",
};

const RERANK_SYSTEM = [
  "你是记忆检索的语义相关性判断器。给你一条「当前任务描述」和一批「候选历史记忆」，",
  "判断哪些候选与当前任务真正相关——措辞不同但指同一类事、近义说法、换种表达都算相关；",
  "完全无关（不同主题、不同技术、不同目标）的不要选。",
  "",
  "只输出一个 JSON 数组，元素是相关候选的编号（整数），按相关度从高到低排列。",
  "没有任何相关候选时输出 []。不要输出任何其它文字。",
].join("\n");

/** 构造语义重排的 system / user prompt（纯文本，便于单测） */
export function buildRerankPrompt(
  query: string,
  candidates: RerankCandidate[],
): { system: string; user: string } {
  const list = candidates
    .map((c, i) => `[${i}] ${KIND_CN[c.kind] ?? c.kind}：${c.text}`)
    .join("\n");
  return {
    system: RERANK_SYSTEM,
    user: [
      `【当前任务】${query}`,
      "",
      "【候选历史记忆】",
      list,
      "",
      "请输出相关候选的编号数组，例如 [0, 2]。",
    ].join("\n"),
  };
}

/** 宽容解析 LLM 返回的编号数组：抓所有整数、去重、过滤越界，按出现顺序返回 */
export function parseRerankIndices(raw: string, count: number): number[] {
  const text = String(raw ?? "").trim();
  if (!text) return [];
  const nums = text.match(/-?\d+/g);
  if (!nums) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const n of nums) {
    const i = Number(n);
    if (!Number.isInteger(i) || i < 0 || i >= count || seen.has(i)) continue;
    seen.add(i);
    out.push(i);
  }
  return out;
}

/** 可注入的 LLM 通道（与 api.chatWithTools 兼容，单测可 mock） */
export interface ChatLike {
  (
    messages: unknown[],
    tools: unknown[],
    maxTokens?: number,
  ): Promise<{ ok: boolean; content: string }>;
}

/**
 * 调 LLM 判断候选与当前任务的语义相关性，返回相关候选编号（按相关度排序）。
 * 返回 null = LLM 不可用 / 异常（调用方降级）；返回 [] = LLM 判定全不相关。
 * 纯编排函数：prompt 构造与解析复用 buildRerankPrompt / parseRerankIndices，chat 注入。
 */
export async function rerankByLLM(
  query: string,
  candidates: RerankCandidate[],
  chat: ChatLike,
  maxTokens = 256,
): Promise<number[] | null> {
  if (!candidates.length) return [];
  const { system, user } = buildRerankPrompt(query, candidates);
  try {
    const resp = await chat(
      [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      [],
      maxTokens,
    );
    if (!resp.ok) return null;
    return parseRerankIndices(resp.content, candidates.length);
  } catch {
    return null;
  }
}
