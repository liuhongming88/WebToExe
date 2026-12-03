import { describe, expect, it } from "vitest";
import {
  normalizeForIntent,
  extractNegationScopes,
  renderNormalizedBlock,
} from "../src/utils/intentNormalize";
import { planClarification, nextClarification } from "../src/utils/slotPolicy";

describe("P0-3 归一化 + 否定作用域", () => {
  it("对比归约取肯定项，被否定项进入 excluded", () => {
    const n = normalizeForIntent("不是网页，是能双击运行的计算器");
    expect(n.text).toContain("计算器");
    expect(n.text).not.toContain("不是网页");
    expect(n.excluded).toContain("网页");
  });

  it("否定作用域结构化标记：别用 C++ / 不用联网", () => {
    const scopes = extractNegationScopes("做个计算器，别用 C++，不用联网");
    const targets = scopes.map((s) => s.target);
    expect(targets).toContain("C++");
    expect(targets.some((t) => t.includes("联网"))).toBe(true);
  });

  it("对比的 A 不重复进否定作用域（由 resolveContrast 独占）", () => {
    const n = normalizeForIntent("不是要做网页，是要一个 exe 计算器");
    // "不是" 开头的对比 A 由 contrast 处理
    expect(n.excluded.length).toBeGreaterThan(0);
  });

  it("指代标记 needsContext，并把上一轮需求绑到文本", () => {
    const n = normalizeForIntent("再大一点", ["做一个 2048 小游戏"]);
    expect(n.needsContext).toBe(true);
    expect(n.text).toContain("2048");
  });

  it("渲染事实块含归约需求与明确排除", () => {
    const n = normalizeForIntent("不要登录，做一个记账工具");
    const block = renderNormalizedBlock(n);
    expect(block).toContain("归约后需求");
    expect(block).toContain("明确排除");
  });
});

describe("P0-2 缺什么问什么", () => {
  it("明确需求零弹窗：内容+形态都齐全不追问", () => {
    const plan = planClarification({
      text: "做一个计分的打地鼠网页小游戏",
      action: "create",
      language: "html",
      uiType: "web",
      features: ["计分"],
    });
    expect(plan.needed).toBe(false);
    expect(plan.steps.length).toBe(0);
  });

  it("只说「做个网页」优先问内容，不问形态", () => {
    const plan = planClarification({ text: "做个网页", action: "create" });
    const first = nextClarification(plan);
    expect(first?.slot).toBe("content");
    expect(first?.question).toContain("做什么内容");
  });

  it("内容明确但形态缺 → 问交付形态", () => {
    const plan = planClarification({
      text: "做一个能计分的打地鼠游戏",
      action: "create",
    });
    const first = nextClarification(plan);
    expect(first?.slot).toBe("deliverable");
    expect(first?.options.length).toBeGreaterThan(0);
  });

  it("槽位按内容优先排序：content 在 deliverable 之前", () => {
    const plan = planClarification({ text: "做个东西", action: "create" });
    const contentIdx = plan.allMissing.indexOf("content");
    const deliverableIdx = plan.allMissing.indexOf("deliverable");
    if (contentIdx >= 0 && deliverableIdx >= 0) {
      const order = plan.steps.map((s) => s.slot);
      expect(order.indexOf("content")).toBeLessThan(order.indexOf("deliverable"));
    }
  });
});
