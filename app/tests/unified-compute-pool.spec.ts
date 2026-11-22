// @vitest-environment jsdom
// 统一算力调度台：私有身份、Key 脱敏、齿轮留在扩展中心展开我的模型源
import { beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { flushPromises, mount, shallowMount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";

const mocks = vi.hoisted(() => ({
  healthGet: vi.fn(),
  probeGet: vi.fn(),
  routerPush: vi.fn(),
}));

vi.mock("vue-router", () => ({
  useRouter: () => ({ push: mocks.routerPush }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../src/api/invoke", () => {
  const known = {
    gatewayProviderHealth: mocks.healthGet,
    gatewayProbeProvider: mocks.probeGet,
  };
  return {
    api: new Proxy(known, {
      get: (target, prop: string) =>
        prop in target
          ? target[prop as keyof typeof known]
          : vi.fn().mockResolvedValue({}),
    }),
    errMsg: (e: unknown) => String(e),
  };
});

import ProviderPoolBlock from "../src/components/hub/ProviderPoolBlock.vue";
import ExtensionHub from "../src/components/ExtensionHub.vue";

function healthPayload() {
  return {
    ok: true,
    note: "2 个算力节点（含私有）",
    providers: [
      {
        id: "gpt-oss-120b",
        name: "GPT-OSS 120B",
        source: "ovh",
        private: false,
        channel_id: null,
        score: 1000,
        success_rate: 1,
        latency_ms: 0,
        success: 0,
        total: 0,
        state: "unknown",
        degraded_secs_left: 0,
        last_error: null,
        budget_used: 12_000,
        budget_limit: 40_000,
        budget_exhausted: false,
      },
      {
        id: "deepseek-chat",
        name: "DeepSeek 官方",
        source: "custom",
        private: true,
        channel_id: "deepseek",
        score: 1000,
        success_rate: 1,
        latency_ms: 0,
        success: 0,
        total: 0,
        state: "unknown",
        degraded_secs_left: 0,
        last_error: null,
        budget_used: 0,
        budget_limit: 0,
        budget_exhausted: false,
        // 异常冗余字段也不能被调度台渲染；正式后端快照根本不会返回这些字段。
        apiKey: "sk-must-never-render",
        endpoint: "https://api.deepseek.com/v1/chat/completions",
      },
    ],
    rate: [
      { id: "gpt-oss-120b", used: 0, limit: 20, window_secs: 60, reset_in_secs: 60, exhausted: false },
      { id: "deepseek-chat", used: 0, limit: 20, window_secs: 60, reset_in_secs: 60, exhausted: false },
    ],
  };
}

beforeEach(() => {
  mocks.healthGet.mockReset();
  mocks.healthGet.mockResolvedValue(healthPayload());
  mocks.probeGet.mockReset();
  mocks.routerPush.mockReset();
  setActivePinia(createPinia());
});

describe("统一算力调度台", () => {
  it("私有节点置顶并发光标记，内置节点明确区分，绝不渲染 Key 或上游地址", async () => {
    const w = mount(ProviderPoolBlock);
    await flushPromises();

    expect(w.text()).toContain("统一算力调度台");
    expect(w.text()).toContain("用户私有");
    expect(w.text()).toContain("系统内置");
    expect(w.findAll(".private-tag")).toHaveLength(1);
    const rows = w.findAll(".pool-row:not(.pool-row-head)");
    expect(rows[0].text()).toContain("DeepSeek 官方");
    expect(rows[1].text()).toContain("GPT-OSS 120B");
    expect(w.html()).not.toContain("sk-must-never-render");
    expect(w.html()).not.toContain("api.deepseek.com");
    expect(w.findAll(".node-edit")).toHaveLength(1);

    await w.find(".node-edit").trigger("click");
    expect(w.emitted("edit-private")).toEqual([["deepseek"]]);
    w.unmount();
  });

  it("厂商日额度用尽时标红并提示自动换渠道（私有源默认不限）", async () => {
    const payload = healthPayload();
    payload.providers[0].budget_used = 40_000;
    payload.providers[0].budget_exhausted = true;
    mocks.healthGet.mockResolvedValue(payload);

    const w = mount(ProviderPoolBlock);
    await flushPromises();

    const rows = w.findAll(".pool-row:not(.pool-row-head)");
    // 私有节点置顶，内置 OVH 在第二行
    expect(rows[1].text()).toContain("40k/40k");
    expect(rows[1].text()).toContain("今日渠道额度已用尽");
    expect(rows[1].classes()).toContain("tone-red");
    // 私有渠道默认不限额度
    expect(rows[0].text()).toContain("不限");
    w.unmount();
  });

  it("齿轮留在扩展中心：切到 Token 福利并展开我的模型源", async () => {
    const w = shallowMount(ExtensionHub, {
      props: { visible: true },
      global: {
        stubs: {
          teleport: true,
          ProviderPoolBlock: {
            template: "<button class='pool-stub' @click=\"$emit('edit-private', 'deepseek')\">编辑</button>",
          },
        },
      },
    });
    await w.find(".pool-stub").trigger("click");
    await flushPromises();
    await nextTick();

    // 模型源已迁到扩展中心：不再关闭弹层、不再跳全局设置
    expect(w.emitted("update:visible")).toBeUndefined();
    expect(mocks.routerPush).not.toHaveBeenCalled();
    expect((w.find(".ext-section-token").element as HTMLElement).style.display).not.toBe("none");
    const sources = w.find("details.ext-sources");
    expect(sources.exists()).toBe(true);
    // 默认收起，但齿轮/编辑入口会显式展开
    expect(sources.attributes("open")).toBeDefined();
  });

  it("头部 ⚙ 配置按钮只要图标（悬停提示去向），点击携带空渠道 id 跳模型与 API 分页", async () => {
    const w = mount(ProviderPoolBlock);
    await flushPromises();

    const cfg = w.find(".pool-config-btn");
    expect(cfg.exists()).toBe(true);
    expect(cfg.text()).toBe("⚙");
    expect(cfg.attributes("title")).toContain("模型与 API");
    await cfg.trigger("click");
    expect(w.emitted("edit-private")).toEqual([[""]]);
    w.unmount();
  });

  it("每行 🔌 测试连接：实测连通变 ✅，失败变 ❌，详情进悬停提示", async () => {
    mocks.probeGet.mockResolvedValue({ ok: true, conclusive: true, latencyMs: 123, status: 200, error: null });
    const w = mount(ProviderPoolBlock);
    await flushPromises();

    const rows = w.findAll(".pool-row:not(.pool-row-head)");
    expect(rows).toHaveLength(2);
    // 每行都有测试按钮（私有行同时保留 ⚙）
    expect(w.findAll(".node-test")).toHaveLength(2);
    expect(rows[0].find(".node-test").text()).toBe("🔌");

    await rows[0].find(".node-test").trigger("click");
    await flushPromises();
    expect(mocks.probeGet).toHaveBeenCalledWith("deepseek-chat");
    expect(rows[0].find(".node-test").text()).toBe("✅");
    expect(rows[0].find(".node-test").attributes("title")).toContain("连接正常 · 123ms");

    // 第二行实测失败：❌ + 错误进悬停提示
    mocks.probeGet.mockResolvedValue({ ok: false, conclusive: true, latencyMs: 8000, status: null, error: "连接超时" });
    await rows[1].find(".node-test").trigger("click");
    await flushPromises();
    expect(mocks.probeGet).toHaveBeenCalledWith("gpt-oss-120b");
    expect(rows[1].find(".node-test").text()).toBe("❌");
    expect(rows[1].find(".node-test").attributes("title")).toContain("连接失败：连接超时");
    w.unmount();
  });
});
