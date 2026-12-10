// 自主研究通道（V8.3）：平台自己取证 → 自己出结论 / 取证失败如实报缺口
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

// import 多个 store 较慢，277 文件并行下可能超默认 5s（2026-12-10）——仅本文件放宽
vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => {
  setActivePinia(createPinia());
});

afterEach(async () => {
  // 恢复真实 IO，避免模块级注入污染其它 spec
  const { setResearchIo } = await import("../src/stores/researchLane");
  setResearchIo({ fetch: null, chat: null, search: null });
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

describe("researchLane · 主动嗅觉 · 市场侦察（扩展中心技能分页源）", () => {
  it("走技能分页搜索 → 主脑出市场简报（竞品来自 SkillRepo）", async () => {
    const { useResearchLaneStore, setResearchIo } = await import("../src/stores/researchLane");
    const { useChatStore } = await import("../src/stores/chat");
    const searchMock = vi.fn(async () => ({
      items: [
        { source: "github", owner: "a", repo: "pet-care", name: "pet-care", description: "宠物上门护理预约", stars: 120, updatedAt: "2026-01-01", htmlUrl: "https://github.com/a/pet-care", defaultBranch: "main" },
        { source: "gitee", owner: "b", repo: "pet-clinic", name: "pet-clinic", description: "宠物在线问诊小程序", stars: 88, updatedAt: "2026-01-02", htmlUrl: "https://gitee.com/b/pet-clinic", defaultBranch: "" },
      ],
      page: 1,
      perPage: 5,
      hasMore: false,
      total: 2,
    }));
    const chatMock = vi.fn(async () => ({
      ok: true,
      content: '{"subject":"pet-care","competitors":[{"name":"pet-care","highlight":"上门护理","url":"https://github.com/a/pet-care"}],"opportunity":"上门护理空白","mvp_scope":"做预约小程序","risks":"监管","verified":["https://github.com/a/pet-care"]}',
    }));
    setResearchIo({ search: searchMock, chat: chatMock });

    const store = useResearchLaneStore();
    const handled = await store.runMarket("做个宠物护理方向，有没有市场？");

    expect(handled).toBe(true);
    expect(store.concluded).toBe(true);
    expect(store.evidence.length).toBe(2); // 两个 SkillRepo 的 description 都入证据
    expect(searchMock).toHaveBeenCalledWith(expect.stringContaining("宠物护理"), 1, 5);
    const bubbles = useChatStore().bubbles;
    const ai = bubbles.filter((b) => b.role === "ai").pop();
    expect(ai?.text).toContain("pet-care");
    expect(ai?.text).toContain("上门护理空白");
    expect(ai?.text).toContain("做预约小程序");
  });

  it("技能分页无命中 → 诚实报缺口（不编结论、不调主脑）", async () => {
    const { useResearchLaneStore, setResearchIo } = await import("../src/stores/researchLane");
    const { useChatStore } = await import("../src/stores/chat");
    const chatMock = vi.fn(async () => ({ ok: true, content: "不该被调用" }));
    setResearchIo({
      search: async () => ({ items: [], page: 1, perPage: 5, hasMore: false, total: 0 }),
      chat: chatMock,
    });

    const store = useResearchLaneStore();
    const handled = await store.runMarket("做宠物护理有没有前景");

    expect(handled).toBe(true);
    expect(store.concluded).toBe(false);
    expect(chatMock).not.toHaveBeenCalled();
    const last = useChatStore().bubbles.filter((b) => b.role === "ai").pop();
    expect(last?.text).toContain("市场侦察未果");
    expect(last?.text).toContain("代表产品/网站");
  });
});
