import type { IntentTaskDraft } from "../utils/intentUnderstanding";

// 并发任务图状态机（HITL/AFK + claim + fog-of-war + 任务图 blocker 边）。
//
// 解决什么：多 agent 并发拆任务时，两个 worker 可能同时抢到同一张票、或在信息不完整时
// 画出根本还不存在的子任务。三条纪律正好对症：
//   · claim（assignee 即认领）：先到先得、原子占位，杜绝并发写同一张票；
//   · fog of war（战争迷雾）：只暴露看得见的节点，看不清的先不画（discoveredOnly）；
//   · 任务图 blocker 边 + ready frontier：依赖全 done 且未认领的票才进入可领前沿。
//   · HITL / AFK：人在环(HITL)的票必须等人回答，离环(AFK)的票子代理可自走。
//
// 设计约束：纯函数 + 类型、零 Pinia / 零 IPC 依赖，可在 node 测试环境直接跑；
// 不改 orchestrator.ts / employee.ts / office.ts / watchtower.ts（并行任务活跃带）。

/** 票类型 */
export type TaskType = "research" | "prototype" | "grilling" | "task";
/** HITL = 需要人在环回答；AFK = 子代理可离环自行推进 */
export type HitlAfk = "HITL" | "AFK";
/** 票状态机：discovered → ready → claimed → done（blocked 是 ready 的前置派生态） */
export type TaskStatus = "discovered" | "ready" | "claimed" | "blocked" | "done";

export interface TaskNode {
  id: string;
  /** 这张票要回答的问题（票体只有 ## Question） */
  question: string;
  type: TaskType;
  hitlAfk: HitlAfk;
  status: TaskStatus;
  /** 认领者：null = 无人认领； claim 后填 worker id */
  assignee: string | null;
  /** 阻塞本票的前置票 id（全部 done 才解锁） */
  blockers: string[];
  /** 战争迷雾：本票对哪些 viewer 可见（空集 = 对所有人可见） */
  visibility: Set<string>;
}

/** 不可变克隆一张票（Set 也要复制，避免共享引用导致状态污染） */
function clone(node: TaskNode): TaskNode {
  return { ...node, blockers: [...node.blockers], visibility: new Set(node.visibility) };
}

/**
 * 原子认领：仅当票处于 ready、无人认领、且对 worker 可见时成功。
 * - 先到先得：并发下第二个 claim 会因 assignee 已被占而失败（返回原数组、不改状态）；
 * - HITL 票也可被认领，但是否可推进由 availableFrontier 的 HITL 就绪规则控制。
 */
export function claim(
  nodes: readonly TaskNode[],
  id: string,
  worker: string,
): { nodes: TaskNode[]; ok: boolean; reason?: string } {
  const target = nodes.find((n) => n.id === id);
  if (!target) return { nodes: nodes.map(clone), ok: false, reason: `票不存在：${id}` };
  if (target.status === "claimed" && target.assignee) {
    return {
      nodes: nodes.map(clone),
      ok: false,
      reason: `票已被 ${target.assignee} 认领`,
    };
  }
  if (target.status === "done") {
    return { nodes: nodes.map(clone), ok: false, reason: `票已完成：${id}` };
  }
  if (target.status === "blocked" || target.blockers.some((b) => nodes.find((n) => n.id === b)?.status !== "done")) {
    return { nodes: nodes.map(clone), ok: false, reason: `票仍有未完成依赖：${id}` };
  }
  const out = nodes.map((n) => {
    if (n.id !== id) return clone(n);
    const c = clone(n);
    c.status = "claimed";
    c.assignee = worker;
    return c;
  });
  return { nodes: out, ok: true };
}

/** 判断一张票是否进入可领前沿：blockers 全 done、未认领、未 done、且 HITL 票需放行标记 */
export function isReady(nodes: readonly TaskNode[], node: TaskNode, hitlCleared: Set<string> = new Set()): boolean {
  if (node.status === "done" || node.status === "claimed") return false;
  const blockersDone = node.blockers.every((b) => nodes.find((n) => n.id === b)?.status === "done");
  if (!blockersDone) return false;
  if (node.hitlAfk === "HITL" && !hitlCleared.has(node.id)) return false;
  return true;
}

