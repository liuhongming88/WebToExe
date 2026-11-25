import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { reactive } from "vue";
import type { TaskRun } from "../src/stores/taskGraph";

const ORCH = vi.hoisted(() => ({ activeRun: null as TaskRun | null }));
const ORCH_STATE = reactive(ORCH);
const EMPLOYEE = vi.hoisted(() => ({
  all: [
    { id: "reviewer_agent", name: "质检部长", kind: "agent", layer: "L1" },
    { id: "executor_agent", name: "项目经理", kind: "agent", layer: "L1" },
  ],
  resolve: vi.fn(() => null),
}));
const QUEUE = vi.hoisted(() => ({ active: null, pending: [] }));
const DEV = vi.hoisted(() => ({ busy: false, lines: [] as Array<{ text: string }> }));
const COLLAB = vi.hoisted(() => ({ sessions: [], running: false }));

vi.mock("../src/stores/orchestrator", () => ({ useOrchestratorStore: () => ORCH_STATE }));
vi.mock("../src/stores/employee", () => ({ useEmployeeStore: () => EMPLOYEE }));
vi.mock("../src/stores/taskQueue", () => ({ useTaskQueueStore: () => QUEUE }));
vi.mock("../src/stores/devmode", () => ({ useDevmodeStore: () => DEV, planStepStates: () => [] }));
vi.mock("../src/stores/teamCollaboration", () => ({ useTeamCollaborationStore: () => COLLAB }));
vi.mock("../src/stores/office", () => ({ useOfficeStore: () => ({ openCount: 0 }) }));

import { useOfficeLiveStore } from "../src/stores/officeLive";
import {
  beginVerification,
  blockTaskStep,
  claimTaskStep,
  completeTaskStep,
  createTaskRun,
} from "../src/stores/taskGraph";

function makeRun(): TaskRun {
  return createTaskRun({
    id: "live-run",
    goal: "分析后生成报告与大屏",
    tasks: [
      { id: "analysis", title: "分析源码", goal: "真实分析", action: "analyze" },
      { id: "report", title: "生成报告", goal: "真实报告", dependsOn: ["analysis"], outputs: ["report.md"] },
      { id: "dashboard", title: "生成大屏", goal: "真实大屏", dependsOn: ["report"], outputs: ["index.html"] },
    ],
    assignments: {
      analysis: { owner: "reviewer_agent", ownerLocked: false },
      report: { owner: "executor_agent", ownerLocked: false },
      dashboard: { owner: "executor_agent", ownerLocked: false },
    },
  });
}

function worker(id: string) {
  return useOfficeLiveStore().workers.find((item) => item.id === id);
}

describe("officeLive · 真实 TaskRun 投影", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    ORCH_STATE.activeRun = null;
    DEV.busy = false;
    DEV.lines = [];
  });

  it("直接反映 ready→running→done、负责人和真实完成度", () => {
    const live = useOfficeLiveStore();
    ORCH_STATE.activeRun = makeRun();
    expect(live.activeTask?.prompt).toBe("分析后生成报告与大屏");
    expect(live.mainProgress).toEqual({ done: 0, total: 3 });
    expect(worker("reviewer_agent")?.state).toBe("queued");
    expect(worker("executor_agent")?.state).toBe("queued");
    expect(live.devBusy).toBe(true);

    const claimed = claimTaskStep(
      ORCH_STATE.activeRun,
      "analysis",
      "reviewer_agent",
      ORCH_STATE.activeRun.steps[0].version,
    );
    expect(claimed.ok).toBe(true);
    ORCH_STATE.activeRun = claimed.run;
    expect(live.taskRun?.steps[0].status).toBe("running");
    expect(worker("reviewer_agent")?.state).toBe("running");
    expect(worker("reviewer_agent")?.taskTitle).toContain("分析源码");

    const verifying = beginVerification(
      ORCH_STATE.activeRun,
      "analysis",
      ORCH_STATE.activeRun.steps[0].version,
      { summary: "真实分析结论", evidence: ["read_file src/main.ts"] },
    );
    const completed = completeTaskStep(
      verifying.run,
      "analysis",
      verifying.run.steps[0].version,
      { summary: "真实分析结论", evidence: ["独立读回"], verifiedBy: "independent-verifier" },
    );
    ORCH_STATE.activeRun = completed.run;
    expect(live.mainProgress).toEqual({ done: 1, total: 3 });
    expect(worker("reviewer_agent")?.state).toBe("done");
    expect(worker("reviewer_agent")?.progress).toBe(1);
    expect(worker("executor_agent")?.state).toBe("queued");
  });

  it("blocked 保留真实原因且不把下游等待步骤伪装成运行中", () => {
    const live = useOfficeLiveStore();
    const initial = makeRun();
    const claimed = claimTaskStep(initial, "analysis", "reviewer_agent", initial.steps[0].version);
    ORCH_STATE.activeRun = blockTaskStep(
      claimed.run,
      "analysis",
      claimed.run.steps[0].version,
      { error: "只读目录不可用", stopReason: "blocked" },
    ).run;

    expect(live.activeTask?.prompt).toBe("分析后生成报告与大屏");
    expect(worker("reviewer_agent")?.state).toBe("blocked");
    expect(worker("reviewer_agent")?.taskTitle).toBe("只读目录不可用");
    expect(worker("executor_agent")?.state).toBe("idle");
    expect(live.mainProgress).toEqual({ done: 0, total: 3 });
    expect(live.devBusy).toBe(false);
  });
});
