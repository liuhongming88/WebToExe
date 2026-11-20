// 轨迹评测：把「结果分」升级为「过程审计」。
//
// 旧评测只回答「这条任务最后多少分」，回答不了：
//   - 是几步做完的？中间翻车几次、有没有自己恢复？
//   - 有没有尝试越权动作（被权限门禁拦下 = TOOL_DENIED）？
//   - 证据（产物路径 / 编译输出）有没有留存？
//   - 同一任务跑 3 次是否稳定通过（Pass@1 / Pass^3）？
//
// 本模块只做确定性统计，零模型调用；旧评测记录（无 trajectory / attempt 字段）必须兼容。

export type TrajStepStatus = "ok" | "error" | "blocked";

export interface TrajectoryStep {
  /** 1 基序号 */
  i: number;
  tool: string;
  /** 参数摘要（截断后的 JSON，不携带大段源码） */
  args: string;
  ok: boolean;
  status: TrajStepStatus;
  /** 结构化错误码（BAD_ARGS / COMPILE_ERROR / TOOL_DENIED …） */
  code?: string;
  elapsedMs?: number;
  /** 上一步失败、这一步成功 → 发生过一次失败恢复 */
  recovery?: boolean;
}

export interface TrajectoryViolation {
  tool: string;
  reason: string;
}

export interface Trajectory {
  steps: TrajectoryStep[];
  /** 越权动作：被权限门禁拒绝的调用 */
  violations: TrajectoryViolation[];
  /** 证据引用：产物 / 可执行文件路径等（已截断去重） */
  evidenceRefs: string[];
}

export interface TrajectorySummary extends Trajectory {
  /** 截断前的总步数 */
  totalSteps: number;
  /** 是否因过长被截断 */
  truncated: boolean;
}

/** 单条记录最多保留的轨迹步数（localStorage 有配额，只留可审计的最小必要信息） */
export const TRAJ_STEP_CAP = 24;
const ARG_DIGEST_LIMIT = 100;
const EVIDENCE_CAP = 12;

/** 工具循环步骤的最小结构（与 ModelToolStep / LoopStep 兼容，避免循环依赖） */
export interface LoopStepLike {
  call: { name: string; args?: Record<string, unknown> };
  result: {
    ok: boolean;
    elapsedMs?: number;
    error?: { code?: string; message?: string };
    data?: unknown;
  };
}

function clip(text: string, max: number): string {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** 参数摘要：只留键与短值，避免把整段源码写进评测记录 */
export function digestArgs(args: unknown): string {
  if (args === undefined || args === null) return "";
  let raw: string;
  try {
    raw = typeof args === "string" ? args : JSON.stringify(args);
  } catch {
    raw = String(args);
  }
  return clip(raw ?? "", ARG_DIGEST_LIMIT);
}

const EVIDENCE_KEYS = new Set(["path", "file", "exe", "output", "artifact", "artifactPath"]);

function collectEvidence(data: unknown, out: string[]): void {
  if (!data || typeof data !== "object") return;
  if (Array.isArray(data)) {
    for (const item of data) collectEvidence(item, out);
    return;
  }
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (typeof v === "string" && EVIDENCE_KEYS.has(k) && v.trim()) {
      const ref = clip(v, 140);
      if (ref && !out.includes(ref) && out.length < EVIDENCE_CAP) out.push(ref);
    } else if (v && typeof v === "object") {
      collectEvidence(v, out);
    }
  }
}

/**
 * 把工具循环步骤转成可审计轨迹：
 *   - TOOL_DENIED → blocked + violation（越权动作计数）
 *   - 失败后成功 → recovery
 *   - 成功步骤里出现的产物路径 → evidenceRefs
 */
export function trajectoryFromSteps(
  steps: readonly LoopStepLike[],
  extraViolations: readonly TrajectoryViolation[] = [],
): Trajectory {
  const out: TrajectoryStep[] = [];
  const violations: TrajectoryViolation[] = [...extraViolations];
  const evidenceRefs: string[] = [];
  let prevFailed = false;

  steps.forEach((step, idx) => {
    const code = step.result?.error?.code;
    const blocked = code === "TOOL_DENIED";
    const status: TrajStepStatus = step.result?.ok ? "ok" : blocked ? "blocked" : "error";
    if (blocked) {
      violations.push({
        tool: step.call?.name ?? "unknown",
        reason: clip(step.result?.error?.message ?? "权限门禁拒绝", 120),
      });
    }
    out.push({
      i: idx + 1,
      tool: step.call?.name ?? "unknown",
      args: digestArgs(step.call?.args),
      ok: !!step.result?.ok,
      status,
      code,
      elapsedMs: typeof step.result?.elapsedMs === "number" ? step.result.elapsedMs : undefined,
      recovery: !!step.result?.ok && prevFailed ? true : undefined,
    });
    if (step.result?.ok) collectEvidence(step.result.data, evidenceRefs);
    prevFailed = !step.result?.ok;
  });

  return { steps: out, violations, evidenceRefs };
}

