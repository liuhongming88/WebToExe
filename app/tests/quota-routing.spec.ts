// @vitest-environment jsdom
// 免费 / 付费额度路由与失败降级：
//   1) 默认只用免费池，付费渠道未授权时不得进入 auto 候选；
//   2) 授权必须显式，并把用户选择同步给 Rust 网关运行态；
//   3) 免费额度用尽且未授权时，缝合调用直接跳过，保留原始代码与真实报错，不再白烧一轮。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const paidSet = vi.hoisted(() => vi.fn(async (allow: boolean) => ({ ok: true, allow })));
const refine = vi.hoisted(() =>
  vi.fn(async () => ({ ok: true, refined: true, code: "int main() { return 0; }" })),
);

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
  emit: vi.fn(async () => {}),
}));

vi.mock("../src/api/invoke", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/invoke")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      gatewayPaidChannelsSet: paidSet,
      refineCode: refine,
    },
  };
});

import { DAILY_REQUEST_LIMIT, useUsageStore } from "../src/stores/usage";
import { useAgentStore } from "../src/stores/agent";

describe("免费 / 付费额度路由", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    paidSet.mockClear();
    refine.mockClear();
  });

  it("默认不授权付费渠道", () => {
    expect(useUsageStore().allowPaidChannels).toBe(false);
  });

  it("显式授权后同步给网关运行态并持久化", async () => {
    const usage = useUsageStore();
    await usage.setAllowPaidChannels(true);
    expect(paidSet).toHaveBeenCalledWith(true);
    expect(usage.allowPaidChannels).toBe(true);
    expect(localStorage.getItem("webtoexe.gateway.allowPaid")).toBe("1");
  });

  it("网关拒绝授权时回落到免费池", async () => {
    paidSet.mockRejectedValueOnce(new Error("网关未就绪"));
    const usage = useUsageStore();
    await usage.setAllowPaidChannels(true);
    expect(usage.allowPaidChannels).toBe(false);
    expect(usage.note).toContain("免费池");
  });

  it("免费额度用尽且未授权：跳过缝合，直接返回原始代码", async () => {
    const usage = useUsageStore();
    usage.bucket.requests = DAILY_REQUEST_LIMIT;
    const raw = "int main() { // 故意未闭合";
    const out = await useAgentStore().refineCode(raw);
    expect(out).toBe(raw);
    expect(refine).not.toHaveBeenCalled();
  });

  it("已授权付费渠道时仍允许尝试缝合", async () => {
    const usage = useUsageStore();
    usage.bucket.requests = DAILY_REQUEST_LIMIT;
    usage.allowPaidChannels = true;
    const raw = "int main() { // 故意未闭合";
    await useAgentStore().refineCode(raw);
    expect(refine).toHaveBeenCalledOnce();
  });
});
