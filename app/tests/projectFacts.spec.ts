// 项目记忆治理：TTL / 冲突消解 / 旧数据兼容（纯函数）。
import { describe, expect, it } from "vitest";
import {
  auditProjectFacts,
  governProjectFacts,
  isProjectFactStale,
  projectFactsConflict,
} from "../src/utils/projectFacts";

const DAY = 86_400_000;
const now = 1_800_000_000_000;

describe("项目事实 TTL", () => {
  it("过期的澄清（>30 天）不再复用", () => {
    const raw = { clarify: "写个贪吃蛇", clarify_at: String(now - 31 * DAY) };
    expect(isProjectFactStale(raw, "clarify", now)).toBe(true);
    const audit = auditProjectFacts(raw, now);
    expect(audit.facts.clarify).toBeUndefined();
    expect(audit.stale).toContain("clarify");
  });

  it("未过期的澄清照常保留", () => {
    const raw = { clarify: "写个贪吃蛇", clarify_at: String(now - 10 * DAY) };
    expect(governProjectFacts(raw, now).clarify).toBe("写个贪吃蛇");
  });

  it("旧数据没有时间戳 → 视为新鲜，绝不误删", () => {
    const raw = { clarify: "写个贪吃蛇", ui: "控制台" };
    const facts = governProjectFacts(raw, now);
    expect(facts.clarify).toBe("写个贪吃蛇");
    expect(facts.ui).toBe("控制台");
  });

  it("没有 TTL 的字段永远保留", () => {
    const raw = { note: "只允许改 src 目录" };
    expect(governProjectFacts(raw, now).note).toBe("只允许改 src 目录");
  });
});

describe("项目事实冲突消解", () => {
  it("cpp 技术栈 + 网页大屏交付形态 = 冲突", () => {
    expect(projectFactsConflict({ stack: "cpp", ui: "网页大屏" })).toBe(true);
    const audit = auditProjectFacts({ stack: "cpp", ui: "网页大屏" }, now);
    // 交付形态是用户亲口选的，优先保留；冲突的技术栈丢弃
    expect(audit.facts.stack).toBeUndefined();
    expect(audit.facts.ui).toBe("网页大屏");
    expect(audit.conflicts).toContain("stack");
  });

  it("html 技术栈 + 控制台交付形态同样冲突", () => {
    const audit = auditProjectFacts({ stack: "html", ui: "控制台" }, now);
    expect(audit.facts.stack).toBeUndefined();
    expect(audit.facts.ui).toBe("控制台");
  });

  it("一致的事实不误伤", () => {
    const raw = { stack: "cpp", ui: "控制台", clarify: "写个贪吃蛇" };
    const audit = auditProjectFacts(raw, now);
    expect(audit.facts.stack).toBe("cpp");
    expect(audit.facts.ui).toBe("控制台");
    expect(audit.conflicts).toEqual([]);
  });
});

describe("治理输出", () => {
  it("不把内部时间戳字段暴露给 Prompt / 复用逻辑", () => {
    const facts = governProjectFacts({ clarify: "x", clarify_at: String(now) }, now);
    expect(Object.keys(facts)).toEqual(["clarify"]);
  });

  it("空输入返回空对象", () => {
    expect(governProjectFacts(null, now)).toEqual({});
    expect(governProjectFacts({}, now)).toEqual({});
  });
});
