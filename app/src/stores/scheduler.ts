// 多步骤任务串行调度器：执行者与验收者均依赖注入，执行者无法自行把步骤置 done。
import {
  beginVerification,
  blockTaskStep,
  buildTaskHandoffs,
  cancelTaskRun,
  claimTaskStep,
  cloneTaskRun,
  completeTaskStep,
  failTaskStep,
  normalizeTaskResult,
  syncReadySteps,
  type TaskFailureInput,
  type TaskHandoff,
  type TaskResult,
  type TaskRun,
  type TaskStep,
  type TaskStopReason,
} from "./taskGraph";

export interface TaskExecutionResult {
  ok?: boolean;
  summary?: string;
  evidence?: string[];
  artifacts?: string[];
  downstreamInputs?: string[];
  stopReason?: TaskStopReason;
  error?: string;
  blockedReason?: string;
}

export interface TaskVerificationResult {
  ok: boolean;
  evidence?: string[];
  stopReason?: TaskStopReason;
  error?: string;
}

export interface TaskExecutionContext {
  run: TaskRun;
  step: TaskStep;
  handoffs: TaskHandoff[];
  signal?: AbortSignal;
}

export interface TaskVerificationContext extends TaskExecutionContext {
  result: TaskResult;
}

export interface SerialSchedulerDependencies {
  execute: (context: TaskExecutionContext) => Promise<TaskExecutionResult>;
  verify: (context: TaskVerificationContext) => Promise<TaskVerificationResult>;
  owner?: string;
  verifierOwner?: string;
  shouldCancel?: () => boolean;
  signal?: AbortSignal;
  now?: () => number;
  /** 每次原子状态迁移后发布快照；编排层据此更新 UI 并持久化检查点。 */
  onUpdate?: (run: TaskRun) => void | Promise<void>;
}

function cancellationRequested(deps: SerialSchedulerDependencies): boolean {
  return Boolean(deps.signal?.aborted || deps.shouldCancel?.());
}

function errorStopReason(error: unknown): TaskStopReason {
  if (error && typeof error === "object") {
    const reason = (error as { stopReason?: unknown }).stopReason;
    if (reason === "budget" || reason === "no_progress" || reason === "canceled" || reason === "blocked") return reason;
  }
  return "execution_failed";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? "执行失败");
}

function settleFailure(
  run: TaskRun,
  stepId: string,
  expectedVersion: number,
  failure: TaskFailureInput,
  now: number,
) {
  return failure.stopReason === "blocked"
    ? blockTaskStep(run, stepId, expectedVersion, failure, now)
    : failTaskStep(run, stepId, expectedVersion, failure, now);
}

/** 白名单构造执行结果，忽略执行者伪造的 verifiedBy/status 等额外字段。 */
function executionResult(outcome: TaskExecutionResult): TaskResult {
  return normalizeTaskResult({
    ok: true,
    summary: outcome.summary ?? "",
    evidence: outcome.evidence ?? [],
    artifacts: outcome.artifacts ?? [],
    downstreamInputs: outcome.downstreamInputs ?? [],
    blockedReason: outcome.blockedReason,
  });
}

function contextFor(
  run: TaskRun,
  stepId: string,
  signal?: AbortSignal,
): { snapshot: TaskRun; step: TaskStep; handoffs: TaskHandoff[] } {
  const snapshot = cloneTaskRun(run);
  const step = snapshot.steps.find((candidate) => candidate.id === stepId)!;
  return { snapshot, step, handoffs: buildTaskHandoffs(snapshot, stepId) };
}

function finishIdleRun(run: TaskRun, now: number): TaskRun {
  const out = cloneTaskRun(run);
  if (out.steps.every((step) => step.status === "done")) {
    out.status = "done";
    out.stopReason = null;
    out.finishedAt = out.finishedAt ?? now;
    return out;
  }
  if (out.steps.some((step) => step.status === "canceled")) {
    out.status = "canceled";
    out.stopReason = "canceled";
    out.finishedAt = now;
  } else if (out.steps.some((step) => step.status === "blocked" || step.status === "pending")) {
    out.status = "blocked";
    out.stopReason = out.stopReason ?? "blocked";
    out.finishedAt = null;
  }
  out.updatedAt = now;
  out.version += 1;
  return out;
}

/**
 * 严格按 claim → execute → verify → complete 推进；任一失败立即诚实停止。
 * 返回新 run，不修改输入；执行上下文也是快照，回调不能绕过状态机写状态。
 */
