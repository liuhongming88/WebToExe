// 模块三 · 动态计划演进（planEvolution）单测
import { describe, expect, it } from "vitest";
import {
  bumpVersion,
  diffPlans,
  emptyPlan,
  extractPlanFromText,
  initialPlan,
  isPlanSettled,
  normalizePlan,
  planDiffToLog,
  planToSummary,
  validateCompletionPlan,
  PLAN_PROTOCOL_PROMPT,
} from "../src/stores/planEvolution";

describe("planEvolution · 类型与初始计划", () => {
  it("initialPlan 用验收标准逐条建步骤，第一步自动 doing", () => {
    const p = initialPlan("ts_abc", ["编译 0 error", "启动 exe", "3 秒不崩"]);
    expect(p.taskSpecId).toBe("ts_abc");
    expect(p.version).toBe(1);
    expect(p.steps).toHaveLength(3);
    expect(p.steps[0].status).toBe("doing");
    expect(p.steps[1].status).toBe("pending");
    expect(p.steps[0].id).toBe("s1");
  });

  it("initialPlan 空验收也保底一步（避免空循环）", () => {
    const p = initialPlan(null, []);
    expect(p.steps).toHaveLength(1);
    expect(p.steps[0].title).toBe("起草方案");
    expect(p.steps[0].status).toBe("doing");
  });

  it("emptyPlan 占位一步 doing", () => {
    const p = emptyPlan();
    expect(p.taskSpecId).toBeNull();
    expect(p.steps).toHaveLength(1);
    expect(p.steps[0].status).toBe("doing");
  });
});

describe("planEvolution · normalizePlan", () => {
  it("字符串数组 steps → id 自动补 sN + 全 pending", () => {
    const p = normalizePlan({ steps: ["读取源码", "定位报错"] }, "ts_x");
    expect(p).not.toBeNull();
    expect(p!.steps[0]).toEqual({ id: "s1", title: "读取源码", status: "pending" });
    expect(p!.steps[1].id).toBe("s2");
  });

  it("非法 status 落到 pending；空 title 项丢弃", () => {
    const p = normalizePlan(
      {
        steps: [
          { id: "a", title: "ok", status: "unknown" },
          { id: "b", title: "  ", status: "doing" },
          { id: "c", title: "again", status: "done" },
        ],
      },
      null,
    );
    expect(p!.steps.map((s) => s.id)).toEqual(["a", "c"]);
    expect(p!.steps[0].status).toBe("pending");
    expect(p!.steps[1].status).toBe("done");
  });

  it("顶层直接是数组也吃", () => {
    const p = normalizePlan([{ title: "step-1", status: "doing" }], null);
    expect(p!.steps[0].title).toBe("step-1");
    expect(p!.steps[0].status).toBe("doing");
  });

  it("完全无效输入返回 null", () => {
    expect(normalizePlan(null, null)).toBeNull();
    expect(normalizePlan("nope", null)).toBeNull();
    expect(normalizePlan({ steps: [] }, null)).toBeNull();
    expect(normalizePlan({ steps: [{ title: "" }] }, null)).toBeNull();
  });

  it("title 与 note 有截断上限（防模型灌爆日志）", () => {
    const long = "x".repeat(500);
    const p = normalizePlan({ steps: [{ id: "s", title: long, note: long, status: "doing" }] }, null);
    expect(p!.steps[0].title.length).toBeLessThanOrEqual(200);
    expect(p!.steps[0].note!.length).toBeLessThanOrEqual(240);
  });
});

describe("planEvolution · bumpVersion 单调递增", () => {
  it("模型忘记 +1 时代劳", () => {
    const prev = { version: 3, taskSpecId: null, steps: [{ id: "s1", title: "a", status: "pending" as const }] };
    const incoming = { ...prev, version: 2 };
    expect(bumpVersion(prev, incoming).version).toBe(4);
  });

  it("模型主动跳号（> prev+1）时保留原值", () => {
    const prev = { version: 1, taskSpecId: null, steps: [] };
    const incoming = { ...prev, version: 9 };
    expect(bumpVersion(prev, incoming).version).toBe(9);
  });

  it("首轮 previous=null 时用 incoming 的 version", () => {
    const incoming = { version: 1, taskSpecId: null, steps: [] };
    expect(bumpVersion(null, incoming).version).toBe(1);
  });
});

