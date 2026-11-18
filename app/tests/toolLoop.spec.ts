// P1-3 模型工具循环集成测试：用脚本化模型 + 内存项目，真实驱动五个工具闭环。
import { describe, expect, it, vi } from "vitest";

const FILES: Record<string, string> = {
  "src/main.cpp": [
    "#include <iostream>",
    "int main() {",
    '  std::cout << "hi" << std::endl;',
    "  return 0;",
    "}",
  ].join("\n"),
};

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: {
    analyzeProject: async () => ({
      files: Object.entries(FILES).map(([path, code]) => ({ path, bytes: code.length })),
      totalBytes: Object.values(FILES).reduce((a, c) => a + c.length, 0),
    }),
    readProjectFiles: async (_root: string, paths: string[]) => ({
      files: paths
        .filter((p) => FILES[p] !== undefined)
        .map((p) => ({ path: p, code: FILES[p], bytes: FILES[p].length })),
      truncated: false,
    }),
    syntaxCheck: async () => ({
      ok: true,
      checked: 1,
      files: [{ file: "src/main.cpp", ok: true, errors: [] }],
      duration_ms: 1,
    }),
    writeCode: async (_root: string, code: string) => ({
      entryPath: "src/main.cpp",
      files: [{ path: "src/main.cpp", bytes: code.length }],
      backup: null,
      selfUpdate: false,
      fixes: [],
    }),
    // 模块二 · 生产走 Rust apply_search_replace，测试用 JS patchProtocol 复刻同等语义
    applySearchReplace: async (_root: string, path: string, patchText: string) => {
      const { applyPatchText } = await import("../src/stores/patchProtocol");
      const original = FILES[path] ?? "";
      const r = applyPatchText(original, patchText);
      if (r.ok) FILES[path] = r.newCode;
      return {
        ok: r.ok,
        newCode: r.newCode,
        applied: r.applied,
        failures: r.failures,
      };
    },
  },
}));

import { runModelToolLoop, type ModelChatFn } from "../src/stores/toolLoop";
import { executeTool, toolSchemasForModel } from "../src/stores/toolRegistry";
import { createPinia, setActivePinia } from "pinia";

interface Reply {
  content?: string;
  calls?: Array<{ id?: string; name: string; args?: Record<string, unknown> }>;
}

/** 脚本化模型：按顺序返回预设回复，最后一条重复使用 */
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

const FIXED = [
  "#include <iostream>",
  "int wmain() {",
  '  std::cout << "fixed" << std::endl;',
  "  return 0;",
  "}",
].join("\n");

// isToolAvailable 对 read_self_source / apply_self_patch 调 useDevmodeStore()，
// 需 active pinia（并行线新增 Self-Improving 级别三开关后暴露此依赖；测试基建补上）
setActivePinia(createPinia());

