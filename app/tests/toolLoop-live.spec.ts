// 真机冒烟（手动，默认 skip）：验证「智能配方」三层化提示词是否让强模型先出推理/plan。
// 用法：LIVE=1 npx vitest run tests/toolLoop-live.spec.ts
// 真实调用 Sensenova 6.8（token.sensenova.cn，免费额度），不写文件、不编译。
import { describe, it, expect } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { DEV_TOOLS_SYSTEM } from "../src/stores/devmode";
import { PLAN_PROTOCOL_PROMPT } from "../src/stores/planEvolution";
import { toolSchemasForModel } from "../src/stores/toolRegistry";

// toolSchemasForModel 的 isToolAvailable 会读 devmode store（read_self_source 等），需 pinia
setActivePinia(createPinia());

const BASE = "https://token.sensenova.cn/v1";
const KEY = "sk-TNDVd9Z7oW6naktxjrj9zrfAxteVTht7";
const MODEL = "sensenova-6.8-flash-lite";

async function chatOnce(system: string, user: string): Promise<{ content: string; plan?: string; usage?: unknown }> {
  const body = {
    model: MODEL,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    temperature: 0.1,
    max_tokens: 2048,
    stream: false,
  };
  const resp = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
  const j = (await resp.json()) as {
    choices: Array<{ message: { content: string } }>;
    usage?: unknown;
  };
  const content = j.choices?.[0]?.message?.content ?? "";
  const plan = content.match(/```plan[\s\S]*?```/)?.[0];
  return { content, plan, usage: j.usage };
}

/** 执行力真机：带工具 schema，验证模型按协议发起 tool_calls（而非只回文本） */
async function chatWithToolsOnce(
  system: string,
  user: string,
  tools: unknown[],
): Promise<{ content: string; tool_calls: Array<{ function?: { name?: string } }> }> {
  const body = {
    model: MODEL,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    tools,
    tool_choice: "auto",
    temperature: 0.1,
    max_tokens: 2048,
    stream: false,
  };
  const resp = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
  const j = (await resp.json()) as {
    choices: Array<{ message: { content?: string; tool_calls?: Array<{ function?: { name?: string } }> } }>;
  };
  const m = j.choices?.[0]?.message ?? {};
  return { content: m.content ?? "", tool_calls: m.tool_calls ?? [] };
}

const live = process.env.LIVE === "1";

describe("真机 · Sensenova 6.8 智能配方冒烟", () => {
  it.runIf(live)("三层化提示词下模型首轮先出推理/plan，而非直接堆代码", async () => {
    const system = `${DEV_TOOLS_SYSTEM}\n\n${PLAN_PROTOCOL_PROMPT}`;
    const user = "写一个 C++ 程序，控制台输出 hello，要求能编译通过。";
    const r = await chatOnce(system, user);
    // 断言模型首轮就输出 plan 围栏 或 推理摘要（判断：三层化让模型先思考）
    const hasPlan = !!r.plan;
    const hasReason =
      r.content.includes("推理") ||
      r.content.includes("规划") ||
      r.content.includes("我先") ||
      r.content.includes("步骤");
    console.log("=== 模型首轮回复（前 1200 字）===");
    console.log(r.content.slice(0, 1200));
    console.log("=== plan 围栏 ===", hasPlan ? r.plan!.slice(0, 200) : "(无)");
    expect(hasPlan || hasReason).toBe(true);
  }, 120_000);

  it.runIf(live)("执行力：模型按协议发起真实工具调用（list_dir），而非只回文本", async () => {
    const system = `${DEV_TOOLS_SYSTEM}\n\n${PLAN_PROTOCOL_PROMPT}`;
    // 直接指令（无需 plan 规划）：模型首轮就该调 list_dir，实证「发起工具调用」。
    const user = "用 list_dir 工具列出 D:/WebToExe 工业级多智能体工作台 的顶层文件与目录。";
    // 全量工具 schema（含 list_dir/read_file 等），真实发给 Sensenova 6.8
    const tools = toolSchemasForModel();
    const r = await chatWithToolsOnce(system, user, tools);
    const names = r.tool_calls.map((c) => c.function?.name ?? "");
    console.log("=== 模型发起的工具调用 ===", JSON.stringify(names));
    console.log("=== 回复前 600 字 ===", r.content.slice(0, 600));
    expect(names.length).toBeGreaterThan(0);
    // 至少命中一个「读/列」类真实工具名（执行力 = 模型真去调工具，不是空谈）
    const real =
      names.includes("list_dir") ||
      names.includes("read_file") ||
      names.includes("search_files") ||
      names.includes("grep") ||
      names.includes("write_file");
    expect(real).toBe(true);
  }, 120_000);
});
