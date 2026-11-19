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
  onDemandToolSummaries,
  toolSchemasForModel,
  type ToolCall,
  type ToolContext,
  type ToolResult,
} from "./toolRegistry";
import {
  detectCapabilityGap,
  gapLogLine,
  gapNudge,
  type CapabilityGap,
} from "../utils/capabilityGap";
import { useTaskProfileStore } from "./taskProfile";

/** V8.3 眼手增强 · Observe-Act-Verify 闭环协议（仅注入，不改工具循环本体）。 */
export const DESKTOP_LOOP_PROMPT = [
  "【桌面操作闭环（眼与手）】需要操作本机桌面应用时，严格遵守 Observe → Act → Verify 三步：",
  "① Observe：先 desktop_snapshot（密集界面用 skeleton=true）或 desktop_find 拿到目标元素的 ref；",
  "② Act：用 desktop_act 按 ref 点击/输入；底层会弹安全确认框，用户允许后才执行；",
  "③ Verify：再 desktop_snapshot 确认界面确实变化；若工具返回 STALE_REF，说明界面已变/ref 过期，",
  "   必须从第 ① 步重新快照拿新 ref，禁止沿用旧 ref 盲目重试。",
  "ref 只在本次快照内有效，界面一变即失效。无 UIA 树的自绘窗口/游戏/画布，改用物理键鼠：",
  "   desktop_pointer 先查鼠标位置与主屏分辨率 → desktop_input（action=click/type/key/hotkey/scroll/drag）按坐标操作；",
  "   需要先把窗口调到前台时用 desktop_input action=focus（title=标题子串）。",
  "物理键鼠同样会弹安全确认框，用户允许后才执行。",
].join("\n");
import {
  useAutoScavengeStore,
  type GithubCandidate,
} from "./autoScavenge";
import { rescueArguments, salvageToolCalls } from "./toolSalvage";
import { honestFailureContent } from "../utils/honestFailure";
import {
  PLAN_PROTOCOL_PROMPT,
  bumpVersion,
  diffPlans,
  extractPlanFromText,
  isPlanSettled,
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
  /** 已裁剪的最近对话与执行摘要；只允许 user / assistant，绝不携带历史工具调用或大段源码。 */
  history?: Array<{ role: "user" | "assistant"; content: string }>;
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
   * 开局即展开的 on-demand 工具名：桌面操作闭环需要模型一上来就能直接调用
   * desktop_snapshot / desktop_input，而不是先 load_tool 多花一轮。
   */
  initialDisclosed?: string[];
  /**
   * 协作式取消：每轮开头调用一次，返回 true 则停止循环并返回 stopReason="canceled"。
   * 放在轮次边界而不是工具内部，保证不会把一次进行中的落盘/编译切成半截。
   */
  shouldStop?: () => boolean;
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

export type ModelLoopStopReason =
  | "final"
  | "max_turns"
  | "tool_error"
  | "needs_user"
  | "chat_failed"
  /** 模型/网关不支持 Function Calling：只输出代码块文本，一次工具都没调 → 交给上层代码块流水线降级 */
  | "no_tool_calling"
  /** 用户取消：每轮开头检查 shouldStop，命中后干净退出（不硬杀进行中的编译） */
  | "canceled";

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

/** 从执行步骤里回溯最近一次工具失败的报错文本，供「诚实失败」结论附上末次错误 */
function lastFailedError(steps: ModelToolStep[]): string | undefined {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const err = steps[i].result?.error as { code?: string; message?: string } | undefined;
    if (err) return [err.code, err.message].filter(Boolean).join(": ") || undefined;
  }
  return undefined;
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
  // 渐进式披露：on-demand 工具只给一行摘要 + 展开指令，完整 schema 由 load_tool 按需拉取。
  // 已在本轮开局展开（initialDisclosed）的工具不再出现在摘要里，否则提示词会自相矛盾。
  const disclosed = new Set<string>(opts.initialDisclosed ?? []);
  const onDemand = onDemandToolSummaries(disclosed);
  const disclosureBlock = [
    "",
    onDemand
      ? [
          "【按需工具（渐进式披露）】以下工具只给摘要，未下发参数定义：",
          onDemand,
          "需要用到其中某个工具时，先调用 load_tool 展开它的完整参数，再调用该工具；不要凭猜测填参数。",
        ].join("\n")
      : "",
    "【结构化错误铁律】当工具返回 ok:false / success:false 时：",
    "① 优先读 error.context.suggestion 与 error.context.file/line 定位问题并定点修复；",
    "② 禁止在错误信息不明确时盲目重复上一次调用；",
    "③ 同一工具连续失败 2 次必须改变策略（换工具 / 先 read_file 确认现状 / 用 load_tool 查参数）。",
    "【能力缺口铁律】报错出现「不是内部或外部命令 / command not found / No module named / Cannot find module」时，",
    "必须按序自救：① auto_install_exe 查本机已装程序 → ② check_env 看可静默安装项 → ③ install_env 安装 → ④ scavenge_skill 找开源替代 → ⑤ dsh_market_search 查插件市场。",
    "禁止原地重复同一条失败命令；禁止未尝试上述路径就判定任务失败或改用假数据糊弄。",
    "",
    DESKTOP_LOOP_PROMPT,
  ]
    .filter(Boolean)
    .join("\n");
  const history = (opts.history ?? [])
    .filter((m) => (m.role === "user" || m.role === "assistant") && m.content.trim())
    .slice(-12)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  const messages: ModelMessage[] = [
    { role: "system", content: `${systemText}${disclosureBlock}` },
    ...history,
    { role: "user", content: opts.user },
  ];
  /** 本次会话已展开的 on-demand 工具（load_tool 写入；每轮据此重算 schema） */
  const toolCtx: ToolContext = { ...opts, disclosedTools: disclosed };
  const steps: ModelToolStep[] = [];
  const planTaskId = opts.taskSpecId ?? opts.initialPlan?.taskSpecId ?? null;
  const tracker = createPlanTracker(planTaskId, opts.initialPlan ?? null);
  let model = "";
  let failures = 0;
  /** V8.0 收尾：本轮是否已写入源码 / 已编译 / 已自动推进次数 */
  let wroteSource = false;
  let compiled = false;
  let buildNudges = 0;
  /** 计划驱动：模型带着未完成步骤提前 finish 时的推进次数 */
  let planNudges = 0;
  /** V8.3 能力缺口自动补位：已推过的缺口实体（同一实体只推一次，防打转）+ 总次数 */
  const nudgedGaps = new Set<string>();
  let gapNudges = 0;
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
    // 协作式取消：轮次边界检查，避免把进行中的落盘 / 编译切成半截
    if (opts.shouldStop?.()) {
      return done({
        ok: false,
        stopReason: "canceled",
        content: "任务已被用户取消",
        model,
        steps,
        messages,
      });
    }
    let r: ModelChatResponse;
    try {
      // 每轮重算：load_tool 展开后，下一轮立即带上完整 schema
      r = await chat(messages, toolSchemasForModel({ disclosed }), opts.maxTokens);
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
          // 思想③：诚实失败——明确无法构造有效结果 + 尝试次数，不返回半成品（保留既有断言短语）
          content: honestFailureContent({
            phase: "自动构建",
            attempts: 2,
            limit: 2,
            note: "源码已写入但模型多次未调用 compile，无法自动完成构建",
          }),
          model,
          steps,
          messages,
        });
      }
      // V8.0 无 Tool Calling 降级：这是「模型/网关不支持 function calling」的可靠兜底。
      // 特征：本轮要产出构建物，但模型从第一轮起就一次工具都没调过，却直接吐了代码块。
      // 此前会当成 final(ok=true) 收尾，上层误判「本轮没落盘 → 跳过编译」，任务静默半途而废。
      // 现在明确返回 no_tool_calling，交给调用方的代码块流水线（写盘 → 编译 → 修复）降级完成。
      if (opts.expectBuild && steps.length === 0 && /```[a-zA-Z0-9_+-]*[ \t]*\r?\n[\s\S]*?```/.test(content)) {
        return done({
          ok: false,
          stopReason: "no_tool_calling",
          content: "当前模型/网关未返回 tool_calls（可能不支持 Function Calling），仅有代码块文本，交由上层代码块流水线降级执行",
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

    let pendingGap: CapabilityGap | null = null;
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
        // V8.0 纯文本拦截（刘总反馈）：粘贴大段纯文本/说明文时模型可能上来就调 compile，
        // 本轮没有任何 write_file/apply_patch 落盘成功 → 明确判定「没有待编译的源码」，
        // 直接拦截并给可读提示，避免在空目录上误编译导致界面状态错乱。
        result = {
          ok: false,
          tool: c.name,
          error: {
            code: "NO_SOURCE_CODE",
            message:
              "当前没有待编译的源码：本轮尚未执行 write_file / apply_patch 落盘任何代码文件。若你只是想分析或提问，直接回复文本即可，无需编译；若要生成程序，请先调用 write_file / apply_patch 落盘可编译源码，再调用 compile。平台已跳过本次构建，避免在空目录或旧产物上误编译。",
          },
          elapsedMs: 0,
        };
      } else {
        result = await executeTool(call, toolCtx);
      }
      steps.push({ turn, call, result });
      // V8.0 收尾：追踪写入 / 编译标志，供 final 分支决定是否自动推进构建。
      // compiled 只认「真正触发成功的构建」——被门禁拦下或失败的 compile 不置位，
      // 这样 expectBuild 的自动推进仍能在「写完源码但没编译成」时把任务推回模型。
      if ((c.name === "write_file" || c.name === "apply_patch") && result.ok) wroteSource = true;
      if (c.name === "compile" || c.name === "build") {
        const data = result.data as { ok?: boolean; durationMs?: number } | undefined;
        // startBuild 的 { buildId } 只代表受理；只有 BuildDone(ok:true) 才算构建成功。
        compiled = result.ok && data?.ok === true && typeof data.durationMs === "number";
      }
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

      // 结束语义：需要构建时，只有真实 BuildDone(ok:true) 才允许 finish。
      if (c.name === "finish" && result.ok) {
        if (opts.expectBuild && wroteSource && !compiled) {
          if (buildNudges >= 2) {
            return done({
              ok: false,
              stopReason: "tool_error",
              // 思想③：诚实失败——构建未成功就不许提前收尾，明示尝试次数与未构造成功
              content: honestFailureContent({
                phase: "构建收尾",
                attempts: 2,
                limit: 2,
                note: "源码已写入但构建尚未成功，模型多次尝试提前收尾",
                lastError: lastFailedError(steps),
              }),
              model,
              steps,
              messages,
            });
          }
          buildNudges++;
          messages.push({
            role: "user",
            content:
              "【构建尚未成功】不能调用 finish 收尾。请根据最近一次 compile 的结构化错误继续修复源码，然后重新 compile；只有收到 ok:true 的真实构建终态后才能 finish。",
          });
          break;
        }
        // 计划驱动执行：模型自己播种的计划还有未结束步骤时，不允许直接 finish。
        // 这是「计划只写在日志里、执行却随心所欲」的根治：最多推进 2 次，
        // 仍不收敛就带警告放行（计划是辅助，不能反而卡死真实任务）。
        const planned = tracker.current;
        if (planned && planned.steps.length && !isPlanSettled(planned) && planNudges < 2) {
          const pending = planned.steps.filter(
            (s) => s.status !== "done" && s.status !== "skipped" && s.status !== "blocked",
          );
          if (pending.length) {
            planNudges++;
            traceEvent("plan", false, "plan_unsettled_finish", {
              pending: pending.map((s) => s.id),
            });
            messages.push({
              role: "user",
              content:
                `【计划未完成】当前计划还有 ${pending.length} 步没有结束：` +
                `${pending.map((s) => `${s.id}·${s.title}`).join("；")}。` +
                "请先完成这些步骤，并把 ```plan 里的 status 更新为 done；确实不需要的步骤标为 skipped。然后再调用 finish。",
            });
            break;
          }
        }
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
      if (!result.ok) {
        failures++;
        // V8.3 能力缺口识别：把「命令不存在 / 模块缺失 / 包名写错」判成缺口，
        // 下一轮把模型导去 auto_install_exe / check_env / install_env / scavenge_skill / dsh 市场，
        // 而不是让它在原地重试或直接判失败（后者正是「不自己去装工具」的老毛病）。
        if (!pendingGap) {
          const gapText = [
            result.error?.message,
            result.error?.code,
            JSON.stringify(result.data ?? {}),
          ]
            .filter(Boolean)
            .join("\n");
          const g = detectCapabilityGap(gapText);
          if (g.kind !== "none" && !nudgedGaps.has(g.entity)) {
            pendingGap = g;
            // 真实发生过的缺口才进画像：扩展中心据此给「针对常用任务」的补位建议。
            try {
              useTaskProfileStore().recordGap(g.entity, g.kind);
            } catch {
              /* 单测 / 非 Pinia 环境忽略 */
            }
          }
        }
      } else {
        failures = 0;
      }
    }

    // 循环结束后再推（不能在 tool_calls 中间插 user 消息，会破坏 tool 消息序列）
    if (pendingGap) {
      nudgedGaps.add(pendingGap.entity);
      if (gapNudges < 2) {
        gapNudges++;
        messages.push({ role: "user", content: gapNudge(pendingGap) });
        try {
          useLogStore().push("ORCHESTRATOR", `🧩 ${gapLogLine(pendingGap)}，已引导自动补位`, "warn");
        } catch {
          /* 单测 / 非 Pinia 环境忽略 */
        }
        traceEvent("tool", false, "capability_gap", {
          turn,
          kind: pendingGap.kind,
          entity: pendingGap.entity,
        });
      }
    }

    // 连续 4 次工具失败：模型在原地打转，停止并交给上层降级。
    // 思想③：诚实失败——附尝试次数与末次错误，明确未构造出有效结果、不返回坏结果。
    if (failures >= 4) {
      return done({
        ok: false,
        stopReason: "tool_error",
        content: honestFailureContent({
          phase: "工具调用",
          attempts: failures,
          limit: 4,
          note: "连续多次工具调用失败",
          lastError: lastFailedError(steps),
        }),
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
