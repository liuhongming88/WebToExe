// V8.3 能力缺口自动补位 · 工具循环集成测试
// 目的：证明「工具报错 → 缺口识别 → 推模型去装工具」这条链在真实循环里生效，
// 而不只是纯函数能识别字符串。
import { describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const ERR = "ModuleNotFoundError: No module named 'pyinstaller'";

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {
    // 第一次调用抛「模块缺失」，用来模拟环境缺口
    syntaxCheck: async () => {
      throw new Error(ERR);
    },
    analyzeProject: async () => ({ files: [], totalBytes: 0 }),
    readProjectFiles: async () => ({ files: [], truncated: false }),
    envScan: async () => [{ id: "lib:pyinstaller", kind: "lib", present: false }],
  },
}));

import { runModelToolLoop, type ModelChatFn } from "../src/stores/toolLoop";

setActivePinia(createPinia());

interface Reply {
  content?: string;
  calls?: Array<{ id?: string; name: string; args?: Record<string, unknown> }>;
}

function scripted(replies: Reply[]): ModelChatFn {
  let i = 0;
  return async () => {
    const r = replies[Math.min(i, replies.length - 1)];
    i++;
    return {
      ok: true,
      content: r.content ?? "",
      tool_calls: (r.calls ?? []).map((c, j) => ({
        id: c.id ?? `call_${i}_${j}`,
        name: c.name,
        arguments: JSON.stringify(c.args ?? {}),
      })),
      model: "fake-model",
    };
  };
}

describe("runModelToolLoop · 能力缺口自动补位", () => {
  it("模块缺失 → 推「去装工具」指令给模型（而不是原地重试/直接失败）", async () => {
    const chat = scripted([
      { calls: [{ name: "syntax_check", args: {} }] },
      { content: "已改用不依赖该模块的实现" },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "打包成 exe",
      root: "D:/proj",
      language: "python",
      chat,
    });

    // 工具确实失败了
    expect(r.steps[0].result.ok).toBe(false);
    // 平台把缺口翻译成具体补位指令
    const nudge = r.messages.find(
      (m) => m.role === "user" && m.content.includes("能力缺口自动补位"),
    );
    expect(nudge).toBeTruthy();
    expect(nudge!.content).toContain("check_env");
    expect(nudge!.content).toContain("install_env");
    expect(nudge!.content).toContain("lib:pyinstaller");
    // 指令顺序在 tool 消息之后（不能插在 tool_calls 中间破坏序列）
    const toolIdx = r.messages.findIndex((m) => m.role === "tool");
    const nudgeIdx = r.messages.findIndex((m) => m.content?.includes("能力缺口自动补位"));
    expect(nudgeIdx).toBeGreaterThan(toolIdx);
  });

  it("同一缺口实体只推一次，不在多轮里反复灌同一段指令", async () => {
    const chat = scripted([
      { calls: [{ name: "syntax_check", args: {} }] },
      { calls: [{ name: "syntax_check", args: {} }] },
      { content: "结束" },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "打包",
      root: "D:/proj",
      language: "python",
      chat,
    });
    const nudges = r.messages.filter((m) => m.content?.includes("能力缺口自动补位"));
    expect(nudges).toHaveLength(1);
  });
});
