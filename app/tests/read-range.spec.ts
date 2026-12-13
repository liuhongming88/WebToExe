import { describe, expect, it } from "vitest";
import { lineCount, sliceByLines } from "../src/utils/readRange";

describe("readRange（read_file 按行分段，P1-3）", () => {
  const SRC = ["line1", "line2", "line3", "line4", "line5"].join("\n") + "\n";

  it("缺省读全文，且去掉末尾空行伪条目", () => {
    const r = sliceByLines(SRC);
    expect(r.start).toBe(1);
    expect(r.end).toBe(5);
    expect(r.total).toBe(5);
    expect(r.code).toBe("line1\nline2\nline3\nline4\nline5");
  });

  it("按行切片（1 基闭区间）", () => {
    const r = sliceByLines(SRC, 2, 4);
    expect(r.start).toBe(2);
    expect(r.end).toBe(4);
    expect(r.code).toBe("line2\nline3\nline4");
  });

  it("超界自动钳制", () => {
    const r = sliceByLines(SRC, 4, 999);
    expect(r.end).toBe(5);
    const r2 = sliceByLines(SRC, 0, 3); // start < 1 → 回退 1
    expect(r2.start).toBe(1);
  });

  it("单次最多 2000 行，超出给分段提示", () => {
    const big = Array.from({ length: 5000 }, (_, i) => `L${i + 1}`).join("\n");
    const r = sliceByLines(big, 1, 5000);
    expect(r.end - r.start + 1).toBe(2000);
    expect(r.note).toContain("单次最多读 2000 行");
  });

  it("start > end 时不倒挂，至少返回 1 行", () => {
    const r = sliceByLines(SRC, 4, 2);
    expect(r.start).toBeLessThanOrEqual(r.end);
    expect(r.code.length).toBeGreaterThan(0);
  });

  it("lineCount 去掉结尾换行多出的空串", () => {
    expect(lineCount("a\nb\nc\n")).toBe(3);
    expect(lineCount("a\nb\nc")).toBe(3);
    expect(lineCount("")).toBe(0);
  });

  it("空内容 / 单行不崩", () => {
    expect(sliceByLines("").total).toBe(0);
    const one = sliceByLines("only");
    expect(one.total).toBe(1);
    expect(one.code).toBe("only");
  });

  it("空文件显式传 startLine 不产生「第 0 行」/「1–1 共 0 行」（P3）", () => {
    const r = sliceByLines("", 1, 10);
    expect(r.total).toBe(0);
    expect(r.start).toBe(0);
    expect(r.end).toBe(0);
    expect(r.code).toBe("");
  });
});
