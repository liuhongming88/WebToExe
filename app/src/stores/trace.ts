// P3 全链路 Trace：把「意图 → 任务规格 → 诊断 → 工具 → 补丁 → 构建 → 探针」串成一条
// 可导出、可回放的时间线。纯内存单例，不依赖 Pinia / IPC，任何模块都可以低成本打点。
//
// 设计原则：打点失败绝不影响主流程；未显式 startTrace 时按需懒创建。
//
// 🔧 V8.5 桥接 TraceTimeline：traceEvent 内部顺便 emit("plugin://trace") 原始事件，
//   让底部那个垂直时间线面板实时显示步骤。
//   emit 用动态 require + window 检测 —— vitest node 环境跳过（内存打点仍完整）。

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
/** 递增 step 计数器：每次 traceEvent 时给新 stepId，让前端能更新 running→success/failed */
let seq = 0;

export function startTrace(requirement?: string): TraceSession {
  current = {
    id: `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    startedAt: Date.now(),
    requirement,
    events: [],
  };
  seq = 0;
  return current;
}

/** 追加一条打点 + 顺便 emit 给 TraceTimeline 面板；会话不存在时自动创建，永不抛错 */
export function traceEvent(phase: TracePhase, ok: boolean, label: string, detail?: unknown): void {
  const session = current ?? startTrace();
  session.events.push({
    at: Date.now() - session.startedAt,
    phase,
    ok,
    label,
    detail,
  });
  // 🔧 V8.5 桥接面板：把 TracePhase 映射为面板能识别的 action/status
  // 注意：vitest node 环境没有 window → skip emit（内存打点照常）
  if (typeof window !== "undefined") {
    try {
      // 使用全局注入的 Tauri 事件通道，避免在 ESM/Node 测试环境里依赖 require。
      const internals = (
        window as unknown as {
          __TAURI_INTERNALS__?: {
            invoke?: (cmd: string, args: unknown) => Promise<unknown>;
          };
        }
      ).__TAURI_INTERNALS__;
      const emit = internals?.invoke
        ? (event: string, payload: unknown) =>
            internals.invoke!("plugin:event|emit", { event, payload })
        : (_event: string, _payload: unknown) => Promise.resolve();
      seq++;
      const action = `[${phase.toUpperCase()}] ${label}`;
      const icon = phaseToIcon(phase);
      void emit("plugin://trace", {
        stepId: `tr_${session.id}_${seq}`,
        action,
        icon,
        status: ok ? "success" : "failed",
        durationMs: undefined,
        error: ok ? undefined : (label.length > 200 ? label.slice(0, 200) : label),
      });
    } catch {
      // emit 失败不影响打点（面板为空时 trace 仍完整）
    }
  }
}

function phaseToIcon(p: TracePhase): string {
  switch (p) {
    case "intent": return "🎯";
    case "task": return "📋";
    case "plan": return "🧭";
    case "diagnose": return "🔍";
    case "tool": return "🛠️";
    case "patch": return "🩹";
    case "build": return "⚙️";
    case "probe": return "🧪";
    case "finish": return "🏁";
    default: return "•";
  }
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
