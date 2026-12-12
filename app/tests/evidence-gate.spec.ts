import { describe, expect, it } from "vitest";
import {
  auditReportNumbers,
  evidenceFooter,
  evidenceTextOf,
  numberMentioned,
} from "../src/utils/evidenceGate";

describe("evidenceGate（报告数字必须有本轮工具出处）", () => {
  it("有出处的数字判为已验证", () => {
    const a = auditReportNumbers("brain.rs 共 298 行，包含 48 个测试。", '{"stdoutLines":298,"tests":48}');
    expect(a.total).toBe(2);
    expect(a.verified).toBe(2);
    expect(a.unverified).toEqual([]);
  });

  it("没出处的数字进未验证清单（真机：298 报 305 / 48 报 27）", () => {
    const a = auditReportNumbers("brain.rs 有 305 行，48 个测试全部通过。", '{"stdoutLines":298,"tests":48}');
    expect(a.total).toBe(2);
    expect(a.verified).toBe(1);
    expect(a.unverified).toEqual(["305"]);
    const footer = evidenceFooter(a);
    expect(footer).toContain("305");
    expect(footer).toContain("1/2");
  });

  it("不把 3050 当成 305 的出处（边界不能误判）", () => {
    expect(numberMentioned("305", "total 3050")).toBe(false);
    expect(numberMentioned("305", "行数: 305")).toBe(true);
  });

  it("版本号 / 列表序号 / 单字符数字不参与审计", () => {
    const a = auditReportNumbers("V9.2.0 版本，1. 先读文件 2. 再总结", "");
    expect(a.total).toBe(0);
    expect(evidenceFooter(a)).toBe("");
  });

  it("页脚在全部有出处时也明确说明", () => {
    const a = auditReportNumbers("共 92 份文档", "docCount: 92");
    expect(evidenceFooter(a)).toContain("全部在本轮工具输出中找到出处");
  });

  it("evidenceTextOf 跳过失败结果，并把对象压成文本", () => {
    const text = evidenceTextOf([
      { ok: true, data: { stdoutLines: 12 } },
      { ok: false, error: "boom 999" },
      { ok: true, data: "plain 7" },
    ]);
    expect(text).toContain("12");
    expect(text).toContain("plain 7");
    expect(text).not.toContain("999");
  });

  it("未验证清单最多列 12 个，避免页脚淹没报告", () => {
    const report = Array.from({ length: 20 }, (_, i) => `第 ${i + 10} 行`).join("、");
    const a = auditReportNumbers(report, "");
    expect(a.unverified.length).toBe(12);
  });
});