describe("runModelToolLoop · 工具闭环", () => {
  it("list_dir → read_file → grep → syntax_check → apply_patch → finish 全链路", async () => {
    const chat = scripted([
      { calls: [{ name: "list_dir", args: {} }] },
      { calls: [{ name: "read_file", args: { path: "src/main.cpp" } }] },
      { calls: [{ name: "grep", args: { pattern: "wmain|main" } }] },
      { calls: [{ name: "syntax_check", args: {} }] },
      { calls: [{ name: "apply_patch", args: { code: FIXED } }] },
      { calls: [{ name: "finish", args: { summary: "已修复" } }] },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "修复",
      root: "D:/proj",
      language: "cpp",
      chat,
    });
    expect(r.ok).toBe(true);
    expect(r.stopReason).toBe("final");
    expect(r.content).toBe("已修复");
    expect(r.steps.map((s) => s.call.name)).toEqual([
      "list_dir",
      "read_file",
      "grep",
      "syntax_check",
      "apply_patch",
      "finish",
    ]);
    expect(r.steps.every((s) => s.result.ok)).toBe(true);
    // apply_patch 真实写入了修复后的源码
    const patch = r.steps.find((s) => s.call.name === "apply_patch")!;
    expect((patch.result.data as { entryPath: string }).entryPath).toBe("src/main.cpp");
    // 工具结果按 OpenAI tool 消息回灌
    expect(r.messages.some((m) => m.role === "tool" && m.name === "read_file")).toBe(true);
  });

  it("apply_patch 支持 SEARCH/REPLACE 补丁（唯一锚点 + 落盘）", async () => {
    const patch = [
      "<<<<<<< SEARCH",
      "int main() {",
      "=======",
      "int wmain() {",
      ">>>>>>> REPLACE",
    ].join("\n");
    const chat = scripted([
      { calls: [{ name: "apply_patch", args: { patch } }] },
      { calls: [{ name: "finish", args: { summary: "ok" } }] },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "修复入口",
      root: "D:/proj",
      language: "cpp",
      chat,
    });
    expect(r.ok).toBe(true);
    const step = r.steps[0];
    expect(step.result.ok).toBe(true);
    const data = step.result.data as { mode: string; applied: number; newCode: string };
    expect(data.mode).toBe("patch");
    expect(data.applied).toBe(1);
    expect(data.newCode).toContain("int wmain()");
  });

  it("模型不再调用工具 → final", async () => {
    const r = await runModelToolLoop({
      system: "sys",
      user: "hi",
      chat: scripted([{ content: "```cpp\nint main(){return 0;}\n```" }]),
    });
    expect(r.ok).toBe(true);
    expect(r.stopReason).toBe("final");
    expect(r.content).toContain("int main");
  });

  it("工具调用写在围栏 JSON 里（无原生 tool_calls）→ 救援后继续执行", async () => {
    const chat = scripted([
      { content: '我来读入口文件：\n```json\n{"name":"read_file","arguments":{"path":"src/main.cpp"}}\n```' },
      { content: '```json\n{"name":"finish","arguments":{"summary":"读到了"}}\n```' },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "看看入口",
      root: "D:/proj",
      language: "cpp",
      chat,
    });
    expect(r.ok).toBe(true);
    expect(r.stopReason).toBe("final");
    expect(r.content).toBe("读到了");
    expect(r.steps.map((s) => s.call.name)).toEqual(["read_file", "finish"]);
    expect(r.steps[0].result.ok).toBe(true);
  });

  it("半截参数的 finish 也能救回来（不再直接罢工）", async () => {
    const chat = scripted([{ content: '{"name":"finish","arguments":{"summary":"半截总结' }]);
    const r = await runModelToolLoop({ system: "sys", user: "hi", chat });
    expect(r.ok).toBe(true);
    expect(r.stopReason).toBe("final");
    expect(r.content).toContain("半截总结");
  });

  it("ask_user（未接入）→ needs_user", async () => {
    const r = await runModelToolLoop({
      system: "sys",
      user: "hi",
      chat: scripted([{ calls: [{ name: "ask_user", args: { question: "要窗口吗" } }] }]),
    });
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("needs_user");
  });

  it("未知工具连续失败 → tool_error（不无限重试）", async () => {
    const r = await runModelToolLoop({
      system: "sys",
      user: "hi",
      chat: scripted([{ calls: [{ name: "no_such_tool" }] }]),
      maxTurns: 8,
    });
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("tool_error");
  });

  it("思想③：工具失败收敛时给出诚实失败结论（次数 + 末次错误 + 不返回坏结果）", async () => {
    const r = await runModelToolLoop({
      system: "sys",
      user: "hi",
      chat: scripted([{ calls: [{ name: "no_such_tool" }] }]),
      maxTurns: 8,
    });
    expect(r.stopReason).toBe("tool_error");
    expect(r.content).toContain("unconstructable");
    expect(r.content).toMatch(/工具调用已尝试 \d+\/4 次/);
    expect(r.content).toContain("不返回半成品");
    expect(r.content).toContain("末次错误");
  });

  it("轮数用尽 → max_turns", async () => {
    const r = await runModelToolLoop({
      system: "sys",
      user: "hi",
      chat: scripted([{ calls: [{ name: "list_dir", args: {} }] }]),
      root: "D:/proj",
      maxTurns: 2,
    });
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("max_turns");
    expect(r.steps).toHaveLength(2);
  });

  it("模型通道抛错 → chat_failed（不向上抛异常）", async () => {
    const r = await runModelToolLoop({
      system: "sys",
      user: "hi",
      chat: async () => {
        throw new Error("gateway down");
      },
    });
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("chat_failed");
    expect(r.content).toContain("gateway down");
  });
});

