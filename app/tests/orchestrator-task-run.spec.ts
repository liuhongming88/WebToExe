import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { IntentTaskDraft } from "../src/utils/intentUnderstanding";
import type { TaskExecutionContext, TaskExecutionResult } from "../src/stores/scheduler";
import type { TaskHandoff } from "../src/stores/taskGraph";

const LOG_PUSH = vi.hoisted(() => vi.fn());
const EXECUTE_STEP = vi.hoisted(() => vi.fn());
const GENERATE_WITH_TOOLS = vi.hoisted(() => vi.fn(async () => true));
const ROUTE_AND_SEND = vi.hoisted(() => vi.fn(async () => true));
const EXECUTE_TOOL = vi.hoisted(() => vi.fn());
const RESOLVE_INTENT = vi.hoisted(() => vi.fn(async () => {}));
const EMPLOYEE = vi.hoisted(() => ({
  loaded: true,
  loadEmployees: vi.fn(async () => {}),
  all: [
    { id: "reviewer_agent", name: "质检部长", kind: "agent", aliases: ["质检"], outputs: ["review_verdict", "root_cause"], permissions: { writeFiles: false } },
    { id: "requirement_analyst", name: "需求分析师", kind: "agent", aliases: ["需求"], outputs: ["requirement_spec"], permissions: { writeFiles: false } },
    { id: "intent_understanding_agent", name: "意图理解专家", kind: "agent", aliases: ["意图"], outputs: ["intent_ir"], permissions: { writeFiles: false } },
    { id: "executor_agent", name: "项目经理", kind: "agent", aliases: ["执行"], outputs: ["sources", "artifact"], permissions: { writeFiles: true, execute: true } },
  ],
}));
const REQUIREMENT = vi.hoisted(() => ({
  intentTasks: [] as IntentTaskDraft[],
  spec: null,
  taskSpec: null,
  analyze: vi.fn(async () => {}),
  resolveIntent: RESOLVE_INTENT,
}));

vi.mock("../src/stores/log", () => ({
  useLogStore: () => ({ push: LOG_PUSH }),
}));

vi.mock("../src/stores/requirement", () => ({
  classifyExecutionMode: () => "web",
  classifyUserIntent: () => "CREATE",
  detectUnsupportedLanguage: () => null,
  isPureChatTurn: () => false,
  useRequirementStore: () => REQUIREMENT,
}));

vi.mock("../src/stores/devmode", () => ({
  useDevmodeStore: () => ({
    enabled: true,
    executeStructuredStep: EXECUTE_STEP,
    generateWithTools: GENERATE_WITH_TOOLS,
  }),
}));

vi.mock("../src/stores/toolRegistry", () => ({
  executeTool: EXECUTE_TOOL,
}));

vi.mock("../src/stores/employee", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/stores/employee")>();
  return { ...actual, useEmployeeStore: () => EMPLOYEE };
});

vi.mock("../src/stores/agent", () => ({
  useAgentStore: () => ({
    transientRetries: 0,
    phase: "idle",
    routeAndSend: ROUTE_AND_SEND,
  }),
}));

import { useOrchestratorStore } from "../src/stores/orchestrator";
import { useProjectStore } from "../src/stores/project";
import { useRunStateStore } from "../src/stores/runState";
import { claimTaskStep, createTaskRun } from "../src/stores/taskGraph";

function drafts(): IntentTaskDraft[] {
  return [
    {
      id: "analysis",
      title: "分析源码",
      goal: "读取真实源码并形成结论",
      action: "analyze",
      acceptance: ["有真实证据"],
    },
    {
      id: "report",
      title: "生成报告",
      goal: "根据分析结论写报告",
      action: "report",
      dependsOn: ["analysis"],
      outputs: ["reports/analysis.md"],
    },
    {
      id: "dashboard",
      title: "生成大屏",
      goal: "根据报告生成 HTML 大屏",
      action: "dashboard",
      dependsOn: ["report"],
      outputs: ["index.html"],
    },
  ];
}

function successfulRead() {
  EXECUTE_TOOL.mockImplementation(async (call: { name: string; args?: { path?: string } }) => ({
    ok: true,
    tool: call.name,
    elapsedMs: 1,
    data: call.name === "read_file"
      ? { path: call.args?.path ?? "", code: "真实读回内容：入口、状态管理与构建链路均有源码支撑。" }
      : { files: [{ path: "app/src/main.ts", bytes: 80 }] },
  }));
}

