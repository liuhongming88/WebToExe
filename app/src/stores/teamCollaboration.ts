// G16/G17/G18/G19：团队专家与 AI 员工的真实协作闭环。
// 独立子任务通过真实网关模型调用并行完成；共享黑板持久化；第三方评审负责冲突仲裁与汇总。
// 安全边界：本 store 不注册写盘 / 编译工具，分析并行，最终执行仍由 orchestrator 单写者流水线负责。
import { defineStore } from "pinia";
import { api, errMsg } from "../api/invoke";
import { resolvePersona } from "../utils/personaFile";
import { useLogStore } from "./log";
import {
  REVIEW_TASK_ID,
  appendBlackboard,
  blackboardDigest,
  buildCollaborationPlan,
  dependencyProblem,
  detectConflicts,
  fallbackSummary,
  finalCollaborationStatus,
  formatDeliverable,
  parseExpertDeliverable,
  type CollaborationConflict,
  type CollaborationMember,
  type CollaborationSession,
  type CollaborationTask,
} from "../utils/teamCollaboration";

const KEY = "__wte_team_collaboration_v1";
const MAX_SESSIONS = 12;
const MAX_PARALLEL_CALLS = 3;

interface Persisted {
  sessions: CollaborationSession[];
  activeId: string;
  seq: number;
}

function read(): Persisted {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { sessions: [], activeId: "", seq: 0 };
    const p = JSON.parse(raw) as Partial<Persisted>;
    const sessions = Array.isArray(p.sessions) ? p.sessions.filter((s) => s && Array.isArray(s.tasks) && Array.isArray(s.blackboard)) : [];
    const activeId = typeof p.activeId === "string" ? p.activeId : "";
    return {
      sessions: sessions.slice(0, MAX_SESSIONS),
      activeId: sessions.some((s) => s.id === activeId) ? activeId : (sessions[0]?.id ?? ""),
      seq: Number(p.seq) || 0,
    };
  } catch {
    return { sessions: [], activeId: "", seq: 0 };
  }
}

function createLimiter(limit: number) {
  let active = 0;
  const waiters: Array<() => void> = [];
  return {
    async acquire() {
      if (active >= limit) await new Promise<void>((resolve) => waiters.push(resolve));
      active += 1;
    },
    release() {
      active = Math.max(0, active - 1);
      const next = waiters.shift();
      if (next) next();
    },
  };
}

function systemPrompt(task: CollaborationTask, review: boolean): string {
  const contract = [
    "【结构化交付契约】只输出一个 JSON 对象，不要 Markdown 围栏或额外解释：",
    '{"summary":"一句话结论","deliverable":"完整交付内容","evidence":["依据；没有就写待验证"],"risks":["风险或未知项"],"recommendation":"可执行建议","verdict":"pass|concern|reject","confidence":0.0,"conflicts":["与其他意见的实际冲突；没有则为空数组"]}',
    "禁止声称已写文件、已编译、已运行或已操作软件；本轮没有这些工具。没有证据的内容必须标为待验证。",
  ].join("\n");
  if (review) {
    return [
      `你是${task.employeeName}。${task.persona}`,
      "你没有参与前序交付，必须独立交叉评审：逐份检查证据与契约，列出相互矛盾处，说明采纳或不采纳的理由，最后给出统一方案。",
      "存在冲突时不得静默选择最后一份；无法裁决就明确保留冲突并给人工决策点。",
      contract,
    ].join("\n\n");
  }
  return [
    `你是公司团队中的「${task.employeeName}」，岗位职责：${task.role}`,
    task.persona ? `【岗位人设】${task.persona}` : "",
    task.skills.length ? `【绑定技能集】${task.skills.join("、")}（只能作为专业规则参考，不得谎称已调用）` : "",
    `【岗位声明产出】${task.expectedOutputs.join("、")}`,
    "你正与多位同事并行处理不同子任务。请独立判断，不要猜测其他同事的结论；只交付你职责范围内的只读分析、设计或评审。",
    contract,
  ].filter(Boolean).join("\n\n");
}

