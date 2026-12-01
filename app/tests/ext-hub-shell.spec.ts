// @vitest-environment jsdom
// 第6批 扩展中心外壳 + 设置面板 契约：左侧分组导航、线性图标、无 12px 以下字号、无装饰 emoji。
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { mount } from "@vue/test-utils";
import LineIcon from "../src/components/common/LineIcon.vue";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const HUB = read("../src/components/ExtensionHub.vue");
const tplOf = (src: string) => {
  const ts = src.indexOf("<template>");
  const te = src.lastIndexOf("</template>");
  return src.slice(ts, te).replace(/<!--[\s\S]*?-->/g, "");
};
const fallback = mount(LineIcon, { props: { name: "__not_registered__" } }).find("svg").html();
const E = /[\uD800-\uDBFF][\uDC00-\uDFFF]/;

describe("扩展中心 · 左侧分组导航", () => {
  const tabsSrc = HUB.slice(HUB.indexOf("const tabs:"), HUB.indexOf("const tabGroups"));

  it("恰好 11 个页签，每个都有分组，图标名都已登记（不是 emoji）", () => {
    const rows = [...tabsSrc.matchAll(/\{ id: "([a-z-]+)", label: "([^"]+)", icon: "([a-z-]+)", group: "([^"]+)",/g)];
    expect(rows.map((m) => m[1])).toEqual(["tools", "office", "multiend", "mcp", "connectors", "discover", "models", "token", "mobile", "deck", "prompts"]);
    for (const m of rows) {
      expect(E.test(m[3]), `${m[1]} 的图标还是 emoji`).toBe(false);
      expect(mount(LineIcon, { props: { name: m[3] } }).find("svg").html(), `图标「${m[3]}」没有登记`).not.toBe(fallback);
    }
  });

  it("五组固定：总览 / 协作 / 能力 / 资源 / 工具，组内顺序 = 页签顺序", () => {
    const order = [...tabsSrc.matchAll(/group: "([^"]+)"/g)].map((m) => m[1]);
    expect([...new Set(order)]).toEqual(["总览", "协作", "能力", "资源", "工具"]);
    expect(order).toEqual(["总览", "协作", "协作", "能力", "能力", "能力", "资源", "资源", "资源", "工具", "工具"]);
  });

  it("模板按分组渲染，分组标题单独一行", () => {
    const tpl = tplOf(HUB);
    expect(tpl).toMatch(/<div ref="tabsEl" class="ext-tabs">[\s\S]*v-for="g in tabGroups"[\s\S]*<div class="ext-group">\{\{ g\.name \}\}<\/div>[\s\S]*v-for="t in g\.tabs"/);
  });

  it("外壳是左导航 + 右内容的网格，窄屏回到顶部横排", () => {
    const css = HUB.slice(HUB.indexOf("<style scoped>"));
    expect(css).toMatch(/\.ext-modal \{[^}]*display: grid;[^}]*grid-template-columns: 216px minmax\(0, 1fr\);/);
    expect(css).toMatch(/\.ext-tabs \{[^}]*grid-column: 1;[^}]*flex-direction: column;/);
    expect(css).toMatch(/\.ext-body \{[^}]*grid-column: 2;/);
    expect(css).toMatch(/@media \(max-width: 860px\)[\s\S]*\.ext-tabs \{[^}]*flex-direction: row;/);
    // 发光只留给进行中节点和主按钮：导航选中态不再有紫色渐变与火焰脉冲
    expect(css).not.toContain("ext-flame");
    expect(css).not.toMatch(/\.ext-tab\.active \{[^}]*gradient/);
  });
});

describe("扩展中心 · 全部文件无 12px 以下字号、模板无装饰 emoji", () => {
  const dir = resolve(__dirname, "../src/components/hub");
  const files = [
    ["ExtensionHub.vue", HUB],
    ...readdirSync(dir).filter((f) => f.endsWith(".vue")).map((f) => [`hub/${f}`, read(`../src/components/hub/${f}`)] as [string, string]),
    ["common/MobileRemotePanel.vue", read("../src/components/common/MobileRemotePanel.vue")],
  ];

  it.each(files)("%s 没有小于 12px 的字号，也没有半档字号", (_name, src) => {
    expect(src).not.toMatch(/font-size:\s*(?:[5-9]|10|11|10\.5|11\.5)px/);
    expect(src).not.toMatch(/font-size:\s*1[2345]\.5px/);
  });

  it("外壳模板里 emoji 清零，用到的图标名都已登记", () => {
    const tpl = tplOf(HUB);
    expect(tpl.match(new RegExp(E.source, "g")) ?? []).toEqual([]);
    const names = [...tpl.matchAll(/name="([a-z-]+)"/g)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(12);
    for (const n of names) {
      expect(mount(LineIcon, { props: { name: n } }).find("svg").html(), `图标「${n}」没有登记`).not.toBe(fallback);
    }
  });
});

describe("设置面板 · 文字开头的装饰 emoji 已去掉", () => {
  const dir = resolve(__dirname, "../src/components/settings");
  const decor = ["🧰", "📦", "🚀", "🐛", "📂", "🧪", "🌐", "🧬", "🔄", "🔐", "💾", "📝", "📤", "🗑", "🧠", "📌", "🎯", "👤", "🎉", "🖼"];

  it("8 个面板的模板里不再出现这些装饰符号（有含义的状态色与引擎图标不在此列）", () => {
    const hits: string[] = [];
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".vue"))) {
      const tpl = tplOf(read(`../src/components/settings/${f}`));
      for (const d of decor) if (tpl.includes(d)) hits.push(`${f}:${d}`);
    }
    expect(hits).toEqual([]);
  });
});