describe("planEvolution · diffPlans", () => {
  const base = {
    version: 1,
    taskSpecId: "ts_x",
    steps: [
      { id: "s1", title: "读取", status: "doing" as const },
      { id: "s2", title: "定位", status: "pending" as const },
    ],
  };

  it("oldPlan=null → 全部 added", () => {
    const d = diffPlans(null, base);
    expect(d.added).toHaveLength(2);
    expect(d.changed).toHaveLength(0);
    expect(d.removed).toHaveLength(0);
    expect(d.empty).toBe(false);
  });

  it("status 变 → changed；id 增删 → added/removed", () => {
    const next = {
      ...base,
      version: 2,
      steps: [
        { id: "s1", title: "读取", status: "done" as const },
        { id: "s3", title: "补丁", status: "doing" as const },
      ],
    };
    const d = diffPlans(base, next);
    expect(d.changed).toEqual([{ id: "s1", from: "doing", to: "done", title: undefined }]);
    expect(d.added.map((s) => s.id)).toEqual(["s3"]);
    expect(d.removed.map((s) => s.id)).toEqual(["s2"]);
    expect(d.empty).toBe(false);
  });

  it("完全一致 → empty=true（上层不推流）", () => {
    const d = diffPlans(base, { ...base });
    expect(d.empty).toBe(true);
  });

  it("title 变也进 changed 且带上新 title", () => {
    const next = { ...base, steps: [{ ...base.steps[0], title: "读取 v2" }, base.steps[1]] };
    const d = diffPlans(base, next);
    expect(d.changed[0]).toMatchObject({ id: "s1", title: "读取 v2" });
  });
});

describe("planEvolution · extractPlanFromText", () => {
  it("识别 ```plan 围栏的严格 JSON", () => {
    const text = [
      "```plan",
      '{"version":2,"reason":"补 include","steps":[{"id":"s1","title":"读源码","status":"done"}]}',
      "```",
      "```cpp",
      "int main(){}",
      "```",
    ].join("\n");
    const p = extractPlanFromText(text, "ts_x");
    expect(p).not.toBeNull();
    expect(p!.version).toBe(2);
    expect(p!.reason).toBe("补 include");
    expect(p!.steps[0].status).toBe("done");
  });

  it("多围栏共存 → 取最后一个有效 plan", () => {
    const text = [
      "```plan",
      '{"steps":[{"id":"s1","title":"a","status":"doing"}]}',
      "```",
      "中间说了两句",
      "```plan",
      '{"version":3,"steps":[{"id":"s1","title":"a","status":"done"}]}',
      "```",
    ].join("\n");
    const p = extractPlanFromText(text, null);
    expect(p!.version).toBe(3);
    expect(p!.steps[0].status).toBe("done");
  });

  it("尾随逗号 + // 注释走宽松兜底", () => {
    const text = [
      "```plan",
      "{ // 计划",
      '  "steps": [',
      '    {"id":"s1","title":"读取","status":"doing"},',
      "  ],",
      "}",
      "```",
    ].join("\n");
    const p = extractPlanFromText(text, null);
    expect(p!.steps[0].title).toBe("读取");
  });

  it("cpp / python / tool 围栏不误吞", () => {
    const text = "```cpp\nint x=1;\n```\n```tool\n{\"tool\":\"read_file\"}\n```";
    expect(extractPlanFromText(text, null)).toBeNull();
  });

  it("无 plan 围栏 → null", () => {
    expect(extractPlanFromText("纯文本没有围栏", null)).toBeNull();
  });

  it("非法 JSON 且宽松兜底也解析不了 → 返回 null", () => {
    const text = "```plan\n{not-json:\n```";
    expect(extractPlanFromText(text, null)).toBeNull();
  });
});

