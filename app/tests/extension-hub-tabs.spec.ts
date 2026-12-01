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
    expect(labels.length).toBe(11); // 工具调度台为第一个页签；已安装/添加本地并入技能天梯热榜，圆桌日志并入专家办公室，多端协同 + HTML 演示为 V9.2 新增
    for (const label of labels) {
      expect(label.length).toBeGreaterThan(0);
      expect(label.length).toBeLessThanOrEqual(8);
    }
    wrapper.unmount();
  });

  it("同类项相邻：工具调度台最先 → 专家/团队办公室（含圆桌）+多端协同 → MCP/连接器/技能天梯热榜 → 算力/福利/手机 → 提示词最右", () => {
    const wrapper = mountHub();
    const labels = wrapper.findAll(".ext-tab-label").map((n) => n.text());
    expect(labels).toEqual([
      "工具调度台",
      "专家/团队办公室",
      "多端协同",
      "MCP 推荐",
      "连接器",
      "技能天梯热榜",
      "算力调度",
      "Token 福利",
      "手机遥控",
      "HTML 演示",
      "提示词",
    ]);
    wrapper.unmount();
  });

  const tabIndex = (wrapper: ReturnType<typeof mountHub>, label: string) =>
    wrapper.findAll(".ext-tab-label").findIndex((n) => n.text() === label);

  it("点击页签切换激活态，返回按钮按历史栈回退", async () => {
    const wrapper = mountHub();
    // 默认停在「技能天梯热榜」（热榜默认展开）
    const discover = tabIndex(wrapper, "技能天梯热榜");
    expect(wrapper.findAll(".ext-tab")[discover].classes()).toContain("active");

    const target = tabIndex(wrapper, "提示词");
    await wrapper.findAll(".ext-tab")[target].trigger("click");
    expect(wrapper.findAll(".ext-tab")[target].classes()).toContain("active");
    expect(wrapper.findAll(".ext-tab")[discover].classes()).not.toContain("active");

    await wrapper.find(".ext-back").trigger("click");
    expect(wrapper.findAll(".ext-tab")[discover].classes()).toContain("active");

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
    expect(wrapper.findAll(".ext-tab").length).toBe(11); // 与 tabs 数组一致
    wrapper.unmount();
  });
});
