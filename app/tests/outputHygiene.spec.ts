import { describe, expect, it } from "vitest";
import {
  TOOL_OUTPUT_BUDGET_DEFAULT,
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

  it("超限截断且给文件类找回提示（read_file）", () => {
    const long = "x".repeat(1000);
    const r = truncateToolOutput(long, 200, "file", "read_file");
    expect(r.truncated).toBe(true);
    expect(r.display.length).toBe(200);
    expect(r.totalChars).toBe(1000);
    expect(r.note).toContain("源数据在磁盘未丢失");
    expect(r.note).toContain("read_file");
    expect(r.note).toContain("200");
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
});
