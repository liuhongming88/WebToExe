// V8.0 步骤 3 · Tool Call 救援插件（Tool Call Rescue）
//
// 免费池里的小模型（deepseek/glm/qwen 的各种免费档）经常「知道该调工具，但格式乱飘」：
//   ① 把调用写成 markdown 围栏里的 JSON，甚至带 `tool_calls` 外壳；
//   ② 写成半截 JSON（少右括号 / 尾随逗号 / 单引号），网关严格解析后 tool_calls 变空；
//   ③ 干脆写成纯文本 `read_file(path="src/main.cpp")` 或 `name: write_file` + `path: ...`。
// 原生 tool_calls 为空时，toolLoop 会直接以 final 收尾（内容也空时更是 chat_failed 罢工），
// 整个 Agent 就跑不下去了。
//
// 本模块只做一件事：**尽最大努力把文本还原成可执行的工具请求**，且只认 toolRegistry 里
// 真实存在且 available 的工具、且必填参数齐全才放行——宁可救不回来，也不构造假调用。
import { getTool, listTools, type ToolSpec } from "./toolRegistry";

export interface SalvagedCall {
  id: string;
  name: string;
  arguments: string;
}

export type SalvageStrategy = "fence" | "inline-json" | "regex-call" | "regex-args";

export interface SalvageResult {
  calls: SalvagedCall[];
  strategy: SalvageStrategy | null;
  /** 给 trace / 左栏日志看的一行说明 */
  note: string;
}

interface RawCall {
  name: string;
  args: unknown;
}

/** 模型常把参数写成同义词（content/code、file/path），命中时才做一次改键 */
const ARG_ALIASES: Record<string, string> = {
  content: "code",
  source: "code",
  body: "code",
  text: "code",
  file: "path",
  filename: "path",
  filepath: "path",
  file_path: "path",
  target_path: "path",
  regex: "pattern",
  keyword: "pattern",
};

const NAME_KEYS = ["name", "tool", "tool_name", "toolName", "action", "function_name", "functionName"];
const ARG_KEYS = ["arguments", "args", "parameters", "params", "input", "tool_input", "toolInput"];
const WRAPPER_KEYS = ["tool_calls", "toolCalls", "function_calls", "calls"];
/** 非参数键：平铺形态下要排除，否则会被当成工具入参 */
const META_KEYS = new Set([...NAME_KEYS, "id", "type", "tool_call_id", "index", "role", "status"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 从 start 处的 { 或 [ 开始做配平切片（跳过字符串内部的括号） */
export function balancedSlice(text: string, start: number): string | null {
  const open = text[start];
  if (open !== "{" && open !== "[") return null;
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let quote = "";
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** 半截 JSON 收尾：补未闭合的引号 / 括号，去掉尾随逗号 */
export function balanceFix(raw: string): string {
  let out = raw.trim();
  if (!out) return out;
  const stack: string[] = [];
  let quote = "";
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") stack.pop();
  }
  // 尾随逗号（可能多个）
  out = out.replace(/,\s*$/, "");
  let tail = "";
  if (quote) tail += quote;
  while (stack.length) {
    const o = stack.pop();
    tail += o === "{" ? "}" : "]";
  }
  out += tail;
  // 字符串里换行是非法的，稳妥起见转义（代码类参数常见）
  return out;
}

/** 把单引号字符串改写成双引号（小模型极爱用 Python 风格的字面量） */
function normalizeQuotes(s: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === '"') {
      out += ch;
      if (ch === "\\") {
        out += s[i + 1] ?? "";
        i++;
        continue;
      }
      if (ch === '"') quote = "";
      continue;
    }
    if (quote === "'") {
      if (ch === "\\") {
        out += s[i + 1] ?? "";
        i++;
        continue;
      }
      if (ch === "'") {
        out += '"';
        quote = "";
        continue;
      }
      out += ch === '"' ? '\\"' : ch;
      continue;
    }
    if (ch === "'") {
      out += '"';
      quote = "'";
      continue;
    }
    if (ch === '"') {
      out += '"';
      quote = '"';
      continue;
    }
    out += ch;
  }
  if (quote === "'") out += '"';
  return out;
}

function stripTrailingCommas(s: string): string {
  return s.replace(/,\s*([}\]])/g, "$1");
}

