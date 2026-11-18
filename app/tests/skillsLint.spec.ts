// V8.3 融入⑤：writing-for-agents 作为自进化改写的编辑准则
import { describe, expect, it } from "vitest";
import {
  lintSkillsText,
  lintSummary,
  WRITING_FOR_AGENTS_INJECTION,
} from "../src/utils/skillsLint";

describe("skillsLint · writing-for-agents 五准则", () => {
  it("干净文本：零问题", () => {
    const clean = [
      "【技能：测试驱动开发】",
      "先约定改动接缝，再写失败测试。",
      "当编译失败时读取 compile 返回的报错上下文。",
    ].join("\n");
    expect(lintSkillsText(clean)).toEqual([]);
    expect(lintSummary([])).toBe("文本准则检查通过");
  });

  it("准则1：否定句过密时提示正向化（strictPositive）", () => {
    const negative = [
      "不要写 C++。", "禁止用系统字体。", "切勿输出解释。", "严禁加注释。", "别用全局变量。",
    ].join("\n");
    const issues = lintSkillsText(negative);
    expect(issues.some((i) => i.rule === "positive")).toBe(true);
    // 铁律场景可关严格模式
    expect(lintSkillsText(negative, { strictPositive: false }).some((i) => i.rule === "positive")).toBe(false);
  });

  it("准则3：no-op 套话被标记", () => {
    const issues = lintSkillsText("请注意，下面开始。简而言之，直接输出代码。");
    expect(issues.some((i) => i.rule === "no-op")).toBe(true);
  });

  it("准则5：含糊指针被要求改成触发条件式", () => {
    const issues = lintSkillsText("配置方法详见相关文档。");
    const ptr = issues.find((i) => i.rule === "context-pointer");
    expect(ptr).toBeTruthy();
    expect(ptr?.hint).toMatch(/当 X 时读取/);
  });

  it("准则4：重复陈述只报一次（single source of truth）", () => {
    const dup = "输出必须用 ```html 代码块包裹。\n开头说明：输出必须用 ```html 代码块包裹。\n完成。";
    const issues = lintSkillsText(dup);
    expect(issues.filter((i) => i.rule === "single-source").length).toBe(1);
  });

  it("准则2/总纲：注入块含 leading word 与正向表述要求", () => {
    expect(WRITING_FOR_AGENTS_INJECTION).toContain("正向句");
    expect(WRITING_FOR_AGENTS_INJECTION).toMatch(/red-green|tracer bullet|frontier/);
    expect(WRITING_FOR_AGENTS_INJECTION).toContain("只写一次");
  });

  it("空文本安全返回", () => {
    expect(lintSkillsText("")).toEqual([]);
    expect(lintSkillsText("   \n  ")).toEqual([]);
  });
});

describe("skillsLint · 思想② 出处可审计 + 空结果视为 bug（借自 Auto Ontology）", () => {
  it("准则6：输出结论/数字却无出处 → provenance warn", () => {
    const t = "查询后输出营收数字，给出季度统计答案。";
    const issues = lintSkillsText(t);
    expect(issues.some((i) => i.rule === "provenance" && i.severity === "warn")).toBe(true);
  });

  it("准则6：带了出处要求的文本不报 provenance", () => {
    const t = "输出营收结论时附带 SQL 查询语句与底层数据行，方便审计。";
    expect(lintSkillsText(t).some((i) => i.rule === "provenance")).toBe(false);
  });

  it("准则7：把空结果当合法答案 → empty-as-bug warn", () => {
    const t = "如果查不到数据，直接作为答案返回空结果即可。";
    const issues = lintSkillsText(t);
    expect(issues.some((i) => i.rule === "empty-as-bug" && i.severity === "warn")).toBe(true);
  });

  it("准则7：纯代码/界面技能的「空」措辞不误报", () => {
    const t = "当数组为空时直接返回，避免越界访问。";
    expect(lintSkillsText(t).some((i) => i.rule === "empty-as-bug")).toBe(false);
  });

  it("注入块含出处与空结果两条新准则", () => {
    expect(WRITING_FOR_AGENTS_INJECTION).toContain("出处");
    expect(WRITING_FOR_AGENTS_INJECTION).toContain("空结果视为 bug");
  });

  it("既有干净文本仍零问题（新规则不误伤）", () => {
    const clean = [
      "【技能：测试驱动开发】",
      "先约定改动接缝，再写失败测试。",
      "当编译失败时读取 compile 返回的报错上下文。",
    ].join("\n");
    expect(lintSkillsText(clean)).toEqual([]);
  });
});
