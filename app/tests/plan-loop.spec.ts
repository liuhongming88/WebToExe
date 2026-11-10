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

import { runModelToolLoop, runTextToolLoop, type ModelChatFn, type TextChatFn } from "../src/stores/toolLoop";
import { initialPlan } from "../src/stores/planEvolution";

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
    expect(capturedSystem).toContain("动态计划");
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
    const chat = script([
      { content: '```plan\n{"version":1,"steps":[{"id":"s1","title":"a","status":"doing"}]}\n```', calls: [{ name: "finish", args: { summary: "OK" } }] },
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
});

describe("runTextToolLoop · Plan 演进", () => {
  function script(replies: string[]): TextChatFn {
    let i = 0;
    return async () => replies[Math.min(i++, replies.length - 1)];
  }

  it("system Prompt 同时含工具协议 + 计划协议", async () => {
    let capturedSystem = "";
    const chat: TextChatFn = async (msgs) => {
      capturedSystem = msgs.find((m) => m.role === "system")?.content ?? "";
      return "final code";
    };
    await runTextToolLoop({ system: "BASE", user: "U", root: "/x", language: "cpp", chat });
    expect(capturedSystem).toContain("工具协议");
    expect(capturedSystem).toContain("动态计划");
  });

  it("每轮观察后模型给的 plan 都被抽取并推流", async () => {
    const chat = script([
      `${PLAN_V1}\n\`\`\`tool\n{"tool":"list_dir","args":{}}\n\`\`\``,
      `${PLAN_V2}\n\`\`\`tool\n{"tool":"finish","args":{"summary":"完事"}}\n\`\`\``,
    ]);
    const r = await runTextToolLoop({
      system: "S",
      user: "U",
      root: "/x",
      language: "cpp",
      chat,
      taskSpecId: "ts_x",
      initialPlan: initialPlan("ts_x", ["读源码", "打补丁"]),
    });
    expect(r.stopReason).toBe("finish");
    expect(r.plan?.steps.every((s) => s.status === "done")).toBe(true);
    expect(r.planHistory.length).toBeGreaterThanOrEqual(2);
    const pushLines = LOG_PUSH.mock.calls.filter((c) => c[0] === "ORCHESTRATOR").map((c) => String(c[1]));
    expect(pushLines.some((l) => l.includes("Plan v1"))).toBe(true);
  });

  it("disablePlanProtocol=true 时 system 不含动态计划段", async () => {
    let capturedSystem = "";
    const chat: TextChatFn = async (msgs) => {
      capturedSystem = msgs.find((m) => m.role === "system")?.content ?? "";
      return "code";
    };
    await runTextToolLoop({ system: "S", user: "U", root: "/x", language: "cpp", chat, disablePlanProtocol: true });
    expect(capturedSystem).not.toContain("动态计划");
  });

  it("plan 更新失败时主循环不受影响（tracker 内部 try/catch）", async () => {
    LOG_PUSH.mockImplementation(() => {
      throw new Error("log boom");
    });
    const chat = script([`${PLAN_V1}\n\`\`\`tool\n{"tool":"finish","args":{"summary":"ok"}}\n\`\`\``]);
    const r = await runTextToolLoop({ system: "S", user: "U", root: "/x", language: "cpp", chat });
    expect(r.stopReason).toBe("finish");
    expect(r.ok).toBe(true);
  });
});
