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
import { pickSkill } from "../src/stores/skillAgent";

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
