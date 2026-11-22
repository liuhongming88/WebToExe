// @vitest-environment jsdom
// 极客保险箱解锁逻辑验证：双击 6 次解锁、3 秒超时清零、解锁状态永久记忆。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { useLayoutStore } from "../src/stores/layout";

// 设置页会用到路由、Tauri 插件与后端 IPC，这里全部替换为无副作用实现
const currentRoute = vi.hoisted(() => ({
  path: "/settings",
  query: {} as Record<string, string>,
}));
// useRouter 是 Esc 返回工作台的跳转出口（2026-11-18 新增），mock 必须一并提供，
// 否则组件 setup 阶段就会抛 "No useRouter export is defined"。
const routerPush = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("vue-router", () => ({
  useRoute: () => currentRoute,
  useRouter: () => ({ push: routerPush, replace: routerPush }),
  RouterLink: { name: "RouterLink", template: "<a><slot /></a>" },
}));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn().mockResolvedValue(null) }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../src/api/events", () => ({ onPackageLog: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("../src/api/invoke", () => {
  // 只给设置页真正用到的接口返回符合类型的最小数据，其余调用统一返回 undefined
  const known = {
    getToolchainStatus: vi.fn().mockResolvedValue({ state: "ready" }),
    getSkills: vi.fn().mockResolvedValue([]),
    getExtEnvs: vi.fn().mockResolvedValue([]),
    getQtEnv: vi.fn().mockResolvedValue(null),
    getAppInfo: vi.fn().mockResolvedValue(null),
    getStorageUsage: vi.fn().mockResolvedValue({ root: "", cacheBytes: 0, toolchainBytes: 0 }),
    getPublishConfig: vi.fn().mockResolvedValue({ platform: "gitee", token: "", repo: "" }),
    getBrainConfig: vi.fn().mockResolvedValue({
      enabled: false,
      engine: "rpa",
      baseUrl: "http://127.0.0.1:8787/v1",
      model: "auto",
      apiKey: "",
      crossReview: false,
      timeoutMs: 5000,
      apiFallback: { enabled: true, baseUrl: "", model: "auto", apiKey: "", timeoutMs: 60000 },
      debate: { enabled: false, reviewerModel: "", maxRounds: 2 },
      providers: [],
      activeProviderId: "",
    }),
    testBrainConnection: vi.fn().mockResolvedValue({ ok: false, message: "本地网关未启动" }),
    // V8.1 本地 AI 算力总控台：面板挂载时读取模型源与外部 Key
    gatewayUpstreamsGet: vi.fn().mockResolvedValue({
      ok: true, path: "", channels: [], poolCount: 28, port: 8787,
      baseUrl: "http://127.0.0.1:8787/v1",
    }),
    gatewayExternalKeyGet: vi.fn().mockResolvedValue({
      ok: true, key: "wte-mock", baseUrl: "http://127.0.0.1:8787/v1", model: "auto",
    }),
    // ccache 编译缓存偏好（默认关）：设置页挂载时读取，避免 Proxy 兜底返回 undefined
    ccacheGetPref: vi.fn().mockResolvedValue({ enabled: false, lastSelftest: null, lastSelftestAt: null }),
    ccacheSetPref: vi.fn().mockResolvedValue({ ok: true }),
  };
  const api = new Proxy(known, {
    get: (target, prop: string) =>
      prop in target ? target[prop as keyof typeof known] : vi.fn().mockResolvedValue(undefined),
  });
  return { api, errMsg: (e: unknown) => String(e) };
});

import SettingsView from "../src/views/SettingsView.vue";
import { useToastStore } from "../src/stores/toast";

const VAULT_KEY = "webtoexe.vault.unlocked.v2";

function mountSettings() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(SettingsView, {
    global: {
      plugins: [pinia],
      stubs: { ToolchainCard: true, BrainCard: true, ModelLeaderboard: true },
    },
  });
  return { wrapper, toast: useToastStore() };
}

/** 在锁面板上双击一次（每次重新查找，避免节点引用失效） */
async function dblclickVault(wrapper: ReturnType<typeof mountSettings>["wrapper"]) {
  await wrapper.find(".vault-lock").trigger("dblclick");
  await nextTick();
}

/** v-show 可见性断言：直接查 style 属性（jsdom 的 getComputedStyle 有缓存怪癖，isVisible 不可靠） */
function isShown(wrapper: ReturnType<typeof mountSettings>["wrapper"], sel: string): boolean {
  const el = wrapper.find(sel);
  return el.exists() && !(el.attributes("style") ?? "").includes("display: none");
}

