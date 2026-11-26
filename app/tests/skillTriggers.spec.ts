// V8.3 融入①：description "Use when…" 触发句 → 技能路由/匹配
import { describe, expect, it } from "vitest";
import {
  parseUseWhenTriggers,
  triggerScore,
  buildTriggerIndex,
  isReviewedArtifact,
  collectReviewedArtifacts,
  reviewedReuseScore,
} from "../src/utils/skillTriggers";
import {
  pickSkill,
  selectSkillWithModel,
  type SkillCandidate,
  type SkillChatMessage,
} from "../src/stores/skillAgent";

describe("skillTriggers · Use when 触发句解析", () => {
  it("英文标准 SKILL.md：拆出可枚举触发条件并去引导词", () => {
    const desc =
      "Test-driven development. Use when the user wants to build features or fix bugs test-first, mentions 'red-green-refactor', or wants integration tests.";
    const t = parseUseWhenTriggers(desc);
    expect(t.length).toBeGreaterThanOrEqual(3);
    expect(t.join(" ")).toContain("build features");
    expect(t.join(" ")).toContain("red-green-refactor");
    expect(t.join(" ")).not.toContain("the user");
    expect(t.join(" ")).not.toContain("wants to");
  });

  it("英文单句末尾句号不参与匹配，避免相关技能被漏选", () => {
    const t = parseUseWhenTriggers("Use when the user needs customer churn analysis.");
    expect(t).toContain("customer churn analysis");
    expect(triggerScore("customer churn analysis", t)).toBeGreaterThan(0);
  });

  it("中文触发句：当用户 … 时使用", () => {
    const t = parseUseWhenTriggers("调试技能。当用户报告程序崩溃、报错或性能变慢时使用。");
    expect(t.join(" ")).toMatch(/崩溃|报错|性能变慢/);
  });

  it("适用于/用于 写法与噪声过滤", () => {
    const t = parseUseWhenTriggers("适用于：数据大屏 / 可视化看板；用于实时监控场景。");
    expect(t.join(" ")).toContain("数据大屏");
    expect(t.every((x) => x.length >= 2)).toBe(true);
  });

  it("无触发结构时返回空，不误把整篇介绍当触发词", () => {
    expect(parseUseWhenTriggers("Just a plain skill description with no trigger clause.")).toEqual([]);
    expect(parseUseWhenTriggers("")).toEqual([]);
  });

  it("triggerScore：命中具体长短语得分更高，且有上限", () => {
    const triggers = ["debug", "red-green-refactor", "integration tests"];
    expect(triggerScore("fix bugs test-first with red-green-refactor", triggers)).toBe(2);
    expect(triggerScore("完全不同的需求", triggers)).toBe(0);
    const many = Array.from({ length: 30 }, (_, i) => `word${i}`);
    expect(triggerScore(many.join(" "), many)).toBeLessThanOrEqual(8);
  });
});

describe("skillAgent.pickSkill · 外部技能 description 加分", () => {
  const available = ["cpp_console", "bigdata_dashboard", "ext__tdd"];
  const descriptions = {
    bigdata_dashboard: "",
    ext__tdd:
      "Test-driven development. Use when the user wants to build features test-first, mentions 'red-green-refactor', or wants integration tests.",
  };

  it("不传 descriptions 时行为完全兼容旧版（回落 cpp_console）", () => {
    expect(pickSkill("帮我调试一个 bug", available)?.name).toBe("cpp_console");
  });

  it("外部技能触发句命中时被路由到，而非回落控制台", () => {
    const pick = pickSkill("用 red-green-refactor 的方式测试驱动开发一个功能", available, descriptions);
    expect(pick?.name).toBe("ext__tdd");
    expect(pick?.reason).toMatch(/触发句命中/);
  });

  it("内置强特征（大屏）优先级高于外部触发句，不被抢跑", () => {
    const pick = pickSkill("做一个数据大屏可视化看板 red-green-refactor", available, descriptions);
    expect(pick?.name).toBe("bigdata_dashboard");
  });

  it("buildTriggerIndex 正确建立 name -> 触发句索引", () => {
    const idx = buildTriggerIndex(descriptions);
    expect(idx["ext__tdd"]).toBeTruthy();
    expect(idx["bigdata_dashboard"]).toBeUndefined();
  });
});

