// 意图事实源 → 验收对齐（修复4）：理解→执行→验收同源，杜绝两张皮。
import { describe, expect, it } from "vitest";
import { buildAcceptance } from "../src/stores/acceptance";

describe("验收清单从意图 IR 取值（理解→执行→验收同源）", () => {
  it("IR features 命中时，即使原话没有关键词也生成对应验收项", () => {
    // 原话是口语「做个打地鼠」，没写「计分/分数」；副脑 IR 抽出了 features:["计分"]
    const items = buildAcceptance("做个打地鼠", { irFeatures: ["计分"] });
    expect(items.map((i) => i.check)).toContain("score");
  });

  it("原话正则兜底仍然有效（未传 IR 时行为不变）", () => {
    const items = buildAcceptance("做一个贪吃蛇，有分数和重新开始按钮，方向键控制");
    const checks = items.map((i) => i.check);
    expect(checks).toContain("score");
    expect(checks).toContain("restart");
    expect(checks).toContain("keyboard");
  });

  it("明确排除项转成 must 验收条目（「不是网页」→ 不得生成网页）", () => {
    const items = buildAcceptance("不是网页，要能双击运行的exe", {
      irExcluded: ["网页"],
    });
    expect(items.some((i) => i.label.includes("未生成用户排除的内容"))).toBe(true);
    expect(items.some((i) => i.label.includes("网页"))).toBe(true);
  });

  it("排除项不超过 2 条且空串被忽略，避免验收列表刷屏", () => {
    const items = buildAcceptance("做个计算器", {
      irExcluded: ["", "网页", "登录", "广告", "云同步"],
    });
    const excludedItems = items.filter((i) => i.label.includes("未生成用户排除"));
    expect(excludedItems.length).toBeGreaterThan(0);
    expect(excludedItems.length).toBeLessThanOrEqual(2);
    expect(excludedItems.every((i) => !i.label.includes("undefined"))).toBe(true);
  });

  it("三项同源输入一起注入时，验收项仍不超过 6 条", () => {
    const items = buildAcceptance("做个打地鼠，要能计分、方向键、重开", {
      irFeatures: ["计分", "键盘", "重开"],
      irExcluded: ["网页"],
      language: "html",
    });
    expect(items.length).toBeLessThanOrEqual(6);
    expect(items.map((i) => i.check)).toContain("build");
    expect(items.map((i) => i.check)).toContain("runs");
  });
});