export const useTeamCollaborationStore = defineStore("teamCollaboration", {
  state: () => ({
    ...read(),
    /** 同时只允许一个协作单运行，单内部最多 3 路模型调用，避免额度瞬间打满 */
    running: false,
  }),
  getters: {
    active: (s): CollaborationSession | null => s.sessions.find((x) => x.id === s.activeId) ?? s.sessions[0] ?? null,
  },
  actions: {
    persist() {
      try {
        const payload: Persisted = { sessions: this.sessions.slice(0, MAX_SESSIONS), activeId: this.activeId, seq: this.seq };
        localStorage.setItem(KEY, JSON.stringify(payload));
      } catch {
        // 本地持久化失败不影响当前会话执行
      }
    },

    select(id: string) {
      if (!this.sessions.some((s) => s.id === id)) return;
      this.activeId = id;
      this.persist();
    },

    create(goal: string, members: CollaborationMember[], instructions: Record<string, string> = {}): CollaborationSession | null {
      const text = goal.trim();
      if (!text) return null;
      const tasks = buildCollaborationPlan(members, instructions);
      if (tasks.filter((t) => t.id !== REVIEW_TASK_ID).length < 2) return null;
      const now = Date.now();
      const session: CollaborationSession = {
        id: `C-${now.toString(36)}-${++this.seq}`,
        goal: text.slice(0, 6000),
        status: "draft",
        createdAt: now,
        updatedAt: now,
        tasks,
        blackboard: [],
        conflicts: [],
        summary: "",
      };
      appendBlackboard(session, {
        taskId: "PLAN",
        authorId: "orchestrator_agent",
        authorName: "总控调度",
        kind: "event",
        text: `协作单创建：${tasks.length - 1} 路独立交付并行（上限 ${MAX_PARALLEL_CALLS} 路）→ 独立质检仲裁`,
      }, now);
      this.sessions.unshift(session);
      if (this.sessions.length > MAX_SESSIONS) this.sessions.splice(MAX_SESSIONS);
      this.activeId = session.id;
      this.persist();
      return session;
    },

    record(session: CollaborationSession, task: CollaborationTask | null, kind: "event" | "deliverable" | "decision", text: string) {
      appendBlackboard(session, {
        taskId: task?.id ?? "SYSTEM",
        authorId: task?.employeeId ?? "orchestrator_agent",
        authorName: task?.employeeName ?? "总控调度",
        kind,
        text,
      });
      this.persist();
    },

    async executeTask(session: CollaborationSession, task: CollaborationTask) {
      const log = useLogStore();
      task.status = "running";
      task.startedAt = Date.now();
      task.error = undefined;
      this.record(session, task, "event", `${task.employeeName} 开始独立交付${task.dependsOn.length ? `（上游 ${task.dependsOn.join("、")} 已完成）` : ""}`);
      log.push("ORCHESTRATOR", `${task.employeeName} 开始协作子任务 ${task.id}`, "info");
      try {
        const review = task.id === REVIEW_TASK_ID;
        const conflicts = detectConflicts(session.tasks);
        const userPrompt = review
          ? [
              `【总目标】${session.goal}`,
              `【你的仲裁任务】${task.instruction}`,
              `【共享黑板】\n${blackboardDigest(session.blackboard) || "（暂无有效交付）"}`,
              `【确定性冲突门禁】${conflicts.length ? conflicts.map((c) => `${c.topic}：${c.detail}`).join("\n") : "未检测到 pass/reject 对立，但仍需检查内容与证据冲突"}`,
            ].join("\n\n")
          : [
              `【总目标】${session.goal}`,
              `【分配给你的子任务】${task.instruction}`,
              "【协作边界】其他同事正在并行工作；你只提交自己的独立交付，后续由独立质检统一评审。",
            ].join("\n\n");
        const r = await api.chatWithTools(
          [
            { role: "system", content: systemPrompt({ ...task, persona: await resolvePersona(task.employeeId, task.persona) }, review) },
            { role: "user", content: userPrompt },
          ],
          [],
          review ? 2600 : 2000,
        );
        if (!r.ok || !r.content?.trim()) throw new Error(r.note || "模型未返回交付内容");
        task.output = parseExpertDeliverable(r.content, r.model);
        task.status = "done";
        this.record(session, task, review ? "decision" : "deliverable", formatDeliverable(task.output));
        session.conflicts = detectConflicts(session.tasks);
        log.push(
          "ORCHESTRATOR",
          `${task.employeeName} 已交付：${task.output.contractOk ? "契约通过" : "契约待修"} · ${task.output.verdict}`,
          task.output.contractOk ? "ok" : "warn",
        );
      } catch (e) {
        task.status = "failed";
        task.error = errMsg(e).slice(0, 1000);
        this.record(session, task, "event", `交付失败：${task.error}`);
        log.push("ORCHESTRATOR", `${task.employeeName} 协作失败：${task.error}`, "err");
      } finally {
        task.finishedAt = Date.now();
        session.updatedAt = Date.now();
        this.persist();
      }
    },

    async run(id: string): Promise<CollaborationSession | null> {
      const session = this.sessions.find((s) => s.id === id);
      if (!session || this.running) return session ?? null;
      const problem = dependencyProblem(session.tasks);
      if (problem) {
        session.status = "failed";
        session.error = problem;
        this.persist();
        return session;
      }

      this.running = true;
      this.activeId = id;
      session.status = "running";
      session.error = undefined;
      session.summary = "";
      session.conflicts = [];
      session.blackboard = [];
      for (const task of session.tasks) {
        task.status = "queued";
        task.output = undefined;
        task.error = undefined;
        task.startedAt = undefined;
        task.finishedAt = undefined;
      }
      this.record(session, null, "event", `协作开始：${session.tasks.length - 1} 路独立交付，独立仲裁依赖全部前序节点`);
      const log = useLogStore();
      log.push("ORCHESTRATOR", `团队协作启动：${session.goal.slice(0, 100)}`, "info");

      const limiter = createLimiter(MAX_PARALLEL_CALLS);
      const launched = new Map<string, Promise<void>>();
      const launch = (task: CollaborationTask): Promise<void> => {
        const existing = launched.get(task.id);
        if (existing) return existing;
        const promise = (async () => {
          for (const depId of task.dependsOn) {
            const dep = session.tasks.find((t) => t.id === depId);
            if (dep) await launch(dep);
          }
          const deps = task.dependsOn.map((depId) => session.tasks.find((t) => t.id === depId)).filter(Boolean) as CollaborationTask[];
          const skip = task.runWhen === "anyDone"
            ? !deps.some((t) => t.status === "done" && t.output)
            : deps.some((t) => t.status !== "done");
          if (skip) {
            task.status = "skipped";
            task.error = task.runWhen === "anyDone" ? "没有任何上游形成有效交付" : "上游任务未全部完成";
            task.finishedAt = Date.now();
            this.record(session, task, "event", `节点跳过：${task.error}`);
            return;
          }
          await limiter.acquire();
          try {
            await this.executeTask(session, task);
          } finally {
            limiter.release();
          }
        })();
        launched.set(task.id, promise);
        return promise;
      };

      try {
        await Promise.all(session.tasks.map((task) => launch(task)));
        const review = session.tasks.find((t) => t.id === REVIEW_TASK_ID);
        const detected = detectConflicts(session.tasks);
        const declared: CollaborationConflict[] = (review?.output?.conflicts ?? []).map((detail, index) => ({
          id: `C-review-${index + 1}`,
          topic: "独立仲裁确认的冲突",
          employees: [review?.employeeName ?? "独立仲裁"],
          detail,
          resolution: review?.output?.recommendation,
        }));
        session.conflicts = [...detected, ...declared].slice(0, 20);
        if (session.conflicts.length && review?.output) {
          for (const conflict of session.conflicts) conflict.resolution = review.output.recommendation;
        }
        session.summary = review?.status === "done" && review.output
          ? `【仲裁结论】${review.output.deliverable}\n\n【执行建议】${review.output.recommendation}`
          : fallbackSummary(session.tasks);
        session.status = finalCollaborationStatus(session.tasks);
        this.record(session, null, "event", `协作结束：${session.status} · 冲突 ${session.conflicts.length} 项 · 共享记录 ${session.blackboard.length} 条`);
        log.push(
          "ORCHESTRATOR",
          `团队协作${session.status === "done" ? "完成" : session.status === "partial" ? "部分完成" : "失败"}：${session.conflicts.length} 项冲突已明示`,
          session.status === "done" ? "ok" : session.status === "partial" ? "warn" : "err",
        );
      } catch (e) {
        session.status = "failed";
        session.error = errMsg(e);
        session.summary = fallbackSummary(session.tasks);
        this.record(session, null, "event", `协作调度异常：${session.error}`);
      } finally {
        session.updatedAt = Date.now();
        this.running = false;
        this.persist();
      }
      return session;
    },

    remove(id: string) {
      const target = this.sessions.find((s) => s.id === id);
      if (!target || target.status === "running") return false;
      this.sessions = this.sessions.filter((s) => s.id !== id);
      if (this.activeId === id) this.activeId = this.sessions[0]?.id ?? "";
      this.persist();
      return true;
    },

    reset() {
      if (this.running) return;
      this.sessions = [];
      this.activeId = "";
      this.seq = 0;
      this.persist();
    },
  },
});
