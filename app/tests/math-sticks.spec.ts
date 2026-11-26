// 🧮 小棒讲解步骤模型：进位 / 退位 / 不退位都要能把数字变化讲对。
import { describe, it, expect } from "vitest";
import { buildStickPlan, STICK_PRESETS } from "../src/components/kid/mathSticks";

describe("小棒讲解 · 进位加法", () => {
  it("8 + 7：单根满十 → 捆成 1 捆，剩 5 根", () => {
    const plan = buildStickPlan(8, 7, "add");
    expect(plan.answer).toBe(15);
    expect(plan.steps).toHaveLength(5);
    const carry = plan.steps.find((s) => s.title.includes("满十"));
    expect(carry).toBeTruthy();
    expect(carry!.tens).toBe(1);
    expect(carry!.ones).toBe(5);
    expect(carry!.focus).toBe("bundle");
    expect(plan.steps[plan.steps.length - 1].done).toBe(true);
    expect(plan.steps[plan.steps.length - 1].desc).toContain("8 + 7 = 15");
  });

  it("27 + 15：十位相加带上新捆的 1 捆", () => {
    const plan = buildStickPlan(27, 15, "add");
    expect(plan.answer).toBe(42);
    const last = plan.steps[plan.steps.length - 1];
    expect(last.tens).toBe(4);
    expect(last.ones).toBe(2);
  });

  it("不进位（3 + 4）：明确说明不用进位", () => {
    const plan = buildStickPlan(3, 4, "add");
    const step = plan.steps.find((s) => s.title.includes("没满十"));
    expect(step).toBeTruthy();
    expect(step!.tens).toBe(0);
    expect(step!.ones).toBe(7);
  });
});

describe("小棒讲解 · 退位减法", () => {
  it("32 − 15：拆 1 捆变 10 根，再拿走 5 根", () => {
    const plan = buildStickPlan(32, 15, "sub");
    expect(plan.answer).toBe(17);
    const borrow = plan.steps.find((s) => s.title.includes("不够减"));
    expect(borrow).toBeTruthy();
    expect(borrow!.tens).toBe(2);
    expect(borrow!.ones).toBe(12);
    const after = plan.steps.find((s) => s.title.includes("单根里拿走"));
    expect(after!.ones).toBe(7);
    expect(plan.steps[plan.steps.length - 1].tens).toBe(1);
  });

  it("45 − 12：个位够减，不拆捆", () => {
    const plan = buildStickPlan(45, 12, "sub");
    expect(plan.answer).toBe(33);
    expect(plan.steps.some((s) => s.title.includes("直接拿走"))).toBe(true);
    expect(plan.steps.some((s) => s.title.includes("不够减"))).toBe(false);
  });

  it("被减数小于减数时交换，不出现负数", () => {
    const plan = buildStickPlan(5, 9, "sub");
    expect(plan.a).toBe(9);
    expect(plan.b).toBe(5);
    expect(plan.answer).toBe(4);
  });

  it("输入超过 99 会被夹到两位数范围", () => {
    const plan = buildStickPlan(150, 20, "add");
    expect(plan.a).toBe(99);
    expect(plan.b).toBe(20);
    expect(plan.answer).toBe(119);
  });
});

describe("小棒讲解 · 快捷例题", () => {
  it("每题都能算出正确答案且步骤非空", () => {
    for (const p of STICK_PRESETS) {
      const plan = buildStickPlan(p.a, p.b, p.op);
      expect(plan.steps.length).toBeGreaterThanOrEqual(4);
      expect(plan.answer).toBe(p.op === "add" ? p.a + p.b : p.a - p.b);
    }
  });
});
