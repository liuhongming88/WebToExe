// 专家团队 / AI 员工协作的纯数据契约与 DAG 规则。
// 协作室只做只读分析、设计与评审：独立任务可并行，真正写盘 / 编译仍回到单写者流水线。

export const MAX_COLLAB_MEMBERS = 4;
export const REVIEW_TASK_ID = "R-review";

export type CollaborationSessionStatus = "draft" | "running" | "done" | "partial" | "failed";
export type CollaborationTaskStatus = "queued" | "running" | "done" | "failed" | "skipped";
export type DeliverableVerdict = "pass" | "concern" | "reject";

export interface CollaborationMember {
  id: string;
  name: string;
  kind: "agent" | "expert";
  role?: string;
  persona?: string;
  inputs?: string[];
  outputs?: string[];
  skills?: string[];
}

export interface ExpertDeliverable {
  summary: string;
  deliverable: string;
  evidence: string[];
  risks: string[];
  recommendation: string;
  verdict: DeliverableVerdict;
  confidence: number;
  conflicts: string[];
  /** false 时只能算原始意见，不能冒充「契约已验收」 */
  contractOk: boolean;
  contractIssues: string[];
  raw: string;
  model: string;
}

export interface CollaborationTask {
  id: string;
  employeeId: string;
  employeeName: string;
  kind: "agent" | "expert";
  role: string;
  instruction: string;
  dependsOn: string[];
  /** allDone = 所有上游成功；anyDone = 至少一份有效交付即可做部分仲裁 */
  runWhen: "allDone" | "anyDone";
  status: CollaborationTaskStatus;
  persona: string;
  expectedOutputs: string[];
  skills: string[];
  output?: ExpertDeliverable;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface BlackboardEntry {
  seq: number;
  at: number;
  taskId: string;
  authorId: string;
  authorName: string;
  kind: "event" | "deliverable" | "decision";
  text: string;
}

export interface CollaborationConflict {
  id: string;
  topic: string;
  employees: string[];
  detail: string;
  resolution?: string;
}

export interface CollaborationSession {
  id: string;
  goal: string;
  status: CollaborationSessionStatus;
  createdAt: number;
  updatedAt: number;
  tasks: CollaborationTask[];
  blackboard: BlackboardEntry[];
  conflicts: CollaborationConflict[];
  summary: string;
  error?: string;
}

const DEFAULT_OUTPUTS = ["deliverable", "evidence", "risks", "recommendation", "confidence"];

/** 2–4 位员工独立并行，末尾自动挂一个依赖全部交付的独立评审节点。 */
export function buildCollaborationPlan(
  members: CollaborationMember[],
  instructions: Record<string, string> = {},
): CollaborationTask[] {
  const seen = new Set<string>();
  const selected = members.filter((m) => {
    const id = (m.id || "").trim();
    if (!id || !m.name || seen.has(id) || (m.kind !== "agent" && m.kind !== "expert")) return false;
    seen.add(id);
    return true;
  }).slice(0, MAX_COLLAB_MEMBERS);

  const tasks = selected.map((m, index): CollaborationTask => ({
    id: `T${index + 1}`,
    employeeId: m.id,
    employeeName: m.name,
    kind: m.kind,
    role: (m.role ?? (m.kind === "expert" ? "领域专家" : "AI 员工")).slice(0, 500),
    instruction: (instructions[m.id]?.trim() || "围绕总目标完成你职责范围内的独立分析与交付").slice(0, 2000),
    dependsOn: [],
    runWhen: "allDone",
    status: "queued",
    persona: (m.persona ?? "").slice(0, 6000),
    expectedOutputs: (m.outputs?.length ? m.outputs : DEFAULT_OUTPUTS).slice(0, 12),
    skills: (m.skills ?? []).filter(Boolean).slice(0, 16),
  }));

  tasks.push({
    id: REVIEW_TASK_ID,
    employeeId: "reviewer_agent",
    employeeName: "质检部长 · 独立仲裁",
    kind: "agent",
    role: "未参与前序交付的第三方：交叉评审、列出冲突、说明采纳依据并汇总最终方案",
    instruction: "读取共享黑板，逐份核验交付契约与证据；冲突必须明示，不得静默采用最后一份意见",
    dependsOn: tasks.map((t) => t.id),
    runWhen: "anyDone",
    status: "queued",
    persona: "你是独立质检与仲裁员，不是任何一份交付的作者。只认证据；证据不足就标待验证，禁止脑补已编译、已运行或已操作软件。",
    expectedOutputs: ["review_verdict", "conflicts", "resolution", "final_recommendation"],
    skills: [],
  });
  return tasks;
}

function stringList(value: unknown, cap = 12): string[] {
  return Array.isArray(value)
    ? value.map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, cap)
    : [];
}

