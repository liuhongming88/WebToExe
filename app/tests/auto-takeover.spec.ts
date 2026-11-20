// 专业模式 → 开发者模式自动接管（autoTakeoverToDev）单测：
// 验证「超出网页范围时平台平滑切开发者模式吞代码续跑」，以及额度/重复/已在 dev 等分支。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useAgentStore } from "../src/stores/agent";
import { useDevmodeStore } from "../src/stores/devmode";
import { useUsageStore } from "../src/stores/usage";

const memStorage = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => memStorage.get(k) ?? null,
  setItem: (k: string, v: string) => {
    memStorage.set(k, v);
  },
  removeItem: (k: string) => {
    memStorage.delete(k);
  },
  clear: () => {
    memStorage.clear();
  },
  key: () => null,
  get length() {
    return memStorage.size;
  },
});

describe("autoTakeoverToDev 专业模式→开发者模式自动接管", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    memStorage.clear();
  });

  it("额度可用时：切 dev、吞原需求续跑、用 paused 结束专业模式（不判负）", async () => {
    const store = useAgentStore();
    const dev = useDevmodeStore();
    store.originalRequirement = "编译一个 PDF 工具";
    dev.setEnabled = vi.fn().mockResolvedValue(undefined) as any;
    dev.generate = vi.fn().mockResolvedValue(undefined) as any;
    const stopSpy = vi.spyOn(store, "stop").mockImplementation((() => {}) as any);

    const ok = await store.autoTakeoverToDev("编译反复失败");

    expect(ok).toBe(true);
    expect(dev.setEnabled).toHaveBeenCalledWith(true);
    // 专业模式本轮用 paused 收口：不弹失败通知、不判负
    expect(stopSpy).toHaveBeenCalledWith("paused", expect.stringContaining("自动切换到开发者模式"));
    // 代码已落盘，把原需求交给开发者模式续跑
    expect(dev.generate).toHaveBeenCalledWith("编译一个 PDF 工具", store.lastScoutBrief);
  });

  it("每任务只接管一次：第二次调用直接返回 false，不再重复切/重复生成", async () => {
    const store = useAgentStore();
    const dev = useDevmodeStore();
    store.originalRequirement = "x";
    dev.setEnabled = vi.fn().mockResolvedValue(undefined) as any;
    dev.generate = vi.fn().mockResolvedValue(undefined) as any;
    vi.spyOn(store, "stop").mockImplementation((() => {}) as any);

    const first = await store.autoTakeoverToDev("r1");
    const second = await store.autoTakeoverToDev("r2");

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(store.autoTakenOver).toBe(true);
    expect(dev.generate).toHaveBeenCalledTimes(1);
  });

  it("已在开发者模式：不接管（避免 dev→dev 空转）", async () => {
    const store = useAgentStore();
    const dev = useDevmodeStore();
    dev.enabled = true;
    dev.setEnabled = vi.fn() as any;
    dev.generate = vi.fn() as any;

    const ok = await store.autoTakeoverToDev("x");

    expect(ok).toBe(false);
    expect(dev.setEnabled).not.toHaveBeenCalled();
    expect(dev.generate).not.toHaveBeenCalled();
  });

  it("免费额度用尽且未授权付费：不接管（切过去也跑不动），返回 false 让调用方走失败提示", async () => {
    const store = useAgentStore();
    const dev = useDevmodeStore();
    const usage = useUsageStore();
    usage.bucket.requests = 1000; // 超过 DAILY_REQUEST_LIMIT(100) → exhausted
    usage.allowPaidChannels = false;
    dev.setEnabled = vi.fn() as any;
    dev.generate = vi.fn() as any;
    const stopSpy = vi.spyOn(store, "stop").mockImplementation((() => {}) as any);

    const ok = await store.autoTakeoverToDev("编译反复失败");

    expect(ok).toBe(false);
    expect(dev.setEnabled).not.toHaveBeenCalled();
    expect(dev.generate).not.toHaveBeenCalled();
    expect(stopSpy).not.toHaveBeenCalled();
  });
});
