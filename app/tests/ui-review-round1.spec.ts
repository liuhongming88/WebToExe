// 📐 刘总真机审查第 1 轮 · 5 条 UI 缺陷的回归锁（源码契约，防止后续批量脚本改回去）
//   1. 扩展中心·技能天梯热榜：展开后下面两块要被顶下去，不能重叠
//   2. 手机遥控「开启 4G/5G 远程」按钮占满整行，文字不溢出
//   3. 折叠箭头放大一倍（12px → 24px）
//   4. 对话框：齿轮全局设置移除，原位换常驻截图相机；⋯ 菜单里不再有截图项
//   5. 项目列表弹窗：宽度/左沿跟随按钮，向上展开不越过「我的产物」标题行
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, "../src/components", p), "utf8");
const HUB = "ExtensionHub.vue";
const MOBILE = "common/MobileRemotePanel.vue";
const TERM = "dev/DevTerminal.vue";
const POPOVER = "layout/ProjectListPopover.vue";

/** 取 `selector {` 到配平的 `}` 之间的整条规则正文 */
function rule(src: string, selector: string): string {
  const i = src.indexOf(`\n${selector} {`);
  if (i < 0) return "";
  const open = src.indexOf("{", i);
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}") {
      depth--;
      if (depth === 0) return src.slice(open + 1, j);
    }
  }
  return "";
}

describe("📐 真机审查第 1 轮 · 扩展中心", () => {
  it("热榜区按内容撑高、不参与收缩（否则展开后被压扁，溢出内容盖住下面两块）", () => {
    const body = rule(read(HUB), ".ext-body-stack .ext-section-embed");
    expect(body).not.toBe("");
    expect(body).toMatch(/flex:\s*0 0 auto/);
    expect(body).toMatch(/overflow:\s*visible/);
  });

  it("折叠箭头放大一倍：24px 且行高归一", () => {
    const body = rule(read(HUB), ".ext-fold-caret");
    expect(body).toMatch(/font-size:\s*24px/);
    expect(body).toMatch(/line-height:\s*1/);
  });
});

describe("📐 真机审查第 1 轮 · 手机遥控", () => {
  it("「开启 4G/5G 远程」按钮占满整行", () => {
    const body = rule(read(MOBILE), ".mm-btn.tunnel");
    expect(body).toMatch(/display:\s*block/);
    expect(body).toMatch(/width:\s*100%/);
    expect(body).toMatch(/white-space:\s*nowrap/);
  });
});

describe("📐 真机审查第 1 轮 · 对话框工具条", () => {
  it("⋯ 菜单里没有截图项；截图是右侧常驻相机，点击直接拍", () => {
    const src = read(TERM);
    const popStart = src.indexOf('class="mini-pop tools-pop"');
    const popEnd = src.indexOf("</div>", src.indexOf("toggleRoute(); toolsMenuOpen = false"));
    const pop = src.slice(popStart, popEnd);
    expect(popStart).toBeGreaterThan(-1);
    expect(pop).not.toContain("shotToDraft");
    expect(pop).not.toContain("截图");

    const rightStart = src.indexOf('<div class="bar-right">');
    const sendStart = src.indexOf('class="send"', rightStart);
    const right = src.slice(rightStart, sendStart);
    expect(right).toContain('class="icon shot"');
    expect(right).toContain('@click.stop="shotToDraft"');
    expect(right).not.toContain('class="icon settings"');
    expect(right).not.toContain("router.push");
  });
});

describe("📐 真机审查第 1 轮 · 项目列表弹窗", () => {
  it("宽度与左沿跟随按钮，不再钳到 220~340，并除 --ui-scale 抵消 CSS zoom 双重缩放", () => {
    const src = read(POPOVER);
    expect(src).not.toContain("Math.min(340");
    expect(src).toMatch(/W = Math\.max\(120, Math\.round\(r\.width \/ s\)\);/);
    expect(src).toMatch(/cardW\.value = W;/);
    expect(src).toContain("cardLeft.value = Math.round(r.left / s);");
    expect(src).toContain("cardBottom.value = Math.max(8, Math.round((window.innerHeight - r.top + 10) / s));");
  });

  it("向上展开的上边界是「我的产物」标题行下沿，并写进 max-height", () => {
    const src = read(POPOVER);
    expect(src).toContain('document.querySelector<HTMLElement>(".art-head")');
    expect(src).toContain("cardMaxH.value = Math.max(120, Math.round(r.top / s - 10 - top));");
    expect(src).toMatch(/maxHeight:\s*cardMaxH \? cardMaxH \+ 'px' : undefined/);
  });

  // 刘总口径：不是「最多能长到」，而是「必须顶到我的产物下边」——top+bottom 双约束撑满
  it("面板顶边钉在「我的产物」下沿，与底边一起撑满整段", () => {
    const src = read(POPOVER);
    expect(src).toContain("cardTop.value = Math.max(8, top);");
    expect(src).toMatch(/top:\s*cardTop \+ 'px'/);
    expect(src).toMatch(/bottom:\s*cardBottom \+ 'px'/);
    // 撑满后整卡不滚动，滚动交给内层列表，避免头部和「新建项目」被挤出可视区
    expect(src).toMatch(/\.pl-list \{[^}]*flex:\s*1;[^}]*overflow-y:\s*auto;/);
  });

  // 项目列表必须能删：删完真从列表剔除，不留空占位；当前项目禁删（否则被 root 顶回来）
  it("项目列表每行都有删除，删除后本地列表真剔除", () => {
    const src = read(POPOVER);
    expect(src).toContain("async function removeRow(r: Row)");
    expect(src).toContain("api.forgetRecentProject(r.path)");
    expect(src).toContain("recent.value = recent.value.filter((x) => !samePath(x.path, r.path));");
    expect(src).toMatch(/class="pl-del"/);
    expect(src).toMatch(/:disabled="!!switching \|\| !!removing \|\| r\.current"/);
  });
});

describe("📐 窄视口分栏 · 代码栏不再压住对话框", () => {
  const LAYOUT = "layout/MainLayout.vue";

  it("中栏与其容器固定保底 640px，右栏优先收缩，避免工具按钮折成两行", () => {
    const src = read(LAYOUT);
    expect(rule(src, ".center")).toMatch(/min-width:\s*640px;/);
    expect(rule(src, ".work-zone")).toMatch(/min-width:\s*640px;/);
    expect(rule(src, ".right")).toMatch(/flex-shrink:\s*1;/);
    expect(read(TERM)).toMatch(/\.bar-left\s*\{[^}]*flex-wrap:\s*nowrap;/);
  });

  it("右栏常规上限 420px，窄视口按父容器 50% 让位（百分比不受 CSS zoom 影响）", () => {
    const body = rule(read(LAYOUT), ".right");
    expect(body).toMatch(/width:\s*50%/);
    expect(body).toMatch(/max-width:\s*420px/);
    expect(body).toMatch(/min-width:\s*260px/);
  });
});
