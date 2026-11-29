// 三模式统一意图：总控 dispatch 是唯一判定入口。
// 纯聊天回合必须只回话，绝不派发 agent（不写盘、不编译）。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { classifyUserIntent, isChatOnlyIntent, LOCAL_SOURCE_FILE_RE } from "../src/stores/requirement";

const LOG_PUSH = vi.hoisted(() => vi.fn());
vi.mock("../src/stores/log", () => ({ useLogStore: () => ({ push: LOG_PUSH }) }));

const CHAT = vi.hoisted(() =>
  vi.fn(async () => ({ ok: true, content: "我在，有什么可以帮你的？", tool_calls: [], model: "gw" })),
);
vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {
    chatWithTools: CHAT,
    // D6 闲聊回复上屏后清空网页输入框：replyChat finally 调 clearWebInput，
    // 旧 mock 缺它 → TypeError: api.clearWebInput is not a function
    clearWebInput: vi.fn(async () => ({ ok: true, mounted: true })),
  },
}));

// 保留真实的意图分类器，只替换 store
vi.mock("../src/stores/requirement", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/stores/requirement")>();
  return { ...actual, useRequirementStore: () => ({ analyze: vi.fn(), spec: null, taskSpec: null }) };
});

vi.mock("../src/stores/devmode", () => ({
  useDevmodeStore: () => ({ enabled: false, generate: vi.fn(), generateWithTools: vi.fn() }),
}));

const ROUTE_AND_SEND = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../src/stores/agent", () => ({
  useAgentStore: () => ({ transientRetries: 0, phase: "idle", routeAndSend: ROUTE_AND_SEND }),
}));

import { useOrchestratorStore } from "../src/stores/orchestrator";
import { createPinia, setActivePinia } from "pinia";

describe("orchestrator · 三模式统一意图", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    LOG_PUSH.mockReset();
    CHAT.mockClear();
    ROUTE_AND_SEND.mockReset();
  });

  it("寒暄 → 只走对话通道，不派发开发流水线", async () => {
    const orch = useOrchestratorStore();
    await orch.dispatch("你好");
    expect(orch.intent).toBe("CHAT");
    expect(CHAT).toHaveBeenCalledTimes(1);
    expect(ROUTE_AND_SEND).not.toHaveBeenCalled();
    expect(LOG_PUSH.mock.calls.some((c) => String(c[1]).includes("👑 意图判定"))).toBe(true);
    expect(LOG_PUSH.mock.calls.some((c) => String(c[1]).includes("我在，有什么可以帮你的？"))).toBe(true);
  });

  it("身份问 + 续句 → 纯对话（你是谁，能干啥），不进流水线", async () => {
    const orch = useOrchestratorStore();
    await orch.dispatch("你是谁，能干啥");
    expect(CHAT).toHaveBeenCalledTimes(1);
    expect(ROUTE_AND_SEND).not.toHaveBeenCalled();
    // 必须是先判 intent=CHAT 再 replyChat，不能并行输出 Plan v1 / 任务类型
    const msgs = LOG_PUSH.mock.calls.map((c) => String(c[1]));
    const intentIdx = msgs.findIndex((m) => m.includes("👑 意图判定"));
    const chatIdx = msgs.findIndex((m) => m.includes("判定为闲聊"));
    const planIdx = msgs.findIndex((m) => m.includes("Plan v1"));
    expect(intentIdx).toBeGreaterThanOrEqual(0);
    expect(chatIdx).toBeGreaterThan(intentIdx);
    // 绝对不能出现 Plan v1（以前会并行输出，导致四套意图互撕）
    expect(planIdx).toBe(-1);
  });

  it("问候 + 创建动词仍放行流水线（你好 世界 = Hello World）", async () => {
    const orch = useOrchestratorStore();
    await orch.dispatch("你好 世界");
    expect(CHAT).not.toHaveBeenCalled();
    expect(ROUTE_AND_SEND).toHaveBeenCalledTimes(1);
  });

  it("粘贴长段技术文本 → 判定 CHAT 且不触发构建，只回复对话", async () => {
    const orch = useOrchestratorStore();
    await orch.dispatch("工具分级是当前智能体架构的核心议题。".repeat(12));
    expect(orch.intent).toBe("CHAT");
    expect(ROUTE_AND_SEND).not.toHaveBeenCalled();
    expect(CHAT).toHaveBeenCalledTimes(1);
  });

  it("创建类需求 → 进入开发流水线，不走对话回复", async () => {
    const orch = useOrchestratorStore();
    await orch.dispatch("帮我写一个 Hello World");
    expect(orch.intent).toBe("CREATE");
    // 核心契约：创建类需求最终走开发流水线（routeAndSend），绝不落入闲聊对话回复。
    // 提示词优化（LLM 改写）是前置内部步骤，也会经 chatWithTools 调一次模型，但不改变「非闲聊」的结论。
    expect(ROUTE_AND_SEND).toHaveBeenCalledTimes(1);
  });

  it("只打名词的极短输入仍按原流水线处理（不误伤专业模式习惯）", async () => {
    const orch = useOrchestratorStore();
    await orch.dispatch("贪吃蛇");
    expect(CHAT).not.toHaveBeenCalled();
    expect(ROUTE_AND_SEND).toHaveBeenCalledTimes(1);
  });

  it("网关异常时不抛错，日志给出失败原因", async () => {
    CHAT.mockRejectedValueOnce(new Error("gateway down"));
    const orch = useOrchestratorStore();
    await expect(orch.dispatch("你好")).resolves.toBe(true);
    expect(LOG_PUSH.mock.calls.some((c) => String(c[1]).includes("gateway down"))).toBe(true);
    expect(orch.running).toBe(false);
  });
});
