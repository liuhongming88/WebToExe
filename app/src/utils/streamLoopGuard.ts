// 模型流式思考「打转」检测（P0：死循环无熔断）。
//
// 背景（真机 2026-12-05）：免费模型在一轮推理里把同一段话重复 5–7 遍、思考 366s
// 仍不推进。现有护栏（同错 2 次 / 同目标连读 3 次 / 8 轮上限）都挂在**工具调用轮次**上，
// 纯思考文本的重复不产生工具调用，绕过了全部护栏。
//
// 本模块是纯函数 + 可复位状态，不依赖 Pinia / DOM，便于单测。
// 判定口径刻意保守，只用于「思考链」：
//   1) 把增量按换行 / 句末标点切成片段，归一化空白；
//   2) 只看长度 >= minUnit（默认 24）的片段，避免「好的。让我想想」这类短句误判；
//   3) 最近 window（默认 40）个片段内，同一片段出现 >= repeat（默认 3）次即判定打转；
//   4) 另外兜住「完全相同的长增量连续到达」这种极端形态。

export interface LoopGuardOptions {
  /** 片段最小长度（字符），低于它的短句不参与计数。默认 24。 */
  minUnit?: number;
  /** 同一片段出现多少次判定为打转。默认 3。 */
  repeat?: number;
  /** 回看多少个片段。默认 40。 */
  window?: number;
  /** 单个片段的归一化长度上限，防止超长片段撑爆内存。默认 400。 */
  maxUnit?: number;
}

export const DEFAULT_LOOP_OPTIONS: Required<LoopGuardOptions> = {
  minUnit: 24,
  repeat: 3,
  window: 40,
  maxUnit: 400,
};

export interface LoopGuardState {
  /** 最近窗口内已完成、已归一化的片段 */
  units: string[];
  /** 片段 → 出现次数（与 units 同步淘汰） */
  counts: Map<string, number>;
  /** 还未遇到分隔符的尾部文本 */
  tail: string;
  /** 上一次到达的增量（归一化），用于「完全相同的长增量」检测 */
  lastChunk: string;
  /** 连续相同增量次数 */
  sameChunkRun: number;
}

export interface LoopHit {
  looped: boolean;
  /** 命中的片段（截断预览），未命中为空串 */
  repeated: string;
  /** 命中时该片段在窗口内的出现次数 */
  count: number;
  kind: "unit" | "chunk" | null;
}

const NO_HIT: LoopHit = { looped: false, repeated: "", count: 0, kind: null };

/** 片段分隔符：换行 + 中英文句末/分号。逗号不切，保留句子完整性。 */
const UNIT_DELIM_RE = /[\n\r。！？!?；;]+/;

export function createLoopGuardState(): LoopGuardState {
  return {
    units: [],
    counts: new Map<string, number>(),
    tail: "",
    lastChunk: "",
    sameChunkRun: 0,
  };
}

export function resetLoopGuard(state: LoopGuardState): void {
  state.units = [];
  state.counts.clear();
  state.tail = "";
  state.lastChunk = "";
  state.sameChunkRun = 0;
}

/** 归一化：折叠空白、去首尾；超长片段截断（仍保留足够长的重复信号） */
function normalizeUnit(raw: string, maxUnit: number): string {
  const u = raw.replace(/\s+/g, " ").trim();
  return u.length > maxUnit ? u.slice(0, maxUnit) : u;
}

function clip(text: string, n = 80): string {
  return text.length > n ? `${text.slice(0, n)}…` : text;
}

function addUnit(state: LoopGuardState, unit: string, window: number): void {
  state.units.push(unit);
  state.counts.set(unit, (state.counts.get(unit) ?? 0) + 1);
  if (state.units.length > window) {
    const evicted = state.units.shift()!;
    const c = (state.counts.get(evicted) ?? 0) - 1;
    if (c <= 0) state.counts.delete(evicted);
    else state.counts.set(evicted, c);
  }
}

/**
 * 推入一段增量，返回是否判定为「思考打转」。
 * 调用方命中后应停止继续累积并中止本轮生成。
 */
export function pushToLoopGuard(
  state: LoopGuardState,
  chunk: string,
  opts: LoopGuardOptions = {},
): LoopHit {
  if (!chunk) return NO_HIT;
  const { minUnit, repeat, window, maxUnit } = { ...DEFAULT_LOOP_OPTIONS, ...opts };

  // 1) 完全相同的长增量连续到达（三连即命中）。流式 token 通常不同，属于兜底。
  const norm = normalizeUnit(chunk, maxUnit);
  if (norm.length >= 40 && norm === state.lastChunk) {
    state.sameChunkRun += 1;
    if (state.sameChunkRun + 1 >= repeat) {
      return { looped: true, repeated: clip(norm), count: state.sameChunkRun + 1, kind: "chunk" };
    }
  } else {
    state.lastChunk = norm;
    state.sameChunkRun = 0;
  }

  // 2) 按分隔符切片段；最后一段（可能还没结束）留在 tail 等下一个增量。
  state.tail += chunk;
  // 2a) 长尾重复兜底：无分隔符的整段重复（如连续复读同一长句）不会产生多个片段，
  //     用「尾部 minUnit 字符」在 tail 里出现的次数兜住。
  if (state.tail.length >= minUnit * 2) {
    const probe = state.tail.slice(-minUnit);
    let hitCount = 0;
    let idx = 0;
    while (idx <= state.tail.length - minUnit) {
      const found = state.tail.indexOf(probe, idx);
      if (found < 0) break;
      hitCount += 1;
      idx = found + probe.length;
    }
    if (hitCount >= repeat) {
      return { looped: true, repeated: clip(probe), count: hitCount, kind: "unit" };
    }
  }
  const parts = state.tail.split(UNIT_DELIM_RE);
  state.tail = parts.pop() ?? "";
  // 超长且没有分隔符的文本：下沉成一个片段，避免 tail 无限增长把检测饿死。
  if (state.tail.length > minUnit * 4) {
    parts.push(state.tail);
    state.tail = "";
  }
  for (const p of parts) {
    const u = normalizeUnit(p, maxUnit);
    if (u.length < minUnit) continue;
    addUnit(state, u, window);
  }

  // 3) 任意片段在窗口内达到阈值即命中。
  for (const [u, c] of state.counts) {
    if (c >= repeat) {
      return { looped: true, repeated: clip(u), count: c, kind: "unit" };
    }
  }
  return NO_HIT;
}
