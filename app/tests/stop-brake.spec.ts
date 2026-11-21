// 物理急刹车回归：停止键必须「立刻解冻 + 作废本轮 + 真调后端停进程」，而不是只置协作标志。
import { describe, expect, it, vi, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const { abortTask } = vi.hoisted(() => ({
  abortTask: vi.fn(async () => ({ killed: ["build.exe"], skipped: [] })),
}));

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {
    abortTask,
    readProjectFiles: async () => ({ files: [], truncated: false }),
    writeCode: async () => ({ entryPath: "", files: [], backup: null, selfUpdate: false }),
  },
}));

import { runModelToolLoop, type ModelChatFn } from "../src/stores/toolLoop";
import { useDevmodeStore } from "../src/stores/devmode";
import { useTaskQueueStore } from "../src/stores/taskQueue";

beforeEach(() => {
  setActivePinia(createPinia());
  abortTask.mockClear();
});

describe("物理急刹车 · cancelCurrent", () => {
  it("停止 = 作废本轮令牌 + 立刻解冻 UI + 调后端停进程 + 日志出现「正在中止」", async () => {
    const dev = useDevmodeStore();
    dev.busy = true;
    const before = dev.runSeq;

    dev.cancelCurrent();

    // 1) 立刻解冻：按钮/输入框不再被 busy 锁住（不必等 150 秒）
    expect(dev.busy).toBe(false);
    // 2) 令牌作废：迟到结果一律丢弃
    expect(dev.runSeq).toBe(before + 1);
    // 3) 日志立刻可见
    expect(dev.lines.some((l) => l.text.includes("正在中止"))).toBe(true);
    // 4) 真去停后端进程，而不是只置标志
    expect(abortTask).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(dev.lines.some((l) => l.text.includes("已中止本轮"))).toBe(true);
    });
    // 5) 协作标志同时置上，排队任务一并取消
    expect(useTaskQueueStore().cancelRequested).toBe(true);
  });
});

describe("物理急刹车 · 工具闭环感知令牌", () => {
  it("isAborted 在轮次边界命中即停，不再发起下一轮模型请求", async () => {
    let aborted = false;
    let calls = 0;
    const chat: ModelChatFn = async () => {
      calls++;
      aborted = true; // 模拟「模型请求过程中用户点了停止」
      return { ok: true, content: "thinking", tool_calls: [], model: "fake" };
    };
    const r = await runModelToolLoop({
      system: "sys",
      user: "写个计算器",
      root: "D:/proj",
      language: "cpp",
      chat,
      isAborted: () => aborted,
      maxTurns: 4,
    });
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("canceled");
    expect(calls).toBe(1);
  });
});
