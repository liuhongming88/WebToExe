// 工程智能层 / 设计智能层：六个社区技能蒸馏后的注入门禁
//   - Karpathy + Ponytail 常驻（代码任务工程纪律）；
//   - Archify 只在「HTML + 图解意图」时追加；
//   - Graphify 只在「代码图谱/依赖分析」意图时追加；
//   - Impeccable 并入 UI 设计智能层。
import { describe, expect, it } from "vitest";
import {
  engineeringIntelligenceBlock,
  shouldApplyArchify,
  shouldApplyGraphify,
} from "../src/utils/engineeringIntelligence";
import { designIntelligenceBlock } from "../src/utils/designIntelligence";
import { detectRequirementLanguage } from "../src/stores/requirement";

describe("engineeringIntelligence", () => {
  it("Karpathy + Ponytail 常驻，且不误注入 Archify / Graphify", () => {
    const block = engineeringIntelligenceBlock({
      language: "cpp",
      requirement: "写一个计算器",
    });
    expect(block).toContain("Karpathy Guidelines");
    expect(block).toContain("Ponytail");
    expect(block).not.toContain("Archify");
    expect(block).not.toContain("Graphify");
  });

  it("交互通道（网页）注入 Grill-Me 澄清铁律，并要求先反问", () => {
    const block = engineeringIntelligenceBlock({
      language: "cpp",
      requirement: "帮我写个俄罗斯方块",
      interactive: true,
    });
    expect(block).toContain("Grill-Me 澄清铁律");
    expect(block).toContain("先反问");
    expect(block).toContain("一次最多 2 问");
  });

  it("一次性出码通道（开发者流水线）不注入 Grill 铁律，只允许写明假设", () => {
    const block = engineeringIntelligenceBlock({
      language: "cpp",
      requirement: "帮我写个俄罗斯方块",
    });
    expect(block).not.toContain("Grill-Me 澄清铁律");
    expect(block).not.toContain("先反问");
    expect(block).toContain("写明假设");
    expect(block).toContain("禁止反问");
  });

  it("Archify 只在 HTML + 图解意图时追加", () => {
    expect(
      shouldApplyArchify({ language: "html", requirement: "画一个系统架构图" }),
    ).toBe(true);
    expect(
      shouldApplyArchify({ language: "cpp", requirement: "画一个系统架构图" }),
    ).toBe(false);
    expect(
      shouldApplyArchify({ language: "html", requirement: "做一个商城首页" }),
    ).toBe(false);
    expect(
      engineeringIntelligenceBlock({
        language: "html",
        requirement: "把项目结构做成交互式图",
      }),
    ).toContain("Archify");
  });

  it("Graphify 命中依赖/图谱意图时追加，普通任务不追加", () => {
    expect(shouldApplyGraphify({ requirement: "分析这个项目的调用关系" })).toBe(true);
    expect(shouldApplyGraphify({ requirement: "写一个贪吃蛇" })).toBe(false);
  });

  it("设计智能层包含 Impeccable 交付打磨清单", () => {
    const block = designIntelligenceBlock({ language: "html" });
    expect(block).toContain("Impeccable");
    expect(block).toContain("加载 / 空 / 错误 / 成功");
  });

  it("图解意图默认路由到 HTML，但点名 C++ 时语言优先", () => {
    expect(detectRequirementLanguage("画一个系统架构图")).toBe("html");
    expect(detectRequirementLanguage("用 C++ 画一个架构图")).toBe("cpp");
  });
});
