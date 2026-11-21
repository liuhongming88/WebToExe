// @vitest-environment jsdom
// 首启三段式登录引导：豆包（默认）→ 千问 → DeepSeek → 登录完成。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

// jsdom 没有 Tauri IPC：把事件订阅与 invoke mock 成空实现
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(null) }));

import OnboardingOverlay from "../src/components/common/OnboardingOverlay.vue";
import { useWebchatStore } from "../src/stores/webchat";
import { useToastStore } from "../src/stores/toast";

const LS_KEY = "webtoexe.has_logged_in";

async function mountOverlay() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const webchat = useWebchatStore();
  // 站点切换在测试里不触碰真实原生层
  const switchSite = vi.spyOn(webchat, "switchSite").mockResolvedValue(null);
  const wrapper = mount(OnboardingOverlay, { global: { plugins: [pinia] } });
  await flushPromises();
  return { wrapper, webchat, switchSite };
}

describe("首启登录引导", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("默认停在豆包，按钮显示「登录千问」提示", async () => {
    const { wrapper } = await mountOverlay();
    expect(wrapper.text()).toContain("豆包");
    expect(wrapper.find("button").text()).toContain("我已登录 豆包，下一步");
    expect(wrapper.find("button").text()).not.toContain("登录完成");
  });

  it("依次切到千问、DeepSeek，最后显示「登录完成」", async () => {
    const { wrapper, switchSite } = await mountOverlay();

    await wrapper.find("button").trigger("click");
    await flushPromises();
    expect(switchSite).toHaveBeenLastCalledWith("tongyi");
    expect(wrapper.find("button").text()).toContain("我已登录 千问，下一步");

    await wrapper.find("button").trigger("click");
    await flushPromises();
    expect(switchSite).toHaveBeenLastCalledWith("deepseek");
    // 第三步是最后一步：按钮直接变成「登录完成」
    expect(wrapper.find("button").text()).toContain("登录完成");
  });

  it("点「登录完成」后蒙层消失并提示欢迎语", async () => {
    const { wrapper } = await mountOverlay();
    for (let i = 0; i < 3; i++) {
      await wrapper.find("button").trigger("click");
      await flushPromises();
    }
    expect(wrapper.find(".onboard").exists()).toBe(false);
    expect(localStorage.getItem(LS_KEY)).toBe("1");
    expect(useToastStore().items.map((t) => t.text)).toContain(
      "登录完成，奇思妙想和愿望我都可以帮你实现！",
    );
  });

  it("已登录过则不再显示蒙层", async () => {
    localStorage.setItem(LS_KEY, "1");
    const { wrapper, switchSite } = await mountOverlay();
    expect(wrapper.find(".onboard").exists()).toBe(false);
    expect(switchSite).not.toHaveBeenCalled();
  });

  // 2026-11-21 口径：登录可选，免账号也能用免费池 + L6 主脑开工
  it("「跳过，先用免费池」直接完成，且不切站点", async () => {
    const { wrapper, switchSite } = await mountOverlay();
    await wrapper.find("button.skip").trigger("click");
    await flushPromises();
    expect(switchSite).not.toHaveBeenCalled();
    expect(wrapper.find(".onboard").exists()).toBe(false);
    expect(localStorage.getItem(LS_KEY)).toBe("1");
    expect(useToastStore().items.map((t) => t.text).join(" ")).toContain("已跳过网页登录");
  });
});