describe("skillAgent · 批次4 触发权限位 invocation", () => {
  it("manual 技能不参与自动匹配，除非显式点名", () => {
    const available = ["cpp_console", "ext__tdd"];
    const descriptions = {
      ext__tdd: "Test-driven development. Use when the user mentions red-green-refactor.",
    };
    // 不传 invocations：旧行为兼容（manual 未声明仍可路由）
    const legacy = pickSkill("用 red-green-refactor 做测试", available, descriptions);
    expect(legacy?.name).toBe("ext__tdd");

    // 声明 ext__tdd 为 manual：自动匹配被过滤，回落 cpp_console
    const gated = pickSkill("用 red-green-refactor 做测试", available, descriptions, undefined, {
      ext__tdd: "manual",
    });
    expect(gated?.name).toBe("cpp_console");

    // 用户显式点名 ext__tdd：manual 放行
    const explicit = pickSkill("用 red-green-refactor 做测试", available, descriptions, undefined, {
      ext__tdd: "manual",
    }, "ext__tdd");
    expect(explicit?.name).toBe("ext__tdd");
  });

  it("selectSkillWithModel 的 manual 候选不进模型目录", async () => {
    const candidates: SkillCandidate[] = [
      { name: "cpp_console", invocation: "both" },
      { name: "ext__tdd", invocation: "manual" },
    ];
    const chat = async (_m: SkillChatMessage[], _t: number) =>
      JSON.stringify({ skill: "ext__tdd", confidence: 0.9, reason: "测试" });
    const decision = await selectSkillWithModel(
      "做测试驱动开发",
      candidates,
      { name: "cpp_console", reason: "兜底", score: 35 },
      chat,
    );
    // manual 被过滤，模型即便选 ext__tdd 也因不在目录而拒绝，回落规则
    expect(decision.source).toBe("rule");
    expect(decision.pick?.name).toBe("cpp_console");
  });
});

describe("思想①· retrieval-before-generation：复用已审核产物优先", () => {
  it("isReviewedArtifact 只认成功闭环沉淀的「自动·」组合技能", () => {
    expect(isReviewedArtifact("自动·数据大屏看板")).toBe(true);
    expect(isReviewedArtifact("auto-dashboard")).toBe(true);
    expect(isReviewedArtifact("ext__tdd")).toBe(false);
    expect(isReviewedArtifact("bigdata_dashboard")).toBe(false);
  });

  it("collectReviewedArtifacts 从 available 里收集已审核池，wins 缺省为 1", () => {
    const pool = collectReviewedArtifacts(
      ["cpp_console", "自动·数据大屏看板", "auto-export"],
      { "自动·数据大屏看板": "Use when 用户要数据大屏看板" },
      { "自动·数据大屏看板": 8 },
    );
    expect(pool.map((p) => p.name)).toEqual(["自动·数据大屏看板", "auto-export"]);
    expect(pool[0].wins).toBe(8);
    expect(pool[1].wins).toBe(1);
  });

  it("reviewedReuseScore：命中已审核产物返回复用理由，未达门槛返回 null", () => {
    const pool = collectReviewedArtifacts(["自动·数据大屏看板"]);
    const hit = reviewedReuseScore("做一个数据大屏看板给我", pool);
    expect(hit).toBeTruthy();
    expect(hit!.name).toBe("自动·数据大屏看板");
    expect(hit!.reason).toMatch(/复用已审核/);
    expect(reviewedReuseScore("修一个 C++ 内存泄漏", pool)).toBeNull();
  });

  it("pickSkill：内置强特征未命中时复用已审核产物，而非回落 cpp_console", () => {
    const available = ["cpp_console", "自动·客户流失预测模型"];
    const pick = pickSkill("帮我做一个客户流失预测模型", available);
    expect(pick?.name).toBe("自动·客户流失预测模型");
    expect(pick?.reason).toMatch(/复用已审核/);
  });

  it("pickSkill：内置强特征命中时不被已审核产物抢跑（大屏硬锁）", () => {
    const available = ["bigdata_dashboard", "自动·客户流失预测模型"];
    const pick = pickSkill("做一个数据大屏可视化看板，顺便预测客户流失", available);
    expect(pick?.name).toBe("bigdata_dashboard");
  });

  it("pickSkill：无可复用产物时行为与旧版一致（回落 cpp_console）", () => {
    const pick = pickSkill("随便做点什么", ["cpp_console", "ext__tdd"], {
      ext__tdd: "Use when build features test-first",
    });
    expect(pick?.name).toBe("cpp_console");
  });
});

