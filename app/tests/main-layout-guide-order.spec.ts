// 从全局设置返回主界面时「启动层 + 首启引导」两层叠加的回归契约：
//   1) 功能引导必须高于启动层，不能被启动画面从中间截断；
//   2) 首启引导必须等启动层收尾（@finished）后再弹；
//   3) 启动层本次不播（已播过）时必须立即通知外层，不能把引导卡住。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

function read(rel: string): string {
  return readFileSync(resolve(__dirname, rel), "utf8");
}

const MAIN = read("../src/components/layout/MainLayout.vue");
const GUIDE = read("../src/components/common/FeatureGuide.vue");
const SPLASH = read("../src/components/StartupSplash.vue");

function zIndex(src: string, selector: string): number {
  const m = new RegExp(`${selector}\\s*\\{[^}]*z-index:\\s*(\\d+)`).exec(src);
  return m ? Number(m[1]) : NaN;
}

describe("主界面引导层级与弹出顺序", () => {
  it("功能引导 z-index 必须高于启动层（整卡可见，不被截断）", () => {
    const guideZ = zIndex(GUIDE, "\\.fg-mask");
    const splashZ = zIndex(SPLASH, "\\.splash-screen");
    expect(Number.isFinite(guideZ)).toBe(true);
    expect(Number.isFinite(splashZ)).toBe(true);
    expect(guideZ).toBeGreaterThan(splashZ);
  });

  it("首启引导延迟到启动层收尾后再弹", () => {
    expect(MAIN).toContain("flushPendingGuide");
    expect(MAIN).toMatch(/function onBootFinished\(\)\s*\{[\s\S]*flushPendingGuide\(\)/);
    // 不能在 setup 里直接把 showGuide 置 true，否则启动动画期间就会叠上来
    expect(MAIN).not.toMatch(/showGuide\.value\s*=\s*true;\s*localStorage\.setItem\(LS_GUIDE_SEEN/);
  });

  it("启动层本次不播时立即通知外层，别把引导永久卡住", () => {
    expect(SPLASH).toMatch(/if \(!visible\.value\)\s*\{\s*emit\("finished"\)/);
  });

  it("开机视频默认取消：打开软件不再播放", () => {
    expect(SPLASH).toMatch(/let playedThisLaunch = true;/);
  });
});
