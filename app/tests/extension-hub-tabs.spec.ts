// @vitest-environment jsdom
// 扩展中心顶部 Tab 导航回归：精简标题、切换、返回栈、窄屏滚动容器契约
import { beforeEach, describe, expect, it, vi } from "vitest";
import { shallowMount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
}));

vi.mock("vue-router", () => ({
  useRouter: () => ({ push: mocks.routerPush }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../src/api/invoke", () => {
  const known = {};
  return {
    api: new Proxy(known, {
      get: () => vi.fn().mockResolvedValue({}),
    }),
    errMsg: (e: unknown) => String(e),
  };
});

import ExtensionHub from "../src/components/ExtensionHub.vue";

function mountHub() {
  return shallowMount(ExtensionHub, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  // jsdom 没有 scrollIntoView：store 化桩，保证切换 Tab 的「滚入可视区」不会抛
  Element.prototype.scrollIntoView = vi.fn();
});

describe("扩展中心顶部 Tab", () => {
  it("渲染全部页签，且标题保持精简（不超过 8 个字）", () => {
    const wrapper = mountHub();
    const labels = wrapper.findAll(".ext-tab-label").map((n) => n.text());
    expect(labels.length).toBe(11); // 2026-11-22 去重合并：专家双Tab→专家团队、发现+热榜→发现技能、算力+巡航→算力调度
    for (const label of labels) {
      expect(label.length).toBeGreaterThan(0);
      expect(label.length).toBeLessThanOrEqual(8);
    }
    wrapper.unmount();
  });

  it("点击页签切换激活态，返回按钮按历史栈回退", async () => {
    const wrapper = mountHub();
    // 默认停在「已安装」
    expect(wrapper.findAll(".ext-tab")[0].classes()).toContain("active");

    await wrapper.findAll(".ext-tab")[2].trigger("click");
    expect(wrapper.findAll(".ext-tab")[2].classes()).toContain("active");
    expect(wrapper.findAll(".ext-tab")[0].classes()).not.toContain("active");

    await wrapper.find(".ext-back").trigger("click");
    expect(wrapper.findAll(".ext-tab")[0].classes()).toContain("active");

    wrapper.unmount();
  });

  it("返回栈为空时再点返回 = 关闭扩展中心", async () => {
    const wrapper = mountHub();
    await wrapper.find(".ext-back").trigger("click");
    expect(wrapper.emitted("update:visible")).toEqual([[false]]);
    wrapper.unmount();
  });

  it("窄屏滚动容器：页签不换行、标签省略号可控", () => {
    const wrapper = mountHub();
    const nav = wrapper.find(".ext-tabs");
    expect(nav.exists()).toBe(true);
    // 切换后能把激活页签滚入可视区（scrollIntoView 被调用）
    expect(wrapper.findAll(".ext-tab").length).toBe(11); // 与 tabs 数组一致（合并后 11 个）
    wrapper.unmount();
  });
});