describe("runModelToolLoop · 多轮上下文与真实构建终态", () => {
  it("历史消息注入 system 与当前需求之间，并限制为最近 12 条、每条 4000 字符", async () => {
    let seen: Array<{ role: string; content: string }> = [];
    const chat: ModelChatFn = async (messages) => {
      seen = messages as Array<{ role: string; content: string }>;
      return { ok: true, content: "完成", tool_calls: [], model: "fake-model" };
    };
    const history = Array.from({ length: 16 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: i === 15 ? "x".repeat(5000) : `message ${i}`,
    }));
    const r = await runModelToolLoop({
      system: "sys",
      user: "当前需求",
      history,
      chat,
    });
    expect(r.ok).toBe(true);
    expect(seen).toHaveLength(14); // system + 12 条历史 + 当前 user
    expect(seen[0].role).toBe("system");
    expect(seen[1].content).toBe("message 4");
    expect(seen[12].content).toHaveLength(4000);
    expect(seen[13]).toMatchObject({ role: "user", content: "当前需求" });
  });

  it("编译失败作为工具错误回灌；失败后的 finish 被拦截，修复并真实成功后才收尾", async () => {
    const waitForBuild = vi.fn()
      .mockResolvedValueOnce({
        buildId: "bad",
        ok: false,
        code: "COMPILE_FAILED",
        error: "expected ';' before return",
        durationMs: 3,
      })
      .mockResolvedValueOnce({ buildId: "good", ok: true, durationMs: 5, outputPath: "D:/proj/dist/app.exe" });
    const chat = scripted([
      { calls: [{ name: "write_file", args: { code: "int main(){return 0;}" } }] },
      { calls: [{ name: "compile", args: {} }] },
      { calls: [{ name: "finish", args: { summary: "不应提前成功" } }] },
      { calls: [{ name: "apply_patch", args: { code: FIXED } }] },
      { calls: [{ name: "compile", args: {} }] },
      { calls: [{ name: "finish", args: { summary: "真实构建成功" } }] },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "写码并编译",
      root: "D:/proj",
      language: "cpp",
      expectBuild: true,
      waitForBuild,
      chat,
    });
    expect(r.ok).toBe(true);
    expect(r.content).toBe("真实构建成功");
    expect(waitForBuild).toHaveBeenCalledTimes(2);
    const compiles = r.steps.filter((s) => s.call.name === "compile");
    expect(compiles[0].result.ok).toBe(false);
    expect(compiles[1].result.data).toMatchObject({ buildId: "good", ok: true });
    const firstToolReply = r.messages.find((m) => m.role === "tool" && m.name === "compile");
    expect(firstToolReply?.content).toContain("expected ';' before return");
    expect(r.messages.some((m) => m.role === "user" && m.content.includes("构建尚未成功"))).toBe(true);
  });
});

describe("runModelToolLoop · expectBuild 自动推进（V8.0 复合指令闭环）", () => {
  it("write_file 后模型提前 final（未 compile）→ 自动推下一轮强制 compile → finish", async () => {
    const chat = scripted([
      // ① 写入源码
      { calls: [{ name: "write_file", args: { code: "int main(){return 0;}" } }] },
      // ② 模型以为完成，只回文本（无工具）→ 平台应拦截，不提前 final
      { content: "代码已写好" },
      // ③ 平台 nudge 后，模型继续调 compile
      { calls: [{ name: "compile", args: {} }] },
      // ④ 编译完成 → finish
      { calls: [{ name: "finish", args: { summary: "构建成功" } }] },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "先分析，再写一个 Hello World，编译出 EXE",
      root: "D:/proj",
      language: "cpp",
      expectBuild: true,
      waitForBuild: async () => ({ buildId: "b-real", ok: true, durationMs: 1 }),
      chat,
    });
    expect(r.ok).toBe(true);
    expect(r.stopReason).toBe("final");
    // 关键：write_file 之后确实继续走到了 compile，而不是停在 write 后
    const names = r.steps.map((s) => s.call.name);
    expect(names).toContain("write_file");
    expect(names).toContain("compile");
    expect(names.indexOf("write_file")).toBeLessThan(names.indexOf("compile"));
    // nudge 消息已注入（模型收到「继续构建」）
    expect(r.messages.some((m) => m.role === "user" && /继续构建/.test(m.content))).toBe(true);
  });

  it("write_file 后模型一直不 compile → 自动推进 2 次后抛出无法自动构建", async () => {
    const chat = scripted([
      { calls: [{ name: "write_file", args: { code: "int main(){return 0;}" } }] },
      { content: "a" }, // final#1 → nudge
      { content: "b" }, // final#2 → nudge
      { content: "c" }, // final#3 → 超限 → tool_error
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "写代码并编译",
      root: "D:/proj",
      language: "cpp",
      expectBuild: true,
      chat,
    });
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("tool_error");
    expect(r.content).toContain("无法自动完成构建");
  });
});

