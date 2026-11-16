// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import SystemMatrix from "../src/components/SystemMatrix.vue";
import qaStats from "../src/data/qa-stats.json";

/**
 * 数据大屏（全局设置 → 关于 WebToExeLhm → System Matrix）契约：
 * 大屏的数字**必须**来自 `src/data/qa-stats.json`（构建时由 `scripts/gen-qa-stats.mjs`
 * 从代码实测生成），不允许再出现手填死值——否则代码一长，大屏就显示旧数字（实测踩过）。
 */
describe("System Matrix 数据大屏", () => {
  it("渲染的数量与 qa-stats.json 完全一致（无手填死值）", () => {
    const w = mount(SystemMatrix, { props: { visible: true, version: "8.2.0" } });
    const text = w.text();
    const n = (x: number) => x.toLocaleString("en-US");

    expect(text).toContain("v8.2.0");
    // 三项核心数量：总计 / Rust / 前端
    expect(text).toContain(n(qaStats.rustTests + qaStats.frontendTests));
    expect(text).toContain(n(qaStats.rustTests));
    expect(text).toContain(n(qaStats.frontendTests));
    expect(text).toContain(`${qaStats.specFiles} 个 spec`);
    expect(text).toContain(String(qaStats.ipcCommands)); // generate_handler 注册数
    // 统计时间戳必须露出来，用户能一眼看出这屏数据是什么时候算的
    expect(text).toContain(qaStats.generatedAt);
    expect(text).toContain("统一算力池");
    expect(text).toContain("24 项"); // 功能落地总数
  });

  it("能力矩阵展示代码可核验的真实入口数量", () => {
    const w = mount(SystemMatrix, { props: { visible: true, version: "8.2.0" } });
    const caps = w.findAll(".cap");
    expect(caps.length).toBe(10);
    const text = w.text();
    expect(text).toContain("28"); // 主脑工具
    expect(text).toContain("6+6");
    expect(text).toContain("内置提示词模板");
  });

  it("功能落地分布为 18 / 6 / 0", () => {
    const w = mount(SystemMatrix, { props: { visible: true, version: "8.2.0" } });
    const segs = w.findAll(".land-seg");
    expect(segs.length).toBe(3);
    expect(w.findAll(".land-n").map((n) => n.text())).toEqual(["18", "6", "0"]);
  });

  it("visible=false 时不渲染", () => {
    const w = mount(SystemMatrix, { props: { visible: false } });
    expect(w.find(".mx-stage").exists()).toBe(false);
  });
});
