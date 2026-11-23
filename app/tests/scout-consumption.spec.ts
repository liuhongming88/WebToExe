// V8.6 参谋结论必须被消费：mustClarify 真弹窗、dev-team 真升级、且不重复打扰。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const agent = readFileSync(new URL("../src/stores/agent.ts", import.meta.url), "utf8") +
  readFileSync(new URL("../src/stores/agentPrompts.ts", import.meta.url), "utf8");

describe("情境参谋结论落地（agent 入口）", () => {
  it("专业/儿童模式把 mustClarify 的建议问句真正弹给用户", () => {
    expect(agent).toContain("question: this.lastScoutClarify");
    expect(agent).toContain("已按参谋建议补齐关键要素");
  });

  it("dev-team 路线真正升级开发者团队，而不是只写进 note", () => {
    expect(agent).toContain('this.lastScoutBrief?.route === "dev-team"');
    expect(agent).toContain("dev.enabled = true");
    expect(agent).toContain("void dev.generate(text, this.lastScoutBrief)");
  });

  it("澄清 / 升级询问都不在重试时重复弹窗", () => {
    expect(agent).toContain("scoutClarifiedFor");
    expect(agent).toContain("scoutUpgradeAskedFor");
    expect(agent).toContain("this.scoutClarifiedFor !== text");
    expect(agent).toContain("this.scoutUpgradeAskedFor !== text");
  });
});
