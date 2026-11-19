// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  REVIEW_TASK_ID,
  appendBlackboard,
  blackboardDigest,
  buildCollaborationPlan,
  dependencyProblem,
  detectConflicts,
  fallbackSummary,
  parseExpertDeliverable,
  type CollaborationMember,
  type CollaborationSession,
} from "../src/utils/teamCollaboration";
import { useTeamCollaborationStore } from "../src/stores/teamCollaboration";
import { api } from "../src/api/invoke";

vi.mock("../src/api/invoke", () => ({
  api: { chatWithTools: vi.fn() },
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));
vi.mock("../src/stores/log", () => ({ useLogStore: () => ({ push: vi.fn() }) }));

const members: CollaborationMember[] = [
  {
    id: "expert_requirements",
    name: "需求专家",
    kind: "expert",
    role: "拆需求与验收",
    persona: "只拆需求，不写代码",
    outputs: ["requirement_spec", "acceptance"],
    skills: ["cpp_console"],
  },
  {
    id: "expert_security",
    name: "安全专家",
    kind: "expert",
    role: "安全审查",
    persona: "只审查风险",
    outputs: ["risk_list", "verdict"],
  },
];

function payload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    summary: "结论摘要",
    deliverable: "完整交付",
    evidence: ["需求原文"],
    risks: [],
    recommendation: "按建议执行",
    verdict: "pass",
    confidence: 0.86,
    conflicts: [],
    ...overrides,
  });
}

function chatResult(content: string) {
  return { ok: true, content, tool_calls: [], model: "test-model" };
}

describe("teamCollaboration · 数据契约与 DAG", () => {
  it("两个员工独立并行，独立评审依赖全部前序节点", () => {
    const tasks = buildCollaborationPlan(members);
    expect(tasks).toHaveLength(3);
    expect(tasks[0].dependsOn).toEqual([]);
    expect(tasks[1].dependsOn).toEqual([]);
    expect(tasks[2].id).toBe(REVIEW_TASK_ID);
    expect(tasks[2].dependsOn).toEqual(["T1", "T2"]);
    expect(tasks[2].runWhen).toBe("anyDone");
    expect(tasks[0].expectedOutputs).toEqual(["requirement_spec", "acceptance"]);
    expect(tasks[0].skills).toEqual(["cpp_console"]);
  });

  it("员工去重且最多四位，自定义子任务进入对应节点", () => {
    const extra = { ...members[1], id: "x3", name: "员工三" };
    const fourth = { ...members[1], id: "x4", name: "员工四" };
    const fifth = { ...members[1], id: "x5", name: "员工五" };
    const tasks = buildCollaborationPlan([...members, members[0], extra, fourth, fifth], {
      expert_requirements: "只列验收标准",
    });
    expect(tasks.filter((t) => t.id !== REVIEW_TASK_ID)).toHaveLength(4);
    expect(tasks[0].instruction).toBe("只列验收标准");
  });

  it("解析带围栏 JSON 并校验完整契约", () => {
    const out = parseExpertDeliverable(`说明\n\`\`\`json\n${payload({ confidence: 86 })}\n\`\`\``, "m");
    expect(out.contractOk).toBe(true);
    expect(out.confidence).toBeCloseTo(0.86);
    expect(out.model).toBe("m");
  });

  it("非 JSON 回复保留原文但明确契约未通过，不冒充已验收", () => {
    const out = parseExpertDeliverable("这是一段没有契约的意见");
    expect(out.contractOk).toBe(false);
    expect(out.verdict).toBe("concern");
    expect(out.deliverable).toContain("没有契约");
    expect(out.contractIssues.length).toBeGreaterThan(0);
  });

  it("缺字段时列出具体契约问题", () => {
    const out = parseExpertDeliverable(JSON.stringify({ summary: "x", verdict: "pass" }));
    expect(out.contractOk).toBe(false);
    expect(out.contractIssues).toContain("缺少 deliverable");
    expect(out.contractIssues).toContain("缺少 evidence 数组");
  });

  it("pass 与 reject 同时出现会形成不可静默覆盖的冲突", () => {
    const tasks = buildCollaborationPlan(members);
    tasks[0].status = "done";
    tasks[0].output = parseExpertDeliverable(payload({ verdict: "pass" }));
    tasks[1].status = "done";
    tasks[1].output = parseExpertDeliverable(payload({ verdict: "reject" }));
    const conflicts = detectConflicts(tasks);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].employees).toEqual(["安全专家", "需求专家"]);
  });

  it("黑板序号递增，评审摘要只包含交付与决策且限制长度", () => {
    const tasks = buildCollaborationPlan(members);
    const session: CollaborationSession = {
      id: "C", goal: "g", status: "running", createdAt: 1, updatedAt: 1,
      tasks, blackboard: [], conflicts: [], summary: "",
    };
    appendBlackboard(session, { taskId: "S", authorId: "sys", authorName: "总控", kind: "event", text: "开始" }, 2);
    appendBlackboard(session, { taskId: "T1", authorId: "a", authorName: "甲", kind: "deliverable", text: "交付" }, 3);
    expect(session.blackboard.map((e) => e.seq)).toEqual([1, 2]);
    const digest = blackboardDigest(session.blackboard);
    expect(digest).toContain("交付");
    expect(digest).not.toContain("开始");
  });

  it("缺失依赖与环依赖在执行前可检出", () => {
    const tasks = buildCollaborationPlan(members);
    tasks[0].dependsOn = ["missing"];
    expect(dependencyProblem(tasks)).toContain("不存在");
    tasks[0].dependsOn = [REVIEW_TASK_ID];
    expect(dependencyProblem(tasks)).toContain("环");
  });

  it("仲裁不可用时汇总明确未选边", () => {
    const tasks = buildCollaborationPlan(members);
    tasks[0].status = "done";
    tasks[0].output = parseExpertDeliverable(payload());
    tasks[1].status = "failed";
    tasks[2].status = "skipped";
    expect(fallbackSummary(tasks)).toContain("未自动选边");
    expect(fallbackSummary(tasks)).toContain("需求专家");
  });
});

