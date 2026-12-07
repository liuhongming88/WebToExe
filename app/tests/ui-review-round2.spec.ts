// 📐 刘总真机审查第 2 轮 · 3 条 UI 诉求的回归锁（源码契约）
//   1. 儿童模式按钮（👦）从底部坞搬到标题栏，位于手机图标左边
//   2. 对话框下移到底边：开发者模式下底部坞里已无按钮，整条坞归零隐藏
//   3. 标题栏关闭按钮 X 用白色，不再用红色
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, "../src/components", p), "utf8");
const TITLEBAR = "layout/TitleBar.vue";
const DOCK = "workbench/FloatingDock.vue";
const LAYOUT = "layout/MainLayout.vue";

describe("📐 真机审查第 2 轮 · 儿童模式入口", () => {
  it("标题栏里有模式切换（三档常驻，2026-11-28 恢复专业入口后不再按儿童态隐藏），且排在手机图标左边；底部坞里不再有它", () => {
    const tb = read(TITLEBAR);
    const kidAt = tb.indexOf('<ModeSwitch class="tb-kid" variant="single"');
    const phoneAt = tb.indexOf('class="tb-phone"');
    expect(kidAt).toBeGreaterThan(-1);
    expect(phoneAt).toBeGreaterThan(kidAt);
    expect(read(DOCK)).not.toContain("<ModeSwitch");
    expect(read(DOCK)).not.toContain("dock-seg");
  });
});

describe("📐 真机审查第 2 轮 · 对话框贴底", () => {
  it("开发者模式底部坞收进对话框「⋯」（DevTerminal.dock-pop，不再单开 MainLayout 的 dev-dock-merge）", () => {
    const layout = read(LAYOUT);
    const term = read("dev/DevTerminal.vue");
    // 坞不再挂在 MainLayout 底部
    expect(layout).not.toContain("dev-dock-merge");
    expect(layout).not.toContain("<FloatingDock");
    // 坞收进 DevTerminal 的「⋯」弹出面板（dock-pop 内含 FloatingDock，5 秒自动收起）
    expect(term).toContain('class="dock-pop"');
    expect(term).toContain("<FloatingDock");
    // 气泡锚在 ⋯ 左侧、浮在输入框上方（从 ⋯ 向右展开）
    expect(term).toMatch(/\.dock-pop \{[\s\S]*?bottom: calc\(100% \+ 10px\)[\s\S]*?left: 16px/);
  });
});

describe("📐 真机审查第 2 轮 · 关闭按钮 X", () => {
  it("X 用常规文字色，源码里不再有红色（含悬停红底）", () => {
    const tb = read(TITLEBAR);
    const closeRule = tb.slice(tb.indexOf(".tb-ctl.close {"), tb.indexOf("浅色主题"));
    expect(closeRule).toMatch(/\.tb-ctl\.close \{[\s\S]*?color:\s*var\(--text-main\)/);
    for (const red of ["#ff8b84", "#e81123", "#c50f1f", "#c62828", "#d64a63"]) {
      expect(tb).not.toContain(red);
    }
  });
});
