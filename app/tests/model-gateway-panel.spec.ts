// @vitest-environment jsdom
// 模型网关面板（受控组件）：
//   模式开关已上移到设置页「模型网关·免费/API直连」标题行（ModelsPanel），
//   本面板通过 v-model:mode 受控渲染 free / api 两个分支；
//   此处用 props.mode 模拟父组件状态，用暴露的 toggleMode 触发保存逻辑。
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

/** 以受控方式挂载：mode 由父组件（标题行开关）注入 */
function mountPanel(mode: "free" | "api" = "free") {
  setActivePinia(createPinia());
  return mount(ModelGatewayPanel, { props: { mode } });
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
  mocks.fetchModels.mockResolvedValue({
    ok: true,
    message: "获取到 2 个模型",
    models: ["deepseek-chat", "deepseek-reasoner"],
  });
  mocks.testBrain.mockResolvedValue({ ok: true, latencyMs: 42, message: "" });
});

describe("免费网关（free）", () => {
  it("展示免费模型池与今日额度，且不出现 API 表单", async () => {
    const w = mountPanel("free");
    await flushPromises();

    // 3 个 provider 中 1 个私有 → 免费池只算 2 个
    expect(w.text()).toContain("2");
    expect(w.text()).toContain("个免费通道");
    expect(w.text()).not.toContain("我的私有节点");
    expect(w.text()).toContain("请求 12/100");
    expect(w.text()).toContain("Token 3.2万/10万");
    // 免费网关隐藏 API 区
    expect(w.text()).not.toContain("大厂模型预置");
    expect(w.text()).not.toContain("自定义 API");
    w.unmount();
  });

  it("网关未启动时额度行给出明确占位，而不是 0/0", async () => {
    mocks.quota.mockResolvedValue({ ok: false });
    const w = mountPanel("free");
    await flushPromises();
    expect(w.text()).toContain("今日额度：网关未启动");
    w.unmount();
  });
});

describe("API 直连 · 大厂预置", () => {
  it("切到 API 不自动保存；预置卡只要求填 Key", async () => {
    const w = mountPanel("free");
    await flushPromises();

    // 父组件标题行开关触发 toggleMode：无 Key 时只切模式、不落盘
    await (w.vm as unknown as { toggleMode: () => Promise<void> }).toggleMode();
    await flushPromises();
    expect(mocks.saveBrainConfig).not.toHaveBeenCalled();

    // 模拟父组件响应 update:mode，注入 api 重渲染
    await w.setProps({ mode: "api" });
    await flushPromises();

    expect(w.text()).toContain("大厂模型预置");
    expect(w.text()).toContain("DeepSeek 官方");
    expect(w.text()).toContain("智谱 GLM");
    expect(w.text()).toContain("阿里云百炼");
    // 预置卡不把免费入口 / 占位 Key 带进表单
    const values = w.findAll("input").map((i) => (i.element as HTMLInputElement).value);
    expect(values).not.toContain(FREE_BASE);
    expect(values).not.toContain("sk-not-needed");
    w.unmount();
  });

  it("粘贴 Key 后自动启用，保存写入单一 provider 与 apiFallback", async () => {
    const w = mountPanel("api");
    await flushPromises();

    await w.find(".mg-key input").setValue("sk-my-key");
    await flushPromises();

    const inputs = w.findAll("input");
    const baseInput = inputs.find((i) =>
      (i.element as HTMLInputElement).value.includes("api.deepseek.com"),
    );
    expect(baseInput, "填 Key 后应展示内置的 DeepSeek 地址").toBeTruthy();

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
    // 旧 apiFallback 不能把调用拉回本地网关
    expect(sent.apiFallback.baseUrl).toBe("https://api.deepseek.com/v1");
    expect(sent.apiFallback.apiKey).toBe("sk-my-key");
    w.unmount();
  });

  it("参考价按当前模型展示，未知模型如实提示", async () => {
    const w = mountPanel("api");
    await flushPromises();
    await w.find(".mg-key input").setValue("sk-x");
    await flushPromises();

    // 默认 DeepSeek → deepseek-chat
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
    const w = mountPanel("api");
    await flushPromises();

    const saveBtn = w.findAll("button").find((b) => b.text().includes("保存设置"));
    await saveBtn!.trigger("click");
    await flushPromises();

    expect(mocks.saveBrainConfig).not.toHaveBeenCalled();
    expect(w.text()).toContain("请先填写一个大厂 Key");
    w.unmount();
  });
});

describe("API 直连 · 自定义", () => {
  it("添加自定义通道后可测试链路（含 Anthropic 协议）", async () => {
    const w = mountPanel("api");
    await flushPromises();

    const addBtn = w.findAll("button").find((b) => b.text().includes("添加自定义 API"));
    expect(addBtn).toBeTruthy();
    await addBtn!.trigger("click");
    await flushPromises();

    const custom = w.findAll(".mg-channel").at(-1)!;
    const inputs = custom
      .findAll("input")
      .filter((i) => (i.element as HTMLInputElement).type !== "radio");
    await inputs[0].setValue("我的中转");
    await inputs[1].setValue("https://api.example.com/v1");
    await inputs[2].setValue("sk-custom");
    await inputs[3].setValue("my-model");
    await custom.find('input[type="radio"][value="anthropic"]').setValue(true);
    await flushPromises();

    const testBtn = custom.findAll("button").find((b) => b.text().includes("测试链路"));
    await testBtn!.trigger("click");
    await flushPromises();

    expect(mocks.testBrain).toHaveBeenCalledTimes(1);
    const sent = mocks.testBrain.mock.calls[0][0] as Record<string, any>;
    expect(sent.baseUrl).toBe("https://api.example.com/v1");
    expect(sent.model).toBe("my-model");
    expect(sent.apiKey).toBe("sk-custom");
    expect(sent.apiKind).toBe("anthropic");
    w.unmount();
  });

  it("本地网关地址的自定义通道会明确提示仍占平台额度", async () => {
    mocks.getBrainConfig.mockResolvedValue(
      brainConfig({
        manualApiMode: true,
        providers: [
          {
            id: "local-gw",
            name: "本地网关",
            baseUrl: FREE_BASE,
            apiKey: "sk-gw",
            model: "auto",
            apiKind: "openai",
          },
        ],
        activeProviderId: "local-gw",
      }),
    );
    const w = mountPanel("api");
    await flushPromises();
    expect(w.text()).toContain("本地网关地址：选中后仍走平台免费池");
    w.unmount();
  });
});

describe("关闭开关回本地网关", () => {
  it("baseUrl/模型/Key/apiFallback 全部回退，并保留已存 provider", async () => {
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
        apiFallback: {
          ...brainConfig().apiFallback,
          baseUrl: savedProvider.baseUrl,
          model: savedProvider.model,
          apiKey: savedProvider.apiKey,
        },
      }),
    );

    const w = mountPanel("api");
    await flushPromises();
    expect(w.text()).toContain("大厂模型预置");

    // 父组件标题行开关触发 toggleMode：api → free，落盘回退
    await (w.vm as unknown as { toggleMode: () => Promise<void> }).toggleMode();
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
    // 切回本地网关不清空用户已保存的渠道
    expect(sent.providers.map((p: { id: string }) => p.id)).toEqual(["deepseek"]);

    // 父组件响应 update:mode 后重渲染免费网关分支
    await w.setProps({ mode: "free" });
    await flushPromises();
    expect(w.text()).toContain("免费模型池");
    w.unmount();
  });
});
