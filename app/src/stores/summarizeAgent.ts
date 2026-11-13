// V6.5-3 长文本归纳：Map-Reduce 摘要代理（「读万卷书」能力）。
//
// 主脑擅长「写代码」，不擅长吞下 10 份长文档——超上下文。本代理把长文本
// 分块（Map），每块独立总结成要点，再一次性全局归纳（Reduce），把 O(N) 的
// 上下文压力压成 O(块数) 的要点流。
//
// 全部走本地网关 chatWithTools（免费模型池），零新增依赖。
import { api } from "../api/invoke";

export interface SummarizeSource {
  /** 来源名（文件名 / 文档标题），用于分块标注与溯源 */
  name: string;
  /** 正文（可为多份文件拼接，内部按 chunkChars 再切） */
  text: string;
}

export interface SummarizeOptions {
  /** 每块字符上限（默认 3500，适配免费模型上下文） */
  chunkChars?: number;
  /** Map 阶段并发度（默认 2，串行 1） */
  concurrency?: number;
  /** 最大块数（超出则报错，防失控） */
  maxChunks?: number;
  /** 进度回调（Map 阶段每块完成） */
  onProgress?: (done: number, total: number, chunkName: string) => void;
}

export interface MapResult {
  /** 块名（sourceName#块号） */
  name: string;
  /** 该块要点（模型输出） */
  summary: string;
}

export interface SummarizeResult {
  ok: boolean;
  /** 最终归纳（Reduce 输出） */
  final: string;
  /** 各块要点（供溯源） */
  chunks: MapResult[];
  /** 原始块数 / 成功块数 */
  totalChunks: number;
  successChunks: number;
  model: string;
  error?: string;
}

const SYSTEM_MAP = [
  "你是文档要点提炼助手。给你一段文档分块，请输出 3-6 条要点，每条一行、不超过 40 字，",
  "只保留事实与结论，丢弃冗余修辞。不要复述原文，不要输出分块标题之外的任何解释。",
].join("");

const SYSTEM_REDUCE = [
  "你是跨文档全局归纳助手。给你各分块的要点（已按来源标注），请输出一份结构化归纳：",
  "1. 【核心结论】3-5 条，每条一句话；",
  "2. 【关键事实】按主题分组列出，标注来源（块名）；",
  "3. 【待确认/风险】如有不一致或存疑处单独列出；",
  "4. 【衍生问题】归纳过程中发现的新问题（可选）。",
  "只依据给定的要点，不要补写原文没有的内容。",
].join("");

/** 把文本切成 ≤chunkChars 的块（按换行聚合，避免切断语义行；极长单行硬切） */
export function chunkText(text: string, chunkChars: number, maxChunks: number): string[] {
  const lines = text.split(/\r?\n/);
  const chunks: string[] = [];
  let buf = "";
  for (const line of lines) {
    if (buf.length + line.length + 1 > chunkChars && buf.length > 0) {
      chunks.push(buf);
      buf = "";
      if (chunks.length >= maxChunks) break;
    }
    // 单行超过 chunkChars：按 chunkChars 硬切
    let rest = line;
    while (rest.length > chunkChars) {
      chunks.push(rest.slice(0, chunkChars));
      rest = rest.slice(chunkChars);
      if (chunks.length >= maxChunks) break;
    }
    buf = buf ? `${buf}\n${rest}` : rest;
  }
  if (buf.trim() && chunks.length < maxChunks) chunks.push(buf);
  return chunks;
}

async function mapChunk(name: string, text: string): Promise<MapResult> {
  const r = await api.chatWithTools(
    [
      { role: "system", content: SYSTEM_MAP },
      { role: "user", content: `【分块：${name}】\n${text}` },
    ],
    [],
    1024,
  );
  if (!r.ok) throw new Error(`块「${name}」总结失败：${r.note ?? r.content.slice(0, 80)}`);
  return { name, summary: r.content.trim() };
}

