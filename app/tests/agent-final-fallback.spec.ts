// @vitest-environment jsdom
// 专业/儿童/开发者三模式最终兜底的通道选择契约：
//   - 专业模式：网页 AI 失败 → 再走 API/内置免费池第二通道（force）
//   - 儿童模式：网页 AI 失败 → 不再重复 API（KidHome 已先试过）
//   - 开发者模式：直接走 API 兜底，不走网页 AI
//   - 防重入：finalFallbackBusy 时立即返回 false
import { describe, expect, it, vi, beforeEach } from "vitest";
import { setActivePinia, createPinia } from "pinia";

const ENABLED = vi.hoisted(() => ({ dev: false, kid: false }));
const LOG_PUSH = vi.hoisted(() => vi.fn());

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {
    generateViaApi: vi.fn(async () => ({ ok: true, code: "code", model: "free-pool", note: "" })),
  },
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
}));

vi.mock("../src/stores/log", () => ({ useLogStore: () => ({ push: LOG_PUSH }) }));
vi.mock("../src/stores/devmode", () => ({ useDevmodeStore: () => ({ enabled: ENABLED.dev }) }));
vi.mock("../src/stores/kidmode", () => ({ useKidmodeStore: () => ({ enabled: ENABLED.kid }) }));
vi.mock("../src/stores/webchat", () => ({ useWebchatStore: () => ({ currentSite: null }) }));
vi.mock("../src/stores/skills", () => ({ useSkillsStore: () => ({ language: "html" }) }));

import { useAgentStore } from "../src/stores/agent";

describe("agent.finalFallback · 三模式通道选择", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    ENABLED.dev = false;
    ENABLED.kid = false;
    LOG_PUSH.mockClear();
  });

  it("专业模式：网页 AI 兜底失败后再走 API/内置免费池第二通道", async () => {
    const agent = useAgentStore();
    const routeAndSend = vi.spyOn(agent, "routeAndSend").mockResolvedValue(false);
    const fallbackToApi = vi.spyOn(agent, "fallbackToApi").mockResolvedValue(true);
    const ok = await agent.finalFallback("写个贪吃蛇", "网页站点全挂", { force: true });
    expect(ok).toBe(true);
    expect(routeAndSend).toHaveBeenCalledTimes(1);
    expect(fallbackToApi).toHaveBeenCalledTimes(1);
    expect(fallbackToApi).toHaveBeenCalledWith("写个贪吃蛇", expect.stringContaining("网页 AI 兜底失败"), {
      force: true,
      language: undefined,
    });
  });

  it("专业模式：网页 AI 兜底成功就不烧第二通道", async () => {
    const agent = useAgentStore();
    const routeAndSend = vi.spyOn(agent, "routeAndSend").mockResolvedValue(true);
    const fallbackToApi = vi.spyOn(agent, "fallbackToApi").mockResolvedValue(true);
    const ok = await agent.finalFallback("写个贪吃蛇", "网页站点全挂", { force: true });
    expect(ok).toBe(true);
    expect(routeAndSend).toHaveBeenCalledTimes(1);
    expect(fallbackToApi).not.toHaveBeenCalled();
  });

  it("儿童模式：网页 AI 兜底失败后不再重复 API（KidHome 已先试过）", async () => {
    ENABLED.kid = true;
    const agent = useAgentStore();
    vi.spyOn(agent, "routeAndSend").mockResolvedValue(false);
    const fallbackToApi = vi.spyOn(agent, "fallbackToApi").mockResolvedValue(true);
    const ok = await agent.finalFallback("写个贪吃蛇", "网页站点全挂", { force: true });
    expect(ok).toBe(false);
    expect(fallbackToApi).not.toHaveBeenCalled();
  });

  it("开发者模式：直接走 API 兜底，不走网页 AI", async () => {
    ENABLED.dev = true;
    const agent = useAgentStore();
    const routeAndSend = vi.spyOn(agent, "routeAndSend").mockResolvedValue(true);
    const fallbackToApi = vi.spyOn(agent, "fallbackToApi").mockResolvedValue(true);
    const ok = await agent.finalFallback("写个贪吃蛇", "路由失败", { force: true });
    expect(ok).toBe(true);
    expect(routeAndSend).not.toHaveBeenCalled();
    expect(fallbackToApi).toHaveBeenCalledTimes(1);
  });

  it("防重入：finalFallbackBusy 时立即返回 false，不调任何通道", async () => {
    const agent = useAgentStore();
    agent.finalFallbackBusy = true;
    const routeAndSend = vi.spyOn(agent, "routeAndSend").mockResolvedValue(true);
    const fallbackToApi = vi.spyOn(agent, "fallbackToApi").mockResolvedValue(true);
    const ok = await agent.finalFallback("写个贪吃蛇", "重入", { force: true });
    expect(ok).toBe(false);
    expect(routeAndSend).not.toHaveBeenCalled();
    expect(fallbackToApi).not.toHaveBeenCalled();
  });
});
