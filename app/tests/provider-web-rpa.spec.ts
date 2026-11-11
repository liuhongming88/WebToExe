// @vitest-environment jsdom
// provider-web-rpa 内置插件：通道决策 + runPlugin 分支（UI 冒烟 · v6.0 网页 RPA 兜底引擎）
import { describe, expect, it, vi, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";

// vi.mock 工厂被提升到文件顶部，顶层变量须用 vi.hoisted 声明
const { callPluginMethodMock } = vi.hoisted(() => ({
  callPluginMethodMock: vi.fn().mockResolvedValue({
    pluginId: "x",
    id: 1,
    ok: true,
    result: { fullText: "api-text" },
  }),
}));

// 前端 Tauri IPC 依赖统一 mock：事件监听空实现
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(null) }));

// mock api 模块：getBrainConfig 可控，callPluginMethod 可断言是否被调用
vi.mock("../src/api/invoke", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/api/invoke")>();
  return {
    ...orig,
    api: {
      ...orig.api,
      getBrainConfig: vi.fn().mockResolvedValue({
        enabled: true,
        engine: "rpa",
        baseUrl: "",
        model: "",
        apiKey: "",
        crossReview: false,
        timeoutMs: 30000,
        apiFallback: { enabled: false },
        debate: { enabled: false, maxRounds: 2 },
        providers: [],
        activeProviderId: "",
      }),
      callPluginMethod: callPluginMethodMock,
    },
  };
});

// webchat store：brainAsk 可注入，mounted 可控
const brainAskMock = vi.fn().mockResolvedValue("网页 RPA 抓取到的回复");
vi.mock("../src/stores/webchat", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/stores/webchat")>();
  return {
    ...orig,
    useWebchatStore: () => ({
      ...orig.useWebchatStore(),
      mounted: true,
      attach: vi.fn().mockResolvedValue(null),
      brainAsk: brainAskMock,
    }),
  };
});

import { usePluginStore, BUILTIN_WEB_RPA_ID } from "../src/stores/pluginStore";

function store() {
  setActivePinia(createPinia());
  return usePluginStore();
}

describe("provider-web-rpa 内置插件 runPlugin 分支", () => {
  beforeEach(() => {
    callPluginMethodMock.mockClear();
  });

  it("provider-web-rpa 走网页 RPA 通道：不调 callPluginMethod，返回抓取文本为 stream", async () => {
    const s = store();
    const r = await s.runPlugin({
      pluginId: BUILTIN_WEB_RPA_ID,
      method: "chatStream",
      params: { messages: [{ role: "user", content: "写一个贪吃蛇" }], stream: true },
      id: 7,
    });
    // 走内置 RPA：不触发 JSON-RPC 子进程
    expect(callPluginMethodMock).not.toHaveBeenCalled();
    // 返回抓取全文作为流式结果
    expect(r.error).toBeNull();
    expect(r.result?.ok).toBe(true);
    expect(r.stream).toBe("网页 RPA 抓取到的回复");
    expect(r.result?.result).toEqual({ fullText: "网页 RPA 抓取到的回复" });
  });

  it("provider-web-rpa 提取 messages[0].content 作为问题", async () => {
    const s = store();
    await s.runPlugin({
      pluginId: BUILTIN_WEB_RPA_ID,
      method: "chatStream",
      params: { messages: [{ role: "user", content: "给我一个时钟程序" }] },
    });
    expect(brainAskMock).toHaveBeenCalledWith("给我一个时钟程序", 30000);
  });

  it("provider-web-rpa 无 messages 时用默认自我介绍", async () => {
    const s = store();
    await s.runPlugin({
      pluginId: BUILTIN_WEB_RPA_ID,
      method: "chatStream",
      params: {},
    });
    expect(brainAskMock).toHaveBeenCalledWith("请简要介绍你自己。", 30000);
  });

  it("普通（非内置）插件仍走 JSON-RPC 子进程通道", async () => {
    const s = store();
    const r = await s.runPlugin({
      pluginId: "provider-other",
      method: "chatStream",
      params: {},
    });
    expect(callPluginMethodMock).toHaveBeenCalledTimes(1);
    expect(r.stream).toBe(""); // 非内置：流式由事件回调填充（此处未触发）
  });
});
