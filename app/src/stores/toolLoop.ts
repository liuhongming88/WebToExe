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
import { useLogStore } from "./log";
import {
  executeTool,
  toolSchemasForModel,
  type ToolCall,
  type ToolContext,
  type ToolResult,
} from "./toolRegistry";
import {
  TEXT_PROTOCOL_PROMPT,
  formatObservation,
  parseToolCalls,
  type ParsedToolCall,
} from "./toolProtocol";
import {
  PLAN_PROTOCOL_PROMPT,
  bumpVersion,
  diffPlans,
  extractPlanFromText,
  planDiffToLog,
  planToSummary,
  type Plan,
} from "./planEvolution";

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
  /** 模块三 · 初始计划；缺省时从空计划起步 */
  initialPlan?: Plan;
  /** 模块三 · 关联的 TaskSpec.id，用于给每次 plan 打标签 */
  taskSpecId?: string | null;
  /** 模块三 · 关掉 PLAN_PROTOCOL_PROMPT 注入（默认开启） */
  disablePlanProtocol?: boolean;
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
  /** 模块三 · 循环结束时的最新计划（从未更新则为 initialPlan 或 null） */
  plan: Plan | null;
  /** 模块三 · 循环期间发生过的所有 plan 演进（含版本变化） */
  planHistory: Plan[];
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
 * 模块三 · 计划跟踪器：把「从回复抽 plan → 归一化 → diff → 打 trace → 推流到左栏 log」
 * 收敛成一个可复用单元，两个工具循环共用。日志失败绝不影响主流程。
 */
