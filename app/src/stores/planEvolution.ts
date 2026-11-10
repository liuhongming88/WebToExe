// 模块三 · 动态计划演进（Replanning）
//
// 过去 TaskSpec 一旦定死，AI 只能一路走到底；报错时只能瞎猜补丁。
// 本模块把「计划」提升为一等公民：模型每轮 Observe 之后必须在回复顶部用 ```plan
// 围栏重述自己的步骤列表 + 状态；平台 diff 之后推流到左栏 + 记入 Trace，让
// 「AI 现在打算做什么、做到哪一步」变成可观测、可回放的显式状态。
//
// 本文件保持纯函数（无 Pinia / 无 IPC），可直接单测。

export type PlanStatus = "pending" | "doing" | "done" | "blocked" | "skipped";

export interface PlanStep {
  id: string;
  title: string;
  status: PlanStatus;
  /** 模型对该步的补充说明（可选，用于展示「为什么这么做」） */
  note?: string;
}

export interface Plan {
  /** 递增版本号（第 N 次演进） */
  version: number;
  /** 关联的 TaskSpec.id；null = 未从 TaskSpec 引导 */
  taskSpecId: string | null;
  steps: PlanStep[];
  /** 本次演进的触发原因（如 "syntax_error@main.cpp:42"） */
  reason?: string;
}

export interface PlanDiff {
  added: PlanStep[];
  removed: PlanStep[];
  changed: Array<{ id: string; from: PlanStatus; to: PlanStatus; title?: string }>;
  versionFrom: number;
  versionTo: number;
  /** 是否有任何变化（用来决定要不要推流） */
  empty: boolean;
}

/** 从 TaskSpec 验收标准生成初始计划 */
export function initialPlan(taskSpecId: string | null, acceptance: string[]): Plan {
  const steps = acceptance.map((title, i) => ({
    id: `s${i + 1}`,
    title: title.slice(0, 160),
    status: (i === 0 ? "doing" : "pending") as PlanStatus,
  }));
  return {
    version: 1,
    taskSpecId,
    steps: steps.length ? steps : [{ id: "s1", title: "起草方案", status: "doing" }],
    reason: "初始计划（由 TaskSpec 验收标准生成）",
  };
}

/** 空计划占位（无 TaskSpec 时用） */
export function emptyPlan(): Plan {
  return {
    version: 1,
    taskSpecId: null,
    steps: [{ id: "s1", title: "分析需求并起草方案", status: "doing" }],
  };
}

/** 两个 plan 的差集：只按 step.id + status/title 判定变更 */
export function diffPlans(oldPlan: Plan | null, newPlan: Plan): PlanDiff {
  const added: PlanStep[] = [];
  const removed: PlanStep[] = [];
  const changed: PlanDiff["changed"] = [];
  const versionFrom = oldPlan?.version ?? 0;
  if (!oldPlan) {
    added.push(...newPlan.steps);
    return {
      added,
      removed,
      changed,
      versionFrom,
      versionTo: newPlan.version,
      empty: newPlan.steps.length === 0,
    };
  }
  const oldMap = new Map(oldPlan.steps.map((s) => [s.id, s]));
  const newMap = new Map(newPlan.steps.map((s) => [s.id, s]));
  for (const [id, step] of newMap) {
    const prev = oldMap.get(id);
    if (!prev) {
      added.push(step);
    } else if (prev.status !== step.status || prev.title !== step.title) {
      changed.push({
        id,
        from: prev.status,
        to: step.status,
        title: prev.title !== step.title ? step.title : undefined,
      });
    }
  }
  for (const [id, step] of oldMap) {
    if (!newMap.has(id)) removed.push(step);
  }
  return {
    added,
    removed,
    changed,
    versionFrom,
    versionTo: newPlan.version,
    empty: added.length === 0 && removed.length === 0 && changed.length === 0,
  };
}

const ALLOWED_STATUS: readonly PlanStatus[] = ["pending", "doing", "done", "blocked", "skipped"];

function coerceStatus(raw: unknown): PlanStatus {
  const s = String(raw ?? "pending").toLowerCase();
  return (ALLOWED_STATUS as readonly string[]).includes(s) ? (s as PlanStatus) : "pending";
}

/**
 * 归一化：接受字符串数组 / 对象数组混合形式。
 * - 缺 id 按下标补 `sN`；
 * - 非法 status 落到 pending；
 * - 空 title 的项直接丢弃；
 * - 完全没有效步骤时返回 null（让上层沿用旧 plan）。
 */
