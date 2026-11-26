// @vitest-environment jsdom
// 超期检查点自动归档：只清理超过 3 天且仍未完成的检查点，当前任务与已完成历史不动。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const API = vi.hoisted(() => ({ list: vi.fn(), del: vi.fn() }));
vi.mock("../src/api/invoke", () => ({
  api: { runStateList: API.list, runStateDelete: API.del },
}));

import { useRunStateStore } from "../src/stores/runState";

const DAY = 24 * 60 * 60 * 1000;

function cp(id: string, ageDays: number, over: Record<string, unknown> = {}) {
  return {
    taskId: id,
    isPaused: true,
    resumeNote: "阶段：执行工具",
    updatedAt: Date.now() - ageDays * DAY,
    ...over,
  };
}

describe("runState · 超期检查点自动归档", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    API.list.mockReset();
    API.del.mockReset();
    API.del.mockResolvedValue(true);
  });

  it("只清理超期且未完成的检查点", async () => {
    API.list.mockResolvedValue([
      cp("old-unfinished", 5),
      cp("new-unfinished", 1),
      cp("old-done", 9, { isPaused: false, resumeNote: "阶段：done" }),
    ]);
    const rs = useRunStateStore();

    const removed = await rs.pruneStale();

    expect(removed).toBe(1);
    expect(API.del).toHaveBeenCalledTimes(1);
    expect(API.del).toHaveBeenCalledWith("old-unfinished");
  });

  it("删除失败不计入归档数", async () => {
    API.list.mockResolvedValue([cp("old", 4)]);
    API.del.mockRejectedValue(new Error("io"));
    const rs = useRunStateStore();

    expect(await rs.pruneStale()).toBe(0);
  });

  it("没有可清理项时不删除任何检查点", async () => {
    API.list.mockResolvedValue([cp("new", 1)]);
    const rs = useRunStateStore();

    expect(await rs.pruneStale()).toBe(0);
    expect(API.del).not.toHaveBeenCalled();
  });
});
