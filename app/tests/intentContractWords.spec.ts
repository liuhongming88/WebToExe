// 意图契约字面校验回归（V8.3.4）
//
// 真机实测：用户要 PDF 报告，产物生成成功（7109 字节 html），却被判
// 「构建成功但产物验收未通过：产物里能看到需求点名的核心词（需求点一个都没在产物里体现：中文字体可用）」。
// 根因：PDF 领域模板里的「中文字体可用」是「做得对不对」的要求，被当成必须出现的字面串去查，
// 产物里当然没有这六个字。设计层的要求 ≠ 必须出现的字面词。
import { describe, expect, it } from "vitest";
import { buildIntentContract, mechanicalCheck } from "../src/utils/intentContract";

const html = (body: string) => [{ path: "index.html", size: body.length, content: body }];

describe("has_required_words 只查用户点名的对象词", () => {
  it("PDF 报告：领域要求「中文字体可用」不再当字面词，缺失不判失败", () => {
    const c = buildIntentContract("帮我生成一份 PDF 报告，要求中文字体可用、排版清晰", { language: "html" });
    expect(c.deliverable).toBe("pdf");
    expect(c.namedWords).toEqual([]);

    const r = mechanicalCheck(
      c,
      { files: html("<html><body><h1>季度报告</h1><table><tr><td>1</td></tr></table></body></html>") },
    );
    expect(r.ok).toBe(true);
    expect(r.failures.some((f) => f.id === "has_required_words")).toBe(false);
  });

  it("点名「贪吃蛇」但产物里没有 → 该判失败", () => {
    const c = buildIntentContract("做一个贪吃蛇小游戏，键盘方向键控制", { language: "html" });
    expect(c.namedWords).toContain("贪吃蛇");

    const r = mechanicalCheck(c, { files: html("<html><body><h1>随便一个页面</h1></body></html>") });
    expect(r.ok).toBe(false);
    expect(r.failures.some((f) => f.id === "has_required_words")).toBe(true);
  });

  it("点名「贪吃蛇」且产物里有 → 通过", () => {
    const c = buildIntentContract("做一个贪吃蛇小游戏，键盘方向键控制", { language: "html" });
    const r = mechanicalCheck(c, { files: html("<html><body><h1>贪吃蛇小游戏</h1><p>方向键控制</p></body></html>") });
    expect(r.ok).toBe(true);
  });

  it("引号里点名的内容一定参与校验", () => {
    const c = buildIntentContract("做一个「会员登录」页面", { language: "html" });
    expect(c.namedWords).toContain("会员登录");
    const r = mechanicalCheck(c, { files: html("<html><body><h1>首页</h1></body></html>") });
    expect(r.ok).toBe(false);
  });

  it("拿不到点名词时记 skipped，不冒充通过也不判死", () => {
    const c = buildIntentContract("随便做点东西", { language: "html" });
    const r = mechanicalCheck(c, { files: html("<html><body>x</body></html>") });
    expect(r.skipped).toContain("has_required_words");
  });
});
