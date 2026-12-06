/**
 * 【TRACE 12-06】调用方探针
 *
 * 背景：真机 12-06 00:21 出现「同一句需求在网页里发了两轮」，日志里却有两条不同来源的
 * 发送记录（一条长协议 336px、一条短原话 60px），布尔返回值无法说明是谁触发的。
 * 这里把**调用方函数名**直接写进运行日志，用于一次性定位双触发源头。
 *
 * 只读、零副作用、不参与任何业务判断。
 * 默认 TRACE_ORCH = false（已静默）；要复现双触发时改回 true 即可，代码原样保留。
 */
import { useLogStore } from "../stores/log";

export const TRACE_ORCH = false;

/** 解析当前调用栈，返回第一个「不是探针自己」的函数名（不依赖固定栈层数，压缩后也准） */
export function callerOf(): string {
  try {
    const lines = String(new Error().stack || "").split("\n").slice(1);
    for (const line of lines) {
      if (/callerOf|traceCall/.test(line)) continue;
      const m = line.match(/at\s+(?:async\s+)?([\w$.\u4e00-\u9fa5<>[\]]+)/);
      if (m) return m[1];
    }
    return "?";
  } catch {
    return "?";
  }
}

/** 打一条 [TRACE] 调用探针：tag 是函数名，text 是被处理的需求片段 */
export function traceCall(tag: string, text = "", extra = ""): void {
  if (!TRACE_ORCH) return;
  try {
    const who = callerOf();
    const body = String(text || "").replace(/\s+/g, " ").slice(0, 30);
    useLogStore().push(
      "SYS",
      `🔎 [TRACE] ${tag} ← ${who}${extra ? ` · ${extra}` : ""}${body ? ` · 「${body}」` : ""}`,
      "info",
    );
  } catch {
    /* 探针永不影响主流程 */
  }
}
