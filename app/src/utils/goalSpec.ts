// L7 · 目标派生 / 变更 diff / 初始 RunState（前端侧）
//
// 与 Rust `kernel::run_state::derive_goal` 保持同口径：
//   - 子目标：换行 / 分号 / 句号 / 顿号切分，去空去重；
//   - 量化验收：含「数字 + 单位」的子句；
//   - 歧义标记：模糊词，或整份需求没有任何量化验收。
// 这样即使 Tauri 未就绪（浏览器 / 单测），检查点仍能拿到完整目标结构；
// 后端保存时再做一次规范化，两边不会互相覆盖出第二种语义。

import type {
  BudgetMirrorDTO,
  GoalDiffDTO,
  GoalSpecDTO,
  GoalVersionDTO,
  RunStateDTO,
  TaskStepDTO,
  ConfidenceDTO,
} from "../api/modules/runState";
import { detectDomain } from "./domainProfile";

const QUANT_RE =
  /(\d+(?:\.\d+)?|[一二两三四五六七八九十百千]+)\s*(个|条|章|节|页|字|行|项|次|秒|分钟|小时|天|帧|fps|%|％|倍|万|kb|mb|gb|px|像素)/i;

const VAGUE = [
  "好看",
  "美观",
  "大气",
  "高级",
  "流畅",
  "稳定",
  "快速",
  "好用",
  "简单",
  "差不多",
  "等等",
  "一些",
  "若干",
  "尽量",
];

/** 生成 UUID（crypto 不可用时退回时间 + 随机，仅用于本地状态标识） */
export function newUuid(): string {
  try {
    const c = globalThis.crypto as Crypto | undefined;
    if (c?.randomUUID) return c.randomUUID();
  } catch {
    /* ignore */
  }
  const rnd = Math.random().toString(16).slice(2).padEnd(12, "0");
  return `${Date.now().toString(16).padStart(8, "0")}-0000-4000-8000-${rnd.slice(0, 12)}`;
}

function uniqPush(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value);
}

export function deriveGoalSpec(raw: string): GoalSpecDTO {
  const text = raw.trim();
  const parsedSubgoals: string[] = [];
  for (const part of text.split(/[\n\r；;。、]/)) {
    const s = part.trim();
    if (s.length < 2) continue;
    uniqPush(parsedSubgoals, s);
  }

  const quantAcceptance: string[] = [];
  for (const part of text.split(/[\n\r；;。，,]/)) {
    const s = part.trim();
    if (s && QUANT_RE.test(s)) uniqPush(quantAcceptance, s);
  }

  const ambiguityMarks: string[] = [];
  for (const w of VAGUE) {
    if (text.includes(w)) ambiguityMarks.push(`「${w}」未量化（建议给出具体标准）`);
  }
  if (!quantAcceptance.length) {
    ambiguityMarks.push("验收标准未量化：至少给出一个可验证指标（数量/尺寸/时长/通过条件）");
  }

  return { rawGoal: text, parsedSubgoals, quantAcceptance, ambiguityMarks };
}

export function emptyBudget(): BudgetMirrorDTO {
  return { tokenUsed: 0, tokenQuota: 0, costMicros: 0, wallMsUsed: 0, stepCount: 0 };
}

/** 新建初始目标版本的 RunState（schema 与 Rust 端一致） */
export function createRunState(
  requirement: string,
  domainTag: string,
  now = Date.now(),
  taskId = newUuid(),
): RunStateDTO {
  const spec = deriveGoalSpec(requirement);
  const versionId = newUuid();
  const goal: GoalVersionDTO = {
    versionId,
    parentId: null,
    rawGoal: spec.rawGoal,
    parsedSubgoals: spec.parsedSubgoals,
    quantAcceptance: spec.quantAcceptance,
    ambiguityMarks: spec.ambiguityMarks,
    changeNote: "初始目标",
    timestamp: now,
  };
  return {
    schemaVersion: 1,
    taskId,
    requirement,
    currentGoalVersion: versionId,
    goalHistory: [goal],
    steps: [],
    blackboard: {},
    budget: emptyBudget(),
    domainTag,
    checkpointSeq: 0,
    isPaused: false,
    pendingApproval: false,
    envChecksums: {},
    resumeNote: "",
    updatedAt: now,
  };
}

export function currentGoal(state: RunStateDTO): GoalVersionDTO | null {
  return (
    state.goalHistory.find((g) => g.versionId === state.currentGoalVersion) ??
    state.goalHistory[state.goalHistory.length - 1] ??
    null
  );
}

function setDiff(prev: string[], next: string[]): { added: string[]; removed: string[] } {
  const p = new Set(prev);
  const n = new Set(next);
  return {
    added: [...n].filter((x) => !p.has(x)).sort(),
    removed: [...p].filter((x) => !n.has(x)).sort(),
  };
}

