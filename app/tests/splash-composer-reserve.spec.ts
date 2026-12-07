// 开机视频与中栏底部工具条的层级 / 几何契约测试。
// 用户口径：视频高度满屏，中心整体上移一个对话框高度，对话框与工具按钮置于最顶层，
// 不能再出现「视频和对话框中间断开了」的留白。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const SPLASH = "../src/components/StartupSplash.vue";
const LAYOUT = "../src/components/layout/MainLayout.vue";
const DEVTERMINAL = "../src/components/dev/DevTerminal.vue";

describe("🎬 开机视频 · 满屏 + 对话框置顶", () => {
  it("启动层铺满中栏；底部由对话框高度留工具栏缺口（不再铺满遮工具栏）", () => {
    const src = read(SPLASH);
    expect(src).not.toContain("inset: 0;");
    expect(src).toContain("bottomInset");
    expect(src).toContain("--splash-dialog-h");
    // 新契约：底部由 --splash-dialog-h 留出（工具栏区域不被黑底覆盖）
    expect(src).toMatch(/\.splash-screen \{[\s\S]*?bottom: var\(--splash-dialog-h, 0px\);/);
    // 旧契约（黑底 bottom:0 + 视频上移）已废弃：黑底铺满会盖住底部工具栏
    expect(src).not.toMatch(/\.splash-screen \{[\s\S]*?bottom: 0;/);
    expect(src).not.toContain("bottom: `${Math.max(0, bottomInset)}px`");
  });

  it("视频高度满屏（黑底已留工具栏缺口后，100% 即可视区，无需上移）", () => {
    const src = read(SPLASH);
    expect(src).toContain("height: 100%;");
    expect(src).not.toContain("height: calc(100% + var(--splash-dialog-h, 0px))");
    expect(src).not.toContain("translateY(calc(-1 * var(--splash-dialog-h, 0px)))");
  });

  it("对话框与工具坞浮在启动视频之上（z-index 高于 3000）", () => {
    const term = read(DEVTERMINAL);
    // composer-wrap 3001 高于启动视频 3000；坞收进它的 dock-pop（同层叠上下文内）
    expect(term).toMatch(/\.composer-wrap \{[\s\S]*?z-index: 3001/);
    expect(term).toContain('class="dock-pop"');
    expect(term).toContain("<FloatingDock");
    // 坞不再单开 MainLayout 的 dev-dock-merge
    expect(read(LAYOUT)).not.toContain("dev-dock-merge");
  });

  it("MainLayout 按「中栏底边 → 输入框顶边」实测，不用写死像素", () => {
    const src = read(LAYOUT);
    expect(src).toContain("measureSplashBottom");
    // 贴的是输入框本体 .composer，不是会带上「继续上次任务」气泡的外层 wrap
    expect(src).toContain('.querySelector<HTMLElement>(".composer")');
    expect(src).toContain('.querySelector<HTMLElement>(".composer-wrap")');
    expect(src).toContain("cRect.bottom - wRect.top");
    expect(src).toContain(':bottom-inset="splashBottom"');
    expect(src).toContain('ref="centerEl"');
  });

  it("视频底边贴输入框上沿：提示气泡（续跑/生成中）不参与留白计算", () => {
    const src = read(LAYOUT);
    // 先取 .composer，取不到才退 .composer-wrap
    expect(src.indexOf('.querySelector<HTMLElement>(".composer")')).toBeLessThan(
      src.indexOf('.querySelector<HTMLElement>(".composer-wrap")'),
    );
    // 输入框本体与 wrap 都订阅尺寸变化，气泡增减不会让视频停在旧位置
    expect(src).toMatch(/if \(composer\) splashRO\.observe\(composer\)/);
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
