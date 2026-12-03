import { describe, expect, it } from "vitest";
import { repairTruncatedJson, parseIntentAgentReply } from "../src/utils/intentUnderstanding";

describe("副脑截断 JSON 容错（修复流式 EOF parsing string 降级）", () => {
  it("对象中途截断：补齐闭合括号后仍可解析", () => {
    const broken = '{"action":"create","language":"cpp","goal":"做个贪吃蛇"';
    const fixed = repairTruncatedJson(broken);
    expect(fixed).not.toBeNull();
    expect(JSON.parse(fixed!)).toMatchObject({ action: "create", language: "cpp" });
  });

  it("字符串中途截断：补引号 + 闭合括号，不编造尾部内容", () => {
    const broken = '{"action":"create","language":"html","goal":"做个数据大';
    const fixed = repairTruncatedJson(broken);
    expect(fixed).not.toBeNull();
    const obj = JSON.parse(fixed!);
    expect(obj.action).toBe("create");
    expect(obj.goal).toBe("做个数据大");
  });

  it("数组元素中途截断：丢弃残缺元素，保留已完整字段", () => {
    const broken = '{"action":"create","language":"html","features":["计分","倒计时","重';
    const fixed = repairTruncatedJson(broken);
    expect(fixed).not.toBeNull();
    const obj = JSON.parse(fixed!);
    expect(obj.features).toEqual(["计分", "倒计时"]);
  });

  it("尾随逗号被清理，不产生非法 JSON", () => {
    const broken = '{"action":"create","language":"cpp",';
    const fixed = repairTruncatedJson(broken);
    expect(fixed).not.toBeNull();
    expect(() => JSON.parse(fixed!)).not.toThrow();
  });

  it("无 `{` 的输入返回 null", () => {
    expect(repairTruncatedJson("这是一段解释文字，没有 JSON")).toBeNull();
  });

  it("parseIntentAgentReply 能从截断输出恢复语义，不再整体降级", () => {
    const truncated =
      '```json\n{"action":"create","language":"cpp","ui_type":"console","domain":"tool","goal":"做个计算器","features":["加减乘除"';
    const ir = parseIntentAgentReply(truncated);
    expect(ir).not.toBeNull();
    expect(ir!.action).toBe("create");
    expect(ir!.language).toBe("cpp");
    expect(ir!.goal).toBe("做个计算器");
    expect(ir!.features).toEqual(["加减乘除"]);
  });

  it("完整 JSON 行为不变（回归保护）", () => {
    const full = '{"action":"modify","language":"html","goal":"改成深色"}';
    const ir = parseIntentAgentReply(full);
    expect(ir).not.toBeNull();
    expect(ir!.action).toBe("modify");
  });
});