describe("teamCollaboration store · 真实并发与仲裁闭环", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it("两路模型调用确实并行，评审只在两份交付入库后运行", async () => {
    let active = 0;
    let maxActive = 0;
    let primaryDone = 0;
    vi.mocked(api.chatWithTools).mockImplementation(async (messages) => {
      const system = String((messages[0] as { content: string }).content);
      const review = system.includes("独立质检与仲裁员");
      if (review) expect(primaryDone).toBe(2);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 8));
      active -= 1;
      if (!review) primaryDone += 1;
      return chatResult(payload(review ? { deliverable: "统一方案", recommendation: "统一执行" } : {}));
    });
    const store = useTeamCollaborationStore();
    const session = store.create("设计一个安全的数据工具", members)!;
    await store.run(session.id);

    expect(maxActive).toBe(2);
    expect(api.chatWithTools).toHaveBeenCalledTimes(3);
    expect(session.status).toBe("done");
    expect(session.summary).toContain("统一方案");
    expect(session.blackboard.filter((e) => e.kind === "deliverable")).toHaveLength(2);
    expect(session.blackboard.filter((e) => e.kind === "decision")).toHaveLength(1);
    expect(localStorage.getItem("__wte_team_collaboration_v1")).toContain("统一方案");
  });

  it("专家结论冲突不会被最后回复覆盖，仲裁记录包含采纳建议", async () => {
    vi.mocked(api.chatWithTools).mockImplementation(async (messages) => {
      const system = String((messages[0] as { content: string }).content);
      if (system.includes("独立质检与仲裁员")) {
        return chatResult(payload({
          deliverable: "采用保守方案",
          recommendation: "先消除安全风险再执行",
          conflicts: ["是否允许外部写入存在矛盾"],
        }));
      }
      return chatResult(payload({ verdict: system.includes("安全专家") ? "reject" : "pass" }));
    });
    const store = useTeamCollaborationStore();
    const session = store.create("审查写入方案", members)!;
    await store.run(session.id);

    expect(session.conflicts.length).toBeGreaterThanOrEqual(2);
    expect(session.conflicts[0].detail).toContain("禁止按最后回复");
    expect(session.conflicts.every((c) => c.resolution === "先消除安全风险再执行")).toBe(true);
    expect(session.summary).toContain("采用保守方案");
  });

  it("一路失败仍让评审汇总另一份交付，最终状态为 partial", async () => {
    vi.mocked(api.chatWithTools).mockImplementation(async (messages) => {
      const system = String((messages[0] as { content: string }).content);
      if (system.includes("需求专家")) throw new Error("网关限流");
      return chatResult(payload());
    });
    const store = useTeamCollaborationStore();
    const session = store.create("测试部分成功", members)!;
    await store.run(session.id);

    expect(session.tasks[0].status).toBe("failed");
    expect(session.tasks[1].status).toBe("done");
    expect(session.tasks[2].status).toBe("done");
    expect(session.status).toBe("partial");
    expect(api.chatWithTools).toHaveBeenCalledTimes(3);
  });

  it("全部失败时跳过评审，不伪造汇总成功", async () => {
    vi.mocked(api.chatWithTools).mockRejectedValue(new Error("全部不可用"));
    const store = useTeamCollaborationStore();
    const session = store.create("测试失败", members)!;
    await store.run(session.id);

    expect(session.tasks[2].status).toBe("skipped");
    expect(session.status).toBe("failed");
    expect(session.summary).toContain("没有任何员工");
    expect(api.chatWithTools).toHaveBeenCalledTimes(2);
  });

  it("协作单与黑板重启后可恢复", async () => {
    vi.mocked(api.chatWithTools).mockImplementation(async () => chatResult(payload()));
    const store = useTeamCollaborationStore();
    const session = store.create("持久化协作", members)!;
    await store.run(session.id);
    setActivePinia(createPinia());
    const restored = useTeamCollaborationStore();
    expect(restored.active?.id).toBe(session.id);
    expect(restored.active?.blackboard.length).toBeGreaterThan(3);
    expect(restored.active?.summary).toBe(session.summary);
  });
});
