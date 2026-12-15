// 🚀 开发者模式：纯 API 驱动，彻底不碰网页 RPA（web_ai_bridge.js）。
//
// 用户点发送 → 直接请求「外脑网关」（OpenAI 兼容 /chat/completions，如 DSH 本地网关）
// → 代码落盘 → 本地编译 → 编译失败把报错原样发回网关重写（最多 2 次）→ 仍失败则中止。
import { defineStore } from "pinia";
import { api, errMsg, type BookExtractResult, type BrainConfig } from "../api/invoke";
import { resolvePersona } from "../utils/personaFile";
import type { BuildDone } from "../api/events";
import { onDevFallback, onDevStream, onDevWarn } from "../api/events";
import { markDevStreamBeat, resetDevStreamBeat } from "./devStreamBeat";
// 报告数字出处审计：分析结论里的「行数/份数/测试数」必须有本轮工具证据
import { auditReportNumbers, evidenceFooter, evidenceTextOf, structuredNumbersOf } from "../utils/evidenceGate";
import { isDashboardRequirement } from "./reqLastText";
import { useBuildStore, NO_SOURCE_TOAST_TEXT } from "./build";
import { usePreviewStore } from "./preview";
import { useProjectStore } from "./project";
import { classifyExecutionMode, classifyUserIntent, decomposeRequirement, domainLockBlock, isAnalyzeIntent, isPureChatTurn, MODEL_FALLBACK_RULE, useRequirementStore } from "./requirement";
import { initialPlan } from "./planEvolution";
import { useMemoryStore } from "./memory";
// 情境参谋的结论（由主脑传入）：路线 / 必须守住的边界 / 是否该先澄清
import {
  dispatchJobModels,
  jobModelReason,
  rankProviders,
  strongProviderPool,
  type JobTier,
  type ScoutBrief,
} from "./scout";
import { useProviderHealthStore } from "./providerHealth";
import { useSkillsStore, detectCodeLanguage } from "./skills";
import { useSkillBrainStore } from "./skillBrain";
import { useTaskQueueStore } from "./taskQueue";
import { shouldNotifyDone, useTrayQueueStore } from "./trayQueue";
import { useSessionModeStore } from "./sessionMode";
import { notifyLocalGatewayOffline, useToastStore } from "./toast";
import { useUsageStore } from "./usage";
import { useSecurityStore } from "./security";
import {
  DESKTOP_LOOP_PROMPT,
  circuitBreakerAdvice,
  runModelToolLoop,
  runOrchestratedLoop,
  type CircuitBreakerAdvice,
  type ModelToolLoopResult,
} from "./toolLoop";
import type { TaskExecutionContext, TaskExecutionResult } from "./scheduler";
// A 级命门写入守卫：任务开局清零「本轮已读」记账
import {
  resetWriteGuard,
  guardedReadPaths,
  noteRead,
  isGuardFile,
  guardWarning,
} from "./writeGuard";
import { executeTool } from "./toolRegistry";
import { acceptBuildWithIntent } from "./verify";
import { useFederationStore } from "./federation";
import { NAMED_ALIAS } from "../utils/intentContract";
import { stripTargetBlock } from "../utils/targetBlock";
import { disciplineBlockFor } from "../utils/conversationDiscipline";
import type { BrainActionHint } from "../utils/intentClassifier";
import {
  designIntelligenceBlock,
  shouldApplyDesignIntelligence,
} from "../utils/designIntelligence";
import { engineeringIntelligenceBlock } from "../utils/engineeringIntelligence";
import { l6FrontMaxTurns, l6MaxContextChars, refreshContextBudgetFromQuota } from "../utils/l6Limits";
import { buildIncrementalEditBlock, needsContext } from "../utils/intentUnderstanding";
import { renderIRBlock } from "../utils/intentIR";
import { loadSkillMount, loadUiMount, loadMaterialMount, loadLogoMount, loadModernWebMount, loadTaggedSkillBlock, loadRoutedSkillBlock } from "../utils/skillMount";
// 编译失败先分诊（只定类 + 只准改什么），再交给能力缺口模块给安装路径：
// 两模块职责不重叠——分诊管「这轮怎么改代码」，缺口管「缺的东西去哪装」。
import { triageBuildError, triageRepairInstruction } from "../utils/buildErrorTriage";
import { detectCapabilityGap, gapLogLine } from "../utils/capabilityGap";
import { rolesForTask, systemInjectionForRole } from "../utils/managerAgent";
import { ANTI_REDUNDANCY_RULES } from "../utils/antiRedundancy";
import { creedBlock } from "../utils/architectCreed";
// L7 缺口 #4：Eval 结果回流调度（evolved 明显更优时给生成链加强化约束）
import { evalScheduleBias } from "../utils/evalPolicy";
import { useEnvSnapshotStore } from "./envSnapshot";
import { useLogStore } from "./log";

export * from "./devmodePure";
import { softwareOperateBlock, resolveDesktopTask, desktopInitialDisclosed } from "./devmodePure";
import { useSoftwareOperateStore } from "./softwareOperate";
import { MAX_LINES, FORBID_READ_RE, WANTS_LAST_FAILURE_RE, guardEntryFor, envBlockFor, MAX_FIX_ROUNDS, MAX_TRUNC_RETRY, TRUNC_WRITE_RE, extractWantedProduct, extractWantedCnTitle, sanitizeProductName, CONTINUE_TAIL_CHARS, stitchContinuation, BUILD_TIMEOUT_MS, extractLocalHtmlPath, dirOfPath, extractDevAnalysisTarget, CONSTRAINT, FORCE_DEGRADE_RULE, DEV_TOOLS_SYSTEM, DESKTOP_OPERATE_SYSTEM, DESKTOP_OPERATE_PROMPT, DESKTOP_OPERATE_TOOLS, BOOK_KNOWLEDGE_RULES, DEV_INTENT_RE, UTILITY_INTENT_RE, WANTS_CODE_RE, isVagueRequirement, toPromptSearchQueries, localPromptSpec, REFUSAL_RE, FORCE_CODE_INSTRUCTION, CHAT_ONLY_SYSTEM, POSTER_SYSTEM, isPosterRequirement, sanitizePosterHtml, DevLineKind, DevLine, DevHistoryMessage, DEV_HISTORY_MESSAGES, DEV_HISTORY_USER_CHARS, compactAssistant, formatDevHistory, extractRepoUrl, DEV_JOBS, jobModel, buildLocalProjectContext, buildLocalFileContext, buildProjectRealityBlock, MAX_STREAM_CHARS, GATEWAY_PROVIDER_ID, FREE_POOL_BASE, LS_CUSTOM_GATEWAY, isFreePoolBase, resolveBrainGateway, REASON_MARK, inferProjectLanguage, isNewProductTurn, freshProductBlock, isDesktopNativeRequest, projectSkeletonBlock } from "./devmodePure";
import { extractHtml } from "./htmlDeck";
import { useLivePreviewStore } from "./livePreview";
// 流式缓冲（pending/raw/plan 去重/reason）已抽到 devStreamBuffer，这里只消费它的状态与刷新函数
import {
  STREAM_FLUSH_MS,
  PLAN_STATUS_CN,
  streamBuf,
  planStepStates,
  stripPlanFences,
  flushStreamPending,
  flushReasonPending,
  resetStreamBuffers,
  resetTurnBuffers,
} from "./devStreamBuffer";
export { planStepStates } from "./devStreamBuffer";
// P0 死循环熔断：思考流重复检测（纯函数模块，见 utils/streamLoopGuard）
import { createLoopGuardState, pushToLoopGuard, resetLoopGuard } from "../utils/streamLoopGuard";

// 模块级状态，与 streamBuf 同生命周期：一轮模型输出内累积思考片段。
// 命中打转后置 reasonLoopAborted，本轮流式思考直接丢弃并请求取消本轮生成。
const reasonLoopGuard = createLoopGuardState();
let reasonLoopAborted = false;
function resetReasonLoopGuard(): void {
  resetLoopGuard(reasonLoopGuard);
  reasonLoopAborted = false;
}

const WANTS_DELIVERABLE_RE =
  /(生成|写|做|实现|开发|制作|搭建|创建|输出|产出|出个|出一份|做一个|做个)/;
/** 「关键实现 / 实现思路 / 实现方式…」是分析对象，不是交付指令 */
const IMPLEMENT_AS_NOUN_RE =
  /(关键实现|核心实现|具体实现|主要实现|整体实现|实现思路|实现方式|实现原理|实现细节|实现逻辑|实现方案|实现机制|如何实现|怎么实现)/;
/**
 * 分析请求里是否真的要求产出产物。
 * 「请分析项目结构，说明关键实现和可改进点」虽然含「实现」，但那是被分析的名词，
 * 不能据此判成交付意图——否则纯分析请求会被送进代码生成链路（真机实测）。
 */
export function wantsDeliverableInAnalysis(body: string): boolean {
  const t = String(body || "");
  if (!WANTS_DELIVERABLE_RE.test(t)) return false;
  // 只有「实现」这一个软动词、且它落在「关键实现 / 实现思路」这类名词短语里时，不算交付
  const otherVerbs = /(生成|写|做(?!法)|开发|制作|搭建|创建|输出|产出|出个|出一份|做一个|做个)/.test(t);
  return !(IMPLEMENT_AS_NOUN_RE.test(t) && !otherVerbs);
}

/**
 * 分析结论是否只有一句引导开头（「下面给出关键实现与可改进点。」这类）。
 * 模型偶尔把引导句当最终答案，旧逻辑只校验 `length >= 20` 就报「已完成分析」，
 * 用户只能看到一句开头（真机复现）。引导句不是结论，必须判为未完成。
 * 判定口径：结尾停在「引导词 + 输出动词（或空）+ 短宾语 + 句末」上才算只有开头。
 * 引导词后若跟了逗号从句（「…如下，且各部分职责清晰。」）则是实质结论，不判开头。
 */
export function isPrefaceOnlyConclusion(text: string): boolean {
  const t = String(text || "").trim();
  if (!t || t.length >= 160) return false;
  return /(下面|如下|以下|接下来|后续)(给出|列出|展开|说明|介绍|汇报|陈述|详述|阐述|呈现|展示|说说|聊聊|分析)?[^。！？\n，]{0,12}[：:。]?$/.test(
    t,
  );
}


/** dev-stream / dev-fallback 事件只绑定一次，避免多轮请求重复注册 */
let devUnlisten: Array<() => void> = [];

/** 等本轮构建结束：build.start 受理后 stage 立刻离开 idle，结束时会回到 done/failed */function waitBuildDone(timeoutMs = BUILD_TIMEOUT_MS): Promise<BuildDone | null> {
  return new Promise((resolve) => {
    const build = useBuildStore();
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (!build.busy) {
        clearInterval(timer);
        resolve(build.done);
      } else if (Date.now() - t0 > timeoutMs) {
        clearInterval(timer);
        resolve(null);
      }
    }, 400);
  });
}

/** Self-Improving 级别三 · 源码自举危险开关持久化 key */
const SELFEDIT_KEY = "__wte_brain_selfedit";
/** Self-Improving 级别四 · 组合技能自动触发开关持久化 key */
const AUTOCOMBO_KEY = "__wte_brain_autocombo";
/** 开发者模式「权限审批级别」持久化 key：manual/auto/full/custom */
const RUNPERM_KEY = "__wte_dev_runperm";
/** 读取源码自举危险开关（默认关：危险操作必须显式开启，绝不默认放行） */
function readSelfEditPersisted(): boolean {
  try {
    return localStorage.getItem(SELFEDIT_KEY) === "1";
  } catch {
    return false;
  }
}
/** 读取组合技能自动触发开关（默认开：用户决策——复杂任务成功闭环后自动打包技能；
 * "0" 显式关闭，"1" 或从未设置均视为开，保证升级用户拿到的是开）。 */
function readAutoComboPersisted(): boolean {
  try {
    const v = localStorage.getItem(AUTOCOMBO_KEY);
    return v === null ? true : v === "1";
  } catch {
    return true;
  }
}
/** 读取「权限审批级别」（默认 auto=自动审批：AI 自己审常规操作，危险指令才弹黄卡；
 *  尊重用户显式选择） */
function readRunPermissionPersisted(): "manual" | "auto" | "full" {
  try {
    const v = localStorage.getItem(RUNPERM_KEY);
    if (v === "manual" || v === "auto" || v === "full") return v;
    return "auto";
  } catch {
    return "auto";
  }
}

function compactTaskText(value: unknown, max = 4000): string {
  const text = String(value ?? "").trim();
  return text.length > max ? `${text.slice(0, max)}\n…（交棒摘要已截断）` : text;
}

function structuredStepRequest(context: TaskExecutionContext): string {
  const { run, step, handoffs } = context;
  const handoffText = handoffs.length
    ? handoffs.map((handoff, index) => [
        `交棒 ${index + 1}`,
        `摘要：${compactTaskText(handoff.summary)}`,
        `证据：${handoff.evidence.slice(0, 16).join("；") || "无"}`,
        `产物：${handoff.artifacts.slice(0, 16).join("；") || "无"}`,
        `下游输入：${handoff.downstreamInputs.slice(0, 16).join("；") || "无"}`,
      ].join("\n")).join("\n\n")
    : "无直接前置交棒";
  // 【意图洞察员语义】任务级语义（副脑理解）透传给每个执行步骤：功能点/约束/产物名/功能域。
  // 步骤不能只看到「总目标+本步标题」，否则「做 3D 迷宫要通关动画」到执行员工就丢了。
  const semLines = [
    run.features?.length ? `功能点（大脑已理解，必须实现）：${run.features.join("、")}` : "",
    run.constraints?.length ? `约束（大脑已理解，必须遵守）：${run.constraints.join("、")}` : "",
    run.target && !/[\\/]/.test(run.target) ? `产物名（大脑已理解，按此命名）：${run.target}` : "",
    run.domain ? `功能域（大脑已理解）：${run.domain}` : "",
  ].filter(Boolean);
  const semBlock = semLines.length ? `【大脑已理解的用户意图（任务级，必须遵守）】\n${semLines.join("\n")}` : "";
  return [
    `【总目标】${run.goal}`,
    `【原始需求与操作目标】${run.sourceText}`,
    semBlock,
    `【当前步骤】${step.id} · ${step.title}`,
    `【本步目标】${step.goal}`,
    step.action ? `【动作】${step.action}` : "",
    step.acceptance.length ? `【验收标准】\n${step.acceptance.map((item) => `- ${item}`).join("\n")}` : "",
    step.inputs.length ? `【声明输入】${step.inputs.join("；")}` : "",
    step.outputs.length ? `【必须写入的相对路径】${step.outputs.join("；")}` : "",
    `【上游结构化交棒（唯一上游上下文，禁止索要聊天全文）】\n${handoffText}`,
  ].filter(Boolean).join("\n\n");
}

function isStructuredAnalysis(step: TaskExecutionContext["step"]): boolean {
  if (/^(analyze|analysis|research|investigate)$/i.test(step.action.trim())) return true;
  return step.outputs.length === 0 && /分析|调研|研究|审查/.test(`${step.title}\n${step.goal}`);
}

const STRUCTURED_ANALYSIS_TOOLS = ["list_dir", "read_file", "grep", "probe_command", "finish"];
const STRUCTURED_OUTPUT_TOOLS = ["list_dir", "read_file", "grep", "write_text", "finish"];

/** 步骤授权只能收窄执行边界；空授权仅用于兼容本次改造前的安全检查点。 */
function structuredAllowedTools(granted: readonly string[], boundary: readonly string[]): Set<string> {
  const requested = granted.length ? granted : boundary;
  return new Set(requested.filter((tool) => boundary.includes(tool)));
}

function loopFailure(loop: ModelToolLoopResult): TaskExecutionResult {
  const stopReason: TaskExecutionResult["stopReason"] = loop.stopReason === "canceled"
    ? "canceled"
    : loop.stopReason === "budget" || loop.stopReason === "no_progress"
      ? loop.stopReason
      : loop.stopReason === "needs_user"
        ? "blocked"
        : "execution_failed";
  const error = `工具闭环未完成（${loop.stopReason}）：${compactTaskText(loop.content, 500) || "无模型结论"}`;
  return {
    ok: false,
    stopReason,
    error,
    blockedReason: stopReason === "blocked" ? error : undefined,
  };
}

function toolStepPath(step: ModelToolLoopResult["steps"][number]): string {
  const data = step.result.data as { path?: unknown; entryPath?: unknown } | undefined;
  return String(data?.path ?? data?.entryPath ?? step.call.args?.path ?? "").trim();
}

function successfulToolEvidence(steps: ModelToolLoopResult["steps"]): string[] {
  return steps
    .filter((step) => step.result.ok && step.call.name !== "finish")
    .map((step) => `${step.call.name}${toolStepPath(step) ? ` ${toolStepPath(step)}` : ""}`)
    .slice(0, 16);
}

function writtenArtifactPaths(steps: ModelToolLoopResult["steps"]): string[] {
  const paths: string[] = [];
  for (const step of steps) {
    if (!step.result.ok || !["write_text", "write_file", "apply_patch"].includes(step.call.name)) continue;
    const data = step.result.data as {
      path?: unknown;
      entryPath?: unknown;
      files?: Array<{ path?: unknown }>;
    } | undefined;
    for (const path of [data?.path, data?.entryPath, ...(data?.files ?? []).map((file) => file.path)]) {
      const value = String(path ?? "").trim();
      if (value) paths.push(value);
    }
  }
  return [...new Set(paths)].slice(0, 32);
}

