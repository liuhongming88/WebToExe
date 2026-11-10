// 模块一 · 文本工具协议（Text Tool Protocol）
//
// 网页 AI / RPA 通道不支持 OpenAI function calling，只能返回一段自然语言。
// 该协议要求模型在需要操作文件时输出严格的 JSON 块：
//   {"tool": "read_file", "args": {"path": "src/main.cpp", "start": 1, "end": 20}}
// 平台解析 → 调用 Rust 底层 → 把结果作为新一轮对话回喂模型，直到模型不再调用工具。
//
// 匹配三档：
//   ① ```tool ... ``` 围栏里的严格 JSON；
//   ② 裸 JSON 对象（顶层含 tool 键）；
//   ③ 宽松兜底：容忍尾随逗号、单引号、注释——失败即不猜测，绝不假装执行。
import type { ToolCall } from "./toolRegistry";

export type ToolCallSource = "fence" | "bare" | "lenient";

export interface ParsedToolCall extends ToolCall {
  source: ToolCallSource;
  /** 匹配失败原因（保留原文片段用于打回 AI） */
  malformed?: string;
}

export interface ParseResult {
  calls: ParsedToolCall[];
  /** 无法解析为工具调用的原始片段（可能是最终代码） */
  unmatched: string[];
  /** 是否检测到 finish 语义 */
  finished: boolean;
  finishSummary?: string;
}

const TOOL_LANGS = new Set(["tool", "json", "javascript", "js", "typescript", "ts", ""]);

/** 手动扫描 ``` 围栏：只把工具语言（tool/json/js/ts/空 tag）的围栏视为候选；
 *  其他语言（cpp / python / bash / …）整块跳过，避免把它们的闭合 ``` 误当成新围栏开头。 */
function findToolFences(text: string): Array<{ start: number; end: number; body: string }> {
  const out: Array<{ start: number; end: number; body: string }> = [];
  let i = 0;
  while (i < text.length) {
    const openAt = text.indexOf("```", i);
    if (openAt < 0) break;
    const lineEnd = text.indexOf("\n", openAt + 3);
    if (lineEnd < 0) break;
    const lang = text.slice(openAt + 3, lineEnd).replace(/\r$/, "").trim().toLowerCase();
    const closeAt = text.indexOf("```", lineEnd + 1);
    if (closeAt < 0) break;
    if (TOOL_LANGS.has(lang)) {
      out.push({ start: openAt, end: closeAt + 3, body: text.slice(lineEnd + 1, closeAt) });
    }
    i = closeAt + 3;
  }
  return out;
}

function removeRanges(text: string, ranges: Array<[number, number]>): string {
  if (!ranges.length) return text;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  let out = "";
  let cursor = 0;
  for (const [s, e] of sorted) {
    if (s > cursor) out += text.slice(cursor, s);
    cursor = Math.max(cursor, e);
  }
  out += text.slice(cursor);
  return out;
}

/**
 * 括号平衡扫描裸 JSON：从每个 `{` 出发，跟踪 `{}[]` 深度 + 字符串/转义状态，
 * 直到匹配的 `}`。返回按起点升序、彼此不重叠的候选片段（供严格/宽松解析使用）。
 * 非贪婪 `\{[\s\S]*?\}` 无法处理嵌套 args 对象，必须显式扫描。
 */
function findBalancedBraces(text: string): Array<{ start: number; end: number; body: string }> {
  const out: Array<{ start: number; end: number; body: string }> = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "{") {
      i++;
      continue;
    }
    let depth = 0;
    let inStr = false;
    let strCh = "";
    let escaped = false;
    let j = i;
    let matchedEnd = -1;
    for (; j < text.length; j++) {
      const c = text[j];
      if (inStr) {
        if (escaped) {
          escaped = false;
          continue;
        }
        if (c === "\\") {
          escaped = true;
          continue;
        }
        if (c === strCh) inStr = false;
        continue;
      }
      if (c === '"' || c === "'") {
        inStr = true;
        strCh = c;
        continue;
      }
      if (c === "{" || c === "[") depth++;
      else if (c === "}" || c === "]") {
        depth--;
        if (depth === 0) {
          matchedEnd = j;
          break;
        }
      }
    }
    if (matchedEnd < 0) break;
    out.push({ start: i, end: matchedEnd, body: text.slice(i, matchedEnd + 1) });
    i = matchedEnd + 1;
  }
  return out;
}

/** 是否是本框架认识的工具调用形状 */
function isToolShape(v: unknown): v is { tool: string; args?: Record<string, unknown> } {
  return (
    !!v &&
    typeof v === "object" &&
    typeof (v as { tool?: unknown }).tool === "string" &&
    (v as { tool: string }).tool.trim().length > 0 &&
    ((v as { args?: unknown }).args === undefined ||
      (typeof (v as { args?: unknown }).args === "object" && (v as { args: object }).args !== null))
  );
}