/** 无引号键：{name: "x"} → {"name": "x"} */
function quoteBareKeys(s: string): string {
  return s.replace(/([{,]\s*)([A-Za-z_][\w]*)\s*:/g, '$1"$2":');
}

/** 宽松 JSON 解析：原样 → 去注释 → 单引号/裸键/尾随逗号修复 → 补括号 */
export function tryParseJson(raw: string): unknown {
  const t = (raw ?? "").trim();
  if (!t) return undefined;
  const noComment = t.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  const variants: string[] = [
    t,
    noComment,
    stripTrailingCommas(noComment),
    stripTrailingCommas(quoteBareKeys(noComment)),
    stripTrailingCommas(normalizeQuotes(noComment)),
    stripTrailingCommas(quoteBareKeys(normalizeQuotes(noComment))),
    balanceFix(noComment),
    balanceFix(stripTrailingCommas(normalizeQuotes(noComment))),
  ];
  for (const v of variants) {
    if (!v || !v.trim()) continue;
    try {
      return JSON.parse(v);
    } catch {
      /* 下一个变体 */
    }
  }
  return undefined;
}

/** 读一个裸值（不依赖 JSON 语法），返回 [值, 结束下标] */
function readValueAt(text: string, start: number): [unknown, number] {
  const m = /^\s*/.exec(text.slice(start));
  let i = start + (m ? m[0].length : 0);
  if (i >= text.length) return [undefined, i];
  const ch = text[i];
  if (ch === '"' || ch === "'" || ch === "`") {
    let buf = "";
    for (let j = i + 1; j < text.length; j++) {
      const c = text[j];
      if (c === "\\") {
        const n = text[j + 1] ?? "";
        buf += n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r" : n;
        j++;
        continue;
      }
      if (c === ch) return [buf, j + 1];
      buf += c;
    }
    return [buf, text.length]; // 未闭合：返回已读部分
  }
  const rest = text.slice(i);
  if (/^(true|false)\b/.test(rest)) return [rest.startsWith("true"), i + (rest.startsWith("true") ? 4 : 5)];
  if (/^null\b/.test(rest)) return [null, i + 4];
  const num = /^-?\d+(?:\.\d+)?/.exec(rest);
  if (num) return [Number(num[0]), i + num[0].length];
  const bare = /^[^,\n}\])\r]+/.exec(rest);
  if (!bare) return [undefined, i];
  const val = bare[0].trim();
  return [val === "" ? undefined : val, i + bare[0].length];
}

/** 把 `path: src/main.cpp, lang: cpp` 这类文本解析成对象（跳过字符串内部，避免误吃代码里的 x=y） */
export function parseLooseArgs(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const KEY = /([A-Za-z_][\w]*)\s*[:=]\s*/g;
  let consumed = 0;
  let m: RegExpExecArray | null;
  while ((m = KEY.exec(text))) {
    if (m.index < consumed) continue;
    const [value, end] = readValueAt(text, m.index + m[0].length);
    if (value !== undefined) {
      out[m[1]] = value;
      consumed = end;
    }
  }
  return out;
}

function pickName(o: Record<string, unknown>): string {
  for (const k of NAME_KEYS) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function pickArgs(o: Record<string, unknown>): unknown {
  for (const k of ARG_KEYS) {
    if (k in o) return o[k];
  }
  const flat: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (META_KEYS.has(k)) continue;
    flat[k] = v;
  }
  return flat;
}