async function reduceChunks(chunks: MapResult[]): Promise<string> {
  const block = chunks.map((c) => `【${c.name}】\n${c.summary}`).join("\n\n");
  const r = await api.chatWithTools(
    [
      { role: "system", content: SYSTEM_REDUCE },
      { role: "user", content: `以下为全部块要点：\n\n${block}` },
    ],
    [],
    2048,
  );
  if (!r.ok) throw new Error(`全局归纳失败：${r.note ?? r.content.slice(0, 80)}`);
  return r.content.trim();
}

/**
 * 运行 Map-Reduce 摘要。
 * @param sources 多份来源（文件名 + 正文）
 * @param goal 归纳目标（如「生成项目架构说明书」），注入 Reduce 阶段
 */
export async function summarizeMapReduce(
  sources: SummarizeSource[],
  goal: string,
  opts: SummarizeOptions = {},
): Promise<SummarizeResult> {
  const chunkChars = Math.max(1000, Math.min(12000, opts.chunkChars ?? 3500));
  const concurrency = Math.max(1, Math.min(4, opts.concurrency ?? 2));
  const maxChunks = Math.max(1, Math.min(64, opts.maxChunks ?? 48));

  const flat: Array<{ name: string; text: string }> = [];
  for (const s of sources) {
    const text = (s.text ?? "").trim();
    if (!text) continue;
    const pieces = chunkText(text, chunkChars, maxChunks - flat.length);
    pieces.forEach((p, i) => flat.push({ name: `${s.name}#${i + 1}`, text: p }));
  }
  if (flat.length === 0) {
    return { ok: false, final: "", chunks: [], totalChunks: 0, successChunks: 0, model: "", error: "没有可归纳的内容" };
  }
  if (flat.length >= maxChunks) {
    return {
      ok: false,
      final: "",
      chunks: [],
      totalChunks: flat.length,
      successChunks: 0,
      model: "",
      error: `内容过大：${flat.length} 块 ≥ 上限 ${maxChunks}，请缩小范围或提高 chunkChars`,
    };
  }

  // ---- Map 阶段（限并发，串行保进度） ----
  const chunks: MapResult[] = [];
  const errors: string[] = [];
  let done = 0;
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, flat.length) }, async () => {
    while (next < flat.length) {
      const job = flat[next++];
      try {
        chunks.push(await mapChunk(job.name, job.text));
      } catch (e) {
        errors.push((e as Error)?.message ?? String(e));
      }
      done++;
      opts.onProgress?.(done, flat.length, job.name);
    }
  });
  await Promise.all(workers);

  if (chunks.length === 0) {
    return {
      ok: false,
      final: "",
      chunks: [],
      totalChunks: flat.length,
      successChunks: 0,
      model: "",
      error: errors[0] ?? "所有分块总结均失败",
    };
  }

  // ---- Reduce 阶段 ----
  let final = "";
  let model = "";
  try {
    const reduceText = goal ? `${goal}\n\n${SYSTEM_REDUCE}` : SYSTEM_REDUCE;
    const r = await api.chatWithTools(
      [
        { role: "system", content: reduceText },
        { role: "user", content: `以下为全部块要点：\n\n${chunks.map((c) => `【${c.name}】\n${c.summary}`).join("\n\n")}` },
      ],
      [],
      3072,
    );
    if (!r.ok) throw new Error(`全局归纳失败：${r.note ?? r.content.slice(0, 80)}`);
    final = r.content.trim();
    model = r.model;
  } catch (e) {
    // Reduce 失败：降级为块要点拼接（至少不丢 Map 成果）
    final = chunks.map((c) => `【${c.name}】\n${c.summary}`).join("\n\n");
    errors.push((e as Error)?.message ?? "Reduce 失败，已降级为要点拼接");
  }

  return {
    ok: true,
    final,
    chunks,
    totalChunks: flat.length,
    successChunks: chunks.length,
    model,
    ...(errors.length ? { error: errors.join("；") } : {}),
  };
}