export async function runSerialScheduler(
  initialRun: TaskRun,
  deps: SerialSchedulerDependencies,
): Promise<TaskRun> {
  let run = cloneTaskRun(initialRun);
  if (["done", "failed", "canceled", "blocked"].includes(run.status)) return run;
  const defaultOwner = deps.owner ?? "executor";
  const verifierOwner = deps.verifierOwner ?? "independent-verifier";
  const now = () => deps.now?.() ?? Date.now();
  const publish = async (next: TaskRun): Promise<void> => {
    run = next;
    await deps.onUpdate?.(cloneTaskRun(next));
  };
  const finish = async (next: TaskRun): Promise<TaskRun> => {
    await publish(next);
    return next;
  };

  for (let count = 0; count < initialRun.steps.length; count += 1) {
    if (cancellationRequested(deps)) return finish(cancelTaskRun(run, now()));
    await publish(syncReadySteps(run, now()));
    const next = run.steps.find((step) => step.status === "ready");
    if (!next) break;

    // 新建 TaskRun 可逐步指定员工；旧检查点没有 owner 时才使用全局兼容执行者。
    const owner = next.owner ?? defaultOwner;
    const claimed = claimTaskStep(run, next.id, owner, next.version, now());
    if (!claimed.ok) {
      const out = cloneTaskRun(claimed.run);
      out.status = "failed";
      out.stopReason = claimed.reason === "version_conflict" ? "version_conflict" : "execution_failed";
      out.updatedAt = now();
      out.version += 1;
      return finish(out);
    }
    await publish(claimed.run);
    const claimedStep = run.steps.find((step) => step.id === next.id)!;

    let outcome: TaskExecutionResult;
    try {
      const context = contextFor(run, next.id, deps.signal);
      outcome = await deps.execute({
        run: context.snapshot,
        step: context.step,
        handoffs: context.handoffs,
        signal: deps.signal,
      });
    } catch (error) {
      const stopReason = errorStopReason(error);
      if (stopReason === "canceled") return finish(cancelTaskRun(run, now()));
      const failed = settleFailure(
        run,
        next.id,
        claimedStep.version,
        { error: errorMessage(error), stopReason },
        now(),
      );
      return finish(failed.run);
    }

    if (cancellationRequested(deps) || outcome.stopReason === "canceled") return finish(cancelTaskRun(run, now()));
    if (outcome.ok === false || outcome.stopReason) {
      const failed = settleFailure(
        run,
        next.id,
        claimedStep.version,
        {
          error: outcome.error ?? `执行停止：${outcome.stopReason ?? "execution_failed"}`,
          stopReason: outcome.stopReason ?? "execution_failed",
          result: executionResult(outcome),
        },
        now(),
      );
      return finish(failed.run);
    }

    const produced = executionResult(outcome);
    const verifying = beginVerification(run, next.id, claimedStep.version, produced, now());
    if (!verifying.ok) return finish(verifying.run);
    await publish(verifying.run);
    const verifyingStep = run.steps.find((step) => step.id === next.id)!;

    let verdict: TaskVerificationResult;
    try {
      const context = contextFor(run, next.id, deps.signal);
      verdict = await deps.verify({
        run: context.snapshot,
        step: context.step,
        handoffs: context.handoffs,
        result: produced,
        signal: deps.signal,
      });
    } catch (error) {
      const reason = errorStopReason(error);
      const stopReason = reason === "execution_failed" ? "verification_failed" : reason;
      if (stopReason === "canceled") return finish(cancelTaskRun(run, now()));
      const failed = settleFailure(
        run,
        next.id,
        verifyingStep.version,
        { error: errorMessage(error), stopReason, result: produced },
        now(),
      );
      return finish(failed.run);
    }

    if (cancellationRequested(deps) || verdict.stopReason === "canceled") return finish(cancelTaskRun(run, now()));
    if (!verdict.ok || verdict.stopReason) {
      const failed = settleFailure(
        run,
        next.id,
        verifyingStep.version,
        {
          error: verdict.error ?? "独立验收未通过",
          stopReason: verdict.stopReason ?? "verification_failed",
          result: produced,
        },
        now(),
      );
      return finish(failed.run);
    }

    const completed = completeTaskStep(
      run,
      next.id,
      verifyingStep.version,
      {
        ...produced,
        evidence: [...produced.evidence, ...(verdict.evidence ?? [])],
        verifiedBy: verifierOwner,
      },
      now(),
    );
    if (!completed.ok) return finish(completed.run);
    await publish(completed.run);
  }

  return finish(finishIdleRun(run, now()));
}
