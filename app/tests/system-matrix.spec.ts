// @vitest-environment jsdom
// System Matrix 数据大屏契约：数字必须来自 src/data/qa-stats.json（构建时由
// scripts/gen-qa-stats.mjs 从代码实测生成），零手填死值。
// 2026-12-03 V9.2：同步「核心指标 + 态势仪表 + 智能体中枢 + 工程闭环 +
// 记忆系统 + 安全四阵地」当前设计（旧功能落地分布已删除）。
import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { mount } from "@vue/test-utils";
import SystemMatrix from "../src/components/SystemMatrix.vue";
import qaStats from "../src/data/qa-stats.json";

beforeEach(() => {
  setActivePinia(createPinia());
});

describe("System Matrix 数据大屏", () => {
  it("渲染的数量与 qa-stats.json 完全一致（无手填死值）", () => {
    const w = mount(SystemMatrix, { props: { visible: true, version: "9.3.1" } });
    const text = w.text();
    const n = (x: number) => x.toLocaleString("en-US");

    expect(text).toContain("V9.3");
    // 核心指标 tag（静态完整数字，不走进度动画——动画只作用于 hero 数值）
    expect(text).toContain(`${n(qaStats.rustTests)} Rust`);
    expect(text).toContain(`${n(qaStats.frontendTests)} 前端`);
    expect(text).toContain(`${qaStats.specFiles} spec`);
    expect(text).toContain(`内置 ${qaStats.builtinSkills}（v${qaStats.builtinSkillVersion}）`);
    expect(text).toContain(`游戏 ${qaStats.gamedevSkills}`);
    expect(text).toContain(`${qaStats.rustFiles} 个 rs`);
    expect(text).toContain(`${qaStats.stores} 个 store`);
    expect(text).toContain(`${qaStats.components} 个组件`);
    // 统计时间戳必须露出来，用户能一眼看出这屏数据是什么时候算的
    expect(text).toContain(qaStats.generatedAt);
    expect(text).toContain("零手填");
    // 智能体中枢 8 项（代码实数）
    expect(w.findAll(".mx-cell").length).toBe(8);
  });

  it("能力矩阵展示代码可核验的真实入口数量", () => {
    const w = mount(SystemMatrix, { props: { visible: true, version: "8.2.0" } });
    const cells = w.findAll(".mx-cell");
    expect(cells.length).toBe(8);
    const text = w.text();
    expect(text).toContain(String(qaStats.agents)); // 内置智能体
    expect(text).toContain(String(qaStats.experts)); // 领域专家
    expect(text).toContain(String(qaStats.mcpPresets)); // MCP 预设
    expect(text).toContain(String(qaStats.gatewayRoutes)); // 网关接口
    expect(text).toContain(String(qaStats.apiModules)); // API 模块
    // 安全四阵地（新设计）
    expect(text).toContain("主脑不乱说");
    expect(text).toContain("网关不乱给");
    // V9.2 新能力同步上屏，避免看板仍停留在旧版功能口径
    expect(w.findAll(".cap-item").length).toBe(8);
    for (const label of ["内嵌系统终端", "逐块 Diff 审查", "Python 离线回退", "语义代码索引", "并行只读子代理", "OpenMotion 可选"]) {
      expect(text).toContain(label);
    }
  });

  it("安全四阵地逐条可见（不再使用手填的功能落地分布）", () => {
    const w = mount(SystemMatrix, { props: { visible: true, version: "8.4.45" } });
    expect(w.findAll(".land-seg").length).toBe(0);
    const text = w.text();
    for (const t of ["主脑不乱说", "Rust 不乱跑", "前端不乱点", "网关不乱给"]) {
      expect(text).toContain(t);
    }
  });

  it("visible=false 时不渲染", () => {
    const w = mount(SystemMatrix, { props: { visible: false } });
    expect(w.find(".mx-stage").exists()).toBe(false);
  });
});
