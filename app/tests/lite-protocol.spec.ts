// 首轮瘦身协议回归（V8.4.7）
//
// 真机 22:15 实测：21 个字的需求被包装成 3000+ 字发出去，走「长文本已转为附件发送」通道，
// 网页 AI 要先下附件读附件才肯动笔；刚发出的那段话还会被渲染成气泡回显，反过来被当成"输出结束"。
// 所以首轮只发「你是谁 + 输出什么格式 + 用户要什么」，平台侧规则一概不发。

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const src = (p: string) => readFileSync(resolve(__dirname, "..", p), "utf8");

describe("首轮瘦身协议", () => {
  const agent = src("src/stores/agent.ts");

  it("liteProtocol 存在且按语言给不同身份卡", () => {
    expect(agent).toContain("function liteProtocol(");
    const seg = agent.slice(agent.indexOf("function liteProtocol("), agent.indexOf("function systemProtocol("));
    expect(seg).toContain('language === "html"');
    expect(seg).toContain('language === "python"');
    expect(seg).toContain("MinGW-w64");
  });

  it("瘦身协议不再携带平台侧行为规则（工具缺口/插件市场/自动装依赖）", () => {
    const seg = agent.slice(agent.indexOf("function liteProtocol("), agent.indexOf("function systemProtocol("));
    expect(seg).not.toContain("CAPABILITY_GAP_RULE");
    expect(seg).not.toContain("DEMAND_DRIVEN_RULE");
    expect(seg).not.toContain("AUTO_INSTALL_RULE");
    expect(seg).not.toContain("ENV_LOCK");
    expect(seg).not.toContain("memoryBlock");
  });

  it("首轮发送走 lite，纠错轮仍走完整协议", () => {
    // 首轮那处必须带 true
    const firstTurn = agent.slice(
      agent.indexOf("第 1 轮：正在向"),
      agent.indexOf("第 1 轮：正在向") + 900,
    );
    expect(firstTurn).toContain("buildProtocol(text, webchat.currentSite, true)");
    // buildProtocol 默认 lite=false，老调用点行为不变
    expect(agent).toContain("async function buildProtocol(requirement: string, siteId?: string, lite = false)");
  });

  it("瘦身协议仍然保留输出格式与需求本体", () => {
    const seg = agent.slice(agent.indexOf("function liteProtocol("), agent.indexOf("function systemProtocol("));
    expect(seg).toContain("【用户需求】");
    expect(seg).toContain("代码块之外一个字都不要写");
    expect(seg).toContain("严禁截断");
  });
});
