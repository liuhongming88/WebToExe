// P3 全链路 Trace：把「意图 → 任务规格 → 诊断 → 工具 → 补丁 → 构建 → 探针」串成一条
// 可导出、可回放的时间线。纯内存单例，不依赖 Pinia / IPC，任何模块都可以低成本打点。
//
// 设计原则：打点失败绝不影响主流程；未显式 startTrace 时按需懒创建。

export type TracePhase =
  | "intent"
  | "task"
  | "plan"
  | "diagnose"
  | "tool"
  | "patch"
  | "build"
  | "probe"
  | "finish";

export interface TraceEvent {
  /** 相对会话开始的毫秒数 */
  at: number;
  phase: TracePhase;
  ok: boolean;
  label: string;
  detail?: unknown;
}

export interface TraceSession {
  id: string;
  startedAt: number;
  requirement?: string;
  events: TraceEvent[];
}

let current: TraceSession | null = null;

export function startTrace(requirement?: string): TraceSession {
  current = {
    id: `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    startedAt: Date.now(),
    requirement,
    events: [],
  };
  return current;
}

/** 追加一条打点；会话不存在时自动创建，永不抛错 */
export function traceEvent(phase: TracePhase, ok: boolean, label: string, detail?: unknown): void {
  const session = current ?? startTrace();
  session.events.push({
    at: Date.now() - session.startedAt,
    phase,
    ok,
    label,
    detail,
  });
}

export function getTrace(): TraceSession | null {
  return current;
}

export function clearTrace(): void {
  current = null;
}

/** 导出为可落盘 / 上传的 JSON（无会话时返回空骨架） */
export function exportTraceJson(): string {
  const session = current ?? { id: "none", startedAt: Date.now(), events: [] };
  return JSON.stringify(session, null, 2);
}

export interface TraceSummary {
  id: string;
  durationMs: number;
  total: number;
  failed: number;
  byPhase: Record<string, number>;
  firstFailure?: TraceEvent;
}

export function traceSummary(): TraceSummary {
  const session = current;
  if (!session) {
    return { id: "none", durationMs: 0, total: 0, failed: 0, byPhase: {} };
  }
  const byPhase: Record<string, number> = {};
  let failed = 0;
  let firstFailure: TraceEvent | undefined;
  for (const e of session.events) {
    byPhase[e.phase] = (byPhase[e.phase] ?? 0) + 1;
    if (!e.ok) {
      failed++;
      if (!firstFailure) firstFailure = e;
    }
  }
  return {
    id: session.id,
    durationMs: session.events.length ? session.events[session.events.length - 1].at : 0,
    total: session.events.length,
    failed,
    byPhase,
    firstFailure,
  };
}