describe("planEvolution · 渲染", () => {
  it("planDiffToLog 首行带版本头 + reason", () => {
    const p1 = initialPlan("ts_x", ["a", "b"]);
    const p2 = { ...p1, version: 2, reason: "第一步完成", steps: [{ ...p1.steps[0], status: "done" as const }, p1.steps[1]] };
    const lines = planDiffToLog(diffPlans(p1, p2), p2.reason);
    expect(lines[0]).toBe("🗺 Plan v1 → v2 · 第一步完成");
    expect(lines[1]).toMatch(/✅ \[s1\] doing → done/);
  });

  it("planDiffToLog 空 diff 不炸", () => {
    const p = initialPlan(null, ["x"]);
    const lines = planDiffToLog(diffPlans(p, p));
    expect(lines.length).toBeGreaterThanOrEqual(1);
  });

  it("planToSummary 输出 id:status 串", () => {
    const p = {
      version: 1,
      taskSpecId: null,
      steps: [
        { id: "s1", title: "a", status: "done" as const },
        { id: "s2", title: "b", status: "doing" as const },
      ],
    };
    expect(planToSummary(p)).toBe("s1:done s2:doing");
  });

  it("isPlanSettled：只有 done/skipped 才算结束（blocked 是未完成，不许放行）", () => {
    expect(isPlanSettled({ version: 1, taskSpecId: null, steps: [{ id: "s1", title: "a", status: "done" }, { id: "s2", title: "b", status: "skipped" }] })).toBe(true);
    expect(isPlanSettled({ version: 1, taskSpecId: null, steps: [{ id: "s1", title: "a", status: "doing" }] })).toBe(false);
    expect(isPlanSettled({ version: 1, taskSpecId: null, steps: [{ id: "s1", title: "a", status: "blocked" }] })).toBe(false);
  });
});

describe("planEvolution · PLAN_PROTOCOL_PROMPT", () => {
  it("包含围栏示例与允许的 status 值", () => {
    expect(PLAN_PROTOCOL_PROMPT).toContain("```plan");
    expect(PLAN_PROTOCOL_PROMPT).toContain("pending / doing / done / blocked / skipped");
    expect(PLAN_PROTOCOL_PROMPT).toContain("每轮必须遵守");
  });

  it("需求完成级：协议明示策划者定位 + 要求 goal/deliverable/acceptance/path", () => {
    expect(PLAN_PROTOCOL_PROMPT).toContain("策划者");
    expect(PLAN_PROTOCOL_PROMPT).toContain("goal");
    expect(PLAN_PROTOCOL_PROMPT).toContain("deliverable");
    expect(PLAN_PROTOCOL_PROMPT).toContain("acceptance");
    expect(PLAN_PROTOCOL_PROMPT).toContain("path");
  });
});

describe("planEvolution · 需求完成级（从执行者→策划者）", () => {
  it("normalizePlan 解析 goal/deliverable/acceptance/path/constraints", () => {
    const p = normalizePlan(
      {
        version: 1,
        reason: "这个需求怎么完成",
        goal: "产出可运行 EXE",
        deliverable: "app.exe",
        acceptance: [{ text: "编译通过", met: true }, "产物存在"],
        path: [{ step: "写入口", how: "write_file", verify: "编译通过" }],
        constraints: ["需离屏构建"],
        steps: [{ id: "s1", title: "写入口", status: "done" }],
      },
      null,
    );
    expect(p).not.toBeNull();
    expect(p!.goal).toBe("产出可运行 EXE");
    expect(p!.deliverable).toBe("app.exe");
    expect(p!.acceptance).toHaveLength(2);
    expect(p!.acceptance![0]).toMatchObject({ text: "编译通过", met: true });
    expect(p!.acceptance![1]).toMatchObject({ text: "产物存在" });
    expect(p!.path).toHaveLength(1);
    expect(p!.path![0]).toMatchObject({ step: "写入口", how: "write_file", verify: "编译通过" });
    expect(p!.constraints).toEqual(["需离屏构建"]);
  });

  it("normalizePlan 缺省不报错（旧式 steps-only plan 仍可用，新字段为 undefined）", () => {
    const p = normalizePlan({ steps: ["读取源码"] }, null);
    expect(p).not.toBeNull();
    expect(p!.goal).toBeUndefined();
    expect(p!.acceptance).toBeUndefined();
    expect(p!.path).toBeUndefined();
  });

  it("validateCompletionPlan：null / 缺项 / 齐全 三态", () => {
    expect(validateCompletionPlan(null)).toMatchObject({ ok: false });
    const partial = normalizePlan({ steps: ["x"] }, null);
    const v1 = validateCompletionPlan(partial);
    expect(v1.ok).toBe(false);
    expect(v1.missing).toContain("goal（目标）");
    expect(v1.missing).toContain("acceptance（验收标准，≥1 条）");
    const full = normalizePlan(
      {
        goal: "g",
        deliverable: "d",
        acceptance: ["a1"],
        path: [{ step: "p1" }],
        steps: [{ id: "s1", title: "x", status: "done" }],
      },
      null,
    );
    expect(validateCompletionPlan(full).ok).toBe(true);
  });
});
