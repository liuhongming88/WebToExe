// 模块三 · Plan 更新与推流：验证两个工具循环都能抽取 plan、写日志、进 trace
import { beforeEach, describe, expect, it, vi } from "vitest";

const LOG_PUSH = vi.hoisted(() => vi.fn());

vi.mock("../src/stores/log", () => ({
  useLogStore: () => ({ push: LOG_PUSH }),
}));

const TRACE_EVENT = vi.hoisted(() => vi.fn());
vi.mock("../src/stores/trace", () => ({
  traceEvent: (...args: unknown[]) => TRACE_EVENT(...args),
}));

const FILES: Record<string, string> = {
  "src/main.cpp": ["#include <iostream>", "int main(){return 0;}"].join("\n"),
};

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {
    analyzeProject: async () => ({
      files: Object.entries(FILES).map(([path, code]) => ({ path, bytes: code.length })),
      totalBytes: Object.values(FILES).reduce((a, c) => a + c.length, 0),
    }),
    readProjectFiles: async (_r: string, paths: string[]) => ({
      files: paths.filter((p) => FILES[p] !== undefined).map((p) => ({ path: p, code: FILES[p], bytes: FILES[p].length })),
      truncated: false,
    }),
    syntaxCheck: async () => ({ ok: true, checked: 1, files: [], duration_ms: 1 }),
    writeCode: async (_r: string, code: string) => ({
      entryPath: "src/main.cpp",
      files: [{ path: "src/main.cpp", bytes: code.length }],
      backup: null,
      selfUpdate: false,
      fixes: [],
    }),
    applySearchReplace: async (_r: string, path: string, patchText: string) => {
      const { applyPatchText } = await import("../src/stores/patchProtocol");
      const original = FILES[path] ?? "";
      const res = applyPatchText(original, patchText);
      if (res.ok) FILES[path] = res.newCode;
      return { ok: res.ok, newCode: res.newCode, applied: res.applied, failures: res.failures };
    },
  },
}));

import { runModelToolLoop, type ModelChatFn } from "../src/stores/toolLoop";
import { initialPlan } from "../src/stores/planEvolution";
import { createPinia, setActivePinia } from "pinia";

// isToolAvailable 对 read_self_source / apply_self_patch 调 useDevmodeStore()，
// 需 active pinia（并行线新增 Self-Improving 级别三开关后暴露此依赖；测试基建补上）
setActivePinia(createPinia());

const PLAN_V1 =
  '```plan\n{"version":1,"steps":[{"id":"s1","title":"读源码","status":"doing"},{"id":"s2","title":"打补丁","status":"pending"}]}\n```';
const PLAN_V2 =
  '```plan\n{"version":2,"reason":"补丁已落","steps":[{"id":"s1","title":"读源码","status":"done"},{"id":"s2","title":"打补丁","status":"done"}]}\n```';

beforeEach(() => {
  LOG_PUSH.mockReset();
  TRACE_EVENT.mockReset();
});

