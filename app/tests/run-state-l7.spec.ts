// L7 P3 单测：目标派生 / 变更 diff / 检查点 store / 领域识别 / 多路径择优 / Eval 回流
import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  appendStep,
  createRunState,
  currentGoal,
  deriveGoalSpec,
  inferredConfidence,
  objectiveConfidence,
  reviseGoal,
} from "../src/utils/goalSpec";
import { useRunStateStore } from "../src/stores/runState";
import { detectDomain, domainPlanSeed, domainProfile } from "../src/utils/domainProfile";
import {
  pickPreferredCalls,
  resetToolPathStats,
  scoreToolPath,
  noteToolPath,
  pathStats,
} from "../src/utils/toolPath";
import {
  buildFeedbackFromCompare,
  evalScheduleBias,
  maybeAutoEval,
  readEvalFeedback,
  resetEvalPolicy,
  writeEvalFeedback,
  type EvalFeedback,
} from "../src/utils/evalPolicy";
import type { ABCompare } from "../src/utils/evalScorer";
import { EVAL_TASKS, taskSetHash } from "../src/utils/evalTaskset";

/** node 环境没有 localStorage：给一组最小实现，测完清空 */
function installLocalStorage(): void {
  const mem = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, String(v)),
      removeItem: (k: string) => void mem.delete(k),
      clear: () => mem.clear(),
    },
  });
}

beforeEach(() => {
  installLocalStorage();
  setActivePinia(createPinia());
  resetToolPathStats();
  resetEvalPolicy();
});

describe("goalSpec · 量化子目标与歧义标记", () => {
  it("提取字数/章节等量化验收，并标记模糊词", () => {
    const spec = deriveGoalSpec("写一部网文，前三章每章 3000 字\n主角要好看，剧情尽量流畅");
    expect(spec.quantAcceptance.some((x) => x.includes("3000"))).toBe(true);
    expect(spec.ambiguityMarks.some((x) => x.includes("好看"))).toBe(true);
    expect(spec.ambiguityMarks.some((x) => x.includes("流畅"))).toBe(true);
  });

  it("完全没量化的需求必须显式提示补验收", () => {
    const spec = deriveGoalSpec("帮我随便写点东西");
    expect(spec.ambiguityMarks.some((x) => x.includes("验收标准未量化"))).toBe(true);
    expect(spec.quantAcceptance).toHaveLength(0);
  });

  it("目标变更：旧步骤标记失效且不删除，diff 有内容", () => {
    const state = createRunState("写一部网文", "novel", 100);
    const withStep = appendStep(state, {
      agentRole: "writer",
      action: "outline",
      payload: "第一章大纲",
      confidence: inferredConfidence(70, "模型自述"),
    });
    expect(withStep.state.steps).toHaveLength(1);

    const { state: next, diff } = reviseGoal(
      withStep.state,
      "写一部网文，共三章，每章 3000 字",
      "补字数",
      200,
    );
    expect(diff.changed).toBe(true);
    expect(diff.rawChanged).toBe(true);
    expect(next.goalHistory).toHaveLength(2);
    expect(next.steps[0].isStale).toBe(true);
    expect(next.steps).toHaveLength(1);
    expect(currentGoal(next)?.quantAcceptance.some((x) => x.includes("3000"))).toBe(true);
  });

  it("置信分按依据封顶：推理 85，客观证据 100", () => {
    expect(inferredConfidence(100, "模型自述").value).toBe(85);
    expect(inferredConfidence(100, "模型自述").ceiling).toBe(85);
    expect(objectiveConfidence(100, "编译通过").value).toBe(100);
    expect(objectiveConfidence(100, "编译通过").ceiling).toBe(100);
  });
});

describe("runState store · 长任务检查点（无 Tauri 降级）", () => {
  it("创建 / 追加步骤 / 目标变更，全程不依赖 IPC", () => {
    const store = useRunStateStore();
    const created = store.create("写一个计算器，支持 4 个按钮并编译", "code");
    expect(created.taskId).toBeTruthy();
    expect(store.goalClarity[0]).toBeGreaterThan(0);

    const seq = store.step("coder", "compile", "exit=0", objectiveConfidence(95, "编译通过"));
    expect(seq).toBe(1);
    expect(store.current?.steps[0].confidence.value).toBe(95);

    const diff = store.revise("写一个计算器并编译，支持括号，输出 exe", "用户追加括号");
    expect(diff?.changed).toBe(true);
    expect(store.current?.steps[0].isStale).toBe(true);
    expect(store.current?.goalHistory).toHaveLength(2);
    expect(store.goalDiff?.note).toContain("需求原话变更");
    // 无 Tauri：save 静默返回 null，不抛错
    return expect(store.save()).resolves.toBeNull();
  });
});

