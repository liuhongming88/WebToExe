// P2 局部修改协议（Search/Replace Patch）：
//   模型不再输出整份源码，而是提交若干 `<<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE` 块。
// 平台在本地做三件事：
//   ① 唯一锚点校验——SEARCH 片段在原文里出现 0 次或多次都拒绝，避免「改错位置」；
//   ② 行号漂移容忍——精确匹配失败后按「逐行 trim」归一化匹配，容忍缩进/行尾空格差异；
//   ③ 冲突回滚——任何一块失败则整批不落地，原文保持不变（全有或全无）。
// 纯函数，无 IPC，便于单测与复用。
//
// ⚠️ 本文件不是死代码，请勿按「0 生产引用」删除：
//   `parseSearchReplace` / `applyPatchText` 是 Rust `patch.rs::apply_blocks` 的测试参考实现，
//   生产路径不经过此处；`hasSearchReplace` 是生产符号（ingest.ts 消费），勿删。

export interface PatchBlock {
  /** 待替换的原文片段 */
  search: string;
  /** 替换后的片段（空串表示删除） */
  replace: string;
  /** 补丁序号（从 0 开始） */
  index: number;
}

export type PatchFailureCode = "EMPTY_SEARCH" | "NOT_FOUND" | "AMBIGUOUS";

export interface PatchFailure {
  index: number;
  code: PatchFailureCode;
  message: string;
}

export interface ApplyPatchResult {
  ok: boolean;
  /** 成功时为补丁后的全文；失败时等于原文（回滚） */
  newCode: string;
  applied: number;
  failures: PatchFailure[];
}

const OPEN = "<<<<<<< SEARCH";
const SEP = "=======";
const CLOSE = ">>>>>>> REPLACE";

/** 是否包含可解析的补丁块（用于区分「整份源码」与「补丁」） */
export function hasSearchReplace(text: string): boolean {
  return String(text ?? "").includes(OPEN);
}

/** 解析连续多个 SEARCH/REPLACE 块；空 SEARCH 块忽略 */
export function parseSearchReplace(text: string): PatchBlock[] {
  const out: PatchBlock[] = [];
  let rest = String(text ?? "");
  while (true) {
    const start = rest.indexOf(OPEN);
    if (start < 0) break;
    const after = rest.slice(start + OPEN.length).replace(/^[\r\n]+/, "");
    const sepAt = after.indexOf(SEP);
    if (sepAt < 0) break;
    const bodyStart = sepAt + SEP.length;
    const body = after.slice(bodyStart).replace(/^[\r\n]+/, "");
    const closeAt = body.indexOf(CLOSE);
    if (closeAt < 0) break;
    const search = trimLineEnds(after.slice(0, sepAt));
    const replace = trimLineEnds(body.slice(0, closeAt));
    if (search.trim()) out.push({ search, replace, index: out.length });
    rest = body.slice(closeAt + CLOSE.length);
  }
  return out;
}

function trimLineEnds(s: string): string {
  return s.replace(/[\r\n]+$/, "");
}

/** REPLACE 片段按原文缩进重新排布（归一化匹配时使用） */
function reindent(replace: string, indent: string): string {
  if (!indent) return replace;
  return replace
    .split("\n")
    .map((l) => (l.trim() ? `${indent}${l.replace(/^\s+/, "")}` : ""))
    .join("\n");
}

/** 精确匹配的出现次数（非重叠） */
function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  while (true) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    count++;
    from = at + needle.length;
  }
  return count;
}

interface SourceLine {
  start: number;
  end: number;
  text: string;
  indent: string;
}

function splitLines(haystack: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let offset = 0;
  for (const raw of haystack.split("\n")) {
    const hasCr = raw.endsWith("\r");
    const text = hasCr ? raw.slice(0, -1) : raw;
    lines.push({
      start: offset,
      end: offset + text.length,
      text,
      indent: text.match(/^\s*/)?.[0] ?? "",
    });
    offset += raw.length + 1;
  }
  return lines;
}