describe("runModelToolLoop · Plan 演进", () => {
  function script(turns: Array<{ content?: string; calls?: Array<{ id?: string; name: string; args?: object }> }>): ModelChatFn {
    let i = 0;
    return async () => {
      const t = turns[Math.min(i, turns.length - 1)];
      i++;
      return {
        ok: true,
        content: t.content ?? "",
        tool_calls: (t.calls ?? []).map((c, j) => ({
          id: c.id ?? `c${i}_${j}`,
          name: c.name,
          arguments: JSON.stringify(c.args ?? {}),
        })),
        model: "fake",
      };
    };
  }

  it("system Prompt 默认拼上 PLAN_PROTOCOL_PROMPT", async () => {
    let capturedSystem = "";
    const chat: ModelChatFn = async (msgs) => {
      const sys = (msgs as Array<{ role: string; content: string }>).find((m) => m.role === "system");
      capturedSystem = sys?.content ?? "";
      return { ok: true, content: "final", tool_calls: [], model: "fake" };
    };
    await runModelToolLoop({ system: "BASE", user: "U", root: "/x", language: "cpp", chat });
    expect(capturedSystem).toContain("BASE");
    // 需求完成级：协议标题改为「角色 · 策划者」，仍以「每轮必须遵守」标识协议注入
    expect(capturedSystem).toContain("策划者");
    expect(capturedSystem).toContain("每轮必须遵守");
  });

  it("disablePlanProtocol=true 时不拼 Plan 协议", async () => {
    let capturedSystem = "";
    const chat: ModelChatFn = async (msgs) => {
      const sys = (msgs as Array<{ role: string; content: string }>).find((m) => m.role === "system");
      capturedSystem = sys?.content ?? "";
      return { ok: true, content: "final", tool_calls: [], model: "fake" };
    };
    await runModelToolLoop({ system: "BASE", user: "U", root: "/x", language: "cpp", chat, disablePlanProtocol: true });
    expect(capturedSystem).not.toContain("动态计划");
  });

  it("抽取 plan → 写 log → 记 trace → 结果包含 plan + planHistory", async () => {
    const chat = script([
      { content: `${PLAN_V1}\n准备读源码`, calls: [{ name: "list_dir", args: {} }] },
      { content: `${PLAN_V2}\n已完成`, calls: [{ name: "finish", args: { summary: "OK" } }] },
    ]);
    const r = await runModelToolLoop({
      system: "S",
      user: "U",
      root: "/x",
      language: "cpp",
      chat,
      taskSpecId: "ts_1",
      initialPlan: initialPlan("ts_1", ["读源码", "打补丁"]),
    });
    expect(r.ok).toBe(true);
    expect(r.plan?.version).toBeGreaterThanOrEqual(2);
    expect(r.planHistory.length).toBeGreaterThanOrEqual(2);
    expect(r.planHistory[0].steps[0].title).toBe("读源码");
    // 日志：至少一条 ORCHESTRATOR + 包含 v1→v2
    const orchestrator = LOG_PUSH.mock.calls.filter((c) => c[0] === "ORCHESTRATOR");
    expect(orchestrator.length).toBeGreaterThan(0);
    expect(orchestrator.map((c) => String(c[1])).join("\n")).toMatch(/Plan v\d+ → v\d+/);
    // trace：至少两次 plan
    expect(TRACE_EVENT.mock.calls.filter((c) => c[0] === "plan").length).toBeGreaterThanOrEqual(2);
  });

  it("模型不给 plan 时 tracker 保持 null / 不推流", async () => {
    const chat = script([
      { content: "没有围栏", calls: [{ name: "finish", args: { summary: "OK" } }] },
    ]);
    const r = await runModelToolLoop({ system: "S", user: "U", root: "/x", language: "cpp", chat });
    expect(r.plan).toBeNull();
    expect(r.planHistory).toHaveLength(0);
    expect(LOG_PUSH.mock.calls.filter((c) => c[0] === "ORCHESTRATOR")).toHaveLength(0);
  });

  it("version 倒退由 bumpVersion 修正", async () => {
    // 步骤标记 done：本用例只验证版本回退修正，不应被「计划未完成」门禁推进
    const chat = script([
      { content: '```plan\n{"version":1,"steps":[{"id":"s1","title":"a","status":"done"}]}\n```', calls: [{ name: "finish", args: { summary: "OK" } }] },
    ]);
    const r = await runModelToolLoop({
      system: "S",
      user: "U",
      root: "/x",
      language: "cpp",
      chat,
      initialPlan: { version: 5, taskSpecId: null, steps: [{ id: "s1", title: "seed", status: "doing" }] },
    });
    expect(r.plan!.version).toBe(6);
  });

  it("三步复合任务按计划逐步调用工具并全部收口", async () => {
    const planText = (version: number, statuses: [string, string, string]) =>
      `\`\`\`plan\n${JSON.stringify({
        version,
        steps: ["读源码", "写实现", "复核结果"].map((title, i) => ({ id: `s${i + 1}`, title, status: statuses[i] })),
      })}\n\`\`\``;
    const chat = script([
      { content: planText(2, ["done", "doing", "pending"]), calls: [{ name: "list_dir", args: {} }] },
      { content: planText(3, ["done", "done", "doing"]), calls: [{ name: "write_file", args: { code: "int main(){return 0;}" } }] },
      { content: planText(4, ["done", "done", "done"]), calls: [{ name: "read_file", args: { path: "src/main.cpp" } }] },
      { content: planText(4, ["done", "done", "done"]), calls: [{ name: "finish", args: { summary: "三步均完成" } }] },
    ]);
    const r = await runModelToolLoop({
      system: "S",
      user: "先读源码，再写实现，最后复核结果",
      root: "/x",
      language: "cpp",
      chat,
      initialPlan: initialPlan(null, ["读源码", "写实现", "复核结果"]),
    });
    expect(r.ok).toBe(true);
    expect(r.steps.filter((s) => s.result.ok).map((s) => s.call.name)).toEqual([
      "list_dir",
      "write_file",
      "read_file",
      "finish",
      "finish",
    ]);
    expect(r.plan?.steps.every((s) => s.status === "done")).toBe(true);
  });

  it("计划始终未完成时不得返回成功", async () => {
    const chat = script([{ content: "声称完成", calls: [{ name: "finish", args: { summary: "全部完成" } }] }]);
    const r = await runModelToolLoop({
      system: "S",
      user: "先读源码，再写实现，最后复核结果",
      root: "/x",
      language: "cpp",
      chat,
      initialPlan: initialPlan(null, ["读源码", "写实现", "复核结果"]),
    });
    console.log("UNFINISHED_PLAN_PROBE", JSON.stringify({
      ok: r.ok,
      stopReason: r.stopReason,
      statuses: r.plan?.steps.map((s) => s.status),
      finishCalls: r.steps.filter((s) => s.call.name === "finish").length,
    }));
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("plan_failed");
    expect(r.content).toContain("读源码");

    const direct = await runModelToolLoop({
      system: "S",
      user: "先读源码，再写实现，最后复核结果",
      root: "/x",
      language: "cpp",
      chat: script([{ content: "不调用工具，直接声称完成" }]),
      initialPlan: initialPlan(null, ["读源码", "写实现", "复核结果"]),
    });
    expect(direct.ok).toBe(false);
    expect(direct.stopReason).toBe("plan_failed");
    expect(direct.content).toContain("读源码");
  });

  it("验收项明确 met:false 时不得返回成功", async () => {
    const seed = initialPlan(null, ["实现按月统计", "实现 CSV 导出"]);
    for (const step of seed.steps) step.status = "done";
    seed.acceptance = [{ text: "支持按月统计", met: true }, { text: "支持 CSV 导出", met: false }];
    const chat = script([{ content: "声称完成", calls: [{ name: "finish", args: { summary: "全部完成" } }] }]);
    const r = await runModelToolLoop({ system: "S", user: "U", root: "/x", language: "cpp", chat, initialPlan: seed });
    console.log("UNMET_ACCEPTANCE_PROBE", JSON.stringify({
      ok: r.ok,
      stopReason: r.stopReason,
      acceptance: r.plan?.acceptance,
      finishCalls: r.steps.filter((s) => s.call.name === "finish").length,
    }));
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("plan_failed");
    expect(r.content).toContain("支持 CSV 导出");

    const directSeed = initialPlan(null, ["实现按月统计", "实现 CSV 导出"]);
    for (const step of directSeed.steps) step.status = "done";
    directSeed.acceptance = [{ text: "支持按月统计", met: true }, { text: "支持 CSV 导出", met: false }];
    const direct = await runModelToolLoop({
      system: "S",
      user: "U",
      root: "/x",
      language: "cpp",
      chat: script([{ content: "不调用工具，直接声称完成" }]),
      initialPlan: directSeed,
    });
    expect(direct.ok).toBe(false);
    expect(direct.stopReason).toBe("plan_failed");
    expect(direct.content).toContain("支持 CSV 导出");
  });

  it("存在 blocked 步骤时不得把计划视为成功收口", async () => {
    const seed = initialPlan(null, ["读源码", "写实现"]);
    seed.steps[0].status = "done";
    seed.steps[1].status = "blocked";
    const chat = script([{ content: "声称完成", calls: [{ name: "finish", args: { summary: "全部完成" } }] }]);
    const r = await runModelToolLoop({ system: "S", user: "U", root: "/x", language: "cpp", chat, initialPlan: seed });
    console.log("BLOCKED_PLAN_PROBE", JSON.stringify({ ok: r.ok, stopReason: r.stopReason, statuses: r.plan?.steps.map((s) => s.status) }));
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("plan_failed");
    expect(r.content).toContain("写实现");

    const directSeed = initialPlan(null, ["读源码", "写实现"]);
    directSeed.steps[0].status = "done";
    directSeed.steps[1].status = "blocked";
    const direct = await runModelToolLoop({
      system: "S",
      user: "U",
      root: "/x",
      language: "cpp",
      chat: script([{ content: "不调用工具，直接声称完成" }]),
      initialPlan: directSeed,
    });
    expect(direct.ok).toBe(false);
    expect(direct.stopReason).toBe("plan_failed");
    expect(direct.content).toContain("blocked");
  });
});
