// skillRoute.json 路由表 + 全文本 @ 标签识别的单测
import { describe, expect, it } from "vitest";
import {
  matchSkillRoute,
  taggedSkills,
  parseAtTags,
  SKILL_ROUTE_RULES,
  normalizeSkillId,
} from "../src/utils/skillRoute";
import { planMount, parseAllTags, parseLeadingTags } from "../src/utils/skillMount";

const INSTALLED = [
  "dev-expert-pro",
  "uizze-ui",
  "ext__grilling",
  "ext__tdd",
  "ext__verification-loop",
  "ext__cpp-coding-standards",
  "ext__codebase-design",
  "ext__domain-modeling",
];

describe("skillRoute 配置表", () => {
  it("所有规则的 id / mode / triggers 合法且 id 唯一", () => {
    const ids = new Set<string>();
    for (const r of SKILL_ROUTE_RULES) {
      expect(r.id.trim()).toBeTruthy();
      expect(["prompt-mount", "select"]).toContain(r.mode);
      expect(ids.has(r.id)).toBe(false);
      ids.add(r.id);
      const words = [...(r.triggers.strong ?? []), ...(r.triggers.weak ?? [])];
      expect(words.length, `${r.id} 没有触发词`).toBeGreaterThan(0);
    }
    // 现有两个技能包必须都在表里（用���哪怕不打 @ 也能命中）
    expect(ids.has("uizze-ui")).toBe(true);
    expect(ids.has("dev-expert-pro")).toBe(true);
  });

  it("ext__ 前缀归一化", () => {
    expect(normalizeSkillId("ext__grilling")).toBe("grilling");
    expect(normalizeSkillId("uizze-ui")).toBe("uizze-ui");
  });
});

describe("matchSkillRoute", () => {
  it("『去AI味优化主页』命中 uizze-ui（用户没打 @）", () => {
    const m = matchSkillRoute("帮我去AI味优化一下这个主页，现在看着太塑料了", INSTALLED);
    expect(m?.id).toBe("uizze-ui");
    expect(m?.mode).toBe("prompt-mount");
  });

  it("『帮我拷问这个方案』命中 grilling（外部技能走 select）", () => {
    const m = matchSkillRoute("帮我拷问一下这个架构方案，找漏洞", INSTALLED);
    expect(m?.id).toBe("grilling");
    expect(m?.mode).toBe("select");
  });

  it("没安装的技能不会被命中（防幻觉入口）", () => {
    const m = matchSkillRoute("帮我拷问一下这个架构方案", ["uizze-ui", "dev-expert-pro"]);
    // grilling 没装 → 绝不能返回 grilling；退回到真实装了的 dev-expert-pro（弱词「架构」）
    expect(m?.id).not.toBe("grilling");
    expect(m?.id).toBe("dev-expert-pro");
  });

  it("negative 词能把误命中打掉", () => {
    // 「算法」在 uizze-ui 的 negative 里；单靠弱词「页面」不该被 UI 抢走
    const m = matchSkillRoute("帮我写个算法讲解页面", INSTALLED);
    expect(m?.id).not.toBe("uizze-ui");
  });

  it("空输入 / 空安装列表安全返回 null", () => {
    expect(matchSkillRoute("", INSTALLED)).toBeNull();
    expect(matchSkillRoute("帮我拷问方案", [])).toBeNull();
  });

  it("英文触发词按词边界，不会把 tddx 当成 tdd", () => {
    expect(matchSkillRoute("用 tddx 工具", INSTALLED)).toBeNull();
    expect(matchSkillRoute("用 tdd 写这个功能", INSTALLED)?.id).toBe("tdd");
  });
});

describe("全文本 @ 标签", () => {
  it("句中 @ 也能提取（改前只认开头）", () => {
    expect(parseAtTags("帮我 @Coder 写个登录页")).toEqual(["Coder"]);
    expect(parseAtTags("这个方案你 @grilling 一下")).toEqual(["grilling"]);
  });

  it("多个 @ 与中英文混写都能取到", () => {
    expect(parseAtTags("@Architect 和 @QA 一起看，另外 @harmonyos 也要")).toEqual(["Architect", "QA", "harmonyos"]);
  });

  it("planMount 用全文扫描：句中 @架构师 生效", () => {
    expect(planMount("麻烦你 @架构师 出一版分层设计")).toEqual({ role: "architect", topics: [] });
  });

  it("未知 @ 仍被白名单挡掉（不能把员工名当技能）", () => {
    expect(planMount("把文件发到 @张三 邮箱")).toEqual({ role: null, topics: [] });
    expect(parseAllTags("把文件发到 @张三 邮箱")).toEqual(["张三"]);
  });

  it("parseLeadingTags 保留旧的“仅开头”语义（兼容调用方）", () => {
    expect(parseLeadingTags("@Coder 写个页面")).toEqual(["Coder"]);
    expect(parseLeadingTags("帮我 @Coder 写个页面")).toEqual([]);
  });

  it("taggedSkills 只认已安装技能", () => {
    expect(taggedSkills("帮我 @grilling 一下，再 @uizze-ui 看看", INSTALLED)).toEqual(["ext__grilling", "uizze-ui"]);
    expect(taggedSkills("帮我 @张三 一下", INSTALLED)).toEqual([]);
  });
});
