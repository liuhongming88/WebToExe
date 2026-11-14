import { describe, expect, it } from "vitest";
import { extractWishKeyword } from "../src/stores/autoScavenge";

// V8.0 技能发现懒加载列表：AI 员工按用户意愿提取搜索关键词（纯函数单测）
describe("extractWishKeyword（意愿 → 搜索关键词）", () => {
  it("「我要 X 技能」提取核心名词", () => {
    expect(extractWishKeyword("我要一个打地鼠小游戏技能")).toBe("打地鼠小游戏");
  });

  it("「我想要 X」提取核心名词（无类型后缀）", () => {
    expect(extractWishKeyword("我想要一个天气预报工具")).toBe("天气预报");
  });

  it("「帮我找一个 X」祈使句提取动作后的实义词", () => {
    expect(extractWishKeyword("帮我找一个 ffmpeg 工具")).toBe("ffmpeg");
  });

  it("「生成一个 X」提取核心名词", () => {
    expect(extractWishKeyword("生成一个数据分析看板")).toBe("数据分析看板");
  });

  it("「我需要 X 插件」提取核心名词", () => {
    expect(extractWishKeyword("我需要一个截图插件")).toBe("截图");
  });

  it("直接名词（无意提前缀）整句兜底", () => {
    expect(extractWishKeyword("打地鼠小游戏")).toBe("打地鼠小游戏");
  });

  it("空串 / 纯空白返回空串", () => {
    expect(extractWishKeyword("")).toBe("");
    expect(extractWishKeyword("   ")).toBe("");
  });
});
