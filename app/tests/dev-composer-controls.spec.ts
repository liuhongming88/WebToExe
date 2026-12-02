// 输入栏与控制坞的「谁放哪」契约。
//
// 背景（2026-11-26 刘总新需求）：
//   ① 标题栏 💬 网页 AI 入口取消；
//   ② 🐑 薅羊毛 / ⚔️ 圆桌 / 💡 提示词 三个决策项从开发者终端 ⋯ 菜单上移到底部控制坞（FloatingDock）；
//   ③ 终端 ⋯ 三个点改成盾牌，菜单收终端工具、权限三档 + 测试不限流。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const DEV = "../src/components/dev/DevTerminal.vue";
const DOCK = "../src/components/workbench/FloatingDock.vue";
const SITE = "../src/components/webchat/SiteManager.vue";

describe("开发者终端输入栏 · 决策项已上移到底部坞", () => {
  it("🐑/💰 线路单切换在控制坞：确认切 API 走 activatePrivateProvider，未配置跳设置页", () => {
    const dock = read(DOCK);
    expect(dock).toContain("async function toggleRoute()");
    expect(dock).toMatch(/toggleRoute[\s\S]{0,900}?security\.request/);
    expect(dock).toContain("activatePrivateProvider");
    expect(dock).toMatch(/router\.push\("\/settings\?tab=models"\)/);
    expect(dock).not.toContain("setRouteFree");
    expect(dock).not.toContain("setRouteApi");
    const src = read(DEV);
    expect(src).not.toContain("async function toggleRoute()");
  });

  it("⚔️ 圆桌辩论入口在控制坞：调用 agent.toggleDebate，状态看 debateUiOn", () => {
    const dock = read(DOCK);
    expect(dock).toContain("agent.toggleDebate()");
    expect(dock).toContain("agent.debateUiOn");
    const src = read(DEV);
    expect(src).not.toContain("agent.toggleDebate()");
  });

  it("💡 提示词库入口在控制坞：打开扩展中心【提示词】", () => {
    const dock = read(DOCK);
    expect(dock).toContain("layout.requestOpenHubTab('prompts')");
    expect(dock).toContain('name="lightbulb"');
    const src = read(DEV);
    expect(src).not.toContain("open-hub");
  });

  it("终端 ⋯ 菜单收成盾牌：集中终端工具、权限三档 + 测试不限流", () => {
    const src = read(DEV);
    const barLeft = src.slice(src.indexOf('<div class="bar-left">'), src.indexOf('<div class="bar-right">'));
    expect(barLeft).toContain("M12 3l8 3v6c0 5");
    expect(barLeft).not.toContain("🐑");
    expect(barLeft).not.toContain("⚔️");
    expect(barLeft).not.toContain("💡");
    expect(barLeft).toContain("perm-item");
    expect(barLeft).toContain("toggleTestUnlimited");
  });

  it("低频终端操作集中在工具菜单，右侧只保留截图、语音和主操作", () => {
    const src = read(DEV);
    const toolsStart = src.indexOf('class="mini-pop tools-pop"');
    const permStart = src.indexOf('<div class="mini-head">权限', toolsStart);
    const tools = src.slice(toolsStart, permStart);
    expect(tools).toContain("clearTerminal()");
    expect(tools).toContain("layout.requestOpenHubTab('multiend')");
    expect(tools).toContain("runScrapling");

    const rightStart = src.indexOf('<div class="bar-right">');
    const sendStart = src.indexOf('class="send"', rightStart);
    const right = src.slice(rightStart, sendStart);
    expect(right).toContain('class="icon shot"');
    expect(right).toContain('class="icon mic"');
    expect(right).not.toContain('class="icon clear"');
    expect(right).not.toContain('class="icon multi"');
    expect(src).not.toContain("headMenuOpen");
  });

  it("「继续上次任务」气泡带 ✕：按任务 id 记忆关闭，任务本身保留", () => {
    const src = read(DEV);
    expect(src).toContain("queue-hint-x");
    expect(src).toContain("resumeDismissedFor");
    expect(src).toMatch(/resumeDismissedFor = queue\.resumable\?\.id/);
    expect(src).toMatch(/resumeDismissedFor\.value !== t\.id/);
  });
});

describe("控制坞 · 决策项常驻", () => {
  it("🎤/📷 只在没有 composer 的网页态出现（dev.enabled 时整段隐藏）", () => {
    const src = read(DOCK);
    const gate = src.indexOf('<template v-if="!dev.enabled">');
    const mic = src.indexOf('title="截屏并上传到网页"');
    expect(gate, "找不到语音/截屏的 dev.enabled 闸门").toBeGreaterThan(-1);
    expect(mic, "找不到坞里的截屏按钮").toBeGreaterThan(gate);
  });

  it("🐑 线路图标在坞里常驻（随 dev.onFreePool 渲染状态）", () => {
    const src = read(DOCK);
    expect(src).toContain("toggleRoute()");
    expect(src).toContain('name="coins"');
    expect(src).toContain("dev.onFreePool");
  });

  it("🌐 站点按钮常驻、不受 fitLevel 收缩，且打开的是独立面板", () => {
    const src = read(DOCK);
    const at = src.indexOf('class="dk-btn site"');
    expect(at, "坞上缺 🌐 站点按钮").toBeGreaterThan(-1);
    const tagStart = src.lastIndexOf("<button", at);
    expect(tagStart, "🌐 按钮前找不到开标签").toBeGreaterThan(-1);
    expect(src.slice(tagStart, at)).not.toMatch(/v-if=/);
    expect(src).toContain("SiteManager");
  });
});

describe("🌐 站点管理面板 · 添加/删除/恢复都在", () => {
  it("面板自带切换、删除、一键添加与恢复隐藏站点", () => {
    const src = read(SITE);
    expect(src).toContain("switchSite");
    expect(src).toContain("hideSite");
    expect(src).toContain("restoreHiddenSites");
    expect(src).toContain("addSite");
    expect(src).toMatch(/hideSite[\s\S]{0,200}?restoreHiddenSites|restoreHiddenSites/);
  });
});