/**
 * 归一化查找：逐行 trim 后比较，忽略缩进 / 行尾空白 / 空行差异。
 * 返回所有命中（用于唯一性判定）；命中区间不含最后一行的换行符。
 */
function findNormalized(haystack: string, needle: string): Array<{ start: number; end: number; indent: string }> {
  const needleLines = needle
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!needleLines.length) return [];
  const lines = splitLines(haystack);
  const hits: Array<{ start: number; end: number; indent: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].text.trim() !== needleLines[0]) continue;
    let matched = 0;
    let last = i;
    let ok = true;
    for (let j = i; j < lines.length && matched < needleLines.length; j++) {
      if (!lines[j].text.trim()) continue;
      if (lines[j].text.trim() !== needleLines[matched]) {
        ok = false;
        break;
      }
      matched++;
      last = j;
    }
    if (ok && matched === needleLines.length) {
      hits.push({ start: lines[i].start, end: lines[last].end, indent: lines[i].indent });
    }
  }
  return hits;
}

interface Located {
  start: number;
  end: number;
  /** 空串表示精确匹配，不需要重新缩进 */
  indent: string;
}

/** 定位一块 SEARCH：精确优先；命中多次 → 锚点不唯一；未命中 → 归一化匹配 */
function locate(body: string, search: string): { located?: Located; failure?: PatchFailureCode; message?: string } {
  const exact = countOccurrences(body, search);
  if (exact === 1) {
    const at = body.indexOf(search);
    return { located: { start: at, end: at + search.length, indent: "" } };
  }
  if (exact > 1) {
    return {
      failure: "AMBIGUOUS",
      message: `锚点不唯一：SEARCH 片段精确出现 ${exact} 次，请补充更多上下文使其唯一`,
    };
  }
  const hits = findNormalized(body, search);
  if (hits.length === 1) return { located: hits[0] };
  if (hits.length > 1) {
    return {
      failure: "AMBIGUOUS",
      message: `锚点不唯一：SEARCH 片段在忽略缩进后命中 ${hits.length} 处，请补充更多上下文`,
    };
  }
  return {
    failure: "NOT_FOUND",
    message: `找不到 SEARCH 片段「${search.split(/\r?\n/).find((l) => l.trim())?.trim().slice(0, 80) ?? ""}」`,
  };
}

/**
 * 全有或全无地应用补丁：
 * - 任一块失败 → ok=false，newCode 返回原文（回滚）；
 * - 逐块在更新后的全文上定位，天然容忍前面补丁造成的行号漂移。
 */
export function applySearchReplace(original: string, patches: PatchBlock[]): ApplyPatchResult {
  const source = String(original ?? "");
  if (!patches.length) {
    return {
      ok: false,
      newCode: source,
      applied: 0,
      failures: [{ index: 0, code: "EMPTY_SEARCH", message: "没有可应用的补丁块" }],
    };
  }
  let body = source;
  const failures: PatchFailure[] = [];
  let applied = 0;
  for (const p of patches) {
    if (!p.search.trim()) {
      failures.push({ index: p.index, code: "EMPTY_SEARCH", message: "SEARCH 片段为空" });
      break;
    }
    const found = locate(body, p.search);
    if (!found.located) {
      failures.push({
        index: p.index,
        code: found.failure ?? "NOT_FOUND",
        message: found.message ?? "补丁未命中",
      });
      break;
    }
    const { start, end, indent } = found.located;
    const replacement = indent ? reindent(p.replace, indent) : p.replace;
    body = body.slice(0, start) + replacement + body.slice(end);
    applied++;
  }
  if (failures.length) {
    return { ok: false, newCode: source, applied: 0, failures };
  }
  return { ok: true, newCode: body, applied, failures: [] };
}

/** 一步到位：解析 + 应用 */
export function applyPatchText(original: string, patchText: string): ApplyPatchResult {
  return applySearchReplace(original, parseSearchReplace(patchText));
}
