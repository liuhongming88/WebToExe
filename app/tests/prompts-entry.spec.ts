// 💡 提示词直达图标 → 扩展中心【提示词】Tab 的接线契约测试。
//
// 两个入口共用一条链路：
//   ① 开发者对话栏的工具岛甲板（DevToolDeck 💡）→ emit "open-hub" → MainLayout.openHubFromDev
//   ② 专业模式输入工具栏（FloatingDock 控制坞）→ layout.requestOpenPrompts() → MainLayout 挂载期消费
// 与 🎁 Token 福利 / 📱 手机遥控同一套「先置位、再由持有 ExtensionHub 实例的一方 focusTab」机制，
// 组件树深处的面板拿不到实例，所以必须走事件 / store 标志，禁止各自 import 一份扩展中心。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const DEV = "../src/components/dev/DevTerminal.vue";
const DOCK = "../src/components/workbench/FloatingDock.vue";
const LAYOUT = "../src/components/layout/MainLayout.vue";
const HUB = "../src/components/ExtensionHub.vue";
const LAYOUT_STORE = "../src/stores/layout.ts";

describe("💡 提示词直达 · 开发者对话栏", () => {
  it("对话框左侧只留 ＋ 与 ⋯（权限/线路/辩论/提示词/截图都在 ⋯ 菜单）", () => {
    const src = read(DEV);
    const leftStart = src.indexOf('<div class="bar-left">');
    const rightStart = src.indexOf('<div class="bar-right">');
    expect(leftStart).toBeGreaterThan(-1);
    expect(rightStart).toBeGreaterThan(leftStart);
    const barLeft = src.slice(leftStart, rightStart);
    expect(barLeft).toContain('class="icon plus"');
    expect(barLeft).toContain('class="icon tools"');
    expect(barLeft).toContain("tools-pop");
    expect(barLeft).toContain("setPermLevel(p.id)");
    expect(barLeft).toContain("toggleRoute");
    expect(barLeft).toContain("agent.toggleDebate()");
    expect(barLeft).toContain('emit(\'open-hub\', \'prompts\')');
    expect(barLeft).not.toContain('class="icon shot"');
    expect(barLeft).not.toContain('class="icon mic"');
    const barRight = src.slice(rightStart);
    expect(barRight).toContain('class="icon clear"');
    // 齿轮全局设置已从对话框移除（左下角导航已有），原位换成常驻截图相机
    expect(barRight).not.toContain('class="icon settings"');
    expect(barRight).toContain('class="icon shot"');
    expect(barRight).toContain('class="icon mic"');
    // 坞里不再重复一份 💡（去重原则：气泡与对话框不重复同一入口）
    expect(read(DOCK)).not.toContain('class="dk-btn prompt"');
  });

  it("MainLayout 收到事件后开弹层并 focusTab('prompts')", () => {
    const src = read(LAYOUT);
    // 工具岛统一用一条 open-hub：甲板把「开哪一页」交给持 ExtensionHub 实例的 MainLayout
    expect(src).toContain('@open-hub="openHubFromDev"');
    const at = src.indexOf("async function openHubFromDev");
    expect(at, "找不到 openHubFromDev").toBeGreaterThan(-1);
    const fn = src.slice(at, at + 600);
    expect(fn).toContain("showExtension.value = true");
    expect(fn).toContain("focusTab?.(");
    // 必须先等一帧再切 Tab，否则打在上一个实例上无效
    expect(fn).toContain("await nextTick()");
  });
});

describe("💡 提示词直达 · 输入工具栏", () => {
  it("FloatingDock 不再重复 💡（提示词已回到 composer），也不直接 import 扩展中心", () => {
    const src = read(DOCK);
    expect(src).not.toContain('class="dk-btn prompt"');
    expect(src).toContain("layout.requestOpenHubTab('installed')");
    expect(src).toContain("layout.requestOpenTokenWelfare()");
    expect(src).not.toContain("ExtensionHub");
  });

  it("layout store 提供 request / consume 一次配对", () => {
    const src = read(LAYOUT_STORE);
    expect(src).toContain("pendingOpenPrompts: false");
    expect(src).toContain("requestOpenPrompts()");
    expect(src).toContain("consumeOpenPrompts(): boolean");
    const at = src.indexOf("consumeOpenPrompts(): boolean");
    const fn = src.slice(at, at + 200);
    // 一次性：读完即清，避免下次挂载又弹一遍
    expect(fn).toContain("this.pendingOpenPrompts = false");
  });

  it("MainLayout 挂载时消费标志并直达提示词页", () => {
    const src = read(LAYOUT);
    const at = src.indexOf("layout.consumeOpenPrompts()");
    expect(at).toBeGreaterThan(-1);
    expect(src.slice(at, at + 200)).toContain("openPromptsHub()");
  });

  it("组件已挂载时的请求必须有 watch 兜住（否则点了没反应）", () => {
    const src = read(LAYOUT);
    expect(src).toMatch(/watch\(\s*\(\) => layout\.pendingOpenPrompts/);
    // watch 回调里也要先 consume 再开页，避免重复弹
    const at = src.indexOf("() => layout.pendingOpenPrompts");
    const body = src.slice(at, at + 260);
    expect(body).toContain("consumeOpenPrompts()");
    expect(body).toContain("openPromptsHub()");
  });
});

describe("💡 提示词直达 · 扩展中心", () => {
  it("prompts 是合法 Tab 且 focusTab 对外暴露", () => {
    const src = read(HUB);
    expect(src).toMatch(/type ExtTab = [^;]*"prompts"/);
    expect(src).toContain('{ id: "prompts"');
    expect(src).toContain("defineExpose({ focusTab })");
  });

  it("扩展中心实例仍然只有一个（多个实例会让 focusTab 打错对象）", () => {
    const src = read(LAYOUT);
    const instances = src.match(/<ExtensionHub[\s>]/g) ?? [];
    expect(instances).toHaveLength(1);
  });
});
