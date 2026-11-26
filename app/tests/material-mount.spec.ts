// 界面材质设计技能（html_material_design）自动挂载契约。
// 来源：平台内置技能「界面材质设计」——八种可渲染材质 + 一句参数铁律。
// 目标：UI 任务不需要用户 @，平台自动把「先定材质、再写界面」的方法论注入 prompt。
import { describe, it, expect } from "vitest";
import {
  shouldMountMaterial,
  composeMaterialBlock,
  loadMaterialMount,
  MATERIAL_SKILL,
} from "../src/utils/skillMount";

describe("界面材质设计 · 自动调用判定", () => {
  it("大屏 / 页面类 UI 任务自动命中", () => {
    expect(shouldMountMaterial({ requirement: "做一个销售数据大屏" })).toBe(true);
    expect(shouldMountMaterial({ requirement: "写个官网首页" })).toBe(true);
    expect(shouldMountMaterial({ language: "html", requirement: "做个倒计时" })).toBe(true);
  });

  it("材质 / 质感类需求直接命中", () => {
    expect(shouldMountMaterial({ requirement: "这个弹窗加点玻璃拟态" })).toBe(true);
    expect(shouldMountMaterial({ requirement: "界面太塑料了，提升下质感" })).toBe(true);
    expect(shouldMountMaterial({ requirement: "@材质 帮我重做这页" })).toBe(true);
  });

  it("非 UI 任务零注入", () => {
    expect(shouldMountMaterial({ requirement: "写个快速排序算法" })).toBe(false);
    expect(shouldMountMaterial({ requirement: "查一下 Linux 内核编译参数" })).toBe(false);
    expect(shouldMountMaterial({})).toBe(false);
  });
});

describe("界面材质设计 · 注入块", () => {
  it("八种材质都带可复现参数，不是形容词", () => {
    const { block } = composeMaterialBlock();
    expect(block).toContain("blur(16px) saturate(180%)");
    expect(block).toContain("10px 10px 0 #000");
    expect(block).toContain("conic-gradient");
    expect(block).toContain("14px 14px 28px #AEB7C8");
    expect(block).toContain("inset 0 8px 14px rgba(255,255,255,.45)");
  });

  it("带上三条使用铁律与唯一主材质约束", () => {
    const { block } = composeMaterialBlock();
    expect(block).toContain("一个界面只用一种主材质");
    expect(block).toContain("材质跟着背景走");
    expect(block).toContain("参数比形容词有用");
  });

  it("预算不足时截断并说明完整技能入口", () => {
    const { block, log } = composeMaterialBlock({ budget: 200 });
    expect(block.length).toBeLessThanOrEqual(260);
    expect(block).toContain(MATERIAL_SKILL);
    expect(log.join()).toContain("截断");
  });
});

describe("界面材质设计 · 读盘出口", () => {
  it("非 UI 任务返回空块，行为与接入前一致", async () => {
    const out = await loadMaterialMount("写个二叉树遍历");
    expect(out.block).toBe("");
    expect(out.log).toEqual([]);
  });

  it("UI 任务返回材质铁律与技能名", async () => {
    const out = await loadMaterialMount("做一个经营数据驾驶舱");
    expect(out.block).toContain("界面材质设计");
    expect(out.block).toContain("材质");
    expect(out.log.join()).toContain(MATERIAL_SKILL);
  });
});
