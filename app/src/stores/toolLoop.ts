// P1-3 模型工具循环：把「模型 tool_calls」与 Tool Registry 真正接起来。
//
// 一轮循环 = 模型返回 tool_calls → 平台逐个执行本地工具 → 把结构化结果按 OpenAI
// tool 消息回灌 → 模型继续。直到模型不再调用工具（给出最终文本）、达到步数上限，
// 或工具明确不可用（需要用户介入）。
//
// 通道策略：网页 AI（RPA）只吃文本代码块，本循环只用于 API / 副脑通道；
// 网关不支持 function calling 时会返回空 tool_calls，循环自然以 final 结束（内容为空则降级）。
import { api } from "../api/invoke";
import { lastDevStreamBeatAt } from "./devStreamBeat";
import { traceEvent } from "./trace";
import { useLogStore } from "./log";
import { useMemoryStore } from "./memory";
import { extractUserPrefs } from "../utils/prefExtract";
import { ensureCreed } from "../utils/architectCreed";
import type { MemoryGateResult } from "../utils/memoryGate";
import { digestSession } from "../utils/sessionDigest";
// L6 多智能体编排：角色类型（type-only，编译期擦除，无运行时循环依赖）
import type { AgentRole, RoleOutcome } from "../utils/managerAgent";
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
import { mcpMountForIntent } from "../utils/engineeringIntelligence";
import { isModernWebTarget, judgeModernWeb } from "../utils/modernWeb";
// #7 子代理资源级权限：并发只读批限流拆分（超限拆小批，绝不拒绝，防一次性并发射穿）
import { splitParallelBatch } from "../utils/subagentGuard";
import { auditSummary, designGate } from "../utils/designAudit";
import { useTaskProfileStore } from "./taskProfile";
import { resetDesktopGrant } from "../utils/desktopGrant";
import { diagnosticDigest, toolOutputKind, truncateToolOutput } from "../utils/outputHygiene";
// A/B 双保险：命门写入守卫的红字警告 + 本轮变更清单（收尾打印）
import { hasChanges, takeChangeSummary } from "./writeGuard";
// L7：同目标多路径择优 + 路径历史成败（compile/build、三种抓取通道）
import { noteToolPath, pickPreferredCalls, scoreToolPath, pathStats } from "../utils/toolPath";
// L7：检查点步骤 + 置信分（无 Tauri / 测试环境自动降级为内存）
import { useRunStateStore } from "./runState";
import { inferredConfidence, objectiveConfidence } from "../utils/goalSpec";

/** V8.3 眼手增强 · Observe-Act-Verify 闭环协议（仅注入，不改工具循环本体）。 */
export const DESKTOP_LOOP_PROMPT = [
  "【桌面操作闭环（眼与手）】需要操作本机桌面应用时，严格遵守 Observe → Act → Verify 三步：",
  "① Observe：open_app 启动 GUI 后先用 wait_for_window(title) 等窗口出现；出窗后 desktop_snapshot（密集界面用 skeleton=true，超大界面再传 rootRef 钻取子树）或 desktop_find 拿到目标元素的 ref；标题命中多窗口报 AMBIGUOUS_TARGET 时按候选列表传 windowId 钉住窗口；",
  "② Act：用 desktop_act 按 ref 操作——看节点 actions 选动作：Invoke→click、Value→type、Toggle→toggle（复选框/开关）、ExpandCollapse→expand/collapse（树/下拉）、Select→select（列表项/标签页）；传 waitMs（如 1500）可动作后自动观察界面变化；首次会弹安全确认，用户同意后本次任务内限时限量免重复确认；",
  "③ Verify：waitMs 返回 uiChanged=true 可作初步核验，关键步骤仍再 desktop_snapshot 确认；若工具返回 STALE_REF，说明界面已变/ref 过期，",
  "   必须从第 ① 步重新快照拿新 ref，禁止沿用旧 ref 盲目重试。",
  "desktop_act 自带三级兜底（无需你手动重试）：无障碍模式失败会先重定位再试，仍不行则退坐标点击/置前台键盘输入，",
  "   返回 via 说明实际路径（uia / retry / pointer / keyboard）；返回 UIA_FALLBACK_EXHAUSTED 表示三级全失败，",
  "   此时改用 desktop_look 看图定位 + desktop_input 坐标操作，或重新 desktop_snapshot 拿新 ref。",
  "ref 只在本次快照内有效，界面一变即失效。无 UIA 树的自绘窗口/游戏/画布，先用 desktop_look 看图：",
  "   它会返回界面文字与可点控件坐标；再用 desktop_pointer 确认屏幕范围 → desktop_input（action=click/type/key/hotkey/scroll/drag）按坐标操作；",
  "   desktop_look 返回 source=ocr 时只有文字没有坐标（系统 OCR 兜底），需要坐标要接视觉模型；source=fallback 表示完全读不到——不要盲点坐标，改用 desktop_snapshot 或请用户确认目标位置。",
    "   需要先把窗口调到前台时用 desktop_input action=focus（title=标题子串）。",
    "物理键鼠同样会弹安全确认框，用户允许后才执行。",
].join("\n");

/**
 * 长指令检测（第 2 条 · Plan-and-Execute 硬强制）：
 * 含「先…再/然后…」复合顺序词、或显式步骤编号（第一步 / 1. 2. 3.）且文本够长，
 * 判定为需要先输出 Plan JSON 的多步骤指令。纯函数、可单测。
 */
export function isLongInstruction(text: string): boolean {
  const t = String(text || "").trim();
  if (t.length < 12) return false;
  if (/先[^。；\n]{2,40}[，,。；]?\s*(再|然后|接着)/.test(t)) return true;
  if (/(第一步|第二步|第三步|步骤[一二三]|第\s*[123]\s*步)/.test(t)) return true;
  if (/(^|\n)\s*[123][.、)）]\s*/.test(t)) return true;
  return false;
}

/** 第 2 条 · 长指令未输出 Plan JSON 时的结构化打回文案（只推一次，不无限打回） */
export const PLAN_HARD_REQUIRED_NUDGE = [
  "【计划硬强制】检测到这是一条多步骤复合指令（含「先/再/然后」等顺序词）。",
  "请先输出 ```plan 围栏（JSON）：{ version:1, reason:\"为何这么拆\", steps:[{id,title,status,verify}] }，",
  "把需求拆成 2~5 个可验收的步骤，每步写明 title（3~8 字）、status（doing/pending）、verify（验收条件）。",
  "不要在没有输出 plan 之前直接调用工具或写代码；每完成一步就把对应 step 的 status 改为 done。",
].join("\n");

