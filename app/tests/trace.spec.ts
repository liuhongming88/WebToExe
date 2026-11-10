// P3 全链路 Trace 单测：打点、汇总、导出、清空
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearTrace,
  exportTraceJson,
  getTrace,
  startTrace,
  traceEvent,
  traceSummary,
} from "../src/stores/trace";

describe("trace · 全链路时间线", () => {
  beforeEach(() => clearTrace());

  it("未 start 时自动懒创建，打点不丢", () => {
    traceEvent("intent", true, "路由完成");
    expect(getTrace()?.events).toHaveLength(1);
  });

  it("按顺序记录多阶段并汇总", () => {
    startTrace("做个计数器");
    traceEvent("intent", true, "命中 cpp/gui");
    traceEvent("task", true, "TaskSpec 生成");
    traceEvent("diagnose", false, "语法错误");
    traceEvent("tool", true, "read_file");
    traceEvent("tool", true, "apply_patch");
    traceEvent("build", true, "构建成功");
    const s = traceSummary();
    expect(s.total).toBe(6);
    expect(s.failed).toBe(1);
    expect(s.byPhase.tool).toBe(2);
    expect(s.firstFailure?.label).toBe("语法错误");
    expect(s.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("导出 JSON 可回放（含需求与事件）", () => {
    startTrace("做个看板");
    traceEvent("finish", true, "done", { rounds: 2 });
    const parsed = JSON.parse(exportTraceJson()) as {
      requirement: string;
      events: Array<{ phase: string; ok: boolean }>;
    };
    expect(parsed.requirement).toBe("做个看板");
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0].phase).toBe("finish");
  });

  it("clear 后重新开始是新会话", () => {
    const a = startTrace("a");
    clearTrace();
    const b = startTrace("b");
    expect(b.id).not.toBe(a.id);
    expect(b.events).toHaveLength(0);
  });
});
