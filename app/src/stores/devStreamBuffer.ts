// 开发者终端流式输出缓冲（从 devmode.ts 抽出的低风险切口）。
//
// SSE 每 token 直接改响应式 lines[streamIndex].text 会让 v-for 每 token 重渲染
// （2 万字符 / ~2000 token 累计 O(n²)），并且 renderMarkdown 缓存按全文取键必然 miss。
// 这里把增量堆到 pending 缓冲，用 STREAM_FLUSH_MS 定时的单一定时器一次性合并进 lines，
// 把响应式写入频率压到 10 次/秒。
//
// 本模块持有的是模块级可变状态（非响应式），clear / 重试时由调用方显式重置。
import { MAX_STREAM_CHARS, type DevLine } from "./devmodePure";

export const STREAM_FLUSH_MS = 100;

/**
 * 流式缓冲状态集合。
 * - pending / flushTimer：正文（含代码）增量与合并定时器
 * - raw / visibleLen：一轮原始全文 + 已提交可见长度（用于剔除 ```plan 围栏）
 * - planPrinted：本轮已打印过的步骤状态（title → 上次状态）
 * - turnSeq / turnHadOutput：轮次计数与「本轮是否已输出」
 * - reason / reasonTimer：思考链（reasoning）增量与合并定时器
 */
export const streamBuf = {
  pending: "",
  flushTimer: null as ReturnType<typeof setTimeout> | null,
  raw: "",
  visibleLen: 0,
  planPrinted: new Map<string, string>(),
  turnSeq: 0,
  turnHadOutput: false,
  reason: "",
  reasonTimer: null as ReturnType<typeof setTimeout> | null,
};

export const PLAN_STATUS_CN: Record<string, string> = {
  done: "已完成",
  doing: "进行中",
  pending: "待开始",
  todo: "待开始",
  blocked: "受阻",
  skipped: "跳过",
  fail: "失败",
  failed: "失败",
};

/** 从（可能还没闭合的）plan 围栏里抽出 { title, status }（字段顺序任意，解转义后） */
export function planStepStates(raw: string): Array<{ title: string; status: string }> {
  const out: Array<{ title: string; status: string }> = [];
  let i = 0;
  while (i < raw.length) {
    const start = raw.indexOf("```plan", i);
    if (start < 0) break;
    const end = raw.indexOf("```", start + 7);
    const body = raw.slice(start, end < 0 ? raw.length : end);
    // 按 title 出现顺序扫；status 取同一对象内（到下一个 title 之前）最近的那个。
    // 围栏未闭合、对象还缺右引号时也要能先冒出标题（终端不能干等）。
    const titleRe = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
    const titleHits: Array<{ index: number; title: string }> = [];
    let tm: RegExpExecArray | null;
    while ((tm = titleRe.exec(body))) {
      titleHits.push({
        index: tm.index,
        title: tm[1].replace(/\\(["\\/])/g, "$1").replace(/\\n/g, " ").trim(),
      });
    }
    titleHits.forEach((hit, k) => {
      if (!hit.title) return;
      const nextIdx = k + 1 < titleHits.length ? titleHits[k + 1].index : body.length;
      const seg = body.slice(hit.index, nextIdx);
      const s = /"status"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(seg);
      out.push({ title: hit.title, status: (s?.[1] ?? "pending").trim().toLowerCase() });
    });
    if (end < 0) break; // 围栏还没闭合：先按已到达的内容算，闭合后继续
    i = end + 3;
  }
  return out;
}

/** 去掉 ```plan … ``` 围栏（含未闭合到文末的情况）：协议块不进终端，正文照常流 */
export function stripPlanFences(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const start = raw.indexOf("```plan", i);
    if (start < 0) {
      out += raw.slice(i);
      break;
    }
    out += raw.slice(i, start);
    const end = raw.indexOf("```", start + 7);
    if (end < 0) break; // 围栏还没闭合：后面全部丢弃（闭合后再来接上）
    i = end + 3;
  }
  return out;
}

/**
 * 把 pending 一次性合并进当前 stream 行；调用方必须已经拿到 store 实例。
 * 走单次响应式写入，避免 v-for 每 token 重渲染。
 */
export function flushStreamPending(store: {
  lines: DevLine[];
  streamIndex: number;
  streamCount: number;
  lineSeq: number;
}): void {
  if (streamBuf.flushTimer !== null) {
    clearTimeout(streamBuf.flushTimer);
    streamBuf.flushTimer = null;
  }
  if (!streamBuf.pending) return;
  const chunk = streamBuf.pending;
  streamBuf.pending = "";
  if (store.streamIndex < 0 || store.streamIndex >= store.lines.length) {
    // 没有活跃 stream 行（首轮或 splice 后 index 漂出）：新建一行
    store.lines.push({ id: ++store.lineSeq, kind: "stream", text: "" });
    store.streamIndex = store.lines.length - 1;
  }
  if (store.streamCount >= MAX_STREAM_CHARS) return;
  const remain = MAX_STREAM_CHARS - store.streamCount;
  if (chunk.length > remain) {
    store.lines[store.streamIndex].text += chunk.slice(0, remain);
    store.streamCount = MAX_STREAM_CHARS;
    store.lines[store.streamIndex].text += "\n…（输出过长，终端只显示前 20000 字符）";
    return;
  }
  store.lines[store.streamIndex].text += chunk;
  store.streamCount += chunk.length;
}

/** 把思考增量并到「最后一条 reason 行」；中间插入了别的行就新起一块 */
export function flushReasonPending(store: { lines: DevLine[]; lineSeq: number }): void {
  if (streamBuf.reasonTimer !== null) {
    clearTimeout(streamBuf.reasonTimer);
    streamBuf.reasonTimer = null;
  }
  if (!streamBuf.reason) return;
  const chunk = streamBuf.reason;
  streamBuf.reason = "";
  const last = store.lines[store.lines.length - 1];
  if (last && last.kind === "reason") {
    last.text += chunk;
    return;
  }
  store.lines.push({ id: ++store.lineSeq, kind: "reason", text: chunk });
}

/** 清空终端时重置全部流式缓冲（含定时器与计划去重表） */
export function resetStreamBuffers(): void {
  if (streamBuf.flushTimer !== null) {
    clearTimeout(streamBuf.flushTimer);
    streamBuf.flushTimer = null;
  }
  if (streamBuf.reasonTimer !== null) {
    clearTimeout(streamBuf.reasonTimer);
    streamBuf.reasonTimer = null;
  }
  streamBuf.pending = "";
  streamBuf.reason = "";
  streamBuf.raw = "";
  streamBuf.visibleLen = 0;
  streamBuf.planPrinted = new Map<string, string>();
  streamBuf.turnSeq = 0;
  streamBuf.turnHadOutput = false;
}

/**
 * 通道重试 / 降级：只丢弃本轮半截输出，不动计划去重表。
 * 重试/降级只是重发正文，已打印过的计划状态仍然有效，清空会导致同一份计划再刷一遍。
 */
export function resetTurnBuffers(): void {
  // 思考缓冲也属于「本轮半截输出」：不清会把上一通道残留的思考尾巴拼进新通道的回复里
  //（表现为同一段思考显示两遍）。定时器一并清，否则旧 timer 会把已清的 reason 再刷出来。
  if (streamBuf.reasonTimer !== null) {
    clearTimeout(streamBuf.reasonTimer);
    streamBuf.reasonTimer = null;
  }
  streamBuf.reason = "";
  streamBuf.pending = "";
  streamBuf.raw = "";
  streamBuf.visibleLen = 0;
  streamBuf.turnHadOutput = false;
}