/** 切到「极客高级设置」组（锁面板与隐藏子分页都在这个组里） */
async function openGeek(wrapper: ReturnType<typeof mountSettings>["wrapper"]) {
  const btn = wrapper
    .findAll(".settings-group-btn")
    .find((b) => b.text().includes("极客高级设置"));
  if (!btn) throw new Error("找不到极客高级设置分组按钮");
  await btn.trigger("click");
  await nextTick();
}

beforeEach(() => {
  localStorage.clear();
  currentRoute.query = {};
});

afterEach(() => {
  vi.useRealTimers();
});

describe("极客保险箱：未解锁（小白视角）", () => {
  it("默认露功能引导+普通设置+极客高级设置三个按钮，普通组只有基础面板，极客组里是锁面板", async () => {
    const { wrapper } = mountSettings();
    // 顶层导航：功能引导打头（同样式），其后两个分组按钮
    const groups = wrapper.findAll(".settings-group-btn");
    expect(groups).toHaveLength(3);
    expect(groups[0].text()).toContain("功能引导");
    expect(groups[1].text()).toContain("普通设置");
    expect(groups[2].text()).toContain("极客高级设置");
    // 普通组：基础面板（默认折叠）+ 许可入口，没有任何极客子分页
    expect(wrapper.text()).toContain("界面与字号");
    expect(wrapper.text()).toContain("开源许可声明");
    expect(wrapper.text()).not.toContain("新手引导");
    expect(wrapper.find(".settings-tabs").exists()).toBe(false);
    // 锁面板是 v-show：普通组里节点在但必须不可见
    expect(isShown(wrapper, ".vault-lock")).toBe(false);
    expect(wrapper.text()).not.toContain("技术栈自动识别");
    expect(wrapper.text()).not.toContain("安装目录");
    expect(wrapper.text()).not.toContain("开发者自举模式");

    // 极客组：锁面板出现，隐藏子分页依旧不渲染
    await openGeek(wrapper);
    expect(wrapper.text()).toContain("极客保险箱");
    expect(isShown(wrapper, ".vault-lock")).toBe(true);
    expect(wrapper.find(".settings-tabs").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("技术栈自动识别");
    expect(wrapper.text()).not.toContain("安装目录");
    expect(wrapper.text()).not.toContain("开发者自举模式");
  });

  it("连击 5 次仍锁定，并提示剩余次数", async () => {
    const { wrapper } = mountSettings();
    await openGeek(wrapper);
    for (let i = 1; i <= 5; i++) {
      await dblclickVault(wrapper);
      expect(wrapper.find(".vl-count").text()).toContain(`${i} / 6`);
    }
    expect(wrapper.find(".vault-lock").exists()).toBe(true);
    expect(wrapper.text()).not.toContain("技术栈自动识别");
    expect(localStorage.getItem(VAULT_KEY)).toBeNull();
  });
});

describe("极客保险箱：双击 6 次解锁", () => {
  it("第 6 次双击后解锁，隐藏子分页展开（模型与 API 打头）并写入本地记忆", async () => {
    const { wrapper } = mountSettings();
    await openGeek(wrapper);
    for (let i = 0; i < 6; i++) await dblclickVault(wrapper);

    expect(wrapper.find(".vault-lock").exists()).toBe(false);
    // 解锁后极客子分页导航出现：模型与 API / 生成与编译 / … / 极客调试（原「高级」改名）
    const tabs = wrapper.findAll(".settings-tab");
    expect(tabs.length).toBeGreaterThanOrEqual(6);
    expect(tabs[0].text()).toContain("模型与 API");
    expect(wrapper.text()).toContain("生成与编译");
    expect(wrapper.text()).toContain("极客调试");
    expect(wrapper.find(".settings-tab.active").text()).toContain("模型与 API");
    expect(wrapper.text()).toContain("技术栈自动识别");
    expect(wrapper.text()).toContain("安装目录");
    expect(wrapper.text()).toContain("开发者自举模式");
    expect(localStorage.getItem(VAULT_KEY)).toBe("1");
  });

  it("已解锁状态在下次打开设置页时直接生效，极客组不再出现锁面板", async () => {
    localStorage.setItem(VAULT_KEY, "1");
    const { wrapper } = mountSettings();
    expect(wrapper.find(".vault-lock").exists()).toBe(false);
    await openGeek(wrapper);
    expect(wrapper.find(".vault-lock").exists()).toBe(false);
    expect(wrapper.find(".settings-tabs").exists()).toBe(true);
    expect(wrapper.text()).toContain("技术栈自动识别");
  });

  it("一键上锁后回到极客组锁面板，子分页立刻收起", async () => {
    localStorage.setItem(VAULT_KEY, "1");
    const { wrapper } = mountSettings();
    await openGeek(wrapper);
    expect(wrapper.find(".settings-tabs").exists()).toBe(true);

    await wrapper.find(".vault-lock-btn").trigger("click");
    await nextTick();
    expect(wrapper.find(".vault-lock").exists()).toBe(true);
    expect(wrapper.find(".settings-tabs").exists()).toBe(false);
    expect(wrapper.text()).not.toContain("技术栈自动识别");
    expect(localStorage.getItem(VAULT_KEY)).toBe("0");
  });

  it("切回普通设置组只显示通用内容，极客子分页收起", async () => {
    localStorage.setItem(VAULT_KEY, "1");
    const { wrapper } = mountSettings();
    await openGeek(wrapper);
    expect(wrapper.find(".settings-tabs").exists()).toBe(true);

    const normal = wrapper
      .findAll(".settings-group-btn")
      .find((b) => b.text().includes("普通设置"));
    await normal!.trigger("click");
    await nextTick();
    expect(wrapper.find(".settings-tabs").exists()).toBe(false);
    expect(wrapper.text()).toContain("界面与字号");
  });
});

describe("旧深链兼容：模型源已迁到扩展中心", () => {
  it("不再解锁保险箱，而是请求扩展中心打开 Token 福利页", async () => {
    currentRoute.query = { panel: "gateway-sources", channel: "deepseek" };
    const { wrapper } = mountSettings();
    await nextTick();

    // 模型源已从全局设置移除，旧链接不能再把保险箱打开
    expect(wrapper.find(".vault-lock").exists()).toBe(true);
    expect(wrapper.find("#gateway-sources").exists()).toBe(false);
    expect(localStorage.getItem(VAULT_KEY)).toBeNull();
    // 转而请求扩展中心落到 Token 福利（我的模型源默认收起）
    expect(useLayoutStore().pendingHubTab).toBe("token");
  });
});

describe("设置页：功能引导按钮前移 + 普通设置默认展开", () => {
  it("分组导航打头的功能引导按钮（与分组按钮同样式）打开引导弹层，Esc 关闭", async () => {
    const { wrapper } = mountSettings();
    const btn = wrapper
      .findAll(".settings-group-btn")
      .find((b) => b.text().includes("功能引导"));
    expect(btn).toBeTruthy();
    await btn!.trigger("click");
    await nextTick();
    // FeatureGuide Teleport 到 body
    expect(document.body.querySelector(".fg-mask")).not.toBeNull();
    expect(document.body.textContent).toContain("软件功能引导");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await nextTick();
    expect(document.body.querySelector(".fg-mask")).toBeNull();
  });

  it("界面与字号面板默认展开（普通设置仅 2 项无需折叠），点击标题可收起", async () => {
    const { wrapper } = mountSettings();
    const font = wrapper
      .findAll("details.panel")
      .find((p) => p.text().includes("界面与字号"));
    expect(font).toBeTruthy();
    expect(font!.attributes("open")).toBeDefined();
    await font!.find("summary").trigger("click");
    await nextTick();
    expect(font!.attributes("open")).toBeUndefined();
  });
});

describe("设置页退出：Esc 返回工作台", () => {
  it("焦点在普通区域时按 Esc 跳回工作台", async () => {
    mountSettings();
    routerPush.mockClear();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await nextTick();
    expect(routerPush).toHaveBeenCalledWith("/");
  });

  it("焦点在输入框时 Esc 只失焦，不跳页面（调参数不误退）", async () => {
    const { wrapper } = mountSettings();
    routerPush.mockClear();
    const input = document.createElement("input");
    wrapper.element.appendChild(input);
    input.focus();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await nextTick();
    expect(routerPush).not.toHaveBeenCalled();
  });
});

describe("极客保险箱：3 秒超时清零", () => {
  it("连击中断超过 3 秒后计数归零，需要重新开始", async () => {
    const { wrapper } = mountSettings();
    await openGeek(wrapper);
    await dblclickVault(wrapper);
    await dblclickVault(wrapper);
    expect(wrapper.find(".vl-count").text()).toContain("2 / 6");

    vi.useFakeTimers();
    // 时刻从挂载后算起，因此手动触发一次双击以挂上 3 秒计时器
    await wrapper.find(".vault-lock").trigger("dblclick");
    await nextTick();
    expect(wrapper.find(".vl-count").text()).toContain("3 / 6");

    vi.advanceTimersByTime(3100);
    await nextTick();
    // 计数清零 → 不显示「已连击」，仍处于锁定状态
    expect(wrapper.find(".vl-count").exists()).toBe(false);
    expect(wrapper.find(".vault-lock").exists()).toBe(true);
    expect(localStorage.getItem(VAULT_KEY)).toBeNull();
  });
});
