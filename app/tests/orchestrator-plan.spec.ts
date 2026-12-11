// 模块一/三 主链接入：验证 orchestrator.dispatch 播种 Plan v1；
// agent.onBuildFailure 首次编译失败即调 rescueWithTools（toolLoopTried 保护）。
import { beforeEach, describe, expect, it, vi } from "vitest";

const LOG_PUSH = vi.hoisted(() => vi.fn());

vi.mock("../src/stores/log", () => ({
  useLogStore: () => ({ push: LOG_PUSH }),
}));

const TRACE_EVENT = vi.hoisted(() => vi.fn());
vi.mock("../src/stores/trace", () => ({
  traceEvent: (...args: unknown[]) => TRACE_EVENT(...args),
}));

// 让总控看到"需求解析完成 + taskSpec 可用"，触发 Plan v1 播种
vi.mock("../src/stores/requirement", () => ({
  // 总控会做统一意图判定；这里的用例都在「创建」语义下，固定返回 CREATE 即可
  classifyExecutionMode: () => "web",
  classifyUserIntent: () => "CREATE",
  detectUnsupportedLanguage: () => null,
  isPureChatTurn: () => false,
  useRequirementStore: () => ({
    spec: { goal: "做一个 Win32 Hello World", language: "cpp", deps: [], checks: [] },
    taskSpec: {
      id: "TS-a1b2c3",
      goal: "做一个 Win32 Hello World",
      acceptance: ["窗口弹出", "显示 Hello World", "可关闭"],
    },
    analyze: async () => {
      /* no-op，spec 已在 state 中 */
    },
  }),
}));

// devmode 关闭 → 走常规分支（agent.routeAndSend）
vi.mock("../src/stores/devmode", () => ({
  useDevmodeStore: () => ({ enabled: false, generate: vi.fn(), generateWithTools: vi.fn() }),
}));

// agent.routeAndSend 只断言被调用一次；Plan v1 播种要在 dispatch 之前完成
const ROUTE_AND_SEND = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../src/stores/agent", () => ({
  useAgentStore: () => ({
    transientRetries: 0,
    phase: "idle",
    routeAndSend: ROUTE_AND_SEND,
  }),
}));

import { useOrchestratorStore } from "../src/stores/orchestrator";
import { setActivePinia, createPinia } from "pinia";

describe("模块三 主链：orchestrator.dispatch 播种 Plan v1", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    LOG_PUSH.mockReset();
    ROUTE_AND_SEND.mockReset();
  });

  it("TaskSpec 有 acceptance 时按条款拼 Plan v1 步骤", async () => {
    const orch = useOrchestratorStore();
    await orch.dispatch("做一个 Win32 Hello World");
    const planLine = LOG_PUSH.mock.calls.find(
      (c) => typeof c[1] === "string" && (c[1] as string).startsWith("🗺 Plan v1"),
    );
    expect(planLine).toBeTruthy();
    const text = planLine![1] as string;
    // 三条 acceptance 全部转成 step id·title
    expect(text).toContain("TS-a1b2c3");
    expect(text).toContain("窗口弹出");
    expect(text).toContain("显示 Hello World");
    expect(text).toContain("可关闭");
  });

  it("Plan v1 只播一次，不污染后续 trace", async () => {
    const orch = useOrchestratorStore();
    await orch.dispatch("做一个 Win32 Hello World");
    const planLines = LOG_PUSH.mock.calls.filter(
      (c) => typeof c[1] === "string" && (c[1] as string).startsWith("🗺 Plan v1"),
    );
    expect(planLines.length).toBe(1);
  });

  it("开发者模式只做一次 brainOnly 理解并复用结果，不走普通 API 隐藏改写", async () => {
    vi.resetModules();
    const generateWithTools = vi.fn(async () => true);
    const resolveIntent = vi.fn(async () => {});
    const hiddenEnhance = vi.fn(async () => ({
      ok: true,
      content: "这段隐藏改写不应出现在开发者前置链路",
      tool_calls: [],
    }));
    const promptSearch = vi.fn();
    const actionHint = {
      intent_type: "code" as const,
      action: "create",
      target: "hello",
      confidence: 92,
      source: "brain" as const,
    };
    vi.doMock("../src/api/invoke", () => ({
      api: { chatWithTools: hiddenEnhance, promptSearch },
      errMsg: (e: unknown) => String(e),
    }));
    vi.doMock("../src/stores/devmode", () => ({
      useDevmodeStore: () => ({ enabled: true, generate: vi.fn(), generateWithTools }),
    }));
    vi.doMock("../src/stores/requirement", () => ({
      classifyExecutionMode: () => "web",
      classifyUserIntent: () => "CREATE",
      detectUnsupportedLanguage: () => null,
      isPureChatTurn: () => false,
      useRequirementStore: () => ({
        spec: null,
        taskSpec: null,
        intentTasks: [],
        intentAction: null,
        intentDecision: { actionHint },
        analyze: async () => {},
        resolveIntent,
      }),
    }));
    vi.doMock("../src/stores/log", () => ({ useLogStore: () => ({ push: LOG_PUSH }) }));
    const { useOrchestratorStore: orch2 } = await import("../src/stores/orchestrator");
    LOG_PUSH.mockReset();
    await orch2().dispatch("做一个 Win32 Hello World");
    const planLines = LOG_PUSH.mock.calls.filter(
      (c) => typeof c[1] === "string" && (c[1] as string).startsWith("🗺 Plan v1"),
    );
    expect(planLines.length).toBe(0);
    expect(resolveIntent).toHaveBeenCalledWith("做一个 Win32 Hello World", { brainOnly: true });
    expect(generateWithTools).toHaveBeenCalledWith("做一个 Win32 Hello World", { brainHint: actionHint });
    expect(hiddenEnhance).not.toHaveBeenCalled();
    expect(promptSearch).not.toHaveBeenCalled();
  });
});
