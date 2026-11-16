// 自主提示词优化（V8.3）：宽泛需求判定 + 检索关键词抽取。
// 只测纯函数契约，避免把 store / tauri 依赖拖进单测。
import { describe, expect, it } from "vitest";
import { extractPromptKeyword, isVagueRequirement } from "../src/stores/devmode";

describe("自主提示词优化 · 宽泛需求判定", () => {
  it("短句游戏需求判为宽泛", () => {
    expect(isVagueRequirement("给我写个打地鼠游戏")).toBe(true);
    expect(isVagueRequirement("帮我做个贪吃蛇")).toBe(true);
  });

  it("带明确技术约束的需求不增强", () => {
    expect(isVagueRequirement("用 Vue3 写个打地鼠游戏，要求支持键盘和触屏，60 帧")).toBe(
      false,
    );
    expect(isVagueRequirement("写一个 python 脚本读取 data.xlsx 并画柱状图")).toBe(false);
  });

  it("长需求与寒暄不增强", () => {
    expect(isVagueRequirement("帮我分析一下这段代码为什么报错")).toBe(false);
    expect(isVagueRequirement("你好")).toBe(false);
  });
});

describe("自主提示词优化 · 关键词抽取", () => {
  it("去掉口语动词，留下核心名词", () => {
    expect(extractPromptKeyword("给我写个打地鼠游戏")).toBe("打地鼠游戏");
    expect(extractPromptKeyword("帮我做一个贪吃蛇小游戏")).toBe("贪吃蛇小游戏");
  });

  it("无口语前缀时原样保留（截断到 30 字）", () => {
    expect(extractPromptKeyword("landing page")).toBe("landing page");
  });
});
