// 需求澄清/参谋弹窗的适用范围（按用户约定收紧）：
//   这些弹窗只在开发者模式生效；专业/儿童模式「网页对话直接输入 → 网页出结果 →
//   平台抓到代码就编译」，全程不弹需求澄清卡、不弹升级确认框打断。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const agent = readFileSync(new URL("../src/stores/agent.ts", import.meta.url), "utf8") +
  readFileSync(new URL("../src/stores/agentPrompts.ts", import.meta.url), "utf8");

describe("需求弹窗只在开发者模式生效（专业/儿童直接放行）", () => {
  it("clarifyGate 对专业/儿童模式直接放行原文，不弹澄清卡", () => {
    // clarifyGate 开头必须有「非开发者模式直接 return text」的闸门。
    // V9.2 起开头多了元命令拦截（find-skill/grill-me），守卫位置后移；且主动
    // 「拷问我」是显式例外（forceGrill），所以条件带 && !forceGrill。
    expect(agent).toMatch(
      /async clarifyGate\([\s\S]{0,1200}?if \(!useDevmodeStore\(\)\.enabled(?: && !forceGrill)?\) \{[\s\S]{0,200}?return text;/,
    );
  });

  it("专业/儿童不再弹 mustClarify 澄清卡、不再弹升级开发者团队确认框", () => {
    // 旧的两处专业/儿童弹窗（question: this.lastScoutClarify / dev.enabled = true）
    // 已按需求移除：网页对话直接出结果，平台抓到代码就编译，不中途打断。
    expect(agent).not.toContain("question: this.lastScoutClarify");
    expect(agent).not.toContain("dev.enabled = true");
  });

  it("开发者模式的弹窗能力保留：主脑中途提问（ask_user）仍在", () => {
    expect(agent).toContain("handleAskUser");
    expect(agent).toContain("orchestrator://ask_user");
  });

  it("scout 分析能力仍在（只是不再弹窗打断），状态字段保留", () => {
    expect(agent).toContain("scoutClarifiedFor");
    expect(agent).toContain("scoutUpgradeAskedFor");
  });
});
