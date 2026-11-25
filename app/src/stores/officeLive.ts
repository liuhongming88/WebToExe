// 虚拟办公室 · 运营驾驶舱的实时聚合层（只读视图模型，不造执行器）。
//
// 数据源：
//   employee           组织名册（L0 总控 / L1 部门 / L2 专家 / L3 工人 / L4 插件）
//   orchestrator       结构化 TaskRun（真实步骤 owner/status/result，优先级最高）
//   taskQueue          旧主流水线串行队列（active=正在执行，pending=排队）
//   devmode            旧主流水线运行态（busy + 终端 plan 围栏进度）
//   teamCollaboration  专家协作室（2–4 人只读并行，有真实节点状态）
//   office             工单台账（openCount 只用于顶部指标）
//
// 关键取舍（实事求是）：
//   1) 完成度只用两个真实来源——协作室节点 done/total、主流水线 plan 围栏的
//      done/total；plan 解析不到时进度为空，UI 只显示「执行中…」不编百分比。
//   2) 员工状态灯如实反映「谁在跑、谁在等、谁交付了」，不画全员假忙碌。
//      真实执行是「全局串行主流水线 + 协作室只读并行」两种形态。
import { computed } from "vue";
import { defineStore } from "pinia";
import { useEmployeeStore, type EmployeeMeta } from "./employee";
import { useTaskQueueStore } from "./taskQueue";
import { useDevmodeStore, planStepStates } from "./devmode";
import { useTeamCollaborationStore } from "./teamCollaboration";
import { useOfficeStore } from "./office";
import { useOrchestratorStore } from "./orchestrator";

export type LiveWorkerState = "running" | "queued" | "done" | "failed" | "blocked" | "canceled" | "idle";

export interface LiveWorker {
  id: string;
  name: string;
  kind: EmployeeMeta["kind"];
  layer: string;
  dept: string;
  role: string;
  state: LiveWorkerState;
  /** 正在做 / 刚完成的事（协作室指令或主流水线 prompt） */
  taskTitle?: string;
  /** 完成度 0~1；没有可靠来源时为空，UI 不画百分比 */
  progress?: number;
}

export interface LiveCollab {
  id: string;
  goal: string;
  status: string;
  doneCount: number;
  total: number;
  running: number;
}

