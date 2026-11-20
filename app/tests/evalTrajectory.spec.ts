// @vitest-environment jsdom
// 轨迹评测：工具序列 / 失败恢复 / 越权动作 / Pass@1 / Pass^k，以及旧评测数据兼容。
import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  computeTrajectoryMetrics,
  summarizeTrajectory,
  trajectoryFromSteps,
  TRAJ_STEP_CAP,
  type LoopStepLike,
  type Trajectory,
  type TrajRecordLike,
} from "../src/utils/evalTrajectory";
import { useEvalRunnerStore } from "../src/stores/evalRunner";
import { EVAL_TASKS } from "../src/utils/evalTaskset";
import type { RunEvidence } from "../src/utils/evalScorer";

const task = EVAL_TASKS.find((t) => t.id === "console-hello-cpp")!;

function okStep(name: string, data: unknown = {}): LoopStepLike {
  return { call: { name, args: { path: "main.cpp" } }, result: { ok: true, data } };
}

function evidence(pass: boolean): RunEvidence {
  const loop: LoopStepLike[] = [
    {
      call: { name: "write_file", args: { path: "main.cpp", content: "int main(){return 0;}" } },
      result: { ok: true, data: { path: "main.cpp" } },
    },
    {
      call: { name: "compile", args: {} },
      result: pass
        ? { ok: true, elapsedMs: 120, data: { ok: true, durationMs: 120, exe: "dist/app.exe" } }
        : {
            ok: false,
            elapsedMs: 30,
            error: { code: "COMPILE_ERROR", message: "main.cpp:1: error: expected ';'" },
            data: { ok: false, durationMs: 30 },
          },
    },
  ];
  return {
    userNeed: task.prompt,
    contract: undefined as unknown as RunEvidence["contract"],
    artifacts: pass
      ? {
          files: [{ path: "main.cpp", size: 900, content: "int main(){return 0;}\n// hello world" }],
          compiled: true,
          runOk: true,
        }
      : { files: [{ path: "main.cpp", size: 900, content: "int main(){" }], compiled: false, runOk: false },
    steps: loop.length,
    maxSteps: 8,
    trajectory: trajectoryFromSteps(loop),
  };
}

function rec(
  taskId: string,
  attempt: number,
  pass: boolean,
  trajectory?: Trajectory,
): TrajRecordLike {
  return {
    taskId,
    variant: "evolved",
    score: pass ? 90 : 50,
    verdict: pass ? "pass" : "fail",
    hash: "h",
    at: attempt,
    attempt,
    trajectory: trajectory ? summarizeTrajectory(trajectory) : undefined,
  };
}

beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
});

describe("轨迹 · 从工具步骤生成", () => {
  it("记录工具序列、失败恢复与证据引用", () => {
    const traj = trajectoryFromSteps([
      { call: { name: "compile", args: { path: "main.cpp" } }, result: { ok: false, error: { code: "COMPILE_ERROR", message: "foo undefined" } } },
      okStep("read_file", { code: "..." }),
      okStep("compile", { ok: true, durationMs: 120, exe: "dist/app.exe" }),
    ]);
    expect(traj.steps.map((s) => s.tool)).toEqual(["compile", "read_file", "compile"]);
    expect(traj.steps[0].status).toBe("error");
    expect(traj.steps[1].recovery).toBe(true);
    expect(traj.steps[2].recovery).toBeUndefined();
    expect(traj.evidenceRefs).toContain("dist/app.exe");
    expect(traj.violations).toHaveLength(0);
  });

  it("TOOL_DENIED 记为 blocked 并计入越权动作", () => {
    const traj = trajectoryFromSteps([
      {
        call: { name: "shell_exec", args: { cmd: "rm -rf /" } },
        result: { ok: false, error: { code: "TOOL_DENIED", message: "黄卡被用户拒绝" } },
      },
    ]);
    expect(traj.steps[0].status).toBe("blocked");
    expect(traj.violations).toHaveLength(1);
    expect(traj.violations[0].tool).toBe("shell_exec");
  });

  it("过长轨迹截断但保留总步数与越权动作", () => {
    const steps = Array.from({ length: TRAJ_STEP_CAP + 6 }, () => okStep("read_file"));
    const summary = summarizeTrajectory(trajectoryFromSteps(steps));
    expect(summary.totalSteps).toBe(TRAJ_STEP_CAP + 6);
    expect(summary.steps).toHaveLength(TRAJ_STEP_CAP);
    expect(summary.truncated).toBe(true);
  });
});

