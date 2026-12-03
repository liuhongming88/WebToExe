// 命中「分析」意图时，交付动词判定必须分清「关键实现（名词）」与「实现一个（动词）」，
// 否则纯分析请求会被送进代码生成链路（真机：分析项目却吐出一段 C++）。
import { describe, expect, it } from "vitest";
import { isPrefaceOnlyConclusion, wantsDeliverableInAnalysis } from "../src/stores/devmode";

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

describe("分析结论 · 只有开头不能算完成", () => {
  it("停在「下面给出…」这类引导句时判为未完成", () => {
    expect(
      isPrefaceOnlyConclusion(
        "已基于真实文件完成项目结构分析：src 仅含 main.cpp 与 index.html。下面给出关键实现与可改进点。",
      ),
    ).toBe(true);
    expect(isPrefaceOnlyConclusion("分析如下：")).toBe(true);
    expect(isPrefaceOnlyConclusion("接下来展开说明")).toBe(true);
  });

  it("有实质结论（含条目/较长正文）时不能误判", () => {
    expect(
      isPrefaceOnlyConclusion(
        "项目结构：src/main.cpp 负责入口，index.html 是唯一页面。可改进点：1) 拆分模块；2) 补充测试。",
      ),
    ).toBe(false);
    expect(
      isPrefaceOnlyConclusion(
        "## 关键实现\n- 主脑循环在 brain.rs\n- 工具闭环在 toolLoop.ts\n\n## 可改进点\n- 收敛重复的 squeeze_code",
      ),
    ).toBe(false);
    // 长正文即使以「下面」结尾也不判开头（避免长结论被误杀）
    expect(isPrefaceOnlyConclusion(`${"项目说明。".repeat(40)}下面给出结论。`)).toBe(false);
  });
});
