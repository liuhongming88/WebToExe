// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import SystemMatrix from "../src/components/SystemMatrix.vue";

/**
 * 数据大屏（全局设置 → 关于 WebToExeLhm → System Matrix）契约：
 * 大屏展示的数据必须与最近一次全量测试口径一致，避免发版后仍显示旧测试数。
 */
describe("System Matrix 数据大屏", () => {
  it("渲染 V8.2 全量测试指标", () => {
    const w = mount(SystemMatrix, { props: { visible: true, version: "8.2.0" } });
    const text = w.text();
    expect(text).toContain("v8.2.0");
    expect(text).toContain("1,365"); // 638 Rust + 731 前端
    expect(text).toContain("638");
    expect(text).toContain("731");
    expect(text).toContain("66 个 spec 全绿");
    expect(text).toContain("统一算力池");
    expect(text).toContain("24 项"); // 功能落地总数
    expect(text).toContain("30.2%"); // 内嵌网页中栏落位
  });

  it("能力矩阵展示代码可核验的真实入口数量", () => {
    const w = mount(SystemMatrix, { props: { visible: true, version: "8.2.0" } });
    const caps = w.findAll(".cap");
    expect(caps.length).toBe(10);
    const text = w.text();
    expect(text).toContain("25");
    expect(text).toContain("6+6");
    expect(text).toContain("预览场景");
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
