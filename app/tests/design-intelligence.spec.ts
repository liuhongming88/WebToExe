// UI 设计智能层单测：确保 Taste Skill / UI UX Pro Max 只在 UI 任务注入，
// 且关键硬规范（反 AI 味、可访问性、触控、桌面 DPI）真实出现在提示词里。
import { describe, expect, it } from "vitest";
import {
  designIntelligenceBlock,
  shouldApplyDesignIntelligence,
} from "../src/utils/designIntelligence";

describe("design intelligence · 触发条件", () => {
  it("HTML 技能一律注入", () => {
    expect(
      shouldApplyDesignIntelligence({ language: "html", skill: "mobile_web" }),
    ).toBe(true);
  });

  it("UI 技能直接命中", () => {
    expect(
      shouldApplyDesignIntelligence({ language: "cpp", skill: "cpp_gui" }),
    ).toBe(true);
    expect(
      shouldApplyDesignIntelligence({ language: "cpp", skill: "bigdata_dashboard" }),
    ).toBe(true);
  });

  it("纯算法 / 控制台任务不注入", () => {
    expect(
      shouldApplyDesignIntelligence({
        language: "cpp",
        skill: "cpp_console",
        requirement: "写一个快速排序算法，命令行输入输出",
      }),
    ).toBe(false);
  });

  it("需求点名界面时，普通技能也应注入", () => {
    expect(
      shouldApplyDesignIntelligence({
        language: "cpp",
        skill: "cpp_console",
        requirement: "写一个带登录页面的桌面程序",
      }),
    ).toBe(true);
  });
});

describe("design intelligence · 提示词内容", () => {
  it("包含两个技能的关键质量门禁", () => {
    const block = designIntelligenceBlock({ language: "html", flavor: "pro" });
    expect(block).toContain("Taste Skill");
    expect(block).toContain("UI UX Pro Max");
    expect(block).toContain("4.5:1");
    expect(block).toContain("44×44");
    expect(block).toContain("反 AI 味");
    expect(block).toContain("prefers-reduced-motion");
  });

  it("桌面技能包含 DPI 与窗口适配规则", () => {
    const block = designIntelligenceBlock({
      language: "cpp",
      skill: "cpp_gui",
      flavor: "pro",
      surface: "desktop",
    });
    expect(block).toContain("DPI");
    expect(block).toContain("Win32 / Qt");
    expect(block).toContain("Tab 顺序");
  });

  it("儿童模式保留马卡龙基调，但质量门禁仍生效", () => {
    const block = designIntelligenceBlock({ language: "html", flavor: "kid" });
    expect(block).toContain("马卡龙果冻风");
    expect(block).toContain("可访问性、触控尺寸与反 AI 味规则仍全部生效");
  });

  it("明确视觉方向优先级与冲突处理", () => {
    const block = designIntelligenceBlock({ language: "html", flavor: "dev" });
    expect(block).toContain("视觉方向优先级");
    expect(block).toContain("不可让步");
  });

  it("包含零依赖图标系统：默认 Tabler + Simple Icons，内联 SVG", () => {
    const block = designIntelligenceBlock({ language: "html", flavor: "pro" });
    expect(block).toContain("零依赖 · 内联 SVG");
    expect(block).toContain("Tabler Icons");
    expect(block).toContain("Simple Icons");
    expect(block).toContain("禁止引入图标 npm 包");
    expect(block).toContain("禁止用 emoji 充当图标");
  });

  it("图标按场景换源与 sprite 体积策略完整", () => {
    const block = designIntelligenceBlock({ language: "html", flavor: "pro" });
    expect(block).toContain("Material Symbols");
    expect(block).toContain("Phosphor");
    expect(block).toContain("MingCute");
    expect(block).toContain("Heroicons");
    expect(block).toContain("Iconfont");
    expect(block).toContain("icons.svg sprite");
    expect(block).toContain("currentColor");
  });
});
