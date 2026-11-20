// @vitest-environment jsdom
// V8.6：分派必须真的消费健康度（此前 rankProviders/dispatchJobModels 只有定义、没人调用）。
import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useDevmodeStore } from "../src/stores/devmode";
import { useProviderHealthStore, type ProviderRow } from "../src/stores/providerHealth";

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
});
