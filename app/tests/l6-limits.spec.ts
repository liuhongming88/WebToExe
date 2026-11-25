import { describe, expect, it } from "vitest";
import {
  contextBudgetScaleFromQuota,
  l6MaxContextChars,
  setContextBudgetScale,
} from "../src/utils/l6Limits";

describe("l6Limits · 上下文预算分级（P1-4）", () => {
  it("按角色给出不同预算，未知角色回退默认值", () => {
    setContextBudgetScale(1);
    expect(l6MaxContextChars("architect")).toBe(160_000);
    expect(l6MaxContextChars("coder")).toBe(120_000);
    expect(l6MaxContextChars("chat")).toBe(60_000);
    expect(l6MaxContextChars("unknown-role")).toBe(120_000);
    expect(l6MaxContextChars(null, 90_000)).toBe(90_000);
  });

  it("额度充足不缩放，额度见底收紧到 0.5 倍，且最低钳制 2 万字符", () => {
    setContextBudgetScale(contextBudgetScaleFromQuota(100, 100));
    expect(l6MaxContextChars("coder")).toBe(120_000);

    setContextBudgetScale(contextBudgetScaleFromQuota(0, 100));
    expect(l6MaxContextChars("coder")).toBe(60_000);
    expect(l6MaxContextChars("chat")).toBe(30_000);

    // limit 为 0（未知上限）视为满血，不误伤
    setContextBudgetScale(contextBudgetScaleFromQuota(0, 0));
    expect(l6MaxContextChars("chat")).toBe(60_000);

    setContextBudgetScale(1);
  });
});