/**
 * 可领前沿（frontier）：依赖已解锁 + 未认领 + HITL 已放行的票。
 * hitlCleared 由外部（人回答完）注入；AFK 票默认就绪。
 */
export function availableFrontier(
  nodes: readonly TaskNode[],
  viewer?: string,
  hitlCleared: Set<string> = new Set(),
): TaskNode[] {
  return nodes
    .filter((n) => isReady(nodes, n, hitlCleared))
    .filter((n) => !viewer || n.visibility.size === 0 || n.visibility.has(viewer))
    .map(clone);
}

/** 完成一张票：置 done，并把依赖它的下游票从 blocked 派生回 ready（由 isReady 动态计算） */
export function resolve(nodes: readonly TaskNode[], id: string, _result?: string): TaskNode[] {
  return nodes.map((n) => {
    if (n.id !== id) return clone(n);
    const c = clone(n);
    c.status = "done";
    return c;
  });
}

/** 战争迷雾过滤：只返回对 viewer 可见的票（visibility 空集 = 公开） */
export function discoveredOnly(nodes: readonly TaskNode[], viewer: string): TaskNode[] {
  return nodes
    .filter((n) => n.visibility.size === 0 || n.visibility.has(viewer))
    .map(clone);
}

/** 新建一张票的工厂（默认 discovered / 无人认领 / 公开） */
export function newTask(
  id: string,
  question: string,
  opts: Partial<Pick<TaskNode, "type" | "hitlAfk" | "blockers" | "visibility">> = {},
): TaskNode {
  return {
    id,
    question,
    type: opts.type ?? "task",
    hitlAfk: opts.hitlAfk ?? "AFK",
    status: "discovered",
    assignee: null,
    blockers: opts.blockers ?? [],
    visibility: opts.visibility ?? new Set(),
  };
}

// ============================================================================
// 多步骤任务运行协议。与上面的旧 Ticket API 独立，所有运行数据均可直接 JSON 序列化。
// ============================================================================

export const MAX_TASK_RUN_STEPS = 8;

export type TaskRunMode = "serial" | "parallel";
export type TaskRunStatus = "pending" | "running" | "blocked" | "done" | "failed" | "canceled";
export type TaskStepStatus =
  | "pending"
  | "ready"
  | "running"
  | "verifying"
  | "blocked"
  | "done"
  | "failed"
  | "canceled";
export type TaskStopReason =
  | "budget"
  | "no_progress"
  | "canceled"
  | "interrupted"
  | "execution_failed"
  | "verification_failed"
  | "version_conflict"
  | "dependency_blocked"
  | "invalid_transition"
  | "owner_mismatch"
  | "blocked";
export type TaskTransitionReason = TaskStopReason | "not_found" | "not_ready";

export interface TaskResult {
  ok: boolean;
  summary: string;
  evidence: string[];
  artifacts: string[];
  downstreamInputs: string[];
  verifiedBy: string | null;
  stopReason: TaskStopReason | null;
  error: string | null;
  blockedReason?: string;
}

export interface TaskLease {
  owner: string;
  acquiredAt: number;
  version: number;
}

export interface TaskStep {
  id: string;
  title: string;
  goal: string;
  action: string;
  dependsOn: string[];
  acceptance: string[];
  inputs: string[];
  outputs: string[];
  status: TaskStepStatus;
  owner: string | null;
  ownerLocked: boolean;
  allowedTools: string[];
  attempts: number;
  version: number;
  result: TaskResult | null;
  lease: TaskLease | null;
  blockedReason: string | null;
  interrupted: boolean;
}

export interface TaskRun {
  id: string;
  goal: string;
  sourceText: string;
  mode: TaskRunMode;
  status: TaskRunStatus;
  steps: TaskStep[];
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  stopReason: TaskStopReason | null;
  version: number;
  /** 【意图洞察员语义】副脑理解的任务级功能域（game/tool/data…），透传给每个执行步骤 */
  domain?: string;
  /** 副脑理解的产物名/操作目标（3D迷宫…） */
  target?: string;
  /** 副脑理解的任务级功能点（通关动画/计时…），透传给每个执行步骤 */
  features?: string[];
  /** 副脑理解的任务级约束（离线/单文件…） */
  constraints?: string[];
}

