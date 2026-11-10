// P1-3 模型工具循环：把「模型 tool_calls」与 Tool Registry 真正接起来。
//
// 一轮循环 = 模型返回 tool_calls → 平台逐个执行本地工具 → 把结构化结果按 OpenAI
// tool 消息回灌 → 模型继续。直到模型不再调用工具（给出最终文本）、达到步数上限，
// 或工具明确不可用（需要用户介入）。
//
// 通道策略：网页 AI（RPA）只吃文本代码块，本循环只用于 API / 副脑通道；
// 网关不支持 function calling 时会返回空 tool_calls，循环自然以 final 结束（内容为空则降级）。
import { api } from "../api/invoke";
import { traceEvent } from "./trace";
import {
  executeTool,
  toolSchemasForModel,
  type ToolCall,
  type ToolContext,
  type ToolResult,
} from "./toolRegistry";

export interface ModelMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** assistant 消息回灌给模型时保留原始 tool_calls */
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  name?: string;
}

export interface ModelChatResponse {
  ok: boolean;
  content: string;
  tool_calls: Array<{ id: string; name: string; arguments: string }>;
  model: string;
  note?: string;
}

export type ModelChatFn = (
  messages: unknown[],
  tools: unknown[],
  maxTokens?: number,
) => Promise<ModelChatResponse>;

export interface ModelToolLoopOptions extends ToolContext {
  system: string;
  user: string;
  /** 最多往返轮数（默认 6） */
  maxTurns?: number;
  maxTokens?: number;
  /** 单条工具结果回灌上限（字符，默认 6000） */
  maxToolChars?: number;
  /** 可注入的模型通道（单测用；默认 api.chatWithTools） */
  chat?: ModelChatFn;
}

export interface ModelToolStep {
  turn: number;
  call: ToolCall;
  result: ToolResult;
}

export type ModelLoopStopReason = "final" | "max_turns" | "tool_error" | "needs_user" | "chat_failed";

export interface ModelToolLoopResult {
  ok: boolean;
  stopReason: ModelLoopStopReason;
  /** 模型最后一轮文本 */
  content: string;
  model: string;
  steps: ModelToolStep[];
  messages: ModelMessage[];
}

const defaultChat: ModelChatFn = (messages, tools, maxTokens) =>
  api.chatWithTools(messages, tools, maxTokens);

function parseArgs(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function badArgsResult(name: string, message: string): ToolResult {
  return { ok: false, tool: name, error: { code: "BAD_ARGS", message }, elapsedMs: 0 };
}

/** 工具结果 → 回灌内容：只保留 ok / data / error，超长截断（防止撑爆上下文） */
function resultPayload(result: ToolResult, maxChars: number): string {
  const payload = result.ok
    ? { ok: true, data: result.data }
    : { ok: false, error: result.error };
  const text = JSON.stringify(payload);
  return text.length > maxChars
    ? `${text.slice(0, maxChars)}\n…（结果已截断，共 ${text.length} 字符）`
    : text;
}

/**
 * 驱动模型工具循环。
 * - 模型不再返回 tool_calls → final（ok = 内容非空）；
 * - 工具返回 TOOL_UNAVAILABLE → needs_user；
 * - 其它工具失败 → 继续把错误回灌给模型（模型可换工具/换参数），但连续失败过多即 tool_error；
 * - 轮数用尽 → max_turns。
 */
export async function runModelToolLoop(opts: ModelToolLoopOptions): Promise<ModelToolLoopResult> {
  const chat = opts.chat ?? defaultChat;
  const maxTurns = Math.max(1, Math.min(16, opts.maxTurns ?? 6));
  const maxToolChars = Math.max(500, Math.min(20000, opts.maxToolChars ?? 6000));
  const messages: ModelMessage[] = [
    { role: "system", content: opts.system },
    { role: "user", content: opts.user },
  ];
  const tools = toolSchemasForModel();
  const steps: ModelToolStep[] = [];
  let model = "";
  let failures = 0;
  /** 统一出口：记录 trace 后再返回 */
  const done = (r: ModelToolLoopResult): ModelToolLoopResult => {
    traceEvent("finish", r.ok, r.stopReason, { steps: r.steps.length, model: r.model });
    return r;
  };

  for (let turn = 1; turn <= maxTurns; turn++) {
    let r: ModelChatResponse;
    try {
      r = await chat(messages, tools, opts.maxTokens);
    } catch (e) {
      return done({
        ok: false,
        stopReason: "chat_failed",
        content: (e as Error)?.message ?? "模型通道异常",
        model,
        steps,
        messages,
      });
    }
    model = r.model || model;
    const calls = r.tool_calls ?? [];
    if (!calls.length) {
      const content = (r.content ?? "").trim();
      return done({
        ok: !!content,
        stopReason: content ? "final" : "chat_failed",
        content: content || r.note || "模型未返回内容或工具调用",
        model,
        steps,
        messages,
      });
    }

    messages.push({
      role: "assistant",
      content: r.content ?? "",
      tool_calls: calls.map((c) => ({
        id: c.id,
        type: "function" as const,
        function: { name: c.name, arguments: c.arguments || "{}" },
      })),
    });

    for (const c of calls) {
      const call: ToolCall = { name: c.name, args: parseArgs(c.arguments) };
      let result: ToolResult;
      if (c.arguments && !c.arguments.trim().startsWith("{")) {
        result = badArgsResult(c.name, "工具参数不是合法 JSON 对象");
      } else {
        result = await executeTool(call, opts);
      }
      steps.push({ turn, call, result });
      traceEvent("tool", result.ok, c.name, {
        turn,
        code: result.error?.code,
        elapsedMs: result.elapsedMs,
      });
      messages.push({
        role: "tool",
        tool_call_id: c.id,
        name: c.name,
        content: resultPayload(result, maxToolChars),
      });

      // 结束语义：finish 成功 → 直接收尾
      if (c.name === "finish" && result.ok) {
        const data = result.data as { summary?: string } | undefined;
        return done({
          ok: true,
          stopReason: "final",
          content: data?.summary ?? "完成",
          model,
          steps,
          messages,
        });
      }
      if (result.error?.code === "TOOL_UNAVAILABLE") {
        return done({
          ok: false,
          stopReason: "needs_user",
          content: result.error.message,
          model,
          steps,
          messages,
        });
      }
      if (!result.ok) failures++;
      else failures = 0;
    }

    // 连续 4 次工具失败：模型在原地打转，停止并交给上层降级
    if (failures >= 4) {
      return done({
        ok: false,
        stopReason: "tool_error",
        content: "连续多次工具调用失败，已停止工具循环",
        model,
        steps,
        messages,
      });
    }
  }

  return done({
    ok: false,
    stopReason: "max_turns",
    content: "达到工具循环步数上限",
    model,
    steps,
    messages,
  });
}
