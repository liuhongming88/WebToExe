// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import SystemMatrix from "../src/components/SystemMatrix.vue";

/**
 * 数据大屏（全局设置 → 关于 WebToExeLhm → System Matrix）契约：
 * 大屏展示的数据必须与最近一次全量测试口径一致，避免发版后仍显示旧测试数。
 */
describe("System Matrix 数据大屏", () => {
  it("渲染 V8.1 全量测试指标", () => {
    const w = mount(SystemMatrix, { props: { visible: true, version: "8.1.0" } });
    const text = w.text();
    expect(text).toContain("v8.1.0");
    expect(text).toContain("1,294"); // 612 Rust + 682 前端
    expect(text).toContain("612");
    expect(text).toContain("682");
    expect(text).toContain("23 项"); // 功能落地总数
    expect(text).toContain("30.2%"); // 内嵌网页中栏落位
  });

  it("功能落地分布为 17 / 6 / 0", () => {
    const w = mount(SystemMatrix, { props: { visible: true, version: "8.1.0" } });
    const segs = w.findAll(".land-seg");
    expect(segs.length).toBe(3);
    expect(w.findAll(".land-n").map((n) => n.text())).toEqual(["17", "6", "0"]);
  });

  it("visible=false 时不渲染", () => {
    const w = mount(SystemMatrix, { props: { visible: false } });
    expect(w.find(".mx-stage").exists()).toBe(false);
  });
});
