// 思想③ · 诚实失败收敛（借自 Auto Ontology 的 unconstructable）
import { describe, expect, it } from "vitest";
import {
  honestFailureContent,
  HONEST_FAILURE_MARKER,
} from "../src/utils/honestFailure";

describe("honestFailure · 结构化诚实失败结论", () => {
  it("含 unconstructable 标记、阶段、尝试次数与「不返回半成品」铁律", () => {
    const s = honestFailureContent({
      phase: "工具调用",
      attempts: 4,
      limit: 4,
      note: "连续多次工具调用失败",
    });
    expect(s).toContain(HONEST_FAILURE_MARKER);
    expect(s).toContain("unconstructable");
    expect(s).toContain("工具调用已尝试 4/4 次");
    expect(s).toContain("不返回半成品");
  });

  it("附上末次错误，且保留调用方传入的关键短语", () => {
    const s = honestFailureContent({
      phase: "自动构建",
      attempts: 2,
      limit: 2,
      note: "无法自动完成构建",
      lastError: "COMPILE_FAILED: expected ';'",
    });
    expect(s).toContain("无法自动完成构建");
    expect(s).toContain("末次错误：COMPILE_FAILED: expected ';'");
    expect(s).toContain("2/2 次");
  });

  it("末次错误超长时截断，避免撑爆上下文", () => {
    const s = honestFailureContent({
      phase: "构建收尾",
      attempts: 1,
      limit: 2,
      note: "x",
      lastError: "E".repeat(1000),
    });
    expect(s.length).toBeLessThan(400);
    expect(s).toContain("…");
  });

  it("无末次错误时不出现「末次错误」段", () => {
    const s = honestFailureContent({ phase: "工具调用", attempts: 4, limit: 4, note: "x" });
    expect(s).not.toContain("末次错误");
  });
});
