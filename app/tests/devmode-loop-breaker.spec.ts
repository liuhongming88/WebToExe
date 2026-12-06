// P0 死循环熔断 · 接线级回归：验证 appendStream 的思考增量真的会触发熔断，
// 而不是只有纯函数单测通过、实际入口没接上。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";
import { useDevmodeStore, REASON_MARK } from "../src/stores/devmode";
import { useTaskQueueStore } from "../src/stores/taskQueue";

// 29 个中文字符，稳定超过护栏默认 minUnit(24)
const UNIT = "这句话足够长并且会被片段计数器记录下来用于检测重复的内容片段";

describe("devmode 思考打转熔断（接线级）", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.useFakeTimers();
  });

  it("同一段思考重复 3 次 → 写 warn 行并请求取消本轮", () => {
    const dev = useDevmodeStore();
    const q = useTaskQueueStore();
    dev.beginStreamTurn();

    dev.appendStream(REASON_MARK + `让我先想一想。${UNIT}。`);
    dev.appendStream(REASON_MARK + `换个角度。${UNIT}。`);
    expect(q.cancelRequested).toBe(false);
    dev.appendStream(REASON_MARK + `再想想。${UNIT}。`);

    expect(q.cancelRequested).toBe(true);
    const warn = dev.lines.find((l) => l.kind === "warn" && l.text.includes("思考打转"));
    expect(warn).toBeTruthy();
    expect(warn?.text).toContain("自动停止");
  });

  it("熔断后继续到来的思考增量被丢弃，不再刷屏", () => {
    const dev = useDevmodeStore();
    dev.beginStreamTurn();
    dev.appendStream(REASON_MARK + `一。${UNIT}。`);
    dev.appendStream(REASON_MARK + `二。${UNIT}。`);
    dev.appendStream(REASON_MARK + `三。${UNIT}。`);

    const before = dev.lines.length;
    dev.appendStream(REASON_MARK + `${UNIT}。${UNIT}。`);
    vi.advanceTimersByTime(300);
    expect(dev.lines.length).toBe(before);
  });

  it("正常推进的思考不误熔断", () => {
    const dev = useDevmodeStore();
    const q = useTaskQueueStore();
    dev.beginStreamTurn();
    dev.appendStream(REASON_MARK + "先看看项目根目录有没有现有源码。");
    dev.appendStream(REASON_MARK + "确认编译工具链是否就绪。");
    dev.appendStream(REASON_MARK + "跑一次构建并验证产物能不能启动。");
    expect(q.cancelRequested).toBe(false);
    expect(dev.lines.some((l) => l.kind === "warn")).toBe(false);
  });

  it("新一轮 beginStreamTurn 复位熔断状态", () => {
    const dev = useDevmodeStore();
    const q = useTaskQueueStore();
    q.clear();
    dev.beginStreamTurn();
    dev.appendStream(REASON_MARK + `一。${UNIT}。`);
    dev.appendStream(REASON_MARK + `二。${UNIT}。`);
    dev.appendStream(REASON_MARK + `三。${UNIT}。`);
    expect(q.cancelRequested).toBe(true);

    q.clear();
    dev.beginStreamTurn();
    dev.appendStream(REASON_MARK + `新的思考开始，不再重复。${UNIT}。`);
    // 复位后单次不会命中
    expect(dev.lines.filter((l) => l.kind === "warn" && l.text.includes("思考打转")).length).toBe(1);
  });
});