describe("domainProfile · 领域泛化", () => {
  it("网文/视频/文档先于代码识别，模板和验收提示齐全", () => {
    expect(detectDomain("写一部程序员题材的网文，主角是架构师")).toBe("novel");
    expect(detectDomain("给我一条 60 秒短视频口播脚本")).toBe("video");
    expect(detectDomain("生成一份季度经营分析报告")).toBe("doc");
    expect(detectDomain("用 C++ 写个计算器并编译成 exe")).toBe("code");
    expect(domainProfile("novel").subgoalTemplates.length).toBeGreaterThan(0);
    expect(domainProfile("novel").acceptanceHints.length).toBeGreaterThan(0);
    // 代码领域保持原计划（空种子），非代码领域用领域模板
    expect(domainPlanSeed("code", ["编译通过"])).toEqual([]);
    expect(domainPlanSeed("novel", ["每章 3000 字"])).toContain("验收：每章 3000 字");
  });
});

describe("toolPath · 多工具路径择优", () => {
  it("compile/build 同一轮只保留评分最高的一条", () => {
    const { chosen, skipped } = pickPreferredCalls(
      [
        { id: "a", name: "compile" },
        { id: "b", name: "build" },
      ],
      { expectBuild: false },
    );
    expect(chosen.has("a")).toBe(true);
    expect(chosen.has("b")).toBe(false);
    expect(skipped.get("b")).toContain("更优路径 compile");
  });

  it("明确要产物时优先 build", () => {
    const { chosen } = pickPreferredCalls(
      [
        { id: "a", name: "compile" },
        { id: "b", name: "build" },
      ],
      { expectBuild: true },
    );
    expect(chosen.has("b")).toBe(true);
  });

  it("抓取三通道只保留 wte_fetch；历史失败会降低评分", () => {
    const { chosen } = pickPreferredCalls([
      { id: "1", name: "wte_fetch" },
      { id: "2", name: "web_acquire" },
      { id: "3", name: "force_extract_web" },
    ]);
    expect([...chosen]).toEqual(["1"]);

    const before = scoreToolPath("web_acquire", {});
    noteToolPath("web_acquire", false);
    noteToolPath("web_acquire", false);
    const after = scoreToolPath("web_acquire", pathStats());
    expect(after).toBeLessThan(before);
  });

  it("不相关工具不会被误合并", () => {
    const { chosen } = pickPreferredCalls([
      { id: "a", name: "write_file" },
      { id: "b", name: "grep" },
    ]);
    expect([...chosen].sort()).toEqual(["a", "b"]);
  });
});

describe("evalPolicy · 自动 Eval 结果回流", () => {
  it("无证据 / 考卷变更 / evolved 更差时不启用强化", () => {
    expect(evalScheduleBias().preferEvolved).toBe(false);

    const stale: EvalFeedback = {
      hash: "old-hash",
      at: Date.now(),
      baseline: 60,
      evolved: 80,
      delta: 20,
      verdict: "better",
      preferEvolved: true,
      reason: "旧考卷结论",
      source: "auto",
    };
    writeEvalFeedback(stale);
    expect(evalScheduleBias().preferEvolved).toBe(false);
    expect(evalScheduleBias().reason).toContain("考卷已变更");

    writeEvalFeedback({ ...stale, hash: taskSetHash(), evolved: 58, delta: -2, verdict: "worse" });
    expect(evalScheduleBias().preferEvolved).toBe(false);
  });

  it("A/B 结果翻译：更优 / 持平 / 变差 / 不可比", () => {
    const make = (baseline: number | null, evolved: number | null, verdict: ABCompare["verdict"], delta: number | null): ABCompare => ({
      baseline,
      evolved,
      delta,
      verdict,
      alarm: verdict === "worse",
      summary: "",
    });
    expect(buildFeedbackFromCompare("h", make(60, 63, "better", 3)).preferEvolved).toBe(true);
    expect(buildFeedbackFromCompare("h", make(60, 61, "better", 1)).preferEvolved).toBe(false);
    expect(buildFeedbackFromCompare("h", make(60, 50, "worse", -10)).preferEvolved).toBe(false);
    expect(buildFeedbackFromCompare("h", make(null, 80, "incomparable", null)).preferEvolved).toBe(false);
    expect(buildFeedbackFromCompare("h", null).verdict).toBe("incomparable");
  });

  it("反馈持久化损坏时按无证据处理，不抛错", () => {
    localStorage.setItem("__wte_eval_feedback", "{ broken json");
    expect(readEvalFeedback()).toBeNull();
    expect(evalScheduleBias().preferEvolved).toBe(false);
  });

  it("单测环境绝不自动跑真实评测", async () => {
    await expect(maybeAutoEval()).resolves.toBeNull();
  });

  it("evolved 至少高 2 分才回流调度", () => {
    const hash = taskSetHash();
    writeEvalFeedback({
      hash,
      at: Date.now(),
      baseline: 60,
      evolved: 63,
      delta: 3,
      verdict: "better",
      preferEvolved: true,
      reason: "evolved 更好",
      source: "auto",
    });
    expect(readEvalFeedback()?.hash).toBe(hash);
    expect(evalScheduleBias().preferEvolved).toBe(true);
    expect(EVAL_TASKS.length).toBeGreaterThan(0);
  });
});
