// 首轮网页协议预算：确保「协议 + 任务规格 + 技能硬约束」能整条塞进网页输入框，
// 不再被 Rust 的 3000 字阈值拆成 Part 1/4 ~ 4/4。
import { describe, expect, it } from "vitest";
import {
  extractHardRules,
  fitProtocolBudget,
  exceedsSingleMessage,
  WEB_SINGLE_MSG_BUDGET,
} from "../src/utils/webProtocolBudget";

const CORE = "【身份】单文件 H5 专家\n【铁律】只输出代码\n【用户需求】做一个倒计时";
const SPEC = "【任务规格】\n- 验收：倒计时可暂停\n- 边界：输入 0 不崩溃";
const SKILL = [
  "【UI 技能正文】",
  "界面基调选择马卡龙配色，圆角 16px，阴影柔和，字号层级清晰。",
  "✅ 必须单文件 index.html，禁止外部依赖。",
  "✅ 触屏优先：可点元素必须 ≥ 44px。",
  "⚠️ 图标必须用资源 ID 1 注入，否则任务栏无图标。",
  "✅ 触屏优先：可点元素必须 ≥ 44px。",
  "这是一段没有硬约束的描述性文字，讲的是设计理念与美学取向。",
].join("\n");

describe("webProtocolBudget", () => {
  it("预算内保留任务规格，并插在需求之前", () => {
    const out = fitProtocolBudget(CORE, SPEC, 500);
    expect(out).toContain("【任务规格】");
    expect(out.indexOf("【任务规格】")).toBeLessThan(out.indexOf("【用户需求】"));
  });

  it("任务规格放不下时退回不含规格的最小内核", () => {
    const out = fitProtocolBudget(CORE, SPEC, CORE.length + 5);
    expect(out).toBe(CORE);
    expect(out).not.toContain("【任务规格】");
  });

  it("没有【用户需求】锚点时不做插入", () => {
    expect(fitProtocolBudget("无锚点协议", SPEC, 9999)).toBe("无锚点协议");
  });

  it("超预算判定使用同一阈值", () => {
    expect(exceedsSingleMessage("x".repeat(WEB_SINGLE_MSG_BUDGET))).toBe(false);
    expect(exceedsSingleMessage("x".repeat(WEB_SINGLE_MSG_BUDGET + 1))).toBe(true);
  });
});

describe("extractHardRules", () => {
  it("只保留硬约束行，描述性正文丢掉", () => {
    const out = extractHardRules(SKILL);
    expect(out).toContain("必须单文件");
    expect(out).toContain("资源 ID 1");
    expect(out).not.toContain("界面基调选择马卡龙配色");
    expect(out).not.toContain("设计理念");
  });

  it("同一句约束只出现一次", () => {
    const out = extractHardRules(SKILL);
    expect(out.split("可点元素必须 ≥ 44px").length - 1).toBe(1);
  });

  it("已在正文里的约束不重复塞", () => {
    const out = extractHardRules(SKILL, "✅ 必须单文件 index.html，禁止外部依赖。");
    expect(out).not.toContain("必须单文件");
    expect(out).toContain("资源 ID 1");
  });

  it("空块返回空串（不产生空标题）", () => {
    expect(extractHardRules("")).toBe("");
    expect(extractHardRules("只有一段普通说明，没有任何祈使句。")).toBe("");
  });
});

describe("fitProtocolBudget + 硬约束", () => {
  it("硬约束能塞进预算时插在需求之前", () => {
    const rules = extractHardRules(SKILL);
    const out = fitProtocolBudget(CORE, "", 900, rules);
    expect(out).toContain("【技能硬约束 · 必须遵守】");
    expect(out.indexOf("【技能硬约束")).toBeLessThan(out.indexOf("【用户需求】"));
  });

  it("预算不足时按行截断，绝不超预算", () => {
    const rules = extractHardRules(SKILL);
    const budget = CORE.length + 120;
    const out = fitProtocolBudget(CORE, "", budget, rules);
    expect(out.length).toBeLessThanOrEqual(budget);
    expect(out).toContain("【用户需求】");
  });

  // 真机 06:38 回归：14354 字协议被压成 317 字，技能硬约束全丢，产物不合规。
  it("巨型技能块压缩后仍保留关键硬约束（真机回归）", () => {
    const huge = Array.from({ length: 200 }, (_, i) => `第 ${i} 段设计说明，讲布局与配色。`).join("\n");
    const skill = `${huge}\n${SKILL}`;
    const rules = extractHardRules(skill, CORE);
    const out = fitProtocolBudget(CORE, "", WEB_SINGLE_MSG_BUDGET, rules);
    expect(out.length).toBeLessThanOrEqual(WEB_SINGLE_MSG_BUDGET);
    expect(out).toContain("必须单文件");
    expect(out).toContain("【用户需求】做一个倒计时");
    expect(out).not.toContain("第 0 段设计说明");
  });
});
