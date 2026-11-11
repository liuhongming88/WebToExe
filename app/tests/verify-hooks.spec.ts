// 验证阶段钩子单测：runVerifyPlugins 纯函数（依赖注入，直测核心逻辑）。
// 覆盖主脑要求的：无插件直通 / ok=false 喂回 / 插件异常判失败；另补超时/全部通过/整体预算。
import { describe, expect, it, vi } from "vitest";
import {
  MAX_VERIFY_RETRIES,
  runVerifyPlugins,
  VERIFY_PLUGIN_TIMEOUT_MS,
  VERIFY_TOTAL_BUDGET_MS,
  verifyEvidenceText,
} from "../src/stores/verifyHooks";

type Deps = Parameters<typeof runVerifyPlugins>[1];

function makeDeps(overrides: Partial<Deps> = {}): Deps {
  return {
    verifiers: [],
    callPlugin: vi.fn(),
    currentType: "web_exe",
    onFail: vi.fn(() => false),
    log: vi.fn(),
    ...overrides,
  };
}

describe("runVerifyPlugins · 验证阶段钩子核心", () => {
  it("无启用 verify 插件 → 直通（true），不调 onFail", async () => {
    const d = makeDeps({ verifiers: [{ id: "v0", name: "禁用插件", enabled: false }] });
    expect(await runVerifyPlugins("dist/app.exe", d)).toBe(true);
    expect(d.onFail).not.toHaveBeenCalled();
  });

  it("有插件返回 ok=false → onFail 被调并带判定文案（喂回修复），返回 false", async () => {
    const d = makeDeps({
      verifiers: [{ id: "v1", name: "冒烟", enabled: true }],
      callPlugin: vi.fn().mockResolvedValue({
        pluginId: "v1",
        id: 1,
        ok: false,
        error: { code: "VERIFY_FAIL", message: "窗口未拉起" },
      }),
    });
    expect(await runVerifyPlugins("dist/app.exe", d)).toBe(false);
    expect(d.onFail).toHaveBeenCalledTimes(1);
    expect(d.onFail).toHaveBeenCalledWith(expect.stringContaining("窗口未拉起"));
    // 证据增强：失败文案应含产物路径 / 构建类型 / 插件名，让 AI 修复有据可依
    expect(d.onFail).toHaveBeenCalledWith(expect.stringContaining("产物路径：dist/app.exe"));
    expect(d.onFail).toHaveBeenCalledWith(expect.stringContaining("构建类型：web_exe"));
    expect(d.onFail).toHaveBeenCalledWith(expect.stringContaining("冒烟"));
  });

  it("插件抛异常 → 判失败但文案标注「执行异常」（插件异常，非产物不合格）", async () => {
    const d = makeDeps({
      verifiers: [{ id: "v1", name: "冒烟", enabled: true }],
      callPlugin: vi.fn().mockRejectedValue(new Error("进程拉起失败")),
    });
    expect(await runVerifyPlugins("dist/app.exe", d)).toBe(false);
    expect(d.onFail).toHaveBeenCalledWith(expect.stringContaining("执行异常"));
  });

  it("插件调用超时（>单插件超时）→ 判失败并标注「插件异常」，不误判产物不合格", async () => {
    const d = makeDeps({
      verifiers: [{ id: "v1", name: "慢插件", enabled: true }],
      // 永不 resolve：触发 Promise.race 超时
      callPlugin: vi.fn().mockImplementation(() => new Promise(() => {})),
      pluginTimeoutMs: 50,
    });
    expect(await runVerifyPlugins("dist/app.exe", d)).toBe(false);
    expect(d.onFail).toHaveBeenCalledWith(expect.stringContaining("插件异常"));
    expect(d.onFail).toHaveBeenCalledWith(expect.stringContaining("超时"));
  });

  it("全部通过 → true，onFail 未被调", async () => {
    const d = makeDeps({
      verifiers: [{ id: "v1", name: "冒烟", enabled: true }],
      callPlugin: vi.fn().mockResolvedValue({ pluginId: "v1", id: 1, ok: true, result: { ok: true } }),
    });
    expect(await runVerifyPlugins("dist/app.exe", d)).toBe(true);
    expect(d.onFail).not.toHaveBeenCalled();
  });

  it("整体预算约束生效：串行插件总耗时不超过预算，超时即熔断短路", async () => {
    const d = makeDeps({
      verifiers: [
        { id: "v1", name: "慢1", enabled: true },
        { id: "v2", name: "慢2", enabled: true },
      ],
      callPlugin: vi.fn().mockImplementation(() => new Promise(() => {})),
      totalBudgetMs: 120,
      pluginTimeoutMs: 50,
    });
    const start = Date.now();
    await runVerifyPlugins("dist/app.exe", d);
    // 首个插件 50ms 超时即短路（不再调 v2），总耗时 ≤ 预算（120ms + 容差）
    expect(Date.now() - start).toBeLessThanOrEqual(200);
    expect(d.onFail).toHaveBeenCalledWith(expect.stringContaining("超时"));
    expect(d.callPlugin).toHaveBeenCalledTimes(1); // v2 未被调：短路生效
  });

  it("契约常量：单插件 2s / 整体 8s / 最多重试 2 次", () => {
    expect(VERIFY_PLUGIN_TIMEOUT_MS).toBe(2000);
    expect(VERIFY_TOTAL_BUDGET_MS).toBe(8000);
    expect(MAX_VERIFY_RETRIES).toBe(2);
  });
});

describe("verifyEvidenceText · 失败回证据（纯函数，移植自 75902fb）", () => {
  it("含产物路径 / 构建类型 / 插件名 / 插件返回详情", () => {
    const t = verifyEvidenceText("dist/app.exe", "cpp17", "冒烟", {
      ok: true,
      error: { message: "窗口秒退" },
      result: { ok: false, error: "退出码 3" },
    });
    expect(t).toContain("dist/app.exe");
    expect(t).toContain("cpp17");
    expect(t).toContain("冒烟");
    expect(t).toContain("退出码 3");
  });

  it("无插件返回 → 标记无返回（不崩）", () => {
    const t = verifyEvidenceText("x.exe", "cpp17", "冒烟");
    expect(t).toContain("（无返回）");
  });
});
