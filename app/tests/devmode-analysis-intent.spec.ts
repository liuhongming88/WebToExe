// 命中「分析」意图时，交付动词判定必须分清「关键实现（名词）」与「实现一个（动词）」，
// 否则纯分析请求会被送进代码生成链路（真机：分析项目却吐出一段 C++）。
import { describe, expect, it } from "vitest";
import { wantsDeliverableInAnalysis } from "../src/stores/devmode";

describe("分析意图 · 是否真的要求产物", () => {
  it("「关键实现 / 可改进点」是分析对象，不判交付", () => {
    expect(
      wantsDeliverableInAnalysis("请分析当前项目结构，说明关键实现和可改进点"),
    ).toBe(false);
    expect(wantsDeliverableInAnalysis("请分析项目结构，说说实现方式与实现原理")).toBe(false);
    expect(wantsDeliverableInAnalysis("评估这个项目的核心实现和关键逻辑")).toBe(false);
  });

  it("出现真正的交付动词时仍判交付（不能被分析词吞掉）", () => {
    expect(wantsDeliverableInAnalysis("分析这个项目并实现一个大屏")).toBe(true);
    expect(wantsDeliverableInAnalysis("先分析项目，然后写个登录页")).toBe(true);
    expect(wantsDeliverableInAnalysis("分析完输出一份改进方案")).toBe(true);
    expect(wantsDeliverableInAnalysis("分析项目后做一个演示 demo")).toBe(true);
  });

  it("没有交付动词就是纯分析", () => {
    expect(wantsDeliverableInAnalysis("看看这个项目有什么问题")).toBe(false);
    expect(wantsDeliverableInAnalysis("总结一下当前项目结构")).toBe(false);
  });
});
