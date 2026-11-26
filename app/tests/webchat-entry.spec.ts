// 💬 网页 AI 入口（标题栏）的回归锁。
//
// 背景（2026-11-26 刘总反馈「我的 💬 图标按钮呢」）：
//   回网页聊天的 💬、切站点 / 粘贴网址当插件的 🌐，原先都挂在底部控制坞的「编程模式」分支上；
//   而软件日常只落在开发者终端或聊天态，那个分支正常使用时进不去 —— 按钮从 V8.5 起就够不着。
// 现在固定成：标题栏常驻一颗 💬（儿童模式入口左边、手机图标同排），
// 面板 = 「进入网页对话」+ 站点管理；终端态选完站点自动进网页对话。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const TITLEBAR = "../src/components/layout/TitleBar.vue";
const ENTRY = "../src/components/webchat/WebChatEntry.vue";
const SITE = "../src/components/webchat/SiteManager.vue";
const ICON = "../src/components/common/LineIcon.vue";

describe("💬 网页 AI 入口 · 标题栏常驻", () => {
  it("标题栏有入口，排在儿童模式入口和手机图标之前，儿童模式下不显示", () => {
    const tb = read(TITLEBAR);
    const at = tb.indexOf('<WebChatEntry v-if="!kid.enabled" class="tb-chat"');
    expect(at, "标题栏缺 💬 网页 AI 入口").toBeGreaterThan(-1);
    const kidAt = tb.indexOf('class="tb-kid"');
    const phoneAt = tb.indexOf('class="tb-phone"');
    expect(at).toBeLessThan(kidAt);
    expect(kidAt).toBeLessThan(phoneAt);
    expect(tb).toContain('import WebChatEntry from "../webchat/WebChatEntry.vue"');
  });

  it("「进入网页对话」= 会话切聊天 + 退出开发者终端（与 ModeBubble 同一套动作）", () => {
    const src = read(ENTRY);
    expect(src).toMatch(/function enterChat\(\)[\s\S]{0,400}?mode\.setMode\("chat"\)/);
    expect(src).toMatch(/function enterChat\(\)[\s\S]{0,400}?dev\.setEnabled\(false\)/);
    // 网页已露脸时不再显示「进入网页对话」（没有可进的）
    expect(src).toContain('<button v-if="!webVisible" class="wce-go"');
    expect(src).toMatch(/const webVisible = computed\(\(\) => mode\.isChat && !dev\.enabled\)/);
  });

  it("面板复用站点管理（切换 / 删除 / 一键添加网址），终端态选完站点自动进网页对话", () => {
    const src = read(ENTRY);
    expect(src).toContain("<SiteManager @close=\"close\" @picked=\"onPicked\" />");
    expect(src).toMatch(/function onPicked\(\)\s*\{\s*if \(webVisible\.value\) close\(\);\s*else enterChat\(\);/);
    const site = read(SITE);
    // 切站点成功、加网址成功都要通知外层
    expect(site).toContain('defineEmits<{ close: []; picked: [] }>()');
    expect(site).toMatch(/切换站点失败：\$\{err\}`\);\s*return;\s*\}\s*emit\("picked"\);/);
    expect(site).toMatch(/已添加并切换到 \$\{webchat\.currentSiteName\}`\);\s*emit\("picked"\);/);
  });

  it("点面板外面收起；监听在关闭 / 卸载时解除，不留全局监听", () => {
    const src = read(ENTRY);
    expect(src).toMatch(/watch\(open,[\s\S]{0,260}?addEventListener\("mousedown", onDocDown, true\)/);
    expect(src).toMatch(/onBeforeUnmount\(\(\) => document\.removeEventListener\("mousedown", onDocDown, true\)\)/);
  });

  it("功能控件用线性图标：图标库里有 chat，入口不写 emoji", () => {
    expect(read(ICON)).toContain("chat: '<path");
    const tpl = read(ENTRY).split("<template>")[1].split("</template>")[0];
    expect(tpl).toContain('<LineIcon name="chat"');
    expect(tpl).not.toContain("💬");
  });
});
