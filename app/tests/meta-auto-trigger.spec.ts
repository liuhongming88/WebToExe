// @vitest-environment jsdom
// 元命令自动触发的闸门契约：
//   - find-skill：clarifyGate 打开技能发现弹窗（带关键词）并返回 null（放弃本轮写码）
//   - grill-me：无视模式/置信度，强制进入澄清卡（clarifyPending=true）
import { describe, expect, it, vi, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const LOG_PUSH = vi.hoisted(() => vi.fn());
const DEV = vi.hoisted(() => ({ enabled: false }));
const DISCOVER = vi.hoisted(() => ({ open: false, pendingQuery: "", openWithQuery: vi.fn((k: string) => { DISCOVER.pendingQuery = k; DISCOVER.open = true; }) }));

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {},
}));
vi.mock("../src/api/events", () => ({
  onWebAiCode: async () => () => {},
  onWebAiManualCode: async () => () => {},
  onWebAiPartial: async () => () => {},
  onWebAiRealEnter: async () => () => {},
  onWebAiRealPaste: async () => () => {},
  onWebAiReject: async () => () => {},
  onWebAiReply: async () => () => {},
  onWebAiStatus: async () => () => {},
  onWebAiUserPrompt: async () => () => {},
  onWebAiUserSubmit: async () => () => {},
  onAskUser: async () => () => {},
  onBuildDone: async () => () => {},
  onBuildLog: async () => () => {},
  onBuildProgress: async () => () => {},
}));
vi.mock("../src/stores/log", () => ({ useLogStore: () => ({ push: LOG_PUSH }) }));
vi.mock("../src/stores/devmode", () => ({ useDevmodeStore: () => ({ enabled: DEV.enabled }) }));
vi.mock("../src/stores/discover", () => ({ useDiscoverStore: () => DISCOVER }));
vi.mock("../src/stores/toast", () => ({ useToastStore: () => ({ push: vi.fn() }) }));
vi.mock("../src/stores/project", () => ({ useProjectStore: () => ({ root: "" }) }));
vi.mock("../src/stores/memory", () => ({
  useMemoryStore: () => ({ events: [], projectFacts: () => ({}), appendEvent: vi.fn() }),
}));
vi.mock("../src/stores/requirement", () => ({
  useRequirementStore: () => ({
    intentSlots: [],
    intentDecision: null,
    intentEcho: null,
    analyze: vi.fn(async () => {}),
    setIntentContract: vi.fn(),
  }),
}));

import { useAgentStore } from "../src/stores/agent";

describe("agent.clarifyGate · 元命令自动触发", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    DEV.enabled = false;
    DISCOVER.open = false;
    DISCOVER.pendingQuery = "";
    DISCOVER.openWithQuery.mockClear();
    LOG_PUSH.mockClear();
  });

  it("「帮我找个打地鼠技能」→ 打开技能发现并预填关键词，返回 null", async () => {
    const agent = useAgentStore();
    const result = await agent.clarifyGate("帮我找个打地鼠技能");
    expect(result).toBeNull();
    expect(DISCOVER.openWithQuery).toHaveBeenCalledWith("打地鼠");
    expect(LOG_PUSH).toHaveBeenCalledWith("BRAIN", expect.stringContaining("打地鼠"), "info");
  });

  it("find-skill 在未进技能面板前不弹澄清卡", async () => {
    const agent = useAgentStore();
    await agent.clarifyGate("搜一个二维码插件");
    expect(agent.clarifyPending).toBe(false);
  });

  it("「拷问我」在非开发者模式仍强制进入澄清卡", async () => {
    DEV.enabled = false;
    const agent = useAgentStore();
    // 拷问模式会等待用户回答：这里只断言进入 pending，随后取消释放 Promise
    const gate = agent.clarifyGate("拷问我");
    await vi.waitFor(() => expect(agent.clarifyPending).toBe(true));
    expect(agent.clarifyHint).toContain("拷问模式");
    agent.cancelClarify();
    await gate;
  });
});
