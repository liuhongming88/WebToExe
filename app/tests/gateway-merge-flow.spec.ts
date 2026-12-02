// @vitest-environment jsdom
// 模型网关合并后的「链路 / 互联互通」契约：
//   设置页只剩统一网关面板，旧 guest 深链能转到扩展中心；
//   扩展中心的「我的模型源」归位到统一算力页且默认收起；
//   调度台齿轮 / 私有节点编辑 → 切算力调度并展开模型源；
//   副脑开关只改 enabled，通道沿用统一网关。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { flushPromises, shallowMount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
}));

vi.mock("vue-router", () => ({
  useRouter: () => ({ push: mocks.routerPush }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../src/api/invoke", () => {
  const known: Record<string, unknown> = {};
  return {
    api: new Proxy(known, { get: () => vi.fn().mockResolvedValue({}) }),
    errMsg: (e: unknown) => String(e),
  };
});

import ExtensionHub from "../src/components/ExtensionHub.vue";
import ProviderPoolBlock from "../src/components/hub/ProviderPoolBlock.vue";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const SETTINGS = "../src/views/SettingsView.vue";
const MODELS = "../src/components/settings/ModelsPanel.vue";
const HUB = "../src/components/ExtensionHub.vue";

function mountHub() {
  return shallowMount(ExtensionHub, {
    props: { visible: true },
    global: { stubs: { teleport: true } },
  });
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
});

describe("设置页 · 只保留统一网关", () => {
  it("模型源面板已迁出设置页，统一网关面板在位", () => {
    const src = read(SETTINGS);
    const models = read(MODELS);
    // 设置页只负责容器；统一网关面板已下沉到「模型与 API」分页组件
    expect(models).toContain("ModelGatewayPanel");
    expect(src).not.toContain("GatewaySourcesPanel");
    // 旧「我的模型源」独立区块入口不应再出现在设置页代码里
    expect(src).not.toContain('panel: "gateway-sources"');
  });

  it("旧 ?panel=gateway-sources 深链经 token 别名转统一算力页", () => {
    const src = read(SETTINGS);
    expect(src).toMatch(/route\.query\.panel === "gateway-sources"/);
    expect(src).toMatch(/requestOpenHubTab\("token"\)/);
    expect(src).toMatch(/router\.replace\("\/"\)/);
  });

  it("副脑开关只改 enabled：先读最新配置再合并保存，不重写通道", () => {
    const src = read(MODELS);
    const at = src.indexOf("async function toggleRepair");
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 700);
    expect(body).toMatch(/const cur = await api\.getBrainConfig\(\)/);
    expect(body).toMatch(/api\.saveBrainConfig\(\{ \.\.\.cur, enabled: on \}\)/);
  });
});

describe("扩展中心 · 我的模型源归位", () => {
  it("模型源在算力调度页内，默认收起（open 绑定 false）", () => {
    const src = read(HUB);
    const modelsAt = src.indexOf('v-show="activeTab === \'models\'"');
    const models = src.slice(modelsAt, src.indexOf('v-show="activeTab === \'mcp\'"'));
    expect(models).toContain("ext-sources");
    expect(models).toContain("GatewaySourcesPanel");
    expect(models).toContain("高级 · 默认收起");
    expect(src).toMatch(/const sourcesOpen = ref\(false\)/);
    expect(src).toMatch(/:open="sourcesOpen"/);
  });

  it("默认渲染时模型源折叠块未展开", () => {
    const w = mountHub();
    const sources = w.find("details.ext-sources");
    expect(sources.exists()).toBe(true);
    expect(sources.attributes("open")).toBeUndefined();
    w.unmount();
  });

  it("调度台齿轮 / 私有节点编辑 → 切到算力调度并展开模型源", async () => {
    const w = mountHub();
    expect(w.find(".ext-tab[data-tab='models']").classes()).not.toContain("active");

    w.findComponent(ProviderPoolBlock).vm.$emit("edit-private", "deepseek");
    await flushPromises();

    expect(w.find(".ext-tab[data-tab='models']").classes()).toContain("active");
    const sources = w.find("details.ext-sources");
    expect(sources.attributes("open")).toBeDefined();
    w.unmount();
  });

  it("一键接入内置网关复用已有本机网关条目，不再新增 dsh-free 造成重复", () => {
    const src = read(HUB);
    const at = src.indexOf("async function applyGatewayToBrainConfig()");
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 1200);
    // 复用已存在的本机网关条目（dsh / dsh-free 任一），不再写死 id="dsh-free" 新建一条同址重复
    expect(body).toMatch(/isLocal\(p\.baseUrl\)/);
    expect(body).not.toMatch(/const id = "dsh-free"/);
    // 找不到才回落到默认 id="dsh"，与后端全新安装播种保持一致
    expect(body).toContain('existing?.id || "dsh"');
  });
});
