// @vitest-environment jsdom
// 扩展中心 · 发现技能：DSH 市场分页链路回归（去重、空页续翻、过期响应丢弃）
import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

const mocks = vi.hoisted(() => ({
  dshMarketList: vi.fn(),
  dshMarketSearch: vi.fn(),
  searchSkillRepos: vi.fn(),
  getPlugins: vi.fn(),
}));

vi.mock("../src/api/invoke", () => {
  const known = {
    dshMarketList: mocks.dshMarketList,
    dshMarketSearch: mocks.dshMarketSearch,
    searchSkillRepos: mocks.searchSkillRepos,
    getPlugins: mocks.getPlugins,
  };
  return {
    api: new Proxy(known, {
      get: (target, prop: string) =>
        prop in target ? target[prop as keyof typeof known] : vi.fn().mockResolvedValue({}),
    }),
    errMsg: (e: unknown) => String(e),
  };
});

// 原生 Webview 叠加层在单测里无意义，直接桩掉
vi.mock("../src/stores/webchat", () => ({
  useWebchatStore: () => ({ setOverlay: vi.fn() }),
}));
vi.mock("../src/stores/discover", () => ({
  useDiscoverStore: () => ({ open: false, close: vi.fn() }),
}));

import SkillDiscoverModal from "../src/components/skills/SkillDiscoverModal.vue";

/** 可控 IntersectionObserver：测试里手动触发哨兵进入视口 */
class MockIO {
  static instances: MockIO[] = [];
  private cb: IntersectionObserverCallback;
  constructor(cb: IntersectionObserverCallback) {
    this.cb = cb;
    MockIO.instances.push(this);
  }
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
  trigger() {
    this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

/** 触发当前所有仍存活的哨兵（repo 侧 hasMore=false，会被自身守卫挡住） */
function triggerSentinels() {
  for (const io of MockIO.instances) io.trigger();
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function plugin(name: string) {
  return {
    name,
    title: name,
    description: "",
    author: "",
    category: "pdf",
    keywords: [] as string[],
    labels: [] as string[],
    sourceType: "npm" as const,
    latestVersion: "1.0.0",
    latestPublishTs: 0,
    repositoryUrl: "",
    stars: 0,
    downloads: 0,
    rank: 0,
  };
}

function page(
  items: ReturnType<typeof plugin>[],
  p: number,
  total: number,
  categories = ["pdf"],
) {
  return {
    format: 1,
    title: "",
    categories,
    total,
    page: p,
    pageSize: 20,
    plugins: items,
    cachedAt: 0,
    cacheHit: true,
    stale: false,
  };
}

function rowNames(wrapper: ReturnType<typeof mount>): string[] {
  return wrapper.findAll(".list .row .name").map((n) => n.text());
}

async function mountDsh() {
  const wrapper = mount(SkillDiscoverModal, { props: { embedded: true } });
  // 数据源切到 DSH 插件市场（第二个源 Tab）
  await wrapper.findAll(".src-switch .tab")[1].trigger("click");
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  setActivePinia(createPinia());
  // resetAllMocks 才会清空 mockResolvedValueOnce 残留队列，避免跨用例串数据
  vi.resetAllMocks();
  MockIO.instances = [];
  vi.stubGlobal("IntersectionObserver", MockIO);
  mocks.getPlugins.mockResolvedValue([]);
  mocks.searchSkillRepos.mockResolvedValue({ items: [], hasMore: false });
});

describe("DSH 市场分页", () => {
  it("连续翻页按 name 去重，整页重复时自动续翻而不卡住", async () => {
    mocks.dshMarketList
      .mockResolvedValueOnce(page([plugin("a"), plugin("b")], 1, 65))
      // 第 2 页首条与首页重复 → 实际只新增 c
      .mockResolvedValueOnce(page([plugin("b"), plugin("c")], 2, 65))
      // 第 3 页整页都是已加载项，列表长度不变 → 必须自动续翻第 4 页
      .mockResolvedValueOnce(page([plugin("a"), plugin("b")], 3, 65))
      .mockResolvedValueOnce(page([plugin("d")], 4, 65));

    const wrapper = await mountDsh();
    expect(rowNames(wrapper)).toEqual(["a", "b"]);

    triggerSentinels();
    await flushPromises();
    expect(rowNames(wrapper)).toEqual(["a", "b", "c"]);

    triggerSentinels();
    await flushPromises();
    await flushPromises();
    expect(rowNames(wrapper)).toEqual(["a", "b", "c", "d"]);

    wrapper.unmount();
  });

  it("上一页 error 不打断已加载列表，翻页仍可继续", async () => {
    mocks.dshMarketList
      .mockResolvedValueOnce(page([plugin("a")], 1, 40))
      .mockRejectedValueOnce(new Error("网络抖了一下"))
      .mockResolvedValueOnce(page([plugin("b")], 2, 40));

    const wrapper = await mountDsh();
    expect(rowNames(wrapper)).toEqual(["a"]);

    triggerSentinels();
    await flushPromises();
    // 失败保留原列表
    expect(rowNames(wrapper)).toEqual(["a"]);

    triggerSentinels();
    await flushPromises();
    expect(rowNames(wrapper)).toEqual(["a", "b"]);

    wrapper.unmount();
  });

  it("连续切换分类时旧响应被丢弃，不覆盖后发结果", async () => {
    const slow = deferred<ReturnType<typeof page>>();
    const fast = deferred<ReturnType<typeof page>>();
    mocks.dshMarketList
      .mockResolvedValueOnce(page([plugin("a")], 1, 60, ["pdf", "chart"]))
      .mockReturnValueOnce(slow.promise)
      .mockReturnValueOnce(fast.promise);

    const wrapper = await mountDsh();
    expect(rowNames(wrapper)).toEqual(["a"]);

    const select = wrapper.find(".dsh-cats select");
    await select.setValue("pdf");
    await flushPromises();
    await select.setValue("chart");
    await flushPromises();

    // 后发先至：先落地 chart
    fast.resolve(page([plugin("chart")], 1, 1));
    await flushPromises();
    expect(rowNames(wrapper)).toEqual(["chart"]);

    // 旧请求迟到，必须被代次校验丢弃
    slow.resolve(page([plugin("old-pdf")], 1, 1));
    await flushPromises();
    expect(rowNames(wrapper)).toEqual(["chart"]);

    wrapper.unmount();
  });

  it("分类切换从第 1 页重新开始，不保留旧分页偏移", async () => {
    mocks.dshMarketList
      .mockResolvedValueOnce(page([plugin("a"), plugin("b")], 1, 60))
      .mockResolvedValueOnce(page([plugin("c")], 2, 60))
      .mockResolvedValueOnce(page([plugin("pdf-only")], 1, 1));

    const wrapper = await mountDsh();
    triggerSentinels();
    await flushPromises();
    expect(rowNames(wrapper)).toEqual(["a", "b", "c"]);

    // 分类变化 → dshSearch → dshBrowse(1)
    await wrapper.find(".dsh-cats select").setValue("pdf");
    await flushPromises();

    expect(mocks.dshMarketList).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 1, category: "pdf" }),
    );
    expect(rowNames(wrapper)).toEqual(["pdf-only"]);

    wrapper.unmount();
  });
});
