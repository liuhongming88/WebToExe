// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { isDashboardRequirement, setLastRequirementText } from "../src/stores/reqLastText";
import { useSkillsStore } from "../src/stores/skills";

describe("大屏题材强制 web 载体（V9.0.0 真机回归）", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    setLastRequirementText("");
  });

  it("识别大屏 / 看板 / 驾驶舱 / 仪表盘", () => {
    expect(isDashboardRequirement("生产制造数据大屏：展示产量、良率")).toBe(true);
    expect(isDashboardRequirement("做个销售数据分析看板")).toBe(true);
    expect(isDashboardRequirement("设备监控驾驶舱")).toBe(true);
    expect(isDashboardRequirement("写个贪吃蛇小游戏")).toBe(false);
  });

  it("skills.language 在大屏需求下强制返回 html，不被 cpp 项目惯性带偏", () => {
    const skills = useSkillsStore();
    skills.current = "cpp-native";
    skills.list = [{ name: "cpp-native", title: "C++ 原生", language: "cpp" } as any];
    setLastRequirementText("生产制造数据大屏，做成单页 HTML");
    expect(skills.language).toBe("html");
  });

  it("非大屏需求仍尊重技能语言", () => {
    const skills = useSkillsStore();
    skills.current = "cpp-native";
    skills.list = [{ name: "cpp-native", title: "C++ 原生", language: "cpp" } as any];
    setLastRequirementText("写个 C++ 控制台计算器");
    expect(skills.language).toBe("cpp");
  });
});
