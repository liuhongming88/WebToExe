// V8.3 融入④：wayfinder 并发任务图状态机（HITL/AFK + claim + fog-of-war + blocker 边）
import { describe, expect, it } from "vitest";
import {
  newTask,
  claim,
  isReady,
  availableFrontier,
  resolve,
  discoveredOnly,
  beginVerification,
  buildTaskHandoffs,
  claimTaskStep,
  completeTaskStep,
  createTaskRun,
  recoverInterruptedRun,
  syncReadySteps,
  validateTaskGraph,
  type CreateTaskRunInput,
  type TaskNode,
  type TaskRun,
} from "../src/stores/taskGraph";

function graph(): TaskNode[] {
  return [
    newTask("a", "调研现有鉴权方案", { type: "research", hitlAfk: "AFK" }),
    newTask("b", "确认用哪种登录方式", { type: "grilling", hitlAfk: "HITL", blockers: ["a"] }),
    newTask("c", "实现登录原型", { type: "prototype", hitlAfk: "AFK", blockers: ["b"] }),
    newTask("d", "写个闹钟", { type: "task", hitlAfk: "AFK", visibility: new Set(["alice"]) }),
  ];
}

describe("taskGraph · claim 原子认领", () => {
  it("ready 票认领成功，置 claimed + assignee", () => {
    const r = claim(graph(), "a", "worker-1");
    expect(r.ok).toBe(true);
    expect(r.nodes.find((n) => n.id === "a")?.assignee).toBe("worker-1");
    expect(r.nodes.find((n) => n.id === "a")?.status).toBe("claimed");
  });

  it("并发抢同一张票：第二个 claim 失败（先到先得）", () => {
    const first = claim(graph(), "a", "worker-1");
    const second = claim(first.nodes, "a", "worker-2");
    expect(second.ok).toBe(false);
    expect(second.reason).toMatch(/已被 worker-1 认领/);
    expect(second.nodes.find((n) => n.id === "a")?.assignee).toBe("worker-1");
  });

  it("有未完成依赖的票不可认领", () => {
    const r = claim(graph(), "b", "worker-1");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/未完成依赖/);
  });

  it("原数组不被修改（不可变）", () => {
    const g = graph();
    claim(g, "a", "w");
    expect(g.find((n) => n.id === "a")?.status).toBe("discovered");
  });
});

describe("taskGraph · frontier 与 blocker 解锁", () => {
  it("初始前沿是 a + d（b 被依赖阻塞，c 又被 b 阻塞；d 无依赖就绪）", () => {
    const frontier = availableFrontier(graph());
    expect(frontier.map((n) => n.id)).toEqual(["a", "d"]);
  });

  it("resolve a → b 解锁，但 b 是 HITL，未获人放行仍不进前沿（viewer=bob 排除私票 d）", () => {
    const afterA = resolve(graph(), "a");
    expect(availableFrontier(afterA, "bob").map((n) => n.id)).toEqual([]);
    expect(availableFrontier(afterA, "bob", new Set(["b"])).map((n) => n.id)).toEqual(["b"]);
  });

  it("依次 resolve a→b→c，AFK 票 c 自动进前沿", () => {
    let g = resolve(graph(), "a");
    g = resolve(g, "b");
    expect(availableFrontier(g).map((n) => n.id)).toContain("c");
  });

  it("isReady：claimed / done 的票不再就绪", () => {
    const g = claim(graph(), "a", "w").nodes;
    expect(isReady(g, g.find((n) => n.id === "a")!)).toBe(false);
  });
});

describe("taskGraph · fog-of-war 战争迷雾", () => {
  it("discoveredOnly 只暴露对 viewer 可见的票", () => {
    const g = graph();
    expect(discoveredOnly(g, "alice").map((n) => n.id)).toContain("d");
    expect(discoveredOnly(g, "bob").map((n) => n.id)).not.toContain("d");
    // 公开票对所有人可见
    expect(discoveredOnly(g, "bob").map((n) => n.id)).toContain("a");
  });

  it("availableFrontier 同样尊重可见性", () => {
    // d 是 AFK 且可见性仅 alice，alice 看得到、bob 看不到
    expect(availableFrontier(graph(), "alice").map((n) => n.id)).toContain("d");
    expect(availableFrontier(graph(), "bob").map((n) => n.id)).not.toContain("d");
  });
});

const protocolDrafts: CreateTaskRunInput["tasks"] = [
  { id: "a", title: "调研", goal: "形成方案", acceptance: ["方案可核对"], outputs: ["方案"] },
  { id: "b", title: "实现", goal: "按方案实现", dependsOn: ["a"], inputs: ["方案"] },
  { id: "c", title: "交付", goal: "整理交付", dependsOn: ["b"] },
];

function makeProtocolRun(tasks: CreateTaskRunInput["tasks"] = protocolDrafts): TaskRun {
  return createTaskRun({ id: "run-1", goal: "多步骤交付", sourceText: "先调研再实现", tasks, now: 10 });
}