describe("G11 · 模型技能路由 / 置信度 / 规则兜底", () => {
  const candidates: SkillCandidate[] = [
    { name: "cpp_console", title: "C++ 控制台", language: "cpp" },
    { name: "mobile_web", title: "H5 网页", language: "html" },
    {
      name: "ext__data",
      title: "数据分析",
      language: "python",
      description: "Use when the user needs customer churn analysis or tabular forecasting.",
    },
  ];
  const weakFallback = {
    name: "cpp_console",
    reason: "未命中专项特征",
    score: 0,
  };

  it("高置信度选择真实候选：采用模型并给出可解释结论", async () => {
    let userPrompt = "";
    let tokenBudget = 0;
    const decision = await selectSkillWithModel(
      "分析客户流失并预测下月风险",
      candidates,
      weakFallback,
      async (messages: SkillChatMessage[], maxTokens: number) => {
        userPrompt = messages[1].content;
        tokenBudget = maxTokens;
        return JSON.stringify({
          skill: "ext__data",
          confidence: 0.93,
          reason: "主要交付物是客户流失分析",
        });
      },
    );
    expect(decision.source).toBe("model");
    expect(decision.pick?.name).toBe("ext__data");
    expect(decision.confidence).toBe(0.93);
    expect(decision.needsClarify).toBe(false);
    expect(userPrompt).toContain("ext__data");
    expect(userPrompt).toContain("customer churn");
    expect(tokenBudget).toBe(420);
  });

  it("低置信度 + 弱规则：不擅自挂载，返回一个澄清问题", async () => {
    const decision = await selectSkillWithModel(
      "帮我做个业务工具",
      candidates,
      weakFallback,
      async () => '{"skill":"mobile_web","confidence":0.42,"clarify_question":"你要网页还是桌面程序？"}',
      { fallbackConfidence: 0.35 },
    );
    expect(decision.needsClarify).toBe(true);
    expect(decision.confidence).toBe(0.42);
    expect(decision.clarifyQuestion).toBe("你要网页还是桌面程序？");
  });

  it("低置信度 + 强规则：保留规则结果，不多问用户", async () => {
    const strongFallback = { name: "mobile_web", reason: "明确网页交付", score: 8 };
    const decision = await selectSkillWithModel(
      "做一个公司官网",
      candidates,
      strongFallback,
      async () => '{"skill":"ext__data","confidence":0.51}',
      { fallbackConfidence: 0.86 },
    );
    expect(decision.source).toBe("rule");
    expect(decision.pick?.name).toBe("mobile_web");
    expect(decision.needsClarify).toBe(false);
    expect(decision.notice).toContain("51%");
  });

  it("支持 JSON 围栏与百分比置信度", async () => {
    const decision = await selectSkillWithModel(
      "做一个移动端页面",
      candidates,
      weakFallback,
      async () => '```json\n{"skill":"mobile_web","confidence":"88%","reason":"明确网页"}\n```',
    );
    expect(decision.source).toBe("model");
    expect(decision.pick?.name).toBe("mobile_web");
    expect(decision.confidence).toBe(0.88);
  });

  it("模型编造技能名：拒绝越界并回退规则", async () => {
    const decision = await selectSkillWithModel(
      "写个程序",
      candidates,
      weakFallback,
      async () => '{"skill":"not_installed","confidence":0.99}',
    );
    expect(decision.source).toBe("rule");
    expect(decision.pick?.name).toBe("cpp_console");
    expect(decision.notice).toContain("不存在");
  });

  it("非 JSON 与网关异常：都回退规则，不阻塞主流水线", async () => {
    const malformed = await selectSkillWithModel(
      "写个程序",
      candidates,
      weakFallback,
      async () => "我建议使用网页技能",
    );
    expect(malformed.source).toBe("rule");
    expect(malformed.needsClarify).toBe(false);

    const offline = await selectSkillWithModel(
      "写个程序",
      candidates,
      weakFallback,
      async () => {
        throw new Error("offline");
      },
    );
    expect(offline.source).toBe("rule");
    expect(offline.pick?.name).toBe("cpp_console");
    expect(offline.notice).toContain("offline");
  });

  it("模型失败且没有任何规则候选：诚实请求澄清，不静默选技能", async () => {
    const decision = await selectSkillWithModel(
      "做个工具",
      candidates,
      null,
      async () => "invalid",
    );
    expect(decision.pick).toBeNull();
    expect(decision.needsClarify).toBe(true);
    expect(decision.clarifyQuestion).toContain("技术栈");
  });

  it("候选超过 32 个：相关触发技能与规则兜底仍进入模型目录", async () => {
    const many: SkillCandidate[] = Array.from({ length: 40 }, (_, i) => ({
      name: `ext__${i}`,
      description: i === 39 ? "Use when the user needs customer churn analysis." : "通用技能",
    }));
    many.push(...candidates);
    let userPrompt = "";
    const decision = await selectSkillWithModel(
      "customer churn analysis",
      many,
      weakFallback,
      async (messages) => {
        userPrompt = messages[1].content;
        return '{"skill":"ext__39","confidence":0.9}';
      },
    );
    expect(userPrompt).toContain("ext__39");
    expect(userPrompt).toContain("cpp_console");
    expect(decision.pick?.name).toBe("ext__39");
  });
});
