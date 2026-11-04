import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useLogStore } from "../src/stores/log";

const { appendHistoryLog } = vi.hoisted(() => ({ appendHistoryLog: vi.fn() }));

vi.mock("../src/api/invoke", () => ({
  api: { appendHistoryLog },
  errMsg: (e: unknown) => String(e),
}));

/** 结算 1.5s 批量落盘定时器，避免模块级 pending 串到下一个用例 */
async function flushPersist() {
  await vi.advanceTimersByTimeAsync(2000);
}

beforeEach(() => {
  vi.useFakeTimers();
  setActivePinia(createPinia());
  appendHistoryLog.mockReset();
  appendHistoryLog.mockResolvedValue({ ok: true });
});

afterEach(async () => {
  await flushPersist();
  vi.useRealTimers();
});

describe("执行日志 store", () => {
  it("push 生成完整条目，级别默认 info、id 递增", () => {
    const store = useLogStore();
    store.push("BUILD", "开始构建…");
    store.push("WEB", "登录状态正常", "ok");

    const [first, second] = store.entries;
    expect(first.time).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(first.tag).toBe("BUILD");
    expect(first.text).toBe("开始构建…");
    expect(first.level).toBe("info");
    expect(second.level).toBe("ok");
    expect(second.id).toBe(first.id + 1);
  });

  it("超过 1000 条时丢弃最早的日志", () => {
    const store = useLogStore();
    for (let i = 0; i < 1005; i++) store.push("SYS", `第 ${i} 条`);

    expect(store.entries).toHaveLength(1000);
    expect(store.entries[0].text).toBe("第 5 条");
    expect(store.entries[999].text).toBe("第 1004 条");
  });

  it("clear 清空界面日志", () => {
    const store = useLogStore();
    store.push("USER", "写个贪吃蛇");
    expect(store.entries).toHaveLength(1);
    store.clear();
    expect(store.entries).toHaveLength(0);
  });

  it("日志积攒 1.5s 后一次性批量落盘", async () => {
    const store = useLogStore();
    await flushPersist();
    appendHistoryLog.mockClear();

    store.push("USER", "需求 A");
    store.push("BUILD", "构建失败", "err");

    await vi.advanceTimersByTimeAsync(1499);
    expect(appendHistoryLog).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(appendHistoryLog).toHaveBeenCalledTimes(1);
    const [day, lines] = appendHistoryLog.mock.calls[0] as [string, string[]];
    expect(day).toMatch(/^\d{8}$/);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("[USER] 需求 A");
    expect(lines[1]).toContain("[BUILD] 构建失败");
  });

  it("结算一轮后可继续积攒下一批", async () => {
    const store = useLogStore();
    await flushPersist();
    appendHistoryLog.mockClear();

    store.push("SYS", "a");
    await vi.advanceTimersByTimeAsync(1500);
    expect(appendHistoryLog).toHaveBeenCalledTimes(1);

    store.push("SYS", "b");
    await vi.advanceTimersByTimeAsync(1500);
    expect(appendHistoryLog).toHaveBeenCalledTimes(2);
  });
});
