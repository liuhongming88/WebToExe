// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { isDashboardRequirement } from "../src/stores/reqLastText";
import { useSkillsStore } from "../src/stores/skills";

describe("大屏题材强制 web 载体（V9.0.0 真机回归）", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("识别大屏 / 看板 / 驾驶舱 / 仪表盘", () => {
    expect(isDashboardRequirement("生产制造数据大屏：展示产量、良率")).toBe(true);
    expect(isDashboardRequirement("做个销售数据分析看板")).toBe(true);
    expect(isDashboardRequirement("设备监控驾驶舱")).toBe(true);
    expect(isDashboardRequirement("写个贪吃蛇小游戏")).toBe(false);
  });

  it("forcedLang=html 时 skills.language 返回 html，不被 cpp 技能/项目带偏", () => {
    const skills = useSkillsStore();
    skills.current = "cpp_console";
    skills.list = [{ name: "cpp_console", title: "C++ 控制台", language: "cpp" } as any];
    skills.forcedLang = "html";
    expect(skills.language).toBe("html");
  });

  it("forcedLang 为空时仍按技能语言走（不误伤普通需求）", () => {
    const skills = useSkillsStore();
    skills.current = "cpp_console";
    skills.list = [{ name: "cpp_console", title: "C++ 控制台", language: "cpp" } as any];
    skills.forcedLang = "";
    expect(skills.language).toBe("cpp");
  });
});
