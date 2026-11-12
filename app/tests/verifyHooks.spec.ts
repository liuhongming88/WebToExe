// P0-4 构建后验证阶段钩子（verify 类型插件）单测：
//   runVerifyHooks 三态（无插件直通 / 全部通过 / 任一失败喂回）+ 失败回证据（产物路径+构建类型+插件返回）。
//   覆盖 8a7f78f 引入的 verify 钩子接线，之前 runVerifyHooks 零单测。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useAgentStore } from "../src/stores/agent";
import { verifyEvidenceText } from "../src/stores/verifyHooks";
import { usePluginStore } from "../src/stores/pluginStore";
import { useBuildStore } from "../src/stores/build";

// useAgentStore 的 state 初始化（pinnedSite / debateUiOn）会读 localStorage，
// Vitest 默认 node 环境无该全局 —— 顶层 stub 一个内存版，幂等，覆盖所有用例。
const memStorage = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => memStorage.get(k) ?? null,
  setItem: (k: string, v: string) => { memStorage.set(k, v); },
  removeItem: (k: string) => { memStorage.delete(k); },
  clear: () => { memStorage.clear(); },
  key: () => null,
  get length() { return memStorage.size; },
});

/** 构造 verify 插件（只填 runVerifyHooks 用到的字段） */
function v(id: string, name: string, enabled = true) {
  return { id, name, type: "verify", enabled } as any;
}
/** 构造 CallPluginResult */
function rp(over: Record<string, unknown> = {}) {
  return { pluginId: "v1", id: 1, ok: true, result: {}, ...over } as any;
}

describe("verifyEvidenceText · 失败回证据（纯函数）", () => {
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

describe("runVerifyHooks · 构建后验证钩子", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("无启用 verify 插件 → 直通 true，不碰失败链路", async () => {
    const store = useAgentStore();
    const onFail = vi.fn();
    store.onBuildFailure = onFail;
    usePluginStore().plugins = [];
    expect(await store.runVerifyHooks("dist/app.exe")).toBe(true);
    expect(onFail).not.toHaveBeenCalled();
  });

  it("全部通过 → true，未喂回失败", async () => {
    const store = useAgentStore();
    const onFail = vi.fn();
    store.onBuildFailure = onFail;
    const plugin = usePluginStore();
    plugin.plugins = [v("v1", "冒烟")];
    plugin.callPlugin = vi.fn(async () => rp({ result: { ok: true } }));
    expect(await store.runVerifyHooks("dist/app.exe")).toBe(true);
    expect(onFail).not.toHaveBeenCalled();
  });

  it("result.ok=false 判定不通过 → false，且喂回证据含产物路径/构建类型/插件返回", async () => {
    const store = useAgentStore();
    const onFail = vi.fn();
    store.onBuildFailure = onFail;
    const plugin = usePluginStore();
    plugin.plugins = [v("v1", "冒烟")];
    plugin.callPlugin = vi.fn(async () =>
      rp({ result: { ok: false, error: "窗口秒退，退出码 3" } }),
    );
    // V6.2.0：currentType 改为 per-tab 桶内字段（getter 只读代理），写入须落进 activeTab 桶
    useBuildStore().builds[useBuildStore().activeTabId].currentType = "cpp17";
    expect(await store.runVerifyHooks("dist/app.exe")).toBe(false);
    expect(onFail).toHaveBeenCalledTimes(1);
    const [stage, detail] = onFail.mock.calls[0];
    expect(stage).toBe("failed");
    expect(detail).toContain("dist/app.exe");
    expect(detail).toContain("cpp17");
    expect(detail).toContain("退出码 3");
  });

  it("r.ok=false（协议层失败）→ false，喂回 error.message 作为证据", async () => {
    const store = useAgentStore();
    const onFail = vi.fn();
    store.onBuildFailure = onFail;
    const plugin = usePluginStore();
    plugin.plugins = [v("v1", "冒烟")];
    plugin.callPlugin = vi.fn(async () =>
      rp({ ok: false, error: { message: "插件进程崩溃" } }),
    );
    expect(await store.runVerifyHooks("dist/app.exe")).toBe(false);
    expect(onFail).toHaveBeenCalledWith("failed", expect.stringContaining("插件进程崩溃"));
  });

  it("callPlugin 返回字符串（调用异常）→ false，喂回异常文案", async () => {
    const store = useAgentStore();
    const onFail = vi.fn();
    store.onBuildFailure = onFail;
    const plugin = usePluginStore();
    plugin.plugins = [v("v1", "冒烟")];
    plugin.callPlugin = vi.fn(async () => "无法连接插件");
    expect(await store.runVerifyHooks("dist/app.exe")).toBe(false);
    expect(onFail).toHaveBeenCalledWith("failed", expect.stringContaining("无法连接插件"));
  });

  it("callPlugin 抛异常 → false，喂回异常信息", async () => {
    const store = useAgentStore();
    const onFail = vi.fn();
    store.onBuildFailure = onFail;
    const plugin = usePluginStore();
    plugin.plugins = [v("v1", "冒烟")];
    plugin.callPlugin = vi.fn(async () => {
      throw new Error("boom");
    });
    expect(await store.runVerifyHooks("dist/app.exe")).toBe(false);
    expect(onFail).toHaveBeenCalledWith("failed", expect.stringContaining("boom"));
  });

  it("禁用插件不计入（enabled=false 不触发验证）", async () => {
    const store = useAgentStore();
    const onFail = vi.fn();
    store.onBuildFailure = onFail;
    const plugin = usePluginStore();
    plugin.plugins = [v("v1", "冒烟", false)];
    plugin.callPlugin = vi.fn(async () => rp({ result: { ok: false, error: "不应调用" } }));
    expect(await store.runVerifyHooks("dist/app.exe")).toBe(true);
    expect(onFail).not.toHaveBeenCalled();
  });
});
