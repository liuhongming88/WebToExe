// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { inferSkill } from "../src/stores/agent";

/** 内置技能全集（与 skills.rs 的内置列表保持一致） */
const BUILTIN = ["cpp_console", "cpp_gui", "cpp_qt", "python", "mobile_web", "bigdata_dashboard"];

describe("队列跨语言技能调度", () => {
  it("带窗口的 C++ 贪吃蛇 → cpp_gui", () => {
    expect(inferSkill("写一个带窗口的 C++ 贪吃蛇游戏，要能计分", BUILTIN)).toBe("cpp_gui");
  });

  it("Python 斐波那契脚本 → python", () => {
    expect(inferSkill("写一个 Python 脚本，计算斐波那契数列", BUILTIN)).toBe("python");
  });

  it("手机端 H5 打地鼠 → mobile_web（优先级高于其它关键词）", () => {
    expect(inferSkill("写一个手机端的打地鼠 H5 网页游戏", BUILTIN)).toBe("mobile_web");
  });

  // —— 以下场景全部是之前容易被误判成 C++ 的真实案例 ——
  it('"HTML 手机游戏" → mobile_web（用户真实需求）', () => {
    expect(inferSkill("用 HTML 写一个手机游戏", BUILTIN)).toBe("mobile_web");
  });

  it('"写一个 CSS 动画特效" → mobile_web', () => {
    expect(inferSkill("写一个 CSS 动画特效页面", BUILTIN)).toBe("mobile_web");
  });

  it('"JavaScript 网页小游戏" → mobile_web', () => {
    expect(inferSkill("用 JavaScript 写一个网页小游戏", BUILTIN)).toBe("mobile_web");
  });

  it('"web game" 英文也能识别 → mobile_web', () => {
    expect(inferSkill("build a HTML5 web game with canvas", BUILTIN)).toBe("mobile_web");
  });

  it("Qt 需求 → cpp_qt", () => {
    expect(inferSkill("用 Qt6 写一个带界面的记事本", BUILTIN)).toBe("cpp_qt");
  });

  // —— 技能调度 Agent 加权计分：垂类技能必须压过泛化关键词 ——
  it('"写个数据大屏" → bigdata_dashboard（不能被 H5 抢跑）', () => {
    expect(inferSkill("帮我写个数据大屏，展示销售数据", BUILTIN)).toBe("bigdata_dashboard");
  });

  it("数据大屏 + 网页版 → bigdata_dashboard 权重高于 mobile_web", () => {
    expect(inferSkill("做一个数据大屏，用 HTML + ECharts 实现网页版", BUILTIN)).toBe(
      "bigdata_dashboard",
    );
  });

  it("可视化驾驶舱 → bigdata_dashboard", () => {
    expect(inferSkill("做一个实时监控驾驶舱看板", BUILTIN)).toBe("bigdata_dashboard");
  });

  it("技能库没有大屏技能时，网页需求仍回落 mobile_web", () => {
    expect(inferSkill("做一个数据大屏，用 HTML 实现", ["cpp_console", "mobile_web"])).toBe(
      "mobile_web",
    );
  });

  it("无明确语言特征 → 回落控制台程序", () => {
    expect(inferSkill("写一个计算器", BUILTIN)).toBe("cpp_console");
  });

  it("技能库里没有对应技能时不擅自切换", () => {
    expect(inferSkill("写一个手机端 H5 游戏", ["cpp_console", "cpp_gui"])).toBe("cpp_console");
  });
});