/** 不含 from/to 或聊天正文；数组顺序与目标步骤 dependsOn 一致。 */
export interface TaskHandoff {
  summary: string;
  evidence: string[];
  artifacts: string[];
  downstreamInputs: string[];
}

export interface TaskStepAssignment {
  owner?: string;
  ownerLocked?: boolean;
  allowedTools?: string[];
  /** 建图后的执行前阻塞原因；调度器会诚实进入 blocked，不调用工具。 */
  blockedReason?: string;
}

export interface CreateTaskRunInput {
  id: string;
  goal: string;
  sourceText?: string;
  mode?: TaskRunMode;
  tasks: readonly IntentTaskDraft[];
  owner?: string;
  allowedTools?: string[];
  /** 按步骤 id 注入负责人和最小工具授权；旧调用方可继续只用 owner/allowedTools。 */
  assignments?: Readonly<Record<string, TaskStepAssignment>>;
  now?: number;
  /** 【意图洞察员语义】副脑理解的任务级功能域/产物名/功能点/约束，透传给每个执行步骤 */
  domain?: string;
  target?: string;
  features?: string[];
  constraints?: string[];
}

export interface TaskGraphValidation {
  ok: boolean;
  errors: string[];
}

export interface TaskTransitionResult {
  run: TaskRun;
  ok: boolean;
  reason?: TaskTransitionReason;
  error?: string;
}

export interface TaskFailureInput {
  error: string;
  stopReason?: TaskStopReason;
  result?: Partial<TaskResult>;
}

function cloneResult(result: TaskResult | null): TaskResult | null {
  return result ? normalizeTaskResult(result) : null;
}

export function normalizeTaskResult(result: Partial<TaskResult> = {}): TaskResult {
  return {
    ok: result.ok ?? (!result.stopReason && !result.error),
    summary: String(result.summary ?? ""),
    evidence: [...(result.evidence ?? [])],
    artifacts: [...(result.artifacts ?? [])],
    downstreamInputs: [...(result.downstreamInputs ?? [])],
    verifiedBy: result.verifiedBy ?? null,
    stopReason: result.stopReason ?? null,
    error: result.error ?? null,
    blockedReason: result.blockedReason,
  };
}

function cloneStep(step: TaskStep): TaskStep {
  return {
    ...step,
    dependsOn: [...step.dependsOn],
    acceptance: [...step.acceptance],
    inputs: [...step.inputs],
    outputs: [...step.outputs],
    allowedTools: [...step.allowedTools],
    result: cloneResult(step.result),
    lease: step.lease ? { ...step.lease } : null,
  };
}

export function cloneTaskRun(run: TaskRun): TaskRun {
  return { ...run, steps: run.steps.map(cloneStep) };
}

function transitionError(run: TaskRun, reason: TaskTransitionReason, error: string): TaskTransitionResult {
  return { run, ok: false, reason, error };
}

