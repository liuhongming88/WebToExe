import { describe, it, expect } from "vitest";
import {
  initialPlan,
  normalizePlan,
  currentStep,
  markStepDone,
  markStepFailed,
  handoffToHealer,
  isPlanSettled,
  isPlanFailed,
  extractPlanFromText,
  classifyStep,
  stepCompletionSatisfied,
  REFLECT_PROMPT,
} from "../src/stores/planEvolution";
import type { PlanStep } from "../src/stores/planEvolution";

describe("Plan 状态机（@Architect 动态规划 + toolLoop 流转）", () => {
  it("初始计划：首个 doing，其余 pending", () => {
    const p = initialPlan(null, ["读项目", "写码", "编译"]);
    expect(p.steps[0].status).toBe("doing");
    expect(p.steps[1].status).toBe("pending");
    expect(currentStep(p)?.id).toBe("s1");
  });

  it("markStepDone：当前步 done，下一个 pending 提升为 doing（唯一 doing）", () => {
    const p = initialPlan(null, ["a", "b", "c"]);
    const n = markStepDone(p, "s1");
    expect(n.steps[0].status).toBe("done");
    expect(n.steps[1].status).toBe("doing");
    expect(currentStep(n)?.id).toBe("s2");
    expect(n.steps.filter((s) => s.status === "doing").length).toBe(1);
    expect(isPlanSettled(n)).toBe(false);
  });

  it("全部完成后 isPlanSettled=true（进入反思轮的前置条件）", () => {
    let p = initialPlan(null, ["a", "b"]);
    p = markStepDone(p, "s1");
    p = markStepDone(p, "s2");
    expect(isPlanSettled(p)).toBe(true);
  });

  it("handoffToHealer：失败步 role 改为 healer 且保持唯一 doing", () => {
    const p = initialPlan(null, ["a", "b"]);
    const n = handoffToHealer(p, "s1");
    expect(n.steps[0].role).toBe("healer");
    expect(n.steps[0].status).toBe("doing");
    expect(n.steps.filter((s) => s.status === "doing").length).toBe(1);
  });

  it("markStepFailed：标 failed，isPlanFailed=true", () => {
    const p = initialPlan(null, ["a"]);
    const n = markStepFailed(p, "s1", "Healer 修复仍失败");
    expect(n.steps[0].status).toBe("failed");
    expect(n.steps[0].note).toBe("Healer 修复仍失败");
    expect(isPlanFailed(n)).toBe(true);
  });

  it("normalizePlan 解析 role / task（id/role/task/status 四字段）", () => {
    const p = normalizePlan(
      { steps: [{ id: "s1", role: "architect", task: "先调用 list_dir 扫描项目", title: "项目扫描", status: "doing" }] },
      null,
    );
    expect(p?.steps[0].role).toBe("architect");
    expect(p?.steps[0].task).toBe("先调用 list_dir 扫描项目");
    expect(p?.steps[0].status).toBe("doing");
  });

  it("extractPlanFromText 从 ```plan 围栏抽取并保留 role", () => {
    const text =
      '前置说明\n```plan\n{"version":1,"steps":[{"id":"s1","role":"coder","task":"写码","title":"写码","status":"doing"}]}\n```\n后置';
    const p = extractPlanFromText(text, null);
    expect(p?.steps[0].role).toBe("coder");
    expect(p?.steps[0].status).toBe("doing");
  });

  it("REFLECT_PROMPT 含『核对原始需求』语义", () => {
    expect(REFLECT_PROMPT).toContain("原始需求");
  });
});

describe("步骤完成白名单校验（stepCompletionSatisfied）", () => {
  const step = (title: string, task = ""): PlanStep =>
    ({ id: "s1", title, task, status: "doing" }) as PlanStep;

  it("扫描步：仅 list_dir 成功不算完成", () => {
    const s = step("项目扫描");
    expect(classifyStep(s)).toBe("scan");
    expect(
      stepCompletionSatisfied(s, { okTools: ["list_dir"], buildOk: false, noFailure: true }),
    ).toBe(false);
  });

  it("扫描步：read_file / grep 成功才算完成", () => {
    const s = step("项目扫描");
    expect(
      stepCompletionSatisfied(s, { okTools: ["list_dir", "read_file"], buildOk: false, noFailure: true }),
    ).toBe(true);
    expect(
      stepCompletionSatisfied(s, { okTools: ["grep"], buildOk: false, noFailure: true }),
    ).toBe(true);
  });

  it("构建步：只发起 compile、无真实 ok:true 不算完成", () => {
    const s = step("编译出 EXE");
    expect(classifyStep(s)).toBe("build");
    expect(
      stepCompletionSatisfied(s, { okTools: ["compile"], buildOk: false, noFailure: true }),
    ).toBe(false);
  });

  it("构建步：compile 拿到 ok:true 才算完成", () => {
    const s = step("编译出 EXE");
    expect(
      stepCompletionSatisfied(s, { okTools: ["compile"], buildOk: true, noFailure: true }),
    ).toBe(true);
  });

  it("验证步：必须真实跑构建或测试", () => {
    const s = step("验证程序可运行");
    expect(classifyStep(s)).toBe("verify");
    expect(
      stepCompletionSatisfied(s, { okTools: ["read_file"], buildOk: false, noFailure: true }),
    ).toBe(false);
    expect(
      stepCompletionSatisfied(s, { okTools: ["compile"], buildOk: true, noFailure: true }),
    ).toBe(true);
  });

  it("通用步：任一业务工具成功即可", () => {
    const s = step("写入口文件");
    expect(classifyStep(s)).toBe("generic");
    expect(
      stepCompletionSatisfied(s, { okTools: ["write_file"], buildOk: false, noFailure: true }),
    ).toBe(true);
  });

  it("本轮有失败 → 一律不算完成（失败优先）", () => {
    const s = step("写入口文件");
    expect(
      stepCompletionSatisfied(s, { okTools: ["write_file"], buildOk: true, noFailure: false }),
    ).toBe(false);
  });
});
