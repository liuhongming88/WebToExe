// V8.3 融入④：wayfinder 并发任务图状态机（HITL/AFK + claim + fog-of-war + blocker 边）
import { describe, expect, it } from "vitest";
import {
  newTask,
  claim,
  isReady,
  availableFrontier,
  resolve,
  discoveredOnly,
  type TaskNode,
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
