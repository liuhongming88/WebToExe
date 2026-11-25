import { describe, expect, it } from "vitest";
import {
  isMetaTool,
  stepCompletionSatisfied,
  type PlanStep,
} from "../src/stores/planEvolution";

function step(id: string, title: string): PlanStep {
  return { id, title, task: title, status: "doing" } as PlanStep;
}

describe("元工具不算完成证据（真机 load_tool 空转复现）", () => {
  it("load_tool 是元工具", () => {
    expect(isMetaTool("load_tool")).toBe(true);
    expect(isMetaTool("write_text")).toBe(false);
  });

  it("只展开 write_file 定义不能让「大屏实现」步完成", () => {
    const s = step("s3", "大屏实现");
    expect(
      stepCompletionSatisfied(s, { okTools: ["load_tool"], buildOk: false, noFailure: true }),
    ).toBe(false);
  });

  it("真正写盘（write_text 成功）才推进", () => {
    const s = step("s3", "大屏实现");
    expect(
      stepCompletionSatisfied(s, { okTools: ["write_text"], buildOk: false, noFailure: true }),
    ).toBe(true);
  });

  it("扫描步仍以 read_file / grep 为准，展开定义不算", () => {
    const s = step("s1", "项目扫描");
    expect(
      stepCompletionSatisfied(s, { okTools: ["load_tool"], buildOk: false, noFailure: true }),
    ).toBe(false);
    expect(
      stepCompletionSatisfied(s, {
        okTools: ["load_tool", "read_file"],
        buildOk: false,
        noFailure: true,
      }),
    ).toBe(true);
  });

  it("构建步仍要求真实 ok:true，展开 compile 定义不算", () => {
    const s = step("s4", "构建验证");
    expect(
      stepCompletionSatisfied(s, { okTools: ["load_tool"], buildOk: false, noFailure: true }),
    ).toBe(false);
  });
});
