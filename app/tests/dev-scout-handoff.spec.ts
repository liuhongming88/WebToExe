// 情境参谋 → 开发者模式团队 的交接契约。
// 目的：参谋不能只是"算完写日志"，它的结论必须真的改变执行行为：
//   1) 说「必须先澄清」→ 平台先把问题抛给用户，不带猜测开工；
//   2) 给出边界 → 边界原样进任务书，团队按它干；
//   3) 说「没有额外边界」→ 明确写清，避免模型自己脑补限制；
//   4) 主脑在开发者模式下必须把参谋结论传下去（不能调用空参 generate）。
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const src = (p: string) => readFileSync(resolve(__dirname, "..", p), "utf8");

describe("情境参谋结论 → 执行交接", () => {
  const devmode = src("src/stores/devmode.ts");
  const agent = src("src/stores/agent.ts") + src("src/stores/agentPrompts.ts");

  it("generate 接收参谋结论", () => {
    expect(devmode).toMatch(
      /async generate\(requirement: string, scout\?: ScoutBrief \| null, extraContext\?: string\)/,
    );
  });

  it("参谋说必须先澄清时，先把问题抛回用户再开工", () => {
    // 闸门必须在 busy=true 之后、进入主循环之前，并且一定要复位 busy，
    // 否则平台会卡在"思考中"永远不动。
    const gate = devmode.match(
      /if \(scout\?\.mustClarify && scout\.clarifyQuestion\) \{[\s\S]{0,400}?this\.busy = false;[\s\S]{0,40}?return;/,
    );
    expect(gate).toBeTruthy();
    // 澄清问题要进对话历史，用户下一句才能被理解成"对问题的回答"
    expect(gate![0]).toContain("rememberTurn");
  });

  it("参谋给的边界原样进任务书", () => {
    expect(devmode).toContain("【情境参谋 · 开工口径】");
    expect(devmode).toMatch(/scout\.constraints\.map\(\(c\) => `- \$\{c\}`\)/);
  });

  it("参谋说没有额外边界时如实写清（不脑补限制）", () => {
    expect(devmode).toContain("无额外硬边界（按需求正常做）");
  });

  it("主脑在开发者模式把参谋结论传给团队，而不是空参调用", () => {
    expect(agent).toMatch(/useDevmodeStore\(\)\.generate\(text, this\.lastScoutBrief\)/);
  });

  it("主脑保存完整参谋结论（含建议澄清的问题）", () => {
    expect(agent).toMatch(/lastScoutBrief = \{ \.\.\.b, clarifyQuestion: thought\.clarifyQuestion \}/);
  });
});