/** 拒绝重复 id/依赖、未知依赖与环依赖；建图与恢复前都可复用。 */
export function validateTaskGraph(
  steps: readonly Pick<TaskStep, "id" | "dependsOn">[],
): TaskGraphValidation {
  const errors: string[] = [];
  if (steps.length === 0) errors.push("任务图至少需要一个步骤");
  if (steps.length > MAX_TASK_RUN_STEPS) errors.push(`任务图最多 ${MAX_TASK_RUN_STEPS} 个步骤`);

  const byId = new Map<string, Pick<TaskStep, "id" | "dependsOn">>();
  for (const step of steps) {
    if (!step.id) errors.push("步骤 id 不能为空");
    if (byId.has(step.id)) errors.push(`重复步骤 id：${step.id}`);
    else byId.set(step.id, step);
    if (new Set(step.dependsOn).size !== step.dependsOn.length) {
      errors.push(`步骤 ${step.id} 存在重复依赖`);
    }
  }
  for (const step of steps) {
    for (const dependency of step.dependsOn) {
      if (!byId.has(dependency)) errors.push(`步骤 ${step.id} 引用了未知依赖：${dependency}`);
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    const step = byId.get(id);
    for (const dependency of step?.dependsOn ?? []) {
      if (byId.has(dependency) && visit(dependency)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  for (const id of byId.keys()) {
    if (visit(id)) {
      errors.push(`任务图存在环依赖：${id}`);
      break;
    }
  }
  return { ok: errors.length === 0, errors };
}

/** 从意图草稿建图；任何图校验错误都明确抛出，绝不静默删边。 */
export function createTaskRun(input: CreateTaskRunInput): TaskRun {
  const now = input.now ?? Date.now();
  const steps: TaskStep[] = input.tasks.map((draft, index) => {
    const id = draft.id?.trim() || `step-${index + 1}`;
    const assignment = input.assignments?.[id];
    const owner = assignment?.owner ?? input.owner ?? null;
    return {
      id,
      title: draft.title.trim(),
      goal: draft.goal.trim(),
      action: draft.action?.trim() ?? "",
      dependsOn: (draft.dependsOn ?? []).map((id) => id.trim()),
      acceptance: [...(draft.acceptance ?? [])],
      inputs: [...(draft.inputs ?? [])],
      outputs: [...(draft.outputs ?? [])],
      status: "pending",
      owner,
      ownerLocked: assignment?.ownerLocked ?? Boolean(owner),
      allowedTools: [...(assignment?.allowedTools ?? input.allowedTools ?? [])],
      attempts: 0,
      version: 0,
      result: null,
      lease: null,
      blockedReason: assignment?.blockedReason ?? null,
      interrupted: false,
    };
  });
  const validation = validateTaskGraph(steps);
  if (!validation.ok) throw new Error(validation.errors.join("；"));
  return syncReadySteps(
    {
      id: input.id,
      goal: input.goal,
      sourceText: input.sourceText ?? input.goal,
      mode: input.mode ?? "serial",
      status: "pending",
      steps,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
      stopReason: null,
      version: 0,
      // 【意图洞察员语义】任务级语义透传：执行员工从 run 读到副脑理解的功能点/约束/产物名
      domain: input.domain,
      target: input.target,
      features: input.features,
      constraints: input.constraints,
    },
    now,
  );
}

/** 仅把依赖已全部完成的 pending 步骤推进到 ready；blocked/canceled 原样保留。 */
export function syncReadySteps(run: TaskRun, now = Date.now()): TaskRun {
  const out = cloneTaskRun(run);
  let changed = false;
  for (const step of out.steps) {
    if (step.status !== "pending") continue;
    const ready = step.dependsOn.every((id) => out.steps.find((candidate) => candidate.id === id)?.status === "done");
    if (!ready) continue;
    step.status = "ready";
    step.version += 1;
    changed = true;
  }
  if (changed) {
    out.updatedAt = now;
    out.version += 1;
  }
  return out;
}

/** compare-and-swap 认领：版本不匹配或状态已变化时，整张 run 不产生任何部分写入。 */
export function claimTaskStep(
  run: TaskRun,
  stepId: string,
  owner: string,
  expectedVersion: number,
  now = Date.now(),
): TaskTransitionResult {
  const out = cloneTaskRun(run);
  const step = out.steps.find((candidate) => candidate.id === stepId);
  if (!step) return transitionError(out, "not_found", `步骤不存在：${stepId}`);
  if (step.version !== expectedVersion) {
    return transitionError(out, "version_conflict", `步骤 ${stepId} 版本冲突：期望 ${expectedVersion}，实际 ${step.version}`);
  }
  if (step.status !== "ready") return transitionError(out, "not_ready", `步骤 ${stepId} 当前不可认领：${step.status}`);
  if (step.ownerLocked && step.owner !== owner) {
    return transitionError(out, "owner_mismatch", `步骤 ${stepId} 已锁定给 ${step.owner ?? "其他执行者"}`);
  }
  if (!step.dependsOn.every((id) => out.steps.find((candidate) => candidate.id === id)?.status === "done")) {
    return transitionError(out, "dependency_blocked", `步骤 ${stepId} 仍有未完成依赖`);
  }
  step.status = "running";
  step.owner = owner;
  step.ownerLocked = true;
  step.attempts += 1;
  step.version += 1;
  step.lease = { owner, acquiredAt: now, version: step.version };
  out.status = "running";
  out.stopReason = null;
  out.startedAt = out.startedAt ?? now;
  out.finishedAt = null;
  out.updatedAt = now;
  out.version += 1;
  return { run: out, ok: true };
}

/** 执行完成后进入独立验收；执行结果可随状态一并 checkpoint。 */
export function beginVerification(
  run: TaskRun,
  stepId: string,
  expectedVersion: number,
  result?: Partial<TaskResult>,
  now = Date.now(),
): TaskTransitionResult {
  const out = cloneTaskRun(run);
  const step = out.steps.find((candidate) => candidate.id === stepId);
  if (!step) return transitionError(out, "not_found", `步骤不存在：${stepId}`);
  if (step.version !== expectedVersion) {
    return transitionError(out, "version_conflict", `步骤 ${stepId} 版本冲突，不能进入验收`);
  }
  if (step.status !== "running") {
    return transitionError(out, "invalid_transition", `只有 running 步骤能进入验收：${stepId}`);
  }
  step.status = "verifying";
  step.version += 1;
  step.lease = null;
  if (result) step.result = normalizeTaskResult(result);
  out.updatedAt = now;
  out.version += 1;
  return { run: out, ok: true };
}

/** 仅 verifying 可完成；完成后同步解锁直接/间接下游的 ready 前沿。 */
export function completeTaskStep(
  run: TaskRun,
  stepId: string,
  expectedVersion: number,
  result: Partial<TaskResult>,
  now = Date.now(),
): TaskTransitionResult {
  const out = cloneTaskRun(run);
  const step = out.steps.find((candidate) => candidate.id === stepId);
  if (!step) return transitionError(out, "not_found", `步骤不存在：${stepId}`);
  if (step.version !== expectedVersion) {
    return transitionError(out, "version_conflict", `步骤 ${stepId} 版本冲突，不能完成`);
  }
  if (step.status !== "verifying") {
    return transitionError(out, "invalid_transition", `只有 verifying 步骤能完成：${stepId}`);
  }
  step.status = "done";
  step.result = normalizeTaskResult(result);
  step.version += 1;
  step.lease = null;
  step.blockedReason = null;
  step.interrupted = false;
  out.updatedAt = now;
  out.version += 1;
  const allDone = out.steps.every((candidate) => candidate.status === "done");
  out.status = allDone ? "done" : "running";
  out.stopReason = null;
  out.finishedAt = allDone ? now : null;
  return { run: syncReadySteps(out, now), ok: true };
}

/** 执行或验收失败均走同一原子出口；budget/no_progress 不保留生成文本充当兜底。 */
export function failTaskStep(
  run: TaskRun,
  stepId: string,
  expectedVersion: number,
  failure: TaskFailureInput,
  now = Date.now(),
): TaskTransitionResult {
  const out = cloneTaskRun(run);
  const step = out.steps.find((candidate) => candidate.id === stepId);
  if (!step) return transitionError(out, "not_found", `步骤不存在：${stepId}`);
  if (step.version !== expectedVersion) {
    return transitionError(out, "version_conflict", `步骤 ${stepId} 版本冲突，不能写入失败`);
  }
  if (step.status !== "running" && step.status !== "verifying") {
    return transitionError(out, "invalid_transition", `步骤 ${stepId} 当前不能写入失败：${step.status}`);
  }
  const stopReason = failure.stopReason ?? (step.status === "verifying" ? "verification_failed" : "execution_failed");
  const noTextFallback = stopReason === "budget" || stopReason === "no_progress";
  step.result = normalizeTaskResult({
    ...(noTextFallback ? {} : failure.result),
    ok: false,
    summary: noTextFallback ? "" : (failure.result?.summary ?? ""),
    error: failure.error,
    stopReason,
    blockedReason: stopReason === "blocked" ? failure.error : failure.result?.blockedReason,
  });
  step.status = "failed";
  step.version += 1;
  step.lease = null;
  out.status = "failed";
  out.stopReason = stopReason;
  out.updatedAt = now;
  out.finishedAt = now;
  out.version += 1;
  return { run: out, ok: true };
}

/** 环境不可用或等待人工输入时进入 blocked；不把阻塞伪装成执行失败，也不继续下游。 */
export function blockTaskStep(
  run: TaskRun,
  stepId: string,
  expectedVersion: number,
  failure: TaskFailureInput,
  now = Date.now(),
): TaskTransitionResult {
  const out = cloneTaskRun(run);
  const step = out.steps.find((candidate) => candidate.id === stepId);
  if (!step) return transitionError(out, "not_found", `步骤不存在：${stepId}`);
  if (step.version !== expectedVersion) {
    return transitionError(out, "version_conflict", `步骤 ${stepId} 版本冲突，不能写入阻塞`);
  }
  if (step.status !== "running" && step.status !== "verifying") {
    return transitionError(out, "invalid_transition", `步骤 ${stepId} 当前不能写入阻塞：${step.status}`);
  }
  step.result = normalizeTaskResult({
    ...failure.result,
    ok: false,
    error: failure.error,
    stopReason: "blocked",
    blockedReason: failure.error,
  });
  step.status = "blocked";
  step.blockedReason = failure.error;
  step.version += 1;
  step.lease = null;
  out.status = "blocked";
  out.stopReason = "blocked";
  out.updatedAt = now;
  out.finishedAt = null;
  out.version += 1;
  return { run: out, ok: true };
}

/** 取消尚未结束的步骤；blocked、done、failed 和已有 canceled 均保留。 */
export function cancelTaskRun(run: TaskRun, now = Date.now()): TaskRun {
  const out = cloneTaskRun(run);
  if (out.status === "done" || out.status === "failed" || out.status === "canceled") return out;
  for (const step of out.steps) {
    if (!["pending", "ready", "running", "verifying"].includes(step.status)) continue;
    step.status = "canceled";
    step.version += 1;
    step.lease = null;
    step.result = normalizeTaskResult({ ok: false, stopReason: "canceled", error: "任务已取消" });
  }
  out.status = "canceled";
  out.stopReason = "canceled";
  out.finishedAt = now;
  out.updatedAt = now;
  out.version += 1;
  return out;
}

/** 崩溃恢复只标记中断并等待人工确认，绝不把 running/verifying 自动改回 ready 重放。 */
export function recoverInterruptedRun(run: TaskRun, now = Date.now()): TaskRun {
  const out = cloneTaskRun(run);
  let changed = false;
  for (const step of out.steps) {
    if (step.status !== "running" && step.status !== "verifying") continue;
    const previous = step.result ?? undefined;
    step.status = "blocked";
    step.interrupted = true;
    step.blockedReason = "interrupted：执行中断，需人工确认后才能恢复，禁止自动重放";
    step.version += 1;
    step.lease = null;
    step.result = normalizeTaskResult({
      ...previous,
      ok: false,
      stopReason: "interrupted",
      error: "执行中断，需人工确认；不会自动重放",
      blockedReason: step.blockedReason,
    });
    changed = true;
  }
  if (changed) {
    out.status = "blocked";
    out.stopReason = "interrupted";
    out.updatedAt = now;
    out.finishedAt = null;
    out.version += 1;
  }
  return out;
}

/** 只构造目标步骤的直接依赖交棒，并白名单复制四个安全字段。 */
export function buildTaskHandoffs(run: TaskRun, stepId: string): TaskHandoff[] {
  const target = run.steps.find((step) => step.id === stepId);
  if (!target) return [];
  const handoffs: TaskHandoff[] = [];
  for (const dependencyId of target.dependsOn) {
    const dependency = run.steps.find((step) => step.id === dependencyId);
    if (dependency?.status !== "done" || !dependency.result) continue;
    handoffs.push({
      summary: dependency.result.summary,
      evidence: [...dependency.result.evidence],
      artifacts: [...dependency.result.artifacts],
      downstreamInputs: [...dependency.result.downstreamInputs],
    });
  }
  return handoffs;
}
