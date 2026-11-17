import { describe, expect, it } from "vitest";
import { extractProjectHint } from "../src/stores/project";

/**
 * 项目名/产物名提取（2026-11-18 实测回归）
 *
 * 现场事故：需求「做一个贪吃蛇小游戏，网页版，深色科技风，键盘方向键控制」
 * 产物被命名成「键盘方向键控制.exe」——旧逻辑只取最长的一段，修饰从句比主体更长。
 */
describe("extractProjectHint", () => {
  it("长需求里优先取产品类别词，不取更长的修饰从句", () => {
    expect(
      extractProjectHint("做一个贪吃蛇小游戏，网页版，深色科技风，键盘方向键控制"),
    ).toBe("贪吃蛇小游戏");
  });

  it("数据大屏需求取「看板」这一段", () => {
    expect(
      extractProjectHint("做一个销售数据大屏看板，深色科技风，带柱状图和折线图，输出 HTML"),
    ).toBe("销售数据大屏看板");
  });

  it("短需求维持原行为", () => {
    expect(extractProjectHint("写个贪吃蛇")).toBe("贪吃蛇");
  });

  it("没有产品类别词时回退到最长词（C++ Hello World 不会被截成 C）", () => {
    const hint = extractProjectHint("帮我写一个 C++ 控制台版的 Hello World，编译成 exe");
    expect(hint.length).toBeGreaterThan(1);
  });

  it("空需求返回空串", () => {
    expect(extractProjectHint("")).toBe("");
    expect(extractProjectHint("帮我做一个")).toBe("");
  });
});
