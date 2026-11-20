// 澄清结果沉淀：抽取项目事实 + 下次同类任务复用（不再重复弹窗）。
import { describe, expect, it } from "vitest";
import { clarifyFactsFromChoice, clarifyReuseText } from "../src/utils/clarifyMemory";

describe("澄清沉淀 · 事实抽取", () => {
  it("控制台选项：抽出 cpp + 控制台 + 原始需求", () => {
    const facts = clarifyFactsFromChoice("用 C++ 写个控制台程序，需求：写个贪吃蛇", "写个贪吃蛇");
    expect(facts).toEqual({ stack: "cpp", ui: "控制台", clarify: "写个贪吃蛇" });
  });

  it("网页 / 安卓 / 桌面窗口选项分别抽出对应交付形态", () => {
    expect(clarifyFactsFromChoice("用 HTML 写个网页大屏，需求：做销售看板").ui).toBe("网页大屏");
    expect(clarifyFactsFromChoice("用 HTML 写个安卓 App，需求：做个点餐页").ui).toBe("安卓APK");
    expect(clarifyFactsFromChoice("用 C++ 写个桌面窗口程序，需求：做个记事本").ui).toBe("桌面窗口");
  });

  it("自由文本：能认出的照常抽，认不出就不硬猜 ui", () => {
    const cpp = clarifyFactsFromChoice("用 Python 写个脚本，需求：批量改名");
    expect(cpp.stack).toBe("python");
    expect(cpp.ui).toBeUndefined();
    expect(cpp.clarify).toBe("批量改名");

    const unknown = clarifyFactsFromChoice("随便，你先看着办");
    expect(unknown.ui).toBeUndefined();
    expect(unknown.stack).toBeUndefined();
    expect(unknown.clarify).toBe("随便，你先看着办");
  });

  it("空输入返回空事实", () => {
    expect(clarifyFactsFromChoice("")).toEqual({});
  });
});

describe("澄清沉淀 · 下次复用", () => {
  const facts = { stack: "cpp", ui: "控制台", clarify: "写个贪吃蛇" };

  it("同类任务 + 本次没说交付形态 → 复用上次澄清并补全需求", () => {
    const reused = clarifyReuseText("再做个贪吃蛇，加个计分", facts);
    expect(reused).toBe("用 C++ 写个控制台程序，需求：再做个贪吃蛇，加个计分");
  });

  it("本次亲口说了交付形态 → 以用户本次为准，不复用", () => {
    expect(clarifyReuseText("用网页做个贪吃蛇", facts)).toBeNull();
    expect(clarifyReuseText("用 C++ 写个贪吃蛇", facts)).toBeNull();
  });

  it("不同类任务 → 不复用（同项目也不能乱套交付形态）", () => {
    expect(clarifyReuseText("写个通讯录程序", facts)).toBeNull();
  });

  it("只有构建产出的技术栈、没有澄清记录 → 不复用", () => {
    expect(clarifyReuseText("再做个贪吃蛇", { stack: "cpp" })).toBeNull();
  });

  it("上次没抽出交付形态 → 不复用", () => {
    expect(clarifyReuseText("再做个贪吃蛇", { clarify: "写个贪吃蛇" })).toBeNull();
  });

  it("空需求 / 空事实 → 不复用", () => {
    expect(clarifyReuseText("", facts)).toBeNull();
    expect(clarifyReuseText("再做个贪吃蛇", null)).toBeNull();
    expect(clarifyReuseText("再做个贪吃蛇", {})).toBeNull();
  });
});