function fallbackDeliverable(raw: string, model: string, issue: string): ExpertDeliverable {
  const text = raw.trim();
  return {
    summary: text.slice(0, 240) || "（空回复）",
    deliverable: text,
    evidence: [],
    risks: ["返回内容未通过结构化交付契约，需人工复核"],
    recommendation: "保留为原始意见，不自动当作已验收结论",
    verdict: "concern",
    confidence: 0.35,
    conflicts: [],
    contractOk: false,
    contractIssues: [issue],
    raw: raw.slice(0, 16000),
    model,
  };
}

/** 容忍 JSON 围栏与前后缀；契约缺失会明示，绝不默认 PASS。 */
export function parseExpertDeliverable(raw: string, model = ""): ExpertDeliverable {
  const text = (raw || "").trim();
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return fallbackDeliverable(raw, model, "未返回可解析的 JSON 交付契约");
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(match[0]) as Record<string, unknown>;
  } catch {
    return fallbackDeliverable(raw, model, "JSON 交付契约解析失败");
  }

  const issues: string[] = [];
  const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
  const deliverable = typeof obj.deliverable === "string" ? obj.deliverable.trim() : "";
  const recommendation = typeof obj.recommendation === "string" ? obj.recommendation.trim() : "";
  if (!summary) issues.push("缺少 summary");
  if (!deliverable) issues.push("缺少 deliverable");
  if (!Array.isArray(obj.evidence)) issues.push("缺少 evidence 数组");
  if (!recommendation) issues.push("缺少 recommendation");

  const verdictRaw = String(obj.verdict ?? "").trim().toLowerCase();
  const verdict: DeliverableVerdict = verdictRaw === "pass" || verdictRaw === "reject" ? verdictRaw : "concern";
  if (verdictRaw !== "pass" && verdictRaw !== "concern" && verdictRaw !== "reject") {
    issues.push("verdict 必须为 pass / concern / reject");
  }

  let confidence = Number(obj.confidence);
  if (!Number.isFinite(confidence)) {
    confidence = 0.35;
    issues.push("缺少数值 confidence");
  } else {
    if (confidence > 1 && confidence <= 100) confidence /= 100;
    confidence = Math.max(0, Math.min(1, confidence));
  }

  return {
    summary: summary || deliverable.slice(0, 240),
    deliverable: deliverable || text,
    evidence: stringList(obj.evidence),
    risks: stringList(obj.risks),
    recommendation: recommendation || "需人工复核后采用",
    verdict,
    confidence,
    conflicts: stringList(obj.conflicts, 8),
    contractOk: issues.length === 0,
    contractIssues: issues,
    raw: raw.slice(0, 16000),
    model,
  };
}

export function formatDeliverable(output: ExpertDeliverable): string {
  return [
    `摘要：${output.summary}`,
    `交付：${output.deliverable}`,
    `证据：${output.evidence.length ? output.evidence.join("；") : "未提供（待验证）"}`,
    `风险：${output.risks.length ? output.risks.join("；") : "未声明"}`,
    `建议：${output.recommendation}`,
    `判定：${output.verdict} · 置信度 ${Math.round(output.confidence * 100)}%`,
    output.contractOk ? "契约：通过" : `契约：${output.contractIssues.join("、")}`,
  ].join("\n").slice(0, 14000);
}

