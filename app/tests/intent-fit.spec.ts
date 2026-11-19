// 意图一致性校验：用户直接在网页输入框发需求时，平台用零 token 的关键词覆盖判断
// 「生成的代码是不是他想要的东西」，答非所问就改写需求重发，而不是继续编译。
import { describe, expect, it } from "vitest";
import {
  buildIntentRepairPrompt,
  checkIntentFit,
  requirementKeywords,
} from "../src/stores/requirement";

describe("意图一致性校验", () => {
  it("提取具体产品名，过滤「游戏/程序」这类通用词", () => {
    const keys = requirementKeywords("帮我写一个贪吃蛇小游戏");
    expect(keys).toContain("贪吃蛇");
    expect(keys).not.toContain("游戏");
  });

  it("代码命中同义词（贪吃蛇 → snake）视为符合需求", () => {
    const fit = checkIntentFit("写个贪吃蛇", "int main(){ // snake game\n return 0; }");
    expect(fit.keys).toContain("贪吃蛇");
    expect(fit.ok).toBe(true);
    expect(fit.missing).toEqual([]);
  });

  it("答非所问能被识别：要计算器却给了贪吃蛇", () => {
    const fit = checkIntentFit("写个计算器", "int main(){ // snake\n return 0; }");
    expect(fit.ok).toBe(false);
    expect(fit.missing).toContain("计算器");
  });

  it("改写后的需求带上原始用意、关键要素与缺失项", () => {
    const p = buildIntentRepairPrompt("写个计算器", ["计算器"], ["计算器"]);
    expect(p).toContain("写个计算器");
    expect(p).toContain("关键要素：计算器");
    expect(p).toContain("上一版缺少：计算器");
  });
});
