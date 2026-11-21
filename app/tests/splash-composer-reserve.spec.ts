// 开机视频给中栏底部工具条让位的契约测试。
// 用户口径：「视频要把窗口中间下边工具栏留出来，不要下面抵满了」——
// 即中栏底部的输入框（👦 / 💰我的API / 🎤 / 📷 / ↑ 那排）+ 悬浮坞不能被视频压住。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const SPLASH = "../src/components/StartupSplash.vue";
const LAYOUT = "../src/components/layout/MainLayout.vue";

describe("🎬 开机视频 · 中栏底部工具条留白", () => {
  it("启动层不再是 inset:0 铺满，底边由 bottomInset 控制", () => {
    const src = read(SPLASH);
    expect(src).not.toContain("inset: 0;");
    expect(src).toContain("bottomInset");
    expect(src).toContain("bottom: `${Math.max(0, bottomInset)}px`");
    // 左侧/顶/右仍顶满，只让底部那一截
    expect(src).toMatch(/top: 0;[\s\S]{0,80}left: 0;/);
  });

  it("MainLayout 按「中栏底边 → 输入框顶边」实测，不用写死像素", () => {
    const src = read(LAYOUT);
    expect(src).toContain("measureSplashBottom");
    expect(src).toContain('.querySelector<HTMLElement>(".composer-wrap")');
    expect(src).toContain("cRect.bottom - wRect.top");
    expect(src).toContain(':bottom-inset="splashBottom"');
    expect(src).toContain('ref="centerEl"');
  });

  it("输入框长高 / 窗口拉伸 / 换模式都会重新量（不订阅尺寸就会停在旧留白）", () => {
    const src = read(LAYOUT);
    expect(src).toContain("new ResizeObserver");
    expect(src).toContain("watchComposerBand");
    // 模式切换（dev / kid / chat）后重算
    expect(src).toContain("dev.enabled, kid.enabled, mode.mode");
    // 卸载解绑，避免监听器泄漏
    expect(src).toContain("splashRO?.disconnect()");
  });

  it("聊天 / 儿童模式没有工具条时回到铺满（0 而不是硬留一截黑边）", () => {
    const src = read(LAYOUT);
    expect(src).toContain("splashBottom.value = 0;");
    expect(src).toMatch(/inset > 0 && inset < cRect\.height \* 0\.6/);
  });
});
