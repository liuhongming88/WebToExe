// @vitest-environment jsdom
// V8.6：分派必须真的消费健康度（此前 rankProviders/dispatchJobModels 只有定义、没人调用）。
import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useDevmodeStore } from "../src/stores/devmode";
import { useProviderHealthStore, type ProviderRow } from "../src/stores/providerHealth";
import { useUsageStore } from "../src/stores/usage";

function row(id: string, success_rate: number, latency_ms: number, score: number | null): ProviderRow {
  return {
    id,
    name: id,
    source: "test",
    private: false,
    channel_id: null,
    score,
    success_rate,
    latency_ms,
    success: 10,
    total: 10,
    state: "healthy",
    degraded_secs_left: 0,
    last_error: null,
    budget_used: 0,
    budget_limit: 0,
    budget_exhausted: false,
    rateUsed: 0,
    rateLimit: 20,
    rateResetIn: 0,
    rateExhausted: false,
    tone: "green",
    label: "",
  } as ProviderRow;
}

describe("开发者岗位分派消费健康度", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("按分数/成功率/延迟把最好的模型给 coder，并写清理由", async () => {
    const health = useProviderHealthStore();
    // 顺序故意打乱：强模型排后面，验证不是按原顺序拿
    health.rows = [
      row("weak-model", 0.7, 1800, 5),
      row("best-model", 1, 260, 9.6),
      row("mid-model", 0.95, 600, 9),
    ];
    const dev = useDevmodeStore();
    await dev.refreshTeamDispatch();

    expect(dev.dispatchModels.coder).toBe("best-model");
    expect(dev.dispatchNote).toContain("best-model");
    expect(dev.dispatchNote).toContain("100%");
    expect(dev.dispatchNote).toContain("260ms");
    // 低权重岗位也不至于拿到最差模型
    expect(dev.dispatchModels.chat).not.toBe("weak-model");
  });

  it("健康度为空时保持 auto，不阻断任务", async () => {
    useProviderHealthStore().rows = [];
    const dev = useDevmodeStore();
    await dev.refreshTeamDispatch();
    expect(dev.dispatchModels).toEqual({});
    expect(dev.dispatchNote).toContain("auto");
  });

  it("降级 / 频控打满的渠道不参与分派", async () => {
    const health = useProviderHealthStore();
    const bad = row("bad-model", 1, 100, 10);
    bad.state = "degraded";
    const capped = row("capped-model", 1, 120, 9.9);
    capped.rateExhausted = true;
    health.rows = [bad, capped, row("ok-model", 0.9, 500, 8)];
    const dev = useDevmodeStore();
    await dev.refreshTeamDispatch();
    expect(Object.values(dev.dispatchModels)).not.toContain("bad-model");
    expect(Object.values(dev.dispatchModels)).not.toContain("capped-model");
    expect(dev.dispatchModels.coder).toBe("ok-model");
  });

  // 真机事故回归：硅基流动 Key 欠费（上游 402），但健康分虚高到 1000，
  // 岗位分派把它派给 coder → 主通道直接 502、流水线停摆。
  // 未授权付费渠道时，私有节点必须与网关 auto 同口径：不进候选。
  it("未授权付费渠道时私有节点不参与分派，只用内置免费池", async () => {
    const health = useProviderHealthStore();
    const paid = row("deepseek-ai/DeepSeek-V3", 1, 0, 1000);
    paid.private = true;
    paid.channel_id = "siliconflow";
    health.rows = [paid, row("Qwen3.5-397B-A17B", 0.95, 800, 9.2)];
    const usage = useUsageStore();
    usage.allowPaidChannels = false;

    const dev = useDevmodeStore();
    await dev.refreshTeamDispatch();

    expect(Object.values(dev.dispatchModels)).not.toContain("deepseek-ai/DeepSeek-V3");
    expect(dev.dispatchModels.coder).toBe("Qwen3.5-397B-A17B");
    expect(dev.dispatchNote).toContain("仅免费池");
  });

  it("授权付费渠道后私有节点重新进入候选", async () => {
    const health = useProviderHealthStore();
    const paid = row("deepseek-ai/DeepSeek-V3", 1, 0, 1000);
    paid.private = true;
    paid.channel_id = "siliconflow";
    health.rows = [paid, row("Qwen3.5-397B-A17B", 0.95, 800, 9.2)];
    const usage = useUsageStore();
    usage.allowPaidChannels = true;

    const dev = useDevmodeStore();
    await dev.refreshTeamDispatch();

    expect(dev.dispatchModels.coder).toBe("deepseek-ai/DeepSeek-V3");
  });

  // 真机事故回归（用户 2026-12-04）：开发者模式已配置自己的 API，
  // 却被健康度分派塞进免费池模型，表现为「先去免费逛一圈再去 API」。
  // 已配置 API 时必须直连，免费池只能在主通道失败/无额度后由降级链兜底。
  it("已配置 API 时直连用户通道，不被免费池岗位模型覆盖", async () => {
    const health = useProviderHealthStore();
    health.rows = [row("free-pool-model", 1, 80, 1000)];
    const dev = useDevmodeStore();
    dev.apiEnabled = true;
    dev.gateway = { baseUrl: "https://api.example.com/v1", model: "my-model", apiKey: "sk-test" };

    await dev.refreshTeamDispatch();

    expect(dev.dispatchModels).toEqual({});
    expect(dev.dispatchNote).toBe("直连用户 API");
  });
});