describe("TaskRun 协议 · 建图与版本状态机", () => {
  it("建图同步 ready，拒绝重复、未知与环依赖，运行数据可 JSON 序列化", () => {
    const run = makeProtocolRun();
    expect(run.steps.map((step) => step.status)).toEqual(["ready", "pending", "pending"]);
    expect(JSON.parse(JSON.stringify(run)).steps).toHaveLength(3);
    expect(() => makeProtocolRun([
      { id: "x", title: "一", goal: "一" },
      { id: "x", title: "二", goal: "二" },
    ])).toThrow(/重复/);
    expect(() => makeProtocolRun([
      { id: "x", title: "一", goal: "一", dependsOn: ["missing"] },
      { id: "y", title: "二", goal: "二" },
    ])).toThrow(/未知依赖/);
    const cyclic = validateTaskGraph([
      { id: "x", dependsOn: ["y"] },
      { id: "y", dependsOn: ["x"] },
    ]);
    expect(cyclic.ok).toBe(false);
    expect(cyclic.errors.join("；")).toMatch(/环依赖/);
  });

  it("claim 使用版本 CAS；冲突不产生部分写入，成功才增加 attempts", () => {
    const original = makeProtocolRun();
    const before = JSON.stringify(original);
    const stale = claimTaskStep(original, "a", "worker", 99, 20);
    expect(stale.ok).toBe(false);
    expect(stale.reason).toBe("version_conflict");
    expect(JSON.stringify(stale.run)).toBe(before);
    expect(JSON.stringify(original)).toBe(before);

    const claimed = claimTaskStep(original, "a", "worker", original.steps[0].version, 20);
    expect(claimed.ok).toBe(true);
    expect(claimed.run.steps[0]).toMatchObject({
      status: "running",
      owner: "worker",
      ownerLocked: true,
      attempts: 1,
    });
    expect(claimed.run.steps[0].lease?.owner).toBe("worker");
    expect(original.steps[0].attempts).toBe(0);
  });

  it("beginVerification → complete 解锁下游，handoff 仅含直接依赖的四个字段", () => {
    const initial = makeProtocolRun();
    const claimed = claimTaskStep(initial, "a", "builder", initial.steps[0].version, 20);
    const runningStep = claimed.run.steps[0];
    const verifying = beginVerification(claimed.run, "a", runningStep.version, { summary: "执行摘要" }, 30);
    expect(verifying.ok).toBe(true);
    expect(verifying.run.steps[0].status).toBe("verifying");

    const delivered = {
      summary: "方案摘要",
      evidence: ["调研记录"],
      artifacts: ["plan.md"],
      downstreamInputs: ["采用方案 A"],
      verifiedBy: "reviewer",
      rawChat: "不得交棒的聊天全文",
    };
    const completed = completeTaskStep(verifying.run, "a", verifying.run.steps[0].version, delivered, 40);
    expect(completed.ok).toBe(true);
    expect(completed.run.steps.map((step) => step.status)).toEqual(["done", "ready", "pending"]);
    expect(completed.run.steps[0].result).not.toHaveProperty("rawChat");
    expect(buildTaskHandoffs(completed.run, "b")).toEqual([{
      summary: "方案摘要",
      evidence: ["调研记录"],
      artifacts: ["plan.md"],
      downstreamInputs: ["采用方案 A"],
    }]);
    expect(buildTaskHandoffs(completed.run, "c")).toEqual([]);
  });

  it("恢复时 running/verifying 都转 interrupted blocked，不自动重放且要求确认", () => {
    let run = makeProtocolRun([
      { id: "a", title: "执行甲", goal: "甲" },
      { id: "b", title: "执行乙", goal: "乙" },
    ]);
    const claimA = claimTaskStep(run, "a", "worker", run.steps[0].version, 20);
    run = claimA.run;
    const claimB = claimTaskStep(run, "b", "worker", run.steps[1].version, 21);
    run = claimB.run;
    run = beginVerification(run, "b", run.steps[1].version, { summary: "待验收" }, 22).run;

    const recovered = recoverInterruptedRun(run, 30);
    expect(recovered.status).toBe("blocked");
    expect(recovered.stopReason).toBe("interrupted");
    expect(recovered.steps.map((step) => step.status)).toEqual(["blocked", "blocked"]);
    expect(recovered.steps.map((step) => step.attempts)).toEqual([1, 1]);
    expect(recovered.steps[0].result?.stopReason).toBe("interrupted");
    expect(recovered.steps[0].result?.ok).toBe(false);
    expect(recovered.steps[0].result?.blockedReason).toMatch(/人工确认/);
    expect(recovered.steps[0].blockedReason).toMatch(/人工确认/);
    expect(syncReadySteps(recovered).steps.map((step) => step.status)).toEqual(["blocked", "blocked"]);
  });
});
