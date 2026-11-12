// @vitest-environment jsdom
// V6.2.0 高并发 Tab 隔离（Step1 + Step3 + agentStore 互斥锁）逻辑单测：
//   1) 单 Tab 零回归：activeTab 默认 'default'，构建状态落进 activeTab 桶，getter 正确代理；
//   2) 多 Tab 桶隔离：setActiveTab 切换后，各 Tab 的 buildId/日志互不串线；
//   3) 事件精准投递：后端事件只带 buildId，经 Map<buildId, tabId> 路由到所属 Tab（A 日志绝不进 B）；
//   4) disposeTab 回收：清桶 + 清反向映射 + 迟到事件被丢弃（防内存泄漏 / 串线）；
//   5) agentStore 互斥锁：同一时间仅一个 Tab 能运行主脑，release 后可再获取。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useBuildStore } from "../src/stores/build";
import { useTaskStore } from "../src/stores/taskStore";
import { useAgentStore } from "../src/stores/agent";
import type { BuildLog } from "../src/api/events";

// vi.mock 工厂提升到 import 前 → 用 vi.hoisted 提前建 mock，避免 TDZ
const mocks = vi.hoisted(() => {
  const logHandlers: Array<(l: BuildLog) => void> = [];
  const progressHandlers: Array<(p: { buildId: string; stage: string }) => void> = [];
  const doneHandlers: Array<(d: { buildId: string; ok: boolean; code: string; error?: string }) => void> = [];
  return {
    logHandlers,
    progressHandlers,
    doneHandlers,
    readProjectSources: vi.fn(),
    startBuild: vi.fn(),
    apkReady: vi.fn(),
    cancelBuild: vi.fn(),
    getBuildOutput: vi.fn(),
    orchestratorStart: vi.fn(),
    orchestratorCancel: vi.fn(),
  };
});

vi.mock("../src/api/invoke", () => ({
  api: {
    readProjectSources: mocks.readProjectSources,
    startBuild: mocks.startBuild,
    apkReady: mocks.apkReady,
    cancelBuild: mocks.cancelBuild,
    getBuildOutput: mocks.getBuildOutput,
    orchestratorStart: mocks.orchestratorStart,
    orchestratorCancel: mocks.orchestratorCancel,
  },
  errMsg: (e: unknown) => String(e),
}));

vi.mock("../src/api/events", () => ({
  onBuildLog: (h: (l: BuildLog) => void) => {
    mocks.logHandlers.push(h);
    return () => {};
  },
  onBuildProgress: (h: (p: { buildId: string; stage: string }) => void) => {
    mocks.progressHandlers.push(h);
    return () => {};
  },
  onBuildDone: (h: (d: { buildId: string; ok: boolean; code: string; error?: string }) => void) => {
    mocks.doneHandlers.push(h);
    return () => {};
  },
}));

// taskStore 的 bindBackendEvents 用 @tauri-apps/api/event 的 listen 注册 orchestrator://* 事件；
// jsdom 无 Tauri 后端，真实 listen 会 reject（未处理拒绝噪音）。mock 成静默成功。
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

/** 触发某 buildId 的一条后端日志（模拟 build://log 到达） */
function emitLog(buildId: string, line: string) {
  const handler = mocks.logHandlers[0];
  handler?.({ buildId, stream: "stdout", line, ts: Date.now() });
}

beforeEach(() => {
  setActivePinia(createPinia());
  mocks.logHandlers.length = 0;
  mocks.progressHandlers.length = 0;
  mocks.doneHandlers.length = 0;
  mocks.readProjectSources.mockReset().mockResolvedValue({ files: [] });
  mocks.startBuild.mockReset().mockResolvedValue({ ok: true });
  mocks.apkReady.mockReset().mockResolvedValue(true);
  mocks.cancelBuild.mockReset().mockResolvedValue({ ok: true });
  mocks.getBuildOutput.mockReset().mockResolvedValue({ lines: [], alive: false, nextOffset: 0 });
  mocks.orchestratorStart.mockReset().mockResolvedValue({ taskId: "t", accepted: true });
  mocks.orchestratorCancel.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  // 释放 bind() 注册的监听器，避免模块级 unlisteners 串到下一个用例
  try {
    useBuildStore().unbind();
  } catch {
    /* store 可能未初始化，忽略 */
  }
});

describe("Tab 隔离 · 单 Tab 零回归", () => {
  it("activeTab 默认 'default'，getter 代理 activeTab 桶", () => {
    const build = useBuildStore();
    expect(build.activeTabId).toBe("default");
    expect(build.stage).toBe("idle");
    expect(build.buildId).toBeNull();
    expect(build.busy).toBe(false);
  });

  it("单 Tab 启动构建：buildId 落进 activeTab 桶，getter 可见", async () => {
    const build = useBuildStore();
    await build.start("D:/proj");
    expect(build.buildId).not.toBeNull();
    expect(build.stage).toBe("validating");
    expect(build.busy).toBe(true);
    expect(mocks.startBuild).toHaveBeenCalledTimes(1);
  });
});