export function normalizePlan(raw: unknown, taskSpecId: string | null): Plan | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { steps?: unknown; version?: unknown; reason?: unknown };
  const list = Array.isArray(r.steps)
    ? r.steps
    : Array.isArray(raw)
      ? (raw as unknown[])
      : null;
  if (!list || !list.length) return null;
  const steps: PlanStep[] = [];
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (typeof s === "string") {
      const t = s.trim().slice(0, 200);
      if (t) steps.push({ id: `s${i + 1}`, title: t, status: "pending" });
      continue;
    }
    if (!s || typeof s !== "object") continue;
    const so = s as Record<string, unknown>;
    const title = String(so.title ?? so.name ?? so.text ?? "").trim().slice(0, 200);
    if (!title) continue;
    const id = String(so.id ?? `s${i + 1}`).trim() || `s${i + 1}`;
    steps.push({
      id,
      title,
      status: coerceStatus(so.status),
      note: typeof so.note === "string" ? so.note.slice(0, 240) : undefined,
    });
  }
  if (!steps.length) return null;
  const rawVersion = typeof r.version === "number" && r.version > 0 ? Math.floor(r.version) : 1;
  return {
    version: rawVersion,
    taskSpecId,
    steps,
    reason: typeof r.reason === "string" ? r.reason.slice(0, 240) : undefined,
  };
}

/** 让 version 严格递增：模型如果忘记 +1，平台代劳 */
export function bumpVersion(previous: Plan | null, incoming: Plan): Plan {
  const next = previous ? previous.version + 1 : 1;
  return incoming.version >= next ? incoming : { ...incoming, version: next };
}

/** 模型可见的 Plan Prompt 补丁（追加在工具协议之后） */
export const PLAN_PROTOCOL_PROMPT = [
  "【动态计划 · 每轮必须遵守】",
  "在每一次输出工具 JSON 或最终代码之前，先在回复顶部用一个 ```plan 围栏说明当前计划，形如：",
  "```plan",
  '{"version": 2, "reason": "首次语法报错，需要拆分定位", "steps": [',
  '  {"id": "s1", "title": "读取 main.cpp", "status": "done"},',
  '  {"id": "s2", "title": "定位报错行 · 缺 #include", "status": "doing"},',
  '  {"id": "s3", "title": "apply_patch 补上 <windows.h>", "status": "pending"}',
  " ]}",
  "```",
  "status 只能取 pending / doing / done / blocked / skipped；steps 允许增删；上一轮的 id 尽量沿用，方便平台 diff。",
  "如果计划与上轮完全一致，也请原样重复一次围栏；平台以此确认你已经消化了上一轮观察结果。",
  "version 每轮 +1；漏写或倒退由平台自动补上。",
].join("\n");

const PLAN_FENCE_RE = /```[ \t]*plan[ \t]*\r?\n([\s\S]*?)```/gi;

/** 扫描回复文本里的 ```plan 围栏（其他语言围栏完全不受影响）；返回最后一个有效计划 */
export function extractPlanFromText(text: string, taskSpecId: string | null): Plan | null {
  const src = String(text ?? "");
  let last: Plan | null = null;
  PLAN_FENCE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PLAN_FENCE_RE.exec(src)) !== null) {
    const body = (m[1] ?? "").trim();
    if (!body) continue;
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      try {
        parsed = JSON.parse(body.replace(/\/\/[^\n\r]*/g, "").replace(/,(\s*[}\]])/g, "$1"));
      } catch {
        parsed = null;
      }
    }
    const plan = normalizePlan(parsed, taskSpecId);
    if (plan) last = plan;
  }
  return last;
}

const STATUS_ICON: Record<PlanStatus, string> = {
  pending: "⏳",
  doing: "🔄",
  done: "✅",
  blocked: "⛔",
  skipped: "⏭",
};

/** 把 diff 渲染成左栏 log 的行（第一条是版本头，其余每行一步变更） */
export function planDiffToLog(diff: PlanDiff, reason?: string): string[] {
  const lines: string[] = [];
  const header = `🗺 Plan v${diff.versionFrom} → v${diff.versionTo}`;
  lines.push(reason ? `${header} · ${reason}` : header);
  for (const c of diff.changed) {
    const icon = STATUS_ICON[c.to] ?? "•";
    lines.push(`${icon} [${c.id}] ${c.from} → ${c.to}${c.title ? ` · ${c.title}` : ""}`);
  }
  for (const a of diff.added) lines.push(`➕ [${a.id}] ${a.status} · ${a.title}`);
  for (const r of diff.removed) lines.push(`➖ [${r.id}] 已放弃 · ${r.title}`);
  return lines;
}

/** 完整计划的紧凑视图（trace detail / 面板快照） */
export function planToSummary(plan: Plan): string {
  return plan.steps.map((s) => `${s.id}:${s.status}`).join(" ");
}

/** 判断当前计划是否全部结束（用于工具循环外部的收尾提示） */
export function isPlanSettled(plan: Plan): boolean {
  return plan.steps.every((s) => s.status === "done" || s.status === "skipped" || s.status === "blocked");
}