/** 递归挖出所有候选调用（容忍 tool_calls 外壳 / function 嵌套 / {tool: args} 单键形态） */
function collectCandidates(v: unknown, out: RawCall[], depth = 0): void {
  if (depth > 4 || v == null) return;
  if (Array.isArray(v)) {
    for (const item of v) collectCandidates(item, out, depth + 1);
    return;
  }
  if (!isPlainObject(v)) return;
  for (const k of WRAPPER_KEYS) {
    const inner = v[k];
    if (Array.isArray(inner)) {
      for (const it of inner) collectCandidates(it, out, depth + 1);
    } else if (isPlainObject(inner) && pickName(inner)) {
      collectCandidates(inner, out, depth + 1);
    }
  }
  const fn = v["function"];
  if (isPlainObject(fn)) {
    const name = pickName(fn);
    if (name) {
      out.push({ name, args: pickArgs(fn) });
      return;
    }
  }
  const name = pickName(v);
  if (name) {
    out.push({ name, args: pickArgs(v) });
    return;
  }
  // { "write_file": { "code": "...", "path": "..." } } 单键形态
  const keys = Object.keys(v);
  if (keys.length === 1) {
    const only = keys[0];
    const val = v[only];
    if (only !== "arguments" && isPlainObject(val)) out.push({ name: only, args: val });
  }
}

function argSpecOf(spec: ToolSpec): Record<string, { required?: boolean }> {
  return (spec.args ?? {}) as Record<string, { required?: boolean }>;
}

/** 参数对象 → 合法 JSON 字符串；同时做同义词改键（content→code 等） */
function normalizeArgs(spec: ToolSpec, raw: unknown): Record<string, unknown> {
  let obj: Record<string, unknown> = {};
  if (typeof raw === "string") {
    const parsed = tryParseJson(raw);
    obj = isPlainObject(parsed) ? parsed : parseLooseArgs(raw);
  } else if (isPlainObject(raw)) {
    obj = { ...raw };
  }
  const declared = argSpecOf(spec);
  for (const [from, to] of Object.entries(ARG_ALIASES)) {
    if (from in obj && !(to in obj) && to in declared) {
      obj[to] = obj[from];
      delete obj[from];
    }
  }
  return obj;
}

function missingRequired(spec: ToolSpec, args: Record<string, unknown>): string[] {
  const declared = argSpecOf(spec);
  return Object.entries(declared)
    .filter(([, s]) => s?.required)
    .map(([k]) => k)
    .filter((k) => {
      const v = args[k];
      return v === undefined || v === null || (typeof v === "string" && !v.trim());
    });
}