describe("runModelToolLoop · Bug2 时序门禁（compile 必须先落盘源码）", () => {
  it("未写码就调 compile → 门禁拦截（绝不触发真实构建），写码后再 compile 才放行", async () => {
    const { api } = await import("../src/api/invoke");
    const startBuild = vi.fn(async () => ({ buildId: "b1", ok: true }));
    // 测试注入：给 mock api 挂上 startBuild（compile 执行器经它触发真实构建）
    (api as unknown as { startBuild: unknown }).startBuild = startBuild;

    const chat = scripted([
      // ① 模型犯错：第一步就调 compile，还没写任何源码（Bug2 现象）
      { calls: [{ name: "compile", args: {} }] },
      // ② 门禁打回后，模型先落盘源码
      { calls: [{ name: "write_file", args: { code: "int main(){return 0;}" } }] },
      // ③ 写码后再 compile → 应真实触发
      { calls: [{ name: "compile", args: {} }] },
      { calls: [{ name: "finish", args: { summary: "done" } }] },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "生成 EXE",
      root: "D:/proj",
      language: "cpp",
      chat,
    });
    expect(r.ok).toBe(true);
    const compileSteps = r.steps.filter((s) => s.call.name === "compile");
    expect(compileSteps).toHaveLength(2);
    // ① 第一次 compile（未写码）被门禁拦截：结构化报错，且没到 api.startBuild
    expect(compileSteps[0].result.ok).toBe(false);
    expect(compileSteps[0].result.error).toMatchObject({ code: "NO_SOURCE_CODE" });
    expect((compileSteps[0].result.error as { message: string }).message).toContain("没有待编译的源码");
    // ② 第二次 compile（已写码）真实放行
    expect(compileSteps[1].result.ok).toBe(true);
    // 真实构建只被触发 1 次：第一次被门禁挡住，绝不提前 BUILD
    expect(startBuild).toHaveBeenCalledTimes(1);
  });

  it("write_file → compile 正常链路不受门禁影响（仍能触发构建）", async () => {
    const { api } = await import("../src/api/invoke");
    const startBuild = vi.fn(async () => ({ buildId: "b2", ok: true }));
    (api as unknown as { startBuild: unknown }).startBuild = startBuild;

    const chat = scripted([
      { calls: [{ name: "write_file", args: { code: "int main(){return 0;}" } }] },
      { calls: [{ name: "compile", args: {} }] },
      { calls: [{ name: "finish", args: { summary: "ok" } }] },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "写码编译",
      root: "D:/proj",
      language: "cpp",
      chat,
    });
    expect(r.ok).toBe(true);
    const compileStep = r.steps.find((s) => s.call.name === "compile")!;
    expect(compileStep.result.ok).toBe(true);
    expect(startBuild).toHaveBeenCalledTimes(1);
  });

  it("compile 前置校验：目录为空 → NO_SOURCE_CODE，绝不触发构建", async () => {
    const { api } = await import("../src/api/invoke");
    const target = api as unknown as {
      readProjectSources: unknown;
      startBuild: unknown;
    };
    const originalRead = target.readProjectSources;
    const startBuild = vi.fn(async () => ({ buildId: "b3", ok: true }));
    target.readProjectSources = async () => ({ files: [], totalBytes: 0, truncated: false });
    target.startBuild = startBuild;
    try {
      const { executeTool } = await import("../src/stores/toolRegistry");
      const r = await executeTool({ name: "compile", args: {} }, { root: "D:/empty", language: "cpp" });
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe("NO_SOURCE_CODE");
      expect(r.error?.message).toContain("当前目录为空");
      expect(startBuild).not.toHaveBeenCalled();
    } finally {
      target.readProjectSources = originalRead;
    }
  });
});