/** 第 2 条 · 模型刚输出 Plan JSON 但未调工具时，推动它按第一步执行（而非提前 final） */
export const PLAN_READY_NUDGE = [
  "【计划已就绪】你已输出计划，现在按 plan 的第一步开始执行：",
  "先调用工具完成 status=doing 的那一步，完成后再更新 plan 里该步骤 status=done 并推进下一步。",
  "不要只输出计划就结束，也不要跳过计划直接写代码。",
].join("\n");
import {
  useAutoScavengeStore,
  type GithubCandidate,
} from "./autoScavenge";
import { rescueArguments, salvageToolCalls } from "./toolSalvage";
import { honestFailureContent } from "../utils/honestFailure";
import {
  PLAN_PROTOCOL_PROMPT,
  REFLECT_PROMPT,
  REPLAN_PROMPT,
  bumpVersion,
  currentStep,
  classifyStep,
  classifyErrorKind,
  diffPlans,
  extractPlanFromText,
  handoffToHealer,
  isPlanSettled,
  isMetaTool,
  downgradeUnverifiedDone,
  markStepDone,
  markStepFailed,
  planDiffToLog,
  planToSummary,
  stepCompletionSatisfied,
  validateCompletionPlan,
  type ErrorKind,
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

/**
 * 统一停止判定：协作式取消标志（queued 任务）或物理令牌作废（开发者流水线急刹车），
 * 任一命中都算「本轮该停」。两套机制并存，老调用方只传 shouldStop 时行为不变。
 */
function stopRequested(opts: {
  shouldStop?: () => boolean;
  isAborted?: () => boolean;
}): boolean {
  return !!opts.shouldStop?.() || !!opts.isAborted?.();
}

/**
 * 无进展熔断阈值（P0）：
 * - NO_PROGRESS_REPEAT_LIMIT：连续 N 轮「工具签名 + 结构化结果」完全一致 → 原地打转；
 * - READ_ONLY_IDLE_LIMIT：连续 N 轮只调只读工具、全程没有任何写盘/编译 → 无限探索。
 * 三值都取小值——有进展的任务每轮签名都会变（写码 → 编译 → 修复），不会被误杀。
 */
const NO_PROGRESS_REPEAT_LIMIT = 3;
const READ_ONLY_IDLE_LIMIT = 5;
/**
 * 静默工具马拉松熔断（P0 补丁）：模型连续 N 轮只调工具、不输出「结论文本」（<60 字），
 * 是「无界探索」的第三种形态——调用签名每轮都变（读不同文件）会绕过 noProgressStreak，
 * 只读空转又可能被某次小写盘重置 readOnlyTurns。这里按「连续 N 轮无有效正文」硬收口，
 * 落实分析员提示里「最迟第 8 轮必须给出结论」的强制语义，避免「平台分析项目循环致死」。
 */
const SILENT_TOOL_TURNS_LIMIT = 8;
const SILENT_TEXT_CHARS = 60;
/**
 * 无收敛熔断（P0 补丁 2）：模型连续 N 轮「没有任何产物级推进」——既没真实写盘、又没编译成功、
 * 又没步骤标 done、又没 finish/final 收口——无论是否输出正文、无论调什么工具，一律判「原地打转」。
 * 这是对「只读分析通道（readOnlyLane）」的硬收口：那里 readOnlyTurns 被有意跳过（分析本就只读），
 * noProgressStreak 又会被「签名每轮都变」绕过、SILENT 熔断只抓「无正文」版；而模型若每轮都输出
 * 一句「我再看看」（话痨打转）、从不给结论不 finish，此前唯一兜底只剩 max_turns。本闸让「最迟
 * 第 8 轮必须给出结论」真正落到代码上，且不区分是否分析通道（分析也必须收敛）。
 */
const NO_CONVERGE_TURNS_LIMIT = 8;
/** 控制类工具不参与「无进展」计数：finish / ask_user / load_tool 的重复是流程推进，不是打转 */
const CONTROL_TOOLS = new Set(["finish", "ask_user", "load_tool"]);
/** 只读工具：不写盘、不编译、不改变工程状态 */
const READ_ONLY_TOOLS = new Set([
  "list_dir",
  "read_file",
  "grep",
  "probe_command",
  "read_self_source",
  "read_skill",
  "analyze_ui_style",
  "everything_search",
  "check_env",
  "desktop_snapshot",
  "desktop_find",
  "desktop_look",
]);

/** 单条消息的字符体量（内容 + 工具调用参数 + 固定开销），中文约 2 字/token */
function messageChars(m: ModelMessage): number {
  let n = (m.content?.length ?? 0) + 32;
  if (m.tool_calls) {
    for (const c of m.tool_calls) {
      n += (c.function?.name?.length ?? 0) + (c.function?.arguments?.length ?? 0) + 16;
    }
  }
  return n;
}

/** 估算当前上下文体量（字符）：整表扫一遍，只在开局 / 消息表缩减时使用 */
function estimateContextChars(messages: ModelMessage[]): number {
  let n = 0;
  for (const m of messages) n += messageChars(m);
  return n;
}

/**
 * 轻量结构化指纹（P1-4）：替代 no_progress 判据里的 `JSON.stringify`。
 * 工具结果可能包含整份源码（几十万字符），每轮全量 stringify 既慢又吃内存；
 * 这里只做「长度 + FNV-1a 哈希 + 白名单字段」，深度封顶 3 层、数组取前 20 条，
 * 足以判断「两轮结果是否完全一致」，且开销与内容体量脱钩。
 */
export function lightStableSignature(value: unknown): string {
  let h = 0x811c9dc5;
  let n = 0;
  const feed = (s: string): void => {
    n += s.length;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
  };
  const walk = (v: unknown, depth: number): void => {
    if (v === null || v === undefined) {
      feed(String(v));
      return;
    }
    if (typeof v === "string") {
      // 长文本只取首尾：中间内容变化不影响「是否同一份结果」的判定
      feed(v.length > 4000 ? `${v.length}:${v.slice(0, 2000)}…${v.slice(-200)}` : v);
      return;
    }
    if (typeof v === "number" || typeof v === "boolean") {
      feed(String(v));
      return;
    }
    if (Array.isArray(v)) {
      feed(`[${v.length}]`);
      if (depth < 3) v.slice(0, 20).forEach((x) => walk(x, depth + 1));
      return;
    }
    if (typeof v === "object") {
      if (depth >= 3) {
        feed("obj");
        return;
      }
      const keys = Object.keys(v as Record<string, unknown>).sort().slice(0, 30);
      feed(`{${keys.join(",")}}`);
      for (const k of keys) walk((v as Record<string, unknown>)[k], depth + 1);
      return;
    }
    feed(String(v));
  };
  walk(value, 0);
  return `${n}:${h.toString(36)}`;
}

/** 熔断自愈：可熔断的停止原因 */
export type CircuitBreakerStop = "budget" | "no_progress";

export interface CircuitBreakerAction {
  id: "narrow" | "switch-model" | "resume-checkpoint";
  label: string;
  hint: string;
}

export interface CircuitBreakerAdvice {
  reason: CircuitBreakerStop;
  title: string;
  /** 可见的中止原因（脱敏后展示给用户） */
  detail: string;
  /** 后端给出的原始原因摘要（最长 240 字） */
  cause: string;
  actions: CircuitBreakerAction[];
}

/**
 * 熔断出口（P1-1）：budget / no_progress 停止后，不再让上层「默默重跑」，
 * 而是给出三种人类可选的续跑方式。纯函数，便于单测与 UI 复用。
 * 其他 stopReason（canceled / tool_error / max_turns…）返回 null，走原有分支。
 */
export function circuitBreakerAdvice(
  stopReason: string,
  content = "",
): CircuitBreakerAdvice | null {
  if (stopReason !== "budget" && stopReason !== "no_progress") return null;
  const budget = stopReason === "budget";
  return {
    reason: stopReason,
    title: budget ? "上下文预算耗尽，已熔断" : "检测到原地打转，已熔断",
    detail: budget
      ? "本轮累计上下文超过预算上限，继续跑只会重复烧 token。请选择一种续跑方式。"
      : "连续多轮重复同一批工具调用（或只读空转），继续跑不会有新进展。请选择一种续跑方式。",
    cause: String(content ?? "").trim().slice(0, 240),
    actions: [
      {
        id: "narrow",
        label: "缩小范围重试",
        hint: "只先完成最小可运行闭环，做完再逐步加功能",
      },
      {
        id: "switch-model",
        label: "换模型/通道重试",
        hint: "切到免费池或你的私有 API，换一条推理通道",
      },
      {
        id: "resume-checkpoint",
        label: "从检查点续跑",
        hint: "保留已落盘成果，从上次检查点继续，不重头再来",
      },
    ],
  };
}

export type ModelChatFn = (
  messages: unknown[],
  tools: unknown[],
  maxTokens?: number,
  /** L6 角色（chat/research/architect/ui/code/os）：仅用于本机网关档位选择 */
  role?: string,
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
  /**
   * 上下文预算（字符估算，默认 120000 ≈ 60k token）：
   * 每轮开头按 messages 累计字符估算上下文体量，超限即以 stopReason="budget" 熔断。
   * 轮数上限只防「轮数」，防不住每轮回灌大量工具结果把上下文撑爆后继续空转；
   * 这是「无界思考烧 token」的硬闸（实测一句元问题被工具化思考 18 轮）。
   */
  maxContextChars?: number;
  /** 可注入的模型通道（单测用；默认 api.chatWithTools） */
  chat?: ModelChatFn;
  /** 模块三 · 初始计划；缺省时从空计划起步 */
  initialPlan?: Plan;
  /** 回调：计划每次演进（模型 ingest / 状态机 mutate）都通知上层，用于 UI 实时渲染流水线 */
  onPlan?: (plan: Plan | null) => void;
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
   * 物理急刹车：上层（开发者流水线）每开跑领一个令牌，用户点「停止」就作废令牌。
   * 与 shouldStop 的区别：shouldStop 只在轮次边界生效（协作式），isAborted 会被
   * guardChatTurn 每 500ms 轮询一次——即使某一轮 chat 挂在半路也能立刻中断。
   */
  isAborted?: () => boolean;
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
  /**
   * 插件 / 技能安装能力（仅开发者模式）：缺省 true（开发者模式与既有调用方语义不变）。
   * 专业模式必须传 false——此时不自动挂载 MCP 工具、能力缺口引导也不指向
   * dsh_market_search / scavenge_skill，避免「提示词让模型调一个不在工具清单里的工具」。
   */
  pluginInstall?: boolean;
  /**
   * L6 多智能体编排 · 当前角色：非空时按角色白名单裁剪模型可见工具
   * （toolSchemasForModel 的 role 过滤），防止角色越权调用不该它干的工具。
   */
  role?: import("../utils/managerAgent").AgentRole;
}

export interface ModelToolStep {
  turn: number;
  call: ToolCall;
  result: ToolResult;
}

/**
 * 单轮模型请求的守门员（真机 L6 测试暴露的洞）：
 * 协作式取消只在「轮次边界」检查 shouldStop，可一旦某一轮 `chat()` 本身挂在半路
 * （本地网关断流 / 上游免费池不吐字 / IPC 不返回），轮次边界永远走不到，
 * 停止键点了也只是把 flag 置上——busy 永久 true，任务表现为「卡死」。
 *
 * 这里把单轮请求包一层：轮询 shouldStop 命中或超过 timeoutMs 就立刻 reject，
 * 让上层 catch 走 chat_failed，循环出口照常收尾（busy → false）。
 * 被放弃的那个 promise 自己挂 catch，避免 unhandledrejection。
 */
export function guardChatTurn<T>(
  promise: Promise<T>,
  opts: {
    shouldStop?: () => boolean;
    timeoutMs?: number;
    pollMs?: number;
    /** 超时 / 取消时抛出的错误文案（测试可断言） */
    label?: string;
    /**
     * 最近一次「流式增量」时间戳（ms）。守门员只从该时间点起算静默时长——
     * 模型持续吐字就继续等待，避免把 > timeoutMs 的正常长生成（整页 HTML 等）误判成「无响应」。
     */
    lastActivity?: () => number;
    /** 总时长硬上限（ms，默认 15 分钟）：即使一直在吐字也兜底，防止无限延长 */
    hardCapMs?: number;
  } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 150_000;
  const hardCapMs = opts.hardCapMs ?? 900_000;
  const pollMs = opts.pollMs ?? 500;
  const label = opts.label ?? "模型通道";
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const t0 = Date.now();
    let timer: ReturnType<typeof setInterval> | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      stopTimer();
      fn();
    };
    timer = setInterval(() => {
      if (opts.shouldStop?.()) {
        finish(() => reject(new Error(`${label} 请求已被用户停止，本轮中断`)));
        return;
      }
      const now = Date.now();
      // 静默判定：只从「本次请求开始（t0）或最近一次流式增量」起算。
      // 模型持续吐字时静默时长短，不会触发；真卡住（长时间无增量）才中断。
      const act = opts.lastActivity?.() ?? 0;
      const lastActive = act >= t0 ? act : t0;
      if (now - lastActive > timeoutMs) {
        const silent = Math.round((now - lastActive) / 1000);
        finish(() =>
          reject(new Error(`${label} ${silent} 秒无新输出（疑似卡住），本轮中断，可重试`)),
        );
        return;
      }
      if (now - t0 > hardCapMs) {
        finish(() =>
          reject(new Error(`${label} 超过 ${Math.round(hardCapMs / 1000)} 秒总上限，已强制结束，可重试`)),
        );
      }
    }, pollMs);
    promise.then(
      (v) => finish(() => resolve(v)),
      (e) => finish(() => reject(e)),
    );
    // 被放弃的那一侧不能再冒泡成 unhandledrejection
    promise.catch(() => {});
  });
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
  | "canceled"
  /** 计划状态机：某步骤失败且 @Healer 修复仍失败 → failed 中断 */
  | "plan_failed"
  /** 上下文预算耗尽：累计上下文超过 maxContextChars，主动熔断，避免无界思考烧 token */
  | "budget"
  /** 无进展：连续多轮「调用签名 + 结果」完全一致，或连续多轮只读空转，判定模型在原地打转 */
  | "no_progress";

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

const defaultChat: ModelChatFn = (messages, tools, maxTokens, role) =>
  api.chatWithTools(messages, tools, maxTokens, role);

/** 值转字符串（写盘回读校验用：兼容 string / 数字 / undefined） */
function str(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

/** 需要「写完立刻读回」的写盘类工具：自报成功不算数，内容必须能读出来。 */
const WRITE_BACK_TOOLS = new Set(["write_text", "write_file", "apply_patch"]);

/**
 * 设计门禁（Apple HIG）对同一文件的打回上限。
 * 达到上限后降级为「只记录不阻断」——宁可交付一个已知有瑕疵的页面，
 * 也不能让模型在补救循环里反复重写同一个文件停不下来。
 */
const DESIGN_GATE_MAX_STRIKES = 2;
/** 打回计数表上限：Map 按插入顺序淘汰最旧条目，防止长期运行无界增长（路径越多越大）。 */
const DESIGN_GATE_MAX_ENTRIES = 256;
const designGateStrikes = new Map<string, number>();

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
/** 主动上下文剪枝：把被后续读/写覆盖的旧工具结果替换为占位符 */
function pruneSupersededToolResults(messages: ModelMessage[]): void {
  // 收集所有 read_file / write 的路径及其在 messages 中的位置
  const pathLastIndex = new Map<string, number>(); // path → 最后出现的 tool message index
  const pathIndices = new Map<string, number[]>(); // path → 所有 tool message indices
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "tool" || !m.content) continue;
    try {
      const parsed = JSON.parse(m.content);
      const data = parsed?.data ?? parsed;
      const path = data?.path ?? data?.entryPath;
      if (typeof path === "string" && path) {
        if (!pathIndices.has(path)) pathIndices.set(path, []);
        pathIndices.get(path)!.push(i);
        pathLastIndex.set(path, i);
      }
    } catch {
      // 非 JSON 内容，跳过
    }
  }
  // 对每个有多个读取记录的路径，把非最后一次的结果替换为占位符
  for (const [path, indices] of pathIndices) {
    if (indices.length <= 1) continue;
    for (let j = 0; j < indices.length - 1; j++) {
      const idx = indices[j];
      const m = messages[idx];
      if (m.role === "tool" && m.content && m.content.length > 60) {
        m.content = JSON.stringify({ ok: true, data: { path, _pruned: true, note: "已由后续读取/写入覆盖，内容已剪枝" } });
      }
    }
  }
}

/** 简单行级差异：返回新增/删除行摘要，用于语义差异 */
function simpleLineDiff(prev: string, curr: string): string {
  const prevLines = prev.split(/\r?\n/);
  const currLines = curr.split(/\r?\n/);
  const prevSet = new Set(prevLines);
  const currSet = new Set(currLines);
  const added = currLines.filter((l) => !prevSet.has(l) && l.trim());
  const removed = prevLines.filter((l) => !currSet.has(l) && l.trim());
  const parts: string[] = [];
  if (added.length) parts.push(`+${added.length} 行新增:\n${added.slice(0, 20).map((l) => `+ ${l}`).join("\n")}`);
  if (removed.length) parts.push(`-${removed.length} 行删除:\n${removed.slice(0, 20).map((l) => `- ${l}`).join("\n")}`);
  if (!parts.length) return "（内容无实质变化）";
  return parts.join("\n\n");
}

function resultPayload(result: ToolResult, maxChars: number, toolName = ""): string {
  const payload = result.ok
    ? { ok: true, data: result.data }
    : { ok: false, error: result.error };
  const text = JSON.stringify(payload);
  const kind = toolOutputKind(toolName);
  // 诊断源用「真实字符串字段」而非 JSON 序列化：避免 `\\n` 被误还原成换行（P3-3），
  // 且只取 stdout/stderr/message，不含整段 JSON 包装噪声；文件类不做（源数据在磁盘，缩小粒度重查）。
  const diagSource = kind === "file"
    ? ""
    : result.ok
      ? (() => {
          const d = result.data as { stdout?: string; stderr?: string } | undefined;
          return [d?.stdout, d?.stderr].filter(Boolean).join("\n");
        })()
      : result.error?.message ?? "";
  const digest = truncatedToolDigest(diagSource);
  // 摘要计入预算：truncateToolOutput 内部已把找回提示（note）算进 maxChars，
  // 这里只扣摘要本身与「\n\n」分隔符（P3：原先额外扣 60，但仍不够 note 长度）。
  const budget = digest ? Math.max(200, maxChars - digest.length - 4) : maxChars;
  const { display, truncated, note } = truncateToolOutput(text, budget, kind, toolName);
  if (!truncated) return display;
  return `${digest ? `${digest}\n\n` : ""}${display}${note}`;
}