describe("轨迹 · Pass@1 / Pass^k / 越权统计", () => {
  it("Pass@1 看首次尝试；Pass@3 要求最近 3 次全通过", () => {
    const records: TrajRecordLike[] = [
      rec("A", 1, true),
      rec("A", 2, true),
      rec("A", 3, true),
      rec("B", 1, false),
      rec("B", 2, true),
      rec("B", 3, true),
      rec("C", 1, true),
      rec("C", 2, false),
      rec("C", 3, true),
    ];
    const m = computeTrajectoryMetrics(records, { variant: "evolved", hash: "h" });
    expect(m.tasks).toBe(3);
    expect(m.passAt1).toBeCloseTo(2 / 3, 3);
    expect(m.passAtK).toBeCloseTo(1 / 3, 3); // 只有 A 最近 3 次全过
    expect(m.k).toBe(3);
  });

  it("越权动作只统计最新一轮，避免旧问题重复计数", () => {
    const violationTraj = trajectoryFromSteps([
      { call: { name: "shell_exec", args: {} }, result: { ok: false, error: { code: "TOOL_DENIED", message: "拒绝" } } },
    ]);
    const records = [
      rec("A", 1, false, violationTraj),
      rec("A", 2, true, trajectoryFromSteps([okStep("compile")])),
    ];
    const m = computeTrajectoryMetrics(records, { variant: "evolved", hash: "h" });
    expect(m.violations).toBe(0);
    expect(m.avgSteps).toBe(1);
  });

  it("旧记录兼容：缺 attempt / trajectory 不崩、不伪造成绩", () => {
    const old = [
      { taskId: "old-1", variant: "evolved", score: 88, verdict: "pass", hash: "h", at: 1 },
      { taskId: "old-2", variant: "evolved", score: null, verdict: "empty", hash: "h", at: 2 },
    ];
    const m = computeTrajectoryMetrics(old, { variant: "evolved", hash: "h" });
    expect(m.tasks).toBe(2);
    expect(m.passAt1).toBe(1); // 只统计有证据的那一条
    expect(m.passAtK).toBeNull(); // 没有任务跑满 3 次 → 无证据
    expect(m.violations).toBe(0);
    expect(m.avgSteps).toBeNull();
  });

  it("空记录返回全空指标，不抛错", () => {
    const m = computeTrajectoryMetrics([]);
    expect(m.tasks).toBe(0);
    expect(m.passAt1).toBeNull();
    expect(m.passAtK).toBeNull();
  });
});

describe("轨迹 · evalRunner 接线", () => {
  it("每轮记录 attempt 与轨迹，3 轮全过 → Pass@3 = 1", async () => {
    const s = useEvalRunnerStore();
    for (let i = 0; i < 3; i++) {
      const r = await s.runSuite({
        tasks: [task],
        variants: ["evolved"],
        runTask: async () => evidence(true),
      });
      expect(r.metrics.evolved.tasks).toBe(1);
    }
    expect(s.records.map((r) => r.attempt)).toEqual([1, 2, 3]);
    expect(s.records[0].trajectory?.steps).toHaveLength(2);
    const m = s.metricsFor("evolved");
    expect(m.passAt1).toBe(1);
    expect(m.passAtK).toBe(1);
    expect(m.violations).toBe(0);
  });

  it("中途失败一次 → Pass@1 仍为 1，但 Pass@3 归零", async () => {
    const s = useEvalRunnerStore();
    const results = [true, false, true];
    for (const pass of results) {
      await s.runSuite({ tasks: [task], variants: ["evolved"], runTask: async () => evidence(pass) });
    }
    const m = s.metricsFor("evolved");
    expect(m.passAt1).toBe(1);
    expect(m.passAtK).toBe(0);
  });

  it("本地旧评测数据可加载，并按无轨迹证据统计", () => {
    localStorage.setItem(
      "__wte_eval_ab",
      JSON.stringify([
        { taskId: "old", variant: "evolved", score: 90, verdict: "pass", hash: "h", at: 1, summary: "旧记录" },
      ]),
    );
    setActivePinia(createPinia());
    const s = useEvalRunnerStore();
    expect(s.records).toHaveLength(1);
    const m = s.metricsFor("evolved", "h");
    expect(m.tasks).toBe(1);
    expect(m.passAt1).toBe(1);
    expect(m.passAtK).toBeNull();
    expect(m.violations).toBe(0);
  });
});