/** 校验 + 归一化：只放行「真实存在 && available && 必填齐全」的调用 */
function validate(raws: RawCall[], limit = 4): SalvagedCall[] {
  const out: SalvagedCall[] = [];
  const seen = new Set<string>();
  for (const raw of raws) {
    const name = (raw.name ?? "").trim();
    if (!name) continue;
    const spec = getTool(name);
    if (!spec || !spec.available) continue;
    const args = normalizeArgs(spec, raw.args);
    if (missingRequired(spec, args).length) continue;
    const argumentsText = JSON.stringify(args);
    const key = `${name}|${argumentsText}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: `salvage_${out.length}_${Math.random().toString(36).slice(2, 8)}`, name, arguments: argumentsText });
    if (out.length >= limit) break;
  }
  return out;
}

/** 找出文本里所有 JSON 片段（配平失败则把剩余部分交给 balanceFix） */
function jsonChunks(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "{" || ch === "[") {
      const slice = balancedSlice(text, i);
      if (slice) {
        out.push(slice);
        i += slice.length;
        continue;
      }
      out.push(text.slice(i));
      break;
    }
    i++;
  }
  return out;
}

function fencedBodies(text: string): string[] {
  const out: string[] = [];
  const re = /```[a-zA-Z0-9_+-]*[ \t]*\r?\n?([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push(m[1]);
  return out;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 取 `name(` 之后配平的括号内容 */
function insideParens(text: string, start: number): string | null {
  let depth = 1;
  let quote = "";
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return text.slice(start, i);
    }
  }
  return null;
}

/** 纯文本兜底：`read_file(path="a")` 调用语法、或「工具名 + key: value」清单 */
function regexScavenge(text: string): RawCall[] {
  const out: RawCall[] = [];
  for (const spec of listTools()) {
    if (!spec.available) continue;
    const nameRe = new RegExp(`\\b${escapeRe(spec.name)}\\b`, "g");
    const hit = nameRe.exec(text);
    if (!hit) continue;
    const after = text.slice(hit.index + hit[0].length);

    // ① 调用语法：name(...)
    const paren = /^\s*\(/.exec(after);
    if (paren) {
      const inner = insideParens(text, hit.index + hit[0].length + paren[0].length);
      if (inner !== null) {
        const parsed = tryParseJson(inner);
        out.push({ name: spec.name, args: isPlainObject(parsed) ? parsed : parseLooseArgs(inner) });
        continue;
      }
    }

    // ② 清单形态：只取该工具声明过的键，另把首个代码围栏塞给 code/content
    const tail = after.slice(0, 4000);
    const declared = Object.keys(argSpecOf(spec));
    const loose = parseLooseArgs(tail);
    const picked: Record<string, unknown> = {};
    for (const k of Object.keys(loose)) if (declared.includes(k)) picked[k] = loose[k];
    if (!Object.keys(picked).length) continue;
    const fence = /```[a-zA-Z0-9_+-]*[ \t]*\r?\n([\s\S]*?)```/.exec(tail);
    const codeKey = declared.find((k) => k === "code") ?? declared.find((k) => k === "content");
    if (fence && codeKey && !(codeKey in picked)) picked[codeKey] = fence[1];
    out.push({ name: spec.name, args: picked });
  }
  return out;
}

/**
 * 救援入口：native tool_calls 为空时调用，尽最大努力还原工具请求。
 * 顺序：围栏内 JSON → 全文内联 JSON → 纯文本正则。任一策略命中即返回。
 */
export function salvageToolCalls(content: string): SalvageResult {
  const text = (content ?? "").trim();
  if (!text) return { calls: [], strategy: null, note: "空内容，无需救援" };

  const fences = fencedBodies(text);
  const bodies: Array<{ body: string; strategy: SalvageStrategy }> = [
    ...fences.map((body) => ({ body, strategy: "fence" as const })),
    { body: text, strategy: "inline-json" as const },
  ];
  for (const { body, strategy } of bodies) {
    const raws: RawCall[] = [];
    for (const chunk of jsonChunks(body)) {
      const parsed = tryParseJson(chunk);
      if (parsed !== undefined) collectCandidates(parsed, raws);
    }
    const calls = validate(raws);
    if (calls.length) {
      return {
        calls,
        strategy,
        note: `${strategy === "fence" ? "围栏 JSON" : "内联 JSON"} 救援出 ${calls.map((c) => c.name).join(" / ")}`,
      };
    }
  }

  const calls = validate(regexScavenge(text));
  if (calls.length) {
    return { calls, strategy: "regex-args", note: `纯文本救援出 ${calls.map((c) => c.name).join(" / ")}` };
  }
  return { calls: [], strategy: null, note: "文本中未识别出可执行的工具调用" };
}

/**
 * 原生 tool_calls 存在但 arguments 不是合法 JSON 对象时的整形。
 * 修不好就原样返回（调用方仍按 BAD_ARGS 处理，行为不变）。
 */
export function rescueArguments(raw: string, toolName?: string): string {
  const text = (raw ?? "").trim();
  if (!text) return "";
  const spec = toolName ? getTool(toolName) : null;

  const direct = tryParseJson(text);
  if (isPlainObject(direct)) {
    const args = spec ? normalizeArgs(spec, direct) : direct;
    if (!spec || !missingRequired(spec, args).length) return JSON.stringify(args);
  }

  const fence = /```[a-zA-Z0-9_+-]*[ \t]*\r?\n?([\s\S]*?)```/.exec(text);
  if (fence) {
    const parsed = tryParseJson(fence[1]);
    if (isPlainObject(parsed)) {
      const args = spec ? normalizeArgs(spec, parsed) : parsed;
      if (!spec || !missingRequired(spec, args).length) return JSON.stringify(args);
    }
  }

  if (!spec) return text;
  const loose = normalizeArgs(spec, text);
  if (Object.keys(loose).length && !missingRequired(spec, loose).length) return JSON.stringify(loose);
  return text;
}
