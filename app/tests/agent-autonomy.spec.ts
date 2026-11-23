// 自主性接线守卫：防止后续重构把「平台自己修 / 自己验收 / 自己拆任务」又悄悄改回纯执行器。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");
const agent = read("src/stores/agent.ts") + read("src/stores/agentPrompts.ts");
const planner = read("src/stores/taskPlanner.ts");
const env = read("src/stores/envSnapshot.ts");

describe("自主 Agent 接线", () => {
  it("编译失败先走平台自主修复，不再要求副脑 API 开关", () => {
    const start = agent.indexOf("模块一/三 主链");
    const end = agent.indexOf("rescueWithTools(detail, currentCode)", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const gate = agent.slice(start, end);
    expect(gate).not.toContain("apiFallbackEnabled");
    expect(gate).toContain("repairQuotaBlocked");
  });

  it("运行 / 逻辑验收失败会先自主修复一次", () => {
    expect(agent).toContain("trySelfRepairOnAcceptance(");
    expect(agent).toContain("probeRepairTried");
    // 两处验收失败都必须先尝试自主修复，再回传网页
    const calls = agent.match(/trySelfRepairOnAcceptance\(/g)?.length ?? 0;
    expect(calls).toBeGreaterThanOrEqual(3); // 1 处定义 + 2 处调用
  });

  it("新需求同时建立任务计划与环境快照", () => {
    expect(agent).toContain("useTaskPlannerStore().ensure(");
    expect(agent).toContain("useEnvSnapshotStore().refresh(");
    expect(agent).toContain("recordCompileError(detail)");
  });

  it("计划先用固定流水线占位，再尝试免费池规划", () => {
    expect(planner).toContain("fallbackPlan(language)");
    const fallbackAt = planner.indexOf("fallbackPlan(language)");
    const modelAt = planner.indexOf("api.chatWithTools(");
    expect(fallbackAt).toBeGreaterThan(0);
    expect(modelAt).toBeGreaterThan(fallbackAt);
    expect(planner).toContain("allowPaidChannels");
  });

  it("环境快照缓存真实运行时与项目事实", () => {
    expect(env).toContain("getEnvHealth()");
    expect(env).toContain("probeProjectRoot(root)");
    expect(env).toContain("lastCompileError");
  });

  it("编译与运行通过后接入 UI 自动点击验收", () => {
    const ui = read("src/stores/uiAcceptance.ts");
    expect(agent).toContain("runUiAcceptance(");
    expect(ui).toContain("desktopSnapshot(");
    expect(ui).toContain("desktopClickRef(");
    expect(ui).toContain("runPermission !== \"full\"");
    // 验收失败要回到自主修复链路，而不是直接判成功
    expect(agent).toContain("UI 验收未通过");
    expect(agent).toContain("trySelfRepairOnAcceptance(ui.reason)");
  });
});
