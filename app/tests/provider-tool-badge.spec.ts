// 统一算力调度台 · 工具能力徽标契约
//
// 后端 `gateway/toolprobe.rs` 会每 6 小时探测一次「这个免费模型能不能回 tool_calls」，
// 结果经 `gateway_provider_health` 透出 `tool_support` / `tool_checked_secs_ago`。
// 前端必须把三种状态渲染清楚，否则用户看不出某个模型为什么被跳过：
//   false → 黄色 + [不支持工具]（带 tools 的请求网关不会再路由给它）
//   true  → 工具调用✓
//   null  → 未探测（不代表坏，只是还没测）
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

vi.mock("../src/api/invoke", () => ({
  api: { gatewayProviderHealth: vi.fn() },
}));

import { api } from "../src/api/invoke";
import { useProviderHealthStore } from "../src/stores/providerHealth";

function item(over: Record<string, unknown> = {}) {
  return {
    id: "nvidia/nemotron-3-ultra-550b-a55b:free",
    name: "nemotron-ultra",
    source: "kilo",
    private: false,
    state: "ok",
    latency_ms: 800,
    success: 10,
    total: 10,
    success_rate: 1,
    degraded_secs_left: 0,
    budget_used: 0,
    budget_limit: 0,
    budget_exhausted: false,
    tool_support: null,
    tool_checked_secs_ago: null,
    ...over,
  } as never;
}

async function rowsOf(providers: unknown[]) {
  vi.mocked(api.gatewayProviderHealth).mockResolvedValue({ ok: true, providers, rate: [] } as never);
  const store = useProviderHealthStore();
  await store.refresh();
  return store.rows;
}

describe("统一算力调度台 · 工具能力徽标", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it("探明不支持 tool_calls → 降权黄色 + 明确标注", async () => {
    const rows = await rowsOf([item({ tool_support: false, tool_checked_secs_ago: 30 })]);
    expect(rows[0].tone).toBe("yellow");
    expect(rows[0].label).toContain("[不支持工具]");
    expect(rows[0].toolAgeLabel).toBe("工具能力：刚刚探测");
  });

  it("探明支持 → 保留绿色并打勾", async () => {
    const rows = await rowsOf([item({ tool_support: true, tool_checked_secs_ago: 7200, latency_ms: 900 })]);
    expect(rows[0].tone).toBe("green");
    expect(rows[0].label).toContain("工具调用✓");
    expect(rows[0].toolAgeLabel).toBe("工具能力：2 小时前探测");
  });

  it("没探过不等于坏：灰色且不误标", async () => {
    const rows = await rowsOf([item({ total: 0, success: 0, success_rate: 0, tool_support: null })]);
    expect(rows[0].tone).toBe("gray");
    expect(rows[0].label).not.toContain("[不支持工具]");
    expect(rows[0].toolAgeLabel).toBe("工具能力：未探测");
  });

  it("超过 6 小时要提示待重探", async () => {
    const rows = await rowsOf([item({ tool_support: true, tool_checked_secs_ago: 7 * 3600 })]);
    expect(rows[0].toolAgeLabel).toContain("待重探");
  });

  it("健康度真红（降级/额度用尽）优先于工具降权", async () => {
    const rows = await rowsOf([item({ tool_support: false, budget_exhausted: true })]);
    expect(rows[0].tone).toBe("red");
  });
});