function analysisOutcome(): TaskExecutionResult {
  return {
    ok: true,
    summary: "基于真实源码，入口负责启动，状态 store 负责任务流转，构建链负责产物验收。",
    evidence: ["read_file app/src/main.ts"],
    artifacts: [],
    downstreamInputs: ["app/src/main.ts"],
  };
}

describe("orchestrator · 结构化串行 TaskRun", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    LOG_PUSH.mockReset();
    EXECUTE_STEP.mockReset();
    GENERATE_WITH_TOOLS.mockClear();
    ROUTE_AND_SEND.mockClear();
    EXECUTE_TOOL.mockReset();
    RESOLVE_INTENT.mockReset();
    RESOLVE_INTENT.mockImplementation(async () => {
      REQUIREMENT.intentTasks = drafts();
    });
    REQUIREMENT.intentTasks = [];
    EMPLOYEE.loaded = true;
    EMPLOYEE.loadEmployees.mockClear();
    useProjectStore().root = "D:/proj";
    successfulRead();
  });

  it("真实按分析→报告→大屏交棒，只传直接依赖四字段并独立读回产物", async () => {
    REQUIREMENT.intentTasks = drafts();
    const calls: Array<{ id: string; handoffs: TaskHandoff[] }> = [];
    EXECUTE_STEP.mockImplementation(async (context: TaskExecutionContext) => {
      calls.push({ id: context.step.id, handoffs: context.handoffs });
      if (context.step.id === "analysis") return analysisOutcome();
      if (context.step.id === "report") {
        return {
          ok: true,
          summary: "报告已根据上游分析写入，包含架构与风险清单。",
          evidence: ["write_text reports/analysis.md"],
          artifacts: ["reports/analysis.md"],
          downstreamInputs: ["reports/analysis.md"],
        };
      }
      return {
        ok: true,
        summary: "大屏已根据报告写入，工具返回真实归一化路径。",
        evidence: ["write_text src/index.html"],
        artifacts: ["src/index.html"],
        downstreamInputs: ["src/index.html"],
      };
    });

    const orch = useOrchestratorStore();
    await expect(orch.dispatch("分析当前项目，生成报告和大屏", true)).resolves.toBe(true);

    expect(calls.map((call) => call.id)).toEqual(["analysis", "report", "dashboard"]);
    expect(GENERATE_WITH_TOOLS).not.toHaveBeenCalled();
    expect(ROUTE_AND_SEND).not.toHaveBeenCalled();
    expect(calls[0].handoffs).toEqual([]);
    expect(calls[1].handoffs).toHaveLength(1);
    expect(Object.keys(calls[1].handoffs[0])).toEqual([
      "summary",
      "evidence",
      "artifacts",
      "downstreamInputs",
    ]);
    expect(calls[1].handoffs[0].summary).toContain("基于真实源码");
    expect(calls[2].handoffs).toHaveLength(1);
    expect(calls[2].handoffs[0].artifacts).toEqual(["reports/analysis.md"]);
    expect(calls[2].handoffs[0].summary).not.toContain("基于真实源码");

    const readPaths = EXECUTE_TOOL.mock.calls.map((call) => call[0].args?.path).filter(Boolean);
    expect(readPaths).toEqual([
      "app/src/main.ts",
      "reports/analysis.md",
      "src/index.html",
    ]);
    expect(orch.activeRun?.status).toBe("done");
    expect(orch.activeRun?.steps.map((step) => step.owner)).toEqual([
      "reviewer_agent",
      "executor_agent",
      "executor_agent",
    ]);
    expect(orch.activeRun?.steps[0].allowedTools).toEqual(["list_dir", "read_file", "grep", "probe_command", "finish"]);
    expect(orch.activeRun?.steps[1].allowedTools).toEqual(["list_dir", "read_file", "grep", "write_text", "finish"]);
    expect(orch.activeRun?.steps.every((step) => step.result?.verifiedBy === "independent-verifier")).toBe(true);
    const saved = useRunStateStore().current?.blackboard.__taskRun ?? "";
    expect(saved).toContain(orch.activeRun?.id);
    expect(saved).not.toContain("rawChat");
    expect(saved).not.toContain("messages");
  });

  it("总控统一经 runState store 生成并保存检查点", async () => {
    useProjectStore().root = "";
    const rs = useRunStateStore();
    const save = vi.spyOn(rs, "save").mockResolvedValue(null);
    const orch = useOrchestratorStore();

    await orch.syncCheckpoint("分析项目并生成报告");
    orch.noteCheckpoint("generating");
    const run = createTaskRun({ id: "run-checkpoint-contract", goal: "生成报告", tasks: drafts().slice(0, 1) });
    await orch.persistTaskRun(run);

    expect(save).toHaveBeenCalledTimes(3);
    expect(rs.current?.taskId).toBe(orch.runTaskId);
    expect(rs.current?.blackboard.__taskRun).toContain(run.id);
    expect(rs.current?.resumeNote).toContain("pending");
  });

  it("显式 @执行 全部步骤 ownerLocked，身份与工具授权进入真实执行上下文", async () => {
    const contexts: TaskExecutionContext[] = [];
    EXECUTE_STEP.mockImplementation(async (context: TaskExecutionContext) => {
      contexts.push(context);
      if (context.step.id === "analysis") return analysisOutcome();
      const path = context.step.id === "report" ? "reports/analysis.md" : "src/index.html";
      return {
        ok: true,
        summary: `已按 ${context.step.owner} 的授权真实写入 ${path}，等待独立验收。`,
        evidence: [`write_text ${path}`],
        artifacts: [path],
        downstreamInputs: [path],
      };
    });

    const orch = useOrchestratorStore();
    await expect(orch.dispatch("@执行 分析当前项目，生成报告和大屏", true)).resolves.toBe(true);
    expect(contexts.map((context) => context.step.owner)).toEqual([
      "executor_agent",
      "executor_agent",
      "executor_agent",
    ]);
    expect(contexts.every((context) => context.step.ownerLocked)).toBe(true);
    expect(contexts[0].step.allowedTools).not.toContain("write_text");
    expect(contexts[1].step.allowedTools).toContain("write_text");
  });

  it("显式 @质检 含写盘步骤时执行前 blocked，不调用执行器也不改派", async () => {
    const orch = useOrchestratorStore();
    await expect(orch.dispatch("@质检 分析当前项目，生成报告和大屏", true)).resolves.toBe(false);
    expect(EXECUTE_STEP).not.toHaveBeenCalled();
    expect(EXECUTE_TOOL).not.toHaveBeenCalled();
    expect(orch.activeRun?.status).toBe("blocked");
    expect(orch.activeRun?.stopReason).toBe("blocked");
    expect(orch.activeRun?.steps.map((step) => step.owner)).toEqual([
      "reviewer_agent",
      "reviewer_agent",
      "reviewer_agent",
    ]);
    expect(orch.activeRun?.steps.every((step) => step.ownerLocked)).toBe(true);
    expect(orch.activeRun?.steps[0].blockedReason).toContain("不改派");
  });

  it("budget 可见停止并清空文本兜底，后续大屏不执行", async () => {
    REQUIREMENT.intentTasks = drafts();
    EXECUTE_STEP.mockImplementation(async (context: TaskExecutionContext) => {
      if (context.step.id === "analysis") return analysisOutcome();
      return {
        ok: false,
        stopReason: "budget",
        summary: "这段生成文本绝不能被当作产物或交棒",
        error: "上下文预算耗尽",
      };
    });

    const orch = useOrchestratorStore();
    await expect(orch.dispatch("分析当前项目，生成报告和大屏", true)).resolves.toBe(false);
    expect(EXECUTE_STEP).toHaveBeenCalledTimes(2);
    expect(orch.activeRun?.status).toBe("failed");
    expect(orch.activeRun?.stopReason).toBe("budget");
    expect(orch.activeRun?.steps[1].result?.summary).toBe("");
    expect(orch.activeRun?.steps[2].status).toBe("pending");
    expect(useRunStateStore().current?.isPaused).toBe(true);
    expect(GENERATE_WITH_TOOLS).not.toHaveBeenCalled();
    expect(ROUTE_AND_SEND).not.toHaveBeenCalled();
  });

  it("执行者写入成功但独立读回失败，步骤仍 failed 且阻断后续", async () => {
    REQUIREMENT.intentTasks = drafts();
    EXECUTE_STEP.mockImplementation(async (context: TaskExecutionContext) => {
      if (context.step.id === "analysis") return analysisOutcome();
      return {
        ok: true,
        summary: "执行者声称报告已经写入。",
        evidence: ["write_text reports/analysis.md"],
        artifacts: ["reports/analysis.md"],
        downstreamInputs: ["reports/analysis.md"],
      };
    });
    EXECUTE_TOOL.mockImplementation(async (call: { name: string; args?: { path?: string } }) => {
      if (call.args?.path === "reports/analysis.md") {
        return {
          ok: true,
          tool: "read_file",
          elapsedMs: 1,
          data: { path: "reports/analysis.md", code: "" },
        };
      }
      return {
        ok: true,
        tool: call.name,
        elapsedMs: 1,
        data: { path: call.args?.path ?? "", code: "真实源码内容，足够支持分析结论。" },
      };
    });

    const orch = useOrchestratorStore();
    await expect(orch.dispatch("分析当前项目，生成报告和大屏", true)).resolves.toBe(false);
    expect(orch.activeRun?.steps[1].status).toBe("failed");
    expect(orch.activeRun?.steps[1].result?.stopReason).toBe("verification_failed");
    expect(orch.activeRun?.steps[2].status).toBe("pending");
    expect(EXECUTE_STEP).toHaveBeenCalledTimes(2);
  });

  it("重启遇到 running 步骤只标记 interrupted/blocked，不自动重放或回退 agent", async () => {
    const initial = createTaskRun({ id: "run-interrupted", goal: "分析项目", tasks: drafts().slice(0, 1) });
    const claimed = claimTaskStep(
      initial,
      "analysis",
      "devmode-executor",
      initial.steps[0].version,
      123,
    );
    expect(claimed.ok).toBe(true);
    useRunStateStore().create("分析项目", "code");

    const orch = useOrchestratorStore();
    await expect(orch.resumeStructuredRun(JSON.stringify(claimed.run))).resolves.toBe(false);
    expect(orch.activeRun?.status).toBe("blocked");
    expect(orch.activeRun?.stopReason).toBe("interrupted");
    expect(orch.activeRun?.steps[0].interrupted).toBe(true);
    expect(orch.activeRun?.steps[0].result?.ok).toBe(false);
    expect(EXECUTE_STEP).not.toHaveBeenCalled();
    expect(ROUTE_AND_SEND).not.toHaveBeenCalled();
    expect(useRunStateStore().current?.isPaused).toBe(true);
  });

  it("parallel 在资源硬隔离就绪前明确 blocked，不静默串行也不执行工具", async () => {
    const run = createTaskRun({ id: "run-parallel", goal: "并行任务", mode: "parallel", tasks: drafts() });
    const orch = useOrchestratorStore();
    await expect(orch.executeTaskRun(run)).resolves.toBe(false);
    expect(EXECUTE_STEP).not.toHaveBeenCalled();
    expect(EXECUTE_TOOL).not.toHaveBeenCalled();
    expect(orch.activeRun?.mode).toBe("parallel");
    expect(orch.activeRun?.status).toBe("blocked");
    expect(orch.activeRun?.steps.every((step) => step.status === "blocked")).toBe(true);
    expect(orch.activeRun?.steps[0].blockedReason).toContain("资源隔离");
  });

  it("损坏的 TaskRun 检查点诚实停止，不回退 transcript 式续跑", async () => {
    useRunStateStore().create("分析项目", "code");
    const orch = useOrchestratorStore();
    await expect(orch.resumeStructuredRun("{broken")).resolves.toBe(false);
    expect(orch.phase).toBe("aborted");
    expect(EXECUTE_STEP).not.toHaveBeenCalled();
    expect(ROUTE_AND_SEND).not.toHaveBeenCalled();
  });

  it("dispatch 同步占位：首句 await 期间第二句立即拒绝（防双击并发写盘）", async () => {
    const orch = useOrchestratorStore();
    let release!: (v: boolean) => void;
    const pending = new Promise<boolean>((r) => (release = r));
    (orch as unknown as { dispatchInner: (p: string, w?: boolean) => Promise<boolean> }).dispatchInner =
      () => pending;

    const first = orch.dispatch("第一句");
    expect(orch.dispatching).toBe(true);

    const second = await orch.dispatch("第二句");
    expect(second).toBe(false);
    expect(orch.dispatchReject).toBe("busy");
    expect(LOG_PUSH).toHaveBeenCalled();

    release(true);
    await expect(first).resolves.toBe(true);
    expect(orch.dispatching).toBe(false);
  });
});
