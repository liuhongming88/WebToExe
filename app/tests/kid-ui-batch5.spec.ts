// @vitest-environment jsdom
// 第5批 儿童首页 UI 契约：功能控件用线性图标、角色类 emoji 保留、圆角两档、字号不出现半档。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { mount } from "@vue/test-utils";
import LineIcon from "../src/components/common/LineIcon.vue";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const KID = read("../src/components/kid/KidHome.vue");
const tpl = KID.slice(KID.indexOf("<template>"), KID.indexOf("<style scoped>"));
const style = KID.slice(KID.indexOf("<style scoped>"));

const fallback = mount(LineIcon, { props: { name: "__not_registered__" } }).find("svg").html();
const icon = (name: string) => mount(LineIcon, { props: { name } }).find("svg").html();

describe("儿童首页 · 功能控件换成线性图标", () => {
  it("音效/调色盘/相机/移除/重试/新建/开始玩/打开/删除 都走 LineIcon，图标名都已登记", () => {
    // 静态 name="…" 的 + 动态切换的（音效开关 :name="kid.sound ? 'volume' : 'volume-off'"、开始玩的 play）
    const names = [
      ...[...tpl.matchAll(/name="([a-z-]+)"/g)].map((m) => m[1]),
      "volume", "volume-off", "play",
    ];
    for (const n of ["volume-off", "palette", "camera", "close", "refresh", "plus", "folder", "trash"]) {
      expect(names, `缺少控件图标 ${n}`).toContain(n);
    }
    // 音效开关是开/关两个图标切换
    expect(tpl).toContain(`kid.sound ? 'volume' : 'volume-off'`);
    for (const n of [...names, "volume", "play"]) {
      expect(icon(n), `图标「${n}」没有登记`).not.toBe(fallback);
    }
  });

  it("角色与情感类 emoji 保留（给孩子看的，不是控件）", () => {
    expect(tpl).toContain("🚀 变出游戏");
    expect(tpl).toContain("🧩 物品拆解");
    expect(tpl).toContain("🎁 体验点我");
    expect(tpl).toContain("🎮 游戏大厅");
  });
});

describe("儿童首页 · 圆角与字号", () => {
  it("圆角只有 8/16 两档（胶囊与圆形除外）", () => {
    const px = [...style.matchAll(/border-radius:\s*([^;}]+)/g)].map((m) => m[1].trim());
    expect(px.length).toBeGreaterThan(15);
    for (const v of px) {
      expect(["var(--r-sm)", "var(--r-lg)", "999px", "50%", "16px"], `不合规的圆角: ${v}`).toContain(v);
    }
  });

  it("字号不出现半档（13.5 / 14.5 / 15.5）", () => {
    expect(style).not.toMatch(/font-size:\s*1[345]\.5px/);
    expect(style).toContain("font-size: var(--fs-13)");
    expect(style).toContain("font-size: var(--fs-15)");
  });
});

describe("儿童首页 · 文件结构没被脚本污染", () => {
  it("第一个字符就是 <script，标签之间没有多余文本", () => {
    expect(KID.startsWith("<script setup")).toBe(true);
    expect(KID).not.toMatch(/<\/script>\s*\n\s*[^\s<]/);
    expect(KID).not.toMatch(/<\/template>\s*\n\s*[^\s<]/);
    expect(KID).not.toContain("OK  ");
  });
});

describe("儿童首页 · 高保真布局回归", () => {
  it("标题栏全局选择器包含目标控件，不把尺寸和间距套到 html 根节点", () => {
    const titlebar = read("../src/components/layout/TitleBar.vue");
    expect(titlebar).toContain(':global(html[data-mode="kid"] .tb)');
    expect(titlebar).not.toMatch(/:global\(html\[data-mode="kid"\]\)\s+\./);
  });

  it("儿童中栏允许收缩，长页面由 kid-home 内部滚动而不是撑出窗口", () => {
    const layout = read("../src/components/layout/MainLayout.vue");
    expect(layout).toMatch(/\.kid-center\s*\{[^}]*min-height:\s*0;/);
  });
});

describe("儿童模式浮层 · 不被原生网页压住", () => {
  it("任一浮层打开都调用 setOverlay 隐藏网页，关闭后恢复", () => {
    // 原生子 Webview 永远盖在 HTML 之上，只靠 z-index 挡不住
    expect(KID).toContain("anyKidOverlay");
    expect(KID).toContain("webchat.setOverlay(open)");
    for (const k of [
      "paletteOpen",
      "sticksOpen",
      "builtinGameOpen",
      "addTplOpen",
      "confirmDel",
      "disasmResult",
    ]) {
      expect(KID).toContain(k);
    }
  });
});
