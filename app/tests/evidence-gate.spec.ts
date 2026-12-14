import { describe, expect, it } from "vitest";
import {
  auditReportNumbers,
  collectVerifiedNumbers,
  evidenceFooter,
  evidenceTextOf,
  numberMentioned,
  structuredNumbersOf,
} from "../src/utils/evidenceGate";

describe("evidenceGate（报告数字必须有本轮证据出处）", () => {
  it("有出处的数字判为已验证（结构化计数键 + 单位）", () => {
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

  it("结构化计数作为权威出处（stdoutLines / rg -c 行尾计数）", () => {
    const structured = structuredNumbersOf({ stdoutLines: 3408, stdout: "src/main.rs:305\nsrc/a.rs:27" });
    const a = auditReportNumbers("共 3408 行、305 处、27 个文件。", "", structured);
    expect(a.verified).toBe(3);
  });

  it("不把 port 305 / exitCode 48 当成出处（P1-2 修正：必须紧邻计数键/单位）", () => {
    expect(numberMentioned("305", "port 305")).toBe(false);
    expect(numberMentioned("48", "exitCode 48")).toBe(false);
    expect(numberMentioned("305", "行数: 305")).toBe(true);
    expect(numberMentioned("48", "48 个测试")).toBe(true);
  });

  it("不把 3050 当成 305 的出处（边界不能误判）", () => {
    expect(numberMentioned("305", "total 3050")).toBe(false);
  });

  it("版本号 / 列表序号 / 百分比与耗时不参与审计（P2-6）", () => {
    const a = auditReportNumbers("V9.3.0 版本，成功率 95%，延迟 200ms，共 92 份文档", "docCount: 92");
    expect(a.total).toBe(1);
    expect(a.unverified).toEqual([]); // 92 有出处
    expect(evidenceFooter(a)).not.toContain("95");
    expect(evidenceFooter(a)).not.toContain("200");
  });

  it("页脚在全部有出处时也明确说明", () => {
    const a = auditReportNumbers("共 92 份文档", "docCount: 92");
    expect(evidenceFooter(a)).toContain("全部在本轮证据中找到出处");
  });

  it("evidenceTextOf 跳过失败结果，并把对象压成文本", () => {
    const text = evidenceTextOf([
      { ok: true, data: { stdoutLines: 12 } },
      { ok: false, data: "boom 999" },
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

  it("collectVerifiedNumbers 一次扫出集合（P2-7 复用，O(1) 查询）", () => {
    const set = collectVerifiedNumbers('{"stdoutLines":298,"tests":48}\n行数: 305');
    expect(set.has("298")).toBe(true);
    expect(set.has("48")).toBe(true);
    expect(set.has("305")).toBe(true);
    expect(set.has("777")).toBe(false);
  });

  it("P2-8 COUNT_KEY_RE 不收通用单字单位（键侧），数字+单位方向仍合法", () => {
    // "文件 5" 是「单位+数字」键侧：COUNT_KEY_RE 已移除通用单字单位 → 不收
    const set = collectVerifiedNumbers("文件 5 说明");
    expect(set.has("5")).toBe(false);
    // "第 3 行" 是「数字+单位」侧：COUNT_UNIT_RE 合法收（3 行 是有计数的）
    const s = collectVerifiedNumbers("第 3 行");
    expect(s.has("3")).toBe(true);
    // 结构化键 + 冒号/等号紧邻仍收
    const s2 = collectVerifiedNumbers("hits: 12, total=99");
    expect(s2.has("12")).toBe(true);
    expect(s2.has("99")).toBe(true);
  });

  it("P2-8 structuredNumbersOf 不把时间戳尾数当 rg -c 计数", () => {
    const nums = structuredNumbersOf({ stdout: "时间戳 12:30:45\npath:7\nsrc/main.cpp:12" });
    expect(nums).toContain("7"); // 无扩展名路径名也是 rg -c 输出
    expect(nums).toContain("12"); // 带路径/扩展名
    expect(nums).not.toContain("45"); // 时间戳尾数不收
    // 无路径前缀的裸 :数字 也不收
    const bare = structuredNumbersOf({ stdout: "45\nonly 12" });
    expect(bare).not.toContain("45");
    expect(bare).not.toContain("12");
  });
});
