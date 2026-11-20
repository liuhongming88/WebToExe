// 澄清答案契约化 + 澄清体验治理（最弱维度 / 反馈校准）。
import { describe, expect, it } from "vitest";
import {
  clarifyContract,
  weakestClarifyDimension,
  clarifyStatsFromEvents,
  recommendedClarifyThreshold,
  CLARIFY_EVENT,
} from "../src/utils/clarifyMemory";

describe("澄清答案 → IntentContract", () => {
  it("控制台答案：语言/形态/验收项一次落全，且无残留歧义", () => {
    const c = clarifyContract("用 C++ 写个控制台程序，需求：写个贪吃蛇");
    expect(c.source).toBe("clarify");
    expect(c.language).toBe("cpp");
    expect(c.uiType).toBe("console");
    expect(c.deliverable).toBe("console");
    expect(c.hardRequirements.join("|")).toContain("撞墙或撞自身后结束");
    expect(c.acceptanceChecks.map((x) => x.kind)).toContain("compile_ok");
    expect(c.constraints).toContain("技术栈：C++");
    expect(c.constraints).toContain("交付形态：控制台程序");
    expect(c.ambiguities).toEqual([]);
  });

  it("网页大屏答案：不要求编译，点名词进契约", () => {
    const c = clarifyContract("用 HTML 写个网页大屏，需求：做销售看板");
    expect(c.language).toBe("html");
    expect(c.uiType).toBe("web");
    expect(c.deliverable).toBe("web");
    expect(c.acceptanceChecks.some((x) => x.kind === "compile_ok")).toBe(false);
    expect(c.namedWords).toContain("看板");
  });

  it("自由文本抽不出形态：如实记歧义，不硬猜", () => {
    const c = clarifyContract("随便，你先看着办");
    expect(c.uiType).toBe("");
    expect(c.ambiguities).toContain("技术栈未确定");
    expect(c.ambiguities).toContain("交付形态未确定");
  });

  it("外部已有上下文时，只在缺的维度记歧义", () => {
    const c = clarifyContract("随便", undefined, { language: "html", uiType: "web" });
    expect(c.language).toBe("html");
    expect(c.uiType).toBe("web");
    expect(c.ambiguities).toEqual([]);
  });
});

describe("只问最弱维度", () => {
  it("取分维置信度最低者，平手优先交付形态", () => {
    expect(weakestClarifyDimension({ language_conf: 95, domain_conf: 85, ui_type_conf: 40 })?.dim).toBe("ui");
    expect(weakestClarifyDimension({ language_conf: 40, domain_conf: 85, ui_type_conf: 90 })?.dim).toBe("language");
    expect(weakestClarifyDimension({ language_conf: 40, domain_conf: 40, ui_type_conf: 40 })?.dim).toBe("ui");
  });

  it("没有分维数据时返回 null，不瞎指一个维度", () => {
    expect(weakestClarifyDimension(null)).toBeNull();
  });
});

describe("澄清反馈校准阈值", () => {
  const ev = (text: string, project?: string) => ({
    kind: "decision",
    text,
    project,
  });

  it("取消率高 → 少问一点（阈值下调）", () => {
    const stats = clarifyStatsFromEvents([
      ev(`${CLARIFY_EVENT.ask}：1`),
      ev(`${CLARIFY_EVENT.ask}：2`),
      ev(`${CLARIFY_EVENT.ask}：3`),
      ev(`${CLARIFY_EVENT.ask}：4`),
      ev(`${CLARIFY_EVENT.cancel}：用户放弃`),
      ev(`${CLARIFY_EVENT.cancel}：用户放弃`),
    ]);
    expect(stats.cancelled).toBe(2);
    expect(recommendedClarifyThreshold(stats)).toBe(65);
  });

  it("回答率高 → 多问一点（阈值上调，封顶 80）", () => {
    const stats = clarifyStatsFromEvents([
      ev(`${CLARIFY_EVENT.ask}：1`),
      ev(`${CLARIFY_EVENT.ask}：2`),
      ev(`${CLARIFY_EVENT.ask}：3`),
      ev(`${CLARIFY_EVENT.answer}：用 C++`),
      ev(`${CLARIFY_EVENT.answer}：用 HTML`),
      ev(`${CLARIFY_EVENT.answer}：用 Python`),
    ]);
    expect(stats.answerRate).toBe(1);
    // 3 次问、3 次答：达到最小样本量，阈值 +5
    expect(recommendedClarifyThreshold(stats)).toBe(75);
  });

  it("样本不足时维持默认 70，绝不拿一两次点击改行为", () => {
    const stats = clarifyStatsFromEvents([ev(`${CLARIFY_EVENT.ask}：1`), ev(`${CLARIFY_EVENT.answer}：x`)]);
    expect(recommendedClarifyThreshold(stats)).toBe(70);
  });

  it("按项目过滤，别的项目的问答不参与本项目校准", () => {
    const stats = clarifyStatsFromEvents(
      [
        ev(`${CLARIFY_EVENT.ask}：A`, "D:/proj/a"),
        ev(`${CLARIFY_EVENT.answer}：x`, "D:/proj/b"),
      ],
      "D:/proj/a",
    );
    expect(stats.asked).toBe(1);
    expect(stats.answered).toBe(0);
  });
});
