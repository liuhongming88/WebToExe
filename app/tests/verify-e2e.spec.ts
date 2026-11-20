// verify 钩子 E2E 冒烟：构建成功 → verify 插件判定失败 → 喂回证据 → 修复重试 → 熔断 stop。
// 驱动真实 useAgentStore 状态机的 proceedAfterBuild（onBuildStage("done") 的直接后继，
// 即「构建成功 → 验证钩子」链路核心），stub callPlugin（verify 插件故意判失败）与外部副作用。
// 覆盖主脑收口要求：①喂回证据含产物路径/构建类型/插件返回；②重试 2 次后 stop("failed") 终止。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useAgentStore } from "../src/stores/agent";
import { usePluginStore } from "../src/stores/pluginStore";
import { useBuildStore } from "../src/stores/build";
import { useProjectStore } from "../src/stores/project";

// useAgentStore 的 state 初始化（pinnedSite / debateUiOn）会读 localStorage，
// Vitest 默认 node 环境无该全局 —— 顶层 stub 一个内存版，幂等，覆盖所有用例。
const memStorage = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => memStorage.get(k) ?? null,
  setItem: (k: string, v: string) => {
    memStorage.set(k, v);
  },
  removeItem: (k: string) => {
    memStorage.delete(k);
  },
  clear: () => {
    memStorage.clear();
  },
  key: () => null,
  get length() {
    return memStorage.size;
  },
});

const OUT = "D:/proj/web/dist/WebToExeLhm_6.0.0_x64-setup.exe";

function v(id: string, name: string, enabled = true) {
  return { id, name, type: "verify", enabled } as any;
}
function rp(over: Record<string, unknown> = {}) {
  return { pluginId: "v1", id: 1, ok: true, result: {}, ...over } as any;
}

describe("verify 钩子 E2E 冒烟（主流程）", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("创建 Web 项目 → 构建成功 → verify 失败 → 喂回证据 → 修复重试 2 次 → stop(failed)", async () => {
    const store = useAgentStore();
    const plugin = usePluginStore();
    const buildStore = useBuildStore();
    const project = useProjectStore();

    // 1. 创建 Web 项目（项目根）
    project.root = "D:/proj/web";

    // 2. 构建成功状态：产物绝对路径 + 构建类型
    // V6.2.0：done/currentType 改为 per-tab 桶内字段（getter 只读代理），写入须落进 activeTab 桶
    const tab = buildStore.builds[buildStore.activeTabId];
    tab.done = {
      ok: true,
      outputPath: OUT,
      code: "SUCCESS",
      terminalReason: undefined,
    } as any;
    tab.currentType = "web_exe";

    // 3. verify 插件：故意判定失败（窗口秒退）
    plugin.plugins = [v("v1", "冒烟")];
    plugin.callPlugin = vi.fn(async () =>
      rp({ result: { ok: false, error: "窗口秒退，退出码 3" } }),
    );

    // 4. spy 外部副作用：onBuildFailure（记录喂回证据，不执行深层修复）、stop（记录熔断终止）
    const onBuildFailureSpy = vi
      .spyOn(store, "onBuildFailure")
      .mockResolvedValue(undefined as any);
    const stopSpy = vi.spyOn(store, "stop").mockImplementation((() => {}) as any);
    // 隔离「自动接管到开发者模式」特性，专注验证 verify 硬熔断 → stop("failed") 主链路。
    vi.spyOn(store, "autoTakeoverToDev").mockResolvedValue(false);

    // 5. 第 1 轮：触发构建成功后的验证链路（proceedAfterBuild → runVerifyHooks）
    await store.proceedAfterBuild(OUT);
    expect(store.verifyFailCount).toBe(1);
    expect(plugin.callPlugin).toHaveBeenCalledTimes(1);
    // 喂回证据：onBuildFailure detailOverride 含产物路径 / 构建类型 / 插件返回
    expect(onBuildFailureSpy).toHaveBeenCalledTimes(1);
    expect(onBuildFailureSpy).toHaveBeenCalledWith("failed", expect.stringContaining(OUT));
    expect(onBuildFailureSpy).toHaveBeenCalledWith("failed", expect.stringContaining("web_exe"));
    expect(onBuildFailureSpy).toHaveBeenCalledWith("failed", expect.stringContaining("退出码 3"));

    // 6. 第 2 轮：修复后重新构建成功 → 再 verify 失败 → verifyFailCount=2
    await store.proceedAfterBuild(OUT);
    expect(store.verifyFailCount).toBe(2);

    // 7. 第 3 轮：构建成功 → runVerifyHooks 顶部熔断（verifyFailCount>=2）→ stop("failed")
    await store.proceedAfterBuild(OUT);
    expect(stopSpy).toHaveBeenCalledWith("failed", expect.stringContaining("验证多次未通过"));
    expect(plugin.callPlugin).toHaveBeenCalledTimes(2); // 熔断后不再调 verify（不烧 token）
    expect(store.verifyFailCount).toBe(2); // 保持 2，未再递增
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });

  it("verify 全部通过 → verifyFailCount 清零，不喂回失败", async () => {
    const store = useAgentStore();
    const plugin = usePluginStore();
    const buildStore = useBuildStore();
    // V6.2.0：currentType 写入落进 activeTab 桶
    buildStore.builds[buildStore.activeTabId].currentType = "web_exe";
    plugin.plugins = [v("v1", "冒烟")];
    plugin.callPlugin = vi.fn(async () => rp({ result: { ok: true } }));
    const onBuildFailureSpy = vi
      .spyOn(store, "onBuildFailure")
      .mockResolvedValue(undefined as any);
    // 预置 1 次失败残留（模拟上次失败、本轮修复后通过）
    store.verifyFailCount = 1;
    const ok = await store.runVerifyHooks(OUT);
    expect(ok).toBe(true);
    expect(store.verifyFailCount).toBe(0); // 全部通过清零
    expect(onBuildFailureSpy).not.toHaveBeenCalled();
  });
});
