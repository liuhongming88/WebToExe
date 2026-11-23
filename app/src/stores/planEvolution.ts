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

/** 需求完成级 · 完成路径中的一步（「怎么完成」的具体一步） */
export interface CompletionPathStep {
  /** 这一步做什么 */
  step: string;
  /** 具体怎么做（工具/方式） */
  how?: string;
  /** 这一步怎么算完成（验收） */
  verify?: string;
}

/** 需求完成级 · 验收标准条目（met 由模型在收尾时逐条确认：true=满足 / false=未满足） */
export interface AcceptanceItem {
  text: string;
  met?: boolean;
}

export interface Plan {
  /** 递增版本号（第 N 次演进） */
  version: number;
  /** 关联的 TaskSpec.id；null = 未从 TaskSpec 引导 */
  taskSpecId: string | null;
  steps: PlanStep[];
  /** 本次演进的触发原因（如 "syntax_error@main.cpp:42"） */
  reason?: string;
  // ===== 需求完成级（从执行者 → 策划者）=====
  /** 目标：这个需求要达成什么（用户要什么） */
  goal?: string;
  /** 交付物：验收时应存在/满足的东西（文件名、产物、行为） */
  deliverable?: string;
  /** 验收标准：可核对的条件数组，缺一不可 */
  acceptance?: AcceptanceItem[];
  /** 完成路径：怎么完成（有序，每步含验收） */
  path?: CompletionPathStep[];
  /** 已知约束与风险 */
  constraints?: string[];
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
  const r = raw as {
    steps?: unknown;
    version?: unknown;
    reason?: unknown;
    goal?: unknown;
    deliverable?: unknown;
    acceptance?: unknown;
    path?: unknown;
    constraints?: unknown;
  };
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
  // ===== 需求完成级：解析 goal / deliverable / acceptance / path / constraints（缺省不报错，向后兼容）=====
  const goal = typeof r.goal === "string" ? r.goal.trim().slice(0, 400) : undefined;
  const deliverable =
    typeof r.deliverable === "string" ? r.deliverable.trim().slice(0, 400) : undefined;
  let acceptance: AcceptanceItem[] | undefined;
  if (Array.isArray(r.acceptance) && r.acceptance.length) {
    acceptance = r.acceptance
      .map((a): AcceptanceItem | null => {
        if (typeof a === "string") return { text: a.trim().slice(0, 240) };
        if (a && typeof a === "object") {
          const o = a as Record<string, unknown>;
          const text = String(o.text ?? o.title ?? "").trim().slice(0, 240);
          if (!text) return null;
          return { text, met: typeof o.met === "boolean" ? o.met : undefined };
        }
        return null;
      })
      .filter((x): x is AcceptanceItem => !!x);
    if (!acceptance.length) acceptance = undefined;
  }
  let path: CompletionPathStep[] | undefined;
  if (Array.isArray(r.path) && r.path.length) {
    path = r.path
      .map((p): CompletionPathStep | null => {
        if (typeof p === "string") return { step: p.trim().slice(0, 200) };
        if (p && typeof p === "object") {
          const o = p as Record<string, unknown>;
          const step = String(o.step ?? o.title ?? "").trim().slice(0, 200);
          if (!step) return null;
          return {
            step,
            how: typeof o.how === "string" ? o.how.slice(0, 300) : undefined,
            verify: typeof o.verify === "string" ? o.verify.slice(0, 240) : undefined,
          };
        }
        return null;
      })
      .filter((x): x is CompletionPathStep => !!x);
    if (!path.length) path = undefined;
  }
  const constraints = Array.isArray(r.constraints)
    ? r.constraints
        .map((c) => String(c).trim().slice(0, 200))
        .filter(Boolean)
        .slice(0, 12)
    : undefined;
  return {
    version: rawVersion,
    taskSpecId,
    steps,
    reason: typeof r.reason === "string" ? r.reason.slice(0, 240) : undefined,
    goal,
    deliverable,
    acceptance,
    path,
    constraints,
  };
}

/**
 * 需求完成级 · 方案完整性校验（三态：通过 / 打回 / 降级）。
 * 通过 = goal/deliverable/acceptance(≥1)/path(≥1) 齐全；
 * 打回 = 缺项（返回 missing 列表，由上层结构化提示补全）；
 * 降级 = 上层打回一次后仍未补齐，由上层记录缺口并不再阻塞（本函数只给判定，不决策）。
 */
export function validateCompletionPlan(plan: Plan | null): {
  ok: boolean;
  missing: string[];
} {
  if (!plan) return { ok: false, missing: ["需求完成方案（plan 围栏）"] };
  const missing: string[] = [];
  if (!plan.goal?.trim()) missing.push("goal（目标）");
  if (!plan.deliverable?.trim()) missing.push("deliverable（交付物）");
  if (!plan.acceptance?.length) missing.push("acceptance（验收标准，≥1 条）");
  if (!plan.path?.length) missing.push("path（完成路径，≥1 步）");
  return { ok: missing.length === 0, missing };
}

/** 让 version 严格递增：模型如果忘记 +1，平台代劳 */
export function bumpVersion(previous: Plan | null, incoming: Plan): Plan {
  const next = previous ? previous.version + 1 : 1;
  return incoming.version >= next ? incoming : { ...incoming, version: next };
}

/** 模型可见的 Plan Prompt 补丁（追加在工具协议之后） */
export const PLAN_PROTOCOL_PROMPT = [
  "【角色 · 策划者 · 每轮必须遵守】",
  "你不是执行者，是策划者：拿到需求先思考「这个需求怎么完成」，再动手执行；禁止拿到需求直接写码。",
  "在每一次输出工具 JSON 或最终代码之前，先在回复顶部用一个 ```plan 围栏输出「需求完成方案」，形如：",
  "```plan",
  '{"version": 1, "reason": "这个需求怎么完成：整体思路与为什么选这条路",',
  ' "goal": "这个需求要达成什么",',
  ' "deliverable": "验收时应存在的产物/行为",',
  ' "acceptance": ["验收条件1", "验收条件2"],',
  ' "path": [{"step": "第一步做什么", "how": "具体怎么做", "verify": "这一步怎么算完成"}],',
  ' "constraints": ["已知限制/坑"],',
  ' "steps": [{"id": "s1", "title": "读取项目现状", "status": "doing"}]}',
  "```",
  "首轮必须填全 goal / deliverable / acceptance（≥1 条）/ path（≥1 步），缺一平台会打回一次列出缺项；steps 是执行步骤，status 只能取 pending / doing / done / blocked / skipped。",
  "执行到收尾时，请把每条 acceptance 标成 {\\\"text\\\":\\\"…\\\",\\\"met\\\":true}（已满足）或 {\\\"text\\\":\\\"…\\\",\\\"met\\\":false}（未满足，须继续修），全部 met:true 才能 finish。",
  "上一轮的 id 尽量沿用，方便平台 diff；version 每轮 +1，漏写或倒退由平台自动补上。",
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
