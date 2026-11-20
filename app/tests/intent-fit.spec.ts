// V8.6 意图要素校验：名词进硬关键词，约束走行为等价（不再因「中文字体可用」误杀）。
import { describe, expect, it } from "vitest";
import { checkIntentFit, requirementKeywords } from "../src/stores/requirement";

describe("requirementKeywords：名词优先、约束不入口", () => {
  it("核心产品名排在修饰词之前", () => {
    const keys = requirementKeywords("帮我做一个网页计算器");
    expect(keys[0]).toBe("计算器");
    expect(keys).not.toContain("做一个");
  });

  it("约束 / 验收口径不进字面关键词", () => {
    const keys = requirementKeywords("生成 PDF 报告，中文字体可用，页面可打开");
    expect(keys).not.toContain("中文字体可用");
    expect(keys).not.toContain("字体");
    expect(keys).not.toContain("可用");
    expect(keys).not.toContain("可打开");
    expect(keys).toContain("pdf");
  });

  it("长句不被截成无意义前缀", () => {
    const keys = requirementKeywords("实现一个带排行榜的贪吃蛇小游戏");
    expect(keys).toContain("贪吃蛇");
    expect(keys.join("")).not.toContain("实现一个");
  });
});

describe("checkIntentFit：约束做行为等价校验", () => {
  it("「中文字体可用」不再要求代码出现这五个字", () => {
    const r = checkIntentFit(
      "生成 PDF 报告，中文字体可用，页面可打开",
      "<h1>报告</h1><style>body{font-family:'Microsoft YaHei'}</style><script>/* pdf */</script>",
    );
    expect(r.ok).toBe(true);
    expect(r.missing).toEqual([]);
    expect(r.softMissing).not.toContain("中文字体");
  });

  it("深色要求可由色值满足，缺失也只是软提示", () => {
    const withBg = checkIntentFit("做个深色主题的登录页", "body{background:#1e1e1e}");
    expect(withBg.softMissing).not.toContain("深色主题");

    const noBg = checkIntentFit("做个深色主题的登录页", "<h1>login</h1>");
    expect(noBg.ok).toBe(true); // 软缺失不触发重发
    expect(noBg.softMissing).toContain("深色主题");
  });

  it("硬缺失仍然能抓出答非所问", () => {
    const r = checkIntentFit("写个贪吃蛇", "console.log('hello')");
    expect(r.ok).toBe(false);
    expect(r.missing).toContain("贪吃蛇");
  });
});

describe("checkIntentFit：按意图结论（语言 / 交付形态）校正字面匹配", () => {
  it("C++ GUI：窗口可由 CreateWindow/HWND 满足，不再误判缺失", () => {
    const cpp =
      '#include <windows.h>\nint WINAPI WinMain(HINSTANCE, HINSTANCE, LPSTR, int) {\n  HWND h = CreateWindowW(L"STATIC", L"hi", 0, 0, 0, 0, 0, 0, 0, 0);\n  return 0;\n}';
    const plain = checkIntentFit("写个窗口", cpp);
    expect(plain.missing).toContain("窗口");

    const withCtx = checkIntentFit("写个窗口", cpp, { language: "cpp", uiType: "gui" });
    expect(withCtx.missing).not.toContain("窗口");
    expect(withCtx.ok).toBe(true);
  });

  it("H5：窗口 / 按钮可由 <div> / <button> 满足", () => {
    const html = '<div class="app"><button onclick="go()">开始</button></div>';
    const win = checkIntentFit("写个窗口", html, { language: "html", uiType: "web" });
    expect(win.missing).not.toContain("窗口");

    const btn = checkIntentFit("写个按钮", html, { language: "html" });
    expect(btn.missing).not.toContain("按钮");
    expect(btn.ok).toBe(true);
  });
});
