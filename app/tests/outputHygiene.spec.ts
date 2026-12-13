import { describe, expect, it } from "vitest";
import {
  TOOL_OUTPUT_BUDGET_DEFAULT,
  diagnosticDigest,
  requeryHint,
  toolOutputKind,
  truncateToolOutput,
} from "../src/utils/outputHygiene";

describe("outputHygiene（capture 全 / filter 晚 / 可检索）", () => {
  it("短输出原样通过，note 为空", () => {
    const r = truncateToolOutput("hello", 100, "generic", "run_command");
    expect(r.truncated).toBe(false);
    expect(r.display).toBe("hello");
    expect(r.note).toBe("");
  });

  it("超限截断且给文件类找回提示（read_file），正文+提示不超预算", () => {
    const long = "x".repeat(1000);
    const r = truncateToolOutput(long, 200, "file", "read_file");
    expect(r.truncated).toBe(true);
    expect(r.totalChars).toBe(1000);
    // 契约：display + note 合计不超过 maxChars（P3：此前只截正文，提示另加导致超预算）
    expect(r.display.length + r.note.length).toBeLessThanOrEqual(200);
    expect(r.display.length).toBeGreaterThan(0);
    expect(r.note).toContain("源数据在磁盘未丢失");
    expect(r.note).toContain("read_file");
    expect(r.note).toContain("共 1000 字符");
  });

  it("文件类截断：正文是原文前缀，不会把提示混进正文", () => {
    const long = "abcdefghij".repeat(100);
    const r = truncateToolOutput(long, 400, "file", "grep");
    expect(r.display).toBe(long.slice(0, r.display.length));
    expect(r.note.startsWith("\n")).toBe(true);
  });

  it("超限截断且给非文件类「未保留」提示（run_command）", () => {
    const r = truncateToolOutput("y".repeat(1000), 200, "generic", "run_command");
    expect(r.truncated).toBe(true);
    expect(r.note).toContain("未保留");
    expect(r.note).toContain("run_command");
  });

  it("文件类工具映射为 file，其余为 generic", () => {
    expect(toolOutputKind("read_file")).toBe("file");
    expect(toolOutputKind("grep")).toBe("file");
    expect(toolOutputKind("list_dir")).toBe("file");
    expect(toolOutputKind("run_command")).toBe("generic");
    expect(toolOutputKind("build_project")).toBe("generic");
  });

  it("requeryHint 区分两类且带工具名", () => {
    expect(requeryHint("file", "grep")).toContain("grep");
    expect(requeryHint("generic", "fetch_url")).toContain("fetch_url");
  });

  it("默认预算存在且为正数", () => {
    expect(TOOL_OUTPUT_BUDGET_DEFAULT).toBeGreaterThan(0);
  });

  it("非文件类截断保留尾部（编译错误在末尾，不能只留头部）", () => {
    const body = `${"progress\n".repeat(300)}error: use of undeclared identifier 'x'\n`;
    const r = truncateToolOutput(body, 600, "generic", "compile");
    expect(r.truncated).toBe(true);
    expect(r.display).toContain("undeclared identifier");
    expect(r.display).toContain("中段已省略");
    expect(r.display.length + r.note.length).toBeLessThanOrEqual(600);
  });

  it("diagnosticDigest 从全量输出提取错误行，跨语言可用", () => {
    const gcc = "main.cpp:12:5: error: 'x' was not declared in this scope\nnote: something";
    expect(diagnosticDigest(gcc)).toContain("main.cpp:12:5");
    const rust = "error[E0425]: cannot find value `foo` in this scope";
    expect(diagnosticDigest(rust)).toContain("E0425");
    const tsc = "src/a.ts(3,7): error TS2304: Cannot find name 'y'.";
    expect(diagnosticDigest(tsc)).toContain("TS2304");
    expect(diagnosticDigest("all good, nothing to report")).toBe("");
  });

  it("诊断摘要覆盖 Rust panic / 测试失败 / 断言错误（P2-4）", () => {
    expect(diagnosticDigest("thread 'main' panicked at src/main.rs:10:5, index out of bounds")).toContain("panicked at");
    expect(diagnosticDigest("test result: FAILED. 1 failed")).toContain("FAILED");
    expect(diagnosticDigest("AssertionError: expected 1 to be 2")).toContain("AssertionError");
  });

  it("预算过小时折叠标记放不下 → 退回仅头部（P3-2 契约兜底）", () => {
    const r = truncateToolOutput("x".repeat(500), 50, "generic", "compile");
    expect(r.truncated).toBe(true);
    expect(r.display.length).toBeLessThanOrEqual(50);
    expect(r.display).not.toContain("中段已省略");
  });
});
