import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  endpoints: vi.fn(),
  scan: vi.fn(),
  probe: vi.fn(),
}));

vi.mock("../src/api/invoke", () => ({
  api: {
    cruiseStatus: (...a: unknown[]) => mocks.status(...a),
    cruiseEndpoints: (...a: unknown[]) => mocks.endpoints(...a),
    cruiseScanNow: (...a: unknown[]) => mocks.scan(...a),
    cruiseProbe: (...a: unknown[]) => mocks.probe(...a),
    cruiseClaim: vi.fn(),
    cruiseEvents: vi.fn(),
  },
  errMsg: (e: unknown) => String(e),
}));

import { useCruiseStore } from "../src/stores/cruise";

const ENDPOINTS = [
  {
    id: "disc-a",
    name: "free-proxy",
    endpoint: "https://a.example.com/v1/chat/completions",
    modelsUrl: "https://a.example.com/v1/models",
    source: "discovered",
    hasKey: false,
    foundAt: "2026-11-25T10:00:00Z",
    verified: true,
    repo: "owner/free-api",
  },
  {
    id: "disc-b",
    name: "backup-proxy",
    endpoint: "https://b.example.com/v1/chat/completions",
    modelsUrl: "https://b.example.com/v1/models",
    source: "discovered",
    hasKey: true,
    foundAt: "2026-11-25T09:00:00Z",
    verified: false,
    repo: "owner/llm-proxy",
  },
];

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  mocks.status.mockResolvedValue({
    engine_online: true,
    healthy: 3,
    degraded: 1,
    total: 4,
    discovered: 1,
    discovered_total: 2,
    seconds_since_last_scan: 120,
    scan_allowed: true,
    events: [],
    stats: { date: "2026-11-25", pools_found: 2, pools_verified: 1 },
  });
  mocks.endpoints.mockResolvedValue({ ok: true, endpoints: ENDPOINTS });
  mocks.scan.mockResolvedValue({ ok: true, report: { new_found: 2, new_verified: 1 } });
  mocks.probe.mockResolvedValue({ ok: true, recovered: 1 });
});

describe("免 Token 端点爬取入口（cruise store）", () => {
  it("loadEndpoints 拉取端点明细（含探活状态 / 是否带 Key）", async () => {
    const s = useCruiseStore();
    await s.loadEndpoints();
    expect(mocks.endpoints).toHaveBeenCalledTimes(1);
    expect(s.endpoints).toHaveLength(2);
    expect(s.endpoints[0].verified).toBe(true);
    expect(s.endpoints[1].hasKey).toBe(true);
  });

  it("立即爬取后同时刷新统计状态与端点明细", async () => {
    const s = useCruiseStore();
    await s.scanNow(true);
    expect(mocks.scan).toHaveBeenCalledWith(true);
    expect(mocks.status).toHaveBeenCalledTimes(1);
    expect(mocks.endpoints).toHaveBeenCalledTimes(1);
    expect(s.discoveredTotal).toBe(2);
  });

  it("逐条复探后刷新端点明细（verified 状态可能变化）", async () => {
    const s = useCruiseStore();
    await s.probeNode("disc-b");
    expect(mocks.probe).toHaveBeenCalledWith("disc-b");
    expect(mocks.endpoints).toHaveBeenCalledTimes(1);
  });

  it("端点接口失败时保留已有明细，只记录错误提示", async () => {
    const s = useCruiseStore();
    await s.loadEndpoints();
    mocks.endpoints.mockRejectedValueOnce(new Error("gateway offline"));
    await s.loadEndpoints();
    expect(s.endpoints).toHaveLength(2);
    expect(s.lastError).toContain("gateway offline");
  });
});