/** 确定性冲突门禁：pass 与 reject 同时存在就必须仲裁；模型声明的冲突也保留。 */
export function detectConflicts(tasks: CollaborationTask[]): CollaborationConflict[] {
  const primary = tasks.filter((t) => t.id !== REVIEW_TASK_ID && t.status === "done" && t.output);
  const passes = primary.filter((t) => t.output!.verdict === "pass");
  const rejects = primary.filter((t) => t.output!.verdict === "reject");
  const conflicts: CollaborationConflict[] = [];
  for (const reject of rejects) {
    for (const pass of passes) {
      conflicts.push({
        id: `C-${reject.id}-${pass.id}`,
        topic: "交付判定相互矛盾",
        employees: [reject.employeeName, pass.employeeName],
        detail: `${reject.employeeName} 判定 reject，而 ${pass.employeeName} 判定 pass，禁止按最后回复覆盖前一份意见`,
      });
    }
  }
  for (const task of primary) {
    for (const [index, detail] of task.output!.conflicts.entries()) {
      conflicts.push({
        id: `C-${task.id}-${index + 1}`,
        topic: "专家声明的冲突",
        employees: [task.employeeName],
        detail,
      });
    }
  }
  return conflicts.slice(0, 20);
}

export function appendBlackboard(
  session: CollaborationSession,
  entry: Omit<BlackboardEntry, "seq" | "at">,
  now = Date.now(),
): BlackboardEntry {
  const seq = (session.blackboard[session.blackboard.length - 1]?.seq ?? 0) + 1;
  const saved: BlackboardEntry = { ...entry, seq, at: now, text: entry.text.slice(0, 14000) };
  session.blackboard.push(saved);
  if (session.blackboard.length > 120) session.blackboard.splice(0, session.blackboard.length - 120);
  session.updatedAt = now;
  return saved;
}

export function blackboardDigest(entries: BlackboardEntry[], maxChars = 14000): string {
  const text = entries
    .filter((e) => e.kind !== "event")
    .map((e) => `【#${e.seq} · ${e.authorName} · ${e.kind}】\n${e.text}`)
    .join("\n\n");
  if (text.length <= maxChars) return text;
  return `${text.slice(0, 1200)}\n…（中间记录省略，保留最新交付）…\n${text.slice(-(maxChars - 1200))}`;
}

/** 缺失依赖 / 重复 id / 环依赖在真正调用模型前直接判死。 */
export function dependencyProblem(tasks: CollaborationTask[]): string {
  const ids = new Set<string>();
  for (const task of tasks) {
    if (ids.has(task.id)) return `重复任务 id：${task.id}`;
    ids.add(task.id);
  }
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      if (!byId.has(dep)) return `任务 ${task.id} 的上游 ${dep} 不存在`;
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (visit(dep)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  for (const id of ids) if (visit(id)) return `任务依赖存在环：${id}`;
  return "";
}

export function finalCollaborationStatus(tasks: CollaborationTask[]): Exclude<CollaborationSessionStatus, "draft" | "running"> {
  const primary = tasks.filter((t) => t.id !== REVIEW_TASK_ID);
  const review = tasks.find((t) => t.id === REVIEW_TASK_ID);
  if (!primary.some((t) => t.status === "done" && t.output)) return "failed";
  const allValid = primary.every((t) => t.status === "done" && t.output?.contractOk);
  return allValid && review?.status === "done" && review.output?.contractOk ? "done" : "partial";
}

/** 仲裁不可用时的诚实降级：保留独立意见，不假装已经统一结论。 */
export function fallbackSummary(tasks: CollaborationTask[]): string {
  const delivered = tasks.filter((t) => t.id !== REVIEW_TASK_ID && t.output);
  if (!delivered.length) return "协作失败：没有任何员工形成有效交付。";
  const conflicts = detectConflicts(tasks);
  return [
    "独立仲裁未完成，以下仅保留各员工原始交付，平台未自动选边：",
    ...delivered.map((t) => `【${t.employeeName}】${t.output!.recommendation || t.output!.deliverable}`),
    conflicts.length ? `仍有 ${conflicts.length} 项冲突待人工裁决。` : "未形成统一仲裁结论，执行前请人工复核。",
  ].join("\n\n");
}
