// P0-3 Agent Loop / 工具注册表单测：停止原因、结构化错误、诊断观察循环
import { describe, expect, it } from "vitest";
import { diagnoseFailure, runAgentLoop } from "../src/stores/agentloop";
import { executeTool, getTool, listTools } from "../src/stores/toolRegistry";

describe("Tool Registry · 注册与可用性", () => {
  it("核心工具全部注册，ask_user 在 P0 标记为不可用", () => {
    const names = listTools().map((t) => t.name);
    for (const n of ["list_dir", "read_file", "grep", "syntax_check", "build", "apply_patch", "finish", "ask_user"]) {
      expect(names).toContain(n);
    }
    expect(getTool("ask_user")?.available).toBe(false);
    expect(getTool("finish")?.available).toBe(true);
  });

  it("未知工具 → TOOL_NOT_FOUND", async () => {
    const r = await executeTool({ name: "nope" });
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("TOOL_NOT_FOUND");
  });

  it("缺参数 → BAD_ARGS（不抛异常）", async () => {
    const r = await executeTool({ name: "read_file", args: {} }, { root: "D:/proj" });
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("BAD_ARGS");
  });

  it("list_dir 缺项目根 → BAD_ARGS", async () => {
    const r = await executeTool({ name: "list_dir", args: {} });
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("BAD_ARGS");
  });

  it("finish 返回 summary", async () => {
    const r = await executeTool({ name: "finish", args: { summary: "done" } });
    expect(r.ok).toBe(true);
    expect((r.data as { summary: string }).summary).toBe("done");
  });
});

describe("runAgentLoop · plan → act → observe", () => {
  it("finish 立即成功结束", async () => {
    const r = await runAgentLoop([{ name: "finish", args: { summary: "已修复" } }]);
    expect(r.ok).toBe(true);
    expect(r.stopReason).toBe("finish");
    expect(r.summary).toBe("已修复");
    expect(r.steps).toHaveLength(1);
  });

  it("空计划 → no_plan", async () => {
    const r = await runAgentLoop([]);
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("no_plan");
  });

  it("未知工具 → tool_error（结构化错误向上传递）", async () => {
    const r = await runAgentLoop([{ name: "unknown_tool" }]);
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("tool_error");
    expect(r.steps[0].result.error?.code).toBe("TOOL_NOT_FOUND");
  });

  it("ask_user（P0 未接入）→ needs_user", async () => {
    const r = await runAgentLoop([{ name: "ask_user", args: { question: "要窗口吗？" } }]);
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("needs_user");
  });
});

describe("diagnoseFailure · 编译失败观察", () => {
  it("解析诊断 + 生成定点修复 Prompt（无 root 时不读上下文）", async () => {
    const r = await diagnoseFailure({
      errorText: "D:/proj/src/main.cpp:7:3: error: expected ';' before '}' token",
      readContext: false,
    });
    expect(r.ok).toBe(true);
    expect(r.diagnostics).toHaveLength(1);
    expect(r.fingerprint).not.toBe("unknown");
    expect(r.repairPrompt).toContain("结构化诊断");
    expect(r.repairPrompt).toContain("[syntax]");
    expect(r.steps).toHaveLength(0);
  });

  it("无结构化诊断 → no_plan 且 repairPrompt 为空（上层回退整段报错）", async () => {
    const r = await diagnoseFailure({ errorText: "something went wrong", readContext: false });
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("no_plan");
    expect(r.repairPrompt).toBe("");
  });
});