describe("toolSchemasForModel · 下发给模型的 schema", () => {
  const schemas = toolSchemasForModel();
  it("包含核心工具且 ask_user 已接入澄清 UI", () => {
    const names = schemas.map((s) => s.function.name);
    for (const n of ["list_dir", "read_file", "grep", "syntax_check", "build", "apply_patch", "finish", "ask_user"]) {
      expect(names).toContain(n);
    }
  });

  it("required 与参数声明一致", () => {
    const read = schemas.find((s) => s.function.name === "read_file")!;
    expect(read.function.parameters.required).toContain("path");
    expect(read.function.parameters.properties.path.type).toBe("string");
  });

  it("prompt_search（prompts.chat 生态王牌）已注册且 schema 正确", () => {
    const p = schemas.find((s) => s.function.name === "prompt_search");
    expect(p).toBeDefined();
    expect(p!.function.parameters.required).toContain("query");
    expect(p!.function.parameters.properties.query.type).toBe("string");
    expect(p!.function.parameters.properties.limit.type).toBe("number");
    expect(p!.function.description).toContain("prompts.chat");
  });
});

describe("runModelToolLoop · 不支持 Tool Calling 的降级", () => {
  it("expectBuild 下模型只吐代码块、一次工具都没调 → no_tool_calling，交给上层代码块流水线", async () => {
    const chat = scripted([
      {
        content: "好的，下面是完整源码：\n```cpp\nint main(){return 0;}\n```",
        calls: [],
      },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "写一个 Hello World 并编译",
      root: "D:/proj",
      language: "cpp",
      expectBuild: true,
      chat,
    });
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("no_tool_calling");
    expect(r.steps).toHaveLength(0);
  });

  it("expectBuild 下模型只回纯文字（无代码块）→ 仍按 final 收尾，不误触发降级", async () => {
    const chat = scripted([{ content: "这个需求我需要先确认一下范围。", calls: [] }]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "写一个 Hello World 并编译",
      root: "D:/proj",
      language: "cpp",
      expectBuild: true,
      chat,
    });
    expect(r.ok).toBe(true);
    expect(r.stopReason).toBe("final");
  });

  it("非 expectBuild 场景不受影响：代码块文本仍按 final 返回", async () => {
    const chat = scripted([{ content: "```cpp\nint main(){return 0;}\n```", calls: [] }]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "看看这段代码",
      root: "D:/proj",
      language: "cpp",
      chat,
    });
    expect(r.ok).toBe(true);
    expect(r.stopReason).toBe("final");
  });
});

describe("计划驱动执行", () => {
  const planFence = (steps: Array<{ id: string; title: string; status: string }>) =>
    "```plan\n" + JSON.stringify({ version: 1, steps }) + "\n```";

  it("计划仍有未完成步骤时 finish 被拦截，并回灌待办步骤", async () => {
    const chat = scripted([
      {
        content: planFence([
          { id: "s1", title: "写入口文件", status: "done" },
          { id: "s2", title: "补充资源释放", status: "pending" },
        ]),
        calls: [{ name: "finish", args: { summary: "完成" } }],
      },
      {
        content: planFence([
          { id: "s1", title: "写入口文件", status: "done" },
          { id: "s2", title: "补充资源释放", status: "skipped" },
        ]),
        calls: [{ name: "finish", args: { summary: "完成" } }],
      },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "写个程序",
      root: "D:/proj",
      language: "cpp",
      chat,
    });
    expect(r.ok).toBe(true);
    expect(r.stopReason).toBe("final");
    // 第一次 finish 被拦下：循环里出现过「计划未完成」的推进消息
    expect(r.messages.some((m) => String(m.content).includes("【计划未完成】"))).toBe(true);
    expect(r.messages.some((m) => String(m.content).includes("s2·补充资源释放"))).toBe(true);
  });

  it("计划全部结束（done/skipped/blocked）时 finish 直接放行", async () => {
    const chat = scripted([
      {
        content: planFence([
          { id: "s1", title: "写入口文件", status: "done" },
          { id: "s2", title: "可选优化", status: "skipped" },
        ]),
        calls: [{ name: "finish", args: { summary: "完成" } }],
      },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "写个程序",
      root: "D:/proj",
      language: "cpp",
      chat,
    });
    expect(r.ok).toBe(true);
    expect(r.messages.some((m) => String(m.content).includes("【计划未完成】"))).toBe(false);
  });

  it("多次不收敛时不卡死：推进 2 次后放行", async () => {
    const chat = scripted([
      {
        content: planFence([{ id: "s1", title: "永远做不完", status: "doing" }]),
        calls: [{ name: "finish", args: { summary: "完成" } }],
      },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "写个程序",
      root: "D:/proj",
      language: "cpp",
      chat,
    });
    expect(r.ok).toBe(true);
    const nudges = r.messages.filter((m) => String(m.content).includes("【计划未完成】"));
    expect(nudges).toHaveLength(2);
  });

  it("模型从未播种计划时不受影响", async () => {
    const chat = scripted([{ content: "", calls: [{ name: "finish", args: { summary: "完成" } }] }]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "写个程序",
      root: "D:/proj",
      language: "cpp",
      chat,
    });
    expect(r.ok).toBe(true);
    expect(r.messages.some((m) => String(m.content).includes("【计划未完成】"))).toBe(false);
  });
});

