// @vitest-environment jsdom
// 设置页外壳契约（第4批）：左侧导航 + 右侧内容、线性图标、保险箱是紧凑锁卡。
// 解锁 / 上锁 / 连击的行为契约在 settings-vault.spec.ts，这里不重复。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { mount } from "@vue/test-utils";
import LineIcon from "../src/components/common/LineIcon.vue";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const VIEW = "../src/views/SettingsView.vue";
const CSS = "../src/views/settings.css";

const fallbackHtml = mount(LineIcon, { props: { name: "__not_registered__" } }).find("svg").html();

describe("设置页外壳 · 左侧导航 + 右侧内容", () => {
  it("模板分成两栏：导航在 .settings-side，内容在 .settings-body", () => {
    const tpl = read(VIEW);
    const side = tpl.indexOf('class="settings-side"');
    const body = tpl.indexOf('class="settings-body"');
    expect(side).toBeGreaterThan(-1);
    expect(body).toBeGreaterThan(side);
    // 导航与内容都夹在同一个 .settings-frame 里
    const frame = tpl.indexOf('class="settings-frame"');
    expect(frame).toBeGreaterThan(-1);
    expect(frame).toBeLessThan(side);
    // 六个设置面板与锁卡都在右侧内容区
    for (const marker of ['<GeneralPanel', '<ModelsPanel', '<AdvancedPanel', 'class="vault-lock"', 'class="vault-reveal"']) {
      expect(tpl.indexOf(marker), `${marker} 不在右侧内容区`).toBeGreaterThan(body);
    }
  });

  it("两栏各自滚动：外壳不再整页滚动", () => {
    const css = read(CSS);
    const shell = css.slice(css.indexOf(".settings {"), css.indexOf("}", css.indexOf(".settings {")));
    expect(shell).toContain("overflow: hidden");
    expect(css).toMatch(/\.settings-side \{[^}]*overflow-y: auto/);
    expect(css).toMatch(/\.settings-body \{[^}]*overflow-y: auto/);
  });

  it("窄窗口有回退：导航回到顶部横排", () => {
    expect(read(CSS)).toMatch(/@media \(max-width: 860px\)[\s\S]*\.settings-frame \{ flex-direction: column; \}/);
  });
});

describe("设置页外壳 · 图标", () => {
  it("模板里的 emoji 清零，用到的图标名都已登记", () => {
    const tpl = read(VIEW);
    const tplOnly = tpl.slice(tpl.indexOf("<template>"));
    // 只查模板：脚本里的提示语（如「🔓 极客保险箱已解锁！」）带符号是合理的
    expect(tplOnly).not.toMatch(/[\uD800-\uDBFF][\uDC00-\uDFFF]/);
    const names = [...tplOnly.matchAll(/<LineIcon\s[^>]*name="([a-z-]+)"/g)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(4);
    for (const name of names) {
      expect(mount(LineIcon, { props: { name } }).find("svg").html(), `图标「${name}」没有登记`).not.toBe(fallbackHtml);
    }
  });

  it("分组与子分页的图标名也都已登记（含解锁态的 unlock）", () => {
    const src = read(VIEW);
    const names = [...src.matchAll(/icon: "([a-z-]+)"/g)].map((m) => m[1]);
    expect(names).toContain("lock");
    expect(names).toContain("rocket");
    for (const name of [...names, "unlock"]) {
      expect(mount(LineIcon, { props: { name } }).find("svg").html(), `图标「${name}」没有登记`).not.toBe(fallbackHtml);
    }
  });
});

describe("设置页外壳 · 保险箱不再整屏大锁", () => {
  it("锁卡是一行：图标 + 标题说明 + 连击计数横向排布", () => {
    const css = read(CSS);
    expect(css).toMatch(/\.settings \.vault-lock \{[^}]*display: flex; align-items: center; gap: 16px; text-align: left;/);
    expect(css).not.toMatch(/\.settings \.vault-lock \{[^}]*text-align: center/);
    expect(read(VIEW)).toContain('class="vl-main"');
  });

  it("外壳样式里不再有写死颜色", () => {
    const css = read(CSS);
    const start = css.indexOf(".settings {");
    // 外壳 = 从 .settings 到第一条面板内部规则之前
    const end = css.indexOf(".settings .mem-block {");
    const shell = css.slice(start, end);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const literals = shell.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(/g) ?? [];
    expect(literals, `外壳仍有写死颜色: ${literals.join(" ")}`).toEqual([]);
  });
});
