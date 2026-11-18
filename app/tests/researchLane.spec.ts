// 自主研究通道（V8.3）：平台自己取证 → 自己出结论 / 取证失败如实报缺口
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

beforeEach(() => {
  setActivePinia(createPinia());
});

afterEach(async () => {
  // 恢复真实 IO，避免模块级注入污染其它 spec
  const { setResearchIo } = await import("../src/stores/researchLane");
  setResearchIo({ fetch: null, chat: null });
});

describe("researchLane · 取证与结论", () => {
  it("拿到 URL 证据后出结论，并把证据清单落在气泡里", async () => {
    const { useResearchLaneStore, setResearchIo } = await import("../src/stores/researchLane");
    const { useChatStore } = await import("../src/stores/chat");
    const fetchMock = vi.fn(async () => ({
      ok: true,
      text: [
        "# oc-ferry",
        "export OPENAI_BASE_URL=https://api.example.com/v1",
        "API KEY 可用 --api-key 覆盖",
        "MODEL_NAME 可通过 config.yaml 覆盖",
      ].join("\n"),
    }));
    const chatMock = vi.fn(async () => ({ ok: true, content: "结论：三点全部可配，改 config.yaml 两处即可。" }));
    setResearchIo({ fetch: fetchMock, chat: chatMock });

    const store = useResearchLaneStore();
    const handled = await store.run("看一下 https://github.com/demo/oc-ferry 这个项目能不能接入免费池、要改哪几行");

    expect(handled).toBe(true);
    expect(store.concluded).toBe(true);
    expect(store.evidence.length).toBeGreaterThan(0);
    expect(chatMock).toHaveBeenCalledTimes(1);
    const bubbles = useChatStore().bubbles;
    expect(bubbles.some((b) => b.role === "ai" && b.text.includes("结论：三点全部可配"))).toBe(true);
    expect(bubbles.some((b) => b.text.includes("已取证"))).toBe(true);
  });

  it("LLM 不可用时退回证据骨架（绝不空手、也不编造）", async () => {
    const { useResearchLaneStore, setResearchIo } = await import("../src/stores/researchLane");
    const { useChatStore } = await import("../src/stores/chat");
    setResearchIo({
      fetch: async () => ({ ok: true, text: "base_url 可配置\nmodel 可配置" }),
      chat: async () => ({ ok: false, content: "" }),
    });
    const store = useResearchLaneStore();
    await store.run("评估 https://github.com/demo/x 能不能接入");
    const last = useChatStore().bubbles.filter((b) => b.role === "ai").pop();
    expect(last?.text).toContain("待从证据确认");
  });

  it("全部取证失败 → 诚实报缺口（含失败原因与最小补充项）", async () => {
    const { useResearchLaneStore, setResearchIo } = await import("../src/stores/researchLane");
    const { useChatStore } = await import("../src/stores/chat");
    setResearchIo({
      fetch: async () => ({ ok: false, text: "", error: "404 not found" }),
      chat: async () => ({ ok: true, content: "不该被调用" }),
    });
    const store = useResearchLaneStore();
    await store.run("判断 https://github.com/none/none 能不能接、怎么配");
    expect(store.concluded).toBe(false);
    const last = useChatStore().bubbles.filter((b) => b.role === "ai").pop();
    expect(last?.text).toContain("自主取证未果");
    expect(last?.text).toContain("404");
    expect(last?.text).not.toContain("不该被调用");
  });

  it("防重入：运行中重复调用直接返回 true，不并发抓取", async () => {
    const { useResearchLaneStore, setResearchIo } = await import("../src/stores/researchLane");
    let release: (v: { ok: boolean; text: string }) => void = () => {};
    const slow = new Promise<{ ok: boolean; text: string }>((res) => {
      release = res;
    });
    const fetchMock = vi.fn(() => slow);
    setResearchIo({ fetch: fetchMock, chat: async () => ({ ok: true, content: "ok" }) });
    const store = useResearchLaneStore();
    const first = store.run("评估 https://github.com/a/b 能不能接");
    // 等 running 置位
    await Promise.resolve();
    const second = await store.run("评估 https://github.com/c/d 能不能接");
    expect(second).toBe(true);
    release({ ok: true, text: "base_url 可配置" });
    await first;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
