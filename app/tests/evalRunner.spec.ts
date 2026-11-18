// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useEvalRunnerStore } from "../src/stores/evalRunner";
import { EVAL_TASKS } from "../src/utils/evalTaskset";
import type { RunEvidence } from "../src/utils/evalScorer";

const task = EVAL_TASKS.find((t) => t.id === "console-hello-cpp")!;

function evidence(ok: boolean): RunEvidence {
  return {
    userNeed: task.prompt,
    contract: undefined as unknown as RunEvidence["contract"],
    artifacts: ok
      ? { files: [{ path: "main.cpp", size: 900, content: "// 贪吃蛇 方向键可控\nint main(){return 0;}" }], compiled: true, runOk: true }
      : { files: [{ path: "main.cpp", size: 0 }], compiled: false, runOk: false },
    steps: ok ? 3 : 9,
    maxSteps: 8,
  };
}

beforeEach(() => {
  setActivePinia(createPinia());
  localStorage.clear();
});

describe("evalRunner · A/B 执行器", () => {
  it("串行跑完整考卷：每条任务 × 每个 variant 一条记录", async () => {
    const s = useEvalRunnerStore();
    const r = await s.runSuite({
      tasks: [task],
      runTask: async (_t, v) => evidence(v === "baseline"),
    });
    expect(r.ran).toBe(2);
    expect(r.records).toHaveLength(2);
    expect(r.records.map((x) => x.variant)).toEqual(["baseline", "evolved"]);
    expect(r.compare?.verdict).toBe("worse");
    expect(r.compare?.alarm).toBe(true);
  });

  it("跑的过程中拒绝重入（串行保护）", async () => {
    const s = useEvalRunnerStore();
    let release: () => void = () => {};
    const gate = new Promise<void>((res) => (release = res));
    const first = s.runSuite({
      tasks: [task],
      runTask: async () => {
        await gate;
        return evidence(true);
      },
    });
    const second = await s.runSuite({ tasks: [task], runTask: async () => evidence(true) });
    expect(second.ran).toBe(0); // 被拒，不并发打网关
    release();
    const r1 = await first;
    expect(r1.ran).toBe(2);
  });

  it("执行抛异常记 null 分，不中断整卷", async () => {
    const s = useEvalRunnerStore();
    const r = await s.runSuite({
      tasks: [task],
      variants: ["baseline"],
      runTask: async () => {
        throw new Error("网关 401");
      },
    });
    expect(r.ran).toBe(1);
    expect(r.records[0].score).toBeNull();
    expect(r.records[0].summary).toContain("401");
  });

  it("只比同一份考卷：换 hash 的记录不混比", async () => {
    const s = useEvalRunnerStore();
    // 注入一条旧 hash 的 baseline
    s.records.push({
      taskId: task.id,
      variant: "baseline",
      score: 95,
      verdict: "pass",
      hash: "old-hash",
      at: Date.now() - 1000,
      summary: "旧卷",
    });
    await s.runSuite({ tasks: [task], variants: ["evolved"], runTask: async () => evidence(true) });
    const cmp = s.compare();
    expect(cmp).toBeNull(); // 当前卷没有 baseline，不与旧卷混比
  });

  it("两边都无证据不告警", async () => {
    const s = useEvalRunnerStore();
    await s.runSuite({
      tasks: [task],
      runTask: async () => ({ userNeed: "", contract: undefined as unknown as RunEvidence["contract"], artifacts: { files: [] } }),
    });
    const cmp = s.compare();
    // 产物 0 分是有效证据，所以这里仍会有分；断言不因空结果误报「回归」即可
    expect(cmp?.alarm).toBeFalsy();
  });

  it("记录持久化到 localStorage 并可清空", async () => {
    const s = useEvalRunnerStore();
    await s.runSuite({ tasks: [task], variants: ["baseline"], runTask: async () => evidence(true) });
    expect(localStorage.getItem("__wte_eval_ab")).toBeTruthy();
    s.reset();
    expect(s.records).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem("__wte_eval_ab") || "[]")).toEqual([]);
  });

  it("covered 只在当前 hash 内计数", async () => {
    const s = useEvalRunnerStore();
    await s.runSuite({ tasks: [task], runTask: async () => evidence(true) });
    expect(s.covered).toEqual({ baseline: 1, evolved: 1 });
  });
});
