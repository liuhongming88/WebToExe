// @vitest-environment jsdom
// 底部工具栏的图标契约：功能入口一律是内联线性图标，不靠 emoji。
//
// 背景：emoji 在不同系统字体下形状、粗细、基线都不一样，同一排按钮会高高低低；
// 换成自绘 SVG 后既统一又不增加安装包体积（不引图标库、不上字体）。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { mount } from "@vue/test-utils";
import LineIcon from "../src/components/common/LineIcon.vue";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const DOCK = "../src/components/workbench/FloatingDock.vue";
const TITLEBAR = "../src/components/layout/TitleBar.vue";

/** 兜底图标（名字没登记时画的那颗圆点）的 SVG 内容——真实图标不能和它一样 */
const fallbackHtml = mount(LineIcon, { props: { name: "__not_registered__" } }).find("svg").html();

function iconNamesUsedIn(src: string): string[] {
  return [...src.matchAll(/<LineIcon\s[^>]*name="([a-z-]+)"/g)].map((m) => m[1]);
}

describe("线性图标组件 LineIcon", () => {
  it("没登记的名字退回圆点，不报错也不留空", () => {
    const svg = mount(LineIcon, { props: { name: "no-such-icon" } }).find("svg");
    expect(svg.exists()).toBe(true);
    expect(svg.html()).toBe(fallbackHtml);
  });

  it("控制坞用到的每个图标名都有真实路径（不是兜底圆点）", () => {
    const names = iconNamesUsedIn(read(DOCK));
    expect(names.length).toBeGreaterThan(5);
    for (const name of names) {
      const svg = mount(LineIcon, { props: { name } }).find("svg");
      expect(svg.html(), `图标「${name}」没有登记`).not.toBe(fallbackHtml);
      expect(svg.element.children.length, `图标「${name}」没有可见图形`).toBeGreaterThan(0);
    }
  });

  it("图标跟随文字颜色、不带固定颜色，也不吃键盘焦点", () => {
    const svg = mount(LineIcon, { props: { name: "gift", size: 14 } }).find("svg");
    expect(svg.attributes("stroke")).toBe("currentColor");
    expect(svg.attributes("fill")).toBe("none");
    expect(svg.attributes("aria-hidden")).toBe("true");
    expect(svg.attributes("width")).toBe("14");
    expect(svg.html()).not.toMatch(/#[0-9a-f]{3,8}/i);
  });
});

describe("控制坞 · 功能入口不再用 emoji 当图标", () => {
  it("终止 / 插件 / 福利 / 站点 四颗坞按钮都是线性图标", () => {
    const src = read(DOCK);
    // 新手引导已上移到标题栏（tb-guide），不再占坞位
    for (const btn of ["dk-btn stop", "dk-btn plugin", "dk-btn welfare", "dk-btn site"]) {
      const at = src.indexOf(`class="${btn}"`);
      expect(at, `坞上缺按钮 ${btn}`).toBeGreaterThan(-1);
      const end = src.indexOf("</button>", at);
      const tag = src.slice(at, end);
      expect(tag, `${btn} 里没有线性图标`).toContain("<LineIcon");
      // 悬停提示语（title="…"）里带个符号无妨，按钮上显示的必须是图标
      expect(tag.replace(/title="[^"]*"/g, ""), `${btn} 的图标还是 emoji`).not.toMatch(/[\uD800-\uDBFF][\uDC00-\uDFFF]/);
    }
  });

  it("新手引导按钮上移到窗口标题栏（📱 左边），仍是线性图标", () => {
    const src = read(TITLEBAR);
    const at = src.indexOf('class="tb-guide"');
    expect(at, "标题栏上缺新手引导按钮 .tb-guide").toBeGreaterThan(-1);
    const end = src.indexOf("</button>", at);
    const tag = src.slice(at, end);
    // 标题栏按钮用内联 <svg>（非 LineIcon 组件），同样要求是线性描边图标、不带 emoji
    expect(tag, ".tb-guide 里没有线性图标").toContain("<svg");
    expect(tag.replace(/title="[^"]*"/g, ""), ".tb-guide 图标还是 emoji").not.toMatch(/[\uD800-\uDBFF][\uDC00-\uDFFF]/);
  });

  it("「更多」菜单的条目也是线性图标", () => {
    const src = read(DOCK);
    for (const label of ["自定义指令", "分任务（选择任务）", "新建任务", "接口注入（工具接口）", "图生代码", "像素裁图", "刷新网页"]) {
      // 固定写法：<LineIcon name="…" :size="14" />紧接文字
      expect(src, `「更多」里「${label}」前面不是线性图标`).toMatch(new RegExp(`<LineIcon[^>]*/>\\s*${label.replace(/[（）、]/g, (c) => `\\${c}`)}`));
    }
  });
});