/** 对比两版目标（与 Rust diff_goals 同结构，供日志/UI 直接展示） */
export function diffGoalVersions(
  prev: GoalVersionDTO | null,
  next: GoalVersionDTO,
): GoalDiffDTO {
  const addedSub = setDiff(prev?.parsedSubgoals ?? [], next.parsedSubgoals);
  const addedAcc = setDiff(prev?.quantAcceptance ?? [], next.quantAcceptance);
  const addedAmb = setDiff(prev?.ambiguityMarks ?? [], next.ambiguityMarks);
  const rawChanged = prev ? prev.rawGoal !== next.rawGoal : true;
  const changed =
    rawChanged ||
    addedSub.added.length + addedSub.removed.length +
      addedAcc.added.length + addedAcc.removed.length +
      addedAmb.added.length + addedAmb.removed.length >
      0;

  const bits: string[] = [];
  if (rawChanged) bits.push("需求原话变更");
  if (addedSub.added.length) bits.push(`新增子目标 ${addedSub.added.length} 条`);
  if (addedSub.removed.length) bits.push(`移除子目标 ${addedSub.removed.length} 条`);
  if (addedAcc.added.length) bits.push(`新增量化验收 ${addedAcc.added.length} 条`);
  if (addedAcc.removed.length) bits.push(`移除量化验收 ${addedAcc.removed.length} 条`);
  if (addedAmb.added.length) bits.push(`新增歧义 ${addedAmb.added.length} 条`);
  if (addedAmb.removed.length) bits.push(`消除歧义 ${addedAmb.removed.length} 条`);

  return {
    fromVersion: prev?.versionId ?? null,
    toVersion: next.versionId,
    changed,
    rawChanged,
    addedSubgoals: addedSub.added,
    removedSubgoals: addedSub.removed,
    addedAcceptance: addedAcc.added,
    removedAcceptance: addedAcc.removed,
    ambiguityAdded: addedAmb.added,
    ambiguityResolved: addedAmb.removed,
    note: bits.length ? bits.join("；") : "目标无实质变化",
  };
}

/**
 * 目标变更：旧步骤标记 stale（不删除），追加新版本。
 * 返回新 state（不原地改，便于 store 一次性替换）+ diff。
 */
export function reviseGoal(
  state: RunStateDTO,
  raw: string,
  changeNote: string,
  now = Date.now(),
): { state: RunStateDTO; diff: GoalDiffDTO } {
  const prev = currentGoal(state);
  const spec = deriveGoalSpec(raw);
  const next: GoalVersionDTO = {
    versionId: newUuid(),
    parentId: prev?.versionId ?? null,
    rawGoal: spec.rawGoal,
    parsedSubgoals: spec.parsedSubgoals,
    quantAcceptance: spec.quantAcceptance,
    ambiguityMarks: spec.ambiguityMarks,
    changeNote,
    timestamp: now,
  };
  const diff = diffGoalVersions(prev, next);
  // 目标变更可能跨域（code → novel / video）：重算 domainTag，恢复 / 续跑时不会
  // 用创建时的旧域模板与验收口径。
  const domainTag = detectDomain(raw);
  return {
    state: {
      ...state,
      requirement: raw,
      currentGoalVersion: next.versionId,
      goalHistory: [...state.goalHistory, next],
      steps: state.steps.map((s) => ({ ...s, isStale: true })),
      domainTag,
      updatedAt: now,
    },
    diff,
  };
}

/** 追加一步（seq 单调递增；置信分按 ceiling 硬封顶） */
export function appendStep(
  state: RunStateDTO,
  step: {
    agentRole: string;
    action: string;
    payload: string;
    confidence: ConfidenceDTO;
    timestamp?: number;
  },
  now = Date.now(),
): { state: RunStateDTO; seq: number } {
  const seq = (state.steps[state.steps.length - 1]?.seq ?? 0) + 1;
  const confidence: ConfidenceDTO = {
    ...step.confidence,
    value: Math.min(step.confidence.value, step.confidence.ceiling),
    unknown: step.confidence.value === 0,
  };
  const row: TaskStepDTO = {
    stepId: newUuid(),
    seq,
    agentRole: step.agentRole,
    action: step.action,
    payload: step.payload.slice(0, 500),
    confidence,
    timestamp: step.timestamp ?? now,
    isStale: false,
  };
  return {
    state: {
      ...state,
      steps: [...state.steps, row],
      budget: {
        ...state.budget,
        stepCount: Math.max(state.budget.stepCount, state.steps.length + 1),
      },
      updatedAt: now,
    },
    seq,
  };
}

/** 推理型置信分（封顶 85） */
export function inferredConfidence(value: number, basis: string): ConfidenceDTO {
  return {
    value: Math.max(0, Math.min(85, Math.round(value))),
    basis,
    ceiling: 85,
    unknown: value <= 0,
  };
}

/** 客观证据型置信分（编译/测试通过，可到 100） */
export function objectiveConfidence(value: number, basis: string): ConfidenceDTO {
  return {
    value: Math.max(0, Math.min(100, Math.round(value))),
    basis,
    ceiling: 100,
    unknown: value <= 0,
  };
}