function tryStrict(text: string): unknown | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 宽松兜底解析：只处理最常见的模型小错，绝不做语义推断。
 * - 尾随逗号 → 去掉；
 * - 单引号字符串 → 换成双引号（跳过已用双引号的字段）；
 * - // 行注释 → 删除；
 * 解析失败即返回 null。
 */
function tryLenient(text: string): unknown | null {
  let s = text;
  s = s.replace(/\/\/[^\n\r]*/g, "");
  s = s.replace(/,(\s*[}\]])/g, "$1");
  s = s.replace(/'/g, '"');
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function asCalls(v: unknown, source: ToolCallSource, out: ParsedToolCall[], unmatched: string[]): void {
  if (Array.isArray(v)) {
    for (const item of v) asCalls(item, source, out, unmatched);
    return;
  }
  if (isToolShape(v)) {
    out.push({
      name: v.tool.trim(),
      args: (v.args ?? {}) as Record<string, unknown>,
      source,
    });
    return;
  }
  if (v && typeof v === "object") {
    // {tool_calls: [...]} 变体
    const inner = (v as { tool_calls?: unknown }).tool_calls;
    if (Array.isArray(inner)) {
      for (const item of inner) asCalls(item, source, out, unmatched);
      return;
    }
  }
  unmatched.push(typeof v === "string" ? v : JSON.stringify(v));
}

/** 从模型纯文本回复中抽取工具调用；返回按出现顺序排列的 calls + 剩余非工具片段 */
export function parseToolCalls(text: string): ParseResult {
  const calls: ParsedToolCall[] = [];
  const unmatched: string[] = [];
  const rest = String(text ?? "");

  // ① 工具围栏（跳过 cpp/python 等其他语言的整块，避免误吞）
  const consumed: Array<[number, number]> = [];
  for (const fence of findToolFences(rest)) {
    const body = fence.body.trim();
    if (!body) continue;
    const before = calls.length;
    const strict = tryStrict(body);
    if (strict !== null) asCalls(strict, "fence", calls, unmatched);
    if (calls.length === before) {
      const lenient = tryLenient(body);
      if (lenient !== null) asCalls(lenient, "lenient", calls, unmatched);
    }
    if (calls.length > before) consumed.push([fence.start, fence.end]);
  }

  // ② 剔除已消费围栏，剩下的用括号平衡扫描定位裸 JSON
  const cleaned = removeRanges(rest, consumed);
  for (const cand of findBalancedBraces(cleaned)) {
    const body = cand.body;
    const strict = tryStrict(body);
    if (strict !== null && isToolShape(strict)) {
      asCalls(strict, "bare", calls, []);
      continue;
    }
    const lenient = tryLenient(body);
    if (lenient !== null && isToolShape(lenient)) {
      asCalls(lenient, "lenient", calls, []);
    }
  }

  const finished = calls.some((c) => c.name === "finish");
  const finishSummary = finished
    ? String(
        (calls.find((c) => c.name === "finish")?.args as { summary?: unknown } | undefined)?.summary ??
          "完成",
      )
    : undefined;

  return { calls, unmatched, finished, finishSummary };
}

/** 把工具观察结果重新编码为回喂给模型的对话片段 */
export function formatObservation(call: ParsedToolCall, ok: boolean, payload: unknown): string {
  const head = `【工具观察 · ${call.name}】`;
  if (ok) {
    const body = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
    return `${head}\n${body}\n（如仍需要更多信息请继续输出工具 JSON；如需结束请输出 {"tool":"finish","args":{"summary":"…"}}）`;
  }
  return `${head}\n执行失败：${JSON.stringify(payload)}\n（请修正参数或改换工具，不要重复相同的错误调用）`;
}

/** 系统 Prompt 中告诉模型协议格式（网页 AI 通道专用） */
export const TEXT_PROTOCOL_PROMPT = [
  "【工具协议 · 必须严格遵守】",
  "你不能直接读写文件，只能通过工具与项目交互。需要工具时，用 ```tool 围栏输出严格 JSON，例如：",
  "```tool",
  '{"tool": "read_file", "args": {"path": "src/main.cpp", "start": 1, "end": 20}}',
  "```",
  "可用工具：list_dir / read_file / grep / syntax_check / build / apply_patch / finish。",
  "apply_patch 用于修改文件，args.patch 传一段 SEARCH/REPLACE 补丁块；",
  "finish 用于结束本轮，args.summary 简述结论。",
  "不要在同一轮里既调工具又给完整代码。平台会把工具执行结果作为新一轮消息回给你。",
].join("\n");
