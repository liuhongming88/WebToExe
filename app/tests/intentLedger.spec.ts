import { describe, expect, it } from "vitest";
import {
  emptyLedger,
  fallbackAssumptions,
  ledgerToJson,
  ledgerToText,
  nextClarifySlot,
  parseLedger,
  shouldClarifyByGaps,
} from "../src/utils/intentLedger";

describe("shouldClarifyByGaps", () => {
  it("缺口 0 不弹窗", () => {
    expect(shouldClarifyByGaps([])).toBe(false);
    expect(shouldClarifyByGaps(null)).toBe(false);
  });
  it("含 acceptance 必问", () => {
    expect(shouldClarifyByGaps(["acceptance"])).toBe(true);
  });
  it("缺口 ≥2 必问", () => {
    expect(shouldClarifyByGaps(["content", "deliverable"])).toBe(true);
  });
  it("仅 1 个非 acceptance 缺口不强制问", () => {
    expect(shouldClarifyByGaps(["features"])).toBe(false);
  });
});

describe("nextClarifySlot", () => {
  it("content 优先", () => {
    expect(nextClarifySlot(["deliverable", "content", "acceptance"], [])).toBe("content");
  });
  it("同槽不重复问", () => {
    expect(nextClarifySlot(["content", "deliverable"], ["content"])).toBe("deliverable");
  });
  it("最多 3 问，用尽返回 null（降级为假设）", () => {
    expect(
      nextClarifySlot(["content", "deliverable", "acceptance"], ["content", "deliverable", "acceptance"]),
    ).toBeNull();
  });
  it("已问满 3 问即使还有缺口也不再问", () => {
    expect(nextClarifySlot(["features", "excluded"], ["content", "deliverable", "acceptance"])).toBeNull();
  });
});

describe("fallbackAssumptions", () => {
  it("最多 2 条，来源 assumed", () => {
    const a = fallbackAssumptions(["deliverable", "features", "acceptance"]);
    expect(a.length).toBeLessThanOrEqual(2);
    expect(a.every((e) => e.source === "assumed")).toBe(true);
  });
  it("content/target 核心槽绝不硬猜", () => {
    const a = fallbackAssumptions(["content", "target", "deliverable"]);
    expect(a.every((e) => e.slot !== "content" && e.slot !== "target")).toBe(true);
  });
});

describe("ledger 序列化", () => {
  it("roundtrip 保留条目", () => {
    const l = emptyLedger("p", "做个计算器");
    l.entries.push({ slot: "content", value: "计算器", source: "user", at: 1 });
    l.entries.push({ slot: "deliverable", value: "网页", source: "assumed", at: 2 });
    const parsed = parseLedger(ledgerToJson(l));
    expect(parsed.project).toBe("p");
    expect(parsed.entries.length).toBe(2);
    expect(parsed.entries[0].source).toBe("user");
  });
  it("非法 JSON 返回空账本不抛异常", () => {
    expect(parseLedger("not json")).toEqual(emptyLedger());
    expect(parseLedger(null).entries).toEqual([]);
  });
});

describe("ledgerToText", () => {
  it("已确认与待核实分开列，≤240 字", () => {
    const l = emptyLedger("p", "目标");
    l.entries.push({ slot: "content", value: "计算器", source: "user", at: 1 });
    l.entries.push({ slot: "deliverable", value: "网页", source: "assumed", at: 2 });
    const t = ledgerToText(l);
    expect(t).toContain("已确认");
    expect(t).toContain("待核实");
    expect(t.length).toBeLessThanOrEqual(240);
  });
  it("空账本返回空串", () => {
    expect(ledgerToText(emptyLedger())).toBe("");
  });
});