describe("协作式取消", () => {
  it("shouldStop 命中时在轮次边界退出，返回 canceled", async () => {
    let calls = 0;
    const chat: ModelChatFn = async () => {
      calls++;
      return { ok: true, content: "", tool_calls: [], model: "fake" };
    };
    const r = await runModelToolLoop({
      system: "sys",
      user: "写个程序",
      root: "D:/proj",
      language: "cpp",
      chat,
      shouldStop: () => true,
    });
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("canceled");
    expect(calls).toBe(0);
  });

  it("取消发生在下一轮：已完成的工具步骤保留", async () => {
    let turn = 0;
    const chat: ModelChatFn = async () => {
      turn++;
      return {
        ok: true,
        content: "",
        tool_calls: [{ id: `c${turn}`, name: "list_dir", arguments: "{}" }],
        model: "fake",
      };
    };
    const r = await runModelToolLoop({
      system: "sys",
      user: "写个程序",
      root: "D:/proj",
      language: "cpp",
      chat,
      shouldStop: () => turn >= 1,
    });
    expect(r.stopReason).toBe("canceled");
    // 第一轮跑完一次工具后才取消，步骤被保留（可据此续跑）
    expect(r.steps.length).toBe(1);
  });
});

describe("ask_user · 澄清工具接入", () => {
  it("注入 askUser 时返回用户回答", async () => {
    const askUser = vi.fn().mockResolvedValue("控制台程序");
    const r = await executeTool(
      { name: "ask_user", args: { question: "你想要哪种形态？", options: ["控制台", "桌面窗口"] } },
      { askUser },
    );
    expect(r.ok).toBe(true);
    expect((r.data as { answer: string }).answer).toBe("控制台程序");
    expect(askUser).toHaveBeenCalledWith("你想要哪种形态？", ["控制台", "桌面窗口"]);
  });

  it("用户跳过（null）时返回空串", async () => {
    const askUser = vi.fn().mockResolvedValue(null);
    const r = await executeTool(
      { name: "ask_user", args: { question: "继续吗？" } },
      { askUser },
    );
    expect(r.ok).toBe(true);
    expect((r.data as { answer: string }).answer).toBe("");
  });

  it("未注入 askUser 时返回 TOOL_UNAVAILABLE", async () => {
    const r = await executeTool({ name: "ask_user", args: { question: "继续吗？" } });
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("TOOL_UNAVAILABLE");
  });

  it("options 中非字符串/空串会被过滤", async () => {
    const askUser = vi.fn().mockResolvedValue("ok");
    await executeTool(
      { name: "ask_user", args: { question: "q", options: ["a", "", 42, "  b  "] } },
      { askUser },
    );
    expect(askUser).toHaveBeenCalledWith("q", ["a", "b"]);
  });

  it("缺 question 时返回 BAD_ARGS", async () => {
    const r = await executeTool({ name: "ask_user", args: {} }, { askUser: vi.fn() });
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("BAD_ARGS");
  });
});