function createPlanTracker(taskSpecId: string | null, initial: Plan | null) {
  const history: Plan[] = initial ? [initial] : [];
  let current: Plan | null = initial;
  return {
    get current() {
      return current;
    },
    get history() {
      return history;
    },
    /** 从模型文本回复里抽取计划；无变化返回 false */
    ingest(replyText: string, turn: number): boolean {
      const parsed = extractPlanFromText(replyText, taskSpecId);
      if (!parsed) return false;
      const next = bumpVersion(current, parsed);
      const diff = diffPlans(current, next);
      if (diff.empty && current && current.version === next.version) return false;
      current = next;
      history.push(next);
      traceEvent("plan", true, `plan_v${next.version}_turn${turn}`, {
        summary: planToSummary(next),
        reason: next.reason,
      });
      try {
        const log = useLogStore();
        for (const line of planDiffToLog(diff, next.reason)) {
          log.push("ORCHESTRATOR", line, next.steps.some((s) => s.status === "blocked") ? "warn" : "info");
        }
      } catch {
        /* 单测 / 非 Pinia 环境忽略 */
      }
      return true;
    },
  };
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
  const systemText = opts.disablePlanProtocol
    ? opts.system
    : `${opts.system.trim()}\n\n${PLAN_PROTOCOL_PROMPT}`.trim();
  const messages: ModelMessage[] = [
    { role: "system", content: systemText },
    { role: "user", content: opts.user },
  ];
  const tools = toolSchemasForModel();
  const steps: ModelToolStep[] = [];
  const planTaskId = opts.taskSpecId ?? opts.initialPlan?.taskSpecId ?? null;
  const tracker = createPlanTracker(planTaskId, opts.initialPlan ?? null);
  let model = "";
  let failures = 0;
  /** 统一出口：记录 trace 后再返回 */
  const done = (r: Omit<ModelToolLoopResult, "plan" | "planHistory">): ModelToolLoopResult => {
    const full: ModelToolLoopResult = { ...r, plan: tracker.current, planHistory: tracker.history };
    traceEvent("finish", full.ok, full.stopReason, {
      steps: full.steps.length,
      model: full.model,
      planVersion: full.plan?.version ?? 0,
    });
    return full;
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
    tracker.ingest(r.content ?? "", turn);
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

// -----------------------------------------------------------------------------
// 模块一 · 文本协议 ReAct 循环（兼容不支持 function calling 的网页 AI 通道）
// -----------------------------------------------------------------------------

export interface TextChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** 只吃文本、只回文本的模型通道；RPA 网页、DSH 兜底都属于此类 */
export type TextChatFn = (messages: TextChatMessage[]) => Promise<string>;

export interface TextToolLoopOptions extends ToolContext {
  /** 基础 system Prompt（会拼上工具协议说明 + Plan 协议） */
  system: string;
  user: string;
  chat: TextChatFn;
  /** 最多往返轮数（默认 6，硬上限 16） */
  maxTurns?: number;
  /** 单条工具结果回灌上限（默认 6000 字符） */
  maxObservationChars?: number;
  /** 连续工具失败上限（默认 3，达到即 tool_error 停止） */
  maxConsecutiveFailures?: number;
  /** 模块三 · 初始计划 */
  initialPlan?: Plan;
  /** 模块三 · TaskSpec.id */
  taskSpecId?: string | null;
  /** 模块三 · 关闭 Plan 协议（默认开启） */
  disablePlanProtocol?: boolean;
}

export interface TextToolStep {
  turn: number;
  call: ParsedToolCall;
  result: ToolResult;
}

export type TextLoopStopReason =
  | "finish"
  | "final"
  | "max_turns"
  | "tool_error"
  | "needs_user"
  | "chat_failed"
  | "malformed";

export interface TextToolLoopResult {
  ok: boolean;
  stopReason: TextLoopStopReason;
  /** 模型最后一轮的非工具文本（若最终给出代码块，此字段承载代码） */
  content: string;
  /** 完整对话历史，方便上层继续或复盘 */
  messages: TextChatMessage[];
  steps: TextToolStep[];
  /** 模块三 · 循环结束时的最新计划 */
  plan: Plan | null;
  /** 模块三 · 循环期间的全部 plan 演进 */
  planHistory: Plan[];
}

/**
 * 真·Plan→Act→Observe 循环：
 * ① 模型给文本 → ② 平台解析 plan + tool JSON → ③ 执行工具 →
 * ④ 观察结果作为新 user 消息 → ⑤ 再问模型。
 * 停止条件：finish 调用 / 模型给出非工具最终回答 / 连续工具失败 / 步数上限。
 */
export async function runTextToolLoop(opts: TextToolLoopOptions): Promise<TextToolLoopResult> {
  const maxTurns = Math.max(1, Math.min(16, opts.maxTurns ?? 6));
  const maxObsChars = Math.max(500, Math.min(20000, opts.maxObservationChars ?? 6000));
  const maxConsecFail = Math.max(1, opts.maxConsecutiveFailures ?? 3);
  const protocol = opts.disablePlanProtocol
    ? TEXT_PROTOCOL_PROMPT
    : `${TEXT_PROTOCOL_PROMPT}\n\n${PLAN_PROTOCOL_PROMPT}`;
  const systemFull = `${opts.system.trim()}\n\n${protocol}`.trim();
  const messages: TextChatMessage[] = [
    { role: "system", content: systemFull },
    { role: "user", content: opts.user },
  ];
  const steps: TextToolStep[] = [];
  const planTaskId = opts.taskSpecId ?? opts.initialPlan?.taskSpecId ?? null;
  const tracker = createPlanTracker(planTaskId, opts.initialPlan ?? null);
  let consecFail = 0;

  const done = (r: Omit<TextToolLoopResult, "plan" | "planHistory">): TextToolLoopResult => {
    const full: TextToolLoopResult = { ...r, plan: tracker.current, planHistory: tracker.history };
    traceEvent("finish", full.ok, `text_loop:${full.stopReason}`, {
      steps: full.steps.length,
      planVersion: full.plan?.version ?? 0,
    });
    return full;
  };

  for (let turn = 1; turn <= maxTurns; turn++) {
    let reply: string;
    try {
      reply = await opts.chat(messages);
    } catch (e) {
      return done({
        ok: false,
        stopReason: "chat_failed",
        content: (e as Error)?.message ?? "模型通道异常",
        messages,
        steps,
      });
    }
    const replyText = String(reply ?? "");
    messages.push({ role: "assistant", content: replyText });
    tracker.ingest(replyText, turn);
    const parsed = parseToolCalls(replyText);

    if (!parsed.calls.length) {
      // 模型没调用工具 = 给出最终回答（代码或说明）
      const nonTool = replyText.trim();
      return done({
        ok: nonTool.length > 0,
        stopReason: nonTool ? "final" : "malformed",
        content: nonTool,
        messages,
        steps,
      });
    }

    let observed = "";
    for (const call of parsed.calls) {
      const toolCall: ToolCall = { name: call.name, args: call.args };
      const result = await executeTool(toolCall, opts);
      steps.push({ turn, call, result });
      traceEvent("tool", result.ok, `text:${call.name}`, {
        turn,
        source: call.source,
        code: result.error?.code,
        elapsedMs: result.elapsedMs,
      });
      const payload = result.ok ? result.data : result.error;
      const block = formatObservation(call, result.ok, payload);
      observed += (observed ? "\n\n" : "") + truncate(block, maxObsChars);

      if (call.name === "finish" && result.ok) {
        const data = result.data as { summary?: string } | undefined;
        return done({
          ok: true,
          stopReason: "finish",
          content: data?.summary ?? "完成",
          messages,
          steps,
        });
      }
      if (result.error?.code === "TOOL_UNAVAILABLE") {
        return done({
          ok: false,
          stopReason: "needs_user",
          content: result.error.message,
          messages,
          steps,
        });
      }
      if (!result.ok) consecFail++;
      else consecFail = 0;
    }

    if (consecFail >= maxConsecFail) {
      return done({
        ok: false,
        stopReason: "tool_error",
        content: `连续 ${consecFail} 次工具调用失败，已停止文本工具循环`,
        messages,
        steps,
      });
    }

    messages.push({ role: "user", content: observed });
  }

  return done({
    ok: false,
    stopReason: "max_turns",
    content: "达到文本工具循环轮数上限",
    messages,
    steps,
  });
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}\n…（观察结果已截断，共 ${s.length} 字符）` : s;
}