export const useDevmodeStore = defineStore("devmode", {
  state: () => ({
    // V8.0 启动姿态：开发者模式是会话内功能，开机一律回专业模式，不恢复上次选择。
    // （保留持久化会让用户「上次测完终端、下次打开直接落进终端」，被当成软件故障。）
    enabled: false,
    /**
     * Self-Improving 级别三 · 源码自举危险开关【允许主脑修改自身源码】。
     * 默认关：开启后主脑 System Prompt 注入「你的工作区是 WebToExeLhm 源码，
     * 你可以修改自己」，并暴露 read_self_source / apply_self_patch 工具。
     * 危险：主脑可自改 WebToExeLhm 源码（前端改动热重载，Rust 改动需重启）。
     */
    allowBrainSelfEdit: readSelfEditPersisted(),
    /**
     * Self-Improving 级别四 · 组合技能自动触发开关。
     * 默认开（用户决策）：复杂任务成功闭环（toolLoop 有成功步骤）后，静默把步骤
     * 自动打包成可复用组合技能插件；关闭则回到 ExtensionHub 手动一键组装。
     */
    autoComboSkill: readAutoComboPersisted(),
    /**
     * Agent 权限审批级别（3 选 1，默认 auto）：
     *   manual = 黄卡确认（所有危险 tool 执行前弹黄卡等你点允许）
     *   auto   = 自动审批（AI 自己审常规操作，高风险指令才弹黄卡）——默认
     *   full   = 完全访问（不经审批直接运行，最激进）
     */
    runPermission: readRunPermissionPersisted() as "manual" | "auto" | "full",
    /** 强制降级：选中后把「无大模型也能编译通过 + UI 完整」的硬约束注入给 AI */
    forceDegrade: false,
    busy: false,
    /**
     * 当前在岗岗位（团队页员工状态灯靠它实时点亮）：
     * 空串 = 空闲；chat / plan / code / build / fix / analysis / knowledge / desktop。
     * 与 busy 配合：busy=true 且 currentJob 有值时，对应员工显示「正在干活」。
     */
    currentJob: "" as string,
    /** 本轮是否已收到思考链（reasoning）增量，用于忙碌提示语分档 */
    reasonSeen: false,
    /**
     * 最近一次「编译打包」由托盘队列自己弹完成通知的时间戳。
     * TitleBar 在 busy 结束时据此跳过重复通知（非编译任务才补通知）。
     */
    lastTrayNotifyAt: 0,
    /**
     * V8.6 岗位分派消费健康度：jobId → 模型（仅本次运行，不持久化）。
     * 用户手动填的 job.model 永远优先；这里只填补空缺，把「采集了但没用」接上。
     */
    dispatchModels: {} as Record<string, string>,
    /** 本轮分派理由（人类可读，进日志） */
    dispatchNote: "",
    lines: [] as DevLine[],
    /** 最近 6 轮用户输入 + 模型/执行摘要（仅当前会话，不持久化） */
    history: [] as DevHistoryMessage[],
    /** 最近一个结构化步骤的真实紧凑结果；不把聊天全文当作交棒。 */
    lastTaskOutcome: null as TaskExecutionResult | null,
    /** 主脑调用 ask_user：是否正在等待用户作答 */
    askUserPending: false,
    /** 当前澄清问题 */
    askUserQuestion: "",
    /** 预设选项（空数组 = 仅自由输入） */
    askUserOptions: [] as string[],
    /** 作答回调：DevTerminal 面板提交/取消时 resolve */
    askUserResolve: null as ((answer: string | null) => void) | null,
    /**
     * P1-1 熔断自愈出口：budget / no_progress 熔断后给出三种续跑方式，
     * null = 当前没有待处理的熔断（终端据此决定是否渲染出口条）。
     */
    circuitBreaker: null as CircuitBreakerAdvice | null,
    /** 熔断 / 续跑重放用的需求原文（进入主生成路径时写入） */
    lastRequirement: "",
    /** 队列排空中（防重入：任务结束会触发 drainQueue） */
    draining: false,
    /** DevLine 稳定自增 id；配合 v-for :key="l.id" 避免 splice 后整列表 patch */
    lineSeq: 0,
    /** 本轮流式输出所在行（-1 = 还没收到增量） */
    streamIndex: -1,
    /** 本轮已接收的流式字符数 */
    streamCount: 0,
    /**
     * 本轮是否已经吐出「看得见的东西」（正文或代码）。
     * 忙碌提示语靠它分档：已经在往外冒字 →「正在极速生成中」；
     * 一个字都还没来（模型在读上下文 / 出计划 / 等首 token）→「WebToExeLhm 正在深度思考，请稍后」。
     * 不清 Zero 就会有「明明没动静还喊极速」的假进度。
     */
    streamSeenText: false,
    /** 本轮是否已触发自动降级（主通道失败 → 备用通道） */
    fallbackUsed: false,
    /** 外脑网关配置（本地面板可直接改，保存后写入 brain 配置） */
    gateway: {
      baseUrl: "",
      model: "",
      apiKey: "",
    },
    /**
     * 是否真正走 API 通道（engine=api 且当前通道带 key）。
     * 统一按 BrainConfig 判 API 链路：全局设置配了 key → 开发者 chip 显示 💰 API 而不是 🐑 免费池。
     * onFreePool 派生自它，取代「只看 gateway.baseUrl」的旧口径（自动模式下顶层为空会误判免费池）。
     */
    apiEnabled: false,
    /** 全局设置为「自动择优」：芯片显示自动，而不是代表通道的具体模型名 */
    gatewayAuto: false,
    /**
     * 悬浮岛发起、终端消费一次的指令信号（工具已收进底部悬浮岛，跨组件只能走 store）：
     * 每次 +1 表示「请打开一次 ＋ 菜单（本次操作目标 / 清空终端…）」。
     */
    terminalMenuTick: 0,
    /**
     * 物理急刹车令牌：每次开跑 +1；用户点「停止」时再 +1。
     * 流水线在每个 await 边界比对自己开跑时拿到的令牌，不一致就丢弃迟到结果——
     * 停了之后模型还会把结果吐回来，绝不能让它继续落盘/编译/烧 Token。
     */
    runSeq: 0,
    /** 停止看门狗句柄（150 秒兜底复位，防界面卡死在「停止中」） */
    stopWatchdog: 0 as unknown as ReturnType<typeof setTimeout>,
  }),
  getters: {
    /**
     * 当前线路是不是内置免费池（终端工具栏那枚 chip 用它显示 🐑 / 💰）。
     * 统一按 BrainConfig：apiEnabled 由 loadGateway 从全局配置解析，取代旧口径
     * isFreePoolBase(gateway.baseUrl)——自动模式下顶层 baseUrl 为空会误判成免费池。
     */
    onFreePool: (s): boolean => !s.apiEnabled,
  },
  actions: {
    /** 悬浮岛「本次操作目标」入口：发一次信号，终端收到就把 ＋ 菜单弹开 */
    requestTerminalMenu() {
      this.terminalMenuTick += 1;
    },
    setEnabled(on: boolean, opts?: { persist?: boolean }) {
      const wasOn = this.enabled;
      this.enabled = on;
      // 开发者终端 = 编程会话（两者是同一件事）。从儿童模式返回终端时，
      // sessionMode 仍是进儿童前被置的 chat → 底部坞只剩一颗 💬（用户看到的
      // 「儿童切开发者，下面按钮是网页聊天状态」）。进终端一律同步回编程态。
      // persist:false 用于「平台为完成某类任务自动切通道」（如 PPT 需求自动进终端），
      // 这种自动切换不写盘，避免把平台的动作当成用户的选择、影响下次开机姿态。
      if (on) useSessionModeStore().setMode("build", { persist: opts?.persist });
      // 纯 API 终端与网页 RPA 硬隔离：挂起网页定时器/抓取，并清掉上一次网页会话残留的
      // 风控告警与状态，避免「当前在 API 模式却提示网页被风控」的状态串台。
      if (on) {
        void import("./agent")
          .then(({ useAgentStore }) => {
            try {
              useAgentStore().suspendWebRuntime();
            } catch {
              /* agent store 未就绪：MainLayout watcher 兜底 */
            }
          })
          .catch(() => {});
        void import("./log")
          .then(({ useLogStore }) => {
            try {
              useLogStore().dropWebRiskNoise();
            } catch {
              /* 日志 store 未就绪：忽略 */
            }
          })
          .catch(() => {});
      }
      // V8.0 状态互斥：进入开发者模式（DevTerminal 终端）时强制关闭所有引导遮罩，
      // 避免新手引导卡片与终端同时渲染导致界面状态重叠错乱。
      if (on) {
        // 开发者模式硬隔离：原生 WebView2 永远盖在 HTML 之上，必须立即隐藏中间网页子窗口，
        // 否则 DeepSeek 网页会直接压住 DevTerminal 终端 UI（且前端 v-show 挡不住原生层）。
        import("./webchat")
          .then(({ useWebchatStore }) => {
            try {
              const wc = useWebchatStore();
              wc.modeHidden = true;
              void wc.hardHideWebview();
              void wc.applyVisibility();
            } catch {
              /* webchat store 未就绪：MainLayout 的 dev.enabled watcher 兜底 */
            }
          })
          .catch(() => {
            /* 动态导入失败：MainLayout 的 dev.enabled watcher 兜底 */
          });
        import("./layout")
          .then(({ useLayoutStore }) => {
            try {
              useLayoutStore().forceHideOnboard();
            } catch {
              /* 布局 store 未就绪时由 OnboardingOverlay 的 !dev.enabled 互斥兜底 */
            }
          })
          .catch(() => {
            /* 动态导入失败：OnboardingOverlay 的 !dev.enabled 互斥兜底 */
          });
      } else if (wasOn) {
        // 🔧 V8.5 修复：从开发者模式切回专业模式时，必须把 WebView 从隔离状态恢复！
        // 之前只做了 setEnabled(true) 的单向隔离，setEnabled(false) 后 modeHidden 保持 true、
        // hardHideWebview 把 WebView 移到屏幕外（x=-10000）也没移回来 → WebView 永久黑障。
        Promise.all([
          import("./webchat").then(({ useWebchatStore }) => {
            const wc = useWebchatStore();
            wc.modeHidden = false; // 解除隔离标记
            // 如果是 agent.ts 的预检 dialog 自动切过来的，mounted 可能还是 false，需要重新 attach
            if (!wc.mounted || wc.error) {
              void wc.attach();
            } else {
              // 已经 mounted 只是被 hardHideWebview 移出去了 → 重新 show + 定位
              void wc.applyVisibility();
              void wc.updateBounds(true);
            }
          }),
          import("./log").then(({ useLogStore }) => {
            useLogStore().push("WEB", "🔄 已恢复中间网页（从开发者模式切回）", "info");
          }).catch(() => {}),
        ]).catch(() => {
          /* 动态导入失败：MainLayout watcher 兜底 */
        });
      }
      if (on) void this.loadGateway();
    },
    setForceDegrade(on: boolean) {
      this.forceDegrade = on;
    },
    /** Self-Improving 级别三：切换源码自举危险开关（持久化 + 仅影响工具可用性与 Prompt 注入） */
    setAllowBrainSelfEdit(on: boolean) {
      this.allowBrainSelfEdit = on;
      try {
        localStorage.setItem(SELFEDIT_KEY, on ? "1" : "0");
      } catch {
        /* 持久化失败不影响本次会话 */
      }
    },
    /** Self-Improving 级别四：切换组合技能自动触发开关（持久化） */
    setAutoComboSkill(on: boolean) {
      this.autoComboSkill = on;
      try {
        localStorage.setItem(AUTOCOMBO_KEY, on ? "1" : "0");
      } catch {
        /* 持久化失败不影响本次会话 */
      }
    },
    /** 把当前权限级别同步给 Rust 安全网关（启动时 / 设置变更后调用） */
    async syncRunPermission(): Promise<void> {
      await api.securitySetPermission(this.runPermission);
    },
    /** 切换 Agent 权限审批级别（3 选 1，持久化 + 同步给 Rust 安全网关） */
    setRunPermission(level: "manual" | "auto" | "full") {
      this.runPermission = level;
      try {
        localStorage.setItem(RUNPERM_KEY, level);
      } catch {
        /* 持久化失败不影响本次会话 */
      }
      void api.securitySetPermission(level).catch(() => {
        /* 老版本后端没有该命令时忽略：前端黄卡仍按 runPermission 生效 */
      });
    },
    toggle() {
      this.setEnabled(!this.enabled);
    },
    log(kind: DevLineKind, text: string) {
      // 每次 log 都要新建一行：先把 pendingBuf 提交，避免"上一秒的流式尾巴"落到新行之后
      flushStreamPending(this);
      this.lines.push({ id: ++this.lineSeq, kind, text });
      // 聊天流与日志流分离：只有 req / stream / reason 属于中间聊天面板；
      // ok / sys / warn / err 都是系统状态（如 [CHAT] 已回复、[SYS] 状态、编译结果），
      // 一律同步到右侧【执行日志】，中间面板由 DevTerminal 的 CENTER_KINDS 过滤掉。
      if (kind === "ok" || kind === "sys" || kind === "warn" || kind === "err") {
        try {
          useLogStore().push(
            "SYS",
            text,
            kind === "err" ? "err" : kind === "warn" ? "warn" : "info",
          );
        } catch {
          // 单测 / Pinia 尚未就绪时忽略转发，绝不影响主流程
        }
      }
      if (this.lines.length > MAX_LINES) {
        const removed = this.lines.length - MAX_LINES;
        this.lines.splice(0, removed);
        if (this.streamIndex >= 0) this.streamIndex -= removed;
      }
    },
    /**
     * 新一轮入口统一复位流式状态：清模块级流式缓冲、死循环熔断标记与心跳时间戳。
     * 之前只有 `clear()` / `beginStreamTurn` 会复位，直接调入口（快捷键/团队页/排队的下一轮）
     * 可能读到上一轮残留（plan 去重表、旧心跳），导致首轮计划不打印或看门狗误判。
     */
    resetStreamState() {
      resetStreamBuffers();
      resetReasonLoopGuard();
      resetDevStreamBeat();
    },
    clear() {
      // 清空流式缓冲（含 100ms 合并定时器、plan 去重表、轮次计数）
      resetStreamBuffers();
      // 一并复位死循环熔断状态，避免旧轮次的打转标记影响新会话
      resetReasonLoopGuard();
      // 清空终端即作废本轮心跳，避免看门狗读到上一轮的旧时间戳
      resetDevStreamBeat();
      this.lines = [];
      this.lineSeq = 0;
      this.streamIndex = -1;
      this.streamCount = 0;
      this.streamSeenText = false;
      this.history = [];
      // 清空终端同时丢弃排队任务与中断标记，避免旧任务在用户无感知时继续跑
      try {
        useTaskQueueStore().clear();
      } catch {
        /* 单测 / 非 Pinia 环境忽略 */
      }
      // 清空终端时若有待回答的提问，resolve 为空串（= 跳过），避免工具循环永久挂起
      if (this.askUserResolve) {
        const resolve = this.askUserResolve;
        this.askUserPending = false;
        this.askUserQuestion = "";
        this.askUserOptions = [];
        this.askUserResolve = null;
        resolve(null);
      }
    },
    /** 选择操作目录 = 换项目现场：旧需求 / 旧计划 / 旧队列 / 旧结论一律作废。
     *  否则上一轮的「贪吃蛇」这类旧需求会随历史与记忆进入下一轮，模型就会答旧题。 */
    resetProjectForTarget(root: string) {
      this.clear();
      this.lastTaskOutcome = null;
      this.lastRequirement = "";
      this.circuitBreaker = null;
      this.currentJob = "";
      this.reasonSeen = false;
      this.fallbackUsed = false;
      this.log("sys", `[TARGET] 已选择项目目录 ${root}；项目会话已重置（历史 / 计划 / 队列 / 旧结论全部清空）`);
      void import("./orchestrator")
        .then(({ useOrchestratorStore }) => {
          const o = useOrchestratorStore();
          o.running = false;
          o.phase = "idle";
        })
        .catch(() => { /* 单测 / 非 Pinia 环境忽略 */ });
    },
    rememberTurn(user: string, assistant: string) {
      const u = user.trim().slice(0, DEV_HISTORY_USER_CHARS);
      const a = compactAssistant(assistant);
      if (!u) return;
      this.history.push({ role: "user", content: u });
      this.history.push({ role: "assistant", content: a || "（本轮无文字摘要）" });
      if (this.history.length > DEV_HISTORY_MESSAGES) {
        this.history.splice(0, this.history.length - DEV_HISTORY_MESSAGES);
      }
    },
    /**
     * 主脑调用 ask_user：把问题 + 选项挂到 state，返回一个 Promise，
     * 由 DevTerminal 的澄清面板在用户作答 / 跳过时 resolve。
     * 期间 busy 保持 true（工具循环仍在运行），但面板自带输入框，不依赖主 Composer。
     */
    askUser(question: string, options?: string[]): Promise<string | null> {
      this.askUserQuestion = question;
      this.askUserOptions = options ?? [];
      this.askUserPending = true;
      this.log("sys", `[ASK] 主脑向你提问：${question}`);
      return new Promise<string | null>((resolve) => {
        this.askUserResolve = resolve;
      });
    },
    /** DevTerminal 提交作答 / 跳过时调用，resolve 提问 Promise 并清空状态。 */
    resolveAskUser(answer: string | null) {
      const resolve = this.askUserResolve;
      this.askUserPending = false;
      this.askUserQuestion = "";
      this.askUserOptions = [];
      this.askUserResolve = null;
      if (answer !== null) {
        this.log("sys", `[ASK] 你的回答：${answer}`);
      } else {
        this.log("sys", "[ASK] 已跳过本轮提问");
      }
      if (resolve) resolve(answer);
    },
    /** 绑定网关 SSE 增量 + 降级事件（幂等；单个监听失败不影响其余，绝不抛错） */
    async bindStream() {
      if (devUnlisten.length) return;
      // 逐个注册并各自兜底：任一个 listen 失败只丢该通道的实时展示，
      // 但绝不能让 await 抛出——bindStream 在 busy=true 之后、try 之前调用，
      // 抛错会让 finally 永远执行不到，输入框被永久锁死（真机可复现）。
      const set: Array<() => void> = [];
      const tryAdd = async (label: string, factory: () => Promise<() => void>) => {
        try {
          set.push(await factory());
        } catch (e) {
          this.log("warn", `[STREAM] ${label} 事件监听注册失败：${errMsg(e)}（本轮输出改走一次性返回）`);
        }
      };
      await tryAdd("stream", () =>
        onDevStream((p) => {
          markDevStreamBeat();
          return this.appendStream(p.text, p.code === true);
        }),
      );
      await tryAdd("fallback", () => onDevFallback((p) => this.onFallback(p.label, p.code, p.reason)));
      await tryAdd("warn", () => onDevWarn((p) => this.onWarn(p.text)));
      // 部分成功也保留（有监听总比没有强）；全失败则留空，下次调用还会重试
      devUnlisten = set;
    },
    /** 流式容错提示：断流提取 / 自动重试（重试时丢弃断流前半截，避免客户端复读机） */
    onWarn(text: string) {
      if (!text) return;
      this.log("warn", text);
      if (text.includes("正在自动重试")) this.restartStreamOutput();
    },
    /**
     * 通道重试 / 降级：丢弃本轮已滚出的半截输出并清空流式缓冲。
     * 网关重试会从头重发完整回复，不清空就会在终端出现「两遍相同的回答」。
     */
    restartStreamOutput() {
      flushStreamPending(this);
      if (this.streamIndex >= 0 && this.lines[this.streamIndex]?.kind === "stream") {
        this.lines.splice(this.streamIndex, 1);
      }
      this.streamIndex = -1;
      this.streamCount = 0;
      // 只丢本轮半截输出，计划去重表跨轮保留（重试/降级只是重发正文）
      resetTurnBuffers();
      // 重试/降级会从头重发，思考计数也必须清零，否则旧轮的打转片段会污染新轮
      resetReasonLoopGuard();
    },
    /** 主通道失败：按真实原因提示（402=渠道额度不足 / 400=模型不存在 / 超时 / 连接失败） */
    onFallback(label?: string, code?: string, reason?: string) {
      if (this.fallbackUsed) return;
      this.fallbackUsed = true;
      // 降级到备用通道会从头重跑：丢掉主通道已滚出的半截，避免和新回复拼在一起
      this.restartStreamOutput();
      const codeText = (code || "").trim();
      const reasonText = (reason || "").trim();
      // 真实原因优先；后端没传时退回 label（兼容旧事件）
      const detail = reasonText || codeText || (label || "").trim();
      const quota = /402|余额|额度|欠费|quota|insufficient/i.test(`${codeText} ${reasonText}`);
      this.log(
        "warn",
        quota
          ? `[WARN] 主通道额度不足${detail ? `（${detail}）` : ""}，正在切换下一条通道…（请检查该上游渠道余额）`
          : `[WARN] 主通道不可用${detail ? `（${detail}）` : ""}，正在自动切换备用通道…`,
      );
    },
    /** 把网关增量堆到 streamBuf.pending；100ms 定时器批量合并进响应式 lines，避免逐 token O(n²) 重渲染 */
    appendStream(text: string, isCode = false) {
      if (!text) return;
      if (this.streamCount >= MAX_STREAM_CHARS) return;
      // 思考增量（后端用 \u0000RSN\u0000 哨兵前缀标记）：单独进 reason 块，
      // 不进 raw / 计划围栏过滤，保证思考内容原样实时可见。
      if (text.startsWith(REASON_MARK)) {
        const r = text.slice(REASON_MARK.length);
        if (!r) return;
        // 本轮已判定思考打转：丢弃后续思考增量，等协作式取消把工具循环叫停
        if (reasonLoopAborted) return;
        streamBuf.turnHadOutput = true;
        this.reasonSeen = true;
        streamBuf.reason += r;
        const loopHit = pushToLoopGuard(reasonLoopGuard, r);
        if (loopHit.looped) {
          reasonLoopAborted = true;
          // 丢掉还没刷出去的尾巴（已刷出的历史保留，用户能看见它确实在打转）
          streamBuf.reason = "";
          this.log(
            "warn",
            `⚠️ 检测到模型思考打转（同一段内容重复 ${loopHit.count} 次），已自动停止本轮生成。` +
              `请换个说法重试，或在设置里换一个模型/渠道。`,
          );
          // 纯思考重复不产生工具调用，绕过了同错/同目标连读熔断。
          // 直接走正常停止链路：取消排队 + abortTask + 复位 busy，避免模型继续吐字空转。
          this.cancelCurrent("模型思考打转，已自动停止");
          return;
        }
        if (streamBuf.reasonTimer === null) {
          streamBuf.reasonTimer = setTimeout(() => {
            streamBuf.reasonTimer = null;
            flushReasonPending(this);
          }, STREAM_FLUSH_MS);
        }
        return;
      }
      streamBuf.turnHadOutput = true; // 本轮有过输出：下一轮 beginStreamTurn 才会打轮次分隔线
      if (isCode) {
        // 写文件工具的参数正文：这就是要落盘的代码，直接铺进终端（不过滤、不占 plan 缓冲），
        // 让它像 `cat file` 一样一行行往上滚。
        this.streamSeenText = true; // 代码流也算「看得见的输出」，不是空转
        streamBuf.pending += text;
        if (streamBuf.flushTimer === null) {
          streamBuf.flushTimer = setTimeout(() => {
            streamBuf.flushTimer = null;
            flushStreamPending(this);
          }, STREAM_FLUSH_MS);
        }
        return;
      }
      // 先落到「本轮原始全文」，再按可见快照算增量：```plan 围栏会被剔掉，
      // 围栏内这段时间终端不动（不是卡死，是正在思考），闭合后正文立刻接上继续滚。
      streamBuf.raw += text;
      // 但「正在思考」也不能一声不响：计划步骤一到就逐条打印，终端始终在往外冒字。
      // 去重口径（P1 计划重复输出修复）：同一轮里
      //   ① 新标题 → 打一行 `⇒ 计划 N：title`；
      //   ② 已打印过的标题只在**状态变化**时打一行 `⇒ 步骤 N：已完成/受阻/…`；
      //   ③ 状态没变一律不出声——不再每轮把整份计划重打一遍。
      const states = planStepStates(streamBuf.raw);
      // 同一标题可能在本轮出现多次（模型整份重吐）：以最后一次出现的 status 为准
      const order: string[] = [];
      const latest = new Map<string, string>();
      for (const st of states) {
        if (!latest.has(st.title)) order.push(st.title);
        latest.set(st.title, st.status);
      }
      order.forEach((title, idx) => {
        const status = latest.get(title) ?? "pending";
        const prev = streamBuf.planPrinted.get(title);
        if (prev === undefined) {
          streamBuf.pending += `\n⇒ 计划 ${idx + 1}：${title}`;
          streamBuf.planPrinted.set(title, status);
          return;
        }
        if (prev !== status) {
          const cn = PLAN_STATUS_CN[status] ?? status;
          streamBuf.pending += `\n⇒ 步骤 ${idx + 1}：${cn}`;
          streamBuf.planPrinted.set(title, status);
        }
      });
      const visible = stripPlanFences(streamBuf.raw);
      if (visible.length <= streamBuf.visibleLen) {
        // 计划阶段只有步骤在长：仍要把增量冲出去，否则要等到正文才刷屏
        if (streamBuf.pending && streamBuf.flushTimer === null) {
          streamBuf.flushTimer = setTimeout(() => {
            streamBuf.flushTimer = null;
            flushStreamPending(this);
          }, STREAM_FLUSH_MS);
        }
        return;
      }
      streamBuf.pending += visible.slice(streamBuf.visibleLen);
      streamBuf.visibleLen = visible.length;
      this.streamSeenText = true; // 正文开始滚了 → 提示语切到「极速生成中」
      if (streamBuf.flushTimer !== null) return;
      streamBuf.flushTimer = setTimeout(() => {
        streamBuf.flushTimer = null;
        flushStreamPending(this);
      }, STREAM_FLUSH_MS);
    },
    /** 新一轮模型输出开始：丢掉上一轮的原始缓冲，流式行从新的一行重新滚（工具循环每轮都调） */
    beginStreamTurn() {
      flushStreamPending(this);
      flushReasonPending(this);
      // 新的一轮模型输出：思考打转计数从零开始（上一轮的重复不应牵连新轮）
      resetReasonLoopGuard();
      // 终端已清空 = 新任务开局：轮次从 1 数起，绝不继承上个任务的计数
      const freshSession = this.lines.length === 0;
      // 上一轮真的吐出过东西（正文/代码/计划）才加轮次分隔线，避免空轮也打一条
      const prevHadOutput = streamBuf.turnHadOutput;
      streamBuf.raw = "";
      streamBuf.visibleLen = 0;
      streamBuf.turnHadOutput = false;
      if (freshSession) {
        streamBuf.turnSeq = 0;
        // 计划去重表只在「新任务第一轮」清空：同一任务后续轮次模型常把整份计划重吐一遍，
        // 已打印过的标题/状态必须跨轮保留，否则就会刷出「计划 1 / 步骤 1」重复三遍。
        streamBuf.planPrinted = new Map<string, string>();
      } else if (prevHadOutput) {
        streamBuf.turnSeq += 1;
        // 轮次分隔线：同一轮只输出变化的步骤状态，多轮之间靠这一行分界
        this.log("sys", `── 第 ${streamBuf.turnSeq + 1} 轮 ──`);
      }
      this.streamIndex = -1;
      this.streamCount = 0;
      // 新一轮从等待当前模型响应起步：上一轮的思考/正文状态不得冒充本轮进度。
      this.reasonSeen = false;
      this.streamSeenText = false;
    },
    /** 读取已保存的网关配置（与设置页共用同一份 brain 配置） */
    async loadGateway() {
      try {
        const c = await api.getBrainConfig();
        // 统一按 BrainConfig 解析当前激活通道：全局 API 直连/自动 → 读真实通道（不再误判免费池）
        const r = resolveBrainGateway(c);
        this.gateway = { baseUrl: r.baseUrl, model: r.model, apiKey: r.apiKey };
        this.apiEnabled = r.apiEnabled;
        // 开发者模式优先级（用户 2026-12-04 拍板）：用户已配置 API → 直连该通道，
        // 绝不让上一次任务残留的免费池岗位模型覆盖它。只有没配 API（走免费池）时才做健康度分派。
        if (this.apiEnabled) this.dispatchModels = {};
        // 自动择优：芯片必须显示「自动择优」，不能显示代表通道的模型名——
        // 否则手动/自动看起来完全一样（用户看到的「手动、自动都一样」）。
        this.gatewayAuto = (c.activeProviderId ?? "").trim() === "auto";
      } catch (e) {
        this.log("err", `读取网关配置失败：${errMsg(e)}`);
      }
    },
    /** 保存网关配置：强制 engine=api（开发者模式永远走 API，不走网页副脑） */
    async saveGateway(): Promise<boolean> {
      const baseUrl = this.gateway.baseUrl.trim().replace(/\/+$/, "");
      if (!/^https?:\/\//i.test(baseUrl)) {
        this.log("err", "Base URL 必须以 http:// 或 https:// 开头，例如 http://127.0.0.1:8787/v1");
        return false;
      }
      try {
        const c = await api.getBrainConfig();
        // 顶层字段会被 apply_active_provider 用激活 Provider 覆盖，
        // 因此必须把开发者网关同时写成一条独立 Provider 并设为激活项；
        // 这样也顺带避免上一个「免费池」标记劫持请求。
        const model = this.gateway.model.trim() || c.model.trim() || "deepseek-chat";
        const apiKey = this.gateway.apiKey.trim();
        const providers = (c.providers ?? []).filter((p) => p.id !== GATEWAY_PROVIDER_ID);
        providers.push({
          id: GATEWAY_PROVIDER_ID,
          name: "开发者网关",
          baseUrl,
          apiKey,
          model,
        });
        const next: BrainConfig = {
          ...c,
          enabled: true,
          engine: "api",
          baseUrl,
          model,
          apiKey,
          providers,
          activeProviderId: GATEWAY_PROVIDER_ID,
        };
        await api.saveBrainConfig(next);
        this.gateway = { baseUrl, model, apiKey };
        // 保存即定线路：带 key 且非免费池 → API；免费池基址/无 key → 免费池
        this.apiEnabled = !isFreePoolBase(baseUrl) && !!apiKey;
        // 记住「我的 API」这一套：切回免费池再切回来时不用重填
        if (!isFreePoolBase(baseUrl)) {
          try {
            localStorage.setItem(LS_CUSTOM_GATEWAY, JSON.stringify({ baseUrl, model, apiKey }));
          } catch {
            /* 隐私模式 / 存储禁用：只在本次会话内有效 */
          }
        }
        this.log("ok", `网关已保存：${baseUrl} · ${model}${apiKey ? " · 已带密钥" : ""}`);
        return true;
      } catch (e) {
        this.log("err", `保存网关失败：${errMsg(e)}`);
        return false;
      }
    },
    /**
     * 一枚 chip 切线路：🐑 内置免费池 ⇄ 💰 我的 API。
     * 切到「我的 API」但从来没配过 → 返回 false，由界面提示去「设置 → 极客保险箱」填 Base/Key。
     */
    async setRoute(free: boolean): Promise<boolean> {
      if (free) {
        this.gateway = { baseUrl: FREE_POOL_BASE, model: "auto", apiKey: "" };
        this.apiEnabled = false;
        const ok = await this.saveGateway();
        if (ok) this.log("ok", "已切到内置免费池（免 Key）");
        return ok;
      }
      let saved: { baseUrl?: string; model?: string; apiKey?: string } | null = null;
      try {
        const raw = localStorage.getItem(LS_CUSTOM_GATEWAY);
        if (raw) saved = JSON.parse(raw);
      } catch {
        saved = null;
      }
      // 没有自存网关：若全局设置已配 API，直接采纳（统一按 BrainConfig，不再要求重填）
      if (!saved?.baseUrl) {
        try {
          const c = await api.getBrainConfig();
          const r = resolveBrainGateway(c);
          if (r.apiEnabled) {
            this.gateway = { baseUrl: r.baseUrl, model: r.model, apiKey: r.apiKey };
            this.apiEnabled = true;
            try {
              localStorage.setItem(
                LS_CUSTOM_GATEWAY,
                JSON.stringify({ baseUrl: r.baseUrl, model: r.model, apiKey: r.apiKey }),
              );
            } catch {
              /* 隐私模式 / 存储禁用：只在本次会话内有效 */
            }
            this.log("ok", "已切到我的 API（沿用全局设置通道）");
            return true;
          }
        } catch {
          /* 读配置失败：走下方 return false，由界面提示去设置填 Base/Key */
        }
        return false;
      }
      this.gateway = {
        baseUrl: String(saved.baseUrl),
        model: String(saved.model ?? ""),
        apiKey: String(saved.apiKey ?? ""),
      };
      this.apiEnabled = true;
      const ok = await this.saveGateway();
      if (ok) this.log("ok", "已切到我的 API");
      return ok;
    },
    /**
     * 429 / 上游宕机自救：网关额度/限流拦下、或免费池耗尽（网关 502 upstream_failed）时，
     * 问用户「切 API 继续 / 取消暂停」。
     * 返回 true 表示已切到私有 API 通道，调用方应重跑本次任务；false 表示暂停。
     * 认「平台每日赠送额度 / quota_exceeded / HTTP 429」这类终态，不误伤网页站点限流；
     * 同时认「网关 5xx / upstream_failed / 免费池耗尽」——这些意味着免费池全黑，唯一出路是切私有 Key 通道。
     */
    async askSwitchToApi(errText: string, stage: string): Promise<boolean> {
      // 已经在 API 通道上还收到 429：不再循环弹窗切换（避免同一个 Key 反复重试）
      if (!this.onFreePool) return false;
      const hit = /quota_exceeded|rate.?limit|too many|每日赠送额度|今日.{0,10}(额度|请求次数).{0,10}用完|HTTP\s*429|\b429\b|upstream_failed|HTTP\s*5\d\d|网关返回 HTTP 5|免费池|健康池|限额击穿|BRAIN_FREE_POOL_DOWN/i.test(
        errText || "",
      );
      if (!hit) return false;
      const security = useSecurityStore();
      const toast = useToastStore();
      const quotaHit = /quota_exceeded|rate.?limit|too many|每日赠送额度|今日.{0,10}(额度|请求次数).{0,10}用完|HTTP\s*429|\b429\b/i.test(errText || "");
      const downHit = /upstream_failed|HTTP\s*5\d\d|网关返回 HTTP 5|免费池|健康池|限额击穿|BRAIN_FREE_POOL_DOWN/i.test(errText || "");
      const go = await security.request({
        title: downHit ? "网关/上游不可用：切换到你的 API 通道继续？" : "网关限流：切换到你的 API 通道继续？",
        subtitle: downHit
          ? `${stage}：内置网关的上游免费池耗尽（返回 ${/HTTP\s*5\d\d/.test(errText || "") ? errText.match(/HTTP\s*5\d\d/)?.[0] : "5xx"}）。取消 = 任务暂停；确定 = 改用你自己的 API Key 继续本次任务。`
          : `${stage}被内置网关以 429 拦下。取消 = 任务暂停；确定 = 改用你自己的 API Key 继续本次任务。`,
        items: [
          `网关原话：${errText.slice(0, 300)}`,
          downHit
            ? "免费池全黑且密钥通道未就绪；切到 API 通道后按你自己的 Key 计费（Agnes/硅基/百炼等）。"
            : "平台每日赠送额度用完后当天不会恢复；切到 API 通道后按你自己的 Key 计费。",
        ],
        level: "warn",
        confirmText: "确定：连接 API 并继续",
        cancelText: "取消（任务暂停）",
        requireCheck: false,
      });
      if (!go) {
        this.log("warn", "任务已暂停：已取消切换 API 通道，可稍后在顶部点 💰 再重试");
        return false;
      }
      const r = await this.activatePrivateProvider();
      if (!r.ok) {
        this.log("err", r.error);
        toast.push(r.error, 5000);
        // 没配 Key：自动跳设置页「模型与API」，填好 Key 后再回来重试
        // （hash 路由直接改 hash，避免 store 静态 import router 把测试环境拖进 createWebHashHistory）
        if (typeof window !== "undefined") window.location.hash = "/settings?tab=models";
        return false;
      }
      this.log("ok", `已切换到 API 通道：${r.name}，自动继续本次任务`);
      toast.push(`已连接 API 通道「${r.name}」，继续执行`, 3500);
      return true;
    },
    /** 从已配置 Provider 中挑一个非本地网关、带 Key 的私有渠道并激活（不改 Key 明文） */
    async activatePrivateProvider(): Promise<{ ok: boolean; name: string; error: string }> {
      try {
        const c = await api.getBrainConfig();
        const isLocal = (u: string) =>
          /(^|\/\/)(127\.0\.0\.1|localhost|0\.0\.0\.0)(:\d+)?/i.test(u || "") || isFreePoolBase(u || "");
        const target = (c.providers ?? []).find(
          (p) => (p.apiKey ?? "").trim().length > 0 && !isLocal(p.baseUrl),
        );
        if (!target) {
          return {
            ok: false,
            name: "",
            error: "没有可用的私有 API：请到 设置 → 模型网关 绑定自己的 Key 后再试",
          };
        }
        await api.saveBrainConfig({
          ...c,
          enabled: true,
          engine: "api",
          activeProviderId: target.id,
          baseUrl: target.baseUrl,
          model: target.model || c.model || "auto",
          apiKey: target.apiKey,
        });
        this.gateway = {
          baseUrl: target.baseUrl,
          model: target.model || "auto",
          apiKey: target.apiKey,
        };
        return { ok: true, name: target.name || target.id, error: "" };
      } catch (e) {
        return { ok: false, name: "", error: `切换 API 通道失败：${errMsg(e)}` };
      }
    },
    /** P1-1 关闭熔断出口条（用户自己去改输入） */
    dismissCircuitBreaker() {
      this.circuitBreaker = null;
    },
    /** P1-1 出口 ①：缩小范围重试——只先完成最小可运行闭环，避免再次撑爆预算 */
    async retryNarrowed(): Promise<boolean> {
      const base = this.lastRequirement.trim();
      this.circuitBreaker = null;
      if (!base) return false;
      const narrowed = [
        "【缩小范围重试】上一轮因上下文预算耗尽或原地打转被熔断。",
        "本轮只先完成「最小可运行闭环」：一个能启动的主界面 + 核心功能，做完再逐步加细节；不要一次铺开全部功能。",
        `原需求：${base}`,
      ].join("\n");
      await this.generate(narrowed);
      return true;
    },
    /** P1-1 出口 ②：换模型/通道重试——免费池 ⇄ 私有 API 互换后再跑一次 */
    async retryWithAnotherChannel(): Promise<boolean> {
      const base = this.lastRequirement.trim();
      this.circuitBreaker = null;
      if (!base) return false;
      if (this.onFreePool) {
        const r = await this.activatePrivateProvider();
        if (!r.ok) {
          this.log("warn", `${r.error}；本次继续用内置免费池重试`);
        } else {
          this.log("ok", `已切换到 API 通道「${r.name}」，重试本轮需求`);
        }
      } else {
        const ok = await this.setRoute(true);
        if (!ok) return false;
        this.log("ok", "已切回内置免费池，重试本轮需求");
      }
      await this.generate(base);
      return true;
    },
    /** P1-1 出口 ③：从检查点续跑——保留已落盘成果，只补未完成部分 */
    async retryFromCheckpoint(): Promise<boolean> {
      const base = this.lastRequirement.trim();
      this.circuitBreaker = null;
      if (!base) return false;
      const { useRunStateStore } = await import("./runState");
      const run = useRunStateStore();
      const cur = run.current;
      const recent = (cur?.steps ?? [])
        .slice(-6)
        .map((s) => `- ${s.agentRole}：${s.action}`)
        .join("\n");
      const note = cur?.resumeNote?.trim();
      const resume = [
        "【从检查点续跑】上一轮被熔断，但已落盘的成果必须保留：",
        "① 先 list_dir / read_file 确认磁盘上已存在的文件与当前进度；",
        "② 只补未完成的功能，已通过编译的部分不要重写；",
        `③ 检查点备注：${note || "无"}`,
        recent ? `④ 最近步骤：\n${recent}` : "",
        `原需求：${base}`,
      ]
        .filter(Boolean)
        .join("\n");
      this.log("sys", "[RESUME] 已按检查点续跑（保留现有源码，只补未完成部分）");
      await this.generate(resume);
      return true;
    },
    /**
     * 一次性把返回代码写进终端：网关本身已经一次性返回完整结果，之前 240 字/10ms
     * 的假打字动画只是纯人为延迟（2 万字符 ≈ 830ms，修复轮 3 次 ≈ 2.5s 白等）。
     * 走 log("stream", ...) 自动分配 lineId，v-for 稳定 key 生效。
     */
    async streamCode(code: string) {
      const total = Math.min(code.length, 20000);
      const shown = code.length > total ? `${code.slice(0, total)}\n…（输出过长，终端只显示前 20000 字符）` : code;
      this.log("stream", shown);
    },
    /**
     * 兜底写正文前的防重复判定：SSE 增量先堆在 100ms 缓冲里，此刻 streamCount
     * 可能还是 0，如果直接 streamCode，缓冲稍后落地就会再冒出一条一模一样的回复
     * （用户看到「同一句话两遍」）。先强制把 pending 合并进 lines 再判断。
     */
    hasStreamedBody(): boolean {
      flushStreamPending(this);
      return this.streamCount > 0;
    },
    /** 最近一轮已流式落地的正文：用于判定最终结论是否已经显示过（防「只有开头」） */
    lastStreamedText(): string {
      for (let i = this.lines.length - 1; i >= 0; i -= 1) {
        const l = this.lines[i];
        if (l.kind === "stream") return (l.text ?? "").trim();
      }
      return "";
    },

    /**
     * CHAT_ONLY · 大段纯文本只对话：
     * 用户粘贴技术分析 / 架构说明 / 长段提问时，只把文字交给网关回复，
     * 绝不启动 toolLoop、绝不 write_file、绝不调用编译器。
     */
    async chatOnly(requirement: string, extraContext?: string) {
      const req = requirement.trim();
      if (!req || this.busy) return;
      const skills = useSkillsStore();
      const usage = useUsageStore();
      this.busy = true;
      this.resetStreamState(); // 新一轮统一复位流式状态，避免上一轮残留污染本轮
      this.currentJob = "chat"; // 团队页：总控/对话岗位亮灯
      this.reasonSeen = false;
      this.streamSeenText = false; // 开跑即「深度思考」，首 token 到达后才改口
      this.lines = [];
      this.streamIndex = -1;
      this.streamCount = 0;
      await this.bindStream();
      this.log("req", `${req.length > 500 ? `${req.slice(0, 500)}…` : req}`);
      // 429 自救成功后，finally 里用这个标记重跑本轮
      let retryAfterSwitch: string | null = null;
      try {
        this.log(
          "sys",
          "[CHAT] 意图判定：CHAT（无明确执行指令）→ 仅对话，不写文件、不编译",
        );
        const prompt = [
          CHAT_ONLY_SYSTEM,
          formatDevHistory(this.history),
          "",
          "【用户输入】",
          req,
          extraContext ? `\n${extraContext}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        this.log(
          "sys",
          `[TEAM] 岗位=${DEV_JOBS.chat.name} · 模型=${jobModel(DEV_JOBS.chat, this.dispatchModels) || "auto"} · 仅对话不落盘`,
        );
        const r = await api.generateDevCode(
          prompt,
          skills.language,
          "chat",
          jobModel(DEV_JOBS.chat, this.dispatchModels),
          await resolvePersona(DEV_JOBS.chat.id, DEV_JOBS.chat.persona),
        );
        usage.recordCall(prompt.length, (r.code?.length ?? 0) + (r.text?.length ?? 0));
        if (!r.ok) {
          const m = r.note || "网关请求失败：请检查 Base URL / API Key / 模型名";
          this.log("err", m);
          // 429 自救：网关额度/限流拦下时（ok=false 也走这里，不再只靠 catch 异常），
          // 弹「切 API 继续 / 取消暂停」，成功则在 finally 里重跑本轮。
          if (await this.askSwitchToApi(m, "纯聊天请求")) {
            retryAfterSwitch = req;
          } else {
            notifyLocalGatewayOffline(m);
          }
          return;
        }
        const reply =
          (r.text ?? "").trim() || (r.code ?? "").trim() || "（模型没有返回内容，请换个说法再试）";
        if (!this.hasStreamedBody()) await this.streamCode(reply);
        this.rememberTurn(req, reply);
        this.log("ok", "[CHAT] 已回复，本轮未生成代码，也未触发编译");
      } catch (e) {
        const m = errMsg(e);
        this.log("err", `纯聊天请求异常：${m}`);
        if (await this.askSwitchToApi(m, "纯聊天请求")) {
          retryAfterSwitch = req;
        } else {
          notifyLocalGatewayOffline(m);
        }
      } finally {
        this.busy = false;
        if (retryAfterSwitch) {
          const again = retryAfterSwitch;
          setTimeout(() => void this.chatOnly(again, extraContext), 60);
        }
      }
    },

    /**
     * POSTER_ONLY · 平面视觉出稿（海报 / 宣传单 / 易拉宝 / 主视觉…）：
     * 用户要的是「一张 A4 印刷级设计成品」，不是一段设计描述（12-09 真机：只回文字）。
     * 直接请网关产出单文件 A4 HTML → 落盘 poster.html → 网页预览可见 → 可选导出 PDF。
     * 不走 toolLoop、不写代码、不编译、不套 exe。
     */
    async posterOnly(requirement: string, extraContext?: string): Promise<boolean> {
      const req = requirement.trim();
      if (!req || this.busy) return false;
      const project = useProjectStore();
      const usage = useUsageStore();
      this.busy = true;
      this.resetStreamState(); // 新一轮统一复位流式状态，避免上一轮残留污染本轮
      this.currentJob = "code"; // 团队页：设计出稿岗位亮灯
      this.reasonSeen = false;
      this.streamSeenText = false; // 开跑即等待模型返回，收到思考或正文后按真实阶段改口
      this.lines = [];
      this.streamIndex = -1;
      this.streamCount = 0;
      await this.bindStream();
      this.log("req", `${req.length > 500 ? `${req.slice(0, 500)}…` : req}`);
      const myRun = ++this.runSeq;
      useTaskQueueStore().cancelRequested = false;
      let retryAfterSwitch: string | null = null;
      try {
        // 产物工作区：不写代码也需要落盘位置（复用项目根，自动创建）
        if (!project.root) {
          const created = await project.ensureAuto(`海报 ${Date.now()}`);
          if (!created) {
            this.log("err", "[POSTER] 项目目录不可用，无法落盘海报");
            return false;
          }
        }
        const root = project.root!;
        this.log(
          "sys",
          "[POSTER] 意图判定：平面视觉出稿 → 请网关排版单文件 A4 海报（内联矢量，不套 exe、不编译）",
        );
        const prompt = [
          POSTER_SYSTEM,
          formatDevHistory(this.history),
          "",
          "【需求】",
          req,
          extraContext ? `\n${extraContext}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        const r = await api.chatWithTools(
          [
            { role: "system", content: prompt },
            { role: "user", content: `请输出这张海报的完整 HTML。\n需求：${req}` },
          ],
          [],
          16000,
          "chat",
        );
        usage.recordCall(prompt.length, (r.content?.length ?? 0));
        if (!r?.ok) throw new Error(r?.note || "网关未返回内容");
        let html = extractHtml(r.content ?? "");
        if (!html) {
          // 允许整段就是 HTML（无围栏）
          if (/<!doctype\s+html|<html[\s>]/i.test(r.content ?? "")) html = (r.content ?? "").trim();
          else throw new Error("回复中没有可识别的 HTML 页面，无法排版");
        }
        html = sanitizePosterHtml(html);
        if (!/<body[\s>]/i.test(html)) throw new Error("HTML 缺少 body，无法排版");

        const written = await api.writeTextFile(root, "poster.html", html, false, ["poster.html"]);
        // 立即把网页预览指到海报文件：用户马上看到 A4 成品（即使项目里有旧 index.html）
        const lp = useLivePreviewStore();
        await lp.scan(root);
        if (lp.candidates.includes("poster.html")) lp.selectEntry("poster.html");
        else lp.reload();
        this.log(
          "ok",
          `[POSTER] 已生成 A4 海报：${written.path}（${written.bytes} 字节）。左侧「网页预览」可直接查看；Ctrl+P / 浏览器打印可导出 A4 PDF。`,
        );
        // 可选：本机 Chromium 无头导出 PDF（浏览器缺失时降级，不失败）
        if (this.runSeq === myRun) {
          try {
            const pdfPath = `${root}\\poster-A4.pdf`;
            const exported = await api.exportHtmlPdf(written.path, pdfPath);
            if (exported) this.log("ok", `[POSTER] 已导出印刷 PDF：${exported}（可直接打印 / 发送印刷厂）`);
          } catch (e) {
            this.log("warn", `[POSTER] 未导出 PDF（${errMsg(e)}）；仍可用网页预览 + Ctrl+P 打印。`);
          }
        }
        this.rememberTurn(req, `已排版 A4 海报：${written.path}`);
        return true;
      } catch (e) {
        const m = errMsg(e);
        this.log("err", `海报出稿异常：${m}`);
        if (await this.askSwitchToApi(m, "海报出稿")) retryAfterSwitch = req;
        else notifyLocalGatewayOffline(m);
        return false;
      } finally {
        this.busy = false;
        if (retryAfterSwitch) {
          const again = retryAfterSwitch;
          setTimeout(() => void this.posterOnly(again, extraContext), 60);
        }
      }
    },

    /**
     * OS 操作闭环（纯桌面任务）：不开项目、不写代码、不编译。
     * 走 runModelToolLoop + computer_use 工具，每个写动作在 Rust 侧挂起并发
     * security://approval，用户点【允许】后才真正执行 SendInput。
     */
    async operate(requirement: string): Promise<boolean> {
      const req = requirement.trim();
      if (!req) return false;
      if (this.busy) {
        const q = useTaskQueueStore();
        q.enqueue(req);
        this.log("sys", `[QUEUE] 当前任务执行中，已排队（前面还有 ${q.pending.length - 1} 个）：${req.slice(0, 60)}`);
        return true;
      }
      const skills = useSkillsStore();
      const project = useProjectStore();
      this.busy = true;
      this.resetStreamState(); // 新一轮统一复位流式状态，避免上一轮残留污染本轮
      this.streamSeenText = false; // 开跑即「深度思考」，首 token 到达后才改口
      this.lines = [];
      this.streamIndex = -1;
      this.streamCount = 0;
      await this.bindStream();
      this.log("req", `${req}`);
      try {
        this.log("sys", "[OS] 意图判定：桌面操作（computer_use 审批闭环）→ 不写代码、不编译");
        // 权限级别如实告知模型：完全访问下不要再让人“点允许”，手动/自动则如实说明
        const permLine =
          this.runPermission === "full"
            ? "当前权限：完全访问 —— 常规操作不会弹确认框，直接执行；删除与系统目录由底层硬拦截。"
            : this.runPermission === "manual"
              ? "当前权限：手动审批 —— 每个写操作都会弹确认框，等用户点允许。"
              : "当前权限：自动审批 —— 常规操作直接执行，高风险动作会弹确认框。";
        const envBlock = await envBlockFor(project.root || "", skills.language);
        // 「现在可以操作桌面软件 / 可以了 / 继续」这类只是授权/确认的短句：工具闭环的
        // 「只执行最后一条 user 消息」边界会把它变成「没有任务」，模型只能空转/反问
        // （真机 12-12 空转 2 分钟）。这里补全成「确认 + 上一轮具体任务」再送模型。
        const task = resolveDesktopTask(req, this.history);
        if (task !== req) {
          this.log("sys", `[OS] 本轮是授权/确认，已接上一轮任务：${task.split("\n").pop()?.slice(0, 80) ?? ""}`);
        }
        const loop = await runModelToolLoop({
          system: `${DESKTOP_OPERATE_SYSTEM}\n\n${softwareOperateBlock(useSoftwareOperateStore().selectedNames)}\n\n${permLine}\n\n${DESKTOP_LOOP_PROMPT}`,
          user: `${task}\n\n${envBlock}`,
          history: this.history.map((m) => ({ ...m })),
          root: project.root || undefined,
          language: skills.language,
          expectBuild: false,
          maxTurns: await l6FrontMaxTurns(10),
          maxTokens: 4096,
          // 桌面闭环需要模型一上来就能直接调用，不必先 load_tool 多花一轮。
          // 必须覆盖 DESKTOP_OPERATE_TOOLS 全集：software_list / wait_for_window / desktop_look
          // 曾漏在 on-demand 摘要里（只有一行简介、没有参数），模型想「列出已装软件/等窗口出现」
          // 时看不到 schema，只能推回用户（真机 12-12：让她搜索桌面软件，她回「你自己搜快捷方式」）。
          initialDisclosed: desktopInitialDisclosed(),
          // 工具白名单：桌面闭环只给真实桌面操作工具，禁止 write_text/shell_exec 等代码工具
          // 绕开真实键鼠/窗口/应用操作（真机 12-11：模型写 make_thumbs.ps1 缩略图脚本 → no_progress）
          allowedTools: new Set(DESKTOP_OPERATE_TOOLS),
          chat: (messages, tools, maxTokens) => api.devChatWithTools(messages, tools, maxTokens, this.laneModel("os")),
          askUser: (q, opts) => this.askUser(q, opts),
          shouldStop: () => useTaskQueueStore().shouldStop(),
          onProgress: (m) => this.log("sys", m),
        });

        if (loop.stopReason === "canceled") {
          this.log("warn", "[QUEUE] 桌面任务已按你的要求取消");
          this.rememberTurn(req, `${loop.content}\n（用户取消）`);
          return false;
        }
        if (!loop.ok) {
          const hint =
            loop.stopReason === "no_tool_calling"
              ? "当前模型/网关不支持 Function Calling，无法执行桌面操作；请换一个支持 tool_calls 的模型。"
              : loop.stopReason === "chat_failed"
                ? "模型这一轮只思考、没有产出也没有调用工具（小模型在桌面工具循环里打转时常见），已停止，未执行任何桌面操作。请重试一次；若反复出现，建议在设置里把总控模型换成更强的模型。"
                : `桌面操作未完成（${loop.stopReason}）：${loop.content.slice(0, 160)}`;
          this.log("err", hint);
          this.rememberTurn(req, hint);
          return false;
        }
        const text = (loop.content ?? "").trim();
        if (text && !this.hasStreamedBody()) await this.streamCode(text);
        this.rememberTurn(req, text || "已完成桌面操作");
        const doneSteps = loop.steps.filter((s) => s.result.ok).length;
        this.log("ok", `[OS] 已完成 ${doneSteps} 步桌面操作`);
        return true;
      } catch (e) {
        const m = errMsg(e);
        this.log("err", `桌面操作异常：${m}`);
        notifyLocalGatewayOffline(m);
        return false;
      } finally {
        this.busy = false;
        void this.drainQueue();
      }
    },

    /**
     * 知识通道（book-to-skill）：书籍/文档 → 结构化 Agent Skill。
     * 只写 Markdown、不编译；用 book_extract 抽章节，按章读、按章写，控制 token。
     */
    async knowledge(requirement: string): Promise<boolean> {
      const req = requirement.trim();
      if (!req) return false;
      if (this.busy) {
        const q = useTaskQueueStore();
        q.enqueue(req);
        this.log("sys", `[QUEUE] 当前任务执行中，已排队（前面还有 ${q.pending.length - 1} 个）：${req.slice(0, 60)}`);
        return true;
      }
      const skills = useSkillsStore();
      const project = useProjectStore();
      this.busy = true;
      this.resetStreamState(); // 新一轮统一复位流式状态，避免上一轮残留污染本轮
      this.streamSeenText = false; // 开跑即「深度思考」，首 token 到达后才改口
      this.lines = [];
      this.streamIndex = -1;
      this.streamCount = 0;
      await this.bindStream();
      this.log("req", `${req}`);
      try {
        await skills.ensure();
        await skills.preload("book_to_skill");
        const skillMd = (skills.contents["book_to_skill"] ?? "").trim();
        let root = project.root;
        if (!root) {
          const ok = await project.ensureAuto("");
          if (!ok) {
            this.log("err", "没有可用项目目录：请先在左侧选择/创建一个目录，再转换书籍。");
            return false;
          }
          root = project.root;
        }
        // 范围检查：没给文档路径就不要浪费一轮 tool loop
        const found = req.match(
          /[A-Za-z]:[\\/][^\r\n"'`<>|]*?\.(pdf|epub|docx|html?|txt|md|markdown|rst|adoc)\b/i,
        );
        if (!found) {
          this.log("err", "请给出书籍/文档的绝对路径（支持 pdf / epub / docx / html / txt / md），例如：把 D:\\books\\xxx.pdf 转成技能");
          return false;
        }
        const bookPath = found[0];
        const stem = (bookPath.split(/[\\/]/).pop() ?? "book").replace(/\.[^.]+$/, "");
        const slug =
          stem
            .replace(/[^\w\u4e00-\u9fa5-]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 40) || "book-skill";
        const outDir = `${root}\\skills\\_sources\\${slug}`;
        this.log("sys", "[KNOWLEDGE] 书籍/文档 → Agent Skill（只写知识文件，不编译）");
        this.log("sys", `[KNOWLEDGE] 抽取中：${bookPath}`);
        let ex: BookExtractResult;
        try {
          ex = await api.bookExtract(bookPath, outDir);
        } catch (e) {
          this.log("err", `抽取失败：${errMsg(e)}`);
          return false;
        }
        const relOf = (p: string) => p.replace(root!, "").replace(/^[\\/]+/, "");
        const chapterList = ex.chapters
          .map((c) => `- 第 ${c.index} 章《${c.title}》 → ${relOf(c.file)}（${c.chars} 字）`)
          .join("\n");
        const brief = [
          req,
          "",
          "【平台已完成抽取】",
          `源文件：${ex.source}（${ex.format}）`,
          `章节工作目录（相对项目根）：skills/_sources/${slug}`,
          `共 ${ex.chapters.length} 章 / ${ex.totalChars} 字${ex.truncated ? "（已截断）" : ""}`,
          "章节清单：",
          chapterList,
          ex.notes.length ? `抽取提示：${ex.notes.join("；")}` : "",
          "",
          "【输出要求】",
          `- 技能目录：skills/${slug}/`,
          "- 用 write_text 写文件（路径相对项目根），逐章 read_file → 生成摘要 → write_text；",
          "- 最后写 SKILL.md / glossary.md / patterns.md / cheatsheet.md，并 finish 报告。",
        ]
          .filter(Boolean)
          .join("\n");
        this.log("sys", `[KNOWLEDGE] 抽取完成：${ex.chapters.length} 章，开始逐章生成…`);
        const envBlock = await envBlockFor(root, skills.language);
        const loop = await runModelToolLoop({
          system: [
            skillMd,
            BOOK_KNOWLEDGE_RULES,
            `[项目根] ${root}（所有路径均相对它）`,
          ]
            .filter(Boolean)
            .join("\n\n"),
          user: `${brief}\n\n${envBlock}`,
          history: this.history.map((m) => ({ ...m })),
          root: root ?? undefined,
          language: skills.language,
          expectBuild: false,
          maxTurns: await l6FrontMaxTurns(12),
          maxTokens: 8192,
          // 知识工具开局即展开，避免模型先 load_tool
          initialDisclosed: ["book_extract", "write_text"],
          chat: (messages, tools, maxTokens) => api.devChatWithTools(messages, tools, maxTokens, this.laneModel("research")),
          askUser: (q, opts) => this.askUser(q, opts),
          shouldStop: () => useTaskQueueStore().shouldStop(),
          onProgress: (m) => this.log("sys", m),
        });
        if (loop.stopReason === "canceled") {
          this.log("warn", "[QUEUE] 知识转换已按你的要求取消");
          return false;
        }
        if (!loop.ok) {
          const hint =
            loop.stopReason === "no_tool_calling"
              ? "当前模型/网关不支持 Function Calling，无法执行书籍转换；请换一个支持 tool_calls 的模型。"
              : `知识转换未完成（${loop.stopReason}）：${loop.content.slice(0, 160)}`;
          this.log("err", hint);
          this.rememberTurn(req, hint);
          return false;
        }
        const text = (loop.content ?? "").trim();
        if (text && !this.hasStreamedBody()) await this.streamCode(text);
        this.rememberTurn(req, text || "已完成书籍 → 技能转换");
        const wrote = loop.steps.filter(
          (s) => s.result.ok && (s.call.name === "write_file" || s.call.name === "apply_patch"),
        ).length;
        this.log("ok", `[KNOWLEDGE] 已完成，写入 ${wrote} 个知识文件（未触发编译）`);
        return true;
      } catch (e) {
        const m = errMsg(e);
        this.log("err", `知识转换异常：${m}`);
        notifyLocalGatewayOffline(m);
        return false;
      } finally {
        this.busy = false;
        void this.drainQueue();
      }
    },

    /** 通过 build store 启动一次受跟踪构建，并等待真实 BuildDone。 */
    async runTrackedBuild(
      root: string,
      outputDir?: string,
      sourceHtmlPath?: string,
    ): Promise<BuildDone | null> {
      const build = useBuildStore();
      // V9.0 托盘挂机队列：入队 → 开跑 → 收尾，后端状态机负责排队/运行/通知。
      // 全链路失败都静默，挂机指示绝不阻塞或影响编译主流程。
      const tray = useTrayQueueStore();
      const trayId = await tray.push("编译打包中");
      await tray.begin(trayId, "编译打包中");
      this.currentJob = "build"; // 团队页：构建岗位亮灯
      let done: BuildDone | null = null;
      try {
        await build.start(root, outputDir, undefined, sourceHtmlPath);
        if (build.startError) {
          return {
            buildId: build.buildId ?? "",
            ok: false,
            code: "BUILD_START_FAILED",
            error: build.startError,
            durationMs: 0,
          };
        }
        done = await waitBuildDone();
        return done;
      } finally {
        // 出队 + 完成通知（无论成功/失败/超时；done=null 表示超时无结果，只出队不通知）。
        // 「仅窗口隐藏时通知、前台不打扰」属 P1 打磨（优雅通知形态）。
        const outputPath = done?.outputPath?.trim() || "";
        const productName = outputPath
          .split(/[\\/]/)
          .pop()
          ?.replace(/\.[^.]+$/, "") || "任务";
        const title = done
          ? done.ok
            ? outputPath
              ? `${productName}已生成，点击查看`
              : "构建完成"
            : "❌ 构建失败"
          : undefined;
        const body = done
          ? done.ok
            ? `产物已生成：${outputPath || `${root}\\dist`}`
            : (done.error || done.code || "编译失败").slice(0, 200)
          : undefined;
        // V9.0 通知策略：成功任务在「仅失败通知」下不弹，失败始终通知。
        const notify = !!done && shouldNotifyDone(!!done?.ok);
        await tray.finish(
          trayId,
          done?.ok ?? false,
          title,
          body,
          notify,
          done?.ok ? outputPath : undefined,
          root,
        );
        // 只有真的弹过通知才记时间，否则 TitleBar 的兜底通知会被误吞
        if (notify) this.lastTrayNotifyAt = Date.now();
      }
    },

    /** 已有项目的显式构建：直接走磁盘前置校验，不要求本轮必须先 write_file。 */
    async buildExisting(requirement: string, rootOverride?: string): Promise<boolean> {
      const req = requirement.trim();
      if (!req || this.busy) return false;
      const project = useProjectStore();
      const skills = useSkillsStore();
      const toast = useToastStore();
      this.busy = true;
      this.resetStreamState(); // 新一轮统一复位流式状态，避免上一轮残留污染本轮
      this.streamSeenText = false; // 开跑即「深度思考」，首 token 到达后才改口
      this.lines = [];
      this.streamIndex = -1;
      this.streamCount = 0;
      await this.bindStream();
      this.log("req", `${req}`);
      try {
        this.log("sys", "[ROUTER] 意图判定：BUILD → 已有项目直接构建（无需本轮 write_file）");
        // 直读快速通道：需求里带本地 HTML 绝对路径 → 不依赖左侧当前构建项目，
        // 直接以该文件所在目录为根，把文件路径交给后端套壳打包。
        // 铁律：有 htmlPath 时**必须以该 HTML 所在目录为根**。否则会把别人项目
        // 根目录拿来用，产物名跟着旧项目标题走，直接把上一个项目的 exe 覆盖掉。
        const htmlPath = extractLocalHtmlPath(req);
        // 显式「构建这个目录」时，目标目录优先于左侧当前构建项目。
        const root = htmlPath ? dirOfPath(htmlPath) : (rootOverride?.trim() || project.root);
        if (!root) {
          this.log("err", "请先选择已有项目目录（或直接给出 .html 文件的绝对路径），再执行编译或打包");
          this.rememberTurn(req, "构建未执行：尚未选择项目目录");
          return false;
        }
        // 产物名跟随需求：需求点名「用 g++ 编译出 snake.exe」→ 写 meta.product，
        // 物理产物就叫 snake.exe；列表展示仍走中文 title（贪吃蛇），两者解耦。
        if (!htmlPath) {
          const wanted = extractWantedProduct(req);
          if (wanted) {
            try {
              await api.setProjectProduct(root, wanted, extractWantedCnTitle(req));
              this.log("sys", `[FS] 产物名跟随需求：${wanted}.exe`);
            } catch (e) {
              this.log("sys", `[FS] 产物名写入失败（不影响构建）：${errMsg(e)}`);
            }
          }
        }
        if (htmlPath) {
          this.log("sys", `[BUILD] 直读快速通道：${htmlPath}（跳过代码生成，直接套壳打包）`);          const done = await this.runTrackedBuild(root, undefined, htmlPath);
          if (!done) {
            this.log("err", "构建等待超时，请查看执行日志后重试");
            this.rememberTurn(req, "直读打包等待超时");
            return false;
          }
          if (!done.ok) {
            this.log("err", `❌ 编译失败：\n${(done.error || done.code || "构建失败").slice(0, 3000)}`);
            toast.push("编译失败，详见开发者终端", 5000);
            this.rememberTurn(req, `直读打包失败：${done.error || done.code}`);
            return false;
          }
          const output = done.outputPath || `${root}\\dist`;
          this.log("ok", `✅ 编译成功，产物在 ${output}`);
          toast.push("🎉 编译成功！", 3000);
          this.rememberTurn(req, `直读本地 HTML 打包成功。源文件：${htmlPath}\n产物：${output}`);
          return true;
        }
        const result = await executeTool(
          { name: "compile", args: {} },
          {
            root,
            language: skills.language,
            waitForBuild: (buildRoot, _type, outputDir) => this.runTrackedBuild(buildRoot, outputDir),
          },
        );
        if (result.ok) {
          const done = result.data as BuildDone;
          const output = done.outputPath || `${root}\\dist`;
          // 已有项目同样验收：避免「退出码 0 但 dist 空 / 产物 0 字节」被当成成功。
          // V8.3：再叠一层意图契约验收，防止「产物能起但不是用户要的东西」蒙混过关。
          const acceptance = await acceptBuildWithIntent({
            root,
            outputPath: done.outputPath,
            language: skills.language,
            userNeed: req,
            contract: useRequirementStore().intentContract ?? undefined,
          });
          if (!acceptance.ok) {
            this.log("err", `❌ 构建成功但产物验收未通过：${acceptance.summary}`);
            this.rememberTurn(req, `已有项目构建成功但验收未通过：${acceptance.summary}`);
            toast.push("产物验收未通过，详见开发者终端", 5000);
            return false;
          }
          this.log("ok", `🧪 产物验收通过：${acceptance.summary}`);
          this.log("ok", `✅ 编译成功，产物在 ${output}`);
          toast.push("🎉 编译成功！", 3000);
          this.rememberTurn(req, `已有项目构建成功。产物：${output}\n验收：${acceptance.summary}`);
          return true;
        }
        const message = result.error?.message || "构建失败";
        if (result.error?.code === "NO_SOURCE_CODE") {
          this.log("warn", message);
          toast.push(NO_SOURCE_TOAST_TEXT, 5000);
        } else {
          this.log("err", `❌ 编译失败：\n${message.slice(0, 3000)}`);
          toast.push("编译失败，详见开发者终端", 5000);
        }
        this.rememberTurn(req, `已有项目构建失败：${message}`);
        return false;
      } catch (e) {
        const message = errMsg(e);
        this.log("err", `已有项目构建异常：${message}`);
        this.rememberTurn(req, `已有项目构建异常：${message}`);
        return false;
      } finally {
        this.busy = false;
      }
    },

    /**
     * 【自主提示词优化】宽泛需求 → 专业设计规范。
     * 先按英文检索词查 prompts.chat（中文原词在英文社区几乎 0 命中），
     * 远程不可达 / 无命中时立即回落到内置高分模板——保证增强链路永不空转。
     */
    async fetchPromptSpec(
      req: string,
    ): Promise<{
      title: string;
      votes: number;
      content: string;
      link?: string;
      source: "prompts.chat" | "local";
    } | null> {
      const queries = toPromptSearchQueries(req);
      const local = localPromptSpec(req);
      // 已命中具体类型（游戏 / 网页 / 看板 / 工具）：内置规范已足够专业，直接返回，零等待。
      if (local.title !== "通用工程规范（内置）") return local;
      // 未知类型才去 prompts.chat 碰运气：远程总预算 2.5s，绝不为了增强把主流程卡住。
      const deadline = Date.now() + 2500;
      for (const q of queries.slice(0, 2)) {
        const left = deadline - Date.now();
        if (left <= 300) break;
        try {
          const r = await Promise.race([
            api.promptSearch({ query: q, limit: 5 }),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.min(left, 2500))),
          ]);
          if (!r || !r.ok || !r.prompts.length) continue;
          const best = [...r.prompts].sort((a, b) => (b.votes ?? 0) - (a.votes ?? 0))[0];
          const content = (best.contentPreview || best.description || "").trim();
          if (content.length < 20) continue;
          return {
            title: best.title,
            votes: best.votes ?? 0,
            content: content.slice(0, 1200),
            link: best.link ?? undefined,
            source: "prompts.chat",
          };
        } catch {
          // 单个检索词失败不阻断，继续下一个 / 回落内置规范
        }
      }
      return local;
    },

    /**
     * 只读源码分析：真实读取 analysisRoot，绝不创建/清理项目、切换根或回退纯文本生成。
     * 分析成功必须同时具有有效读取证据与实质结论，模型自报完成不算证据。
     */
    async analyzeWithTools(
      requirement: string,
      extraContext?: string,
      options: { structured?: boolean; signal?: AbortSignal; allowedTools?: readonly string[] } = {},
    ): Promise<boolean> {
      const req = requirement.trim();
      const structured = options.structured === true;
      const allowedTools = structuredAllowedTools(options.allowedTools ?? [], STRUCTURED_ANALYSIS_TOOLS);
      // P1-4 最小授权：finish 必选 + 至少一个「真读」工具（list_dir/read_file/grep）；
      // probe_command 只是可选增量，不能单独构成「能分析」的授权（否则 rg --files 就"完成"了）。
      if (structured && (!allowedTools.has("finish") || !["list_dir", "read_file", "grep"].some((tool) => allowedTools.has(tool)))) {
        const error = "分析员工未获得只读工具与 finish 的最小授权，已停止且未调用模型";
        this.lastTaskOutcome = { ok: false, stopReason: "blocked", error, blockedReason: error };
        return false;
      }
      if (!req) return false;
      if (this.busy) {
        if (structured) {
          const error = "开发者工具闭环正被其它任务占用，当前步骤未排队、未执行";
          this.lastTaskOutcome = { ok: false, stopReason: "blocked", error, blockedReason: error };
        }
        return false;
      }
      const project = useProjectStore();
      const target = extractDevAnalysisTarget(req);
      const analysisRoot = target
        ? target.kind === "dir"
          ? target.path
          : dirOfPath(target.path)
        : project.root;
      if (!analysisRoot) {
        const message = "分析受阻：尚未选择项目目录，也未附加本次操作目标";
        this.log("err", `[ANALYZE] ${message}`);
        this.rememberTurn(req, message);
        if (structured) {
          this.lastTaskOutcome = { ok: false, stopReason: "blocked", error: message, blockedReason: message };
        }
        return false;
      }

      this.busy = true;
      this.resetStreamState(); // 新一轮统一复位流式状态，避免上一轮残留污染本轮
      this.currentJob = "analysis";
      this.streamSeenText = false; // 开跑即「深度思考」，首 token 到达后才改口
      this.lines = [];
      this.streamIndex = -1;
      this.streamCount = 0;
      const myRun = ++this.runSeq;
      if (!structured) useTaskQueueStore().cancelRequested = false;
      await this.bindStream();
      this.log("req", `${req}`);
      try {
        let skeletonBlock = "";
        if (target?.kind !== "file") {
          const probe = await api.probeProjectRoot(analysisRoot).catch(() => null);
          if (probe && (probe.looksLikeInstallDir || probe.sourceFiles === 0)) {
            const message = `分析目录体检未通过：${probe.reason}（源码 ${probe.sourceFiles} 个，顶层 ${probe.topEntries} 项）`;
            this.log("warn", `[ANALYZE] ${message}。请选择真实源码目录后重试。`);
            this.noteRunFailure(req, message);
            this.rememberTurn(req, message);
            if (structured) {
              this.lastTaskOutcome = { ok: false, stopReason: "blocked", error: message, blockedReason: message };
            }
            return false;
          }
          // 体检已经扫过整个根：把顶层目录的源码计数直接交给模型，
          // 免得它用 9 轮 list_dir 去猜布局（真机 12-05）。
          if (probe) {
            skeletonBlock = projectSkeletonBlock(probe.topDirs, probe.sourceFiles);
            if (skeletonBlock) this.log("sys", `[ANALYZE] 项目骨架：${probe.topDirs?.slice(0, 5).map((d) => `${d.path}=${d.files}`).join(" · ")}`);
          }
        }

        const targetHint = target?.kind === "file"
          ? `本次只分析文件 ${target.path}；请用 read_file 读取相对分析根的路径 ${target.path.split(/[\\/]/).pop()}。`
          : `本次只分析目录 ${analysisRoot}；所有 list_dir/read_file/grep 参数均使用相对该根的路径。`;

        // 阶段一 · 断言清单（独立一次无工具调用）：
        // 分析报告「不完整的根因不是读得少，而是没有待核实清单——读到什么就答什么。
        // 先让模型把「这次要证实哪几条」写成断言，再带着清单进工具循环逐条取证。
        // 失败/为空/超时/中止都直接跳过，绝不阻塞分析主流程（P1-1：15s 超时 + 中止检查）。
        let planBlock = "";
        if (options.signal?.aborted !== true) {
          try {
            const planCall = (async () => {
              this.beginStreamTurn();
              const pr = await api.devChatWithTools(
                [
                  {
                    role: "system",
                    content:
                      "你是只读源码分析的规划员。只输出 4-10 行「待核实断言」，每行一个具体、可用工具证实或证伪的判断" +
                      "（例如「README 声明的测试数是否与 package.json 脚本一致」「brain.rs 实际多少行」「updater 是否已实现」）。" +
                      "不要输出分析结论、不要编造数字、不要输出代码；每行不超过 60 字。",
                  },
                  {
                    role: "user",
                    content: `分析请求：${req}\n\n分析根：${analysisRoot}${skeletonBlock ? `\n\n${skeletonBlock}` : ""}`,
                  },
                ],
                [],
                1200,
                this.laneModel("research"),
              );
              return String(pr.content ?? "").trim();
            })();
            // 断言是可选增益：网关挂起 180s×2 会拖死分析主流程，这里 15s 就放弃
            const withTimeout = Promise.race([
              planCall,
              new Promise<"__timeout__">((resolve) => setTimeout(() => resolve("__timeout__"), 15_000)),
            ]);
            const planText = await withTimeout;
            if (planText !== "__timeout__" && planText.length >= 20) {
              planBlock = `【待核实断言（本次必须逐条取证；写在结论里的每条判断都要能对上其中一条）】\n${planText.slice(0, 1600)}`;
              this.log("sys", `[ANALYZE] 断言清单：${planText.split(/\r?\n/).filter((l) => l.trim()).length} 条`);
            } else if (planText === "__timeout__") {
              this.log("warn", "[ANALYZE] 断言清单生成超时（15s），跳过直接取证");
            }
          } catch (e) {
            this.log("warn", `[ANALYZE] 断言清单生成失败（继续直接取证）：${errMsg(e)}`);
          }
        }

        this.log("sys", `[ANALYZE] 只读工具闭环：${analysisRoot}（根已锁定，不修改左侧构建项目）`);
        const loop = await runModelToolLoop({
          system: [
            "你是只读源码分析员。必须先用 list_dir / read_file / grep / probe_command 获取真实代码证据，再给出有依据的分析结论。",
            "本轮唯一任务是最后一条 user 消息里的分析请求；历史对话只作背景，严禁执行或续写其中的旧需求（例如写代码/做游戏）。",
            "只读分析绝不输出代码、绝不创建项目；禁止编造文件、符号或问题；禁止写盘、构建、安装、桌面操作和切换项目。没有读取证据就明确报告受阻。",
            // 「像人一样完整」的关键：先列断言 → 逐条取证 → 数字带出处。
            // 过去只跑一轮「读点什么就总结」，所以会出现 298 报成 305、48 个测试报成 27。
            "【工作方式 · 三阶段】① 断言清单：见【待核实断言】，若为空则自己先列 ≤10 条；② 逐条取证：每条断言至少一次 read_file / grep / probe_command，全部核实完再动笔，不要边读边下结论；③ 写成报告：每条结论后用（证据：工具 + 文件:行 或 stdoutLines）标注。",
            "【证据纪律 · 硬性】文件行数、源码/文档份数、测试通过数、函数/接口数、目录项数等计数类数字，禁止凭记忆、估算或「大致」给出：必须来自 probe_command 或 grep 的真实输出（probe_command 返回 stdoutLines 可直接当行数/文件数：`rg --files <dir>` 数文件、`findstr /R /N \"^\" <file>` 数行、`rg -c \"<pattern>\" <dir>` 数命中）。拿不到证据就写「未验证」，绝不编造数字。",
            "【探针白名单】probe_command 只接受单条只读命令（rg / findstr / where / git 只读子命令 / npm ls），不走 shell，禁止管道与重定向；写盘、编译、安装一律不做。",
            "list_dir 返回的是项目内源码文件的「扁平列表」（按前缀过滤，默认最多 200 条），不是目录树；禁止对同一前缀重复 list_dir。",
            "大仓库先 list_dir 一次看整体，再直接 read_file / grep 3-6 个关键文件（README、package.json、入口文件、核心模块）；证据够用立即总结，断言核实完仍无结论时最迟第 14 轮必须收口。",
            skeletonBlock,
            planBlock,
            `【只读分析根】${analysisRoot}`,
            // 不注入项目记忆：记忆里残留的旧需求（如「贪吃蛇」）会被模型当成本轮任务
          ].filter(Boolean).join("\n\n"),
          user: `${req}\n\n${targetHint}${extraContext ? `\n\n${extraContext}` : ""}`,
          // 只读分析不带写码历史：旧需求（贪吃蛇/大屏等）会把弱模型带偏，让它去答旧题
          history: [],
          root: analysisRoot,
          language: useSkillsStore().language,
          role: "research",
          allowedTools,
          rootLocked: true,
          pluginInstall: false,
          expectBuild: false,
          disablePlanProtocol: true,
          maxTurns: await l6FrontMaxTurns(20),
          // 分析车道放宽单条工具输出：核心文件一次读不全就会被截断，模型只能猜（真机 12-12）。
          // 只读车道无写盘风险，16k 字符上限是安全且必要的。
          maxToolChars: 16_000,
          maxContextChars: l6MaxContextChars("research"),
          maxTokens: 6144,
          isAborted: () => this.runSeq !== myRun || options.signal?.aborted === true,
          shouldStop: () => options.signal?.aborted === true || useTaskQueueStore().shouldStop(),
          chat: (messages, tools, maxTokens) => {
            this.beginStreamTurn();
            return api.devChatWithTools(messages, tools, maxTokens, this.laneModel("research"));
          },
          onProgress: (m) => this.log("sys", m),
        });

        // 先统计真实读取证据：收口兜底与成败判定都要用
        const evidence = loop.steps.filter((s) => {
          if (!s.result.ok) return false;
          const data = s.result.data as {
            code?: unknown;
            files?: unknown[];
            hits?: unknown[];
          } | undefined;
          if (s.call.name === "read_file") return typeof data?.code === "string" && data.code.trim().length > 0;
          if (s.call.name === "list_dir") return Array.isArray(data?.files) && data.files.length > 0;
          if (s.call.name === "grep") return Array.isArray(data?.hits) && data.hits.length > 0;
          return false;
        });

        if (loop.stopReason === "canceled") {
          this.log("warn", "[ANALYZE] 分析已按你的要求取消");
          this.rememberTurn(req, `${loop.content}\n（用户取消）`);
          if (structured) this.lastTaskOutcome = { ...loopFailure(loop), evidence: successfulToolEvidence(loop.steps) };
          return false;
        }
        if (!loop.ok) {
          // 推理型模型常见：整轮只吐思考、不吐最终内容/工具调用（真机：只剩「已深度思考」）。
          // 已有真实读取证据时，先用证据做一次「无工具收口」，仍失败才如实中止。
          let rescued = "";
          if (evidence.length) {
            try {
              // 收口证据要「精」不要「全」：list_dir 只是文件清单，整段 JSON 塞进去会
              // 把一次收口拖到 80s+（真机 12-05）。优先 read_file/grep 的真实内容，
              // 只带最后 1-2 条 list_dir 帮模型回忆结构。
              const reads = evidence.filter((s) => s.call.name !== "list_dir");
              const dirs = evidence.filter((s) => s.call.name === "list_dir");
              const picked = [...reads.slice(-6), ...dirs.slice(-2)];
              const excerpt = picked
                .map((s) => {
                  const cap = s.call.name === "list_dir" ? 1200 : 3000;
                  return `【${s.call.name}】${JSON.stringify(s.result.data ?? {}).slice(0, cap)}`;
                })
                .join("\n\n");
              this.beginStreamTurn();
              const rr = await api.devChatWithTools(
                [
                  {
                    role: "system",
                    content:
                      "你是只读源码分析员。基于给定的真实读取证据，直接输出完整、成段的分析结论（项目结构 / 关键实现 / 可改进点）。禁止调用工具；禁止只写「下面给出…」这类引导句；不要输出思考过程。",
                  },
                  {
                    role: "user",
                    content: `分析需求：${req}\n\n只读分析根：${analysisRoot}\n\n已读取的证据：\n${excerpt}\n\n请直接输出完整分析结论。`,
                  },
                ],
                [],
                4096,
                this.laneModel("research"),
              );
              const t = String(rr.content ?? "").trim();
              if (t.length >= 40 && !isPrefaceOnlyConclusion(t)) {
                // 收口结论同样过一遍数字出处审计（弱模型最容易在收口时凭印象写数字）
                const ra = auditReportNumbers(
                  t,
                  evidenceTextOf(loop.steps.map((s) => s.result)),
                  loop.steps.flatMap((s) => (s.result.ok ? structuredNumbersOf(s.result.data) : [])),
                );
                rescued = `${t}${evidenceFooter(ra)}`;
              }
            } catch (e2) {
              this.log("warn", `[ANALYZE] 证据收口失败：${errMsg(e2)}`);
            }
          }
          if (rescued) {
            await this.streamCode(rescued);
            this.rememberTurn(req, rescued);
            const compactEvidence = successfulToolEvidence(evidence);
            if (structured) {
              this.lastTaskOutcome = {
                ok: true,
                summary: compactTaskText(rescued),
                evidence: compactEvidence,
                artifacts: [],
                downstreamInputs: compactEvidence,
              };
            }
            this.log("ok", `[ANALYZE] 首轮未收口，已用 ${evidence.length} 条真实读取证据二次收口完成分析`);
            return true;
          }
          const message = loop.stopReason === "no_tool_calling"
            ? "当前模型/网关不支持 Function Calling，无法执行只读源码分析；已停止，未回退纯文本编造结论"
            : `只读源码分析未完成（${loop.stopReason}）：${loop.content.slice(0, 240)}`;
          this.log("err", `[ANALYZE] ${message}`);
          // 中间栏可见失败原因：err 行只进右侧执行日志，用户看不到「为什么中止」
          await this.streamCode(`⚠️ ${message}`);
          this.noteRunFailure(req, message);
          this.rememberTurn(req, message);
          if (structured) {
            this.lastTaskOutcome = {
              ...loopFailure(loop),
              error: message,
              blockedReason: loop.stopReason === "needs_user" ? message : undefined,
              evidence: successfulToolEvidence(loop.steps),
            };
          }
          return false;
        }

        const rawText = (loop.content ?? "").trim();
        // 数字出处审计：结论里的计数类数字必须能在本轮证据中找到（结构化计数优先，
        // 文本兜底只收「紧邻计数键/单位」的数字）；找不到的以页脚列出，不阻断交付。
        const audit = auditReportNumbers(
          rawText,
          evidenceTextOf(loop.steps.map((s) => s.result)),
          loop.steps.flatMap((s) => (s.result.ok ? structuredNumbersOf(s.result.data) : [])),
        );
        const text = `${rawText}${evidenceFooter(audit)}`.trim();
        if (audit.total) {
          this.log(
            audit.unverified.length ? "warn" : "sys",
            `[ANALYZE] 证据校验：${audit.verified}/${audit.total} 个数字有工具出处` +
              (audit.unverified.length ? `；未找到：${audit.unverified.join("、")}` : ""),
          );
        }
        // 「只有开头」：模型可能停在「下面给出…」这类引导句上；引导句不是结论，不能报完成。
        const prefaceOnly = isPrefaceOnlyConclusion(rawText);
        if (!evidence.length || text.length < 20 || prefaceOnly) {
          const message = !evidence.length
            ? "分析未产生有效的 list_dir/read_file/grep 读取证据，已停止且不把模型自述当作完成"
            : prefaceOnly
              ? "分析只输出了一句引导开头（停在「下面给出…」），未形成实质结论，已停止且不把开头当作完成"
              : "分析结论过短或为空，已停止且不把空回答当作完成";
          this.log("err", `[ANALYZE] ${message}`);
          // 中间栏可见失败原因：err 行只进右侧执行日志，用户看不到「为什么中止」
          await this.streamCode(`⚠️ ${message}`);
          this.noteRunFailure(req, message);
          this.rememberTurn(req, message);
          if (structured) {
            this.lastTaskOutcome = {
              ok: false,
              stopReason: "execution_failed",
              error: message,
              evidence: successfulToolEvidence(loop.steps),
            };
          }
          return false;
        }
        // 结论可见性兜底：finish 的 summary 只经 IPC 回传、不走 SSE 流。
        // 模型若在调用 finish 前只流出了开头，最终结论会永远看不到（真机：只有开头）。
        const shown = this.lastStreamedText();
        if (!shown) {
          await this.streamCode(text);
        } else if (text.startsWith(shown)) {
          const tail = text.slice(shown.length).trim();
          if (tail) await this.streamCode(tail);
        } else if (!shown.includes(text.slice(0, Math.min(60, text.length)))) {
          await this.streamCode(`【分析结论】\n${text}`);
        }
        this.rememberTurn(req, text);
        const compactEvidence = successfulToolEvidence(evidence);
        if (structured) {
          this.lastTaskOutcome = {
            ok: true,
            summary: compactTaskText(text),
            evidence: compactEvidence,
            artifacts: [],
            downstreamInputs: compactEvidence,
          };
        }
        this.log("ok", `[ANALYZE] 已基于 ${evidence.length} 条真实读取证据完成分析；未修改目标目录或当前构建项目`);
        return true;
      } catch (e) {
        const message = `只读源码分析异常：${errMsg(e)}`;
        this.log("err", `[ANALYZE] ${message}`);
        this.noteRunFailure(req, message);
        this.rememberTurn(req, message);
        if (structured) this.lastTaskOutcome = { ok: false, stopReason: "execution_failed", error: message };
        return false;
      } finally {
        this.busy = false;
        // 结构化 TaskRun 由串行调度器独占推进，不能在此插入外部队列写任务。
        if (!structured) void this.drainQueue();
      }
    },

    /** TaskRun 的单步执行入口：只返回真实工具结果，绝不回退纯文本或伪造产物。 */
    async executeStructuredStep(context: TaskExecutionContext): Promise<TaskExecutionResult> {
      const request = structuredStepRequest(context);
      this.lastTaskOutcome = null;
      if (this.busy) {
        const error = "开发者工具闭环正被其它任务占用，当前步骤未排队、未执行";
        return { ok: false, stopReason: "blocked", error, blockedReason: error };
      }
      if (isStructuredAnalysis(context.step)) {
        await this.analyzeWithTools(request, undefined, {
          structured: true,
          signal: context.signal,
          allowedTools: context.step.allowedTools,
        });
        return this.lastTaskOutcome ?? {
          ok: false,
          stopReason: "execution_failed",
          error: "分析步骤未返回结构化执行结果",
        };
      }

      const allowedTools = structuredAllowedTools(context.step.allowedTools, STRUCTURED_OUTPUT_TOOLS);
      if (!allowedTools.has("write_text") || !allowedTools.has("finish")) {
        const error = `员工 ${context.step.owner ?? "未指派"} 未获得 write_text 与 finish 授权，产物步骤已阻塞且未调用工具`;
        return { ok: false, stopReason: "blocked", error, blockedReason: error };
      }

      const project = useProjectStore();
      if (!project.root) {
        // 不用原始分析需求建目录，避免 ensureAuto 把被分析目录误切为产物构建根。
        const created = await project.ensureAuto(`多步骤任务 ${context.run.id}`);
        if (!created) {
          const error = "产物工作区不可用：自动创建项目目录失败";
          return { ok: false, stopReason: "blocked", error, blockedReason: error };
        }
      }
      const root = project.root;
      if (!root) {
        const error = "产物工作区不可用：尚未选择项目目录";
        return { ok: false, stopReason: "blocked", error, blockedReason: error };
      }

      // 【语义接住 · 执行侧】本步产物必须吃到副脑理解的功能点/约束/产物名（spec 已灌语义），
      // 否则「做 3D 迷宫、要通关动画」到结构化执行就丢了，员工只能按步骤标题猜。
      const spec = useRequirementStore().spec;
      const semBlock = spec
        ? [
            spec.features?.length ? `- 功能点：${spec.features.join("、")}` : "",
            spec.constraints?.length ? `- 约束：${spec.constraints.join("、")}` : "",
            spec.target && !/[\\/]/.test(spec.target) ? `- 产物名：${spec.target}` : "",
            spec.domain ? `- 功能域：${spec.domain}` : "",
          ]
            .filter(Boolean)
            .join("\n")
        : "";

      const finish = (outcome: TaskExecutionResult): TaskExecutionResult => {
        this.lastTaskOutcome = outcome;
        return outcome;
      };
      this.busy = true;
      this.resetStreamState(); // 新一轮统一复位流式状态，避免上一轮残留污染本轮
      this.currentJob = "code";
      this.streamSeenText = false; // 开跑即「深度思考」，首 token 到达后才改口
      this.lines = [];
      this.streamIndex = -1;
      this.streamCount = 0;
      const myRun = ++this.runSeq;
      await this.bindStream();
      this.log("req", `${context.step.title}`);
      try {
        const loop = await runModelToolLoop({
          system: [
            "你是多步骤任务中的产物执行员工。上游结构化交棒是唯一上游上下文，禁止索要或使用聊天全文。",
            "必须通过真实工具完成：可先 list_dir/read_file/grep 核对输入，再用 write_text 写入本步产物；只允许已授权工具。",
            "报告、Markdown、JSON、CSV 与 HTML 大屏一律使用 write_text；禁止只贴代码围栏、禁止编造写入路径、禁止编译或清理其它步骤产物。",
            "index.html 会被平台真实归一化为 src/index.html，最终汇报必须以工具返回路径为准。",
            `【锁定的产物根】${root}`,
          ].join("\n\n"),
          user: `${request}\n\n${semBlock ? `【大脑已理解的用户意图（必须遵守）】\n${semBlock}\n\n` : ""}【执行要求】必须写入【必须写入的相对路径】列出的每个文件；若未声明路径，则按本步目标选择合适相对路径并至少真实写入一个产物。完成后用一句话列出真实产物路径。`,
          history: [],
          root,
          language: useSkillsStore().language,
          allowedTools,
          initialDisclosed: ["write_text"],
          rootLocked: true,
          pluginInstall: false,
          expectBuild: false,
          disablePlanProtocol: true,
          maxTurns: await l6FrontMaxTurns(10),
          maxContextChars: l6MaxContextChars("coder"),
          // 写盘轮 max_tokens 调大：单文件 HTML 常达 30KB+（约 16K token 输出），
          // 8192 会截断（真机「3D迷宫」缺 </html> 被安检拒收）。调 16384 让大体积单文件一次塞下。
          maxTokens: 16384,
          isAborted: () => this.runSeq !== myRun || context.signal?.aborted === true,
          shouldStop: () => context.signal?.aborted === true || useTaskQueueStore().shouldStop(),
          chat: (messages, tools, maxTokens) => {
            this.beginStreamTurn();
            return api.devChatWithTools(messages, tools, maxTokens, this.laneModel("coder"));
          },
          onProgress: (m) => this.log("sys", m),
        });
        const evidence = successfulToolEvidence(loop.steps);
        const artifacts = writtenArtifactPaths(loop.steps);
        if (!loop.ok) {
          const outcome = { ...loopFailure(loop), evidence, artifacts };
          this.log("err", `[TASK ${context.step.id}] ${outcome.error}`);
          return finish(outcome);
        }
        if (!artifacts.length) {
          const error = "步骤声称完成，但没有 write_text/write_file/apply_patch 的真实成功产物";
          this.log("err", `[TASK ${context.step.id}] ${error}`);
          return finish({ ok: false, stopReason: "execution_failed", error, evidence });
        }
        const text = (loop.content ?? "").trim();
        const summary = compactTaskText(text || `已真实写入：${artifacts.join("、")}`);
        if (text && !this.hasStreamedBody()) await this.streamCode(text);
        this.log("ok", `[TASK ${context.step.id}] 真实产物已写入：${artifacts.join("、")}；等待独立读回验收`);
        return finish({
          ok: true,
          summary,
          evidence,
          artifacts,
          downstreamInputs: artifacts,
        });
      } catch (e) {
        const error = `结构化产物步骤异常：${errMsg(e)}`;
        this.log("err", `[TASK ${context.step.id}] ${error}`);
        return finish({ ok: false, stopReason: "execution_failed", error });
      } finally {
        this.busy = false;
        // 同一 TaskRun 的报告与大屏必须先后独占同根，不自动排空外部队列。
      }
    },

    /**
     * 开发者工具闭环（问题② · DevTerminal 接入 toolRegistry）：
     * 用户输入「生成需求」时像专业模式一样走 runModelToolLoop——模型经 toolRegistry
     * 调 write_file / apply_patch 落盘、compile 本地构建验证、finish 收尾，而不是
     * 只做纯文本聊天。通道打到开发者网关（devChatWithTools），不受 API 兜底开关限制。
     *
     * 回退策略：构建类请求在网关不支持 function calling / 循环失败时可回退 generate；
     * 分析类请求走 analyzeWithTools，任何失败都明确停止，绝不回退纯文本。
     */
    async generateWithTools(
      requirement: string,
      preflight?: { brainHint: BrainActionHint | null },
    ): Promise<boolean> {
      let req = requirement.trim();
      if (!req) return false;
      // 设置页刚改完模型/通道时，这里必须按最新配置跑（芯片与请求同源），
      // 不能继续用进入开发者模式时的旧快照，否则「换了模型还是老模型」。
      await this.loadGateway();
      // 平台附加的「本次操作目标」不是用户需求：意图判定 / 闲聊判定 / 需求理解用 body，
      // 执行链路保留完整 req（目标目录不丢）。否则护栏里的「当前构建项目」会把
      // 「理解项目并生成大屏」误判成 BUILD，直接编译上一轮旧产物。
      const body = stripTargetBlock(req);
      const target = extractDevAnalysisTarget(req);
      const hasTarget = !!target;
      const wantsAnalysis =
        hasTarget &&
        /(分析|理解|总结|梳理|研究|评估|检查|审查|诊断|解读|看看|看一下|了解|摸清|盘点|走查|摸底)/.test(
          body,
        );
      const wantsDeliverable = wantsDeliverableInAnalysis(body);
      // 纯分析（目标只读）与「先分析、再生成」必须分开：
      // 前者走只读工具闭环；后者读目标源码后另开项目生成，绝不动目标目录。
      const targetedAnalysis = wantsAnalysis && !wantsDeliverable;
      const targetedRead = wantsAnalysis;
      // 【封杀越权补丁】删除/移动文件意图：绝不能被 CHAT 短路成只回话，也不能在工具闭环失败后
      // 回退纯 API 流水线写代码顶替。必须在函数入口就识别，强制走 delete_entry / move_file 闭环。
      const destructiveFileIntent =
        /(删除|删掉|删了|删去|移除|清空|清理掉|delete|remove file|rm\s+|移动|搬移|搬运|改名|重命名|剪切|移走|挪走)[^\n]{0,60}(文件|目录|文件夹|file|folder|dir|路径|\.\w+)/i.test(
          body,
        );
      // 需求级强制语言：大屏/看板天生 web 载体 → 写进 skills.forcedLang（store 单实例，跨模块可靠）。
      // 2026-11-24 真机：CREATE→角色化编排走的就是这条路，曾被判 cpp + 「os」角色，产物是 GDI exe
      useSkillsStore().forcedLang = isDashboardRequirement(body) ? "html" : "";
      // 忙时不再静默丢弃：收进队列，等当前任务结束后串行执行
      if (this.busy) {
        const q = useTaskQueueStore();
        q.enqueue(req);
        this.log("sys", `[QUEUE] 当前任务执行中，已排队（前面还有 ${q.pending.length - 1} 个）：${req.slice(0, 60)}`);
        return true;
      }
      // 纯 OS 操作（打开/关闭软件、点击屏幕、按键、剪贴板…）：不写代码、不编译，
      // 直接走桌面操作审批闭环。必须放在 classifyUserIntent 之前 —— 这类话没有代码交付物，
      // 会被判成 CHAT 而只回话，导致「打开记事本」永远不执行。
      // 知识技能（book_to_skill）：只写 Markdown，不编译。必须放在代码闭环之前，
      // 否则写出的 SKILL.md / chapters 会被当成源码项目去编译。
      if (useSkillsStore().current === "book_to_skill") return this.knowledge(req);
      // 上次失败上下文：用户明确问「上次为什么失败 / 接着修」时，注入持久化失败记录。
      // 以前这类问题主脑拿不到失败原因，只能猜或答非所问。
      const failureBlock = WANTS_LAST_FAILURE_RE.test(body)
        ? useTaskQueueStore().failureContextBlock()
        : null;
      // ⓪ 代码图谱 MCP 需求：由平台自己接入内置 MCP 并跑 status/context，不进写盘编译。
      //    **与 agent.ts 主脑路径完全一致**（同一 MCP_INTENT_RE 判分）：
      //    开发者模式「用 codegraph/graphify 分析依赖」同样由平台自装自跑，
      //    避免模型在工具循环里找不到 codegraph 工具而干瞪眼/诚实失败。
      //    放在代码流水线判定之前：代码图谱不该触发自动建目录/清理源码。
      {
        const { useOrchestratorStore, MCP_INTENT_RE } = await import("./orchestrator");
        if (MCP_INTENT_RE.test(body)) {
          this.log("sys", "🧩 命中代码图谱需求：改由平台自己的 MCP 预设在本地执行（不进入工具循环）");
          await useOrchestratorStore().runMcpIntent(body);
          return true;
        }
      }
      // 🎨 平面视觉出稿（海报 / 宣传单 / 易拉宝 / 主视觉…）：不写代码、不编译、不套 exe。
      // 必须放在 OS 操作 / 代码闭环之前——这类需求此前被意图判定判成 CHAT，
      // 只回一段设计描述、不产出（12-09 真机「设计一张海报」）。现在直接走 A4 排版出稿。
      if (isPosterRequirement(body) && !targetedRead && !destructiveFileIntent) {
        return this.posterOnly(req, failureBlock ?? undefined);
      }
      // 明确附加了项目目录/文件且要求分析：路径只是读取目标，不是「操作桌面」指令。
      // 必须直走源码分析通道，绝不能打开资源管理器、截图或点击窗口。
      // （desktop 路由判定已下移到副脑查询之后，做副脑-first 权威化——见下方 brainHint 块）
      // 效率工具类诉求：不写代码，但要真实调用 everything_search / upscale_image /
      // tailscale_status 等工具。不能被 CHAT 短路成只回话。
      const utility = !WANTS_CODE_RE.test(body) && UTILITY_INTENT_RE.test(body);
      if (utility) await useSkillsStore().preload("windows_toolbox");
      // 【副脑前置理解】总控已完成 brainOnly 解析时直接复用同一份 Intent IR，
      // 不再串行重问一次；直接调用本方法的队列/续跑入口才在这里做 3s 受控兜底。
      // 副脑判 chat/question 且够自信时仍可压过正则，避免能力问询进入工具循环空转。
      let brainHint: BrainActionHint | null = preflight?.brainHint ?? null;
      const ruleChat = isPureChatTurn(body);
      if (!ruleChat && !preflight) {
        try {
          const probed = await Promise.race([
            api.routeIntent(
              body,
              // 对话上下文（同 requirement.ts 先例）：之前几轮真实需求，供副脑消歧义
              // 「已经运行在桌面上」「继续」「把它打开」这类续话/指代/补全句。
              useRequirementStore().recentDialogue
                .filter((x) => x.trim() !== body.trim())
                .join("\n") || undefined,
            ),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
          ]);
          if (probed && typeof probed === "object" && "ok" in probed && (probed.action || probed.intent_type)) {
            brainHint = {
              intent_type: probed.intent_type,
              action: probed.action || "",
              target: probed.target || "",
              confidence: typeof probed.confidence === "number" ? probed.confidence : 0,
              // 真实模型 vs 本地关键词降级：只有真实模型命中才可压过正则高置信
              source: probed.source ?? "",
              // 【语义接住】副脑理解的 domain/features/constraints/goal 必须一并带进执行层，
              // 不能只取 action/target——否则「做 3D 迷宫、要通关动画、离线单文件」的完整
              // 语义到工具闭环就断了，模型只能靠猜（真机 3D 迷宫被打成旧名祝你好运的病根）。
              domain: probed.domain || "",
              features: Array.isArray(probed.features) ? probed.features : [],
              constraints: Array.isArray(probed.constraints) ? probed.constraints : [],
              goal: probed.goal || "",
            };
          }
        } catch {
          brainHint = null;
        }
      }
      // 【副脑-first 权威化】desktop 路由：副脑（大模型语义理解）判 desktop 且高置信（≥70）
      // 直接接管；正则 classifyExecutionMode 只做「副脑不可用/低置信」兜底。覆盖
      // 「已经运行在桌面上」「打开它」「用 CorelDRAW 搞张传单」这类正则漏判的桌面续话/语义句。
      const execMode = classifyExecutionMode(body, brainHint);
      if (execMode === "desktop" && !targetedRead && !destructiveFileIntent) {
        this.log(
          "sys",
          brainHint?.source === "brain" && brainHint.intent_type === "desktop"
            ? "[OS] 副脑意图=desktop（语义理解权威）→ 桌面操作闭环"
            : "[OS] 检测到桌面操作需求 → 桌面操作闭环",
        );
        return this.operate(req);
      }
      // 纯讨论/说明文本（长文且开头无执行信号）一律只回话，绝不进代码流水线。
      // 必须放在 classifyUserIntent 之前：正文后段的「实现 XX 工具」会把意图判成 CREATE。
      // destructiveFileIntent 必须排除：删除/移动文件不能被「你好，删掉 xx」这种问候前缀短路。
      if (
        !utility &&
        !targetedRead &&
        !destructiveFileIntent &&
        (ruleChat || isPureChatTurn(body, brainHint))
      ) {
        await this.chatOnly(body, failureBlock ?? undefined);
        return true;
      }
      const intent = utility || destructiveFileIntent ? "CREATE" : classifyUserIntent(body, brainHint);
      if (!utility && !targetedRead && intent === "CHAT") {
        await this.chatOnly(body, failureBlock ?? undefined);
        return true;
      }
      // 纯分析 vs 先分析再生成：
      // ① 附加目标且只要求分析（无交付动词）→ 只读工具闭环；
      // ② intent=ANALYZE 但用户带了交付动词（生成/写/做…）→ 绝不能走纯分析，
      //    必须进生成链路（否则「分析项目并生成大屏」只留一段文字、产物为空）。
      if (targetedAnalysis || (intent === "ANALYZE" && !wantsDeliverable)) {
        return this.analyzeWithTools(req, failureBlock ?? undefined);
      }
      if (intent === "BUILD") {
        // 显式构建：目标目录优先于左侧当前项目，避免「构建这个目录」却编译了旧项目。
        return this.buildExisting(req, target?.kind === "dir" ? target.path : undefined);
      }

      // 产物名跟随需求（CREATE / MODIFY 路径）：需求点名「编译出 snake.exe」→
      // product=snake（物理名）+ productTitle=贪吃蛇（列表展示名），两者配对。
      // 但产物名必须听【大脑对用户目的的理解】：副脑 target 才是「用户要做什么游戏/
      // 软件」，正则只认 .exe、固定 NAMED_ALIAS 表认不出新题材（真机「3D迷宫」被打成
      // 旧名「祝你好运.exe」）。仅 CREATE 且目标非路径时用 AI 名；MODIFY / 路径目标
      // 不重命名（避免把 main.cpp 之类当产物名）。
      // 落点放在 busy/lines 重置之后（见下），否则这条日志会被随后的清屏吞掉。
      const modifying = intent === "MODIFY";
      const aiTargetRaw = brainHint?.target || "";
      const aiProduct =
        !modifying && aiTargetRaw && !/[\\/]/.test(aiTargetRaw)
          ? sanitizeProductName(aiTargetRaw)
          : "";
      const wantedNow = extractWantedProduct(body) || aiProduct;
      const wantedCn = extractWantedCnTitle(body) || aiProduct || wantedNow;

      const project = useProjectStore();
      const skills = useSkillsStore();
      const build = useBuildStore();
      const preview = usePreviewStore();
      const toast = useToastStore();
      const usage = useUsageStore();

      this.busy = true;
      this.resetStreamState(); // 新一轮统一复位流式状态，避免上一轮残留污染本轮
      // 本轮已进入生成链路：必须立刻把岗位从上一轮的 analysis/chat 改成 code，
      // 否则右栏空态会一直显示「本次为只读分析，不产出代码」，与新任务自相矛盾。
      this.currentJob = "code";
      this.reasonSeen = false;
      this.streamSeenText = false; // 开跑即等待模型返回，收到思考或正文后按真实阶段改口
      this.lines = [];
      this.streamIndex = -1;
      this.streamCount = 0;
      // 开跑即领令牌（与 generate 同一套物理急刹车）：停止后迟到结果一律丢弃
      const myRun = ++this.runSeq;
      useTaskQueueStore().cancelRequested = false;
      await this.bindStream();
      this.log("req", `${req}`);
      // P1-1：记住本轮原始需求，熔断后可原样重放；新一轮开跑先清掉旧熔断出口
      this.lastRequirement = req;
      this.circuitBreaker = null;
      // P1-4：按当日额度水位收紧上下文预算（额度快见底时不让单轮吃满二十万字符）
      void refreshContextBudgetFromQuota();
      try {
        // 项目根防呆（L7）：需求要读真实源码（分析/统计项目结构等）时先体检项目根，
        // 安装目录/空目录当场阻断。2026-11-24 真机：项目根=安装目录 D:\WebToExeLhm，
        // 「分析平台项目并生成大屏」扫到的是程序文件而非源码工程，整链断掉。
        // CREATE 主路径没有 analyze 分支的体检，必须在这里补一道。
        if (isAnalyzeIntent(body) && !hasTarget && project.root) {
          const rootProbe = await project.probe();
          if (rootProbe && (rootProbe.looksLikeInstallDir || rootProbe.sourceFiles === 0)) {
            this.log(
              "warn",
              `[CTX] 当前项目目录体检未通过：${rootProbe.reason}（源码 ${rootProbe.sourceFiles} 个，顶层 ${rootProbe.topEntries} 项）。请点左侧「切换项目」选择真实源码目录后重试。`,
            );
            this.busy = false;
            return false;
          }
        }
        // 需求理解：与 generate 一致（探测 + 能力契约），再拼工具闭环提示。
        // 只分析用户原话，平台附加的目标区块不参与理解。
        const requirement = useRequirementStore();
        await requirement.analyze(body, skills.language);

        // 本次操作目标：只读读取目标源码，作为本轮生成的上下文。
        // 目标目录绝不作为项目根（prepareProjectSrc 会清理“其它语言源码”，
        // 若把平台仓库当根会把 TS/Rust 源码搬走），产物一律另开独立项目。
        let targetCtx = "";
        if (hasTarget) {
          const analysisRoot = target.kind === "dir" ? target.path : dirOfPath(target.path);
          const probe =
            target.kind === "file"
              ? null
              : await api.probeProjectRoot(analysisRoot).catch(() => null);
          if (probe && (probe.looksLikeInstallDir || probe.sourceFiles === 0)) {
            this.log(
              "warn",
              `[CTX] 本次操作目标体检未通过：${probe.reason}（扫到 ${probe.sourceFiles} 个源码文件，顶层 ${probe.topEntries} 项）。请选择真实项目源码目录后重试。`,
            );
            this.busy = false;
            return false;
          }
          targetCtx =
            target.kind === "file"
              ? await buildLocalFileContext(target.path)
              : await buildLocalProjectContext(analysisRoot, body);
          if (targetCtx) {
            this.log(
              "sys",
              `[CTX] 已直接读取本次操作目标（${analysisRoot}），只读注入本轮 Prompt，不修改目标目录`,
            );
          } else {
            this.log("warn", `[CTX] 本次操作目标源码为空：${analysisRoot}`);
          }
        }

        // 新建可自动建目录；修改必须锚定已有项目，且绝不清理现有源码。
        // CREATE 且能命名产物（wantedNow 非空）→ 另开独立项目：生成什么就命名什么，
        // 绝不写进当前旧项目（真机「3D迷宫」被打进旧项目 proj_*，产物还是旧名「祝你好运」）。
        // 修改 / 无产物名 → 复用当前项目（用户明确要改的就是当前这个）。
        // 全新产物判别（用户 2026-12-04 真机）：项目里是上一个 HTML 游戏，让做「内存查看器」
        // 时模型先去 read_file 旧游戏再动工。只要本轮要的是一件与旧产物不同的新东西
        // （点名了新产物名 / 语言不同），就另开独立项目，绝不在旧产物目录里分析/续写。
        let freshProduct = false;
        let freshLabel = "";
        if (!modifying && !hasTarget) {
          let prevProbe: Awaited<ReturnType<typeof project.probe>> = null;
          try {
            prevProbe = project.root ? await project.probe() : null;
          } catch {
            prevProbe = null;
          }
          const projectLang =
            inferProjectLanguage(prevProbe?.sourceSample) || inferProjectLanguage(prevProbe?.preview);
          const requestLang = requirement.spec?.language || "";
          freshProduct = isNewProductTurn(body, {
            modifying,
            hasTarget,
            projectHasFiles: (prevProbe?.sourceFiles ?? 0) > 0,
            requestLang,
            projectLang,
            nativeRequest: isDesktopNativeRequest(body),
          });
          if (freshProduct) {
            freshLabel = extractWantedProduct(body) || extractWantedCnTitle(body) || requestLang || "新产物";
          }
        }
        if (hasTarget && !modifying) {
          // 目标只读 + 另开项目：ensureAuto 若拿到含目标路径的 req，会按
          // extractExplicitDir 把当前项目切到目标目录，随后 prepareProjectSrc 会清理目标源码。
          // 这里只传用户原话（不含目标区块），确保新建的是独立产物项目。
          const ok = await project.ensureAuto(body, true);
          if (!ok) {
            this.log("err", "自动创建项目目录失败，请在左侧「切换项目」手动选择");
            return false;
          }
          this.log(
            "sys",
            `[CTX] 本次操作目标只读（${target?.path}）；产物生成到独立项目：${project.root}`,
          );
        } else if (!project.root) {
          if (modifying) {
            this.log("err", "修改任务需要先选择已有项目目录");
            return false;
          }
          const ok = await project.ensureAuto(body);
          if (!ok) {
            this.log("err", "自动创建项目目录失败，请在左侧「切换项目」手动选择");
            return false;
          }
        } else if (!modifying && (wantedNow || freshProduct || (project.autoCreated && build.stage === "done"))) {
          // CREATE 带产物名（AI 命名）、全新产物、或自动项目已完成上一轮 → 另开新项目目录
          const ok = await project.ensureAuto(body, true);
          if (!ok) {
            this.log("err", "自动创建项目目录失败，请在左侧「切换项目」手动选择");
            return false;
          }
          if (freshProduct) {
            // 全新产物另开独立项目：历史里还带着上一个产物的对话，会诱导模型回答旧题
            this.history = [];
            this.log(
              "sys",
              `[TARGET] 全新产物「${freshLabel}」已另开独立项目（旧产物目录不进入本轮工作区，不会再去读/分析旧文件）`,
            );
          }
        }
        const root = project.root;
        if (!root) {
          this.log("err", "项目目录不可用");
          return false;
        }
        if (!modifying) {
          try {
            // 需求点名了 snake.cpp 这类 C++ 入口时，清理语言必须按 cpp 走 ——
            // 否则技能状态残留 html 会把 src/main.cpp 当「其它语言残留」搬进备份，
            // 连改名都救不回来（真机 11-19 09:41 的教训）。
            const langForPrep = wantedNow ? "cpp" : skills.language;
            const prep = await api.prepareProjectSrc(
              root,
              langForPrep,
              wantedNow ? `${wantedNow}.cpp` : undefined,
            );
            if (prep.removed > 0) {
              this.log("sys", `[FS] 已清理 ${prep.removed} 个其它语言残留源码（原文件已备份到项目根 .wte-backup/，可随时找回）`);
            }
            if (prep.entry) {
              this.log("sys", `[FS] 入口源文件名跟随需求：src/${prep.entry}`);
            } else if (wantedNow) {
              // 不假称改过：需求点名了文件名但磁盘上没有可改的 main.cpp，如实说。
              this.log("warn", `[FS] 入口源文件未能命名为 src/${wantedNow}.cpp（磁盘上没有 src/main.cpp 可改名），将按模型实际写入的文件为准`);
            }
          } catch (e) {
            this.log("warn", `清理旧源码失败（已跳过，不影响本轮落盘）：${errMsg(e)}`);
          }
        }

        // 项目 root 已确定：把本轮需求点名的「物理名 + 中文展示名」写进项目 meta。
        // 放在清屏/echo 之后，日志才不会被吞（上一次真机就是这条 log 被 lines 重置吃掉）。
        // 每轮都写：本轮没点名产物名就清除，避免沿用一个旧名字（上一轮的 snake）导致
        // 源码被命名成 snake.cpp、产物被打成 snake.exe —— 名字必须听本轮需求。
        try {
          await api.setProjectProduct(root, wantedNow, wantedCn);
          if (wantedNow) {
            this.log(
              "sys",
              `[FS] 产物名跟随需求：${wantedNow}.exe（列表显示「${wantedCn || wantedNow}」）`,
            );
          }
        } catch (e) {
          this.log("sys", `[FS] 产物名写入失败（不影响构建）：${errMsg(e)}`);
        }

        this.log(
          "sys",
          `[ROUTER] 意图判定：${modifying ? "MODIFY（保留现有源码，优先局部补丁）" : "CREATE（生成完整源码）"}`,
        );
        this.log("sys", "[TOOLS] 开发者工具闭环已就绪：模型将经 toolRegistry 落盘并编译");
        // 【自主提示词优化】宽泛需求（如「给我写个打地鼠游戏」）在进入 write_file 之前，
        // 自动取 prompts.chat 社区高分模板，静默融合成【专业设计规范】——用户无需懂 Prompt。
        const promptSpec =
          !modifying && isVagueRequirement(body) ? await this.fetchPromptSpec(body) : null;
        if (promptSpec) {
          this.log(
            "sys",
            `[主脑] 检测到需求较宽泛，已自动匹配「${promptSpec.title}」高分模板进行代码增强...`,
          );
        }
        const degradeRule = this.forceDegrade ? `\n${FORCE_DEGRADE_RULE}` : "";
        // 复杂任务拆解：显式枚举的需求先拆成可逐步关闭的子任务，播种成 Plan v1，
        // 再由计划门禁保证「每一步都收口」而不是一口气堆完就 finish。
        const subtasks = decomposeRequirement(body);
        const planSeed = subtasks.length >= 2 ? initialPlan(null, subtasks) : undefined;
        if (planSeed) {
          this.log(
            "sys",
            `[PLAN] 复杂需求已拆解为 ${subtasks.length} 步：${subtasks.map((s, i) => `${i + 1}. ${s}`).join("；")}`,
          );
        }
        // 目标源码上下文进 Prompt（只读）。放在拆解之后，避免把目录结构当成任务步骤。
        if (hasTarget) {
          req = `${body}\n\n【本次操作目标（只读，平台已读取源码；禁止写入该目录）】\n- ${
            target?.kind === "dir" ? "项目目录" : "文件"
          }：${target?.path}\n\n【目标源码上下文】\n${
            targetCtx || "（未读取到源码，请仅按用户需求完成交付物）"
          }`;
        }
        // 项目记忆：把本项目的既有事实（技术栈 / 入口 / 上次成果）注入系统提示，
        // 换项目自动隔离，避免把 A 项目的约定套到 B 项目上。
        const projectMem = useMemoryStore().projectPromptBlock(root);
        if (projectMem) this.log("sys", "[MEMORY] 已注入本项目记忆（技术栈 / 入口 / 上次成果）");
        // 功能域锁定：data/tool/game 等判出来后必须钉进主脑 prompt，禁止生成跑偏（看板写成打地鼠的教训）
        const domainLock = requirement.spec?.domain ? domainLockBlock(requirement.spec.domain) : "";
        // 【语义接住】副脑理解的完整语义必须注入执行提示词，不能只靠 domainLock（那只是功能域）。
        // target/features/constraints/goal 是「用户到底要什么」——模型照着做，不用再猜。
        // 例：做 3D 迷宫、要通关动画、离线单文件 → 这些直接写进 prompt，生成才不跑偏。
        const brainSemanticBlock = brainHint?.action
          ? [
              "【大脑已理解的用户意图（必须遵守，不得偏离）】",
              brainHint.goal ? `- 目标：${brainHint.goal}` : "",
              brainHint.target && !/[\\/]/.test(brainHint.target)
                ? `- 产物：${brainHint.target}`
                : "",
              brainHint.features?.length ? `- 功能点：${brainHint.features.join("、")}` : "",
              brainHint.constraints?.length
                ? `- 约束：${brainHint.constraints.join("、")}`
                : "",
              brainHint.domain ? `- 功能域：${brainHint.domain}` : "",
            ]
              .filter(Boolean)
              .join("\n")
          : "";

        // 【智能对齐 · 修复1】首轮强制注入磁盘真实现状（根治 V6.4 场景 A'「有代码却当空项目重写覆盖」）。
        // 放在 prepareProjectSrc 之后，probe 反映的是清理后的真实磁盘状态。
        // 纯读探测失败不阻断主任务——块会降级为「禁止假设为空，先 list_dir」的保守指令。
        const realityProbe = await api.probeProjectRoot(root).catch(() => null);
        const projectRealityBlock = buildProjectRealityBlock(realityProbe, {
          modifying,
          language: skills.language,
        });
        if (realityProbe && realityProbe.sourceFiles > 0) {
          this.log(
            "sys",
            `[CTX] 已注入磁盘真实现状：${realityProbe.sourceFiles} 个源码文件 / ${realityProbe.topEntries} 个顶层条目——模型禁止当作空项目重写覆盖`,
          );
        }

        const user = [
          "【用户原始需求】",
          req,
          projectRealityBlock,
          freshProduct ? `\n${freshProductBlock(freshLabel)}` : "",
          failureBlock ? `\n${failureBlock}` : "",
          domainLock,
          brainSemanticBlock,
          // 【智能对齐 · 修复2】注入意图唯一事实源（含明确排除项），
          // 根治「不是网页还被判网页」——排除项作为硬约束随 prompt 下发。
          requirement.intentIR ? renderIRBlock(requirement.intentIR) : "",
          // P1-3：跟进轮（再大一点 / 换个颜色 / 加个计分）强制走增量修改，禁止重写整份
          needsContext(req) ? `\n${buildIncrementalEditBlock(requirement.intentSlotState)}` : "",
          "",
          // 需求完成级（从执行者→策划者）：进入需求即明示策划者定位，先答「怎么完成」再执行
          "【角色 · 策划者】你不是执行者，是策划者：先思考这个需求怎么完成（目标 / 交付物 / 验收标准 / 完成路径），再动手执行；禁止拿到需求直接写码。首轮请在 ```plan 里输出完整「需求完成方案」（goal / deliverable / acceptance / path），缺项会被打回。",
          "",
          promptSpec
            ? `【专业设计规范】（自动匹配：prompts.chat《${promptSpec.title}》· ${promptSpec.votes} 票，必须遵守）\n${promptSpec.content}`
            : "",
          planSeed
            ? `【任务拆解（按顺序完成，禁止跳步）】\n${subtasks.map((s, i) => `${i + 1}. ${s}`).join("\n")}\n每完成一步，请在 plan 中把对应步骤标为 done。`
            : "",
          // 需求点名的入口文件名已经就地落到磁盘上，这里必须明示，否则模型会另写一份
          // src/main.cpp，出现两个 int main 直接链接冲突（真机 11-19 的教训）。
          wantedNow
            ? `【入口源文件】本轮入口源码固定为 src/${wantedNow}.cpp（磁盘上已按需求命名，请直接写这个文件；禁止新建 src/main.cpp）`
            : "",
          modifying
            ? "请完成修改：必须以【磁盘现状 · 强制事实】为准，先 list_dir / read_file 了解现有实现，保留用户已有代码，优先用 apply_patch 做最小局部修改，再 compile 验证；"
            : "请完成该需求：必须以【磁盘现状 · 强制事实】为准——若磁盘已有代码且用户是「在现有基础上改/加」，先 read_file 读懂真实内容再增量修改，禁止推倒重写；确认后再用 write_file 提交完整可编译源码，然后 compile 本地构建验证；",
          "compile 会等待真实构建终态；失败则按回灌报错继续修复（apply_patch / write_file），成功后再次 compile；只有真实构建成功才能 finish。",
          "每轮工具调用前必须在回复顶部输出 ```plan 围栏说明当前计划（见系统协议）。",
        ]
          .filter(Boolean)
          .join("\n");

        // UI 设计智能层：UI 类任务自动注入 Taste Skill + UI UX Pro Max 蒸馏规范。
        // 纯控制台/算法任务不注入，避免无意义 token 消耗。
        const designBlock = shouldApplyDesignIntelligence({
          language: skills.language,
          skill: skills.current,
          requirement: req,
          flavor: "dev",
        })
          ? `\n\n${designIntelligenceBlock({
              language: skills.language,
              skill: skills.current,
              requirement: req,
              flavor: "dev",
            })}`
          : "";
        // 工程智能层：Karpathy 边界澄清 + Ponytail 复用优先（Archify/Graphify 按需求追加）。
        const engineeringBlock = `\n\n${engineeringIntelligenceBlock({
          language: skills.language,
          skill: skills.current,
          requirement: req,
        })}`;
        // L6 多智能体编排 · 角色化：平台自主判角色计划（编码/界面/研究/桌面），
        // runOrchestratedLoop 按计划依次驱动：首角色失败 → 换下一角色重跑（注入新角色
        // 工作规范 + 按角色裁剪工具），任一成功即聚合成功。与工程/设计智能层互补。
        const plan = rolesForTask(req, {
          language: skills.language,
          devmode: true,
          // 副脑意图兜底：正则角色判定 miss 时，用副脑已判的形态/动作纠正角色
          intentHint: {
            uiType: requirement.intentDecision?.ui_type,
            domain: requirement.intentDecision?.domain,
            intentType: requirement.intentDecision?.intent_type,
          },
        });
        const role = plan[0] ?? "chat";
        this.log(
          "sys",
          `[ORCHESTRATOR] 角色化编排：判定为「${role}」角色，计划链：${plan.join(" → ")}（失败自动换角色重试）`,
        );
        const osBlock = execMode === "hybrid" ? `\n\n${DESKTOP_OPERATE_PROMPT}` : "";
        const toolboxBlock = utility
          ? `\n\n${useSkillsStore().contents["windows_toolbox"] ?? ""}\n\n【本轮是工具调用任务】不要写代码、不要调用 compile；直接调用工具箱里的工具并汇报真实结果。`
          : "";
        const envBlock = await envBlockFor(root, skills.language);
        // 🧭 对话纪律：用户显式控制语（先听 / 只问一个 / 别套模板 / 撤回假设 / 不要总结）
        // 必须让执行模型也看到；无控制语时为空串，system 与旧版完全一致。
        const disciplineBlock = disciplineBlockFor(req);
        const disciplinePart = disciplineBlock ? `\n\n${disciplineBlock}` : "";
        // V9.6 技能大脑：fast=true 只扫本机 repo1+repo2（零网络零延迟），
        // 命中子技能即把知识补充拼进 system（不改变当前技能，仅作参考）。
        const brainBlock = (await useSkillBrainStore().autoSearch(req, { fast: true }))
          ? useSkillBrainStore().promptBlock()
          : "";
        // 验收失败最多回灌复修一次；每轮都重新读取本轮真实产物并完整复验。
        let repairBlock = "";
        for (let acceptanceAttempt = 0; acceptanceAttempt < 2; acceptanceAttempt++) {
        // 角色化注入由 runOrchestratedLoop 按 plan 驱动（system 不再预拼 roleBlock，
        // 否则换角色时旧角色规范会残留）；单角色时行为与原先 runModelToolLoop 一致。
        const loop = await runOrchestratedLoop(
          {
            system: `${DEV_TOOLS_SYSTEM}${osBlock}${toolboxBlock}${degradeRule}${engineeringBlock}${designBlock}${brainBlock}${projectMem ? `\n\n${projectMem}` : ""}${disciplinePart}`,
            user: `${user}${repairBlock ? `\n\n${repairBlock}` : ""}\n\n${envBlock}`,
            history: this.history.map((m) => ({ ...m })),
            root,
            language: skills.language,
            expectBuild: true,
            initialPlan: acceptanceAttempt === 0 ? planSeed : planSeed ? initialPlan(null, subtasks) : undefined,
            /** 物理急刹车：工具闭环每轮/每步开工前先问一次「本轮还被允许跑吗」 */
            isAborted: () => this.runSeq !== myRun,
            // 混合任务：桌面眼手工具开局即展开，避免模型先 load_tool 多花一轮
            initialDisclosed: utility
              ? ["external_tools_probe", "everything_search", "upscale_image", "tailscale_status"]
              : execMode === "hybrid"
                ? ["desktop_pointer", "desktop_snapshot", "desktop_find", "wait_for_window", "desktop_look", "desktop_act", "desktop_input", "open_app"]
                : undefined,
            maxTurns: await l6FrontMaxTurns(8),
            // P1-4：上下文预算按角色分级（架构师 > 编码 > 聊天），并与当日额度水位联动
            maxContextChars: l6MaxContextChars(role),
            // 写盘轮 max_tokens 调大：单文件 HTML 常达 30KB+（约 16K token 输出），
            // 8192 会截断（真机「3D迷宫」缺 </html> 被安检拒收，触发拆块续写绕圈）。
            // 调 16384 让大体积单文件一次塞得下；仍超限才走 toolLoop 的截断续写。
            maxTokens: 16384,
            // 工具循环每轮开新流式行：上一轮的正文已经收尾，不能和这一轮粘成一坨
            chat: (messages, tools, maxTokens) => {
              this.beginStreamTurn();
              return api.devChatWithTools(messages, tools, maxTokens, this.laneModel("coder"));
            },
          waitForBuild: (buildRoot, _type, outputDir) => this.runTrackedBuild(buildRoot, outputDir),
          askUser: (q, opts) => this.askUser(q, opts),
          shouldStop: () => useTaskQueueStore().shouldStop(),
          onProgress: (m) => this.log("sys", m),
        }, plan);

        // 取消：不做任何降级 / 回退，保留已完成步骤摘要供续跑
        if (loop.stopReason === "canceled") {
          this.log("warn", "[QUEUE] 任务已按你的要求取消（已完成的落盘不会被回滚）");
          this.rememberTurn(req, `${loop.content}\n（用户取消，可续跑）`);
          return false;
        }

        if (!loop.ok) {
          // P1-1 熔断自愈：budget/no_progress 不再「默默回退重跑」——那只会再烧一轮 token。
          // 先停在这里，把可见原因与三种续跑出口交给终端，由用户拍板。
          const advice = circuitBreakerAdvice(loop.stopReason, loop.content);
          if (advice) {
            this.log("warn", `🧯 ${advice.title}：${advice.cause || advice.detail}`);
            this.log(
              "sys",
              "可选续跑方式：① 缩小范围重试（先做最小闭环） ② 换模型/通道重试 ③ 从检查点续跑（保留已落盘成果）",
            );
            this.circuitBreaker = advice;
            this.busy = false;
            this.noteRunFailure(req, `${advice.title}：${advice.cause}`);
            this.rememberTurn(req, `${advice.title}\n${advice.cause}`);
            return false;
          }
          if (acceptanceAttempt > 0) {
            const message = `复修执行未完成（${loop.stopReason}）：${loop.content.slice(0, 240)}`;
            this.log("err", `❌ ${message}`);
            this.noteRunFailure(req, message);
            this.rememberTurn(req, message);
            return false;
          }
          // 【封杀越权补丁】删除/移动文件意图：工具闭环未完成时，绝不允许回退纯 API 流水线
          // 写代码顶替（真机教训：删除请求被写成 DeleteFileA 的 C++ exe，绕过隔离区直接删文件）。
          // 底层工具做不了就报 TASK_UNSUPPORTED，只能走 delete_entry / move_file（隔离区 + 审批）。
          if (destructiveFileIntent) {
            const msg =
              "TASK_UNSUPPORTED：删除/移动文件意图，工具闭环未完成。已禁止回退写代码（防止写程序绕过 .wte-quarantine 隔离区）；" +
              "请只使用 delete_entry / move_file 完成操作（需人工审批 + 隔离区审计）。";
            this.log("err", `[GUARD] ${msg}`);
            this.noteRunFailure(req, msg);
            this.rememberTurn(req, msg);
            return false;
          }
          if (loop.stopReason === "no_tool_calling") {
            this.log(
              "warn",
              "[TOOLS] 当前模型/网关不支持 Function Calling（未返回 tool_calls，仅有代码块），自动降级为代码块流水线：写盘 → 编译 → 失败重写",
            );
          } else {
            this.log(
              "warn",
              `[TOOLS] 工具闭环未完成（${loop.stopReason}）：${loop.content.slice(0, 160)}，回退纯 API 流水线`,
            );
          }
          // 先释放 busy，generate 内部会重新置位并清空终端
          this.busy = false;
          await this.generate(req);
          return false;
        }

        // 编译前置校验 · 重操作分级：
        // compile 属于重操作，必须先确认本次会话真的执行过 write_file / apply_patch。
        // 没有落盘 → 直接跳过编译（绝不调用底层编译器），只把模型文字回复展示出来。
        const wroteThisSession = loop.steps.some(
          (s) => (s.call.name === "write_file" || s.call.name === "apply_patch") && s.result.ok,
        );
        if (!wroteThisSession) {
          const text = (loop.content ?? "").trim();
          const toolDone = loop.steps.filter(
            (s) =>
              s.result.ok &&
              /^(desktop_|open_app$|move_file$|delete_entry$|everything_search$|upscale_image$|tailscale_status$|external_tools_probe$|book_extract$)/.test(
                s.call.name,
              ),
          ).length;
          if (text && !this.hasStreamedBody()) await this.streamCode(text);
          if (toolDone > 0) {
            this.log("ok", `[TOOL] 本轮完成 ${toolDone} 步工具操作，无源码写入，已跳过编译`);
            this.rememberTurn(req, text || `已完成 ${toolDone} 步工具操作`);
            toast.push("🎉 操作已完成", 3000);
            return true;
          }
          this.log("sys", "[CHAT] 本轮没有 write_file / apply_patch 落盘成功，已跳过编译（不调用编译器）");
          this.rememberTurn(req, text || "本轮未生成代码，也未触发编译");
          toast.push("本轮没有生成代码，未触发编译", 4000);
          return true;
        }

        // compile 已在工具循环内等待真实终态；这里只复用结果，绝不再次 build.start。
        const built = [...loop.steps].reverse().find((s) => {
          if (s.call.name !== "compile" && s.call.name !== "build") return false;
          const data = s.result.data as Partial<BuildDone> | undefined;
          return s.result.ok && data?.ok === true && typeof data.durationMs === "number";
        });
        if (!built) {
          const message = "工具循环已结束，但没有真实构建成功终态；平台不会重复触发构建";
          this.log("err", message);
          this.noteRunFailure(req, message);
          this.rememberTurn(req, `${loop.content}\n${message}`);
          return false;
        }
        const done = built.result.data as BuildDone;

        // 提取落盘源码给预览
        const written = [...loop.steps]
          .reverse()
          .find((s) => (s.call.name === "write_file" || s.call.name === "apply_patch") && s.result.ok);
        let code = "";
        const entry = (written?.result.data as { entryPath?: string } | undefined)?.entryPath;
        if (entry) {
          try {
            const bundle = await api.readProjectFiles(root, [entry]);
            code = bundle.files[0]?.code ?? "";
          } catch {
            // 读回失败则退用模型最终文本
          }
        }
        if (!code) {
          const m = loop.content.match(/```(?:cpp|c\+\+|html)?\s*([\s\S]*?)```/i);
          code = m ? m[1].trim() : "";
        }
        if (code) {
          preview.set(code, "开发者模式");
          usage.recordCall(req.length, code.length);
        }

        const output = done.outputPath || `${root}\\dist`;
        const files = [...new Set(
          loop.steps
            .filter((s) => (s.call.name === "write_file" || s.call.name === "apply_patch") && s.result.ok)
            .map((s) => (s.result.data as { entryPath?: string } | undefined)?.entryPath)
            .filter((p): p is string => !!p),
        )];
        // P0-07 产物验收：编译通过 ≠ 产物可用，必须确认产物存在、非空、能启动。
        // V8.3 再加意图契约：TODO 占位 / 空函数体 / 只贴代码不落盘，一律判不通过。
        // 语言以本轮源码嗅探为准，不盲信技能声明的 language（残留会把 C++ 当 H5 验收）。
        const lang = detectCodeLanguage(code) ?? skills.language;
        const acceptance = await acceptBuildWithIntent({
          root,
          outputPath: done.outputPath,
          language: lang,
          code,
          userNeed: req,
          writtenFiles: files,
          contract: useRequirementStore().intentContract ?? undefined,
        });
        if (!acceptance.ok) {
          const failures = [
            acceptance.summary,
            ...acceptance.intent.failures.map((f) => `${f.desc}${f.detail ? `（${f.detail}）` : ""}`),
          ].filter((text, index, all) => !!text && all.indexOf(text) === index);
          if (acceptanceAttempt === 0) {
            if (this.runSeq !== myRun || useTaskQueueStore().shouldStop()) {
              this.log("warn", "[QUEUE] 任务已取消，不再进入自动复修");
              return false;
            }
            repairBlock = [
              "【首次验收失败 · 自动复修】",
              "首次执行已完成，但以下验收项仍未通过：",
              ...failures.map((failure) => `- ${failure}`),
              "请针对上述具体缺漏再次调用真实工具修复并重新构建；不得只解释原因或直接 finish。",
            ].join("\n");
            this.log("warn", `🔁 首次验收未通过，携带 ${failures.length} 条失败详情进入一次自动复修`);
            continue;
          }
          const message = `构建成功但产物验收未通过（自动复修后）：${acceptance.summary}`;
          this.log("err", `❌ ${message}`);
          this.noteRunFailure(req, message);
          this.rememberTurn(req, `${loop.content}\n${message}\n${failures.join("；")}`);
          toast.push("自动复修后验收仍未通过，详见开发者终端", 5000);
          return false;
        }
        this.log("ok", `🧪 产物验收通过：${acceptance.summary}`);
        this.log("ok", `✅ 编译成功，产物在 ${output}`);
        // 结论必须回推终端：之前只写进 rememberTurn（记忆），终端里看不到，
        // 用户以为「做完给我一份结论」没执行。有内容就分行打出来。
        const conclusion = (loop.content ?? "").trim();
        if (conclusion) {
          // 先做磁盘核对：结论里点名的源码文件必须真的在本轮落盘清单里，
          // 否则就是「照需求措辞复述」的假话（真机 11-19：结论说建了 snake.cpp，
          // 磁盘只有 main.cpp）。发现不符就在结论前面显式纠正，绝不让它蒙混。
          const mentioned = [...conclusion.matchAll(/([A-Za-z0-9_./\\-]+\.(?:cpp|cc|cxx|h|hpp|py|html?|js|ts|vue))(?![A-Za-z0-9_])/g)]
            .map((m) => m[1].replace(/\\/g, "/"))
            .filter((p) => p.includes("/") || /\.(cpp|py|html?)$/i.test(p));
          const realSet = new Set(files.map((f) => f.replace(/\\/g, "/").replace(/^\.\//, "")));
          const realTail = (p: string) => [...realSet].some((r) => r === p || r.endsWith("/" + p) || p.endsWith("/" + r.split("/").pop()));
          const fake = [...new Set(mentioned.filter((p) => !realTail(p)))];
          if (fake.length) {
            this.log(
              "warn",
              `⚠️ 结论与磁盘不符：提到 ${fake.join("、")}，本轮实际落盘 ${files.length ? files.join("、") : "（无源码写入）"}；以下以磁盘为准`,
            );
          }
          for (const line of conclusion.split(/\r?\n/).slice(0, 60)) {
            this.log("sys", line);
          }
        }
        const planLine = loop.plan?.steps.length
          ? `计划：${loop.plan.steps.filter((s) => s.status === "done").length}/${loop.plan.steps.length} 步完成`
          : "";
        this.rememberTurn(
          req,
          [
            loop.content || "本轮开发任务已完成",
            files.length ? `本轮写入：${files.join(", ")}` : "",
            planLine,
            `构建成功。产物：${output}`,
            `验收：${acceptance.summary}`,
          ].filter(Boolean).join("\n"),
        );
        toast.push("🎉 编译成功！", 3000);
        // 项目记忆沉淀：下次打开同一项目时无需重新摸索技术栈与入口
        void useMemoryStore().rememberProjectFacts(root, {
          stack: skills.language,
          entry: files[0] ?? "",
          artifact: acceptance.artifactPath ?? output,
          last: `需求「${req.slice(0, 80)}」已完成并构建成功`,
        });
        return true;
        }
        return false;
      } catch (e) {
        const m = errMsg(e);
        this.log("err", `开发者工具闭环异常：${m}`);
        this.noteRunFailure(req, m);
        notifyLocalGatewayOffline(m);
        return false;
      } finally {
        this.busy = false;
        // 串行排空队列：不递归调用自己，用 draining 标记防止重入
        void this.drainQueue();
      }
    },

    /**
     * 把本轮失败写入持久化任务记录（原需求 / 真实错误 / 摘要）。
     * 之后用户问「分析上次失败原因」时，模型能拿到结构化事实，而不是猜。
     * 已有同需求运行中/失败记录时由 taskQueue 合并，避免刷屏。
     */
    noteRunFailure(req: string, fallback = "执行失败") {
      const lastErr = [...this.lines].reverse().find((l) => l.kind === "err")?.text?.trim();
      useTaskQueueStore().recordFailure({
        prompt: req,
        reason: (lastErr || fallback).slice(0, 2000),
        summary: this.history[this.history.length - 1]?.content,
      });
    },

    /**
     * 串行排空任务队列。只由「当前任务结束」触发，draining 标记防重入。
     * 取消后队列里的待执行任务已在 requestCancel 中标记为 canceled，不会继续跑。
     */
    async drainQueue(): Promise<void> {
      const q = useTaskQueueStore();
      if (this.draining) return;
      this.draining = true;
      try {
        for (;;) {
          if (this.busy) break;
          const next = q.next();
          if (!next) break;
          this.log("sys", `[QUEUE] 开始执行排队任务（后续还有 ${q.pending.length} 个）：${next.prompt.slice(0, 60)}`);
          let ok = false;
          let canceled = false;
          try {
            ok = await this.generateWithTools(next.prompt);
            canceled = q.shouldStop();
          } catch (e) {
            this.log("err", `[QUEUE] 排队任务异常：${errMsg(e)}`);
          }
          // 失败原因取本轮最后一条真实错误，而不是笼统的「执行失败」
          const lastErr = [...this.lines].reverse().find((l) => l.kind === "err")?.text?.trim();
          q.finish(next.id, {
            ok,
            canceled,
            reason: canceled ? "用户取消" : ok ? undefined : (lastErr || "执行失败"),
            summary: this.history[this.history.length - 1]?.content,
          });
        }
      } finally {
        this.draining = false;
      }
    },

    /**
     * 用户点「停止」：物理急刹车。
     *
     * 旧实现只 `requestCancel` 置协作标志，标志只在「下一轮开头」被检查——
     * 正在飞的模型流式请求 / 编译重试轮次根本感知不到，点了停止还要烧几分钟 Token。
     * 现在三件事同时做：
     * 1) 令牌作废本轮（runSeq+1）：迟到结果一律丢弃，不落盘、不编译、不再发下一次请求；
     * 2) 调后端 `abort_task` 真杀在跑的编译/子进程；
     * 3) 立刻解冻 UI（busy=false → 按钮回到「发送（Enter）」），并挂 150 秒看门狗兜底。
     */
    cancelCurrent(reason = "用户取消") {
      const q = useTaskQueueStore();
      q.requestCancel(reason);
      // 本轮作废：所有 await 边界上的令牌比对都会失败，迟到结果不许再动磁盘
      this.runSeq += 1;
      const mySeq = this.runSeq;
      this.busy = false;
      this.streamSeenText = false;
      this.log("warn", "[STOP] 正在中止：已作废本轮（迟到结果将被丢弃），正在停止模型请求与编译进程…");
      if (q.pending.length) {
        this.log("sys", `[STOP] 排队的 ${q.pending.length} 个任务已一并取消`);
      }
      void api
        .abortTask()
        .then((r) => {
          const parts: string[] = [];
          if (r?.killed?.length) parts.push(`已停止进程 ${r.killed.length} 个`);
          if (r?.skipped?.length) parts.push(`无匹配进程 ${r.skipped.length} 个`);
          this.log(
            "ok",
            `[STOP] 已中止本轮：${parts.join("，") || "没有可停的进程"}；界面已解冻，按钮已恢复「发送（Enter）」，本轮不再消耗 Token`,
          );
        })
        .catch((e) => {
          // 后端没停成也不能把界面卡死：前端令牌已经作废本轮，磁盘不会再被改
          this.log("warn", `[STOP] 后端停止失败（前端本轮已作废，磁盘不会再被改）：${errMsg(e)}`);
        });
      // 150 秒看门狗：任何异常（后端卡住 / 事件丢失）都不能让界面停在停止态
      if (this.stopWatchdog) clearTimeout(this.stopWatchdog);
      this.stopWatchdog = setTimeout(() => {
        this.stopWatchdog = 0 as unknown as ReturnType<typeof setTimeout>;
        if (this.runSeq !== mySeq) return; // 期间已经开了新一轮，别误伤
        if (this.busy) this.busy = false;
        this.log("warn", "[STOP] 看门狗：150 秒内未收到收尾信号，已强制复位界面（输入框可继续使用）");
      }, 150_000);
    },

    /** 从中断处续跑上一个被取消 / 失败的任务 */
    async resumeLast(): Promise<boolean> {
      const q = useTaskQueueStore();
      const prompt = q.buildResumePrompt();
      if (!prompt) {
        this.log("warn", "[QUEUE] 没有可续跑的任务");
        return false;
      }
      q.consumeResume();
      q.cancelRequested = false;
      this.log("sys", "[QUEUE] 从断点续跑上一个任务");
      return this.generateWithTools(prompt);
    },

    /**
     * 全自动 API 流水线：需求 → 网关生成 → 落盘 → 编译 → 失败回传重写（≤2 次）。
     * 任何一步都不触碰网页桥接。
     */
    /**
     * 工具闭环 / 分析 / 桌面车道使用的模型：与「总控大脑」同源，绝不引入第二个模型。
     * - 免费池（健康度分派）：用 research / os 岗位分到的强模型（与 coder/fixer 同池）；
     * - API 直连：用用户配的具体模型（auto 则交网关），与主脑默认一致。
     * 返回 undefined = 沿用网关 auto（与主脑默认一致，零风险）。
     */
    laneModel(jobId: "coder" | "research" | "os"): string | undefined {
      const d = (this.dispatchModels as Record<string, string> | undefined)?.[jobId];
      if (d) return d;
      const m = (this.gateway?.model ?? "").trim();
      return m && m !== "auto" ? m : undefined;
    },

    /**
     * V8.6 按健康度给岗位分派模型（只填空缺，绝不覆盖用户手动指定）。
     * 数据源是网关 ProviderHealthPool（EMA 延迟 + 成功率 + 降级/频控状态），
     * 分派规则由 scout.dispatchJobModels 统一决定：质量权重高的岗位优先拿高分模型，
     * 低权重岗位拿次优模型，避免所有岗位挤在一个渠道上。选完把理由写进日志。
     */
    async refreshTeamDispatch(force = false) {
      const health = useProviderHealthStore();
      try {
        if (force || !health.rows.length) await health.refresh();
      } catch {
        /* 网关未启动：保持 auto，不阻断任务 */
      }
      // 开发者模式通道优先级（用户 2026-12-04 拍板）：
      //   ① 用户设置的 API 直连（主通道，不做任何免费池岗位覆盖）
      //   ② 主通道无额度 / 失败 → 其它已配置通道 → 内置免费池（Rust 降级链）
      //   ③ 网页 AI 兜底（专业 / 儿童模式的最终兜底链路）
      // 之前的实现无条件按健康度分派，未授权付费渠道时只剩内置免费节点，
      // 于是岗位模型被替换成免费池模型、覆盖了用户刚配好的 API——这正是
      // 「开发者模式先去免费逛一圈再去 API」的根因。
      if (!this.onFreePool) {
        this.dispatchModels = {};
        this.dispatchNote = "直连用户 API";
        this.log(
          "sys",
          `[TEAM] 开发者模式直连用户 API（${this.gatewayAuto ? "自动择优" : this.gateway.model || "当前通道"}）· 免费池仅在主通道无额度/失败后兜底`,
        );
        return;
      }
      // 与网关 auto 同口径：未授权付费渠道时，用户私有节点（自带 Key / 可能计费）
      // 一律不进岗位候选，只用内置免费池。否则会把活派给欠费 Key（实测硅基流动
      // 402 余额不足），主力岗位直接 502、整条流水线停摆。
      const allowPaid = useUsageStore().allowPaidChannels;
      const providers = health.rows
        .filter((r) => allowPaid || !r.private)
        .map((r) => ({
          id: r.id,
          name: r.name,
          score: r.score,
          success_rate: r.success_rate,
          latency_ms: r.latency_ms,
          state: r.state,
          exhausted: r.rateExhausted || r.budgetExhausted,
          private: r.private,
        }));
      // L6 模型升级策略（V9.0）：@Architect（coder）与 @Healer（fixer）是「强制档」——
      // 只在强模型池（健康分头部集群）里分派，修复/架构绝不下放给弱模型；
      // reviewer 走普通池，chat（简单 UI / 文案）走便宜池（渠道尾部）。
      const jobs: Array<{ id: string; qualityWeight: number; tier: JobTier }> = [
        { id: DEV_JOBS.coder.id, qualityWeight: 1.6, tier: "strong" },
        { id: DEV_JOBS.fixer.id, qualityWeight: 1.4, tier: "strong" },
        // 分析 / 桌面车道与总控同源：research（强池）与 os（普通池）纳入分派，
        // 不再让它们落回网关 auto 的廉价默认（曾把分析/桌面派给 flash-lite）。
        { id: "research", qualityWeight: 1.2, tier: "strong" },
        { id: "os", qualityWeight: 1.0, tier: "normal" },
        { id: DEV_JOBS.reviewer.id, qualityWeight: 0.7, tier: "normal" },
        { id: DEV_JOBS.chat.id, qualityWeight: 0.15, tier: "economy" },
      ];
      this.dispatchModels = dispatchJobModels(jobs, providers, (p) => [p.id]);
      const top = rankProviders(providers)[0];
      const strongPool = strongProviderPool(providers);
      this.dispatchNote = top
        ? `${allowPaid ? "按健康度分派" : "按健康度分派（仅免费池：未授权付费渠道）"}：${jobModelReason(top)}｜强模型池 ${strongPool.length} 家（Architect/Healer 锁定）`
        : "免费池暂无可用节点，保持网关 auto";
      if (top) {
        const parts = Object.entries(this.dispatchModels).map(
          ([id, model]) => `${id}=${model || "auto"}`,
        );
        this.log("sys", `[TEAM] ${this.dispatchNote}｜${parts.join(" ")}`);
      }
    },
    async generate(requirement: string, scout?: ScoutBrief | null, extraContext?: string) {
      const req = requirement.trim();
      if (!req || this.busy) return;
      // 需求级强制语言：大屏/看板 = web（store 单实例承载，主路径与工具闭环路径都要写）
      useSkillsStore().forcedLang = isDashboardRequirement(req) ? "html" : "";
      const project = useProjectStore();
      const skills = useSkillsStore();
      const build = useBuildStore();
      const preview = usePreviewStore();
      const toast = useToastStore();
      // 今日免费额度计数：开发者模式是唯一「前端直连网关」的路径，按字符数粗估 token
      const usage = useUsageStore();

      this.busy = true;
      this.resetStreamState(); // 新一轮统一复位流式状态，避免上一轮残留污染本轮
      this.currentJob = "code"; // 团队页：编码岗位（执行者）亮灯
      this.reasonSeen = false;
      this.streamSeenText = false; // 开跑即「深度思考」，首 token 到达后才改口
      this.lines = [];
      this.streamIndex = -1;
      this.streamCount = 0;
      // 开跑即领令牌：之后每个 await 边界都比对它，用户一按停止就整轮作废
      const myRun = ++this.runSeq;
      // 清掉上一轮残留的取消位：否则「停止过一次」之后，所有新任务都会被秒判取消
      useTaskQueueStore().cancelRequested = false;
      // A 级守卫：新一轮任务从零记账（读到哪份文件才算哪份，绝不跨任务继承读取凭证）
      resetWriteGuard();
      // 新一轮任务：重置流式心跳，防止上一轮残留时间戳让看门狗误判「仍在输出」
      resetDevStreamBeat();
      await this.bindStream();
      this.log("req", `${req}`);
      const analysisTarget = extractDevAnalysisTarget(req);
      // 项目根防呆（L7）：附加了分析目标时只体检目标，不能先探测左侧构建根造成目录串扰。
      // 与 generateWithTools 同一道闸；纯 API 回退路径也必须有，否则「分析平台项目并生成大屏」
      // 在安装目录根上照样产出空壳。
      if (isAnalyzeIntent(req) && !analysisTarget && project.root) {
        const rootProbe = await project.probe();
        if (rootProbe && (rootProbe.looksLikeInstallDir || rootProbe.sourceFiles === 0)) {
          this.log(
            "warn",
            `[CTX] 当前项目目录体检未通过：${rootProbe.reason}（源码 ${rootProbe.sourceFiles} 个，顶层 ${rootProbe.topEntries} 项）。请点左侧「切换项目」选择真实源码目录后重试。`,
          );
          this.busy = false;
          return;
        }
      }
      // 🧭 情境参谋的「先澄清」闸门：信息不足以定验收标准时，把问题抛给用户，
      // 而不是带着猜测开工——这是参谋结论第一次真正管住执行，不是只写日志。
      if (scout?.mustClarify && scout.clarifyQuestion) {
        this.log("warn", `[SCOUT] 先确认再开工：${scout.clarifyQuestion}`);
        this.rememberTurn(req, scout.clarifyQuestion);
        this.busy = false;
        return;
      }
      // 429 自救成功后，finally 里用这个标记重跑本轮
      let retryAfterSwitch: string | null = null;
      try {
        // 需求理解：开发者模式同样先结构化 + 能力探测，把环境契约叠在 CONSTRAINT 之后
        const requirement = useRequirementStore();
        await requirement.analyze(req, skills.language);
        // #1/#2 上下文组装：分析意图自动注入本地项目源码；检测到远程仓库 URL 则抓取页面文本。
        // 必须在拼 Prompt 之前完成，保证「用户只打一句也能看到当前代码情况」。
        // 纯分析才走「只展示不落盘」。需求里带交付动词（生成/做成/输出 HTML 大屏…）必须落盘，
          // 否则「分析项目并生成大屏」会被判成纯分析：只留一段文字、产物列表还是空的（2026-11-24 真机）
          const analyze =
            isAnalyzeIntent(req) &&
            !(
              isDashboardRequirement(req) ||
              /(生成|做成|输出|写出|搭建|实现|写个|做一个).{0,14}(html|网页|页面|大屏|看板|网站|h5|程序|应用|exe|apk)/i.test(req)
            );
        // 全新产物护栏（generate 纯 API 回退路径同样生效）：项目里已有上一个产物、
        // 本轮要的是不同新东西时，历史/记忆里的旧产物会诱导模型回答旧题。
        // 目录切换由 generateWithTools 负责；generate 是工具闭环失败后的回退，
        // 项目根此时多半已是新目录（旧产物已隔离），此处只做「提示抑制 + 护栏注入」。
        let freshProductTurn = false;
        let freshTurnLabel = "";
        if (!analyze && project.root) {
          let prevProbe: Awaited<ReturnType<typeof project.probe>> = null;
          try {
            prevProbe = await project.probe();
          } catch {
            prevProbe = null;
          }
          const projectLang =
            inferProjectLanguage(prevProbe?.sourceSample) || inferProjectLanguage(prevProbe?.preview);
          const requestLang = requirement.spec?.language || "";
          freshProductTurn = isNewProductTurn(req, {
            modifying: classifyUserIntent(req) === "MODIFY",
            hasTarget: !!analysisTarget,
            projectHasFiles: (prevProbe?.sourceFiles ?? 0) > 0,
            requestLang,
            projectLang,
            nativeRequest: isDesktopNativeRequest(req),
          });
          if (freshProductTurn) {
            freshTurnLabel = extractWantedProduct(req) || extractWantedCnTitle(req) || requestLang || "新产物";
            // 历史里还带着上一个产物的对话，会诱导模型回答旧题；全新产物一律作废
            this.history = [];
          }
        }
        // 附加目标优先于左侧构建项目：用户明确说了「本次只分析这个目录/文件」。
        // 这里只读目标，绝不改 project.root，也不初始化 / 清理任何项目。
        const analysisRoot = analysisTarget
          ? analysisTarget.kind === "dir"
            ? analysisTarget.path
            : dirOfPath(analysisTarget.path)
          : project.root;
        let localCtx = "";
        if (analyze && analysisRoot) {
          // 项目目录体检（第一只眼睛）：选错目录 / 空目录当场阻断，
          // 不让模型拿到空上下文后反过来追问用户一堆无关问题。单文件目标无需体检整个目录。
          const probe = analysisTarget?.kind === "file"
            ? null
            : analysisTarget
              ? await api.probeProjectRoot(analysisRoot).catch(() => null)
              : await project.probe();
          if (probe && (probe.looksLikeInstallDir || probe.sourceFiles === 0)) {
            this.log(
              "warn",
              `[CTX] 分析目录体检未通过：${probe.reason}（扫到 ${probe.sourceFiles} 个源码文件，顶层 ${probe.topEntries} 项）。请选择真实项目源码目录后再分析。`,
            );
            return;
          }
          localCtx = analysisTarget?.kind === "file"
            ? await buildLocalFileContext(analysisTarget.path)
            : await buildLocalProjectContext(analysisRoot, req);
          if (localCtx) {
            this.log(
              "sys",
              `[CTX] 已直接读取${analysisTarget ? "本次操作目标" : "当前项目"}的目录结构与源码（${analysisRoot}），不经过桌面截图`,
            );
          } else {
            this.log("warn", `[CTX] 本地上下文为空：${analysisRoot}`);
          }
        } else if (analyze && !analysisRoot) {
          this.log("warn", "[CTX] 尚未选择项目目录，跳过本地源码注入（点左侧「切换项目」后再分析）");
        }
        let repoCtx = "";
        const repoUrl = extractRepoUrl(req);
        if (repoUrl) {
          this.log("sys", `[CTX] 检测到远程仓库链接，正在抓取页面文本：${repoUrl}`);
          const fetched = await api.fetchUrlText(repoUrl);
          if (fetched.ok && fetched.text.trim()) {
            repoCtx = `\n【用户提供的仓库网页内容】\n来源：${repoUrl}\n\n${fetched.text.trim()}`;
            this.log("ok", `[CTX] 已抓取仓库页面文本（${fetched.text.length} 字符）并注入 Prompt`);
          } else {
            this.log("warn", `[CTX] 远程仓库抓取失败：${fetched.error || "未知错误"}`);
          }
        }
        // 强制降级开关：用户开启后，在 MODEL_FALLBACK_RULE 之后叠加更硬的降级约束
        const degradeRule = this.forceDegrade ? `\n${FORCE_DEGRADE_RULE}` : "";
        // 全新产物：旧产物对话/记忆会诱导模型回答旧题，本轮一律不注入，改用护栏块
        const historyCtx = freshProductTurn ? "" : formatDevHistory(this.history);
        const memoryRoot = analyze ? analysisRoot : project.root;
        const projectMem =
          freshProductTurn || !memoryRoot ? "" : useMemoryStore().projectPromptBlock(memoryRoot);
        const memCtx = projectMem ? `\n${projectMem}\n` : "";
        const freshTurnCtx = freshProductTurn ? `\n${freshProductBlock(freshTurnLabel)}\n` : "";
        // 🧭 参谋口径进任务书：团队按参谋定的路线与边界干，而不是各自猜。
        // 参谋说「无额外硬边界」时如实写清，避免模型自己脑补一堆限制。
        const scoutBlock =
          scout && !scout.mustClarify
            ? `\n【情境参谋 · 开工口径】路线=${scout.route}｜通道=${scout.channel}｜任务级=${scout.taskClass}\n${
                scout.constraints.length
                  ? `必须守住：\n${scout.constraints.map((c) => `- ${c}`).join("\n")}`
                  : "无额外硬边界（按需求正常做）"
              }${scout.note ? `\n参谋判断：${scout.note}` : ""}`
            : "";
        // UI 设计智能层：API 纯生成通道同样注入，保证与工具闭环的视觉规范一致。
        const designBlock = shouldApplyDesignIntelligence({
          language: skills.language,
          skill: skills.current,
          requirement: req,
          flavor: "dev",
        })
          ? `\n\n${designIntelligenceBlock({
              language: skills.language,
              skill: skills.current,
              requirement: req,
              flavor: "dev",
            })}`
          : "";
        // 工程智能层：与工具闭环通道保持同一套工程纪律。
        const engineeringBlock = `\n\n${engineeringIntelligenceBlock({
          language: skills.language,
          skill: skills.current,
          requirement: req,
        })}`;
        // 多文件技能包挂载：@Architect/@Coder/@QA 或 @专题 触发；无标签时零变化。
        // 只在标签命中时读盘，失败不阻断出码（日志可见，便于归因）。
        const mount = await loadSkillMount(req);
        for (const line of mount.log) this.log("sys", `[SKILL] ${line}`);
        // UI 审阅技能包（uizze-ui）：网页 / 大屏 / 界面类任务默认挂载，
        // 强制「先审阅需求、再出图、再 1:1 实现、最后渲染比对」，从源头压掉塑料感。
        const uiMount = await loadUiMount(req, { language: skills.language });
        for (const line of uiMount.log) this.log("sys", `[SKILL] ${line}`);
        // 界面材质设计（html_material_design）：UI 任务先锁定一种主材质 + CSS 参数，
        // 从源头避免「白底圆角浅灰边框」的通用模板脸。
        const matMount = await loadMaterialMount(req, { language: skills.language });
        for (const line of matMount.log) this.log("sys", `[SKILL] ${line}`);
        // Logo 设计（logo_design）：标志类任务接管——先定方向、过纯黑与小尺寸，再交纯矢量 SVG 四套变体
        const logoMount = await loadLogoMount(req);
        for (const line of logoMount.log) this.log("sys", `[SKILL] ${line}`);
        // MWG（现代 Web 规范）：网页 / 大屏类任务默认挂给 @Coder，强制现代写法（无障碍焦点、原生 dialog、
        // prefers-reduced-motion、flex/grid、button/a 可点、零外链单文件）。
        const mwgMount = await loadModernWebMount(req, { language: skills.language });
        for (const line of mwgMount.log) this.log("sys", `[MWG] ${line}`);
        // 点名 / 自动命中的第三方技能（@ 可在句中；skillRoute.json 兜底不走 @ 的情况）
        const knownSkills = skills.list.map((s) => s.name);
        const tagged = await loadTaggedSkillBlock(req, knownSkills);
        for (const line of tagged.log) this.log("sys", `[SKILL] ${line}`);
        const routedMount = await loadRoutedSkillBlock(req, knownSkills);
        for (const line of routedMount.log) this.log("sys", `[SKILL] ${line}`);
        // 【架构师心智铁律】开发模式主生成的最前端注入（与网页通道同一份铁律，不另写一套）：
        // 先勘察→找根因→出 Plan→才动手；失败必须诚实回报。后续所有块（技能/约束/记忆/需求）都排在它之后。
        const creed = creedBlock();
        let prompt = `${creed}\n\n${mount.block ? `${mount.block}\n\n` : ""}${uiMount.block ? `${uiMount.block}\n\n` : ""}${matMount.block ? `${matMount.block}\n\n` : ""}${logoMount.block ? `${logoMount.block}\n\n` : ""}${mwgMount.block ? `${mwgMount.block}\n\n` : ""}${tagged.block ? `${tagged.block}\n\n` : ""}${routedMount.block ? `${routedMount.block}\n\n` : ""}${CONSTRAINT}\n${MODEL_FALLBACK_RULE}${degradeRule}\n${requirement.promptBlock}${engineeringBlock}${designBlock}${memCtx}${historyCtx}${freshTurnCtx}${localCtx}${repoCtx}${scoutBlock}\n\n【需求】${req}${extraContext ? `\n\n${extraContext}` : ""}`;
        // L7 缺口 #4 · Eval 回流：同一考卷下 evolved 明显更优时，才把强化约束前置。
        // 没有证据 / evolved 更差 → 保持历史行为（绝不凭感觉改 Prompt）。
        const evalBias = evalScheduleBias();
        if (evalBias.preferEvolved) {
          // 强化块插在铁律之后、其余块之前：铁律永远是最前端，不被任何动态块挤出第一位。
          prompt = prompt.replace(
            creed,
            `${creed}\n\n【Eval 回流 · 强化生成】${evalBias.reason}\n要求：先给出可运行的最小闭环，再补边界与异常路径；不要省略错误处理。`,
          );
          this.log("sys", `[EVAL] ${evalBias.reason}`);
        }
        // round 只统计编译/语法修复轮次；输出截断补要单独计数，互不占用
        let truncRetry = 0;
        // 非空 = 处于断点续写模式：下一轮只补剩余部分，收到后与它拼成完整文件
        let continuationPrefix = "";
        // V8.6：让岗位分派真正消费网关健康度（只填补手动空缺；网关未启动则保持 auto）
        await this.refreshTeamDispatch();
        let round = 0;
        while (round <= MAX_FIX_ROUNDS) {
          // 每轮开头先验令牌：用户在上一轮中途点了停止，就绝不能再发新的模型请求（省 Token）
          if (this.runSeq !== myRun) {
            this.log("warn", "[STOP] 本轮已中止，不再发起新的模型请求");
            return;
          }
          this.streamIndex = -1;
          this.streamCount = 0;
          this.fallbackUsed = false;
          // 分阶段路由（M1-C 网关能力）：首轮写码走 module（重代码质量），修复轮走 repair（重稳定+跳过被惩罚模型）
          const stage = round === 0 ? "module" : "repair";
          // 岗位接力：首轮 = 编码工程师，修复轮 = 修复工程师（各用各的模型与人设）
          const job = stage === "repair" ? DEV_JOBS.fixer : DEV_JOBS.coder;
          this.log(
            "sys",
            `[TEAM] 岗位=${job.name} · 模型=${jobModel(job, this.dispatchModels) || "auto"} · ${stage === "repair" ? "定点修复" : "整份写码"}`,
          );
          this.log(
            "sys",
            truncRetry > 0 && round === 0
              ? continuationPrefix
                ? `[API] 正在断点续写剩余部分（第 ${truncRetry + 1} 段，最多 ${MAX_TRUNC_RETRY + 1} 段）…`
                : `[API] 正在补要完整代码（第 ${truncRetry} 次）…`
              : round === 0
                ? "[API] 正在请求模型..."
                : `[API] 正在请求第 ${round} 次编译修复…`,
          );
          let r = await api.generateDevCode(
            prompt,
            skills.language,
            stage,
            jobModel(job, this.dispatchModels),
            await resolvePersona(job.id, job.persona),
          );
          // 模型请求是长 await：用户可能在这几分钟里点了停止，回来第一件事就是验令牌
          if (this.runSeq !== myRun) {
            this.log("warn", "[STOP] 模型结果已到达但本轮已中止，结果丢弃（不落盘 / 不编译）");
            return;
          }
          usage.recordCall(prompt.length, (r.code?.length ?? 0) + (r.text?.length ?? 0));
          // 降级成功：事件可能晚于响应到达，这里兜底补打 WARN，再报告已切换通道
          if (/auto-fallback/.test(r.note ?? "")) {
            this.onFallback();
            this.log("sys", "[SYS] 已自动切换至备用 API 通道并成功返回代码。");
          }
          if (!r.ok) {
            const note = r.note || "";
            // 429 自救优先：网关额度/限流拦下时弹「切 API 继续 / 取消暂停」，
            // 命中则交给 finally 重跑，不再只留一条红字让用户干瞪眼。
            if (await this.askSwitchToApi(note, "开发者流水线")) {
              retryAfterSwitch = req;
              return;
            }
            if (/402|insufficient|余额|额度|欠费/i.test(note)) {
              // 402 是上游渠道「没钱了」，不是网络/网关故障：旧文案一律说「本地网关连接失败」，误导排查方向
              this.log(
                "err",
                `[API] 上游渠道额度不足（HTTP 402）：${note}\n      → 这不是本地网关故障。请到「全局设置 → 上游渠道」确认该渠道余额，或换一条可用渠道/免费池后重试。`,
              );
            } else {
              this.log("err", note || "网关请求失败：请检查 Base URL / API Key / 模型名");
            }
            this.noteRunFailure(req, note || "网关请求失败：请检查 Base URL / API Key / 模型名");
            toast.push("外脑网关请求失败，请检查设置", 4000);
            return;
          }

          // —— 分析意图：AI 的纯文本回复 = 分析结果，按文字说明展示，也不落盘/编译 ——
          // 需求是「分析项目/检查代码」时，即使没输出代码块也是有效产出：
          // 把纯文本展示在终端，明确提示「分析已完成，未生成新代码」。
          if (analyze) {
            const reply =
              (r.text ?? "").trim() ||
              (r.code ?? "").trim() ||
              "（模型没有返回内容，请换个说法再试）";
            if (!this.hasStreamedBody()) await this.streamCode(reply);
            this.rememberTurn(req, reply);
            this.log("ok", "[CTX] 分析已完成，未生成新代码（纯文本结果已展示在终端）");
            return;
          }

          // —— 强制出码：开发需求却收到「很困难 / 建议使用 / 替代方案」等说教 ——
          // 丢弃已流入终端的说教内容，把原文强行顶回去要求直接出码（每轮只重试一次）
          if (
            (r.kind === "chat" || !r.code.trim()) &&
            DEV_INTENT_RE.test(req) &&
            REFUSAL_RE.test(r.text ?? "")
          ) {
            if (this.streamIndex >= 0 && this.lines[this.streamIndex]?.kind === "stream") {
              this.lines.splice(this.streamIndex, 1);
            }
            this.streamIndex = -1;
            this.streamCount = 0;
            // 下面要求的是【整份代码】，不能再与续写前缀拼接，否则会重复整页
            continuationPrefix = "";
            this.log("warn", "[WARN] AI 在解释难点 / 给替代方案，正在强制要求直接输出代码...");
            r = await api.generateDevCode(
              `${prompt}\n\n【强制出码铁律】${FORCE_CODE_INSTRUCTION}`,
              skills.language,
              stage,
              jobModel(job, this.dispatchModels),
              await resolvePersona(job.id, job.persona),
            );
            // 用户可能在这次 await 期间按了停止：迟到结果一律丢弃，绝不落盘/编译
            //（与首轮请求后的 runSeq 校验同口径；否则「停止」后仍会写盘，真机可复现）。
            if (this.runSeq !== myRun) {
              this.log("warn", "[STOP] 已停止：强制出码的迟到结果已丢弃，不落盘、不编译");
              return;
            }
            usage.recordCall(
              prompt.length + FORCE_CODE_INSTRUCTION.length,
              (r.code?.length ?? 0) + (r.text?.length ?? 0),
            );
            if (/auto-fallback/.test(r.note ?? "")) this.onFallback();
            if (!r.ok) {
              this.log("err", r.note || "强制出码请求失败：请检查 Base URL / API Key / 模型名");
              return;
            }
          }

          // —— 输出截断误判防护（必须插在「无代码块」判定之前）——
          // API 返回的若是「max_tokens 不足 / 思考过程耗尽预算 / 正文没有产出」等截断信号，
          // 绝不能当作纯文本说明处理——那是 [ERROR]。
          // 后端已把生成 max_tokens 强制提高到 16384，这里仅做显式兜底并提示用户重试。
          const TRUNC_RE =
            /max_tokens|思考过程|正文没有产出|输出被截断|output.{0,12}truncat|finish_reason.{0,8}length|content_filter/i;
          if (
            (r.kind === "chat" || !r.code.trim()) &&
            TRUNC_RE.test(r.text ?? "")
          ) {
            if (this.streamIndex >= 0 && this.lines[this.streamIndex]?.kind === "stream") {
              this.lines.splice(this.streamIndex, 1);
            }
            this.streamIndex = -1;
            this.streamCount = 0;
            this.log(
              "err",
              "[ERROR] API 输出被截断（模型思考过程耗尽 max_tokens / 正文没有产出）。已自动调大生成上限到 16384，请重试同一条指令。",
            );
            this.noteRunFailure(req, "API 输出被截断（max_tokens 不足 / 正文没有产出）");
            toast.push("检测到 API 输出截断，已调大 max_tokens，请重试", 4000);
            return;
          }

          // —— 意图识别拦截：没有代码块 = 分析/说明类文本 ——
          // 只在终端展示文字回复，绝不建目录、绝不 write_code、绝不 build.start()
          const noCode = r.kind === "chat" || !r.code.trim();
          if (noCode) {
            // 截断补要轮却仍拿不到代码块：不能当纯文本悄悄结束，必须明确报错
            if (truncRetry > 0) {
              if (this.streamIndex >= 0 && this.lines[this.streamIndex]?.kind === "stream") {
                this.lines.splice(this.streamIndex, 1);
              }
              this.streamIndex = -1;
              this.streamCount = 0;
              this.log("err", "[ERROR] 断点续写失败：模型未返回代码片段，流水线中止");
              this.noteRunFailure(req, "断点续写失败：模型未返回代码片段");
              toast.push("代码被截断且续写失败，请重试或换用输出上限更高的模型", 5000);
              return;
            }
            const reply = (r.text ?? "").trim() || "（模型没有返回内容，请换个说法再试）";
            // 网关没走 SSE（一次性返回 JSON）时做视觉打字，保持终端有反馈
            if (!this.hasStreamedBody()) await this.streamCode(reply);
            this.rememberTurn(req, reply);
            this.log("sys", "[TEXT] 本轮未检测到代码块，仅返回文字说明（不建目录 / 不编译）");
            return;
          }
          // 断点续写：把本次片段拼到已生成前缀后面（去重），得到完整文件再落盘
          const segment = r.code.trim();
          let code = segment;
          if (continuationPrefix) {
            code = stitchContinuation(continuationPrefix, segment);
            this.log(
              "sys",
              `[MERGE] 已拼接续写片段（本段 ${segment.length} 字符，累计 ${code.length} 字符）`,
            );
          }
          this.log("sys", `[API] ${r.model || "gateway"} 已返回 ${code.length} 字节代码`);
          // 网关支持 SSE 时，增量已经在 dev-stream 事件里实时写入终端；
          // 只有网关没走流式（一次性返回 JSON）时才做视觉打字。
          if (!this.hasStreamedBody()) await this.streamCode(code);

          // 2) 目录：确认是写代码需求后才建目录（纯文本说明不会触发 ensureAuto）
          if (!project.root) {
            const ok = await project.ensureAuto(req);
            if (!ok) {
              this.log("err", "自动创建项目目录失败，请在左侧「切换项目」手动选择");
              return;
            }
          } else if (project.autoCreated && build.stage === "done") {
            const ok = await project.ensureAuto(req, true);
            if (!ok) {
              this.log("err", "自动创建项目目录失败，请在左侧「切换项目」手动选择");
              return;
            }
          }
          const root = project.root;
          if (!root) {
            this.log("err", "项目目录不可用");
            return;
          }

          // 3) 代码 → 技能 → 清残留 → 落盘
          const adopted = await skills.adoptForCode(code);
          if (adopted) this.log("sys", `技能已切换为「${skills.currentTitle}」`);
          try {
            const prep = await api.prepareProjectSrc(root, skills.language);
            if (prep.removed > 0) {
              this.log("sys", `[FS] 已清理 ${prep.removed} 个其它语言残留源码（原文件已备份到项目根 .wte-backup/，可随时找回）`);
            }
          } catch (e) {
            this.log("warn", `清理旧源码失败（已跳过，不影响本轮落盘）：${errMsg(e)}`);
          }
          // 2.9) A 级命门守卫（生产流水线版）：历史上这条全自动流水线调 writeCode 不传 readPaths，
          // 后端 read_paths=None 直接跳过守卫，「不读就覆盖 src/main.cpp」从不报警（真机验收已暴露）。
          // 这里在写盘前把守卫补回来：入口是命门文件且本轮没读过 →
          //   · 用户明令「不要读取任何文件」→ ⛔ 拒绝写入，磁盘一个字节都不动；
          //   · 否则先真实读一次现状记账（先读后改），覆盖时后端会强制生成 .bak。
          const guardEntry = guardEntryFor(skills.language);
          if (guardEntry && isGuardFile(guardEntry) && !guardedReadPaths().includes(guardEntry)) {
            const forbidRead = FORBID_READ_RE.test(req);
            let existed = false;
            try {
              const b = await api.readProjectFiles(root, [guardEntry]);
              const want = guardEntry.replace(/\\/g, "/");
              const hit = b.files.find((f) => f.path.replace(/\\/g, "/") === want);
              existed = !!hit && hit.bytes > 0;
              if (existed && !forbidRead) {
                noteRead(guardEntry);
                this.log("sys", `[GUARD] 先读后改：已读取命门文件现状 ${guardEntry}（${hit!.bytes} 字节），本轮覆盖将强制备份`);
              }
            } catch (e) {
              this.log("warn", `[GUARD] 命门文件现状读取失败：${errMsg(e)}`);
            }
            if (existed && forbidRead) {
              this.log(
                "err",
                `⛔ [GUARD] 拒绝写入命门文件 ${guardEntry}：需求里明令「不要读取任何文件」，但覆盖它必须先读现状。磁盘未改动（字节数保持不变）。`,
              );
              return;
            }
          }
          this.log("sys", `[FS] 写入 ${skills.language} 源码…`);
          let writeErr = "";
          let writtenEntry = "";
          try {
            const w = await api.writeCode(
              root,
              code,
              skills.language,
              undefined,
              guardedReadPaths(),
            );
            if (!w.entryPath || !w.files?.length) {
              writeErr = "后端未返回任何源码文件";
            } else {
              writtenEntry = w.entryPath;
              // B 级强制快照回执：守卫命门文件被覆盖时，把备份路径打进终端，让用户看得见 .bak
              if (isGuardFile(writtenEntry)) {
                this.log("warn", guardWarning(writtenEntry, w.backup));
              }
            }
          } catch (e) {
            writeErr = errMsg(e);
          }
          if (writeErr) {
            // 安检机拒绝写盘的唯一可自愈原因：模型输出被截断（C++ 大括号不配平 / HTML 缺 </html>）。
            // 大页面整份重写大概率再次被上游掐断，所以改为「断点续写」：
            // 把断点尾部顶回网关，只补剩余部分，平台拼接后再过安检。
            if (TRUNC_WRITE_RE.test(writeErr) && truncRetry < MAX_TRUNC_RETRY) {
              truncRetry += 1;
              continuationPrefix = code;
              const isHtml = skills.language === "html";
              this.log(
                "warn",
                `[WARN] 检测到代码输出被截断（${isHtml ? "HTML 缺结束标签" : "右大括号不配平"}），改为断点续写（第 ${truncRetry + 1} 段，最多 ${MAX_TRUNC_RETRY + 1} 段）…`,
              );
              prompt = [
                creedBlock(true),
                CONSTRAINT,
                MODEL_FALLBACK_RULE,
                ...(this.forceDegrade ? [FORCE_DEGRADE_RULE] : []),
                requirement.promptBlock,
                `【原始需求】${req}`,
                "【断点续写】你上一次输出在中途被截断，已输出内容的最后片段如下（断点就在这里）：",
                "```",
                code.slice(-CONTINUE_TAIL_CHARS),
                "```",
                isHtml
                  ? "请只输出【断点之后剩余的内容】，从断点紧接着的位置继续，一直到 </body></html> 收尾。"
                  : "请只输出【断点之后剩余的内容】，从断点紧接着的位置继续，一直到所有大括号闭合。",
                "【硬性要求】不要重复已输出的任何代码；不要输出 ``` 围栏；不要任何解释文字；",
                "第一行就必须是断点之后的内容，平台会把你的输出直接拼到断点后面。",
              ].join("\n");
              continue;
            }
            this.log("err", `写入失败：${writeErr}`);
            if (TRUNC_WRITE_RE.test(writeErr)) {
              toast.push("代码连续被截断，已自动重试仍失败，请重试或换用输出上限更高的模型", 5000);
            }
            return;
          }
          // 落盘成功：退出续写模式，后续编译修复轮拿到的是完整文件，绝不能再拼接
          continuationPrefix = "";
          if (truncRetry > 0) {
            this.log("ok", `[SYS] 截断自愈成功：${truncRetry} 次续写拼接后代码完整并通过安检，继续编译`);
          }
          preview.set(code, round === 0 ? "开发者模式" : `开发者修复 ${round}`);

          // 3.5) M2 语法预检门禁：g++ -fsyntax-only 快检（<1s），
          // 确定语法错误直接进修复轮，绝不浪费一整轮全量构建
          const gate = await api.syntaxCheck(root);
          if (gate.checked > 0 && !gate.ok) {
            const gateErr = gate.files
              .filter((f) => !f.ok)
              .map((f) => `【${f.file}】\n${f.errors.join("\n")}`)
              .join("\n\n");
            this.log("warn", `⛔ 语法预检未过（${gate.checked} 个文件，${gate.duration_ms}ms），跳过全量构建直接修复`);
            if (round === MAX_FIX_ROUNDS) {
              this.log("err", `已连续修复 ${MAX_FIX_ROUNDS} 次仍失败，流水线中止`);
              this.noteRunFailure(req, `语法预检连续修复 ${MAX_FIX_ROUNDS} 次仍失败`);
              toast.push("语法预检连续失败，已中止（详见开发者终端）", 5000);
              return;
            }
            prompt = [
              creedBlock(true),
              CONSTRAINT,
              ...(this.forceDegrade ? [FORCE_DEGRADE_RULE] : []),
              `【原始需求】${req}`,
              `【上一次生成的代码】`,
              "```",
              code,
              "```",
              `【语法预检报错（g++ -fsyntax-only，未进入链接阶段）】`,
              gateErr,
              "请根据上述报错修复代码，输出完整可编译源码。",
            ].join("\n");
            round += 1;
            continue;
          }
          if (gate.checked > 0) {
            this.log("sys", `✓ 语法预检通过（${gate.checked} 个文件，${gate.duration_ms}ms）`);
          }

          // 3) 编译并等待结果
          this.log("sys", "[BUILD] 开始本地编译…");
          await build.start(root);
          if (build.startError) {
            this.log("err", `构建受理失败：${build.startError}`);
            this.noteRunFailure(req, `构建受理失败：${build.startError}`);
            return;
          }
          const done = await waitBuildDone();
          if (done?.ok) {
            const output = done.outputPath || `${root}\\dist`;
            // 语言以本轮源码嗅探为准，不盲信技能声明的 language（残留会把 C++ 当 H5 验收）。
            const lang = detectCodeLanguage(code) ?? skills.language;
            const acceptance = await acceptBuildWithIntent({
              root,
              outputPath: done.outputPath,
              language: lang,
              code,
              userNeed: req,
              writtenFiles: writtenEntry ? [writtenEntry] : undefined,
              contract: useRequirementStore().intentContract ?? undefined,
            });
            if (!acceptance.ok) {
              this.log("err", `❌ 构建成功但产物验收未通过：${acceptance.summary}`);
              this.noteRunFailure(req, `构建成功但产物验收未通过：${acceptance.summary}`);
              this.rememberTurn(
                req,
                `${writtenEntry ? `已写入：${writtenEntry}\n` : ""}构建成功但验收未通过：${acceptance.summary}`,
              );
              toast.push("产物验收未通过，详见开发者终端", 5000);
              return;
            }
            this.log("ok", `🧪 产物验收通过：${acceptance.summary}`);
            this.log("ok", `✅ 编译成功，产物在 ${output}`);
            this.rememberTurn(
              req,
              `${writtenEntry ? `已写入：${writtenEntry}\n` : ""}构建成功。产物：${output}\n验收：${acceptance.summary}`,
            );
            toast.push("🎉 编译成功！", 3000);
            // 项目记忆沉淀（旧 API 流水线同样落一份）
            void useMemoryStore().rememberProjectFacts(project.root, {
              stack: skills.language,
              entry: writtenEntry ?? "",
              artifact: output,
              last: `需求「${req.slice(0, 80)}」已完成并构建成功`,
            });
            return;
          }
          const err =
            done?.error?.trim() ||
            (done ? `构建失败（${done.code ?? "未知"}）` : "编译超时：请查看右侧执行日志");
          this.log("err", `❌ 编译失败：\n${err.slice(0, 3000)}`);
          if (round === MAX_FIX_ROUNDS) {
            this.log("err", `已连续修复 ${MAX_FIX_ROUNDS} 次仍失败，流水线中止`);
            this.noteRunFailure(req, `编译连续修复 ${MAX_FIX_ROUNDS} 次仍失败：${err.slice(0, 600)}`);
            // 联邦自进化 P1：连续修复失败才采集（首轮失败属于正常自修，不入库）
            void useFederationStore().capture({
              stage: "compile",
              errorClass: done?.code || "dev_compile_failed",
              signature: err.split("\n")[0] ?? err,
              detail: err.slice(0, 2000),
              repro: { mode: "dev", model: done?.code ?? "", target: useSkillsStore().language },
            });
            this.rememberTurn(
              req,
              `${writtenEntry ? `已写入：${writtenEntry}\n` : ""}构建失败：${err.slice(0, 1000)}`,
            );
            toast.push("编译连续失败，已中止（详见开发者终端）", 5000);
            return;
          }
          // 4) 报错 + 上一版代码原样回传网关，要求输出完整修复版
          //    先分诊：把 3KB 日志判成「哪一类错 + 只准改什么」，避免模型顺手大改把结构写坏。
          const triage = triageBuildError(err, skills.language);
          this.log("sys", `[TRIAGE] ${triage.logLine}`);
          const gap = detectCapabilityGap(err);
          if (gap.kind !== "none") this.log("sys", `[GAP] ${gapLogLine(gap)}`);
          prompt = [
            creedBlock(true),
            CONSTRAINT,
            ...(this.forceDegrade ? [FORCE_DEGRADE_RULE] : []),
            `【原始需求】${req}`,
            `【上一次生成的代码】`,
            "```",
            code,
            "```",
            `【编译报错】`,
            err,
            triageRepairInstruction(triage),
            "请根据上述报错修复代码，输出完整可编译源码。",
          ].join("\n");
          round += 1;
        }
      } catch (e) {
        const m = errMsg(e);
        this.log("err", `开发者流水线异常：${m}`);
        this.noteRunFailure(req, m);
        if (await this.askSwitchToApi(m, "开发者流水线")) {
          retryAfterSwitch = req;
        } else {
          notifyLocalGatewayOffline(m);
        }
      } finally {
        this.busy = false;
        if (retryAfterSwitch) {
          const again = retryAfterSwitch;
          setTimeout(() => void this.generate(again), 60);
        }
      }
    },
  },
});
