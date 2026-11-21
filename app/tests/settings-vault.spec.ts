// @vitest-environment jsdom
// 极客保险箱解锁逻辑验证：双击 6 次解锁、3 秒超时清零、解锁状态永久记忆。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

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

beforeEach(() => {
  localStorage.clear();
  currentRoute.query = {};
});

afterEach(() => {
  vi.useRealTimers();
});

describe("极客保险箱：未解锁（小白视角）", () => {
  it("只显示新手引导与发送节奏，下方全部区块隐藏且出现锁面板", () => {
    const { wrapper } = mountSettings();
    expect(wrapper.text()).toContain("新手引导");
    // 「发送节奏」已固化并迁出设置页（现由 webchat store 下发到网页桥接），
    // 小白视角下设置页只剩基础引导 + 关于/许可入口 + 锁面板。
    // 注：正文标题已由「关于 WebToExeLhm」改为「开源许可声明（第三方组件归属）」，断言跟随真实 UI。
    expect(wrapper.text()).toContain("开源许可声明");
    expect(wrapper.text()).toContain("极客保险箱");
    expect(wrapper.find(".vault-lock").exists()).toBe(true);
    // 发送节奏以下的区块均不渲染
    expect(wrapper.text()).not.toContain("技术栈自动识别");
    expect(wrapper.text()).not.toContain("安装目录");
    expect(wrapper.text()).not.toContain("开发者自举模式");
  });

  it("连击 5 次仍锁定，并提示剩余次数", async () => {
    const { wrapper } = mountSettings();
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
  it("第 6 次双击后解锁，完整设置区块出现并写入本地记忆", async () => {
    const { wrapper } = mountSettings();
    for (let i = 0; i < 6; i++) await dblclickVault(wrapper);

    expect(wrapper.find(".vault-lock").exists()).toBe(false);
    expect(wrapper.text()).toContain("技术栈自动识别");
    expect(wrapper.text()).toContain("安装目录");
    expect(wrapper.text()).toContain("开发者自举模式");
    expect(localStorage.getItem(VAULT_KEY)).toBe("1");
  });

  it("已解锁状态在下次打开设置页时直接生效，不再出现锁面板", () => {
    localStorage.setItem(VAULT_KEY, "1");
    const { wrapper } = mountSettings();
    expect(wrapper.find(".vault-lock").exists()).toBe(false);
    expect(wrapper.text()).toContain("技术栈自动识别");
  });
});

describe("极客保险箱：调度台齿轮直达", () => {
  it("本次自动展开我的模型源并携带渠道 id，但不写入永久解锁状态", async () => {
    currentRoute.query = { panel: "gateway-sources", channel: "deepseek" };
    const { wrapper } = mountSettings();
    await nextTick();

    expect(wrapper.find(".vault-lock").exists()).toBe(false);
    expect(wrapper.find("#gateway-sources").attributes("open")).toBeDefined();
    expect(wrapper.text()).toContain("默认只用内置免费池");
    expect(localStorage.getItem(VAULT_KEY)).toBeNull();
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
