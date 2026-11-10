// 模块一 · 文本协议 ReAct 循环集成测试
//   脚本化模型只吃文本 / 只回文本，通过 JSON 工具块驱动 read_file / apply_patch / finish。
import { describe, expect, it, vi } from "vitest";

const FILES: Record<string, string> = {
  "src/main.cpp": ["#include <iostream>", "int main() {", '  std::cout << "hi";', "  return 0;", "}"].join("\n"),
};

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {
    analyzeProject: async () => ({
      files: Object.entries(FILES).map(([path, code]) => ({ path, bytes: code.length })),
      totalBytes: Object.values(FILES).reduce((a, c) => a + c.length, 0),
    }),
    readProjectFiles: async (_root: string, paths: string[]) => ({
      files: paths.filter((p) => FILES[p] !== undefined).map((p) => ({ path: p, code: FILES[p], bytes: FILES[p].length })),
      truncated: false,
    }),
    writeCode: async (_root: string, code: string) => {
      FILES["src/main.cpp"] = code;
      return { entryPath: "src/main.cpp", files: ["src/main.cpp"], fixes: [] };
    },
    // 模块二 Rust 命令：mock 走 patchProtocol 语义（此处用 JS 复刻一份，测试专注循环）
    applySearchReplace: async (_root: string, relPath: string, patchText: string) => {
      const original = FILES[relPath] ?? "";
      const { applyPatchText } = await import("../src/stores/patchProtocol");
      const r = applyPatchText(original, patchText);
      return {
        ok: r.ok,
        newPath: relPath,
        newCode: r.newCode,
        applied: r.applied,
        failures: r.failures,
      };
    },
    syntaxCheck: async () => ({ ok: true, checked: 1, files: [{ file: "src/main.cpp", ok: true, errors: [] }] }),
    startBuild: async () => ({ buildId: "b-mock" }),
  },
}));

import { runTextToolLoop } from "../src/stores/toolLoop";
import { TEXT_PROTOCOL_PROMPT } from "../src/stores/toolProtocol";

const ctx = { root: "/fake", language: "cpp" as const };

describe("runTextToolLoop · 单轮 finish", () => {
  it("模型直接 finish 结束，无工具失败", async () => {
    const chat = vi.fn(async () => '```tool\n{"tool":"finish","args":{"summary":"无需修改"}}\n```');
    const r = await runTextToolLoop({ ...ctx, system: "SYS", user: "ASK", chat });
    expect(r.ok).toBe(true);
    expect(r.stopReason).toBe("finish");
    expect(r.content).toBe("无需修改");
    expect(chat).toHaveBeenCalledTimes(1);
  });
});

describe("runTextToolLoop · 观察回喂", () => {
  it("read_file → 观察作为新 user 消息 → 第二轮给出最终代码", async () => {
    const script = [
      '我需要先看文件。\n```tool\n{"tool":"read_file","args":{"path":"src/main.cpp"}}\n```',
      "好，最终代码：\n```cpp\nint main(){}\n```",
    ];
    let i = 0;
    const chat = vi.fn(async () => script[i++]);
    const r = await runTextToolLoop({ ...ctx, system: "SYS", user: "ASK", chat });
    expect(r.ok).toBe(true);
    expect(r.stopReason).toBe("final");
    expect(r.content).toContain("int main()");
    // 第二轮 user 消息必须包含观察结果
    const observationMsg = r.messages.find(
      (m) => m.role === "user" && m.content.includes("【工具观察 · read_file】"),
    );
    expect(observationMsg?.content).toContain("std::cout");
  });

  it("system prompt 拼接协议说明", async () => {
    const chat = vi.fn(async () => '{"tool":"finish","args":{"summary":"ok"}}');
    const r = await runTextToolLoop({ ...ctx, system: "BASE_SYS", user: "ASK", chat });
    expect(r.messages[0].content).toContain("BASE_SYS");
    expect(r.messages[0].content).toContain(TEXT_PROTOCOL_PROMPT.split("\n")[0]);
  });
});

describe("runTextToolLoop · 工具失败", () => {
  it("未知工具连续失败 3 次 → tool_error 停止", async () => {
    const chat = vi.fn(async () => '```tool\n{"tool":"no_such_tool","args":{}}\n```');
    const r = await runTextToolLoop({ ...ctx, system: "SYS", user: "ASK", chat, maxConsecutiveFailures: 3 });
    expect(r.stopReason).toBe("tool_error");
    expect(r.ok).toBe(false);
    expect(chat).toHaveBeenCalledTimes(3);
  });

  it("TOOL_UNAVAILABLE 立即 needs_user", async () => {
    const chat = vi.fn(async () => '```tool\n{"tool":"ask_user","args":{"question":"?"}}\n```');
    const r = await runTextToolLoop({ ...ctx, system: "SYS", user: "ASK", chat });
    expect(r.stopReason).toBe("needs_user");
    expect(chat).toHaveBeenCalledTimes(1);
  });
});

describe("runTextToolLoop · 停止边界", () => {
  it("模型持续只发工具，超 maxTurns 停止", async () => {
    const chat = vi.fn(async () => '```tool\n{"tool":"read_file","args":{"path":"src/main.cpp"}}\n```');
    const r = await runTextToolLoop({ ...ctx, system: "SYS", user: "ASK", chat, maxTurns: 3 });
    expect(r.stopReason).toBe("max_turns");
    expect(r.steps).toHaveLength(3);
  });

  it("模型返回空字符串 → malformed 停止", async () => {
    const chat = vi.fn(async () => "  ");
    const r = await runTextToolLoop({ ...ctx, system: "SYS", user: "ASK", chat });
    expect(r.stopReason).toBe("malformed");
    expect(r.ok).toBe(false);
  });

  it("chat 抛错 → chat_failed", async () => {
    const chat = vi.fn(async () => {
      throw new Error("网络炸了");
    });
    const r = await runTextToolLoop({ ...ctx, system: "SYS", user: "ASK", chat });
    expect(r.stopReason).toBe("chat_failed");
    expect(r.content).toContain("网络炸了");
  });
});

describe("runTextToolLoop · apply_patch 走 Rust 命令", () => {
  it("通过文本协议提交 SEARCH/REPLACE 补丁", async () => {
    const patch = "<<<<<<< SEARCH\nint main() {\n=======\nint main() {\n  // hi\n>>>>>>> REPLACE";
    const script = [
      '```tool\n' +
        JSON.stringify({
          tool: "apply_patch",
          args: { patch },
        }) +
        "\n```",
      '{"tool":"finish","args":{"summary":"补丁已打"}}',
    ];
    let i = 0;
    const chat = vi.fn(async () => script[i++]);
    const r = await runTextToolLoop({ ...ctx, system: "SYS", user: "ASK", chat });
    expect(r.ok).toBe(true);
    expect(r.steps[0].result.ok).toBe(true);
    expect((r.steps[0].result.data as { mode: string }).mode).toBe("patch");
  });
});
