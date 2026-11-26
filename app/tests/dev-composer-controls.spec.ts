// 输入栏与控制坞的「谁放哪」契约。
//
// 背景（真机验收两轮反复踩到）：
//   ① 控制坞（FloatingDock）会随中栏变窄把次要图标收进「⋯」，用户就以为按钮丢了；
//   ② 开发者终端自带 🎤📷，坞里再放一份 = 同一行两个话筒两个相机，还白占宽度；
//   ③ 网页站点（添加 / 删除 / 换掉豆包）原先埋在一整段「⋯」列表里，用户找不到。
// 所以固定成：composer 常驻「这次怎么跑」的决定项，坞负责工具项，站点管理独立成面板。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const DEV = "../src/components/dev/DevTerminal.vue";
const DOCK = "../src/components/workbench/FloatingDock.vue";
const SITE = "../src/components/webchat/SiteManager.vue";

describe("开发者终端输入栏 · 常驻决策项", () => {
  it("🐑/💰 线路为单切换按钮：点一下弹确认框再切，确认切 API 走 activatePrivateProvider", () => {
    const src = read(DEV);
    const barLeft = src.slice(src.indexOf('<div class="bar-left">'), src.indexOf('<div class="bar-right">'));
    expect(barLeft).toContain("🐑");
    expect(barLeft).toContain("toggleRoute");
    // 旧的「双图标直选」已收成单切换，不再有 setRouteFree / setRouteApi
    expect(src).not.toContain("setRouteFree");
    expect(src).not.toContain("setRouteApi");
    // 模式切换不在输入框里，也不在底部坞（坞已归零）：搬到标题栏手机图标左边
    expect(src).not.toContain('<ModeSwitch variant="single"');
    const dock = read(DOCK);
    expect(dock).not.toContain("<ModeSwitch");
    const titlebar = read("../src/components/layout/TitleBar.vue");
    expect(titlebar).toContain('<ModeSwitch v-if="!kid.enabled" class="tb-kid" variant="single"');
    expect(titlebar.indexOf('class="tb-kid"')).toBeLessThan(titlebar.indexOf('class="tb-phone"'));
    // 单切换按钮：点一下先弹 security.request 确认框，确认后切 API 走 activatePrivateProvider
    expect(src).toContain("async function toggleRoute()");
    expect(src).toMatch(/toggleRoute[\s\S]{0,600}?security\.request/);
    expect(src).toContain("async function enableApiRoute()");
    expect(src).toMatch(/enableApiRoute[\s\S]{0,400}?activatePrivateProvider/);
  });

  it("线路切换收进 ⋯ 菜单：🐑/💰 随 dev.onFreePool 渲染，状态文案进菜单项", () => {
    const src = read(DEV);
    const barLeft = src.slice(src.indexOf('<div class="bar-left">'), src.indexOf('<div class="bar-right">'));
    expect(barLeft).toContain("🐑");
    expect(barLeft).toContain("💰");
    expect(barLeft).not.toContain('class="pill route-chip"');
    expect(barLeft).toMatch(/dev\.onFreePool \? "🐑 免费薅羊毛/);
    expect(barLeft).not.toContain("我的API");
    expect(barLeft).toContain("薅羊毛");
    expect(barLeft).toContain("API 通道");
  });

  it("确认切 API 未配置时自动跳设置页填 Key（不再只 toast）", () => {
    const src = read(DEV);
    expect(src).toMatch(/enableApiRoute[\s\S]{0,900}?router\.push\("\/settings\?tab=models"\)/);
    // 模型源已迁到扩展中心，不再用 gateway-sources 深链打开保险箱
    expect(src).not.toContain('panel: "gateway-sources"');
  });

  it("「继续上次任务」气泡带 ✕：按任务 id 记忆关闭，任务本身保留", () => {
    const src = read(DEV);
    expect(src).toContain("queue-hint-x");
    expect(src).toContain("resumeDismissedFor");
    // 关闭只记住当前任务 id，不删任务；换新中断任务会重新出现
    expect(src).toMatch(/resumeDismissedFor = queue\.resumable\?\.id/);
    expect(src).toMatch(/resumeDismissedFor\.value !== t\.id/);
  });

  it("⚔️ 圆桌辩论入口常驻 composer 的 ⋯ 菜单：调用 agent.toggleDebate，状态看 debateUiOn", () => {
    const src = read(DEV);
    const barLeft = src.slice(src.indexOf('<div class="bar-left">'), src.indexOf('<div class="bar-right">'));
    expect(barLeft).toContain("⚔️");
    expect(barLeft).toContain("agent.toggleDebate()");
    expect(barLeft).toContain("agent.debateUiOn");
    // toggleDebate 必须有实现且持久化，不能只是模板里的空调用
    expect(src).toContain("useAgentStore");
  });
});

describe("控制坞 · 不再重复", () => {
  it("🎤/📷 只在没有 composer 的网页态出现（dev.enabled 时整段隐藏）", () => {
    const src = read(DOCK);
    const gate = src.indexOf('<template v-if="!dev.enabled">');
    const mic = src.indexOf('title="截屏并上传到网页"');
    expect(gate, "找不到语音/截屏的 dev.enabled 闸门").toBeGreaterThan(-1);
    expect(mic, "找不到坞里的截屏按钮").toBeGreaterThan(gate);
  });

  it("坞里不再有第二枚 🐑 线路图标（线路只在 composer 一处）", () => {
    const src = read(DOCK);
    expect(src).not.toContain("route-chip");
  });

  it("🌐 站点按钮常驻、不受 fitLevel 收缩，且打开的是独立面板", () => {
    const src = read(DOCK);
    const at = src.indexOf('class="dk-btn site"');
    expect(at, "坞上缺 🌐 站点按钮").toBeGreaterThan(-1);
    // 常驻按钮自己的开标签里不能带 v-if="fitLevel < N"，否则窄栏又会被收进 ⋯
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
    // 删除内置站点走「隐藏 + 可恢复」，不能写成永久删除
    expect(src).toMatch(/hideSite[\s\S]{0,200}?restoreHiddenSites|restoreHiddenSites/);
  });
});