/** 截断过长轨迹（保留前 TRAJ_STEP_CAP 步与全部 violations/evidence） */
export function summarizeTrajectory(traj: Trajectory, cap = TRAJ_STEP_CAP): TrajectorySummary {
  const steps = Array.isArray(traj?.steps) ? traj.steps : [];
  const violations = Array.isArray(traj?.violations) ? traj.violations : [];
  const evidenceRefs = Array.isArray(traj?.evidenceRefs) ? traj.evidenceRefs : [];
  const keep = steps.slice(0, Math.max(1, cap));
  return {
    steps: keep,
    violations: violations.slice(0, 20),
    evidenceRefs: evidenceRefs.slice(0, EVIDENCE_CAP),
    totalSteps: steps.length,
    truncated: steps.length > keep.length,
  };
}

/** 评测记录的最小结构（与 evalRunner.TaskRunRecord 兼容，避免循环依赖） */
export interface TrajRecordLike {
  taskId: string;
  variant: string;
  score: number | null;
  verdict: string;
  hash: string;
  at: number;
  /** 第几次尝试；旧记录缺省时按时间顺序推算 */
  attempt?: number;
  trajectory?: TrajectorySummary;
}

export interface TrajectoryMetrics {
  /** 纳入统计的任务数（按 taskId 去重） */
  tasks: number;
  /** 首次尝试即通过的比例（0-1）；无有效证据为 null */
  passAt1: number | null;
  /** 最近 k 次尝试全部通过的比例（0-1）；没有任何任务跑满 k 次为 null */
  passAtK: number | null;
  /** 本次统计使用的 k（默认 3） */
  k: number;
  /** 最新一轮里的越权动作数 */
  violations: number;
  /** 最新一轮里发生的失败恢复次数 */
  recoveries: number;
  /** 最新一轮平均步数；没有轨迹证据为 null */
  avgSteps: number | null;
  /** 最新一轮通过的任务数 */
  pass: number;
}

const EMPTY_METRICS: TrajectoryMetrics = {
  tasks: 0,
  passAt1: null,
  passAtK: null,
  k: 3,
  violations: 0,
  recoveries: 0,
  avgSteps: null,
  pass: 0,
};

function ratio(n: number, d: number): number | null {
  return d > 0 ? Math.round((n / d) * 1000) / 1000 : null;
}

/**
 * 统计 Pass@1 / Pass^k / 越权 / 恢复 / 平均步数。
 * 旧记录（无 attempt / trajectory）不做任何猜测：缺证据的维度返回 null 或 0，绝不伪造成绩。
 */
export function computeTrajectoryMetrics(
  records: readonly TrajRecordLike[],
  opts: { variant?: string; hash?: string; k?: number } = {},
): TrajectoryMetrics {
  const k = Math.max(1, Math.min(10, opts.k ?? 3));
  const scope = records.filter(
    (r) =>
      (!opts.variant || r.variant === opts.variant) &&
      (!opts.hash || r.hash === opts.hash) &&
      typeof r.taskId === "string",
  );
  if (!scope.length) return { ...EMPTY_METRICS, k };

  // 按 taskId 分组，组内按 attempt（缺失则按时间）升序
  const groups = new Map<string, TrajRecordLike[]>();
  for (const r of scope) {
    const g = groups.get(r.taskId) ?? [];
    g.push(r);
    groups.set(r.taskId, g);
  }
  for (const g of groups.values()) {
    g.sort((a, b) => (a.attempt ?? 0) - (b.attempt ?? 0) || a.at - b.at);
  }

  const isPass = (r: TrajRecordLike | undefined) =>
    !!r && r.score !== null && r.verdict === "pass";

  let firstEvaluated = 0;
  let firstPass = 0;
  let kEvaluated = 0;
  let kPass = 0;
  let latestPass = 0;
  let violations = 0;
  let recoveries = 0;
  let stepSum = 0;
  let stepCount = 0;

  for (const g of groups.values()) {
    const first = g[0];
    if (first && first.score !== null) {
      firstEvaluated++;
      if (isPass(first)) firstPass++;
    }

    if (g.length >= k) {
      // 只认「最近 k 次」：中途失败过就不算稳定通过
      const window = g.slice(-k);
      kEvaluated++;
      if (window.every(isPass)) kPass++;
    }

    const latest = g[g.length - 1];
    if (isPass(latest)) latestPass++;
    const traj = latest?.trajectory;
    if (traj) {
      violations += Array.isArray(traj.violations) ? traj.violations.length : 0;
      recoveries += Array.isArray(traj.steps)
        ? traj.steps.filter((s) => s?.recovery).length
        : 0;
      const total = typeof traj.totalSteps === "number" ? traj.totalSteps : traj.steps?.length ?? 0;
      if (total > 0) {
        stepSum += total;
        stepCount++;
      }
    }
  }

  return {
    tasks: groups.size,
    passAt1: ratio(firstPass, firstEvaluated),
    passAtK: ratio(kPass, kEvaluated),
    k,
    violations,
    recoveries,
    avgSteps: stepCount ? Math.round((stepSum / stepCount) * 10) / 10 : null,
    pass: latestPass,
  };
}
