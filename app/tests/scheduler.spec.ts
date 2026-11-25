import { describe, expect, it } from "vitest";
import {
  cloneTaskRun,
  createTaskRun,
  type TaskHandoff,
  type TaskRun,
} from "../src/stores/taskGraph";
import { runSerialScheduler } from "../src/stores/scheduler";

function makeRun(): TaskRun {
  return createTaskRun({
    id: "serial-run",
    goal: "先调研再实现",
    tasks: [
      { id: "a", title: "调研", goal: "形成方案", acceptance: ["方案有证据"] },
      { id: "b", title: "实现", goal: "按方案实现", dependsOn: ["a"], acceptance: ["实现通过验收"] },
    ],
    now: 1,
  });
}

describe("串行任务调度器", () => {
  it("严格 execute → 独立 verify → done，并只传结构化直接依赖交棒", async () => {
    const calls: string[] = [];
    let downstream: TaskHandoff[] = [];
    const final = await runSerialScheduler(makeRun(), {
      owner: "builder",
      verifierOwner: "reviewer",
      execute: async ({ step, handoffs }) => {
        calls.push(`execute:${step.id}`);
        if (step.id === "b") downstream = handoffs;
        // 即使执行者伪造验收人与状态，也只能作为普通额外字段被忽略。
        const forged = {
          summary: `摘要:${step.id}`,
          evidence: [`证据:${step.id}`],
          artifacts: [`${step.id}.txt`],
          downstreamInputs: [`输入:${step.id}`],
          verifiedBy: "builder",
          status: "done",
          rawChat: "聊天全文",
        };
        return forged;
      },
      verify: async ({ step, result }) => {
        calls.push(`verify:${step.id}`);
        expect(result.verifiedBy).toBeNull();
        return { ok: true, evidence: [`验收:${step.id}`] };
      },
      now: () => 10,
    });

    expect(calls).toEqual(["execute:a", "verify:a", "execute:b", "verify:b"]);
    expect(downstream).toEqual([{
      summary: "摘要:a",
      evidence: ["证据:a", "验收:a"],
      artifacts: ["a.txt"],
      downstreamInputs: ["输入:a"],
    }]);
    expect(downstream[0]).not.toHaveProperty("rawChat");
    expect(final.status).toBe("done");
    expect(final.steps.map((step) => step.status)).toEqual(["done", "done"]);
    expect(final.steps[0].result?.verifiedBy).toBe("reviewer");
    expect(final.steps[0].result).not.toHaveProperty("rawChat");
  });

  it("逐步使用已分派员工认领，不再被全局执行者覆盖", async () => {
    const run = createTaskRun({
      id: "owned-run",
      goal: "分析后交付",
      tasks: [
        { id: "analysis", title: "分析", goal: "真实分析", action: "analyze" },
        { id: "report", title: "报告", goal: "真实写盘", dependsOn: ["analysis"], outputs: ["report.md"] },
      ],
      assignments: {
        analysis: { owner: "reviewer_agent", ownerLocked: true, allowedTools: ["read_file", "finish"] },
        report: { owner: "executor_agent", ownerLocked: true, allowedTools: ["write_text", "finish"] },
      },
    });
    const owners: string[] = [];
    const final = await runSerialScheduler(run, {
      owner: "legacy-fallback",
      execute: async ({ step }) => {
        owners.push(step.owner ?? "");
        return { summary: `真实交付 ${step.id}` };
      },
      verify: async () => ({ ok: true }),
    });
    expect(owners).toEqual(["reviewer_agent", "executor_agent"]);
    expect(final.status).toBe("done");
    expect(final.steps.map((step) => step.owner)).toEqual(["reviewer_agent", "executor_agent"]);
  });

  it("独立验收拒绝时明确失败，执行者不能自验完成", async () => {
    const final = await runSerialScheduler(makeRun(), {
      execute: async () => ({ summary: "不可信交付" }),
      verify: async () => ({ ok: false, error: "证据不足" }),
    });
    expect(final.status).toBe("failed");
    expect(final.stopReason).toBe("verification_failed");
    expect(final.steps[0].status).toBe("failed");
    expect(final.steps[0].result?.error).toBe("证据不足");
    expect(final.steps[1].status).toBe("pending");
  });

  it("取消保留已完成状态语义，不继续验收或执行后续步骤", async () => {
    let canceled = false;
    let verifyCalls = 0;
    const final = await runSerialScheduler(makeRun(), {
      shouldCancel: () => canceled,
      execute: async () => {
        canceled = true;
        return { summary: "取消前输出" };
      },
      verify: async () => {
        verifyCalls += 1;
        return { ok: true };
      },
    });
    expect(verifyCalls).toBe(0);
    expect(final.status).toBe("canceled");
    expect(final.stopReason).toBe("canceled");
    expect(final.steps.map((step) => step.status)).toEqual(["canceled", "canceled"]);
  });

  it.each(["budget", "no_progress"] as const)("%s 明确失败且不使用生成文本兜底", async (stopReason) => {
    let verifyCalls = 0;
    const final = await runSerialScheduler(makeRun(), {
      execute: async () => ({
        ok: false,
        stopReason,
        error: `停止：${stopReason}`,
        summary: "不得充当成功兜底的文本",
      }),
      verify: async () => {
        verifyCalls += 1;
        return { ok: true };
      },
    });
    expect(verifyCalls).toBe(0);
    expect(final.status).toBe("failed");
    expect(final.stopReason).toBe(stopReason);
    expect(final.steps[0].status).toBe("failed");
    expect(final.steps[0].result?.summary).toBe("");
    expect(final.steps[0].result?.stopReason).toBe(stopReason);
  });

  it("已有 blocked / canceled 步骤不被调度器重置或执行", async () => {
    const initial = cloneTaskRun(makeRun());
    initial.steps[0].status = "blocked";
    initial.steps[0].blockedReason = "等待确认";
    initial.steps[1].status = "canceled";
    let executeCalls = 0;
    const final = await runSerialScheduler(initial, {
      execute: async () => {
        executeCalls += 1;
        return { summary: "不应执行" };
      },
      verify: async () => ({ ok: true }),
    });
    expect(executeCalls).toBe(0);
    expect(final.steps.map((step) => step.status)).toEqual(["blocked", "canceled"]);
    expect(final.steps[0].blockedReason).toBe("等待确认");
  });

  it("环境不可用时进入 blocked，保留原因且不执行后续步骤", async () => {
    let executeCalls = 0;
    const final = await runSerialScheduler(makeRun(), {
      execute: async () => {
        executeCalls += 1;
        return { ok: false, stopReason: "blocked", error: "项目目录不可用" };
      },
      verify: async () => ({ ok: true }),
    });
    expect(executeCalls).toBe(1);
    expect(final.status).toBe("blocked");
    expect(final.stopReason).toBe("blocked");
    expect(final.steps[0].status).toBe("blocked");
    expect(final.steps[0].result?.ok).toBe(false);
    expect(final.steps[0].result?.blockedReason).toBe("项目目录不可用");
    expect(final.steps[1].status).toBe("pending");
  });

  it("认领、独立验收和完成都发布不可变快照", async () => {
    const statuses: string[] = [];
    const final = await runSerialScheduler(makeRun(), {
      execute: async () => ({ summary: "真实交付", evidence: ["工具证据"] }),
      verify: async () => ({ ok: true, evidence: ["独立读回"] }),
      onUpdate: (run) => {
        statuses.push(`${run.steps[0].id}:${run.steps[0].status}`);
        expect(run.steps[0].result?.ok ?? true).toBe(true);
      },
    });
    expect(final.status).toBe("done");
    expect(statuses).toContain("a:running");
    expect(statuses).toContain("a:verifying");
    expect(statuses).toContain("a:done");
    expect(final.steps[0].result?.ok).toBe(true);
    expect(final.steps[0].result?.verifiedBy).toBe("independent-verifier");
  });
});
