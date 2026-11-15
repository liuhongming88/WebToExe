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
import { toolSchemasForModel } from "../src/stores/toolRegistry";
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
    expect((compileSteps[0].result.error as { message: string }).message).toContain("构建顺序错误");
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
});

describe("toolSchemasForModel · 下发给模型的 schema", () => {
  const schemas = toolSchemasForModel();
  it("包含核心工具且排除不可用工具", () => {
    const names = schemas.map((s) => s.function.name);
    for (const n of ["list_dir", "read_file", "grep", "syntax_check", "build", "apply_patch", "finish"]) {
      expect(names).toContain(n);
    }
    expect(names).not.toContain("ask_user");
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
