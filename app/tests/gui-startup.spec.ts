// V8.6 GUI 启动判定：进程活着不等于软件起来了。
import { describe, expect, it } from "vitest";
import { judgeGuiStartup } from "../src/utils/guiStartup";
import type { WindowPixels } from "../src/api/invoke";

function px(over: Partial<WindowPixels>): WindowPixels {
  return {
    found: true,
    width: 1280,
    height: 800,
    avgR: 90,
    avgG: 120,
    avgB: 160,
    stddev: 40,
    uniqueColors: 120,
    pureWhite: false,
    pureBlack: false,
    isBlank: false,
    sampleCount: 2000,
    candidateWindows: 1,
    ...over,
  };
}

describe("judgeGuiStartup", () => {
  it("找到窗口且非空白 = 启动成功", () => {
    const v = judgeGuiStartup(4242, px({}), 3000);
    expect(v.ok).toBe(true);
    expect(v.note).toContain("启动成功");
    expect(v.note).toContain("1280×800");
  });

  it("没找到窗口 = 失败（不能凭进程存活报成功）", () => {
    const v = judgeGuiStartup(4242, px({ found: false, isBlank: true }), 5000);
    expect(v.ok).toBe(false);
    expect(v.note).toContain("没有出现可见窗口");
  });

  it("白屏 / 黑屏 / 单色 = 失败并说明原因", () => {
    expect(judgeGuiStartup(1, px({ isBlank: true, pureWhite: true }), 3000).note).toContain("白屏");
    expect(judgeGuiStartup(1, px({ isBlank: true, pureBlack: true }), 3000).note).toContain("黑屏");
    expect(judgeGuiStartup(1, px({ isBlank: true }), 3000).note).toContain("单色");
  });

  it("没有 pid / 判定通道不可用时，不误判为失败", () => {
    expect(judgeGuiStartup(0, null, 0).ok).toBe(true);
    expect(judgeGuiStartup(99, null, 3000).ok).toBe(true);
    expect(judgeGuiStartup(99, null, 3000).note).toContain("不可用");
  });
});
