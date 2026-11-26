// 右栏执行日志抽屉的高度规则。
// 回归点：V9.0.1 真机 —— 隐藏代码预览后日志仍停在 40%，下方 60% 空黑。
import { describe, expect, it } from "vitest";
import {
  LOG_DRAWER_COLLAPSED_H,
  LOG_DRAWER_FILL,
  LOG_DRAWER_SPLIT,
  logDrawerHeight,
} from "../src/utils/logDrawerHeight";

describe("logDrawerHeight · 右栏日志抽屉高度", () => {
  it("收起态：只留折叠条高度", () => {
    expect(logDrawerHeight({ dragH: null, open: false, showCode: true })).toBe("48px");
    expect(logDrawerHeight({ dragH: null, open: false, showCode: false })).toBe("48px");
    expect(LOG_DRAWER_COLLAPSED_H).toBe(48);
  });

  it("展开 + 代码预览同屏：日志占 40%，把高度让给代码", () => {
    expect(logDrawerHeight({ dragH: null, open: true, showCode: true })).toBe(LOG_DRAWER_SPLIT);
    expect(LOG_DRAWER_SPLIT).toBe("40%");
  });

  it("展开 + 代码预览隐藏：日志吃满整个右栏（Bug 修复点）", () => {
    expect(logDrawerHeight({ dragH: null, open: true, showCode: false })).toBe(LOG_DRAWER_FILL);
    expect(LOG_DRAWER_FILL).toBe("100%");
  });

  it("用户拖过的高度优先：视图开关不许改写用户亲手调的高度", () => {
    expect(logDrawerHeight({ dragH: 260, open: true, showCode: false })).toBe("260px");
    expect(logDrawerHeight({ dragH: 260, open: true, showCode: true })).toBe("260px");
  });

  it("拖过但已收起拖拽值被清空 → 回到规则本身，不会残留像素高度", () => {
    // 组件在 toggle() 里把 dragH 置回 null，这里验证 null 一定走规则分支
    expect(logDrawerHeight({ dragH: null, open: true, showCode: false })).not.toMatch(/px$/);
  });

  it("支持自定义折叠高度（窄栏 / 紧凑模式预留）", () => {
    expect(logDrawerHeight({ dragH: null, open: false, showCode: true, collapsedH: 36 })).toBe("36px");
  });
});
