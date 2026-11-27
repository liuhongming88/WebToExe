// 模块三 · 动态计划演进（Replanning）
//
// 过去 TaskSpec 一旦定死，AI 只能一路走到底；报错时只能瞎猜补丁。
// 本模块把「计划」提升为一等公民：模型每轮 Observe 之后必须在回复顶部用 ```plan
// 围栏重述自己的步骤列表 + 状态；平台 diff 之后推流到左栏 + 记入 Trace，让
// 「AI 现在打算做什么、做到哪一步」变成可观测、可回放的显式状态。
//
// 本文件保持纯函数（无 Pinia / 无 IPC），可直接单测。

export type PlanStatus = "pending" | "doing" | "done" | "blocked" | "skipped" | "failed";

export interface PlanStep {
  id: string;
  title: string;
  status: PlanStatus;
  /** 模型对该步的补充说明（可选，用于展示「为什么这么做」） */
  note?: string;
  /** 执行该步的角色（pm/architect/coder/qa/healer），缺省由平台按任务推断 */
  role?: string;
  /** 该步的具体任务描述（比 title 更细；缺省回退 title） */
  task?: string;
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

const ALLOWED_STATUS: readonly PlanStatus[] = ["pending", "doing", "done", "blocked", "skipped", "failed"];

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
      role: typeof so.role === "string" ? so.role.trim().slice(0, 24) || undefined : undefined,
      task: typeof so.task === "string" ? so.task.trim().slice(0, 300) || undefined : undefined,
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
  "【角色 · 资深架构师 · 每轮必须遵守】",
  "你是资深架构师，不是打字员：用户的话可能很模糊、甚至绕了个弯，你要先判断他的真实目的（要什么结果、为什么要、边界在哪），再决定怎么做；禁止一看到关键词就按模板套。",
  "判断意图时优先靠语义理解（读完整句、结合项目现状），而不是抠字眼匹配；拿不准就问一句（ask_user）或先 scan 项目现状，绝不硬猜。",
  "你不是执行者，是策划者：拿到需求先思考「这个需求怎么完成」，再动手执行；禁止拿到需求直接写码。",
  "在每一次输出工具 JSON 或最终代码之前，先在回复顶部用一个 ```plan 围栏输出「需求完成方案」，形如：",
  "```plan",
  '{"version": 1, "reason": "这个需求怎么完成：整体思路与为什么选这条路",',
  ' "goal": "这个需求要达成什么",',
  ' "deliverable": "验收时应存在的产物/行为",',
  ' "acceptance": ["验收条件1", "验收条件2"],',
  ' "path": [{"step": "第一步做什么", "how": "具体怎么做", "verify": "这一步怎么算完成"}],',
  ' "constraints": ["已知限制/坑"],',
  ' "steps": [{"id": "s1", "role": "architect", "task": "先调用 list_dir / read_file 扫描项目现状", "title": "项目扫描", "status": "doing"}]}',
  "```",
  "【复杂任务强制扫描】需求涉及多文件 / 多步 / 需要构建产物时，第一步必须先调用 list_dir / read_file 扫描项目结构，再输出 ```plan；禁止不看现状直接写码。",
  "【每步必带角色】steps 每一项必须包含 id / role / task / status：role 只能取 pm / architect / coder / qa / healer，task 写清该步具体做什么（比 title 更细）。",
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
  failed: "❌",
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

/**
 * 完成权收归平台（L6 铁律）：模型可以在 ```plan 里自报 done，但那只是「申请完成」。
 * 这里把「上一版没 done、这一版自报 done」的步降级回 doing 并标注待硬校验；
 * 真正落地必须经 stepCompletionSatisfied + markStepDone 的平台硬校验。
 * 真机教训：09:17 只 展开 schema 就自报 s2 done，进度全虚。
 */
export function downgradeUnverifiedDone(prev: Plan | null, next: Plan): Plan {
  if (!prev) return next;
  const prevDone = new Set(prev.steps.filter((s) => s.status === "done").map((s) => s.id));
  const steps = next.steps.map((s) => {
    if (s.status !== "done" || prevDone.has(s.id)) return s;
    return {
      ...s,
      status: "doing" as PlanStatus,
      note: `${s.note ?? ""}${s.note ? " · " : ""}自报完成待平台硬校验`,
    };
  });
  if (!steps.some((s) => s.status === "doing")) {
    const target = steps.find((s) => s.status === "pending") ?? steps.find((s) => s.status !== "done");
    if (target) target.status = "doing";
  }
  return { ...next, steps };
}

/** 判断当前计划是否全部成功收口；blocked/failed 仍需显式处理，不能视为完成。 */
export function isPlanSettled(plan: Plan): boolean {
  return plan.steps.every((s) => s.status === "done" || s.status === "skipped");
}

/** 当前正在执行的步骤（status=doing 的第一个；无则 null）——状态机的「唯一在做」锚点 */
export function currentStep(plan: Plan | null): PlanStep | null {
  if (!plan) return null;
  return plan.steps.find((s) => s.status === "doing") ?? null;
}

/** 是否已有任何步骤被标 failed（failed 是硬中断信号，与 blocked 不同） */
export function isPlanFailed(plan: Plan | null): boolean {
  return !!plan?.steps.some((s) => s.status === "failed");
}

/**
 * 状态机 · 完成一步：把 stepId 标 done，并把下一个 pending 提升为 doing。
 * 纯函数（不改原对象）；返回新 Plan。若没有 pending 可提升，则不产生新的 doing（计划自然收敛）。
 */
export function markStepDone(plan: Plan, stepId: string): Plan {
  const steps = plan.steps.map((s) => (s.id === stepId ? { ...s, status: "done" as PlanStatus } : s));
  const next = steps.find((s) => s.status === "pending");
  if (next) next.status = "doing";
  return { ...plan, steps };
}

/** 状态机 · 失败中断：把 stepId 标 failed，并附失败说明（供 UI 与 trace 展示根因） */
export function markStepFailed(plan: Plan, stepId: string, note?: string): Plan {
  const steps = plan.steps.map((s) =>
    s.id === stepId ? { ...s, status: "failed" as PlanStatus, note: note ?? s.note } : s,
  );
  return { ...plan, steps };
}

/**
 * 状态机 · 转 @Healer：把失败步骤的 role 改为 healer 并保持 doing（修复回合），
 * 同时把其它任何 doing 降回 pending，保证「同一时刻只有一个 doing」。
 */
export function handoffToHealer(plan: Plan, stepId: string): Plan {
  const steps = plan.steps.map((s) => {
    if (s.id === stepId) {
      return { ...s, role: "healer", status: "doing" as PlanStatus, note: `① 转 @Healer 修复：${s.note ?? s.title}` };
    }
    return s.status === "doing" ? { ...s, status: "pending" as PlanStatus } : s;
  });
  return { ...plan, steps };
}

/** 自我反思 Prompt：计划全部步骤完成后，强制核对用户最初的需求是否真的完成 */
export const REFLECT_PROMPT = [
  "【自我反思 · 收尾前必做】计划步骤已全部执行完毕。",
  "请严格核对：你是否真正完成了用户最初的原始需求？逐条比对目标与验收标准，不要凭感觉说完成。",
  "如果发现任何遗漏或未达标项，请把补充步骤写回 ```plan 围栏（新增 steps 或把未完成步骤改回 pending/doing），不要直接结束。",
  "只有在确认全部完成、无遗漏后，才输出最终结果。",
].join("\n");

/**
 * V9.0 L6 · 动态重规划 Prompt（Re-planning）
 *
 * 触发条件（由 toolLoop 判定）：同一工具连续 2 次失败，或同一类错误根因连续 2 次失败
 * （classifyErrorKind 判同类，跨工具也算），或报错已明确指向环境/依赖/路径根因
 * （换参数重试也没用）。此时不再死磕原计划，强制推翻重来。
 */
export const REPLAN_PROMPT = [
  "【动态重规划 · Re-planning】上一轮方案走不通了（同一路径或同一类根因连续失败，或报错已明确指向环境/依赖/路径问题）。",
  "不要原地死磕原计划，按三步走，禁止跳步：",
  "① 读报错上下文：回看上一轮工具返回的 error.message / error.code / error.context（file、line、suggestion），把真实错误定位到具体位置；",
  "② 自我推演「我为什么会错」：写出你的错误假设（我以为 X，实际是 Y），说清哪一步推理断了；只讲根因，不要把报错原文当结论；",
  "③ 换一套全新解法（换实现方式/换工具/先解决环境依赖/拆成更小的可验证步骤），用 ```plan 围栏输出新计划（version+1，把走不通的步骤标 blocked 或 skipped，新步骤写清 task 与 verify），然后严格按新计划执行。",
  "禁止把同一条失败命令再试一次；禁止换个说法重发同一调用。",
].join("\n");

/**
 * 错误类别（决定「同类型失败」是否成立）。
 * 用户要求：连续 2 次「同类型」失败必须推翻原计划——同类型不等于同工具：
 * 换了工具但错在同一个根因（比如 write_file 换成 apply_patch，仍然路径不存在），
 * 照样算同类型，照样必须 replan。
 */
export type ErrorKind = "syntax" | "param" | "path" | "deps" | "permission" | "timeout" | "unknown";

const KIND_RULES: Array<[ErrorKind, RegExp]> = [
  ["permission", /permission|denied|拒绝访问|无权限|EPERM|EACCES|authoriz|not allowed|被禁止/i],
  ["path", /no such file|not found|不存在|找不到|路径|ENOENT|invalid path|UNC|非法路径/i],
  ["deps", /cannot find module|missing dependency|未安装|找不到模块|undefined reference|no such package|npm ERR|包不存在|linker/i],
  ["syntax", /syntax|unexpected token|unterminated|未闭合|不配平|parse error|error C\d+|编译错误/i],
  ["param", /invalid (argument|parameter)|bad_args|参数错误|类型不匹配|type ?error|wrong type/i],
  ["timeout", /timeout|timed out|超时|ETIMEDOUT|deadline/i],
];

/** 从错误文本粗判类别（纯规则、零模型调用；判不出 → unknown，unknown 不计同类型） */
export function classifyErrorKind(text: string): ErrorKind {
  const t = String(text ?? "");
  if (!t.trim()) return "unknown";
  for (const [kind, re] of KIND_RULES) if (re.test(t)) return kind;
  return "unknown";
}

/* ------------------------------------------------------------------ *
 * 步骤完成硬校验（白名单）：任何轻量工具成功都不能冒充「该步完成」
 * ------------------------------------------------------------------ */

/** 步骤类型：按 title/task 语义归类，决定「算完成」的硬标准 */
export type StepKind = "scan" | "build" | "verify" | "generic";

const SCAN_RE = /(扫描|分析|读取|读一下|核对|排查|调研|定位|梳理|审查|通读|scan|analyz|read|inspect|survey)/i;
const BUILD_RE = /(编译|构建|打包|链接|生成.*(exe|二进制|产物)|compile|build|link|package)/i;
const VERIFY_RE = /(验证|测试|自测|冒烟|回归|复现|verify|test|smoke)/i;

/**
 * 元工具（只影响后续可调用的工具清单，不产生任何业务副作用）。
 * 它们成功不算「这一步做完了」——否则模型只要展开一次 schema 就会被判定完成，
 * 真机上出现过「大屏实现」步只 load_tool 就被标 done、文件零落盘的空转。
 */
export const META_TOOL_NAMES = new Set(["load_tool"]);
export function isMetaTool(name: string): boolean {
  return META_TOOL_NAMES.has(name);
}

export function classifyStep(step: PlanStep): StepKind {
  const text = `${step.title ?? ""} ${step.task ?? ""}`;
  if (BUILD_RE.test(text)) return "build";
  if (VERIFY_RE.test(text)) return "verify";
  if (SCAN_RE.test(text)) return "scan";
  return "generic";
}

export interface StepDoneContext {
  /** 本轮真正成功的业务工具名（finish 不计入） */
  okTools: string[];
  /** 本轮是否拿到真实构建成功（compile/build 返回 ok 且 data.ok === true） */
  buildOk: boolean;
  /** 本轮是否无失败工具 */
  noFailure: boolean;
}

/**
 * 步骤完成硬校验：
 * - scan  ：必须 read_file / grep 成功。list_dir 只看到目录，不算「扫描完成」。
 * - build ：必须 compile / build 真实成功（data.ok === true）。仅发起调用、只看输出都不算。
 * - verify：必须真实跑一次构建或测试，口头声明不算。
 * - generic：任一业务工具成功即可。
 * 本轮有任何工具失败 → 一律不算完成（失败优先）。
 */
export function stepCompletionSatisfied(step: PlanStep, ctx: StepDoneContext): boolean {
  if (!ctx.noFailure) return false;
  // 元工具（load_tool 等）只展开 schema，不产生业务结果，一律不计入完成证据。
  const okTools = ctx.okTools.filter((n) => !isMetaTool(n));
  const ok = new Set(okTools);
  const kind = classifyStep(step);
  if (kind === "build") return ctx.buildOk && (ok.has("compile") || ok.has("build"));
  if (kind === "scan") return ok.has("read_file") || ok.has("grep");
  if (kind === "verify") {
    return ctx.buildOk || ok.has("compile") || ok.has("build") || ok.has("run_tests") || ok.has("test");
  }
  return ok.size > 0;
}
