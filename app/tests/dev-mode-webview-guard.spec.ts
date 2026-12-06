// 开发者模式「幽灵窗口」防护接线契约测试。
//
// 原生 WebView2 子窗口永远盖在 HTML 之上：进入开发者模式（DevTerminal 纯 API 终端）时
// 必须把中间网页硬隐藏 + 移到屏幕外（-10000,-10000），否则网页会压住终端——即「幽灵窗口遮挡」。
// 同时任何 bounds 同步（自检轮询 / resize 连发 / 挂载后定时器）都不得把它拉回右栏。
//
// 用源码契约守住四条接线（不 mount 组件：webchat store 依赖半个 @tauri-apps 世界）：
//   1. MainLayout 的 dev.enabled watcher 进入时调 hardHideWebview
//   2. devmode.ts setEnabled(true) 也硬隐藏（双保险，冷启动/动态导入兜底）
//   3. webchat.hardHideWebview 置 modeHidden + 隐藏 + 移屏（-10000）
//   4. updateBounds / selfCheckBounds / restoreWebview 在 modeHidden 期间不得拉回
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const LAYOUT = "../src/components/layout/MainLayout.vue";
const DEVMODE = "../src/stores/devmode.ts";
const WEBCHAT = "../src/stores/webchat.ts";
const DEVTERM = "../src/components/dev/DevTerminal.vue";

describe("开发者模式幽灵窗口防护", () => {
  it("MainLayout 的 dev watcher 进入开发者模式时调 hardHideWebview", () => {
    const src = read(LAYOUT);
    // dev.enabled watcher 的 on 分支必须硬隐藏网页
    const seg = src.slice(src.indexOf("dev.enabled"), src.indexOf("was === undefined"));
    expect(seg).toMatch(/if \(on\)\s*\{[^}]*hardHideWebview/);
  });

  it("devmode.ts setEnabled(true) 双保险硬隐藏（冷启动/动态导入兜底）", () => {
    const src = read(DEVMODE);
    // setEnabled 到「下一个方法」之前；内含动态导入 webchat 的硬隐藏兜底
    // 签名带 opts（V9.6 起支持 persist:false，平台自动切通道不写盘），这里只认前缀。
    const start = src.indexOf("setEnabled(on: boolean");
    expect(start).toBeGreaterThan(-1);
    const seg = src.slice(start, src.indexOf("async ", start));
    expect(seg).toMatch(/hardHideWebview/);
    expect(seg).toMatch(/modeHidden\s*=\s*true/);
  });

  it("webchat.hardHideWebview 隐藏 + 移出屏幕（-10000），且置 modeHidden", () => {
    const src = read(WEBCHAT);
    const start = src.indexOf("async hardHideWebview");
    const end = src.indexOf("async restoreWebview");
    const seg = src.slice(start, end);
    expect(seg).toContain("this.modeHidden = true");
    expect(seg).toMatch(/setWebChatVisible\(false\)/);
    expect(seg).toMatch(/setWebChatBounds\(-10000, -10000/);
  });

  it("modeHidden 期间 updateBounds / selfCheckBounds / restoreWebview 都不得拉回右栏", () => {
    const src = read(WEBCHAT);
    // updateBounds 在 modeHidden 时必须早退（updateBounds 位于 applyVisibility 之后）
    const ub = src.slice(src.indexOf("async updateBounds"), src.indexOf("async selfCheckBounds"));
    expect(ub).toMatch(/if \(this\.modeHidden\) return/);
    // applyVisibility 硬互斥：最小化 / 开发者模式都强制不可见（原生层盖在 HTML 之上，v-show 挡不住）
    expect(src).toMatch(/const visible = !windowMinimized && !useDevmodeStore\(\)\.enabled && this\.shouldShow/);
    // attach 常规路径在开发者模式放弃（不创建子 Webview）；
    // force=true 仅供副脑兜底后台挂载，且必须先立 modeHidden，绝不亮到中栏。
    const attach = src.slice(src.indexOf("async attach"), src.indexOf("async switchSite"));
    expect(attach).toMatch(/if \(devOn && !force\) return null/);
    expect(attach).toMatch(/this\.modeHidden = true/);
  });

  it("DevTerminal 挂载即硬隐藏网页（第三层兜底，防底部模型芯片被压住）", () => {
    const src = read(DEVTERM);
    const start = src.indexOf("void skills.ensure()");
    expect(start).toBeGreaterThan(-1);
    const seg = src.slice(start, src.indexOf("void dev.loadGateway()", start));
    expect(seg).toMatch(/hardHideWebview/);
    expect(seg).toMatch(/modeHidden\s*=\s*true/);
    expect(seg).toMatch(/applyVisibility/);
  });

  it("最小化联动：Rust window://minimized 事件监听 + 恢复时 updateBounds/applyVisibility 落位", () => {
    const src = read(WEBCHAT);
    const guard = src.slice(src.indexOf("ensureWindowStateGuard"), src.indexOf("interface Rect"));
    // 前端必须监听 Rust 发的最小化事件（最小化 → windowMinimized=true 禁显）
    expect(guard).toMatch(/listen<boolean>\("window:\/\/minimized"/);
    // 恢复分支：等一帧落位 → updateBounds + applyVisibility（与 Rust 的 show_native 配合，
    // 容器 HWND 被救回后由前端重新定位并 put_IsVisible 真正亮出）
    expect(guard).toMatch(/requestAnimationFrame/);
    expect(guard).toMatch(/updateBounds\(true\)/);
    expect(guard).toMatch(/applyVisibility\(\)/);
  });
});
