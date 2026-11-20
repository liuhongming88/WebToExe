// 免费额度大模型判定：与 Token 福利 tab 同口径（welfareEndpoints.ts）。
import { describe, expect, it } from "vitest";
import {
  isFreeTierProvider,
  pickFreeTierProvider,
  WELFARE_API_BASE,
  FREE_TIER_ENDPOINTS,
} from "../src/utils/welfareEndpoints";

describe("welfareEndpoints · 免费额度大模型判定（与 Token 福利 tab 打通）", () => {
  it("福利清单平台 + 真实 Key → 判为免费额度大模型", () => {
    expect(isFreeTierProvider({ id: "siliconflow", baseUrl: "https://api.siliconflow.cn/v1", apiKey: "sk-real" })).toBe(true);
    expect(isFreeTierProvider({ id: "bigmodel", baseUrl: "https://open.bigmodel.cn/api/paas/v4", apiKey: "sk-real" })).toBe(true);
  });

  it("Sensenova（custom/自定义免费额度）→ 判为免费额度大模型", () => {
    expect(isFreeTierProvider({ id: "custom", baseUrl: "https://token.sensenova.cn/v1", apiKey: "sk-TNDV" })).toBe(true);
    expect(isFreeTierProvider({ id: "sensenova", baseUrl: "https://token.sensenova.cn/v1", apiKey: "sk-TNDV" })).toBe(true);
  });

  it("本地免费池网关（127.0.0.1:8787）→ 不算免费额度大模型", () => {
    expect(isFreeTierProvider({ id: "dsh-free", baseUrl: "http://127.0.0.1:8787/v1", apiKey: "sk-free" })).toBe(false);
    expect(isFreeTierProvider({ id: "dsh", baseUrl: "http://127.0.0.1:8787/v1", apiKey: "sk-not-needed" })).toBe(false);
  });

  it("无真实 Key / 占位 Key → 不算（福利平台也需真实 Key）", () => {
    expect(isFreeTierProvider({ id: "siliconflow", baseUrl: "https://api.siliconflow.cn/v1", apiKey: "" })).toBe(false);
    expect(isFreeTierProvider({ id: "siliconflow", baseUrl: "https://api.siliconflow.cn/v1", apiKey: "sk-not-needed" })).toBe(false);
  });

  it("baseUrl 前缀命中福利平台端点（即使 id 不匹配）→ 算", () => {
    expect(isFreeTierProvider({ id: "x", baseUrl: "https://api.siliconflow.cn/v1/", apiKey: "sk-real" })).toBe(true);
  });

  it("pickFreeTierProvider 从列表挑第一个免费额度大模型", () => {
    const list = [
      { id: "dsh-free", baseUrl: "http://127.0.0.1:8787/v1", apiKey: "sk-free" },
      { id: "custom", baseUrl: "https://token.sensenova.cn/v1", apiKey: "sk-TNDV" },
      { id: "siliconflow", baseUrl: "https://api.siliconflow.cn/v1", apiKey: "sk-real" },
    ];
    const picked = pickFreeTierProvider(list);
    expect(picked?.id).toBe("custom");
  });

  it("WELFARE_API_BASE 覆盖福利清单平台且 FREE_TIER_ENDPOINTS 含 Sensenova", () => {
    expect(WELFARE_API_BASE.siliconflow).toBe("https://api.siliconflow.cn/v1");
    expect(FREE_TIER_ENDPOINTS.sensenova).toBe("https://token.sensenova.cn/v1");
    expect(Object.keys(FREE_TIER_ENDPOINTS).length).toBeGreaterThanOrEqual(9);
  });
});
