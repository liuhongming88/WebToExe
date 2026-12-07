// P1-3 模型工具循环集成测试：用脚本化模型 + 内存项目，真实驱动五个工具闭环。
import { describe, expect, it, vi, beforeEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { circuitBreakerAdvice, isLongInstruction, lightStableSignature } from "../src/stores/toolLoop";
import { useDevmodeStore } from "../src/stores/devmode";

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
import { useRunStateStore } from "../src/stores/runState";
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

  it("工具步骤统一经 runState store 留痕，并只在里程碑提交快照", async () => {
    setActivePinia(createPinia());
    useDevmodeStore().enabled = true;
    const rs = useRunStateStore();
    rs.create("读取项目源码", "code");
    const save = vi.spyOn(rs, "save").mockResolvedValue(null);
    const chat = scripted([
      { calls: [{ name: "list_dir", args: {} }] },
      { calls: [{ name: "read_file", args: { path: "src/main.cpp" } }] },
      { calls: [{ name: "grep", args: { pattern: "main" } }] },
      { calls: [{ name: "finish", args: { summary: "读完了" } }] },
    ]);

    const result = await runModelToolLoop({ system: "sys", user: "读取入口", root: "D:/proj", chat });

    expect(result.ok).toBe(true);
    expect(rs.current?.steps.map((step) => step.action)).toEqual(["list_dir", "read_file", "grep", "finish"]);
    expect(save).toHaveBeenCalledTimes(1);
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
    expect(r.content).toMatch(/工具调用已尝试 \d+\/3 次/);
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

  it("上下文预算耗尽 → budget 熔断（元问题不会无界思考烧 token）", async () => {
    let calls = 0;
    const chat: ModelChatFn = async () => {
      calls++;
      return {
        ok: true,
        content: "",
        tool_calls: [{ id: `c${calls}`, name: "list_dir", arguments: "{}" }],
        model: "fake",
      };
    };
    const r = await runModelToolLoop({
      system: "sys",
      user: "x".repeat(25000),
      root: "D:/proj",
      language: "cpp",
      chat,
      maxContextChars: 20000,
      maxTurns: 20,
    });
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("budget");
    expect(r.content).toContain("上下文预算");
    // 首轮就超预算：一次模型调用都不该发生
    expect(calls).toBe(0);
  });

  it("连续重复同一批成功工具调用 → no_progress 熔断（不陪模型原地打转）", async () => {
    const chat = scripted([{ calls: [{ name: "list_dir", args: {} }] }]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "看看这个项目",
      root: "D:/proj",
      language: "cpp",
      chat,
      maxTurns: 12,
    });
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("no_progress");
    expect(r.steps).toHaveLength(3);
  });

  it("连续多轮只调工具、不输出结论文本（调用签名每轮都变）→ 静默马拉松熔断，而非 max_turns 空转", async () => {
    // 复现「平台分析项目循环致死」：模型每轮换一个文件读（签名每轮都变 → 绕过
    // noProgressStreak 的「同签名」判据），且 never 输出正文。readOnlyLane 走只读
    // 授权（跳过只读空转判据），唯一能收口的必须是「连续 N 轮无结论文本」这一熔断。
    const chat = scripted(
      Array.from({ length: 12 }, (_, i) => ({
        calls: [{ name: "list_dir", args: { prefix: `src/mod_${i}` } }],
      })),
    );
    const r = await runModelToolLoop({
      system: "sys",
      user: "分析这个项目",
      root: "D:/proj",
      language: "cpp",
      chat,
      maxTurns: 12,
      allowedTools: new Set(["list_dir", "read_file", "grep"]),
    });
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("no_progress");
    // 阈值 8 → 第 8 轮收口、执行了 7 轮工具；绝不能跑到 max_turns=12
    expect(r.steps.length).toBeGreaterThanOrEqual(6);
    expect(r.steps.length).toBeLessThan(12);
  });

  it("只读分析通道：模型每轮输出正文但从不给结论、不 finish（话痨打转）→ 无收敛熔断，而非 max_turns 空转", async () => {
    // 复现「有正文版的循环致死」：readOnlyLane 下 readOnlyTurns 被有意跳过（分析本就只读），
    // noProgressStreak 因「签名每轮都变」不触发，SILENT 因「每轮都有正文（>60 字）」清零。
    // 唯一能收口的必须是「连续 N 轮无产物级推进」的无收敛熔断。
    const blather = (i: number) =>
      `继续核查模块 ${i} 的导入导出、类型引用与依赖闭环。这部分和前面几个模块结构相似，` +
      `我需要再完整核对一遍所有调用点与实现，确认没有遗漏或悬空引用，再决定下一步，请稍等。`;
    const chat = scripted(
      Array.from({ length: 14 }, (_, i) => ({
        content: blather(i),
        calls: [{ name: "list_dir", args: { prefix: `src/mod_${i}` } }],
      })),
    );
    const r = await runModelToolLoop({
      system: "sys",
      user: "分析这个项目",
      root: "D:/proj",
      language: "cpp",
      chat,
      maxTurns: 14,
      allowedTools: new Set(["list_dir", "read_file", "grep"]),
    });
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("no_progress");
    // 阈值 8 → 第 8 轮收口、执行了 7 轮工具；绝不能跑到 max_turns=14
    expect(r.steps.length).toBeGreaterThanOrEqual(6);
    expect(r.steps.length).toBeLessThan(14);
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

describe("runModelToolLoop · 第4条 MCP 动态挂载", () => {
  // dsh_market_search / scavenge_skill 仅开发者模式可见；MCP 动态挂载属开发者模式能力。
  beforeEach(() => {
    setActivePinia(createPinia());
    useDevmodeStore().enabled = true;
  });
  it("PDF 需求 → 自动展开 dsh_market_search + invoke_plugin（无需先 load_tool）", async () => {
    let captured: string[] = [];
    const chat: ModelChatFn = async (_msg, tools) => {
      captured = tools.map((t) => t.function?.name ?? "");
      return { ok: true, content: "done", tool_calls: [], model: "fake" };
    };
    await runModelToolLoop({ system: "sys", user: "帮我解析这个 PDF 文件提取内容", chat });
    expect(captured).toContain("dsh_market_search");
    expect(captured).toContain("invoke_plugin");
    // 未命中的其它 on-demand 工具不展开（渐进披露保持）
    expect(captured).not.toContain("search_prompt_template");
  });

  it("普通代码需求 → 不额外展开社区 MCP 工具", async () => {
    let captured: string[] = [];
    const chat: ModelChatFn = async (_msg, tools) => {
      captured = tools.map((t) => t.function?.name ?? "");
      return { ok: true, content: "done", tool_calls: [], model: "fake" };
    };
    await runModelToolLoop({ system: "sys", user: "写一个打地鼠游戏", chat });
    expect(captured).not.toContain("dsh_market_search");
    expect(captured).not.toContain("invoke_plugin");
  });

  it("专业模式（pluginInstall:false）→ 不挂载 MCP 工具，提示词也不点名插件市场（工具与提示词一致）", async () => {
    useDevmodeStore().enabled = false; // 专业模式：dsh/scavenge 既不可见，提示词也不得点名
    let toolsCaptured: string[] = [];
    let systemCaptured = "";
    const chat: ModelChatFn = async (msg, tools) => {
      toolsCaptured = tools.map((t) => t.function?.name ?? "");
      systemCaptured = String(msg[0]?.content ?? "");
      return { ok: true, content: "done", tool_calls: [], model: "fake" };
    };
    await runModelToolLoop({
      system: "sys",
      user: "帮我解析这个 PDF 文件提取内容",
      chat,
      pluginInstall: false,
    });
    expect(toolsCaptured).not.toContain("dsh_market_search");
    expect(systemCaptured).not.toContain("dsh_market_search");
    expect(systemCaptured).not.toContain("scavenge_skill");
  });
});

describe("runModelToolLoop · 多轮上下文与真实构建终态", () => {
  it("历史消息注入 system 与当前需求之间，窗口放宽为最近 20 条、每条 6000 字符（总量预算保护）", async () => {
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
    expect(seen).toHaveLength(18); // system + 16 条历史（<20 全留） + 当前 user
    expect(seen[0].role).toBe("system");
    expect(seen[1].content).toBe("message 0");
    expect(seen[16].content).toHaveLength(5000); // 最后一条历史 5000 字符 < 6000 不裁
    expect(seen[17]).toMatchObject({ role: "user", content: "当前需求" });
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
      { content: '```plan\n{"version":1,"reason":"这个需求怎么完成","goal":"产出可编译程序","deliverable":"app.exe","acceptance":[{"text":"编译通过","met":true}],"path":[{"step":"写入口","how":"write_file","verify":"编译通过"}],"steps":[{"id":"s1","title":"写入口","status":"done"}]}\n```' },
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
      // ① 长指令：先输出 Plan JSON 围栏（第 2 条硬强制语义：先规划再执行；status=done 视计划已落地）
      { content: '```plan\n{"version":1,"reason":"先规划再执行","steps":[{"id":"s1","title":"写入口","status":"done"}]}\n```' },
      // ② 写入源码
      { calls: [{ name: "write_file", args: { code: "int main(){return 0;}" } }] },
      // ③ 模型以为完成，只回文本（无工具）→ 平台应拦截，不提前 final
      { content: "代码已写好" },
      // ④ 平台 nudge 后，模型继续调 compile
      { calls: [{ name: "compile", args: {} }] },
      // ⑤ 编译完成 → finish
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
      { content: '```plan\n{"version":1,"reason":"这个需求怎么完成","goal":"产出可编译程序","deliverable":"app.exe","acceptance":[{"text":"编译通过","met":true}],"path":[{"step":"写入口","how":"write_file","verify":"编译通过"}],"steps":[{"id":"s1","title":"写入口","status":"doing"}]}\n```' },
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
    // 语义变更（并行会话）：自动推进预算耗尽后不再「带警告放行」，而是诚实失败。
    // 未执行的步骤绝不能包装成成功——与 L6 验收反推同一口径。
    expect(r.ok).toBe(false);
    expect(r.stopReason).toBe("plan_failed");
    expect(r.content).toContain("永远做不完");
    const nudges = r.messages.filter((m) => String(m.content).includes("【计划未完成】"));
    expect(nudges).toHaveLength(2);
  });

  it("步骤失败先反思重规划（Reflection）：回灌「反思重规划」提示，而不是立即中断", async () => {
    const chat = scripted([
      {
        content: planFence([{ id: "s1", title: "执行删除", status: "doing" }]),
        calls: [{ name: "read_file", args: { path: "no_such.cpp" } }],
      },
      { calls: [{ name: "read_file", args: { path: "no_such.cpp" } }] },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "删除文件 D:\\proj\\junk.dat",
      root: "D:/proj",
      language: "cpp",
      chat,
    });
    // 第一次 step_failed 被 Reflection 接住：回灌「反思重规划」提示，让主脑放弃旧方案重新 Plan
    const reflect = r.messages.filter(
      (m) => m.role === "user" && String(m.content).includes("反思重规划"),
    );
    expect(reflect).toHaveLength(1);
    expect(String(reflect[0].content)).toContain("放弃刚才的思路");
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

describe("runModelToolLoop · 失败自省引导", () => {
  it("工具失败后回灌「失败自省」，要求先分析原因再动手", async () => {
    const chat = scripted([
      { calls: [{ name: "read_file", args: { path: "no_such.cpp" } }] },
      { calls: [{ name: "finish", args: { summary: "ok" } }] },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "读取不存在文件",
      root: "D:/proj",
      language: "cpp",
      chat,
    });
    // read_file 读不存在文件 → 工具失败 → 自省引导被推入 user 消息
    const selfReflect = r.messages.find(
      (m) => m.role === "user" && m.content.includes("失败自省"),
    );
    expect(selfReflect).toBeDefined();
    expect(selfReflect!.content).toContain("定位根因");
    // 失败步骤确实记入 steps
    const failed = r.steps.find((s) => s.call.name === "read_file");
    expect(failed?.result.ok).toBe(false);
  });

  it("自省引导最多推 2 次，避免失败反复时刷屏", async () => {
    const chat = scripted([
      { calls: [{ name: "read_file", args: { path: "no_such.cpp" } }] },
      { calls: [{ name: "read_file", args: { path: "no_such2.cpp" } }] },
      { calls: [{ name: "read_file", args: { path: "no_such3.cpp" } }] },
      { calls: [{ name: "finish", args: { summary: "ok" } }] },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "连续失败",
      root: "D:/proj",
      language: "cpp",
      chat,
    });
    const reflects = r.messages.filter(
      (m) => m.role === "user" && m.content.includes("失败自省"),
    );
    expect(reflects.length).toBeLessThanOrEqual(2);
  });
});

describe("runModelToolLoop · 第2条 Plan-and-Execute 硬强制", () => {
  it("isLongInstruction：识别先/再/然后复合指令，短句不误判", () => {
    expect(isLongInstruction("先分析，再写一个 Hello World，编译出 EXE")).toBe(true);
    expect(isLongInstruction("第一步写入口，第二步编译，最后验证")).toBe(true);
    expect(isLongInstruction("1. 创建文件 2. 编译 3. 运行")).toBe(true);
    expect(isLongInstruction("先截图，再点击")).toBe(false); // 太短
    expect(isLongInstruction("修复")).toBe(false);
    expect(isLongInstruction("写一个 Hello World 并编译")).toBe(false); // 无先/再/步骤号
  });

  it("长指令且模型未输出 plan 直接调工具 → 结构化打回一次，最终仍走完", async () => {
    const chat = scripted([
      // ① 模型违反：直接 write_file，没先出 plan → 被硬强制打回（不执行）
      { calls: [{ name: "write_file", args: { code: "int main(){return 0;}" } }] },
      // ② 打回后模型出 plan → 平台推「执行第一步」
      { content: '```plan\n{"version":1,"reason":"补计划","steps":[{"id":"s1","title":"写入口","status":"done"}]}\n```' },
      // ③ 然后继续 write_file
      { calls: [{ name: "write_file", args: { code: "int main(){return 0;}" } }] },
      // ④ finish 收尾
      { calls: [{ name: "finish", args: { summary: "完成" } }] },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "先分析，再写一个 Hello World，编译出 EXE",
      root: "D:/proj",
      language: "cpp",
      expectBuild: false,
      chat,
    });
    // 模型收到了「计划硬强制」打回
    expect(r.messages.some((m) => m.role === "user" && m.content.includes("计划硬强制"))).toBe(true);
    // 打回后模型补了 plan → 平台推「计划已就绪」；最终 write→finish 走完
    expect(r.messages.some((m) => m.role === "user" && m.content.includes("计划已就绪"))).toBe(true);
    expect(r.ok).toBe(true);
  });

  it("模型已输出 plan（首轮）→ 不再打回，正常推进", async () => {
    const chat = scripted([
      // ① 先出完整「需求完成方案」（合法：goal/deliverable/acceptance/path 齐全，status=done 视计划已落地）
      { content: '```plan\n{"version":1,"reason":"这个需求怎么完成","goal":"产出可编译程序","deliverable":"app.exe","acceptance":[{"text":"编译通过","met":true}],"path":[{"step":"写入口","how":"write_file","verify":"编译通过"}],"steps":[{"id":"s1","title":"写入口","status":"done"}]}\n```' },
      // ② 执行
      { calls: [{ name: "write_file", args: { code: "int main(){return 0;}" } }] },
      // ③ finish
      { calls: [{ name: "finish", args: { summary: "完成" } }] },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "先分析，再写一个 Hello World，编译出 EXE",
      root: "D:/proj",
      language: "cpp",
      expectBuild: false,
      chat,
    });
    // 模型合法先出 plan → 不应有「计划硬强制」打回
    expect(r.messages.some((m) => m.role === "user" && m.content.includes("计划硬强制"))).toBe(false);
    expect(r.ok).toBe(true);
  });
});

describe("runModelToolLoop · 需求完成级（从执行者→策划者）", () => {
  const PLAN_FALSE =
    '```plan\n{"version":1,"reason":"这个需求怎么完成","goal":"产出可编译程序","deliverable":"app.exe","acceptance":[{"text":"编译通过","met":false}],"path":[{"step":"写入口","how":"write_file","verify":"编译通过"}],"steps":[{"id":"s1","title":"写入口","status":"done"}]}\n```';
  const PLAN_TRUE =
    '```plan\n{"version":2,"reason":"这个需求怎么完成","goal":"产出可编译程序","deliverable":"app.exe","acceptance":[{"text":"编译通过","met":true}],"path":[{"step":"写入口","how":"write_file","verify":"编译通过"}],"steps":[{"id":"s1","title":"写入口","status":"done"}]}\n```';

  it("首回合只给旧式 steps-only plan（缺 goal/acceptance）→ 打回一次列出缺项，补全后放行", async () => {
    const chat = scripted([
      // ① 旧式 steps-only plan：缺 goal/deliverable/acceptance/path → 门禁打回
      { content: '```plan\n{"version":1,"reason":"先规划","steps":[{"id":"s1","title":"写入口","status":"done"}]}\n```' },
      // ② 打回后补全需求完成方案 → 放行
      { content: PLAN_TRUE },
      // ③ 执行
      { calls: [{ name: "write_file", args: { code: "int main(){return 0;}" } }] },
      // ④ finish
      { calls: [{ name: "finish", args: { summary: "完成" } }] },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "先分析，再写一个 Hello World，编译出 EXE",
      root: "D:/proj",
      language: "cpp",
      expectBuild: false,
      maxTurns: 10,
      chat,
    });
    expect(r.ok).toBe(true);
    // 打回消息携带缺项
    expect(
      r.messages.some(
        (m) => m.role === "user" && m.content.includes("方案缺项") && m.content.includes("goal"),
      ),
    ).toBe(true);
  });

  it("acceptance 仍 met:false 时调 finish → 被打回要求继续修；改标 met:true 后放行", async () => {
    const chat = scripted([
      // ① 方案：验收标注未满足（met:false）
      { content: PLAN_FALSE },
      // ② 执行 + 构建
      { calls: [{ name: "write_file", args: { code: "int main(){return 0;}" } }] },
      { calls: [{ name: "compile", args: {} }] },
      // ③ 试图 finish：此时 acceptance 仍 met:false → 验收门禁打回
      { calls: [{ name: "finish", args: { summary: "不应提前成功" } }] },
      // ④ 打回后模型改标 met:true
      { content: PLAN_TRUE },
      // ⑤ 再次 finish → 全部 met:true → 放行
      { calls: [{ name: "finish", args: { summary: "真实构建成功" } }] },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "写码并编译",
      root: "D:/proj",
      language: "cpp",
      expectBuild: true,
      maxTurns: 12,
      waitForBuild: async () => ({ buildId: "b-real", ok: true, durationMs: 1 }),
      chat,
    });
    expect(r.ok).toBe(true);
    expect(r.content).toBe("真实构建成功");
    // 收到过「验收未确认」打回
    expect(
      r.messages.some((m) => m.role === "user" && m.content.includes("验收未确认")),
    ).toBe(true);
  });
});

describe("runModelToolLoop · 自我反思（多步计划收尾）", () => {
  const PLAN2 = (extra = "") =>
    '```plan\n{"version":1,"goal":"产出","steps":[' +
    '{"id":"s1","title":"写入口","status":"done"},' +
    '{"id":"s2","title":"编译","status":"done"}' +
    `${extra}]}\n\`\`\``;

  it("多步计划完成后 finish → 先推一轮反思，确认后才 final", async () => {
    const chat = scripted([
      // ① 两步计划，全部 done（满足 settle）
      { content: PLAN2() },
      // ② finish → 应被反思拦截（break，不直接 return）
      { calls: [{ name: "finish", args: { summary: "初版完成" } }] },
      // ③ 反思后确认无遗漏 → 无工具调用，走 final
      { content: "已核对原始需求，无遗漏。" },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "写一个 hello 并编译验证",
      root: "D:/proj",
      language: "cpp",
      expectBuild: false,
      maxTurns: 8,
      chat,
    });
    // 反思 Prompt 已注入
    expect(r.messages.some((m) => m.role === "user" && m.content.includes("自我反思"))).toBe(true);
    // 第一次 finish 的 summary 没有被当成最终结果；反思确认后才 final
    expect(r.ok).toBe(true);
    expect(r.content).toBe("已核对原始需求，无遗漏。");
  });

  it("反思发现遗漏 → 补回 Plan 步骤并继续推进，补齐后才 final", async () => {
    const chat = scripted([
      { content: PLAN2() },
      { calls: [{ name: "finish", args: { summary: "初版完成" } }] },
      // 反思轮：发现遗漏，补一步 pending
      {
        content:
          '```plan\n{"version":2,"goal":"产出","steps":[' +
          '{"id":"s1","title":"写入口","status":"done"},' +
          '{"id":"s2","title":"编译","status":"done"},' +
          '{"id":"s3","title":"补 README","status":"pending"}]}\n```',
      },
      // 执行补的步骤
      { calls: [{ name: "write_file", args: { code: "# readme" } }] },
      // 把 s3 标 done
      {
        content:
          '```plan\n{"version":3,"goal":"产出","steps":[' +
          '{"id":"s1","title":"写入口","status":"done"},' +
          '{"id":"s2","title":"编译","status":"done"},' +
          '{"id":"s3","title":"补 README","status":"done"}]}\n```',
      },
      // 二次 finish（reflected 已 true → 放行）
      { calls: [{ name: "finish", args: { summary: "补充完成" } }] },
    ]);
    const r = await runModelToolLoop({
      system: "sys",
      user: "写程序并附带说明文档",
      root: "D:/proj",
      language: "cpp",
      expectBuild: false,
      maxTurns: 12,
      chat,
    });
    expect(r.ok).toBe(true);
    expect(r.content).toBe("补充完成");
  });
});

describe("P1 熔断自愈出口与轻量签名", () => {
  it("只有 budget / no_progress 给出口，其他 stopReason 返回 null", () => {
    expect(circuitBreakerAdvice("canceled")).toBeNull();
    expect(circuitBreakerAdvice("tool_error", "x")).toBeNull();
    expect(circuitBreakerAdvice("max_turns", "x")).toBeNull();

    const budget = circuitBreakerAdvice("budget", "累计 120000 字符");
    expect(budget?.reason).toBe("budget");
    expect(budget?.cause).toContain("120000");
    expect(budget?.actions.map((a) => a.id)).toEqual([
      "narrow",
      "switch-model",
      "resume-checkpoint",
    ]);

    const stuck = circuitBreakerAdvice("no_progress", "连续 3 轮重复 list_dir");
    expect(stuck?.title).toContain("原地打转");
    expect(stuck?.actions).toHaveLength(3);
  });

  it("轻量签名：同构结果一致、不同结果可分，且长文本不会按全文展开", () => {
    const a = { ok: true, files: ["a.cpp", "b.cpp"], note: "x".repeat(5000) };
    const b = { note: "x".repeat(5000), files: ["a.cpp", "b.cpp"], ok: true };
    expect(lightStableSignature(a)).toBe(lightStableSignature(b));
    expect(lightStableSignature({ ok: false })).not.toBe(lightStableSignature({ ok: true }));

    const big = lightStableSignature({ code: "y".repeat(200_000) });
    // 长度 + hash，不带原文：体积恒定且可比较
    expect(big.length).toBeLessThan(40);
    expect(big).toBe(lightStableSignature({ code: "y".repeat(200_000) }));
    expect(big).not.toBe(lightStableSignature({ code: "y".repeat(199_999) }));
  });
});
