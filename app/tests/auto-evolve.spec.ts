// L7 启动自动进化：纯决策 + 配置开关 + test 环境绝不打真实 IPC。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  maybeAutoEvolve,
  planAutoEvolve,
  readAutoEvolveConfig,
  resetAutoEvolveConfig,
  writeAutoEvolveConfig,
} from "../src/utils/autoEvolve";

describe("planAutoEvolve · 缺口信号决策", () => {
  it("沙箱还在的活跃会话 → 续跑同一目标（断点续跑优先）", () => {
    const plan = planAutoEvolve({
      session: { id: "session-1", state: "testing", brief: "修复 A", error: null },
    });
    expect(plan).toMatchObject({ brief: "修复 A", source: "resume", key: "resume:session-1" });
  });

  it("失败会话 → 重试同一目标", () => {
    const plan = planAutoEvolve({
      session: { id: "session-2", state: "failed", brief: "修复 B", error: "模型不可达" },
    });
    expect(plan).toMatchObject({ brief: "修复 B", source: "retry" });
  });

  it("沙箱已丢失的幽灵会话 → 不重试（重试也白跑）", () => {
    const plan = planAutoEvolve({
      session: {
        id: "session-3",
        state: "failed",
        brief: "修复 C",
        error: "影子沙箱已丢失（可能被磁盘清理或上次异常退出）",
      },
    });
    expect(plan).toBeNull();
  });

  it("上次自动回路失败且带具体报错 → 用同一目标重试", () => {
    const plan = planAutoEvolve({
      lastAuto: {
        sessionId: "session-x",
        brief: "修复 D",
        ok: false,
        lastError: "达到步数上限（16）仍未编译通过",
      },
    });
    expect(plan).toMatchObject({ brief: "修复 D", source: "retry" });
  });

  it("上次已通过 → 不触发", () => {
    const plan = planAutoEvolve({
      lastAuto: { sessionId: "session-x", brief: "修复 E", ok: true, lastError: null },
    });
    expect(plan).toBeNull();
  });

  it("会话停在 mutating 但同一会话已 finish 通过 → 不当作断点重跑", () => {
    const plan = planAutoEvolve({
      session: { id: "session-ok", state: "mutating", brief: "已完成的目标", error: null },
      lastAuto: { sessionId: "session-ok", brief: "已完成的目标", ok: true, lastError: null },
    });
    expect(plan).toBeNull();
  });

  it("Eval 回归（≥2 分）→ 生成修复评测回归的目标，并带上关键文件线索", () => {
    const plan = planAutoEvolve({
      evalRegression: { hash: "h1", delta: -3, reason: "evolved 更差" },
    });
    expect(plan?.source).toBe("eval");
    expect(plan?.brief).toContain("评测回归");
    expect(plan?.brief).toContain("evalRunTask.ts");
    expect(plan?.brief).toContain("devmode.ts");
    expect(plan?.key).toBe("eval:h1:-3");
  });

  it("回归幅度不足 2 分 → 不冒险，不触发", () => {
    const plan = planAutoEvolve({
      evalRegression: { hash: "h1", delta: -1, reason: "基本持平" },
    });
    expect(plan).toBeNull();
  });

  it("没有任何信号 → 只待命", () => {
    expect(planAutoEvolve({})).toBeNull();
  });
});

describe("autoEvolve 配置", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    resetAutoEvolveConfig();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("默认开启，但真正触发还要求开发者自举模式（由调用方把关）", () => {
    const cfg = readAutoEvolveConfig();
    expect(cfg.enabled).toBe(true);
    expect(cfg.lastAt).toBe(0);
  });

  it("写入后可读回；关闭开关生效", () => {
    writeAutoEvolveConfig({ enabled: false, lastAt: 123, lastKey: "resume:x" });
    const cfg = readAutoEvolveConfig();
    expect(cfg).toEqual({ enabled: false, lastAt: 123, lastKey: "resume:x" });
  });

  it("配置损坏时回退默认值，不抛异常", () => {
    localStorage.setItem("__wte_auto_evolve", "{ not json");
    expect(readAutoEvolveConfig().enabled).toBe(true);
  });
});

describe("maybeAutoEvolve · 测试环境守门", () => {
  it("test 环境直接跳过，绝不调用 IPC / 模型", async () => {
    const out = await maybeAutoEvolve();
    expect(out.ran).toBe(false);
    expect(out.reason).toContain("test");
  });
});
