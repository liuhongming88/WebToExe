// 意图层固定考卷：模糊需求 → 期望契约（零模型、可复现）。
import { describe, expect, it } from "vitest";
import {
  evaluateIntentCase,
  intentCaseSetHash,
  intentReportLine,
  runIntentTaskset,
  validateIntentCaseset,
  INTENT_CASES,
  INTENT_CASESET_VERSION,
} from "../src/utils/intentTaskset";

describe("意图考卷自检", () => {
  it("冻结考卷本身健康（无重复 id / 空 prompt / 无断言）", () => {
    expect(validateIntentCaseset()).toEqual([]);
  });

  it("指纹稳定：同一份考卷永远同一 hash", () => {
    expect(intentCaseSetHash()).toBe(intentCaseSetHash());
    expect(intentCaseSetHash().startsWith(`${INTENT_CASESET_VERSION}:`)).toBe(true);
  });
});

describe("意图考卷：平台要先听懂，再谈模型水平", () => {
  const report = runIntentTaskset();

  it("所有冻结用例全部通过", () => {
    // 失败时把逐条 miss 打出来，方便定位是哪条意图退化
    expect(report.misses).toEqual([]);
    expect(report.passed).toBe(report.total);
    expect(report.accuracy).toBe(1);
  });

  it("分维准确率全部 100%（语言 / 形态 / 交付物 / 澄清）", () => {
    expect(report.dims.language.accuracy).toBe(1);
    expect(report.dims.ui.accuracy).toBe(1);
    expect(report.dims.deliverable.accuracy).toBe(1);
    expect(report.dims.clarify.accuracy).toBe(1);
    expect(report.contract.accuracy).toBe(1);
  });

  it("摘要行包含全部维度，可直接进日志", () => {
    const line = intentReportLine(report);
    for (const k of ["意图考卷", "语言", "形态", "交付物", "澄清", "契约"]) {
      expect(line).toContain(k);
    }
  });
});

describe("单条评测", () => {
  it("点名 C++ 控制台：零澄清 + 契约带编译项", () => {
    const c = INTENT_CASES.find((x) => x.id === "explicit-cpp-console")!;
    const r = evaluateIntentCase(c);
    expect(r.pass).toBe(true);
    expect(r.got.language).toBe("cpp");
    expect(r.got.clarify).toBe(false);
    expect(r.got.contract.acceptanceChecks.map((x) => x.kind)).toContain("compile_ok");
  });

  it("模糊需求：断言的是「应该澄清」，不赌它猜出的语言", () => {
    const c = INTENT_CASES.find((x) => x.id === "ambiguous-snake")!;
    const r = evaluateIntentCase(c);
    expect(r.pass).toBe(true);
    expect(r.got.clarify).toBe(true);
    expect(c.expect.language).toBeUndefined();
  });

  it("澄清答案（网页大屏）：不重复追问，且不强制编译", () => {
    const c = INTENT_CASES.find((x) => x.id === "clarify-answer-web")!;
    const r = evaluateIntentCase(c);
    expect(r.pass).toBe(true);
    expect(r.got.clarify).toBe(false);
    expect(r.got.contract.acceptanceChecks.some((x) => x.kind === "compile_ok")).toBe(false);
  });
});
