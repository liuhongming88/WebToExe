// Logo 设计技能（logo_design）自动调用契约。
// 背景：刘总要求「把 logo-design-skill 融入平台，logo 设计自动调用」。
// 做法：把公开发布的 logo-design 智能体技能改写成平台内置技能 logo_design，
// 需求里出现 logo / 标志 / 商标 / 字标等词即自动挂载，不需要用户打标签；
// 同时 Logo 任务接管 UI 审阅 / 界面材质两段的自动挂载（那是给软件界面用的，对标志是干扰）。
import { describe, it, expect } from "vitest";
import {
  shouldMountLogo,
  isLogoIntent,
  composeLogoBlock,
  loadLogoMount,
  shouldMountUiSkill,
  shouldMountMaterial,
  LOGO_SKILL,
} from "../src/utils/skillMount";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");

describe("Logo 设计 · 自动调用判定", () => {
  it("logo / 标志 / 商标 / 字标类需求自动命中（不需要打标签）", () => {
    expect(shouldMountLogo({ requirement: "给「刘氏一少」设计一个 logo" })).toBe(true);
    expect(shouldMountLogo({ requirement: "帮我做个火锅店的招牌标志，配色大气" })).toBe(true);
    expect(shouldMountLogo({ requirement: "重做一下我们公司的商标，要简洁" })).toBe(true);
    expect(shouldMountLogo({ requirement: "做一个字标 + 图形标的组合" })).toBe(true);
    expect(shouldMountLogo({ requirement: "设计一个 monogram，字母 L 和 H" })).toBe(true);
    expect(shouldMountLogo({ requirement: "给网站做个 favicon" })).toBe(true);
    expect(shouldMountLogo({ requirement: "@logo 帮我出三个方向" })).toBe(true);
  });

  it("非 Logo 任务零注入：「标识符」是编程词，不算", () => {
    expect(shouldMountLogo({ requirement: "解释一下 C++ 里的标识符作用域" })).toBe(false);
    expect(shouldMountLogo({ requirement: "写个快速排序算法" })).toBe(false);
    expect(shouldMountLogo({ requirement: "做一个销售数据大屏" })).toBe(false);
    expect(shouldMountLogo({})).toBe(false);
    expect(isLogoIntent("")).toBe(false);
  });

  it("Logo 任务接管：不再叠加 UI 审阅与界面材质两段", () => {
    // 语言是 html 时 UI 审阅原本无条件挂载；Logo 任务要让路
    expect(shouldMountUiSkill({ language: "html", requirement: "设计一个 logo，配色高级" })).toBe(false);
    expect(shouldMountMaterial({ language: "html", requirement: "设计一个 logo，配色高级" })).toBe(false);
    // 显式点名材质时照挂（用户就是在说材质）
    expect(shouldMountMaterial({ language: "html", requirement: "@材质 logo 预览页加点玻璃拟态" })).toBe(true);
    // 普通 UI 任务不受影响
    expect(shouldMountUiSkill({ language: "html", requirement: "做个倒计时页面" })).toBe(true);
    expect(shouldMountMaterial({ language: "html", requirement: "做个倒计时页面" })).toBe(true);
  });
});

describe("Logo 设计 · 注入块", () => {
  it("带工作流、SVG 硬规范与四套变体", () => {
    const { block } = composeLogoBlock();
    expect(block).toContain("Logo 设计");
    expect(block).toContain("2–3 个想法明显不同的方向");
    expect(block).toContain("纯黑验证");
    expect(block).toContain("16px / 32px");
    expect(block).toContain('viewBox="0 0 512 512"');
    expect(block).toContain("不用 filter 模糊与投影");
    expect(block).toContain("全彩 / 单色（黑）/ 反白");
    expect(block).toContain("禁止描摹现成标志");
  });

  it("预算不足时截断并说明完整技能入口", () => {
    const { block, log } = composeLogoBlock({ budget: 200 });
    expect(block.length).toBeLessThanOrEqual(260);
    expect(block).toContain(LOGO_SKILL);
    expect(log.join()).toContain("截断");
  });
});

describe("Logo 设计 · 读盘出口与派单链接入", () => {
  it("非 Logo 任务返回空块，行为与接入前一致", async () => {
    const out = await loadLogoMount("写个二叉树遍历");
    expect(out.block).toBe("");
    expect(out.log).toEqual([]);
  });

  it("Logo 任务返回铁律与技能名", async () => {
    const out = await loadLogoMount("给「刘氏一少」设计一个 logo");
    expect(out.block).toContain("Logo 设计");
    expect(out.log.join()).toContain(LOGO_SKILL);
  });

  it("开发模式与专业模式两条派单链路都挂上了 Logo 技能", () => {
    const dev = read("../src/stores/devmode.ts");
    expect(dev).toContain("loadLogoMount(req)");
    // 必须真的拼进 prompt，不能只记日志
    expect(dev).toMatch(/logoMount\.block \? `\$\{logoMount\.block\}\\n\\n` : ""/);
    const agent = read("../src/stores/agent.ts") + read("../src/utils/agentPromptBuild.ts");
    expect(agent).toContain("loadLogoMount(requirement)");
    expect(agent).toContain("const withLogo = logoMount.block");
    // MWG 一段要接在 withLogo 之后，否则 Logo 铁律会被后面的替换丢掉
    expect(agent).toMatch(/\? withLogo\.replace\("\\n【用户需求】"/);
  });
});