/** 只在「非文件类」输出里提错误行：文件类源数据在磁盘，模型应缩小粒度重查而非看诊断 */
function truncatedToolDigest(source: string): string {
  return source.trim() ? diagnosticDigest(source) : "";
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
    /** 从模型文本回复里抽取计划；无实质变化返回 false
     *  allowSelfDone=false（本轮带工具调用时）：模型自报的 done 一律降级为 doing，
     *  必须由平台硬校验推进——防止「只展开 schema / 只读一个文件」就宣布整步完成。 */
    ingest(replyText: string, turn: number, opts?: { allowSelfDone?: boolean }): boolean {
      const parsed = extractPlanFromText(replyText, taskSpecId);
      if (!parsed) return false;
      // 完成权收归平台：带工具调用的回合，自报 done 只是「申请完成」，未经硬校验不落地。
      const accepted = opts?.allowSelfDone === false ? downgradeUnverifiedDone(current, parsed) : parsed;
      const next = bumpVersion(current, accepted);
      const diff = diffPlans(current, next);
      // 需求完成级：仅改 acceptance / goal / deliverable / path / constraints 也算「计划实质更新」。
      // 否则模型只改验收 met（steps 不变）时 planUpdated=false，会被误判成 final，
      // 验收门禁永远走不到——这是「从执行者→策划者」必须修的真实行为缺口。
      const metaChanged =
        next.goal !== current?.goal ||
        next.deliverable !== current?.deliverable ||
        JSON.stringify(next.acceptance) !== JSON.stringify(current?.acceptance) ||
        JSON.stringify(next.path) !== JSON.stringify(current?.path) ||
        JSON.stringify(next.constraints) !== JSON.stringify(current?.constraints);
      const meaningful = !diff.empty || metaChanged;
      // 计划没变（steps 与需求完成字段都一致）：只推进版本号 + 记 trace，绝不往终端再打一遍
      if (!meaningful && current) {
        current = next;
        traceEvent("plan", true, `plan_noop_turn${turn}`, { summary: planToSummary(next) });
        return false;
      }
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
    /**
     * 计划状态机写入：外部以纯函数式（Plan→Plan）改写当前计划并推进版本。
     * 只用于「平台兜底推进 / 失败转 Healer / 标 failed」；模型自己的 ingest 仍优先。
     */
    mutate(transform: (p: Plan) => Plan, reason: string): boolean {
      if (!current) return false;
      const raw = transform(current);
      const diff = diffPlans(current, raw);
      if (diff.empty) return false;
      const next: Plan = { ...raw, version: (current.version ?? 0) + 1, reason: raw.reason ?? reason };
      current = next;
      history.push(next);
      traceEvent("plan", true, `plan_v${next.version}_${reason}`, { summary: planToSummary(next), reason });
      try {
        const log = useLogStore();
        const level = next.steps.some((s) => s.status === "failed") ? "warn" : "info";
        for (const line of planDiffToLog(diff, reason)) log.push("ORCHESTRATOR", line, level);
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

function oneLine(text: string, max = 120): string {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * 记忆门禁（只读）：循环开始前按「任务原话 + 计划步骤 + 已展开工具」检索历史事件。
 * 非 Pinia 环境 / 检索异常一律返回 null —— 记忆缺失绝不能阻断主任务。
 */
async function readMemoryGate(opts: ModelToolLoopOptions): Promise<MemoryGateResult | null> {
  try {
    const planText = (opts.initialPlan?.steps ?? []).map((s) => `${s.id} ${s.title}`).join(" ");
    const query = [
      opts.user,
      planText,
      (opts.initialDisclosed ?? []).join(" "),
      opts.language ?? "",
    ]
      .filter(Boolean)
      .join("\n");
    const result = await useMemoryStore().gateSemantic(query, { project: opts.root, limit: 3 });
    if (result.matched) {
      traceEvent("plan", true, "memory_gate_hits", {
        count: result.hits.length,
        kinds: result.hits.map((h) => h.event.kind),
        fragileFiles: result.fragileFiles,
      });
      try {
        useLogStore().push(
          "MEMORY",
          `🛡️ 记忆门禁：命中 ${result.hits.length} 条历史经验，已注入执行前警告（只告警不阻断）`,
          "warn",
        );
      } catch {
        /* 单测 / 非 Pinia 环境忽略 */
      }
    }
    return result;
  } catch {
    return null;
  }
}

/** 循环收尾时把结果追加进事件日志：成功记 attempt，失败记 issue（下次门禁可召回） */
function recordLoopMemory(opts: ModelToolLoopOptions, result: ModelToolLoopResult): void {
  try {
    if (!result.steps.length || result.stopReason === "canceled") return;
    const task = oneLine(opts.user, 100);
    const seq = result.steps
      .map((s) => s.call.name)
      .filter((n) => n !== "finish")
      .slice(0, 8)
      .join("→");
    const store = useMemoryStore();
    if (result.ok) {
      store.appendEvent("attempt", `任务完成：${task}｜工具：${seq || "无"}`, {
        project: opts.root,
        outcome: "succeeded",
      });
      // 结论蒸馏：把本轮「已经定下来的口径」沉淀成跨会话结论（纯规则、零模型调用）。
      // 任何异常都吞掉 —— 蒸馏失败只丢一条记忆，绝不拖垮任务收尾。
      try {
        const conclusions = digestSession({
          user: opts.user,
          content: result.content,
          ok: true,
          project: opts.root,
          existing: store.events.filter((e) => e.kind === "conclusion"),
        });
        for (const c of conclusions) {
          store.appendConclusion({ text: c.text, key: c.key, project: opts.root });
        }
      } catch {
        /* 蒸馏失败不影响主流程 */
      }
      // 偏好自动沉淀（记忆层升级）：对话结束抽取稳定偏好落盘 user_prefs.json，
      // 下次 buildProtocol → memory.promptBlock 自动拼到 Prompt 最前面。
      // 纯规则、零模型调用；抽不到是常态，抽错最多多一条可删的偏好，绝不阻断收尾。
      try {
        for (const hit of extractUserPrefs(opts.user, result.content)) {
          void store.rememberPref(hit.key, hit.value);
        }
      } catch {
        /* 偏好抽取失败不影响主流程 */
      }
      return;
    }
    if (
      result.stopReason === "tool_error" ||
      result.stopReason === "needs_user" ||
      result.stopReason === "chat_failed" ||
      result.stopReason === "max_turns" ||
      result.stopReason === "budget" ||
      result.stopReason === "no_progress"
    ) {
      const reason = lastFailedError(result.steps) ?? result.content;
      store.appendEvent("issue", `任务失败：${task}｜原因：${oneLine(String(reason), 160)}`, {
        project: opts.root,
        outcome: "failed",
      });
    }
  } catch {
    /* 记录失败不影响主流程 */
  }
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
  // 新任务开始 → 清空上一个任务的桌面授权，绝不跨任务继承
  resetDesktopGrant();
  // 第 3 条 · 放宽轮次限制（默认 6→12，硬上限 16→20）：
  // 无进展才停（failures>=4）已是真正的停止闸，轮次只是「有进展但慢」任务的兜底。
  // 默认 12 给 write→compile→fix→compile→finish 类流程足够余量，避免在收敛前被掐断。
  const maxTurns = Math.max(1, Math.min(20, opts.maxTurns ?? 12));
  const maxToolChars = Math.max(500, Math.min(20000, opts.maxToolChars ?? 6000));
  const maxContextChars = Math.max(20_000, opts.maxContextChars ?? 120_000);
  // 明确授权的只读步骤本来就不会写盘/编译，不能套用构建任务的「只读空转」熔断；
  // 完全相同的调用签名与结果仍会按 no_progress 拦截。
  const readOnlyLane = !!opts.allowedTools && opts.allowedTools.size > 0 &&
    Array.from(opts.allowedTools).every((name) => READ_ONLY_TOOLS.has(name) || CONTROL_TOOLS.has(name));
  // 所有工具闭环入口（主修复 / 只读分析 / 产物执行 / 桌面操作 / 编排角色）共用这一处系统提示组装，
  // 所以铁律在这里统一幂等前置：入口各自传的规则块来不及覆盖到全部调用方，漏一处就等于没有铁律。
  const systemText = ensureCreed(
    opts.disablePlanProtocol ? opts.system : `${opts.system.trim()}\n\n${PLAN_PROTOCOL_PROMPT}`.trim(),
  );
  // 执行前记忆门禁：命中同类历史失败/修复时注入警告（只告警不阻断）
  const memoryGate = await readMemoryGate(opts);
  // 第 4 条 · 意图 → MCP 动态挂载：需求命中 PDF/表格/浏览器自动化等高级需求时，
  // 平台开局就把对应 on-demand 工具自动 load_tool 展开（并入 disclosed），
  // 模型不必先多花一轮 load_tool，也不用等工具失败后才靠 gap 兜底。
  // 代码图谱本身由 orchestrator.runMcpIntent 车道接管（平台自装自跑内置 MCP 预设），
  // 本处只处理社区 MCP 技能路径；未命中则保持原样，绝不额外展开。
  const mcpMount = opts.pluginInstall === false || opts.allowedTools
    ? { tools: [] as string[], label: "" }
    : mcpMountForIntent(opts.user);
  // 插件/技能安装仅开发者模式可用：专业模式下不挂载 MCP 工具，铁律里也不出现这两步。
  const pluginInstall = opts.pluginInstall !== false;
  // 渐进式披露：on-demand 工具只给一行摘要 + 展开指令，完整 schema 由 load_tool 按需拉取。
  // 已在本轮开局展开（initialDisclosed / MCP 自动挂载）的工具不再出现在摘要里。
  const disclosed = new Set<string>([
    ...(opts.initialDisclosed ?? []),
    ...mcpMount.tools,
  ]);
  const onDemand = onDemandToolSummaries(disclosed, opts.allowedTools);
  // 自动挂载了社区 MCP 工具时，注入「用户授权流」提示：装插件必须过黄卡，不得绕过。
  const mcpMountBlock = mcpMount.tools.length
    ? [
        "",
        `【MCP 技能自动挂载 · ${mcpMount.label}】检测到「${mcpMount.label}」需求，已自动展开：${mcpMount.tools.join("、")}。`,
        "社区 MCP 技能（PDF / 表格 / 浏览器等）需经插件市场接入并**经用户授权**：",
        "① 先调 dsh_market_search 搜候选（带 task 说明当前任务）；",
        "② 从候选里精确复制 name 作为 installName 再次调用 → 触发【允许并接入】黄卡，用户允许后才生成 MCP 插件；",
        "③ 收到 status=installed + pluginId 后，立即调 invoke_plugin 完成原任务（读表格 / 画图 / 抓取 / 解析 PDF 等）。",
        "严禁绕过授权直接编造结果、严禁把活丢回给用户。",
      ].join("\n")
    : "";
  const disclosureBlock = [
    "",
    onDemand
      ? [
          "【按需工具（渐进式披露）】以下工具只给摘要，未下发参数定义：",
          onDemand,
          "需要用到其中某个工具时，先调用 load_tool 展开它的完整参数，再调用该工具；不要凭猜测填参数。",
        ].join("\n")
      : "",
    mcpMountBlock,
    "【本轮任务边界】只执行最后一条 user 消息描述的任务；历史消息仅为背景，严禁执行或续写其中的旧需求（例如历史里的写代码/做游戏请求）。",
    "【结构化错误铁律】当工具返回 ok:false / success:false 时：",
    "① 优先读 error.context.suggestion 与 error.context.file/line 定位问题并定点修复；",
    "② 禁止在错误信息不明确时盲目重复上一次调用；",
    "③ 同一工具连续失败 2 次必须改变策略（换工具 / 先 read_file 确认现状 / 用 load_tool 查参数）。",
    "【能力缺口铁律】报错出现「不是内部或外部命令 / command not found / No module named / Cannot find module」时，",
    opts.allowedTools
      ? "当前步骤采用最小工具授权：只能使用已下发工具；缺少必要能力时如实报告受阻，禁止安装插件、切换项目或调用未授权工具。"
      : pluginInstall
        ? "必须按序自救：① auto_install_exe 查本机已装程序 → ② check_env 看可静默安装项 → ③ install_env 安装 → ④ scavenge_skill 找开源替代 → ⑤ dsh_market_search 查插件市场。"
        : "必须按序自救：① auto_install_exe 查本机已装程序 → ② check_env 看可静默安装项 → ③ install_env 安装 → ④ 用工程内已有依赖或纯标准库改写绕开该缺口。插件市场与开源技能安装仅在开发者模式可用，不得调不存在的工具。",
    "禁止原地重复同一条失败命令；禁止未尝试上述路径就判定任务失败或改用假数据糊弄。",
    "",
    opts.allowedTools ? "" : DESKTOP_LOOP_PROMPT,
  ]
    .filter(Boolean)
    .join("\n");
  // 上下文窗口：放宽到最近 20 条 × 每条 6000 字符，并加总量预算保护——
  // 强模型（Sensenova 6.8 等）能看到更完整的对话脉络；免费小模型也不会因总量过大爆上下文。
  // 总量超限时从最早一条开始丢弃，保证最新消息完整。
  const MAX_HISTORY_CHARS = 80_000;
  const rawHistory = (opts.history ?? [])
    .filter((m) => (m.role === "user" || m.role === "assistant") && m.content.trim())
    .slice(-20)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 6000) }));
  let historyBudget = 0;
  let historyStart = rawHistory.length;
  for (let i = rawHistory.length - 1; i >= 0; i--) {
    historyBudget += rawHistory[i].content.length;
    if (historyBudget > MAX_HISTORY_CHARS) break;
    historyStart = i;
  }
  const history = rawHistory.slice(historyStart);
  const messages: ModelMessage[] = [
    {
      role: "system",
      content: `${systemText}${
        memoryGate?.warning ? `\n\n${memoryGate.warning}` : ""
      }${disclosureBlock}`,
    },
    ...history,
    { role: "user", content: opts.user },
  ];
  /** 本次会话已展开的 on-demand 工具（load_tool 写入；每轮据此重算 schema） */
  const toolCtx: ToolContext = { ...opts, disclosedTools: disclosed };
  // #3 语义差异：会话内 read_file 结果缓存，重复读取时返回差异而非全文。
  const fileReadCache = new Map<string, { code: string; sha: string }>();
  // #7 跨轮工具结果去重：只读工具结果缓存（toolName + args hash → result）。
  const readOnlyResultCache = new Map<string, ToolResult>();
  // #8 工具能力自评估：会话内工具成功率画像。
  const toolPerf = new Map<string, { calls: number; successes: number; lastError?: string }>();
  // #1 失败模式库：错误签名 → 尝试次数 + 上次错误摘要，重复失败时注入提示。
  const failurePatterns = new Map<string, { count: number; lastMsg: string; fixes: string[] }>();
  const steps: ModelToolStep[] = [];
  const planTaskId = opts.taskSpecId ?? opts.initialPlan?.taskSpecId ?? null;
  const tracker = createPlanTracker(planTaskId, opts.initialPlan ?? null);
  // 开局把初始计划推给上层 UI（PlanPipeline）
  try {
    opts.onPlan?.(tracker.current);
  } catch {
    /* UI 回调失败绝不影响主循环 */
  }
  let model = "";
  let failures = 0;
  /** V8.0 收尾：本轮是否已写入源码 / 已编译 / 已自动推进次数 */
  let wroteSource = false;
  let compiled = false;
  let buildNudges = 0;
  /** 计划驱动：模型带着未完成步骤提前 finish 时的推进次数 */
  let planNudges = 0;
  /** 计划状态机：当前 doing 步连续失败次数（1=已转 Healer，2=Healer 也失败→failed 中断） */
  let stepFailStreak = 0;
  /** 计划全部完成后是否已进入过反思轮（只反思一次，防无限打转） */
  let reflected = false;
  /** V9.0 L6 动态重规划：同一工具连续失败跟踪（连续 2 次 → 触发 replan，最多 1 次） */
  let lastFailedToolName: string | null = null;
  let sameToolFailStreak = 0;
  /** L6 反思铁律：同一「错误类别」连续失败跟踪（跨工具同根因也算同类型，连续 2 次 → replan） */
  let lastFailKind: ErrorKind = "unknown";
  let sameKindFailStreak = 0;
  let replanNudges = 0;
  /** 本轮是否有工具调用成功（状态机判定「这一步算完成」的客观依据） */
  let turnToolOk = false;
  /** 本轮成功的业务工具名（finish 不计）——步骤完成白名单校验的客观证据 */
  let turnOkTools: string[] = [];
  /** L6 反思铁律：跨轮跟踪「同工具同参数」连续执行次数，第 3 次直接拦截 */
  let lastCallKey = "";
  let sameCallStreak = 0;
  /** 门禁/截断类错误是「可重试提示」不是致命失败：原地重试计数，最多 3 次，超了才 failed */
  let retryableStreak = 0;
  let pendingRetryable: { message: string } | null = null;
  const TRUNC_RE = /不配平|疑似被截断|输出被截断|HTML 不完整|缺少 <\/html>/i;
  /** L6 Reflection：步骤失败后「放弃旧方案、重新生成全新 Plan」的回灌次数（最多 1 次，
   *  超过仍失败才真正中断——门禁/回退流水线都不允许成为掐断计划的凶手）。 */
  let stepReflectNudges = 0;
  /** Reflection 回灌文案：步骤失败不是「回退流水线写代码兜底」，而是让主脑推翻旧方案重规划。 */
  const STEP_FAILED_REFLECT_PROMPT =
    "【反思重规划 · SYSTEM】步骤执行失败。你之前的方案行不通，请放弃刚才的思路，不要再沿用旧步骤，重新生成一个全新的 Plan：\n" +
    "① 一句话说清旧方案为什么失败（根因，不要复制报错原文）；\n" +
    "② 用 ```plan 围栏输出全新计划（version+1，把走不通的步骤标 blocked 或 skipped，新步骤写清 task 与 verify）；\n" +
    "③ 严格按新计划执行。禁止把同一条失败路径再试一次，也禁止改用写代码的方式顶替该步骤。"
  /** 本轮是否拿到真实构建成功（compile/build 且 data.ok === true） */
  let turnBuildOk = false;
  /** 当前 doing 步「工具成功但不满足完成标准」的连续次数（超上限判 failed 中断） */
  let stepStallStreak = 0;
  /** V8.3 能力缺口自动补位：已推过的缺口实体（同一实体只推一次，防打转）+ 总次数 */
  const nudgedGaps = new Set<string>();
  let gapNudges = 0;
  /** 失败自省引导次数上限（最多 2 次，防止失败反复时刷屏） */
  let selfReflectNudges = 0;
  /**
   * 第 2 条 · Plan-and-Execute 硬强制：
   * 长指令（先/再/然后）且平台未预置计划时，要求模型先输出 Plan JSON 围栏，
   * 否则结构化打回一次（不无限打回，避免小模型死循环）。
   */
  const planHardEnabled =
    !((opts.initialPlan?.steps?.length ?? 0) > 0) &&
    (opts.expectBuild || isLongInstruction(opts.user));
  let planHardNudges = 0;
  /** 需求完成级 · 方案缺口降级是否已提示过（只提示一次，防刷屏） */
  let planGapLogged = false;
  /** 需求完成级 · finish 前验收逐条确认的推进次数（最多 2 次，防死循环） */
  let acceptNudges = 0;
  /** P0 无进展熔断：上一轮「业务工具签名 + 结果」指纹 / 连续重复次数 / 连续只读轮数 */
  let lastTurnSig = "";
  let noProgressStreak = 0;
  let readOnlyTurns = 0;
  /** P0 静默马拉松：连续 N 轮「调工具但无结论文本」计数（见 SILENT_TOOL_TURNS_LIMIT） */
  let silentToolTurns = 0;
  /** P0 无收敛：连续 N 轮「无产物级推进」（无写盘/无编译成功/无步骤done/无收口）计数（见 NO_CONVERGE_TURNS_LIMIT） */
  let noConvergeTurns = 0;
  /** 本轮是否真实写盘成功（wroteSource 是跨轮累计，不能当「本轮推进」判据） */
  let turnWroteSource = false;
  /** 本轮是否推进了计划步骤（markStepDone 成功） */
  let turnStepAdvanced = false;
  /** 统一出口：记录 trace 后再返回 */
  const done = (r: Omit<ModelToolLoopResult, "plan" | "planHistory">): ModelToolLoopResult => {
    const full: ModelToolLoopResult = { ...r, plan: tracker.current, planHistory: tracker.history };
    traceEvent("finish", full.ok, full.stopReason, {
      steps: full.steps.length,
      model: full.model,
      planVersion: full.plan?.version ?? 0,
    });
    recordLoopMemory(opts, full);
    // B 级收尾：无论真实成功还是失败熔断，都把本轮改过的文件清单打出来（只打一次）
    if (hasChanges()) {
      useLogStore().push("GUARDIAN", takeChangeSummary(), full.ok ? "ok" : "warn");
    }
    return full;
  };

  /**
   * P1-4 增量上下文估算：开局整表算一次，之后每轮只累加「新增消息」，
   * 把每轮 O(全部消息) 的扫描降为 O(本轮新增)；仅在消息表缩短时整表重算。
   */
  let contextMeasured = messages.length;
  let contextChars = estimateContextChars(messages);

  for (let turn = 1; turn <= maxTurns; turn++) {
    turnToolOk = false; // 每轮开头重置，避免 reflection 的 continue 跳过轮末重置
    turnOkTools = [];
    turnBuildOk = false;
    turnWroteSource = false; // 本轮写盘标志（每轮重置，供「无收敛」判据）
    turnStepAdvanced = false; // 本轮是否推进计划步骤（每轮重置）
    // 协作式取消 + 物理令牌：轮次边界检查，避免把进行中的落盘 / 编译切成半截
    if (stopRequested(opts)) {
      return done({
        ok: false,
        stopReason: "canceled",
        content: "任务已被用户取消",
        model,
        steps,
        messages,
      });
    }
    // P0 上下文预算闸：轮数上限之外的第二道硬闸。每轮开头按累计字符估算上下文，
    // 超过预算立刻熔断——防止模型在元问题/模糊需求上「每轮读一点、想一点」无限空转。
    if (messages.length < contextMeasured) {
      // 消息表被裁剪（理论上不会，但兜底）：整表重算，避免游标越界后低估
      contextMeasured = messages.length;
      contextChars = estimateContextChars(messages);
    } else if (messages.length > contextMeasured) {
      for (let i = contextMeasured; i < messages.length; i++) contextChars += messageChars(messages[i]);
      contextMeasured = messages.length;
    }
    // #4 主动上下文剪枝：在模型调用前，把被后续读/写覆盖的旧工具结果替换为占位符，释放 token。
    if (turn > 1) {
      pruneSupersededToolResults(messages);
      // 重新估算（剪枝可能减少了字符数）
      contextChars = estimateContextChars(messages);
      contextMeasured = messages.length;
    }
    if (contextChars > maxContextChars) {
      try {
        useLogStore().push(
          "ORCHESTRATOR",
          `🧯 上下文预算耗尽（≈${contextChars} 字符 / 上限 ${maxContextChars}），已自动熔断，避免无界思考继续烧 token`,
          "warn",
        );
      } catch {
        /* 单测 / 非 Pinia 环境忽略 */
      }
      return done({
        ok: false,
        stopReason: "budget",
        content:
          `已达到上下文预算上限（累计约 ${contextChars} 字符，上限 ${maxContextChars}），` +
          "为避免无界思考持续消耗 token，本轮已自动熔断。请缩小需求范围或分步提出。",
        model,
        steps,
        messages,
      });
    }
    let r: ModelChatResponse;
    try {
      // 每轮重算：load_tool 展开后，下一轮立即带上完整 schema
      // L6：角色化时按角色白名单裁剪（opts.role 非空才过滤，老调用方行为不变）
      r = await guardChatTurn(
        chat(
          messages,
          toolSchemasForModel({ disclosed, role: opts.role, allowedTools: opts.allowedTools }),
          opts.maxTokens,
          // 角色档位透给后端：仅本机网关会据此在 auto / fast 之间取档，私有 Key 直连时不生效
          opts.role,
        ),
        { shouldStop: () => stopRequested(opts), lastActivity: lastDevStreamBeatAt },
      );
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
    // 模型结果刚回来但令牌已作废：丢弃这次回复，不再解析工具调用、不再落盘
    // 注意：这里只认物理令牌（isAborted），协作式 shouldStop 仍按老语义在轮次边界生效，
    // 保证「本轮已执行的工具步骤」不被丢弃（可据此续跑）。
    if (opts.isAborted?.()) {
      return done({
        ok: false,
        stopReason: "canceled",
        content: "任务已被用户停止，迟到的模型结果已丢弃",
        model,
        steps,
        messages,
      });
    }
    // 完成权收归平台：本轮若调了 finish 以外的工具，模型自报 done 只算「申请完成」，
    // 必须过硬校验（证据见 okTools）；仅有 finish 的纯收口轮保持原有语义。
    const businessCalls = (r.tool_calls ?? []).filter((c) => {
      // 兼容两种结构：OpenAI 嵌套 {function:{name}} 与平台扁平 {name}
      const raw = c as { function?: { name?: string }; name?: string };
      return (raw.function?.name ?? raw.name ?? "") !== "finish";
    });
    const planUpdated = tracker.ingest(r.content ?? "", turn, {
      allowSelfDone: businessCalls.length === 0,
    });
    try {
      opts.onPlan?.(tracker.current);
    } catch {
      /* UI 回调失败绝不影响主循环 */
    }
    // 第 2 条 · Plan-and-Execute 硬强制：长指令必须先输出 Plan JSON 围栏，否则打回一次。
    // 模型已输出 plan（tracker.current 有 steps）则本任务不再强制；仍未输出则打回提醒。
    // 需求完成级（从执行者→策划者）：首回合门禁从「有步骤」升级为「需求完成方案完整」。
    // 三态：通过（goal/deliverable/acceptance/path 齐全）→ 锚定执行；
    //      打回（缺项 → 结构化列出缺项，不执行工具）；降级（打回一次后仍缺 → 记缺口不阻塞）。
    if (planHardEnabled && planHardNudges < 1) {
      const v = validateCompletionPlan(tracker.current);
      if (!v.ok) {
        planHardNudges++;
        messages.push({
          role: "user",
          content:
            `${PLAN_HARD_REQUIRED_NUDGE}\n` +
            `【方案缺项】${v.missing.join("、")}。请在 \`\`\`plan 里补全这些字段再动手执行。`,
        });
        traceEvent("plan", false, "plan_required_nudge", { turn, missing: v.missing });
        continue;
      }
    } else if (planHardEnabled && planGapLogged === false) {
      // 已打回过一次：仍缺项 → 三态·降级（记录缺口，不再阻塞，避免小模型死循环）
      const v = validateCompletionPlan(tracker.current);
      if (!v.ok) {
        planGapLogged = true;
        traceEvent("plan", false, "plan_plan_gap_degraded", { turn, missing: v.missing });
        try {
          useLogStore().push(
            "ORCHESTRATOR",
            `⚠ 需求完成方案未补齐（${v.missing.join("、")}），已降级为执行（记缺口不阻塞）`,
            "warn",
          );
        } catch {
          /* 单测 / 非 Pinia 环境忽略 */
        }
      }
    }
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
      // 第 2 条 · 模型刚输出 Plan JSON（无工具调用）：推动它按第一步执行，而非提前 final。
      // 这是「先规划再动手」的闭环：模型输出计划后，平台明确要求它开始执行第一步。
      const curPlan = tracker.current;
      if (planUpdated && (curPlan?.steps?.length ?? 0) > 0) {
        messages.push({ role: "user", content: PLAN_READY_NUDGE });
        continue;
      }
      // 计划状态机 · 未完成步骤时不许提前 final；预算耗尽后返回诚实失败。
      if (curPlan && curPlan.steps.length && !isPlanSettled(curPlan)) {
        const pend = curPlan.steps.filter((s) => s.status !== "done" && s.status !== "skipped");
        if (pend.length) {
          if (planNudges >= 3) {
            return done({
              ok: false,
              stopReason: "plan_failed",
              content:
                `【计划未完成】自动推进 ${planNudges} 次后仍有 ${pend.length} 步未结束：` +
                `${pend.map((s) => `${s.id}·${s.title}（${s.status}）`).join("；")}。`,
              model,
              steps,
              messages,
            });
          }
          planNudges++;
          traceEvent("plan", false, "plan_unsettled_final", { turn, pending: pend.map((s) => s.id) });
          messages.push({
            role: "user",
            content:
              `【计划未完成】还有 ${pend.length} 步没有结束：` +
              `${pend.map((s) => `${s.id}·${s.title}`).join("；")}。` +
              "请继续执行这些步骤，完成后把 ```plan 里对应 status 改为 done，再输出最终结果。",
          });
          continue;
        }
      }
      // 普通文本 final 同样必须通过逐项验收，不能绕过 finish 门禁。
      if (curPlan?.acceptance?.length) {
        const unmet = curPlan.acceptance.filter((a) => a.met !== true).map((a) => a.text);
        if (unmet.length) {
          if (acceptNudges >= 2) {
            return done({
              ok: false,
              stopReason: "plan_failed",
              content: `【验收未通过】自动复验 ${acceptNudges} 次后仍有 ${unmet.length} 项未满足：${unmet.join("；")}。`,
              model,
              steps,
              messages,
            });
          }
          acceptNudges++;
          traceEvent("plan", false, "acceptance_unconfirmed_final", { turn, unmet });
          messages.push({
            role: "user",
            content: `【验收未通过】仍有 ${unmet.length} 项未满足：${unmet.join("；")}。请继续执行并修复，全部验收通过后才能输出最终结果。`,
          });
          continue;
        }
      }
      // V8.0 无 Tool Calling 降级：这是「模型/网关不支持 function calling」的可靠兜底。
      // 特征：本轮要产出构建物，但模型从第一轮起就一次工具都没调过，却直接吐了代码块。
      // 此前会当成 final(ok=true) 收尾，上层误判「本轮没落盘 → 跳过编译」，任务静默半途而废。
      // 现在明确返回 no_tool_calling，交给调用方的代码块流水线（写盘 → 编译 → 修复）降级完成。
      // 负向前瞻 (?!plan\b)：排除 ```plan 围栏（那是计划不是代码块），避免纯计划被误判降级。
      if (opts.expectBuild && steps.length === 0 && /```(?!plan\b)[a-zA-Z0-9_+-]*[ \t]*\r?\n[\s\S]*?```/.test(content)) {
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

    // P0 静默工具马拉松熔断：模型连续多轮只调工具、不输出结论文本（<60 字），
    // 是「无界探索」的硬收口——签名每轮都变会绕过 noProgressStreak，只读空转又可能被
    // 某次小写盘重置 readOnlyTurns。落到「分析项目/只读探索」这类模型不停手的长跑。
    if ((r.content ?? "").trim().length >= SILENT_TEXT_CHARS) {
      silentToolTurns = 0;
    } else {
      silentToolTurns++;
    }
    if (silentToolTurns >= SILENT_TOOL_TURNS_LIMIT) {
      try {
        useLogStore().push(
          "ORCHESTRATOR",
          `🧯 连续 ${silentToolTurns} 轮只调工具、未输出结论文本，已判定无界探索并熔断`,
          "warn",
        );
      } catch {
        /* 单测 / 非 Pinia 环境忽略 */
      }
      return done({
        ok: false,
        stopReason: "no_progress",
        content:
          `模型连续 ${silentToolTurns} 轮调用工具但始终未给出结论文本（每轮正文不足 ${SILENT_TEXT_CHARS} 字），` +
          "判定为无界探索，已自动熔断。请缩小范围、直接给出结论，或先落盘源码再继续。",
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
    // L7 多工具路径择优：compile/build、wte_fetch/web_acquire 这类同目标备选，
    // 本轮只执行评分最高的一条，其余用结构化回执跳过（不再同时跑两遍、互相覆盖产物）。
    const preferred = pickPreferredCalls(
      calls.map((c) => ({ id: c.id, name: c.name })),
      { expectBuild: !!opts.expectBuild },
    );
    // 合流规则（D「同参数第 3 次拦截」× E「无进展熔断」）：本轮调用签名与前两轮完全一致时，
    // 这一轮不拦截——让它照常执行，交给轮末的「无进展熔断」收口（stopReason=no_progress，带三种续跑出口）。
    // 否则第 3/4/5 轮全被判失败，最终以 tool_error「诚实失败」收场，用户拿不到任何自愈入口。
    // 结果不同的重复调用（如同一命令反复报不同错）不满足该条件，仍走下面的同参数拦截。
    const preBusiness = calls.filter((c) => !CONTROL_TOOLS.has(c.name));
    const identicalTurnIncoming =
      preBusiness.length > 0 &&
      noProgressStreak >= NO_PROGRESS_REPEAT_LIMIT - 1 &&
      lastTurnSig.split("##")[0] === preBusiness.map((c) => `${c.name}:${c.arguments ?? ""}`).join("|");
    // 本轮是否有工具失败：用于失败后「自省引导」（先分析原因再动手）
    let turnFailed = false;
    // #5 并行只读工具调度：连续的低风险只读工具用 Promise.all 并发执行。
    // 仅预执行位于 calls 前部的连续只读批次（不跨过任何写/执行工具），避免读到未落盘的旧内容。
    // 结果缓存在 preExecuted Map，主循环按原顺序串行处理（状态更新/早退不变）。
    const preExecuted = new Map<string, ToolResult>();
    {
      let pi = 0;
      while (pi < calls.length && READ_ONLY_TOOLS.has(calls[pi].name)) {
        const batch: typeof calls = [];
        while (pi < calls.length && READ_ONLY_TOOLS.has(calls[pi].name)) {
          batch.push(calls[pi]);
          pi++;
        }
        if (batch.length >= 2) {
          // #7 子代理资源级权限：并行只读批是安全优化，但模型一次可发一大把 list_dir/read_file，
          // 超并发上限就拆成小批顺序执行——限流不拒绝，绝不误伤合法的批量读取。
          const chunks = splitParallelBatch(batch);
          for (const chunk of chunks) {
            const results = await Promise.all(
              chunk.map((c) => {
                const argText = rescueArguments(c.arguments ?? "", c.name);
                const call: ToolCall = { name: c.name, args: parseArgs(argText) };
                return executeTool(call, { ...toolCtx, requirement: opts.user });
              }),
            );
            chunk.forEach((c, idx) => preExecuted.set(c.id, results[idx]));
          }
        }
      }
    }
    for (const c of calls) {
      // 参数容错：半截 JSON / 尾随逗号 / 单引号 / 同义词键（content→code）都先整形一次
      const argText = rescueArguments(c.arguments ?? "", c.name);
      const call: ToolCall = { name: c.name, args: parseArgs(argText) };
      const skipReason = preferred.skipped.get(c.id);
      // L6 反思铁律：同工具 + 同参数连续第 3 次直接拦截，逼模型换路径（换工具 / 换参数 / 换思路）。
      const callKey = `${c.name}|${argText}`;
      if (callKey === lastCallKey) sameCallStreak += 1;
      else {
        lastCallKey = callKey;
        sameCallStreak = 1;
      }
      let result: ToolResult;
      // finish 是收口工具，合法重复（每次带新证据）；只拦业务工具的原地打转。
      if (sameCallStreak >= 3 && c.name !== "finish" && !identicalTurnIncoming) {
        result = {
          ok: false,
          tool: c.name,
          error: {
            code: "REPEATED_CALL",
            message:
              `「${c.name}」以完全相同的参数已连续执行 ${sameCallStreak} 次，本次被平台拦截。` +
              "反思铁律：重复同一条命令不是努力。请说清这几次为什么没成功（缺库/路径/参数/逻辑），" +
              "然后换一种做法——换参数、换工具或先把问题拆小，再执行。",
          },
          elapsedMs: 0,
        };
      } else if (skipReason) {
        result = {
          ok: false,
          tool: c.name,
          error: { code: "TOOL_UNAVAILABLE", message: skipReason },
          elapsedMs: 0,
        };
      } else if (argText && !argText.trim().startsWith("{")) {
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
      } else if (READ_ONLY_TOOLS.has(c.name) && preExecuted.has(c.id)) {
        result = preExecuted.get(c.id)!;
      } else if (READ_ONLY_TOOLS.has(c.name)) {
        // #7 跨轮去重：检查缓存
        const cacheKey = `${c.name}::${argText}`;
        const cached = readOnlyResultCache.get(cacheKey);
        if (cached) {
          result = cached;
        } else {
          result = await executeTool(call, { ...toolCtx, requirement: opts.user });
          if (result.ok) readOnlyResultCache.set(cacheKey, result);
        }
      } else {
        result = await executeTool(call, { ...toolCtx, requirement: opts.user });
        // open_project 可能在本轮切换项目根；锁定根的分析步骤绝不传播任何根变化。
        if (!toolCtx.rootLocked && toolCtx.root && toolCtx.root !== opts.root) opts.root = toolCtx.root;
        // L6 写盘回读：工具自报成功不等于真落盘，立刻读回核对（空文件 / 读不到一律判失败）。
        if (result.ok && WRITE_BACK_TOOLS.has(c.name)) {
          const targetPath = str(
            (call.args as { path?: unknown }).path ??
              (result.data as { path?: unknown; entryPath?: unknown } | undefined)?.path ??
              (result.data as { entryPath?: unknown } | undefined)?.entryPath,
          );
          if (targetPath) {
            const back = await executeTool(
              { name: "read_file", args: { path: targetPath } },
              { ...toolCtx, requirement: opts.user },
            );
            const body = back.ok
              ? str(
                  (back.data as { content?: unknown; code?: unknown; text?: unknown } | undefined)?.content ??
                    (back.data as { code?: unknown } | undefined)?.code ??
                    (back.data as { text?: unknown } | undefined)?.text,
                )
              : "";
            // 只有「读得到但内容为空」才判假成功；读失败（路径不在白名单 / 测试环境无盘）
            // 不误杀写盘本身，只留痕，避免把正常落盘判死。
            if (back.ok && !body.trim()) {
              result = {
                ok: false,
                tool: c.name,
                error: {
                  code: "EXEC_FAILED",
                  message:
                    `写盘后回读校验失败：${targetPath} ${back.ok ? "内容为空" : "读不回来"}。` +
                    "工具自报成功不算完成——请确认路径与完整内容后重写，并在写完后再读一次确认。",
                },
                elapsedMs: 0,
              };
            } else if (isModernWebTarget(targetPath)) {
              // 落盘即审（两层，均自动执行，不需要用户点名或额外要求）：
              //   层 2 MWG：现代 Web 写法（语义标签 / 事件绑定 / 表单标签…），命中即打回；
              //   层 3 HIG：Apple 设计规范（对比度 / 字号 / 触控 / 焦点…），高危项打回，中低危只留痕。
              const verdict = judgeModernWeb(targetPath, body);
              const design = designGate(body);
              const strikes = designGateStrikes.get(targetPath) ?? 0;
              const designBlocks = !design.ok && strikes < DESIGN_GATE_MAX_STRIKES;
              if (!verdict.ok || designBlocks) {
                const parts: string[] = [];
                if (!verdict.ok && verdict.message) parts.push(verdict.message);
                if (designBlocks) parts.push(design.message);
                result = {
                  ok: false,
                  tool: c.name,
                  error: {
                    code: verdict.ok
                      ? "REJECTED_BY_DESIGN_GATE"
                      : (verdict.code as "REJECTED_BY_MODERN_WEB_RULES"),
                    message: parts.join("\n\n"),
                  },
                  elapsedMs: 0,
                };
                if (designBlocks) {
                // 有界：新路径先把最旧的一条挤掉（Map 插入序），避免长跑进程里无限增长
                if (!designGateStrikes.has(targetPath) && designGateStrikes.size >= DESIGN_GATE_MAX_ENTRIES) {
                  const oldest = designGateStrikes.keys().next().value;
                  if (oldest !== undefined) designGateStrikes.delete(oldest);
                }
                designGateStrikes.set(targetPath, strikes + 1);
              }
                try {
                  useLogStore().push(
                    "ORCHESTRATOR",
                    designBlocks
                      ? `🛑 设计门禁打回：${targetPath} 有 ${design.blocking.length} 处高危 HIG 问题（对比度/字号/触控/焦点），清单已交给 @Healer`
                      : `🛑 MWG 门禁打回：${targetPath} 有 ${verdict.violations.length} 处违规，清单已交给 @Healer`,
                    "warn",
                  );
                } catch {
                  /* 单测 / 非 Pinia 环境忽略 */
                }
              } else if (design.findings.length) {
                // 自动审查确实跑了：中低危只留痕，不阻断、不打断流程
                try {
                  useLogStore().push(
                    "ORCHESTRATOR",
                    `🎨 HIG 自动审查：${targetPath} ${auditSummary(design.findings)}（不阻断，可按建议打磨）`,
                    "info",
                  );
                } catch {
                  /* 单测 / 非 Pinia 环境忽略 */
                }
              }
            }
          }
        }
      }
      steps.push({ turn, call, result });
      // V8.0 收尾：追踪写入 / 编译标志，供 final 分支决定是否自动推进构建。
      // compiled 只认「真正触发成功的构建」——被门禁拦下或失败的 compile 不置位，
      // 这样 expectBuild 的自动推进仍能在「写完源码但没编译成」时把任务推回模型。
      if ((c.name === "write_file" || c.name === "apply_patch") && result.ok) {
        wroteSource = true;
        turnWroteSource = true;
      }
      if (c.name === "compile" || c.name === "build") {
        const data = result.data as { ok?: boolean; durationMs?: number } | undefined;
        // startBuild 的 { buildId } 只代表受理；只有 BuildDone(ok:true) 才算构建成功。
        compiled = result.ok && data?.ok === true && typeof data.durationMs === "number";
      }
      // 每步置信分：构建/编译成功是客观证据（可到 95），普通工具成功封顶 85，失败 25
      const stepConfidence =
        (c.name === "compile" || c.name === "build") && result.ok
          ? objectiveConfidence(95, "构建客观通过")
          : result.ok
            ? inferredConfidence(75, "工具调用返回成功")
            : inferredConfidence(25, `工具失败：${result.error?.code ?? "unknown"}`);
      traceEvent(
        "tool",
        result.ok,
        skipReason ? `${c.name}（备选路径已跳过）` : c.name,
        {
          turn,
          code: result.error?.code,
          elapsedMs: result.elapsedMs,
          pathScore: scoreToolPath(c.name, pathStats(), { expectBuild: !!opts.expectBuild }),
        },
        stepConfidence,
      );
      if (!skipReason) noteToolPath(c.name, result.ok);
      // 写入检查点：每步都留痕（seq / 角色 / 动作 / 置信分），断点恢复时能还原“做到哪一步”
      try {
        const rs = useRunStateStore();
        if (rs.current) {
          const seq = rs.step(
            "coder",
            c.name,
            (result.error?.message ?? JSON.stringify(result.data ?? {})).slice(0, 300),
            stepConfidence,
          );
          // 每 3 步或构建成功时落一次快照：崩溃/断电后最多丢 2 步
          const milestone =
            seq % 3 === 0 ||
            ((c.name === "compile" || c.name === "build") && result.ok);
          if (milestone) void rs.save();
        }
      } catch {
        // 无 Pinia / 浏览器环境：检查点降级为无，不影响工具执行
      }
      // A 级守卫红字：覆盖命门文件被放行时，终端必须留痕（用户一眼能看到）
      const guardInfo = (result.data as { guard?: { file?: string; backup?: string | null } } | undefined)
        ?.guard;
      if (guardInfo?.file) {
        useLogStore().push(
          "GUARDIAN",
          `[GUARD] ⚠ 命门文件被覆盖：${guardInfo.file}` +
            (guardInfo.backup ? `（已强制备份 ${String(guardInfo.backup).split(/[\\/]/).pop()}）` : "（备份缺失，仅快照可回滚）"),
          "warn",
        );
      }
      // A 级拒绝：没读就覆盖命门文件 → 落盘层已拦下，这里把原因亮出来（模型同时收到结构化回执）
      if (!result.ok && result.error?.code === "GUARDED_NEEDS_READ") {
        useLogStore().push(
          "GUARDIAN",
          `[GUARD] ⛔ 拒绝写入命门文件（本轮未 read_file 确认）：${result.error.message.slice(0, 200)}`,
          "err",
        );
      }
      // 并发写保护：手上的版本已被别人改过 → 落盘层整笔拒绝，提示先重读再改
      if (!result.ok && result.error?.code === "STALE_WRITE") {
        useLogStore().push(
          "GUARDIAN",
          `[REV] ⛔ 拒绝覆盖（内容已被别的会话改过，先 read_file 再改）：${result.error.message.slice(0, 200)}`,
          "err",
        );
      }
      // #3 语义差异 + #1 跨轮去重：read_file 重复读取时返回差异而非全文；写盘成功时失效缓存。
      if (result.ok && c.name === "read_file") {
        const rd = result.data as { path?: string; code?: string; sha?: string } | undefined;
        const p = rd?.path;
        const code = rd?.code ?? "";
        const sha = rd?.sha ?? "";
        if (p && sha) {
          const prev = fileReadCache.get(p);
          if (prev && prev.sha === sha) {
            // 文件未变化：返回精简标记，避免重复全文
            result = {
              ...result,
              data: { path: p, unchanged: true, sha, note: "文件自上次读取以来未变化，复用缓存内容" },
            };
          } else if (prev && prev.sha !== sha) {
            // 文件已变化：返回行级差异
            const diffLines = simpleLineDiff(prev.code, code);
            result = {
              ...result,
              data: {
                path: p,
                changed: true,
                previousSha: prev.sha,
                currentSha: sha,
                diff: diffLines,
                note: "文件已变化，仅返回差异（新增/删除行）",
              },
            };
          }
          // 更新缓存
          if (!prev || prev.sha !== sha) {
            fileReadCache.set(p, { code, sha });
          }
        }
      }
      // 写盘成功时失效所有只读缓存（文件可能已变化）
      if (result.ok && WRITE_BACK_TOOLS.has(c.name)) {
        readOnlyResultCache.clear();
        fileReadCache.clear();
        const wd = result.data as { path?: string; entryPath?: string } | undefined;
        const wp = wd?.path ?? wd?.entryPath;
        // #2 增量验证：写盘后自动对单文件做语法检查，把结果追加到工具回执。
        // 仅 C/C++ 文件自动跑 g++ -fsyntax-only（通过 syntax_check 工具），其他语言留痕建议。
        if (wp && /\.(cpp|cc|cxx|c|h|hpp)$/i.test(wp)) {
          try {
            const check = await executeTool(
              { name: "syntax_check", args: { file: wp } },
              { ...toolCtx, requirement: opts.user },
            );
            if (check.ok) {
              // syntax_check 返回 SyntaxReport{ok,files:[{file,ok,errors}]}，无顶层 errors——
              // 从 files 聚合未通过文件的错误行（P1-6 根因：读 data.errors 恒为 undefined，
              // 提示永远「通过」）。单文件模式下 files 只有当前写入的那个文件。
              const d = check.data as
                | { files?: Array<{ ok?: boolean; errors?: unknown[] }> }
                | undefined;
              const allErrors = (d?.files ?? []).flatMap((f) => (f.ok ? [] : (f.errors ?? [])));
              const errCount = allErrors.length;
              const hint = errCount > 0
                ? `⚠ 增量验证：syntax_check 发现 ${errCount} 个错误，请根据错误信息修复`
                : "✓ 增量验证：syntax_check 通过，无语法错误";
              if (result.data && typeof result.data === "object") {
                (result.data as Record<string, unknown>)._incrementalVerify = hint;
                (result.data as Record<string, unknown>)._syntaxErrors = allErrors;
              }
            }
          } catch {
            // 验证失败不阻断主流程，仅留痕
          }
        } else if (wp) {
          if (result.data && typeof result.data === "object") {
            (result.data as Record<string, unknown>)._incrementalVerify =
              `建议对 ${wp} 运行对应语言的语法/类型检查`; }
        }
      }
      // #8 工具能力自评估：更新成功率画像；低成功率时注入提示。
      {
        const perf = toolPerf.get(c.name) ?? { calls: 0, successes: 0 };
        perf.calls += 1;
        if (result.ok) perf.successes += 1;
        else perf.lastError = result.error?.message?.slice(0, 120);
        toolPerf.set(c.name, perf);
        // #1 失败模式库：记录/匹配错误签名
        if (!result.ok) {
          const errCode = result.error?.code ?? "UNKNOWN";
          const errFragment = (result.error?.message ?? "").slice(0, 80).replace(/\s+/g, " ");
          const sig = `${c.name}::${errCode}::${errFragment}`;
          const fp = failurePatterns.get(sig) ?? { count: 0, lastMsg: errFragment, fixes: [] };
          fp.count += 1;
          fp.lastMsg = errFragment;
          failurePatterns.set(sig, fp);
          // 重复失败提示：同一签名失败 2+ 次
          if (fp.count >= 2) {
            const hint = `🔁 该失败模式已出现 ${fp.count} 次（${c.name}/${errCode}）。请勿重复相同参数，换一种做法或先分析根因。`;
            if (result.data && typeof result.data === "object") {
              (result.data as Record<string, unknown>)._failurePatternHint = hint;
            } else {
              result = { ...result, data: { ...(result.data as object ?? {}), _failurePatternHint: hint } };
            }
          }
        }
        // 低成功率提示：3+ 次调用且成功率 < 50%
        if (perf.calls >= 3 && perf.successes / perf.calls < 0.5 && result.ok) {
          const hint = `⚠ 该工具最近 ${perf.calls} 次调用中 ${perf.calls - perf.successes} 次失败（主要：${perf.lastError ?? "未知"}），建议调整参数或换用其他工具`;
          if (result.data && typeof result.data === "object") {
            (result.data as Record<string, unknown>)._capabilityHint = hint;
          } else {
            result = { ...result, data: { ...(result.data as object ?? {}), _capabilityHint: hint } };
          }
        }
      }
      messages.push({
        role: "tool",
        tool_call_id: c.id,
        name: c.name,
        content: resultPayload(result, maxToolChars, c.name),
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
        // 自动推进预算耗尽后必须诚实失败，不能把未执行步骤包装成成功。
        const planned = tracker.current;
        if (planned && planned.steps.length && !isPlanSettled(planned)) {
          const pending = planned.steps.filter((s) => s.status !== "done" && s.status !== "skipped");
          if (pending.length) {
            if (planNudges >= 2) {
              return done({
                ok: false,
                stopReason: "plan_failed",
                content:
                  `【计划未完成】自动推进 ${planNudges} 次后仍有 ${pending.length} 步未结束：` +
                  `${pending.map((s) => `${s.id}·${s.title}（${s.status}）`).join("；")}。`,
                model,
                steps,
                messages,
              });
            }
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
        // 需求完成级 · 验收逐条核对：未满足项先回灌修复，预算耗尽后诚实失败。
        if (planned?.acceptance?.length) {
          const unmet = planned.acceptance.filter((a) => a.met !== true).map((a) => a.text);
          if (unmet.length) {
            if (acceptNudges >= 2) {
              return done({
                ok: false,
                stopReason: "plan_failed",
                content: `【验收未通过】自动复验 ${acceptNudges} 次后仍有 ${unmet.length} 项未满足：${unmet.join("；")}。`,
                model,
                steps,
                messages,
              });
            }
            acceptNudges++;
            traceEvent("plan", false, "acceptance_unconfirmed_finish", { unmet });
            messages.push({
              role: "user",
              content:
                `【验收未确认】你已声明验收标准，请在 \`\`\`plan 的 acceptance 里逐条标注 met：` +
                `已满足标 {\"text\":\"…\",\"met\":true}，未满足标 {\"text\":\"…\",\"met\":false}（未满足须继续修）。` +
                `当前未确认：${unmet.join("；")}。全部 met:true 才能 finish。`,
            });
            break;
          }
        }
        // 自我反思（只在多步计划收尾时触发一次）：核对用户最初需求是否真完成，遗漏则补回 Plan
        if (!reflected && planned && planned.steps.length >= 2) {
          reflected = true;
          traceEvent("plan", true, "reflect_gate", { turn });
          try {
            useLogStore().push(
              "ORCHESTRATOR",
              "🔍 全部步骤完成，进入自我反思：核对原始需求是否真的完成",
              "info",
            );
          } catch {
            /* 单测 / 非 Pinia 环境忽略 */
          }
          messages.push({ role: "user", content: REFLECT_PROMPT });
          break;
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
      // 备选路径跳过是“主动不执行”，不是失败：不计失败次数，也不触发自省/缺口引导
      if (!result.ok && !skipReason) {
        const gateCode = result.error?.code;
        // 两类门禁都是「可重试提示」：设计门禁与 MWG 一样走原地修正，不计失败、不掐计划。
        const gateRetry =
          gateCode === "REJECTED_BY_MODERN_WEB_RULES" || gateCode === "REJECTED_BY_DESIGN_GATE";
        const retryable = gateRetry || (!!result.error?.message && TRUNC_RE.test(result.error.message));
        if (retryable && retryableStreak < 3) {
          // 门禁/截断是可重试提示，不是掐断计划的凶手：不置 turnFailed，不累计 failures。
          retryableStreak++;
          pendingRetryable = {
            message:
              (gateCode === "REJECTED_BY_DESIGN_GATE"
                ? "【设计门禁 · 原地修正】本轮网页未过 Apple HIG 硬门禁（对比度/字号/触控/焦点），未计失败。请按清单只改这几处再重新落盘，不要重写整份页面。\n"
                : gateCode === "REJECTED_BY_MODERN_WEB_RULES"
                  ? "【现代 Web 门禁 · 原地重试】本轮网页落盘不合规，未计失败。请按下面清单在原文上定点改，再重新落盘；不要跳到别的步骤。\n"
                  : "【输出被截断 · 原地重试】本轮写盘被拒绝，未计失败。绝对不要重写整份代码：只输出缺失的尾部片段，用 apply_patch 追加；或改用 write_text 分块（先写 HTML+CSS 头，再 append 脚本尾）。\n") +
              (result.error?.message ?? ""),
          };
        } else {
          turnFailed = true;
          failures++;
        }
        // 只有「真失败」（不可重试，或重试已超 3 次）才参与动态重规划 / 缺口识别
        if (!retryable || retryableStreak >= 3) {
          if (c.name === lastFailedToolName) {
            sameToolFailStreak++;
          } else {
            lastFailedToolName = c.name;
            sameToolFailStreak = 1;
          }
          // 同「错误类别」跟踪：换了工具但错在同一个根因（路径/依赖/权限/语法…），
          // 同样算同类型连续失败，照样要在第 2 次触发 replan，不给「换工具硬试」留空子。
          const failKind = classifyErrorKind(
            [result.error?.message, result.error?.code, JSON.stringify(result.data ?? {})]
              .filter(Boolean)
              .join("\n"),
          );
          if (failKind !== "unknown" && failKind === lastFailKind) {
            sameKindFailStreak++;
          } else if (failKind !== "unknown") {
            lastFailKind = failKind;
            sameKindFailStreak = 1;
          }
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
        }
      } else if (result.ok) {
        turnToolOk = true;
        retryableStreak = 0;
        pendingRetryable = null;
        // 元工具（load_tool 等）只是展开 schema，不算业务进展，不能作为步骤完成证据。
        if (c.name !== "finish" && !isMetaTool(c.name)) turnOkTools.push(c.name);
        if (
          (c.name === "compile" || c.name === "build") &&
          (result.data as { ok?: boolean } | undefined)?.ok === true
        ) {
          turnBuildOk = true;
        }
        // 第 3 条 · 无进展才停：工具成功 = 有实质进展，重置失败计数与自省引导额度。
        // 这样只要模型每轮内有一次成功就不停（接近「直到 finish」）；
        // 仅连续失败（无任何进展）才累计到阈值停止，避免在原地打转。
        failures = 0;
        selfReflectNudges = 0;
      }
    }

    // 循环结束后再推（不能在 tool_calls 中间插 user 消息，会破坏 tool 消息序列）
    if (pendingRetryable) {
      messages.push({ role: "user", content: pendingRetryable.message });
      pendingRetryable = null;
    }
    if (pendingGap) {
      nudgedGaps.add(pendingGap.entity);
      if (gapNudges < 2) {
        gapNudges++;
        messages.push({ role: "user", content: gapNudge(pendingGap, { allowInstall: pluginInstall }) });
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

    // 失败自省引导（区别于 gapNudge）：本轮有工具失败、且未触发能力缺口引导时，
    // 推一条自省指令，让模型下一轮「先读错误定位根因、说清失败原因与改法、再动手」，
    // 而不是平台替它重试。最多推 2 次，避免失败反复时刷屏。
    if (turnFailed && !pendingGap && selfReflectNudges < 2) {
      selfReflectNudges++;
      messages.push({
        role: "user",
        content:
          "【失败自省】上一步工具失败了。请先读结构化错误（error.context.suggestion / file / line）定位根因，说清失败原因与下一步改法，再调用工具；禁止不明原因就原样重试或直接放弃。",
      });
      traceEvent("tool", false, "self_reflect", { turn });
    }

    // V9.0 L6 动态重规划：同一工具连续 2 次失败，或同一类根因连续 2 次失败（跨工具也作数）
    // → 强制推翻原计划，换一套新解法。用户铁律：连续 2 次同类型失败必须 [Replan]。
    const sameKindReplan = sameKindFailStreak >= 2 && lastFailKind !== "unknown";
    if ((sameToolFailStreak >= 2 || sameKindReplan) && replanNudges < 1) {
      replanNudges++;
      messages.push({ role: "user", content: REPLAN_PROMPT });
      try {
        useLogStore().push(
          "ORCHESTRATOR",
          sameKindReplan
            ? `♻️ 连续 ${sameKindFailStreak} 次「${lastFailKind}」类失败（工具「${lastFailedToolName ?? "未知"}」），触发动态重规划`
            : `♻️ 工具「${lastFailedToolName ?? "未知"}」连续 ${sameToolFailStreak} 次失败，触发动态重规划`,
          "warn",
        );
      } catch {
        /* 单测 / 非 Pinia 环境忽略 */
      }
      traceEvent("plan", false, "replan", { turn, tool: lastFailedToolName });
    }

    // 连续 3 次工具失败：模型在原地打转，立即熔断并交给上层降级（用户明确要求：最多重试 3 次，
    // 不允许它自己跟自己较劲跑到第 15 轮白烧 Token）。
    // 思想③：诚实失败——附尝试次数与末次错误，明确未构造出有效结果、不返回坏结果。
    if (failures >= 3) {
      return done({
        ok: false,
        stopReason: "tool_error",
        content: honestFailureContent({
          phase: "工具调用",
          attempts: failures,
          limit: 3,
          note: "连续多次工具调用失败",
          lastError: lastFailedError(steps),
        }),
        model,
        steps,
        messages,
      });
    }

    // ===== 计划状态机：按当前 doing 步推进 / 失败转 @Healer / Healer 也失败则 failed 中断 =====
    const machineCur = tracker.current;
    const doing = currentStep(machineCur);
    if (doing) {
      if (turnFailed) {
        if (stepFailStreak === 0) {
          stepFailStreak = 1;
          tracker.mutate((p) => handoffToHealer(p, doing.id), "step_handoff_healer");
          traceEvent("plan", false, "step_handoff_healer", { turn, stepId: doing.id });
          try {
            useLogStore().push(
              "ORCHESTRATOR",
              `🩹 步骤 ${doing.id}（${doing.title}）失败，转 @Healer 修复`,
              "warn",
            );
          } catch {
            /* 单测 / 非 Pinia 环境忽略 */
          }
          messages.push({
            role: "user",
            content:
              `【步骤执行失败 · 转 @Healer】当前步骤 ${doing.id}（${doing.title}）执行失败。` +
              "已转交 @Healer 修复：请先 read_file / grep 读错误根因，给出定点修复并重试；修复成功后再把该步标 done。",
          });
        } else {
          tracker.mutate((p) => markStepFailed(p, doing.id, "Healer 修复仍失败"), "step_failed");
          traceEvent("plan", false, "step_failed", { turn, stepId: doing.id });
          // 【L6 Reflection】步骤失败：先推翻旧方案重规划（回灌反思提示继续跑），
          // 绝不在此处 return 触发上层「回退纯 API 流水线」——那会让模型写代码顶替失败步骤。
          if (stepReflectNudges < 1) {
            stepReflectNudges++;
            stepFailStreak = 0;
            stepStallStreak = 0;
            messages.push({ role: "user", content: STEP_FAILED_REFLECT_PROMPT });
            try {
              useLogStore().push(
                "ORCHESTRATOR",
                `♻️ 步骤 ${doing.id}（${doing.title}）@Healer 修复仍失败，触发反思重规划（放弃旧方案、重新生成全新 Plan）`,
                "warn",
              );
            } catch {
              /* 单测 / 非 Pinia 环境忽略 */
            }
            traceEvent("plan", false, "step_reflect_replan", { turn, stepId: doing.id });
            continue;
          }
          try {
            useLogStore().push(
              "ORCHESTRATOR",
              `❌ 计划步骤 ${doing.id}（${doing.title}）@Healer 修复仍失败，任务中断`,
              "err",
            );
          } catch {
            /* 单测 / 非 Pinia 环境忽略 */
          }
          return done({
            ok: false,
            stopReason: "plan_failed",
            content:
              `计划步骤 ${doing.id}（${doing.title}）执行失败且 @Healer 未能修复，任务已中断。` +
              (lastFailedError(steps) ? `末次错误：${lastFailedError(steps)}` : ""),
            model,
            steps,
            messages,
          });
        }
      } else if (turnToolOk) {
        // 硬校验：本轮虽有工具成功，但必须满足该步骤类型的完成标准，才算 done。
        // 关键约束：list_dir 成功≠扫描完成；发起 compile≠构建成功。
        const ctx = { okTools: turnOkTools, buildOk: turnBuildOk, noFailure: !turnFailed };
        if (!stepCompletionSatisfied(doing, ctx)) {
          stepStallStreak++;
          const kind = classifyStep(doing);
          traceEvent("plan", false, "step_unmet", {
            turn,
            stepId: doing.id,
            kind,
            okTools: turnOkTools,
          });
          if (stepStallStreak <= 2) {
            const hint =
              kind === "scan"
                ? "该步是扫描/分析步：仅 list_dir、浏览目录不算完成，必须 read_file 或 grep 至少一个核心文件并给出结论。"
                : kind === "build"
                  ? "该步是编译/构建步：必须真正调用 compile / build 并拿到 ok:true 的构建终态；仅发起调用或只看日志不算完成。"
                  : kind === "verify"
                    ? "该步是验证步：必须真实跑一次验证（编译 / 测试 / 冒烟），口头声明不算完成。"
                    : "该步尚未拿到任何成功的工具结果，请真正执行该步。";
            messages.push({
              role: "user",
              content:
                `【步骤未达标】步骤 ${doing.id}（${doing.title}）未满足完成标准，不能推进下一步。${hint}`,
            });
          } else {
            tracker.mutate((p) => markStepFailed(p, doing.id, "多次未满足步骤完成标准"), "step_failed");
            traceEvent("plan", false, "step_failed", { turn, stepId: doing.id });
            // 【L6 Reflection】同上：步骤失败先重规划，绝不 return 触发上层回退流水线。
            if (stepReflectNudges < 1) {
              stepReflectNudges++;
              stepFailStreak = 0;
              stepStallStreak = 0;
              messages.push({ role: "user", content: STEP_FAILED_REFLECT_PROMPT });
              try {
                useLogStore().push(
                  "ORCHESTRATOR",
                  `♻️ 步骤 ${doing.id}（${doing.title}）多次未满足完成标准，触发反思重规划（放弃旧方案、重新生成全新 Plan）`,
                  "warn",
                );
              } catch {
                /* 单测 / 非 Pinia 环境忽略 */
              }
              traceEvent("plan", false, "step_reflect_replan", { turn, stepId: doing.id });
              continue;
            }
            try {
              useLogStore().push(
                "ORCHESTRATOR",
                `❌ 步骤 ${doing.id}（${doing.title}）多次未满足完成标准，任务中断`,
                "err",
              );
            } catch {
              /* 单测 / 非 Pinia 环境忽略 */
            }
            return done({
              ok: false,
              stopReason: "plan_failed",
              content:
                `计划步骤 ${doing.id}（${doing.title}）多次执行仍未满足完成标准（类型 ${kind}），任务已中断。`,
              model,
              steps,
              messages,
            });
          }
        } else {
          // 本轮无失败且满足该步硬标准 → 判定完成，自动推进下一个 pending 步
          stepFailStreak = 0;
          stepStallStreak = 0;
          const advanced = tracker.mutate((p) => markStepDone(p, doing.id), "step_done_advance");
          if (advanced) {
            turnStepAdvanced = true;
            traceEvent("plan", true, "step_done_advance", { turn, stepId: doing.id });
            const nxt = currentStep(tracker.current);
            if (nxt) {
              messages.push({
                role: "user",
                content:
                  `【步骤完成】步骤 ${doing.id} 已完成，自动进入下一步 ${nxt.id}（${nxt.title}）。` +
                  "请按该步执行；完成后继续推进。",
              });
            }
          }
        }
      }
    }
    // P0 无进展熔断：轮数没到、也没连续失败，但模型在「原地打转」时也必须停。
    // 两类判据：
    //   ① 连续 NO_PROGRESS_REPEAT_LIMIT 轮「业务工具签名 + 结构化结果」完全一致 → 空转；
    //   ② 连续 READ_ONLY_IDLE_LIMIT 轮只调只读工具、全程零写盘/零编译 → 无限探索。
    // 有失败时不计（失败由 failures>=4 → tool_error 专门收口），控制类工具不计。
    if (!turnFailed) {
      const business = calls.filter((c) => !CONTROL_TOOLS.has(c.name));
      if (business.length) {
        const callSig = business.map((c) => `${c.name}:${c.arguments ?? ""}`).join("|");
        const resultSig = steps
          .filter((s) => s.turn === turn && !CONTROL_TOOLS.has(s.call.name))
          .map(
            (s) =>
              `${s.call.name}:${s.result.ok ? 1 : 0}:${lightStableSignature(s.result.data ?? s.result.error ?? {})}`,
          )
          .join("|");
        const turnSig = `${callSig}##${resultSig}`;
        if (turnSig === lastTurnSig) noProgressStreak++;
        else {
          lastTurnSig = turnSig;
          noProgressStreak = 1;
        }
        if (noProgressStreak >= NO_PROGRESS_REPEAT_LIMIT) {
          try {
            useLogStore().push(
              "ORCHESTRATOR",
              `🧯 连续 ${noProgressStreak} 轮重复同一批工具调用且结果完全一致，已判定原地打转并熔断`,
              "warn",
            );
          } catch {
            /* 单测 / 非 Pinia 环境忽略 */
          }
          return done({
            ok: false,
            stopReason: "no_progress",
            content:
              `检测到连续 ${noProgressStreak} 轮重复执行同一批工具调用且结果完全一致（无任何进展），` +
              `已自动熔断，避免继续空转消耗 token。重复内容：${callSig.slice(0, 200)}`,
            model,
            steps,
            messages,
          });
        }
        const allReadOnly = business.every((c) => READ_ONLY_TOOLS.has(c.name));
        // P0 无收敛熔断（补丁 2）：本轮无任何「产物级推进」（无真实写盘、无编译成功、无步骤标
        // done）→ 连续 NO_CONVERGE_TURNS_LIMIT 轮即判原地打转。本判据**不区分 readOnlyLane**：
        // 分析通道虽跳过 readOnlyTurns（分析本就只读），但同样必须收敛给出结论，否则模型可以
        // 每轮输出一句「我再看看」、调不同工具、从不 finish——noProgressStreak（签名每轮变）
        // 与 SILENT（有正文）都拦不住，此前唯一兜底只剩 max_turns。落到「第 8 轮必须给出结论」。
        const turnProductive = turnWroteSource || turnBuildOk || turnStepAdvanced;
        if (turnProductive) {
          noConvergeTurns = 0;
        } else {
          noConvergeTurns++;
          if (noConvergeTurns >= NO_CONVERGE_TURNS_LIMIT) {
            try {
              useLogStore().push(
                "ORCHESTRATOR",
                `🧯 连续 ${noConvergeTurns} 轮既未写盘、未编译成功、也未推进步骤，已判定原地打转并熔断`,
                "warn",
              );
            } catch {
              /* 单测 / 非 Pinia 环境忽略 */
            }
            return done({
              ok: false,
              stopReason: "no_progress",
              content:
                `模型连续 ${noConvergeTurns} 轮调用工具，但始终没有真实写盘、编译成功或推进步骤（仅在读取/探查），` +
                "判定为无界探索，已自动熔断。请直接给出结论，或先落盘源码再继续。",
              model,
              steps,
              messages,
            });
          }
        }
        if (!readOnlyLane && allReadOnly && !wroteSource && !compiled) {
          readOnlyTurns++;
          if (readOnlyTurns >= READ_ONLY_IDLE_LIMIT) {
            try {
              useLogStore().push(
                "ORCHESTRATOR",
                `🧯 连续 ${readOnlyTurns} 轮只读查看、零写盘零编译，已判定无限探索并熔断`,
                "warn",
              );
            } catch {
              /* 单测 / 非 Pinia 环境忽略 */
            }
            return done({
              ok: false,
              stopReason: "no_progress",
              content:
                `已连续 ${readOnlyTurns} 轮只做只读查看（${business.map((c) => c.name).join("、")}），` +
                "全程没有写入或编译任何文件，判定为原地打转，已自动熔断。请直接给出结论，或先落盘源码再继续。",
              model,
              steps,
              messages,
            });
          }
        } else {
          readOnlyTurns = 0;
        }
      }
    } else {
      lastTurnSig = "";
      noProgressStreak = 0;
      readOnlyTurns = 0;
    }
    turnToolOk = false;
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

/**
 * L6 多智能体自主编排执行器：按角色计划（rolesForTask）依次驱动 runModelToolLoop。
 * - 首角色失败 → 沿计划换下一角色重跑（注入新角色工作规范 + 按角色裁剪工具）；
 * - 任一角色成功 → 聚合为整体成功（buildOrchestrationResult 语义：任一成功即整体成功）；
 * - 全部失败 → 返回最后一角色结果（ok=false，附全部角色 outcome，供上层降级 generate）。
 *
 * 与单次 runModelToolLoop 完全兼容：不传 plan / plan 只有主角色时，行为退化为原逻辑。
 * 不改变 runModelToolLoop 本体——换角色是「编排层」的循环，不是工具循环内部逻辑。
 */
export async function runOrchestratedLoop(
  opts: ModelToolLoopOptions,
  plan?: AgentRole[],
): Promise<ModelToolLoopResult> {
  const M = await import("../utils/managerAgent");
  const roles = plan && plan.length ? plan : [M.classifyTaskRole(opts.user)];
  const outcomes: RoleOutcome[] = [];
  let last: ModelToolLoopResult | null = null;
  let handoff = "";
  for (let i = 0; i < roles.length; i++) {
    const role = roles[i];
    const roleSystem = M.systemInjectionForRole(role);
    // 上一角色（架构师）产出的方案作为下游角色的输入：架构师只出设计、不落盘不编译，
    // 所以它「成功」不等于任务完成，必须显式交棒给编码角色继续。截 2,000 字防止吃爆上下文。
    const handoffBlock = handoff ? `\n\n${handoff.slice(0, 2000)}` : "";
    const loopOpts: ModelToolLoopOptions = {
      ...opts,
      role,
      system: roleSystem ? `${opts.system.trim()}${handoffBlock}\n\n${roleSystem}`.trim() : opts.system,
    };
    last = await runModelToolLoop(loopOpts);
    // 本轮若通过 open_project 切换了项目根，交给下一个角色沿用，避免又退回旧项目
    if (loopOpts.root && loopOpts.root !== opts.root) opts.root = loopOpts.root;
    // note 是聚合摘要（buildOrchestrationResult 拼 role:✓/✗(note)）：成功取内容首 48 字，
    // 失败取 stopReason；完整 content 由外层 { ...last } 保留，不在此截断。
    outcomes.push({
      role,
      ok: last.ok,
      note: last.ok ? last.content.slice(0, 48) : last.stopReason ?? "tool_error",
    });
    if (last.ok && role === "architect" && i + 1 < roles.length) {
      handoff = `【架构方案（@Architect 产出 · 交棒落地）】\n${last.content}`;
      continue;
    }
    if (last.ok) break;
  }
  if (!last) {
    return {
      ok: false,
      stopReason: "tool_error",
      content: "编排未执行任何角色",
      model: "",
      steps: [],
      messages: [],
      plan: null,
      planHistory: [],
    };
  }
  // 聚合：任一角色成功即整体成功；结果携带最后执行角色（成功角色）的产物/计划。
  const agg = M.buildOrchestrationResult(outcomes);
  return { ...last, ok: agg.ok };
}
