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
  useAutoScavengeStore,
  type GithubCandidate,
} from "./autoScavenge";
import { rescueArguments, salvageToolCalls } from "./toolSalvage";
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
  /**
   * V8.0 收尾：任务需要产出构建产物（EXE）时置 true。
   * 模型写入源码（write_file/apply_patch）成功却提前 final（未调用 compile）时，
   * 不再直接收尾，而是自动把状态推入下一轮推理，强制模型调用 compile 完成构建验证；
   * 编译成功后再由模型调 finish。最多自动推进 2 次，仍无 compile 则抛出「无法自动完成构建」。
   */
  expectBuild?: boolean;
  /**
   * V8.0 能力缺口自主补全：scavenge_skill 返回 awaiting 时回调（黄卡【允许/拒绝】）。
   * 返回 true=已安装并热重载（循环继续下一轮，模型带新工具重试），false=用户拒绝（降级 needs_user）。
   * 缺省回退到 autoScavenge store 的 Promise 化黄卡。
   */
  onCapabilityGap?: (info: {
    keyword: string;
    repo: GithubCandidate;
    task: string;
  }) => Promise<boolean>;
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
  /** V8.0 收尾：本轮是否已写入源码 / 已编译 / 已自动推进次数 */
  let wroteSource = false;
  let compiled = false;
  let buildNudges = 0;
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
    // 步骤 3 · Tool Call 救援：免费池小模型常把调用写成围栏 JSON / 半截 JSON / 纯文本，
    // 网关严格解析后 tool_calls 为空。此时先兜底还原，还原不出来才按 final 收尾。
    let calls = r.tool_calls ?? [];
    if (!calls.length) {
      const rescue = salvageToolCalls(r.content ?? "");
      if (rescue.calls.length) {
        calls = rescue.calls;
        traceEvent("tool", true, "salvage_tool_calls", {
          turn,
          strategy: rescue.strategy,
          count: calls.length,
        });
        try {
          useLogStore().push("ORCHESTRATOR", `🔧 工具调用救援（${rescue.strategy}）：${rescue.note}`, "warn");
        } catch {
          /* 单测 / 非 Pinia 环境忽略 */
        }
      }
    }
    if (!calls.length) {
      const content = (r.content ?? "").trim();
      // V8.0 收尾：write 后未编译且 expectBuild → 自动推下一轮强制编译，绝不提前 final。
      // 这是「复合指令（先分析再写码 → 编译 → EXE）干一半就停」的根治：
      // 模型写完源码若不再调工具，平台替它把「继续构建」推回去，直到 compile+finish。
      if (opts.expectBuild && wroteSource && !compiled) {
        if (buildNudges < 2) {
          buildNudges++;
          messages.push({
            role: "user",
            content:
              "【继续构建】你已写入源码但尚未调用 compile。请立即调用 compile 完成本地构建验证；编译失败则按报错继续修复，成功后调用 finish 收尾。不要输出代码块，直接调用工具。",
          });
          continue;
        }
        return done({
          ok: false,
          stopReason: "tool_error",
          content: "已写入源码但模型多次未调用 compile，无法自动完成构建（已停止，请人工检查）",
          model,
          steps,
          messages,
        });
      }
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
      // 参数容错：半截 JSON / 尾随逗号 / 单引号 / 同义词键（content→code）都先整形一次
      const argText = rescueArguments(c.arguments ?? "", c.name);
      const call: ToolCall = { name: c.name, args: parseArgs(argText) };
      let result: ToolResult;
      if (argText && !argText.trim().startsWith("{")) {
        result = badArgsResult(c.name, "工具参数不是合法 JSON 对象");
      } else if ((c.name === "compile" || c.name === "build") && !wroteSource) {
        // Bug2 执行时序错乱修复：compile/build 必须先等源码落盘（write_file/apply_patch）。
        // 模型若在 analyze_ui_style / list_dir 等前置分析步骤未完成时就调用 compile，
        // 平台绝不提前触发真实构建（否则会在空目录或旧产物上误编译），
        // 而是结构化打回让模型先写码，严格按 plan 步骤顺序推进。
        result = {
          ok: false,
          tool: c.name,
          error: {
            code: "EXEC_FAILED",
            message:
              "构建顺序错误：还没有写入源码。请先调用 write_file / apply_patch 落盘可编译源码，再调用 compile。平台已跳过本次构建，避免在旧产物上误编译。",
          },
          elapsedMs: 0,
        };
      } else {
        result = await executeTool(call, opts);
      }
      steps.push({ turn, call, result });
      // V8.0 收尾：追踪写入 / 编译标志，供 final 分支决定是否自动推进构建。
      // compiled 只认「真正触发成功的构建」——被门禁拦下或失败的 compile 不置位，
      // 这样 expectBuild 的自动推进仍能在「写完源码但没编译成」时把任务推回模型。
      if (c.name === "write_file" || c.name === "apply_patch") wroteSource = true;
      if ((c.name === "compile" || c.name === "build") && result.ok) compiled = true;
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

      // V8.0 能力缺口自主补全：scavenge_skill 返回 awaiting → 黄卡【允许/拒绝】。
      // 允许并安装 → 回灌「已安装，请继续」+ 继续下一轮（模型带新工具重试）；
      // 拒绝 → 降级 needs_user（不提前终止原任务，交上层提示）。
      if (result.ok && (result.data as { status?: string } | undefined)?.status === "awaiting") {
        const data = result.data as {
          keyword: string;
          repo: GithubCandidate;
          task?: string;
        };
        const store = useAutoScavengeStore();
        const installed = await (opts.onCapabilityGap
          ? opts.onCapabilityGap({ keyword: data.keyword, repo: data.repo, task: data.task ?? "" })
          : store.requestGithubInstall(data.keyword, data.repo, data.task ?? ""));
        if (installed) {
          messages[messages.length - 1] = {
            role: "tool",
            tool_call_id: c.id,
            name: c.name,
            content: JSON.stringify({ ok: true, status: "installed", note: "已安装并热重载，请带着新技能继续原任务" }),
          };
          failures = 0;
          break; // 跳出本轮 tool_calls，外层 for 继续下一轮
        }
        return done({
          ok: false,
          stopReason: "needs_user",
          content: "用户拒绝了技能安装，任务降级（可手动搜索替代方案）",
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
