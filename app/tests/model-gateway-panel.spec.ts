// @vitest-environment jsdom
// 模型网关合并后 · 统一面板行为：
//   免费网关（默认）→ 免费模型池 + 设备今日额度 + 免费 Token 卡片；
//   开关切到 API → 单一通道（平台 / 地址 / Key / 模型 / 协议 / 测试 / 保存）；
//   关掉开关必须真的回免费网关（baseUrl / model / apiFallback 一起回退）。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

const mocks = vi.hoisted(() => ({
  getBrainConfig: vi.fn(),
  saveBrainConfig: vi.fn(),
  quota: vi.fn(),
  health: vi.fn(),
  welfareLoad: vi.fn(),
  fetchModels: vi.fn(),
  testBrain: vi.fn(),
  routerPush: vi.fn(),
}));

vi.mock("vue-router", () => ({
  useRouter: () => ({ push: mocks.routerPush }),
}));

vi.mock("../src/api/invoke", () => ({
  api: {
    getBrainConfig: (...a: unknown[]) => mocks.getBrainConfig(...a),
    saveBrainConfig: (...a: unknown[]) => mocks.saveBrainConfig(...a),
    gatewayQuotaUsage: (...a: unknown[]) => mocks.quota(...a),
    gatewayProviderHealth: (...a: unknown[]) => mocks.health(...a),
    welfareLoad: (...a: unknown[]) => mocks.welfareLoad(...a),
    welfareSave: vi.fn().mockResolvedValue({ ok: true, path: "" }),
    fetchGatewayModels: (...a: unknown[]) => mocks.fetchModels(...a),
    testBrainConnection: (...a: unknown[]) => mocks.testBrain(...a),
  },
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

import ModelGatewayPanel from "../src/components/ModelGatewayPanel.vue";

const FREE_BASE = "http://127.0.0.1:8787/v1";

function brainConfig(patch: Record<string, unknown> = {}) {
  return {
    enabled: false,
    engine: "rpa",
    baseUrl: FREE_BASE,
    model: "auto",
    apiKey: "sk-not-needed",
    crossReview: false,
    timeoutMs: 60000,
    apiFallback: {
      enabled: true,
      baseUrl: FREE_BASE,
      model: "auto",
      apiKey: "sk-not-needed",
      timeoutMs: 60000,
      apiKind: "openai",
    },
    debate: { enabled: false, reviewerModel: "", maxRounds: 2 },
    providers: [],
    activeProviderId: "dsh",
    manualApiMode: false,
    apiKind: "openai",
    ...patch,
  };
}

function healthPayload() {
  return {
    ok: true,
    note: "",
    providers: [
      {
        id: "ovh",
        name: "OVH 免费",
        source: "ovh",
        private: false,
        channel_id: null,
        score: 0.98,
        success_rate: 1,
        latency_ms: 320,
        success: 30,
        total: 30,
        state: "healthy",
        degraded_secs_left: 0,
        last_error: null,
      },
      {
        id: "kilo",
        name: "Kilo 免费",
        source: "kilo",
        private: false,
        channel_id: null,
        score: 0.7,
        success_rate: 0.9,
        latency_ms: 1800,
        success: 9,
        total: 10,
        state: "healthy",
        degraded_secs_left: 0,
        last_error: null,
      },
      {
        id: "my-node",
        name: "我的私有节点",
        source: "custom",
        private: true,
        channel_id: "my-node",
        score: 0.99,
        success_rate: 1,
        latency_ms: 200,
        success: 5,
        total: 5,
        state: "healthy",
        degraded_secs_left: 0,
        last_error: null,
      },
    ],
    rate: [],
  };
}

function mountPanel() {
  setActivePinia(createPinia());
  return mount(ModelGatewayPanel);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getBrainConfig.mockResolvedValue(brainConfig({ baseUrl: "", model: "", apiKey: "" }));
  mocks.saveBrainConfig.mockImplementation(async (c: unknown) => c);
  mocks.quota.mockResolvedValue({
    ok: true,
    requests: 12,
    tokens: 32000,
    requestLimit: 100,
    tokenLimit: 100000,
  });
  mocks.health.mockResolvedValue(healthPayload());
  mocks.welfareLoad.mockResolvedValue({ ok: true, campaigns: [] });
  mocks.fetchModels.mockResolvedValue({ ok: true, message: "获取到 2 个模型", models: ["deepseek-chat", "deepseek-reasoner"] });
  mocks.testBrain.mockResolvedValue({ ok: true, latencyMs: 42, message: "" });
});

describe("模型网关 · 免费模式（默认）", () => {
  it("展示免费模型池（排除私有节点）与设备今日额度", async () => {
    const w = mountPanel();
    await flushPromises();

    expect(w.text()).toContain("免费网关");
    // 3 个 provider 中 1 个私有 → 免费池只算 2 个
    expect(w.text()).toContain("2");
    expect(w.text()).toContain("个免费通道");
    expect(w.text()).not.toContain("我的私有节点");
    // 今日额度：请求 12/100 · Token 3.2万/10万
    expect(w.text()).toContain("请求 12/100");
    expect(w.text()).toContain("Token 3.2万/10万");
    w.unmount();
  });

  it("网关未启动时额度行给出明确占位，而不是 0/0", async () => {
    mocks.quota.mockResolvedValue({ ok: false });
    const w = mountPanel();
    await flushPromises();
    expect(w.text()).toContain("今日额度：网关未启动");
    w.unmount();
  });
});

describe("模型网关 · 切到 API 直连", () => {
  it("免费默认配置只展开 API 表单，不自动保存免费入口与占位 Key", async () => {
    mocks.getBrainConfig.mockResolvedValue(brainConfig());
    const w = mountPanel();
    await flushPromises();

    await w.find(".mg-toggle").trigger("click");
    await flushPromises();

    expect(mocks.saveBrainConfig).not.toHaveBeenCalled();
    expect(w.text()).toContain("填好 Key 与模型后点「保存设置」即生效");
    const values = w.findAll("input").map((i) => (i.element as HTMLInputElement).value);
    expect(values).not.toContain(FREE_BASE);
    expect(values).not.toContain("sk-not-needed");
    w.unmount();
  });

  it("选平台自动填地址与模型；填 Key 保存后写入单一 provider 与 apiFallback", async () => {
    const w = mountPanel();
    await flushPromises();

    await w.find(".mg-toggle").trigger("click");
    await flushPromises();
    expect(w.text()).toContain("API 直连");
    // 默认预设 DeepSeek
    const inputs = w.findAll("input");
    const baseInput = inputs.find((i) => (i.element as HTMLInputElement).value.includes("api.deepseek.com"));
    expect(baseInput, "切到 API 后应自动填好 DeepSeek 地址").toBeTruthy();

    await w.find(".mg-key input").setValue("sk-my-key");
    const saveBtn = w.findAll("button").find((b) => b.text().includes("保存设置"));
    expect(saveBtn).toBeTruthy();
    await saveBtn!.trigger("click");
    await flushPromises();

    expect(mocks.saveBrainConfig).toHaveBeenCalledTimes(1);
    const sent = mocks.saveBrainConfig.mock.calls[0][0] as Record<string, any>;
    expect(sent.manualApiMode).toBe(true);
    expect(sent.engine).toBe("api");
    expect(sent.enabled).toBe(true);
    expect(sent.baseUrl).toBe("https://api.deepseek.com/v1");
    expect(sent.model).toBe("deepseek-chat");
    expect(sent.apiKey).toBe("sk-my-key");
    expect(sent.activeProviderId).toBe("deepseek");
    expect(sent.providers).toHaveLength(1);
    expect(sent.providers[0]).toMatchObject({ id: "deepseek", apiKey: "sk-my-key" });
    // 旧 apiFallback 不能把调用拉回免费网关
    expect(sent.apiFallback.baseUrl).toBe("https://api.deepseek.com/v1");
    expect(sent.apiFallback.apiKey).toBe("sk-my-key");
    w.unmount();
  });

  it("API 直连展示当前模型的 token 参考价，未知模型如实提示", async () => {
    const w = mountPanel();
    await flushPromises();
    await w.find(".mg-toggle").trigger("click");
    await flushPromises();

    // 默认预设 DeepSeek → deepseek-chat
    expect(w.text()).toContain("Token 参考价：输入 ¥2 / 输出 ¥8");
    expect(w.text()).toContain("以平台官网为准");

    await w.find(".mg-model input").setValue("deepseek-reasoner");
    await flushPromises();
    expect(w.text()).toContain("Token 参考价：输入 ¥4 / 输出 ¥16");

    await w.find(".mg-model input").setValue("my-unknown-model");
    await flushPromises();
    expect(w.text()).toContain("该模型暂无内置参考价");
    w.unmount();
  });

  it("未填 Key 不保存，只提示", async () => {
    const w = mountPanel();
    await flushPromises();
    await w.find(".mg-toggle").trigger("click");
    await flushPromises();

    const saveBtn = w.findAll("button").find((b) => b.text().includes("保存设置"));
    await saveBtn!.trigger("click");
    await flushPromises();

    expect(mocks.saveBrainConfig).not.toHaveBeenCalled();
    expect(w.text()).toContain("请填写该平台的 API Key");
    w.unmount();
  });

  it("关闭开关：触发真实回退（baseUrl/模型/Key/apiFallback 全部回免费网关），并保留已存 provider", async () => {
    const savedProvider = {
      id: "deepseek",
      name: "DeepSeek 官方",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-saved",
      model: "deepseek-chat",
      apiKind: "openai",
    };
    mocks.getBrainConfig.mockResolvedValue(
      brainConfig({
        enabled: true,
        engine: "api",
        baseUrl: savedProvider.baseUrl,
        model: savedProvider.model,
        apiKey: savedProvider.apiKey,
        manualApiMode: true,
        providers: [savedProvider],
        activeProviderId: "deepseek",
        apiFallback: { ...brainConfig().apiFallback, baseUrl: savedProvider.baseUrl, model: savedProvider.model, apiKey: savedProvider.apiKey },
      }),
    );

    const w = mountPanel();
    await flushPromises();
    expect(w.text()).toContain("API 直连");

    await w.find(".mg-toggle").trigger("click");
    await flushPromises();

    expect(mocks.saveBrainConfig).toHaveBeenCalledTimes(1);
    const sent = mocks.saveBrainConfig.mock.calls[0][0] as Record<string, any>;
    expect(sent.manualApiMode).toBe(false);
    expect(sent.engine).toBe("rpa");
    expect(sent.baseUrl).toBe(FREE_BASE);
    expect(sent.model).toBe("auto");
    expect(sent.apiKey).toBe("sk-not-needed");
    expect(sent.activeProviderId).toBe("dsh");
    expect(sent.apiFallback.baseUrl).toBe(FREE_BASE);
    expect(sent.apiFallback.apiKey).toBe("sk-not-needed");
    // 切回免费不清空用户已保存的渠道
    expect(sent.providers.map((p: { id: string }) => p.id)).toEqual(["deepseek"]);
    expect(w.text()).toContain("免费网关");
    w.unmount();
  });
});

describe("模型网关 · 链路自检", () => {
  it("测试链路用当前表单值（含协议），成功给出延迟", async () => {
    const w = mountPanel();
    await flushPromises();
    await w.find(".mg-toggle").trigger("click");
    await flushPromises();
    await w.find(".mg-key input").setValue("sk-probe");
    await w.find('input[type="radio"][value="anthropic"]').setValue(true);

    const testBtn = w.findAll("button").find((b) => b.text().includes("测试链路"));
    await testBtn!.trigger("click");
    await flushPromises();

    expect(mocks.testBrain).toHaveBeenCalledTimes(1);
    const sent = mocks.testBrain.mock.calls[0][0] as Record<string, any>;
    expect(sent.apiKey).toBe("sk-probe");
    expect(sent.apiKind).toBe("anthropic");
    expect(sent.manualApiMode).toBe(true);
    expect(w.text()).toContain("链路正常，延迟 42ms");
    w.unmount();
  });
});
