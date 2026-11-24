// 虚拟办公室 · 运营驾驶舱的实时聚合层（只读视图模型，不造执行器）。
//
// 数据源：
//   employee           组织名册（L0 总控 / L1 部门 / L2 专家 / L3 工人 / L4 插件）
//   taskQueue          主流水线串行队列（active=正在执行，pending=排队）
//   devmode            主流水线运行态（busy + 终端 plan 围栏进度）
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

export type LiveWorkerState = "running" | "queued" | "done" | "failed" | "idle";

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

  /** 主流水线当前任务（无则 null） */
  const activeTask = computed(() => queue.active);

  /** 主流水线单任务完成度：从终端 plan 围栏解析，解析不到返回 null（不编造） */
  const mainProgress = computed<{ done: number; total: number } | null>(() => {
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

  /** 全员工实时状态灯：协作室节点状态优先，其次主流水线当前责任人 */
  const workers = computed<LiveWorker[]>(() => {
    const activeRun = collab.sessions.find((s) => s.status === "running");
    const ownerId = activeOwner.value?.id ?? null;
    const main = mainProgress.value;
    return employee.all.map((e) => {
      const task = activeRun?.tasks.find((t) => t.employeeId === e.id);
      let state: LiveWorkerState = "idle";
      let taskTitle: string | undefined;
      let progress: number | undefined;
      if (task?.status === "running") {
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
    devBusy: computed(() => dev.busy),
  };
});