describe("Tab 隔离 · 多 Tab 桶互不串线", () => {
  it("切换 Tab 后构建状态按桶隔离，A 的构建不影响 B", async () => {
    const build = useBuildStore();
    // Tab A：启动一个构建
    build.setActiveTab("A");
    await build.start("D:/projA");
    const buildIdA = build.buildId;
    expect(buildIdA).not.toBeNull();

    // 切到 Tab B：桶为空（buildId null、stage idle）
    build.setActiveTab("B");
    expect(build.buildId).toBeNull();
    expect(build.stage).toBe("idle");

    // 切回 Tab A：构建状态原样保留（未丢）
    build.setActiveTab("A");
    expect(build.buildId).toBe(buildIdA);
    expect(build.busy).toBe(true);
  });

  it("事件按 buildId 精准投递：A 的日志绝不进 B", async () => {
    const build = useBuildStore();
    await build.bind();
    build.setActiveTab("A");
    await build.start("D:/projA");
    const buildIdA = build.buildId!;
    build.setActiveTab("B");

    // 后端来一条属于 A 的日志 → 应进 A 桶，B 桶保持空
    emitLog(buildIdA, "A 的编译输出");
    expect(build.builds["A"].logs).toHaveLength(1);
    expect(build.builds["A"].logs[0].line).toContain("A 的编译输出");
    expect(build.builds["B"].logs).toHaveLength(0);
  });
});

describe("Tab 隔离 · disposeTab 内存回收", () => {
  it("关闭 Tab 清空桶 + 反向映射，迟到事件被丢弃", async () => {
    const build = useBuildStore();
    await build.bind();
    build.setActiveTab("A");
    await build.start("D:/projA");
    const buildIdA = build.buildId!;
    expect(build.builds["A"]).toBeDefined();

    build.disposeTab("A");
    expect(build.builds["A"]).toBeUndefined();
    // 迟到的日志（映射已清）→ 无人接收，不抛错、不污染其他桶
    emitLog(buildIdA, "迟到的日志");
    expect(build.builds["B"]?.logs?.length ?? 0).toBe(0);
    expect(mocks.cancelBuild).toHaveBeenCalledWith(buildIdA);
  });

  it("taskStore.disposeTab：运行中任务取消主脑并释放互斥锁", () => {
    const task = useTaskStore();
    const agent = useAgentStore();
    task.createTask("任务 A");
    const idA = task.activeTaskId;
    agent.tryAcquireMain(idA);
    task.tasks[idA].status = "thinking";

    task.disposeTab(idA);
    expect(task.tasks[idA]).toBeUndefined();
    expect(agent.mainTabId).toBeNull();
    expect(mocks.orchestratorCancel).toHaveBeenCalledWith(idA);
  });
});

describe("Tab 隔离 · agentStore 主脑互斥锁（过渡方案）", () => {
  it("同一时间仅一个 Tab 可运行主脑；释放后可再获取", () => {
    const agent = useAgentStore();
    expect(agent.tryAcquireMain("A")).toBe(true);
    // B 尝试获取 → 拒绝（A 正在运行）
    expect(agent.tryAcquireMain("B")).toBe(false);
    // A 再次获取自己 → 幂等成功
    expect(agent.tryAcquireMain("A")).toBe(true);
    // A 释放
    agent.releaseMain("A");
    expect(agent.mainTabId).toBeNull();
    // B 现在可获取
    expect(agent.tryAcquireMain("B")).toBe(true);
  });

  it("taskStore.startOrchestrator 在互斥锁被占时拒绝并提示", async () => {
    const task = useTaskStore();
    const agent = useAgentStore();
    task.createTask("任务 A");
    task.createTask("任务 B");
    // 模拟 A 已占用锁（如 A 正在运行主脑）
    agent.tryAcquireMain(task.tasks[Object.keys(task.tasks)[0]].id);
    task.switchTask(task.tasks[Object.keys(task.tasks)[1]].id);

    await task.startOrchestrator("做个计算器", "D:/proj");
    // 被拒绝：未调用后端 orchestratorStart
    expect(mocks.orchestratorStart).not.toHaveBeenCalled();
  });
});

describe("V6.3 · 主脑超时看门狗（Pain2 兜底：输入框绝不锁死）", () => {
  it("主脑启动后事件静默超过 3 分钟 → 强制失败 + 释放互斥锁 + 复位 loading", async () => {
    vi.useFakeTimers();
    const task = useTaskStore();
    const agent = useAgentStore();
    task.createTask("任务 A");
    const idA = task.activeTaskId;

    // 正常路径：拿到锁，orchestratorStart 成功 → 看门狗启动
    const startPromise = task.startOrchestrator("写个 Hello World", "D:/proj");
    await vi.runAllTicks(); // 让 orchestratorStart 的 resolved promise 微任务落地
    await startPromise;

    expect(mocks.orchestratorStart).toHaveBeenCalledWith(idA, "写个 Hello World", "D:/proj");
    expect(task.tasks[idA].status).toBe("thinking");

    // 模拟模型接口挂起：3 分钟内无任何事件 → 看门狗应熔断
    vi.advanceTimersByTime(3 * 60 * 1000 + 20 * 1000);
    expect(task.tasks[idA].status).toBe("error");
    expect(agent.mainTabId).toBeNull(); // 互斥锁已释放，其他 Tab 可接管
    expect(task.watchdogTimer).toBeNull(); // 看门狗已停止

    vi.useRealTimers();
  });

  it("事件持续到达（kickWatchdog）则看门狗不误伤", async () => {
    vi.useFakeTimers();
    const task = useTaskStore();
    const agent = useAgentStore();
    task.createTask("任务 A");
    const idA = task.activeTaskId;

    const startPromise = task.startOrchestrator("写个 Hello World", "D:/proj");
    await vi.runAllTicks();
    await startPromise;

    // 每隔 1 分钟来一个事件（模拟慢但活着的模型流），推进 4 分钟
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(60 * 1000);
      task.kickWatchdog();
    }
    // 未触发熔断：状态仍是 thinking，锁仍被持有
    expect(task.tasks[idA].status).toBe("thinking");
    expect(agent.mainTabId).toBe(idA);
    expect(task.watchdogTimer).not.toBeNull();

    // 收尾：done 事件停掉看门狗
    task.stopWatchdog();
    expect(task.watchdogTimer).toBeNull();
    vi.useRealTimers();
  });
});
