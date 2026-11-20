// @vitest-environment jsdom
// V8.1 我的模型源 · 多源聚合面板：加载、私有 Key 保存语义、外部 Key 展示
import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

const upstreamsGet = vi.fn();
const upstreamsSave = vi.fn();
const externalKeyGet = vi.fn();

vi.mock("../src/api/invoke", () => ({
  api: {
    gatewayUpstreamsGet: (...args: unknown[]) => upstreamsGet(...args),
    gatewayUpstreamsSave: (...args: unknown[]) => upstreamsSave(...args),
    gatewayExternalKeyGet: (...args: unknown[]) => externalKeyGet(...args),
    gatewayExternalKeyRotate: vi.fn().mockResolvedValue({ ok: true, key: "new", baseUrl: "", model: "auto" }),
  },
  errMsg: (e: unknown) => String(e),
}));

import GatewaySourcesPanel from "../src/components/GatewaySourcesPanel.vue";

const BASE = "http://127.0.0.1:8787/v1";

function payload(channels: unknown[] = []) {
  return { ok: true, path: "C:/Users/x/AppData/Roaming/WebToExeLhm/upstreams.json", channels, poolCount: 31, port: 8787, baseUrl: BASE };
}

beforeEach(() => {
  upstreamsGet.mockReset();
  upstreamsSave.mockReset();
  externalKeyGet.mockReset();
  externalKeyGet.mockResolvedValue({ ok: true, key: "wte-abcdef1234567890", baseUrl: BASE, model: "auto" });
});

describe("GatewaySourcesPanel", () => {
  it("加载已有私有源：展示聚合模型数、Key 加密徽标与模型列表", async () => {
    upstreamsGet.mockResolvedValue(
      payload([
        {
          id: "my-ds",
          endpoint: "https://api.deepseek.com/v1/chat/completions",
          priority: 0,
          hasKey: true,
          models: [{ id: "deepseek-chat" }],
        },
      ]),
    );
    const w = mount(GatewaySourcesPanel);
    await flushPromises();
    expect(w.text()).toContain("31");
    expect(w.text()).toContain("Key 已加密保存");
    const models = w.find("textarea").element as HTMLTextAreaElement;
    expect(models.value).toContain("deepseek-chat");
  });

  it("新填私有 Key：保存时透传明文，保存后输入框立即清空", async () => {
    upstreamsGet.mockResolvedValue(
      payload([
        { id: "blank", endpoint: "https://a.example.com/v1/chat/completions", priority: 0, hasKey: false, models: [{ id: "m1" }] },
      ]),
    );
    upstreamsSave.mockResolvedValue({ ok: true, path: "p", count: 1, poolCount: 31 });
    const w = mount(GatewaySourcesPanel);
    await flushPromises();

    const keyInput = w.find('input[type="password"]');
    await keyInput.setValue("sk-secret");
    await w.find(".gs-btn.primary").trigger("click");
    await flushPromises();

    expect(upstreamsSave).toHaveBeenCalledTimes(1);
    const sent = upstreamsSave.mock.calls[0][0] as { apiKey?: string; models: { id: string }[] }[];
    expect(sent[0].apiKey).toBe("sk-secret");
    expect(sent[0].models.map((m) => m.id)).toEqual(["m1"]);
    expect((keyInput.element as HTMLInputElement).value).toBe("");
  });

  it("未改动 Key：不在保存载荷里出现 apiKey（后端沿用已存引用）", async () => {
    upstreamsGet.mockResolvedValue(
      payload([
        { id: "my-ds", endpoint: "https://api.deepseek.com/v1/chat/completions", priority: 0, hasKey: true, models: [{ id: "deepseek-chat" }] },
      ]),
    );
    upstreamsSave.mockResolvedValue({ ok: true, path: "p", count: 1, poolCount: 31 });
    const w = mount(GatewaySourcesPanel);
    await flushPromises();
    await w.find(".gs-btn.primary").trigger("click");
    await flushPromises();

    const sent = upstreamsSave.mock.calls[0][0] as { apiKey?: string }[];
    expect(sent[0].apiKey).toBeUndefined();
    // 外部固定 Key 脱敏展示（不整串暴露）
    expect(w.text()).toContain("wte-abcdef");
    expect(w.text()).not.toContain("wte-abcdef1234567890");
  });

  it("协议选择：Anthropic 渠道回填并在保存时透传 apiKind", async () => {
    upstreamsGet.mockResolvedValue(
      payload([
        {
          id: "local-claude",
          endpoint: "http://127.0.0.1:8080/v1/messages",
          apiKind: "anthropic",
          priority: 0,
          hasKey: false,
          models: [{ id: "claude-3-5-sonnet-20241022" }],
        },
        {
          id: "my-ds",
          endpoint: "https://api.deepseek.com/v1/chat/completions",
          priority: 1,
          hasKey: false,
          models: [{ id: "deepseek-chat" }],
        },
      ]),
    );
    upstreamsSave.mockResolvedValue({ ok: true, path: "p", count: 2, poolCount: 32 });
    const w = mount(GatewaySourcesPanel);
    await flushPromises();

    // 第一张卡片（协议下拉）应回填 anthropic；未声明协议的渠道默认 openai
    const protocol = w.findAll("select")[0].element as HTMLSelectElement;
    expect(protocol.value).toBe("anthropic");

    await w.find(".gs-btn.primary").trigger("click");
    await flushPromises();
    const sent = upstreamsSave.mock.calls[0][0] as { apiKind?: string }[];
    expect(sent[0].apiKind).toBe("anthropic");
    expect(sent[1].apiKind).toBe("openai");
  });

  it("接收调度台带来的渠道 id：展开后精确高亮对应私有源", async () => {
    upstreamsGet.mockResolvedValue(
      payload([
        { id: "deepseek", endpoint: "https://api.deepseek.com/v1/chat/completions", priority: 0, hasKey: true, models: [{ id: "deepseek-chat" }] },
        { id: "zhipu", endpoint: "https://open.bigmodel.cn/api/paas/v4/chat/completions", priority: 1, hasKey: true, models: [{ id: "glm-4-flash" }] },
      ]),
    );
    const w = mount(GatewaySourcesPanel, { props: { focusChannel: "deepseek" } });
    await flushPromises();

    expect(w.find("#gateway-source-deepseek").classes()).toContain("gs-card-focused");
    expect(w.find("#gateway-source-zhipu").classes()).not.toContain("gs-card-focused");
  });
});