export const useOfficeLiveStore = defineStore("officeLive", () => {
  const employee = useEmployeeStore();
  const queue = useTaskQueueStore();
  const dev = useDevmodeStore();
  const collab = useTeamCollaborationStore();
  const office = useOfficeStore();
  const orchestrator = useOrchestratorStore();

  /** 结构化运行直接展示真实目标；旧队列任务仍保持原展示协议。 */
  const activeTask = computed(() => {
    if (queue.active) return queue.active;
    const run = orchestrator.activeRun;
    return run && ["pending", "running", "blocked"].includes(run.status) ? { prompt: run.goal } : null;
  });

  /** 完成度优先取 TaskRun 真实 done/total；旧任务才解析终端 plan 围栏。 */
  const mainProgress = computed<{ done: number; total: number } | null>(() => {
    const run = orchestrator.activeRun;
    if (!queue.active && run && ["pending", "running", "blocked"].includes(run.status) && run.steps.length) {
      return { done: run.steps.filter((step) => step.status === "done").length, total: run.steps.length };
    }
    if (!dev.busy) return null;
    const raw = dev.lines.map((l) => l.text).join("\n");
    const steps = planStepStates(raw);
    if (!steps.length) return null;
    const done = steps.filter((s) => s.status === "done").length;
    return { done, total: steps.length };
  });

  /** 主流水线当前责任人（从 active prompt 的 @ 前缀解析，尽力而为） */
  const activeOwner = computed(() => {
    const t = queue.active;
    if (!t) return null;
    const m = /^@([\w\u4e00-\u9fa5-]+)/.exec(t.prompt.trim());
    return m ? employee.resolve(m[1]) : null;
  });

  /** 协作室进行中的会话（含完成度） */
  const liveCollabs = computed<LiveCollab[]>(() =>
    collab.sessions
      .filter((s) => s.status === "running")
      .map((s) => ({
        id: s.id,
        goal: s.goal,
        status: s.status,
        doneCount: s.tasks.filter(
          (t) => t.status === "done" || t.status === "failed" || t.status === "skipped",
        ).length,
        total: s.tasks.length,
        running: s.tasks.filter((t) => t.status === "running").length,
      })),
  );

  /** 全员工状态灯：TaskRun 真实步骤优先，其次协作室，最后才是旧队列 @ 前缀。 */
  const workers = computed<LiveWorker[]>(() => {
    const run = orchestrator.activeRun;
    const activeCollab = collab.sessions.find((s) => s.status === "running");
    const ownerId = activeOwner.value?.id ?? null;
    const main = mainProgress.value;
    return employee.all.map((e) => {
      const owned = run?.steps.filter((step) => step.owner === e.id) ?? [];
      const structured =
        owned.find((step) => step.status === "running" || step.status === "verifying") ??
        owned.find((step) => step.status === "blocked") ??
        owned.find((step) => step.status === "failed") ??
        owned.find((step) => step.status === "canceled") ??
        (run && ["pending", "running"].includes(run.status)
          ? owned.find((step) => step.status === "ready" || step.status === "pending")
          : undefined) ??
        [...owned].reverse().find((step) => step.status === "done");
      const task = activeCollab?.tasks.find((t) => t.employeeId === e.id);
      let state: LiveWorkerState = "idle";
      let taskTitle: string | undefined;
      let progress: number | undefined;
      if (structured) {
        taskTitle = structured.result?.error ?? `${structured.id} · ${structured.title}`;
        if (structured.status === "running" || structured.status === "verifying") state = "running";
        else if (structured.status === "ready" || structured.status === "pending") state = "queued";
        else if (structured.status === "done") {
          state = "done";
          progress = 1;
        } else if (structured.status === "blocked") state = "blocked";
        else if (structured.status === "canceled") state = "canceled";
        else state = "failed";
      } else if (task?.status === "running") {
        state = "running";
        taskTitle = task.instruction;
      } else if (task?.status === "done") {
        state = "done";
        taskTitle = task.instruction;
        progress = 1;
      } else if (task?.status === "failed") {
        state = "failed";
        taskTitle = task.error ?? task.instruction;
      } else if (task?.status === "queued") {
        state = "queued";
        taskTitle = task.instruction;
      } else if (e.id === ownerId && dev.busy) {
        state = "running";
        taskTitle = queue.active?.prompt;
        if (main) progress = main.done / main.total;
      }
      return {
        id: e.id,
        name: e.name,
        kind: e.kind,
        layer: e.layer ?? "L1",
        dept: e.dept ?? "",
        role: e.role ?? "",
        state,
        taskTitle,
        progress,
      };
    });
  });

  /** 顶部运营指标 */
  const metrics = computed(() => {
    const ws = workers.value;
    return {
      headcount: ws.length,
      busy: ws.filter((w) => w.state === "running").length,
      queued: ws.filter((w) => w.state === "queued").length,
      done: ws.filter((w) => w.state === "done").length,
      failed: ws.filter((w) => w.state === "failed").length,
      idle: ws.filter((w) => w.state === "idle").length,
      queueLen: queue.pending.length,
      openTickets: office.openCount,
    };
  });

  return {
    activeTask,
    pending: computed(() => queue.pending),
    mainProgress,
    liveCollabs,
    workers,
    metrics,
    collabRunning: computed(() => collab.running),
    devBusy: computed(() =>
      dev.busy || ["pending", "running"].includes(orchestrator.activeRun?.status ?? ""),
    ),
    taskRun: computed(() => orchestrator.activeRun),
  };
});
