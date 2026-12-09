// V9.6 海报/视觉设计出稿：关键词判定 + 单文件 A4 HTML 安全化。
//
// 背景（2026-12-09 真机）：用户输入「设计一张海报，A4规格，超市开业，全场商品打8折地址电话留白」，
// 平台只回了一段设计描述、右栏显示「本次为对话/咨询，不产出代码」——意图被判定成 CHAT。
// 本测试守住：海报类需求不再被当聊天；纯 logo/标志走 logo_design 不走海报；A4 规则兜底生效。
import { describe, expect, it } from "vitest";
import { isPosterRequirement, sanitizePosterHtml } from "../src/stores/devmodePure";
import { classifyUserIntent, isPureChatTurn } from "../src/stores/requirement";
import { classifyIntent } from "../src/utils/intentClassifier";

describe("海报出稿意图：不再判成聊天", () => {
  const cases: Array<[string, boolean]> = [
    ["设计一张海报，A4规格，超市开业，全场商品打8折地址电话留白", true],
    ["帮我设计一张超市开业海报", true],
    ["做一张 A4 海报", true],
    ["给这次活动出一张宣传图", true],
    ["排版一份宣传单", true],
    ["设计一个产品主视觉", true],
    ["做一张名片", true],
    // 讨论设计本身，不是出稿
    ["这个海报好看吗", false],
    ["排版规范有哪些要点", false],
    ["这个平台的 UI 设计取舍，我想听听你的思路", false],
  ];
  for (const [t, want] of cases) {
    it(`${want ? "出稿" : "不抢"} ← ${t.slice(0, 22)}`, () => {
      expect(classifyUserIntent(t) === "CREATE").toBe(want);
      if (want) {
        expect(isPureChatTurn(t)).toBe(false);
        expect(classifyIntent(t).action).toBe("create");
      }
    });
  }
});

describe("海报关键词判定（isPosterRequirement）", () => {
  it("海报 / 宣传单 / 易拉宝 / 主视觉 / 名片 都命中", () => {
    for (const t of ["海报", "宣传单", "易拉宝", "主视觉", "名片", "菜单", "证书", "请柬", "展架", "banner"]) {
      expect(isPosterRequirement(t)).toBe(true);
    }
  });
  it("纯 logo / 标志 / 图标 不命中（走 logo_design）", () => {
    expect(isPosterRequirement("设计一个 logo")).toBe(false);
    expect(isPosterRequirement("做个标志")).toBe(false);
  });
});

describe("单文件海报安全化（sanitizePosterHtml）", () => {
  it("无 @page 时补齐 A4 规则", () => {
    const out = sanitizePosterHtml("<!DOCTYPE html><html><head><style>body{}</style></head><body><h1>开业</h1></body></html>");
    expect(out).toContain("@page");
    expect(out).toContain("size:A4");
    expect(out).toContain("210mm");
  });
  it("已有 @page 时不重复注入", () => {
    const html =
      "<!DOCTYPE html><html><head><style>@page{size:A4;margin:0}</style></head><body></body></html>";
    const out = sanitizePosterHtml(html);
    const count = out.split("@page").length - 1;
    expect(count).toBe(1);
  });
  it("围栏与前后解释被剥掉，只留完整 HTML", () => {
    const out = sanitizePosterHtml("好的，这是海报：\n```html\n<!DOCTYPE html><html><body><p>x</p></body></html>\n```\n请查收");
    expect(out.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(out.endsWith("</html>")).toBe(true);
    expect(out).not.toContain("```");
  });
  it("巨大 base64 被截断为占位", () => {
    const big = `data:image/png;base64,${"A".repeat(25000)}`;
    const html = `<!DOCTYPE html><html><body><img src="${big}"></body></html>`;
    const out = sanitizePosterHtml(html);
    expect(out.length).toBeLessThan(600);
    expect(out).toContain("data:image/svg+xml");
  });
});
