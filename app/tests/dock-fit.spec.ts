// 中栏控制坞自适应收缩 · 量测口径契约（8.4.43）
//
// 8.4.42 用 `scrollWidth - clientWidth > 4` 判溢出：dock 作为 flex 子项没有宽度上限、
// 子按钮全部 flex-shrink:0，clientWidth 永远等于内容宽 → 恒不溢出 →
// 图标不收进「⋯更多」，直接被中栏裁掉（真机可见 ⋯ 被切一半）。
// 这里把口径固化成纯函数，防止再退回旧写法。
import { describe, expect, it } from "vitest";
import {
  DOCK_FIT_MAX,
  dockOverflows,
  measureDock,
  nextFitLevel,
} from "../src/utils/dockFit";

function fakeDock(opts: {
  scrollWidth: number;
  rectWidth?: number;
  offsetWidth?: number;
  clientWidth: number;
  hostWidth: number;
}) {
  const el = {
    scrollWidth: opts.scrollWidth,
    offsetWidth: opts.offsetWidth ?? opts.scrollWidth,
    clientWidth: opts.clientWidth,
    getBoundingClientRect: () => ({ width: opts.rectWidth ?? opts.scrollWidth }),
    parentElement: { clientWidth: opts.hostWidth },
  };
  return el as unknown as HTMLElement;
}

describe("控制坞量测口径", () => {
  it("可用宽取父容器（中栏），不是自身 clientWidth —— 旧口径恒 0 的回归防线", () => {
    // dock 自身 clientWidth 被内容撑到 410，中栏只有 380
    const box = measureDock(fakeDock({ scrollWidth: 410, clientWidth: 410, hostWidth: 380 }));
    expect(box).not.toBeNull();
    expect(box!.contentWidth).toBe(410);
    expect(box!.availWidth).toBe(380);
    expect(dockOverflows(box!.contentWidth, box!.availWidth)).toBe(true);
  });

  it("宽窗口（中栏比内容宽）不误收", () => {
    const box = measureDock(fakeDock({ scrollWidth: 410, clientWidth: 410, hostWidth: 720 }));
    expect(dockOverflows(box!.contentWidth, box!.availWidth)).toBe(false);
    expect(nextFitLevel(0, box!.contentWidth, box!.availWidth)).toBe(0);
  });

  it("只差 3px 在 4px 容差内，不算溢出", () => {
    expect(dockOverflows(383, 380)).toBe(false);
    // 差 5px 才算
    expect(dockOverflows(385, 380)).toBe(true);
  });

  it("量不到（元素缺失/宽度为 0）返回 null，不误判", () => {
    expect(measureDock(null)).toBeNull();
    const el = { scrollWidth: 0, offsetWidth: 0, clientWidth: 0, getBoundingClientRect: () => ({ width: 0 }), parentElement: null };
    expect(measureDock(el as unknown as HTMLElement)).toBeNull();
  });

  it("阶梯逐档收，最多 4 档，拉宽立刻归零", () => {
    expect(nextFitLevel(0, 500, 380)).toBe(1);
    expect(nextFitLevel(3, 500, 380)).toBe(DOCK_FIT_MAX);
    expect(nextFitLevel(4, 500, 380)).toBe(DOCK_FIT_MAX);
    expect(nextFitLevel(4, 380, 500)).toBe(0);
  });

  it("非数值输入不崩、不判溢出", () => {
    expect(dockOverflows(Number.NaN, 380)).toBe(false);
    expect(dockOverflows(500, Number.POSITIVE_INFINITY)).toBe(false);
  });
});
