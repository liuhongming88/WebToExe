// 总控调度 Agent（Orchestrator）：所有任务需求的唯一入口。
//
// 组织架构（总控 = CEO，其余 Agent 都是它的员工）：
//   requirement  → 需求分析师：能力探测 / 三态决策 / 反问契约
//   skills       → 技术栈主管：挂载技能（自动识别 / 手动锁定）
//   dep_fetch    → 后勤部：第三方库部署与环境检查
//   agent        → 项目经理：拼 Prompt、抓代码、编译、回传报错（真正干活的）
//   guardian     → 风控：超时 / 连续报错熔断，上报总控仲裁
//   healer       → 运维：自举修复（由总控授权后才动工）
//   memory       → 档案管理员：长期记忆的沉淀与唤醒
//
// 骨架原则：只做「分类 + 派发 + 仲裁 + 状态广播」，不复制既有逻辑，
// 因此不会破坏现有 210 个全绿测试。v5.1.0 首发版本保持原行为。
import { defineStore } from "pinia";
import { api, errMsg } from "../api/invoke";
import { useLogStore } from "./log";
import type { BrainActionHint } from "../utils/intentClassifier";
import {
  classifyExecutionMode,
  classifyUserIntent,
  detectUnsupportedLanguage,
  isPureChatTurn,
  useRequirementStore,
  type UserIntent,
} from "./requirement";
import { initialPlan as buildInitialPlan } from "./planEvolution";
import { useProjectStore } from "./project";
import { useChatStore } from "./chat";
// L7 P3：断点续跑 / 目标变更溯源 / 领域泛化
import { useRunStateStore } from "./runState";
import { currentGoal } from "../utils/goalSpec";
import { voice } from "../utils/voiceKernel";
import { traceCall } from "../utils/trace";
import {
  detectDomain,
  domainPlanSeed,
  domainProfile,
  type DomainTag,
} from "../utils/domainProfile";
// L7 缺口 #4：版本变更自动跑 Eval（结果写回调度策略）
import { maybeAutoEval } from "../utils/evalPolicy";
import type { IntentTaskDraft } from "../utils/intentUnderstanding";
import {
  cloneTaskRun,
  createTaskRun,
  recoverInterruptedRun,
  validateTaskGraph,
  type TaskRun,
} from "./taskGraph";
import {
  runSerialScheduler,
  type TaskVerificationContext,
  type TaskVerificationResult,
} from "./scheduler";
import { useTaskQueueStore } from "./taskQueue";
import { planStructuredTaskAssignments, useEmployeeStore } from "./employee";
import { dirOfPath, extractDevAnalysisTarget, inferProjectLanguage, isDesktopNativeRequest, isNewProductTurn } from "./devmodePure";
import { stripTargetBlock, targetBlockOf } from "../utils/targetBlock";
// #7 子代理资源级权限：递归护栏（@员工 / @专家 嵌套派发深度 fail-closed）
import { enforceDispatchDepth } from "../utils/subagentGuard";

const TASK_RUN_BLACKBOARD_KEY = "__taskRun";

function normalizedArtifactPath(path: string): string {
  const clean = path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  return /^[^/\\]*index\.html?$/i.test(clean) ? "src/index.html" : clean;
}

/**
 * 代码图谱（内置 MCP 预设）意图：命中即由平台自己接入并执行，不进写盘编译、不交网页 AI。
 * H2 收窄：旧版 `分析这个项目里.*(依赖|箭|关系)` 过宽，会把「分析这个项目里的依赖关系
 * 怎么升级」这类**普通分析**误吞进 MCP lane（连带跳过澄清 + 90s 吞输入）。
 * 现只认两类强信号：① 显式工具/产品名 ② 明确带「图/网」的结构关系词；
 * 泛泛的“分析项目结构 / 依赖关系”不再短路，交回正常意图路由（ANALYZE，不写盘）。
 */
export const MCP_INTENT_RE =
  /(codegraph|graphify|代码图谱|知识图谱|调用关系|核心依赖|关系网|依赖图|调用图|关系图|依赖关系.{0,8}(图谱|关系图|调用图|依赖图))/i;

/** 三模式共享的意图文案（总控日志 / 徽标统一口径） */
const INTENT_LABEL: Record<UserIntent, string> = {
  CHAT: "闲聊 / 讨论（不写盘、不编译）",
  ANALYZE: "分析（真实工具读取证据，不写盘、不编造结论）",
  CREATE: "创建（生成完整源码并构建）",
  MODIFY: "修改（保留现有源码，最小补丁）",
  BUILD: "构建（已有项目直接编译）",
};

/** 模型副脑的 IntentAction → 总控 UserIntent（中枢大脑以模型为准时的映射）。 */
function intentActionToUserIntent(action?: string): UserIntent | null {
  switch (action) {
    case "create": return "CREATE";
    case "modify": return "MODIFY";
    case "build": return "BUILD";
    case "analyze": return "ANALYZE";
    case "chat":
    case "question":
    case "lookup":
      return "CHAT";
    default:
      return null;
  }
}

/** 纯聊天回合的系统约束：只对话，绝不输出代码块或触发工具链 */
const CHAT_TURN_SYSTEM = [
  "【对话】用户这一轮没有要求执行开发任务，正常对话即可。",
  "风格：简体中文，直接给结论，像同事说话；一句话能说完就一句。",
  "禁止：复述用户原话、列「1./2.」问题清单、说明自己处于什么模式、输出 ``` 代码围栏、声称已写文件或已编译。",
  "只有确实缺一个无法自行判断的关键信息时才追问，最多一句；其余情况直接回答。",
].join("\n");

/** 后台任务竞态令牌（F1/F4）：每次真正占有流水线的 dispatchInner 自增。非 wait 路径的
 *  完成回调据此判断是否已被新一轮任务取代——取代则不再回写 phase/检查点/running，
 *  否则旧任务的迟到结果会把新任务的相位误标（检查点落盘残留「未完成可续跑」）。 */
let orchTaskSeq = 0;

/** 模块级派发深度计数（#7 递归护栏）：@员工 / @专家 嵌套派发每进一层 +1。
 *  不是并发信号量（那是 dispatching/running 的职责），只防「递归失控」：
 *  子代理在循环里反复 @自己 / @上级 时，深度会无限加深。 */
let dispatchDepth = 0;

/** 总控状态机（徽标文案一一对应） */
export type OrchestratorPhase =
  | "idle" // 待命
  | "analyzing" // 需求分析中
  | "deploying" // 环境部署中
  | "generating" // 代码生成中
  | "repairing" // 修复重试中
  | "done" // 已完成
  | "aborted"; // 已中止

/** 总控对需求的三种判定（所有需求一律进入开发流水线） */
export type TaskKind = "code" | "ui" | "heavy";

const KIND_LABEL: Record<TaskKind, string> = {
  code: "普通代码",
  ui: "带 UI 的代码",
  heavy: "超纲需求",
};

const HEAVY_RE =
  /(wasapi|mmdeviceapi|audioclient|音频捕获|音频采集|声卡|录音|麦克风|whisper|opencv|ffmpeg|语音识别|语音转写|模型文件|ggml|onnx|safetensors)/i;
const UI_RE =
  /(界面|窗口|按钮|页面|布局|样式|gui|html|css|vue|react|小程序|游戏|动画|圆角|主题|配色|h5|大屏|看板|仪表盘|图表|可视化|dashboard|ui)/i;

/** 网络 / 超时 / 网关类中止原因：属于外部瞬态，绝不是代码受损，禁止触发自愈改码 */
const NETWORK_REASON_RE =
  /超时|timeout|timed out|未响应|网络|连接失败|断流|网关|gateway|8787|ETIMEDOUT|ECONN|408|504/i;

/** 判定中止原因是否属于「网络 / 超时」类瞬态（供仲裁与单测复用） */
export function isNetworkReason(reason: string): boolean {
  return NETWORK_REASON_RE.test(reason);
}

/** 从需求原文提取「核心词」供社区模板检索：去掉「帮我写个 / 做一个」等动词前缀与句尾标点 */
export function extractEnhanceKeyword(text: string): string {
  return text
    .replace(
      /^(请|麻烦|帮我|给我|我要|我想要|来|做|写|画|搞|弄|生成|创建|开发|制作)(一个|个|一下)?/,
      "",
    )
    .replace(/[？?。！!，,、\s]+$/g, "")
    .trim();
}

/** 断点续跑口令：允许「我想/请/帮我/麻烦/你」前缀（口语自然语序），但仍需强特征词
 *  （继续上次/恢复任务/断点续跑/接着上次/resume），避免把「继续写代码 / 继续开发」误判为恢复。 */
const RESUME_RE = /(?:^(?:我|请|帮我|麻烦你|麻烦|你)\s*)?(继续上次任务|继续上次|恢复任务|断点续跑|接着上次|\bresume\b)/i;

/** 总控的最高优先级判定：超纲 → UI → 普通代码（命中越靠前优先级越高） */
export function classifyTask(text: string): TaskKind {
  const t = text.trim();
  if (HEAVY_RE.test(t)) return "heavy";
  if (UI_RE.test(t)) return "ui";
  return "code";
}

export const useOrchestratorStore = defineStore("orchestrator", {
  state: () => ({
    phase: "idle" as OrchestratorPhase,
    taskKind: "code" as TaskKind,
    /** 三模式统一意图判定结果（总控是唯一入口，各模式共享同一结论） */
    intent: "CHAT" as UserIntent,
    lastPrompt: "",
    /** dispatch 是否正在执行（只覆盖「拆解 + 派发」这一段） */
    running: false,
    /**
     * dispatch 闸门占位：从进入 dispatch 到 running=true 之间隔着副脑路由（≤3s）
     * 与提示词增强（真实 LLM）等 await，光靠 running 挡不住双击/双端并发。
     * 这里同步抢占，finally 释放——不承担「本轮是否在跑」的语义（那是 running）。
     */
    dispatching: false,
    /** 本轮是否已经降级重试过（仲裁用，当前骨架保持 false） */
    degraded: false,
    /** 最近一次仲裁结论，便于 UI / 日志追溯 */
    lastDecision: "" as "" | "abort" | "retry",
    /**
     * 最近一次 dispatch 拒绝的真实原因。boolean 返回值语义过载（忙 / 中止 / 不支持 / 没接管
     * 全都返回 false），调用方无法区分「该补发」与「绝不能补发」。
     * 「忙」时补发 = 同一句话在网页里出现两轮（真机 12-06 00:21 复现）。
     */
    dispatchReject: "" as "" | "no-text" | "busy" | "unsupported" | "retrying" | "not-started",
    /** L7 当前任务的检查点 id（空 = 尚未建立） */
    runTaskId: "",
    /** L7 当前领域：code / novel / video / doc */
    domain: "code" as DomainTag,
    /** 当前结构化任务图；只含紧凑步骤结果，不含聊天 transcript。 */
    activeRun: null as TaskRun | null,
  }),
  getters: {
    /** 顶部徽标：👑 + 当前角色文案 */
    badge: (s): { text: string; level: "idle" | "busy" | "ok" | "err" } => {
      switch (s.phase) {
        case "analyzing":
          return { text: "需求分析中", level: "busy" };
        case "deploying":
          return { text: "环境部署中", level: "busy" };
        case "generating":
          return { text: "代码生成中", level: "busy" };
        case "repairing":
          return { text: "修复重试中", level: "busy" };
        case "done":
          return { text: "已完成", level: "ok" };
        case "aborted":
          return { text: "已中止", level: "err" };
        default:
          return { text: "待命", level: "idle" };
      }
    },
    /** 是否处于后台干活状态（给需要脉冲动画的 UI 用） */
    busy: (s): boolean =>
      s.phase === "analyzing" ||
      s.phase === "deploying" ||
      s.phase === "generating" ||
      s.phase === "repairing",
  },
  actions: {
    /** 是否为「断点续跑」口令（光说“继续”只在当前任务确实暂停时生效） */
    isResumeCommand(text: string): boolean {
      const t = text.trim();
      if (RESUME_RE.test(t)) return true;
      if (t === "继续") {
        try {
          return !!useRunStateStore().current?.isPaused;
        } catch {
          return false;
        }
      }
      return false;
    },

    /**
     * 同步检查点：新需求建任务，需求变化则追加目标版本 + 标记旧步骤失效。
     * 任何失败都只记日志，绝不阻断真实任务。
     */
    async syncCheckpoint(text: string): Promise<void> {
      try {
        const rs = useRunStateStore();
        const trimmed = text.trim();
        const domain = detectDomain(trimmed);
        this.domain = domain;

        if (!rs.current) {
          const created = rs.create(trimmed, domain);
          this.runTaskId = created.taskId;
          const goal = currentGoal(created);
          useLogStore().push(
            "ORCHESTRATOR",
            `🧭 检查点已建立：任务 ${this.runTaskId.slice(0, 8)} · 领域 ${domainProfile(domain).displayName} · 子目标 ${goal?.parsedSubgoals.length ?? 0} 条 / 量化验收 ${goal?.quantAcceptance.length ?? 0} 条`,
            "info",
          );
          if (goal?.ambiguityMarks.length) {
            useLogStore().push(
              "ORCHESTRATOR",
              `⚠️ 目标歧义 ${goal.ambiguityMarks.length} 处：${goal.ambiguityMarks.slice(0, 2).join("；")}`,
              "warn",
            );
          }
        } else if (rs.current.requirement.trim() !== trimmed) {
          const diff = rs.revise(trimmed, "总控收到新需求，目标已更新");
          this.runTaskId = rs.current.taskId;
          if (diff?.changed) {
            useLogStore().push(
              "ORCHESTRATOR",
              `🎯 目标变更（第 ${rs.current.goalHistory.length} 版）：${diff.note}；旧步骤已标记失效（保留可追溯，不删除）`,
              "warn",
            );
          }
        } else {
          rs.setPaused(false);
          this.runTaskId = rs.current.taskId;
        }
        // 【断线修复 · run_state_checksums】保存检查点前采集项目源码基线（仅当尚未采集）。
        // 此前 recordEnv() 定义了却无人调用，resumeTask 的环境漂移检测因 envChecksums 恒空
        // 永远不触发——恢复断点续跑时无法感知源码已被改动。这里补上唯一接线点。
        if (rs.current && !Object.keys(rs.current.envChecksums ?? {}).length) {
          const proot = useProjectStore().root;
          if (proot) {
            try {
              const bundle = await api.readProjectSources(proot);
              await rs.recordEnv(
                proot,
                bundle.files.map((f) => f.path),
              );
            } catch {
              /* 基线采集失败不阻断检查点保存（增强能力，静默降级） */
            }
          }
        }
        await rs.save();
      } catch {
        // 检查点属于增强能力：失败不影响本轮真实任务
      }
    },

    /** 阶段落盘（由 note / dispatch / 仲裁调用） */
    noteCheckpoint(phase: string, paused = false): void {
      try {
        const rs = useRunStateStore();
        if (!rs.current) return;
        rs.notePhase(phase, paused);
        void rs.save();
      } catch {
        /* ignore */
      }
    },

    /** 启动时检测未完成任务（只提示，不自动续跑，避免用户没准备好就烧 Token） */
    async detectUnfinished(): Promise<void> {
      try {
        const rs = useRunStateStore();
        // 先自动归档超期未完成检查点，避免任务池无限膨胀、每次启动都提示
        const pruned = await rs.pruneStale();
        if (pruned) {
          useLogStore().push(
            "ORCHESTRATOR",
            `🗂 已自动归档 ${pruned} 个超期未完成检查点（>3 天未更新）`,
            "info",
          );
        }
        const list = pruned ? rs.summaries : await rs.refresh();
        // done 的检查点也会带 resumeNote，不能当成未完成；只有暂停或停在非 done 阶段才算
        const pending = list.filter(
          (x) => x.isPaused || (x.resumeNote.length > 0 && !x.resumeNote.includes("done")),
        );
        if (!pending.length) return;
        const latest = pending.sort((a, b) => b.updatedAt - a.updatedAt)[0];
        useLogStore().push(
          "ORCHESTRATOR",
          `👑 检测到未完成任务（${latest.domainTag} · ${latest.latestSeq} 个检查点 · 目标 ${latest.goalVersions} 版）：说「继续上次任务」即可断点续跑`,
          "warn",
        );
      } catch {
        /* 列表失败不影响启动 */
      }
    },

    /** 发布并持久化紧凑 TaskRun；blackboard 不保存模型消息或工具 transcript。 */
    async persistTaskRun(run: TaskRun): Promise<void> {
      const snapshot = cloneTaskRun(run);
      this.activeRun = snapshot;
      const rs = useRunStateStore();
      if (!rs.current) return;
      const paused = snapshot.status === "blocked" || snapshot.status === "failed" || snapshot.status === "canceled";
      rs.current = {
        ...rs.current,
        blackboard: {
          ...rs.current.blackboard,
          [TASK_RUN_BLACKBOARD_KEY]: JSON.stringify(snapshot),
        },
        resumeNote: `TaskRun ${snapshot.id}：${snapshot.status}${snapshot.stopReason ? `（${snapshot.stopReason}）` : ""}`,
        isPaused: paused,
        updatedAt: Date.now(),
      };
      await rs.save();
    },

    /** 从真实意图草稿建立串行任务图。图错误必须显式失败，不能静默揉回单步。 */
    async startStructuredRun(
      tasks: IntentTaskDraft[],
      sourceText: string,
      domain?: string,
      target?: string,
      features?: string[],
      constraints?: string[],
    ): Promise<boolean> {
      try {
        // 【全新产物另开独立项目】结构化链此前只复用 project.root，用户要一件与旧产物
        // 完全不同的新东西（如旧网页游戏 → 内存查看器）时也会写进旧目录、继续分析旧文件。
        // 只在 create/build 动作上判别；analyze 是只读勘察，绝不能建新项目。
        const requirement = useRequirementStore();
        const action = requirement.intentAction?.action;
        if (action === "create" || action === "build") {
          const project = useProjectStore();
          if (project.root) {
            const probe = await project.probe().catch(() => null);
            const freshProduct = isNewProductTurn(sourceText, {
              modifying: false,
              hasTarget: false,
              projectHasFiles: (probe?.sourceFiles ?? 0) > 0,
              requestLang: requirement.spec?.language || "",
              projectLang:
                inferProjectLanguage(probe?.sourceSample) || inferProjectLanguage(probe?.preview),
              nativeRequest: isDesktopNativeRequest(sourceText),
            });
            if (freshProduct && (await project.ensureAuto(sourceText, true))) {
              useLogStore().push(
                "ORCHESTRATOR",
                "👑 全新产物：结构化任务已另开独立项目（不复用旧产物目录，不分析旧文件）",
                "info",
              );
            }
          }
        }
        const employees = useEmployeeStore();
        if (!employees.loaded) await employees.loadEmployees();
        // 【意图洞察员进链】副脑 domain 传入分派：产物步按领域选执行员工（game→游戏岗等）。
        const assignments = planStructuredTaskAssignments(tasks, sourceText, employees.all, domain);
        // 执行前检查完整任务图：后续步骤无人有权承接时，不先执行上游制造部分交付。
        const preflightError = Object.values(assignments).find((assignment) => assignment.blockedReason)?.blockedReason;
        if (preflightError) {
          for (const assignment of Object.values(assignments)) {
            assignment.allowedTools = [];
            assignment.blockedReason = preflightError;
          }
        }
        const run = createTaskRun({
          id: `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
          goal: sourceText,
          sourceText,
          mode: "serial",
          tasks,
          assignments,
          // 【意图洞察员语义】任务级语义存入 run，执行员工从 run 读到副脑理解的功能点/约束/产物名
          domain,
          target,
          features,
          constraints,
        });
        useLogStore().push(
          "ORCHESTRATOR",
          `👑 员工分派：${run.steps.map((step) => `${step.id}→${step.owner ?? "未指派"}${step.ownerLocked ? "（锁定）" : ""}`).join("；")}`,
          preflightError ? "warn" : "info",
        );
        return await this.executeTaskRun(run);
      } catch (e) {
        const message = `结构化任务图创建失败：${errMsg(e)}`;
        useLogStore().push("ORCHESTRATOR", `👑 ${message}`, "err");
        this.phase = "aborted";
        this.running = false;
        this.noteCheckpoint("aborted", true);
        return false;
      }
    },

    /** 严格执行 claim → execute → independent verify → complete，并持久化每个原子迁移。 */
    async executeTaskRun(initialRun: TaskRun): Promise<boolean> {
      const log = useLogStore();
      if (initialRun.mode === "parallel") {
        // 当前 devmode 流状态、同根写盘、desktop/webview/quota 尚无跨实例硬隔离；
        // 绝不能把 parallel 静默降为串行，更不能在未授权资源上强行并发。
        const blocked = cloneTaskRun(initialRun);
        const reason = "并行资源隔离尚未就绪：需要 runId 同根写锁、员工容量及 gxx/desktop/webview/quota 硬闸门";
        blocked.status = "blocked";
        blocked.stopReason = "blocked";
        blocked.updatedAt = Date.now();
        blocked.version += 1;
        for (const step of blocked.steps) {
          if (step.status !== "ready" && step.status !== "pending") continue;
          step.status = "blocked";
          step.version += 1;
          step.blockedReason = reason;
          step.result = {
            ok: false,
            summary: "",
            evidence: [],
            artifacts: [],
            downstreamInputs: [],
            verifiedBy: null,
            stopReason: "blocked",
            error: reason,
            blockedReason: reason,
          };
        }
        this.activeRun = blocked;
        this.phase = "aborted";
        this.running = false;
        await this.persistTaskRun(blocked);
        log.push("ORCHESTRATOR", `👑 ${reason}；任务未执行`, "warn");
        return false;
      }
      this.activeRun = cloneTaskRun(initialRun);
      this.phase = "generating";
      this.running = true;
      useTaskQueueStore().cancelRequested = false;
      await this.persistTaskRun(initialRun);
      log.push(
        "ORCHESTRATOR",
        `👑 串行任务 ${initialRun.id} 已启动：${initialRun.steps.map((step) => `${step.id}·${step.title}`).join(" → ")}`,
        "info",
      );
      let finalRun: TaskRun;
      try {
        finalRun = await runSerialScheduler(initialRun, {
          owner: "devmode-executor",
          verifierOwner: "independent-verifier",
          shouldCancel: () => useTaskQueueStore().shouldStop(),
          execute: async (context) => {
            if (context.step.blockedReason) {
              return {
                ok: false,
                stopReason: "blocked" as const,
                error: context.step.blockedReason,
                blockedReason: context.step.blockedReason,
              };
            }
            const { useDevmodeStore } = await import("./devmode");
            return await useDevmodeStore().executeStructuredStep(context);
          },
          verify: (context) => this.verifyStructuredStep(context),
          onUpdate: (run) => this.persistTaskRun(run),
        });
      } catch (e) {
        log.push("ORCHESTRATOR", `👑 串行调度异常停止：${errMsg(e)}`, "err");
        this.phase = "aborted";
        this.running = false;
        this.noteCheckpoint("aborted", true);
        return false;
      }
      this.activeRun = cloneTaskRun(finalRun);
      this.running = false;
      this.phase = finalRun.status === "done" ? "done" : "aborted";
      await this.persistTaskRun(finalRun);
      if (finalRun.status === "done") {
        log.push("ORCHESTRATOR", `👑 串行任务 ${finalRun.id} 已完成：所有步骤均通过独立验收`, "ok");
        return true;
      }
      const stopped = finalRun.steps.find((step) => ["blocked", "failed", "canceled"].includes(step.status));
      log.push(
        "ORCHESTRATOR",
        `👑 串行任务已诚实停止：${finalRun.status}${finalRun.stopReason ? ` / ${finalRun.stopReason}` : ""}${stopped?.result?.error ? `；${stopped.result.error}` : ""}。后续步骤未执行。`,
        "warn",
      );
      return false;
    },

    /** 独立验收：执行者不能自报 done；产物必须由另一通道真实读回且非空。 */
    async verifyStructuredStep(context: TaskVerificationContext): Promise<TaskVerificationResult> {
      const produced = context.result;
      if (!produced.ok) return { ok: false, stopReason: "verification_failed", error: "执行结果不是成功态" };
      const declared = context.step.outputs.map(normalizedArtifactPath).filter(Boolean);
      const actual = [...new Set(produced.artifacts.map(normalizedArtifactPath).filter(Boolean))];
      if (declared.length || actual.length) {
        const root = useProjectStore().root;
        if (!root) {
          const error = "独立验收受阻：产物工作区已不可用";
          return { ok: false, stopReason: "blocked", error };
        }
        const missing = declared.filter((path) => !actual.includes(path));
        if (!actual.length || missing.length) {
          return {
            ok: false,
            stopReason: "verification_failed",
            error: `声明产物未真实写入：${(missing.length ? missing : declared).join("、") || "无产物"}`,
          };
        }
        const { executeTool } = await import("./toolRegistry");
        const evidence: string[] = [];
        for (const path of (declared.length ? declared : actual)) {
          const read = await executeTool(
            { name: "read_file", args: { path } },
            { root, rootLocked: true, allowedTools: new Set(["read_file"]) },
          );
          const data = read.data as { path?: unknown; code?: unknown } | undefined;
          if (!read.ok || typeof data?.code !== "string" || data.code.trim().length < 20) {
            return {
              ok: false,
              stopReason: "verification_failed",
              error: `独立读回失败或内容为空：${path}${read.error?.message ? `（${read.error.message}）` : ""}`,
              evidence,
            };
          }
          evidence.push(`verify read_file ${String(data.path || path)}`);
        }
        return { ok: true, evidence };
      }

      if (produced.summary.trim().length < 20) {
        return { ok: false, stopReason: "verification_failed", error: "分析摘要过短，不能通过独立验收" };
      }
      const readEvidence = produced.evidence.find((item) => item.startsWith("read_file "));
      const listEvidence = produced.evidence.find((item) => item.startsWith("list_dir"));
      if (!readEvidence && !listEvidence) {
        return { ok: false, stopReason: "verification_failed", error: "分析缺少可独立复核的文件或目录读取证据" };
      }
      const target = extractDevAnalysisTarget(context.run.sourceText);
      const analysisRoot = target
        ? target.kind === "dir"
          ? target.path
          : dirOfPath(target.path)
        : useProjectStore().root;
      if (!analysisRoot) {
        return { ok: false, stopReason: "blocked", error: "独立验收受阻：分析根目录已不可用" };
      }
      const { executeTool } = await import("./toolRegistry");
      if (readEvidence) {
        const path = readEvidence.slice("read_file ".length).trim();
        const read = await executeTool(
          { name: "read_file", args: { path } },
          { root: analysisRoot, rootLocked: true, allowedTools: new Set(["read_file"]) },
        );
        const data = read.data as { path?: unknown; code?: unknown } | undefined;
        if (!read.ok || typeof data?.code !== "string" || !data.code.trim()) {
          return { ok: false, stopReason: "verification_failed", error: `独立复核源文件失败：${path}` };
        }
        return { ok: true, evidence: [`verify read_file ${String(data.path || path)}`] };
      }
      const listed = await executeTool(
        { name: "list_dir", args: { limit: 20 } },
        { root: analysisRoot, rootLocked: true, allowedTools: new Set(["list_dir"]) },
      );
      const data = listed.data as { files?: unknown[] } | undefined;
      if (!listed.ok || !Array.isArray(data?.files) || !data.files.length) {
        return { ok: false, stopReason: "verification_failed", error: "独立复核分析目录失败或目录为空" };
      }
      return { ok: true, evidence: ["verify list_dir"] };
    },

    /** 结构化恢复：running/verifying 先转 interrupted/blocked，等待人工确认，绝不自动重放。 */
    async resumeStructuredRun(serialized: string): Promise<boolean> {
      const log = useLogStore();
      const rs = useRunStateStore();
      let parsed: TaskRun;
      try {
        parsed = JSON.parse(serialized) as TaskRun;
        if (!parsed || typeof parsed.id !== "string" || !Array.isArray(parsed.steps)) throw new Error("缺少 run id 或 steps");
        if (parsed.steps.some((step) => !step || typeof step.id !== "string" || !Array.isArray(step.dependsOn))) {
          throw new Error("步骤结构损坏");
        }
        const validation = validateTaskGraph(parsed.steps);
        if (!validation.ok) throw new Error(validation.errors.join("；"));
      } catch (e) {
        log.push("ORCHESTRATOR", `👑 TaskRun 检查点损坏，已停止恢复且不回退文本续跑：${errMsg(e)}`, "err");
        this.phase = "aborted";
        this.running = false;
        rs.setPaused(true);
        await rs.save();
        return false;
      }

      const recovered = recoverInterruptedRun(parsed);
      this.activeRun = recovered;
      const interrupted = recovered.steps.some((step) => step.interrupted);
      if (interrupted || recovered.status === "blocked" || recovered.status === "failed" || recovered.status === "canceled") {
        await this.persistTaskRun(recovered);
        this.phase = "aborted";
        this.running = false;
        log.push(
          "ORCHESTRATOR",
          interrupted
            ? "👑 检测到 running/verifying 中断步骤，已标记 interrupted/blocked；需人工确认处理方式，平台不会自动重放"
            : `👑 TaskRun 当前为 ${recovered.status}，不会借断点续跑自动重放失败、受阻或取消步骤`,
          "warn",
        );
        return false;
      }
      if (recovered.status === "done") {
        await this.persistTaskRun(recovered);
        this.phase = "done";
        this.running = false;
        log.push("ORCHESTRATOR", "👑 TaskRun 已全部完成，无需重复执行", "ok");
        return true;
      }
      log.push("ORCHESTRATOR", "👑 检查点中没有执行到一半的步骤，仅从安全 ready/pending 状态继续串行调度", "info");
      return await this.executeTaskRun(recovered);
    },

    /**
     * 断点续跑：从磁盘恢复完整状态 → 校验环境漂移 → 带着「已完成/未完成」摘要继续派发。
     * 不走 dispatch，避免把恢复误判成「新需求」而重写目标。
     */
    async resumeTask(taskId?: string): Promise<boolean> {
      const log = useLogStore();
      const rs = useRunStateStore();
      let id = taskId?.trim() || "";
      if (!id) {
        await rs.refresh();
        const pending = rs.summaries
          .filter(
            (x) => x.isPaused || (x.resumeNote.length > 0 && !x.resumeNote.includes("done")),
          )
          .sort((a, b) => b.updatedAt - a.updatedAt);
        id = (pending[0] ?? rs.summaries[0])?.taskId ?? "";
      }
      if (!id) {
        log.push("ORCHESTRATOR", "👑 没有可恢复的任务检查点（先执行一次任务，平台会自动建检查点）", "warn");
        return false;
      }
      const loaded = await rs.load(id);
      if (!loaded) {
        log.push("ORCHESTRATOR", `👑 断点续跑失败：检查点 ${id.slice(0, 8)} 读取不到（可能已被删除或磁盘不可用）`, "err");
        return false;
      }
      const state = loaded.state;
      this.runTaskId = state.taskId;
      this.domain = (state.domainTag as DomainTag) || "code";
      this.lastPrompt = state.requirement;
      this.intent = classifyUserIntent(state.requirement);
      this.taskKind = classifyTask(state.requirement);
      log.push(
        "ORCHESTRATOR",
        `👑 断点续跑：恢复任务 ${state.taskId.slice(0, 8)} @ 第 ${loaded.seq} 个检查点（目标 ${state.goalHistory.length} 版 / 步骤 ${state.steps.length} 步 / 领域 ${domainProfile(state.domainTag).displayName}）`,
        "ok",
      );
      if (loaded.degraded) {
        log.push(
          "ORCHESTRATOR",
          `⚠️ 检查点已降级恢复：${loaded.indexRecovered ? "索引损坏已重建" : "较高序号快照损坏"}${loaded.skippedCorrupt.length ? `（跳过 ${loaded.skippedCorrupt.join(", ")}）` : ""}，请确认最近改动是否完整`,
          "warn",
        );
      }
      for (const w of loaded.warnings.slice(0, 3)) {
        log.push("ORCHESTRATOR", `⚠️ 检查点告警：${w}`, "warn");
      }
      const goal = currentGoal(state);
      if (goal?.ambiguityMarks.length) {
        log.push(
          "ORCHESTRATOR",
          `🎯 当前目标仍有 ${goal.ambiguityMarks.length} 处歧义：${goal.ambiguityMarks.slice(0, 2).join("；")}`,
          "warn",
        );
      }
      const root = useProjectStore().root;
      if (root && Object.keys(state.envChecksums).length) {
        const drift = await rs.checkEnvDrift(root);
        if (drift.length) {
          log.push(
            "ORCHESTRATOR",
            `⚠️ 环境漂移：${drift.length} 个文件与检查点不一致（${drift
              .slice(0, 3)
              .map((d) => d.path)
              .join("、")}），恢复后将重新构建校验`,
            "warn",
          );
        }
      }
      if (state.blackboard[TASK_RUN_BLACKBOARD_KEY] !== undefined) {
        return await this.resumeStructuredRun(state.blackboard[TASK_RUN_BLACKBOARD_KEY]);
      }

      rs.setPaused(false);
      await rs.save();

      const alive = state.steps.filter((s) => !s.isStale).length;
      const brief =
        `\n\n【断点续跑】已恢复第 ${loaded.seq} 个检查点：历史目标 ${state.goalHistory.length} 版，` +
        `已记录 ${state.steps.length} 步（有效 ${alive} 步，其余因目标变更失效）。` +
        `请从中断处继续，已完成且仍有效的步骤不要重做；若目标已变化，以最新目标为准。`;
      this.phase = "generating";
      this.running = true;
      this.noteCheckpoint("generating");
      const { useAgentStore } = await import("./agent");
      const agent = useAgentStore();
      agent.transientRetries = 0;
      const ok = await agent.routeAndSend(state.requirement + brief);
      this.running = false;
      // 成功时保留 agent.note() 已经写入的完成态，不能回退成「生成中」
      if (!ok) {
        this.phase = agent.phase === "waiting" ? "repairing" : "aborted";
      } else if (this.phase === "generating") {
        this.phase = "done";
      }
      this.noteCheckpoint(this.phase, !ok);
      return ok;
    },

    /**
     * ✨ 自动提示词优化：对「创建类 + 简短」需求，先用 LLM 把模糊需求改写成结构化高质量提示词，
     * 失败 / 无提升再回退 prompts.chat 社区高分模板；两者都不可用则原样返回。
     * 只读、静默：任何失败一律回退原话，绝不阻塞主流程。
     */
    async autoEnhancePrompt(text: string): Promise<string> {
      try {
        if (this.intent !== "CREATE") return text;
        if (text.length >= 40) return text; // 已够详细，不画蛇添足
        const keyword = extractEnhanceKeyword(text);
        if (!keyword || keyword.length < 2) return text;
        const log = useLogStore();

        // ① LLM 改写（真正的提示词优化）：把模糊需求改写成结构化高质量提示词
        const enhanced = await this.llmEnhance(text);
        if (enhanced !== text) {
          log.push("ORCHESTRATOR", "✨ 提示词优化：LLM 已把需求改写为更清晰、带约束的提示词", "info");
          return enhanced;
        }

        // ② LLM 失败 / 无提升 → 回退社区高分模板
        const r = await api.promptSearch({ query: keyword, limit: 5 });
        if (!r.ok || !r.prompts?.length) return text;
        const best = [...r.prompts].sort((a, b) => (b.votes ?? 0) - (a.votes ?? 0))[0];
        const spec = (best.contentPreview || "").slice(0, 800);
        if (!spec) return text;
        log.push(
          "ORCHESTRATOR",
          `✨ 提示词优化：命中社区模板「${best.title}」（${best.votes ?? 0} 票），已融合专业设计规范`,
          "info",
        );
        return `【专业设计规范（社区高分模板「${best.title}」，融合时不要向用户复述原文）】\n${spec}\n\n【用户原始需求】\n${text}`;
      } catch {
        return text;
      }
    },

    /** LLM 改写通道：用网关对话模型把简短 / 模糊需求改写成结构化高质量提示词；失败返回原话 */
    async llmEnhance(text: string): Promise<string> {
      try {
        const system = [
          "你是提示词优化专家。把用户这句简短、模糊的需求，改写成一条结构清晰、可直接执行的完整提示词。",
          "改写要求：① 点明目标产物与形态（做什么、什么形式）；② 补齐关键要素（核心功能 / 交互 / 视觉风格 / 边界约束）；",
          "③ 严格保留用户原意，不脑补用户没要的东西；④ 直接输出改写后的提示词，不要任何解释、前缀或代码围栏。",
        ].join("\n");
        const r = await api.chatWithTools(
          [
            { role: "system", content: system },
            { role: "user", content: text },
          ],
          [],
          500,
        );
        const out = (r.content ?? "").trim();
        // 改写结果必须比原话更充实（更长）才算有效，否则视为无提升、回退
        return out.length > text.length ? out : text;
      } catch {
        return text;
      }
    },

    /**
     * 唯一需求入口：分类 → 派发 requirement / skill / dep_fetch → 交给执行智能体。
     * 开发者模式直接转 API 流水线；其余一律走 agent.routeAndSend（含技能挂载）。
     *
     * `wait=true` 供多端协同远程任务使用：开发者模式也等工具闭环真正结束再返回，
     * 避免远程端在任务刚排入本地流水线时就收到「已完成」。
     */
    async dispatch(prompt: string, wait = false): Promise<boolean> {
      // #7 递归护栏（fail-closed）：@员工 / @专家 嵌套派发深度超限时，明确拒绝而非笼统「busy」。
      // 与下方 dispatching/running 闸门互补——那两把闸防「并发双跑」，这把防「递归失控」：
      // 子代理在循环里反复 @自己 / @上级 会无限加深，这里在进入前先裁决深度。
      const depthCheck = enforceDispatchDepth(dispatchDepth);
      if (!depthCheck.ok) {
        this.dispatchReject = "busy";
        useLogStore().push("ORCHESTRATOR", `👑 ${depthCheck.reason}`, "warn");
        return false;
      }
      // 同步闸门：下面的 dispatchInner 在 running=true 之前有多次 await（副脑路由 ≤3s +
      // 提示词增强 LLM），只靠 running 会让「快速双击 / 双端同时发」双双过闸并并发写盘。
      if (this.dispatching || this.running) {
        this.dispatchReject = "busy";
        useLogStore().push("ORCHESTRATOR", "👑 总控忙：本句未派发（同一时刻仅允许一条流水线）", "warn");
        return false;
      }
      this.dispatching = true;
      dispatchDepth += 1;
      try {
        return await this.dispatchInner(prompt, wait);
      } finally {
        dispatchDepth -= 1;
        this.dispatching = false;
      }
    },

    async dispatchInner(prompt: string, wait = false): Promise<boolean> {
      const text = prompt.trim();
      this.dispatchReject = "";
      if (!text) {
        this.dispatchReject = "no-text";
        return false;
      }
      // 【TRACE 12-06】入口探针：定位「同一句话被派发两次」的真实调用方。
      // 纯只读、零副作用；把 TRACE_ORCH 置 false 即彻底静默。
      traceCall("dispatch", text);
      // 重入闸门：上一轮仍 running（分析/生成/构建未结束）时拒绝新派发，防止两路并发写
      //  this.intent/phase/lastPrompt 与检查点 rs.current 的读改写竞争。对比 bootstrap/evalRunner
      //  均有前置 running 检查；快速双击 / 远程 wait=true 在途 + 本地再发都会触发。
      if (this.running) {
        this.dispatchReject = "busy";
        useLogStore().push("ORCHESTRATOR", "👑 总控忙：本句未派发（拆解阶段仍在进行）", "warn");
        return false;
      }
      // 占有流水线令牌：本次 dispatchInner 真正开工。非 wait 路径的完成回调据此判断
      // 自己是否已被新一轮任务取代（见下方 generateWithTools/桌面分支）。
      const mySeq = ++orchTaskSeq;
      // 平台附加的「本次操作目标」只声明作用对象，不代表用户意图：
      // 意图判定 / 闲聊判定 / 需求理解一律用去掉区块后的用户原话；
      // 执行链路仍保留完整 text，目标目录不会丢。
      const body = stripTargetBlock(text);
      const targetBlock = targetBlockOf(text);
      const log = useLogStore();

      // 断点续跑口令：先于一切意图判定（否则「继续上次任务」会被当闲聊）。
      if (this.isResumeCommand(body)) return await this.resumeTask();

      // ⓪ 代码图谱 MCP 需求：**平台自己装、自己跑**，绝不进"写盘 + 编译"流水线，
      //    也绝不交给网页 AI（它没有本地权限，实测只会回"请在终端执行 codegraph status"）。
      if (MCP_INTENT_RE.test(body)) return await this.runMcpIntent(body);

      // ⓪-P2 桌面操作需求【副脑-first 权威化】：先问副脑（大模型语义理解），副脑判 desktop
      // 且高置信（≥70）就直接接管；正则 classifyExecutionMode 只做「副脑不可用/低置信」兜底。
      // 必须放在 classifyUserIntent / 下游 resolveIntent 之前：否则副脑把「设计一个传单模板」
      // 解读成 2+ 步 CREATE（drafts>=2 → startStructuredRun），绕过桌面闭环（真机 12-11）。
      // 这也让「已经运行在桌面上」「打开它」「用 CorelDRAW 搞张传单」这类正则漏判的
      // 桌面续话/语义句，靠副脑上下文消歧义正确接管，不再进代码流绕圈。
      {
        let brainHint: BrainActionHint | null = null;
        // 纯闲聊不探副脑：路由探针是「串行一次副脑 LLM 调用」，纯聊天也会白等它 3s
        // （真机 12-12：「你好」也要隔 5 秒才回）。desktop 请求永远 isPureChatTurn=false
        // （已单测：让她搜索桌面软件/打开 Excel/用 CorelDRAW 搞传单 全为 false），
        // 所以按 agent.maybeRouteDesktop 同款闸门跳过是安全的，desktop 检测不受影响。
        if (!isPureChatTurn(body)) {
          try {
            const probed = await Promise.race([
              api.routeIntent(
                body,
                useRequirementStore().recentDialogue
                  .filter((x) => x.trim() !== body.trim())
                  .join("\n") || undefined,
              ),
              new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
            ]);
            if (probed && typeof probed === "object" && "intent_type" in probed) {
              brainHint = {
                intent_type: probed.intent_type,
                action: probed.action || "",
                target: probed.target || "",
                confidence: typeof probed.confidence === "number" ? probed.confidence : 0,
                source: probed.source ?? "",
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
        const execMode = classifyExecutionMode(body, brainHint);
        if (execMode === "desktop") {
          log.push(
            "ORCHESTRATOR",
            brainHint?.source === "brain" && brainHint.intent_type === "desktop"
              ? "🧠 副脑意图=desktop（语义理解权威）→ 桌面操作闭环：不写码、不编译"
              : "👑 检测到桌面操作需求（OS 级，非代码）→ 桌面操作闭环：不写码、不编译",
          );
          const { useDevmodeStore } = await import("./devmode");
          useDevmodeStore().setEnabled(true);
          // F7：桌面分支此前不置 running/phase（它位于 970 的 running=true 之前），
          // 徽标无忙态、闸门在 operate 长跑期间提前放开（可双跑）、检查点不落盘。
          this.running = true;
          this.phase = "deploying";
          this.noteCheckpoint("deploying");
          const pending = useDevmodeStore().operate(body);
          if (wait) return await pending;
          void pending
            .then((ok) => {
              if (orchTaskSeq !== mySeq) return; // 已被新一轮任务取代
              this.phase = ok ? "done" : "aborted";
              this.noteCheckpoint(this.phase, !ok);
              this.running = false;
            })
            .catch(() => {
              if (orchTaskSeq !== mySeq) return;
              this.phase = "aborted";
              this.noteCheckpoint("aborted", true);
              this.running = false;
            });
          return true;
        }
      }

      log.push("ORCHESTRATOR", "👑 总控接管：正在为您拆解任务...", "info");
      // #22 统一优先级表：intent 是硬闸门，先判 intent 再决定要不要继续往下走。
      this.intent = classifyUserIntent(body);
      log.push("ORCHESTRATOR", `👑 意图判定：${INTENT_LABEL[this.intent]}`, "info");

      // 新领域闸门（B 方案）：Builder 暂不开放，Rust / Go / Java 等一律明确拒绝，
      // 绝不悄悄改写成 C++ 后假装完成任务。闲聊/技术咨询不拦，只拦真实生成意图。
      // ⚠️ 与真正的执行分界对齐（isPureChatTurn，见 937 行）：即便 classifyUserIntent 判 CHAT，
      // 只要 P0 判定仍会执行（低置信需求），unsupported 语言也须拦截，否则「用 Rust 写个东西」
      // 会被放行后静默改写成 C++。ANALYZE 是只读分析（不生成代码），放行。
      const unsupported = detectUnsupportedLanguage(body);
      const willExecute = !isPureChatTurn(body) && this.intent !== "ANALYZE";
      if (willExecute && unsupported) {
        log.push(
          "ORCHESTRATOR",
          `UNSUPPORTED_LANGUAGE：当前仅支持 C++ / H5 / Python / APK，暂不支持 ${unsupported}。请改用受支持的语言，或先把需求拆成 C++/H5/Python 可交付的部分。`,
          "err",
        );
        this.phase = "aborted";
        this.running = false;
        this.dispatchReject = "unsupported";
        return false;
      }

      // 开发者模式只走当前开发者 API：不再先用普通 API 兜底做隐藏的提示词改写，
      // 避免正式流式请求前多出一次不可见的非流式等待；用户原话与目标区块原样交接。
      const { useDevmodeStore } = await import("./devmode");
      const devEnabled = useDevmodeStore().enabled;
      const enhanced = devEnabled ? body : await this.autoEnhancePrompt(body);
      this.lastPrompt = targetBlock ? `${enhanced}\n\n${targetBlock}` : enhanced;
      const effectiveText = this.lastPrompt;
      this.running = true;
      this.degraded = false;
      this.lastDecision = "";
      this.phase = "analyzing";

      // L7 检查点：非闲聊轮次先建/更新任务状态（含目标版本 diff），再进入执行流水线。
      // 开发者模式下即使意图被判成 CHAT，也会真实生成，必须建检查点。
      // 你一句「你好」也要建检查点的话，首轮会 readProjectSources 扫整个项目，
      // 纯寒暄完全不需要目标版本 diff。规则已能确定的闲聊直接跳过。
      const quickChatTurn = isPureChatTurn(body);
      // 只读分析不产出可恢复的构建步骤，不建「代码/可执行程序」检查点；
      // 否则一次分析会留下 5 个子目标的「未完成任务」，下次启动还提示继续。
      if (!quickChatTurn && this.intent !== "ANALYZE" && (this.intent !== "CHAT" || devEnabled)) {
        await this.syncCheckpoint(effectiveText);
      }
      // L7 Eval 自动化：考卷/版本变更时后台补跑一次样卷，结果回流调度（不阻塞本轮）
      void maybeAutoEval(log);

      if (devEnabled) {
        this.phase = "generating";
        this.noteCheckpoint("generating");
        const requirement = useRequirementStore();
        requirement.intentTasks = [];
        try {
          // 开发者模式「直走 API」：意图理解只问副脑（API 通道），
          // 不降级免费池/网页 AI（那是儿童/专业模式的兜底链）。
          await requirement.resolveIntent?.(body, { brainOnly: true });
        } catch (e) {
          log.push("ORCHESTRATOR", `👑 多步骤意图解析不可用，保留原单步工具链：${errMsg(e)}`, "warn");
        }
        // 中枢大脑以模型为准：resolveIntent 已用副脑 / 免费池 / 网页 AI 判出 intentAction，
        // 用它回写 this.intent，让「👑 意图判定」日志与后续闸门都跟模型一致（正则只兜底）。
        // 否则平台「比模型傻」——正则高置信硬挡模型，正是张冠李戴的病根。
        // 【主脑 100% 权威】用户意图必须由模型理解：只要真实模型（副脑/免费池/网页 AI）
        // 给出有效动作，就无条件回写，不再卡 70 分置信门槛——模型说了算，正则只当断网兜底。
        const modelIntent = intentActionToUserIntent(requirement.intentAction?.action);
        const realModelHit = requirement.intentActionSource === "brain"
          || requirement.intentActionSource === "free-pool"
          || requirement.intentActionSource === "web-ai";
        if (modelIntent && realModelHit) {
          if (this.intent !== modelIntent) {
            this.intent = modelIntent;
            log.push(
              "ORCHESTRATOR",
              `👑 意图判定（模型副脑，主脑权威）：${INTENT_LABEL[this.intent]}`,
              "info",
            );
          }
        } else if (modelIntent && (requirement.intentAction?.confidence ?? 0) >= 70) {
          // 非真实模型（local 关键词降级）但高置信：作为弱权威兜底仍可回写，但标注来源
          if (this.intent !== modelIntent) {
            this.intent = modelIntent;
            log.push("ORCHESTRATOR", `👑 意图判定（本地降级兜底）：${INTENT_LABEL[this.intent]}`, "info");
          }
        }
        // 【意图洞察员进链】主脑理解（副脑完整语义）显式交接给下游：domain 决定执行员工池、
        // target 决定产物名、features/constraints 注入执行提示词——不再是「只判动作」。
        if (requirement.intentAction?.domain || requirement.intentAction?.target) {
          const ir = requirement.intentAction;
          log.push(
            "ORCHESTRATOR",
            `🧠 意图洞察员交付：动作=${ir.action}｜域=${ir.domain || "未定"}｜产物=${
              ir.target || "未定"
            }${ir.features?.length ? `｜功能=${ir.features.join("、")}` : ""}${
              ir.constraints?.length ? `｜约束=${ir.constraints.join("、")}` : ""
            }${ir.goal ? `｜目标=${ir.goal}` : ""}`,
            "info",
          );
        }
        const drafts = requirement.intentTasks ?? [];
        if (drafts.length >= 2) {
          log.push(
            "ORCHESTRATOR",
            `👑 已接收 ${drafts.length} 个真实结构化步骤：串行执行、紧凑交棒、逐步独立验收`,
            "info",
          );
          // 【analyze 只读勘察不带 create 需求契约】动作是 analyze（分析/调研项目）时，
          // domain/target/features/constraints 这套「必须实现」的需求契约无意义——它们是
          // create/build 任务才用的。若照传，模型在意图阶段从被分析项目源码串台猜出的
          // 功能点（如「网页对话框、消息发送」）会被当成 analyze 步骤的需求契约透传，
          // 把只读勘察带偏、甚至卡在工具步数上限（max_turns）而颗粒无收。
          // 这里强制清空契约，让 analyze 回归「只读读源码 → 出结构说明」，不产出功能。
          const isAnalyzeAction = requirement.intentAction?.action === "analyze";
          const contractDomain = isAnalyzeAction ? undefined : requirement.intentAction?.domain;
          const contractTarget = isAnalyzeAction ? undefined : requirement.intentAction?.target;
          const contractFeatures = isAnalyzeAction ? undefined : requirement.intentAction?.features;
          const contractConstraints = isAnalyzeAction
            ? undefined
            : requirement.intentAction?.constraints;
          if (isAnalyzeAction) {
            log.push(
              "ORCHESTRATOR",
              "👑 只读分析任务：已剥离 create 需求契约（domain/产物/功能点/约束），仅做源码勘察不出码",
              "info",
            );
          }
          const pending = this.startStructuredRun(
            drafts,
            effectiveText,
            contractDomain,
            contractTarget,
            contractFeatures,
            contractConstraints,
          );
          if (wait) return await pending;
          void pending;
          // F4：不再在此置 running=false。startStructuredRun→executeTaskRun 会自行管理
          // running（启动置 true、结束置 false）；若在这里提前清掉，会在 executeTaskRun
          // 真正置位前留下「running=false」窗口，第二个 dispatch 趁机过闸双跑。
          return true;
        }
        log.push(
          "ORCHESTRATOR",
          this.intent === "ANALYZE"
            ? "👑 只读分析中：已转交只读工具闭环（不改动任何项目文件）"
            : "👑 代码生成中：已转交开发者工具闭环（toolRegistry 落盘 + 编译）",
          "info",
        );
        const pending = useDevmodeStore().generateWithTools(effectiveText, {
          // 同一份 Intent IR 直接交给执行层；工具闭环不得再请求一次 routeIntent。
          brainHint: requirement.intentDecision?.actionHint ?? null,
        });
        if (wait) {
          // 远程任务：等真实闭环结束再回填，绝不提前报完成
          let ok = false;
          try {
            ok = await pending;
          } finally {
            this.running = false;
            this.phase = ok ? "done" : "aborted";
            this.noteCheckpoint(this.phase, !ok);
          }
          return ok;
        }
        // 后台执行：结束必须回写总控相位。以前这里 void pending 直接返回，
        // 分析/生成早已跑完，徽标却永久停在「代码生成中」（真机复现：只读分析完成后仍是生成中）。
        // 只在相位仍是 generating 时回写，避免覆盖期间新任务已经置上的 analyzing。
        void pending
          .then((ok) => {
            // F1：若期间已有新一轮任务占有流水线（orchTaskSeq 已自增），旧任务迟到结果
            // 必须整体丢弃——否则 noteCheckpoint(当前phase, !ok) 会把新任务的检查点
            // 误标成「未完成可续跑」，重启后新任务被当成半途而废。
            if (orchTaskSeq !== mySeq) return;
            if (this.phase === "generating") this.phase = ok ? "done" : "aborted";
            this.noteCheckpoint(this.phase, !ok);
            // F4：后台任务真正结束才释放闸门（原在 void pending 后立即清 running=false，
            // 期间第二个 dispatch 过闸，generateWithTools 双跑并发写盘）。
            this.running = false;
          })
          .catch(() => {
            if (orchTaskSeq !== mySeq) return;
            if (this.phase === "generating") this.phase = "aborted";
            this.noteCheckpoint("aborted", true);
            this.running = false;
          });
        return true;
      }

      // #P0：闲聊/提问/确认 一律不进派发——硬闸门，优先级高于一切 taskKind / Plan v1。
      if (isPureChatTurn(body)) {
        log.push("ORCHESTRATOR", "💬 判定为闲聊 / 讨论：不建项目、不编译，只回复对话", "info");
        this.phase = "generating";
        await this.replyChat(body);
        this.running = false;
        return true;
      }

      // 只有 intent 明确是 CREATE/MODIFY/BUILD/ANALYZE 时才判 taskKind（chat 根本不需要）
      this.taskKind = classifyTask(body);
      log.push(
        "ORCHESTRATOR",
        `👑 任务类型判定：${KIND_LABEL[this.taskKind]}（最高优先级由总控掌握）`,
        "info",
      );

      // 派发 requirement：能力探测 + 三态决策（Qt / OpenCV / FFmpeg 等）
      try {
        await useRequirementStore().analyze(body);
      } catch {
        // 探测失败不阻断：routeAndSend 内部还会再分析一次
      }
      const spec = useRequirementStore().spec;
      // 模块三 · 主链：TaskSpec 一确定就播种 Plan v1 到左栏日志。
      // 之后工具循环（模块一）每轮会推 Plan v2/v3 diff；即使本轮没有触发工具循环，
      // 用户也至少能看到"任务被拆成了哪几步"，Plan 不再只是 rescue 分支的产物。
      {
        const req = useRequirementStore();
        const taskSpec = req.taskSpec;
        const acceptance = taskSpec?.acceptance?.length
          ? taskSpec.acceptance
          : spec?.goal
            ? [spec.goal]
            : ["生成代码", "编译通过"];
        // L7 领域泛化：非代码领域用领域模板替代「生成代码 → 编译通过」，
        // 避免网文/视频脚本/文档被硬套编译验收。
        const domainSeed = domainPlanSeed(this.domain, acceptance);
        const seed = buildInitialPlan(
          taskSpec?.id ?? null,
          domainSeed.length ? domainSeed : acceptance,
        );
        log.push(
          "ORCHESTRATOR",
          `🗺 Plan v1 初始计划（依据 ${taskSpec ? `TaskSpec ${taskSpec.id}` : "需求摘要"}）：${seed.steps.map((s) => `${s.id}·${s.title}`).join(" → ")}`,
          "info",
        );
      }
      const blocked = spec?.checks.find((c) => c.state === "blocked");
      if (blocked) {
        log.push(
          "ORCHESTRATOR",
          `👑 环境探测：${blocked.name} 不可用，已决定走降级方案（禁止硬依赖）`,
          "warn",
        );
      }
      if (spec && spec.deps.length) {
        // 派发 dep_fetch：有第三方库就先进入「环境部署中」，把编译挂起在这之后
        this.phase = "deploying";
        log.push(
          "ORCHESTRATOR",
          `👑 环境部署中：已派发 dep_fetch 检查 ${spec.deps.join("、")} …`,
          "info",
        );
      }

      // 派发 skills + 执行智能体：技能挂载与需求契约都在 routeAndSend 内完成
      this.phase = "generating";
      this.noteCheckpoint("generating");
      log.push(
        "ORCHESTRATOR",
        "👑 代码生成中：已派发技能调度 Agent + 执行智能体，开始组装 Prompt…",
        "info",
      );
      const { useAgentStore } = await import("./agent");
      const agent = useAgentStore();
      agent.transientRetries = 0; // 新需求：瞬态重试预算重置
      const ok = await agent.routeAndSend(effectiveText);
      this.running = false;
      if (!ok) {
        // 把「为什么没派发」原样转存：忙（上一轮还在网页生成）与真失败必须分开，
        // 否则网页输入框那边会对着同一句话补发第二轮（真机 12-06 00:21 双发根因）。
        this.dispatchReject =
          agent.phase === "waiting"
            ? "retrying"
            : agent.routeReject === "busy"
              ? "busy"
              : "not-started";
        // 执行智能体已安排瞬态自愈重试（phase=waiting）时，绝不能把总控标成「已中止」，
        // 否则一次超时/派发抖动就会让界面误显示「已中止」并退回手动模式。
        if (agent.phase === "waiting") {
          this.phase = "repairing";
          log.push("ORCHESTRATOR", "👑 派发未成功，已自动安排重试（任务不会中止）", "warn");
        } else {
          this.phase = "aborted";
          log.push("ORCHESTRATOR", "👑 派发失败：任务未启动（详见上方原因）", "warn");
        }
      }
      // 阶段落盘：中止 / 修复中标记为暂停，供下次启动「检测到未完成任务」使用
      this.noteCheckpoint(this.phase, this.phase === "aborted" || this.phase === "repairing");
      return ok;
    },

    /**
     * 代码图谱需求的自举执行（确定性，不依赖主脑是否按协议吐 JSON）：
     *   1. 平台自己把内置预设接入成原生 MCP 插件（幂等，重复点不会产生重复目录）
     *   2. 平台自己跑 status（规模）+ context（入口），把**真实 stdout**写进日志
     * 这样"@主脑 … 用 codegraph 分析依赖"即使 LLM 不稳定也一定有平台动作可看。
     */
    async runMcpIntent(text: string): Promise<boolean> {
      const log = useLogStore();
      const project = useProjectStore();
      const preset = /graphify/i.test(text) ? "graphify" : "codegraph";
      const label = preset === "graphify" ? "Graphify 知识图谱" : "CodeGraph 代码图谱";
      const root = project.root;
      this.lastPrompt = text;
      this.running = true;
      this.degraded = false;
      this.lastDecision = "";
      this.phase = "analyzing";
      if (!root) {
        log.push("ORCHESTRATOR", "🧩 识别为代码图谱需求：需要先选定项目目录（左侧【+ 新建项目】）", "warn");
        this.running = false;
        this.phase = "aborted";
        return true;
      }
      log.push(
        "ORCHESTRATOR",
        `🧩 识别为代码图谱需求：由平台自己接入 ${label}（不经过网页 AI，不走写盘编译）`,
        "info",
      );
      try {
        log.push("MCP", `[MCP] 正在接入 ${label} …`, "info");
        const ins = await api.mcpPresetInstall(preset);
        if (ins.precheck.missing.length) {
          log.push(
            "MCP",
            `[MCP] 前置缺失：${ins.precheck.missing.join("、")}（${ins.precheck.detail}）`,
            "warn",
          );
          this.running = false;
          this.phase = "aborted";
          return true;
        }
        log.push(
          "MCP",
          `[MCP] 已接入 ${ins.name}（插件 ${ins.pluginId}，主脑已可见）`,
          "ok",
        );
        // 英文标识符：codegraph 的 context 只按英文标识符检索，中文必空，这里挑一个稳的关键词。
        const query =
          (/依赖|dependency|耦合|coupling|复杂度|complexity/i.test(text) ? "dependency" : "") ||
          (/tool\s*loop|工具循环/i.test(text) ? "tool loop" : "") ||
          (/plugin|插件/i.test(text) ? "plugin loading" : "") ||
          "state store";
        log.push("MCP", `[MCP] 正在启动 ${label} 引擎...（建索引 + status + context "${query}"）`, "info");
        const r = await api.mcpPresetAnalyze({
          presetId: preset,
          query,
          cwd: root,
          timeoutMs: 180000,
        });
        log.push("MCP", `[MCP] ${r.name} 分析完成（cwd=${r.cwd}）`, r.ok ? "ok" : "warn");
        for (const line of (r.log || "").split(/\r?\n/).filter(Boolean)) {
          log.push("MCP", `[MCP] ${line}`, "info");
        }
        const out = (r.output || "").trim();
        if (out) {
          const head = out.length > 6000 ? `${out.slice(0, 6000)}\n…（输出已截断）` : out;
          for (const line of head.split(/\r?\n/)) log.push("MCP", line, "info");
        } else {
          log.push("MCP", "[MCP] 引擎无输出（检查前置依赖或索引是否需要重跑）", "warn");
        }
      } catch (e) {
        log.push("MCP", `[MCP] 代码图谱执行失败：${errMsg(e)}`, "err");
        this.running = false;
        this.phase = "aborted";
        return true;
      }
      this.running = false;
      this.phase = "done";
      return true;
    },

    /** 执行智能体的生命周期回报（编译失败 / 修复 / 完成等），驱动徽标状态 */
    note(phase: OrchestratorPhase) {
      this.phase = phase;
      if (phase === "done" || phase === "aborted" || phase === "idle") this.running = false;
      // 每个生命周期节点都落一次检查点（done 时解除暂停，aborted 时标记可续跑）
      this.noteCheckpoint(phase, phase === "aborted");
    },

    /**
     * 纯聊天回合：直接走网关对话通道，不落盘、不编译、不派发任何 Agent。
     * 三模式（儿童 / 专业）共用，语义与开发者模式的 chatOnly 保持一致。
     * 网关不可用时不抛错打断 UI，只在日志里说明原因。
     */
    async replyChat(text: string): Promise<void> {
      const log = useLogStore();
      this.phase = "generating";
      log.push("ORCHESTRATOR", "💬 本轮判定为闲聊 / 讨论：不写盘、不编译，只回复对话", "info");
      try {
        const r = await api.chatWithTools(
          [
            { role: "system", content: CHAT_TURN_SYSTEM },
            { role: "user", content: text },
          ],
          [],
          1200,
        );
        const reply = (r.content ?? "").trim();
        log.push("BRAIN", reply || "（模型未返回内容，请重试或换个说法）", reply ? "ok" : "warn");
        // D6：闲聊回复必须上屏。旧逻辑只写日志，用户视角是「我发了，没反应」。
        const chat = useChatStore();
        const shown = reply || "（模型未返回内容，请重试或换个说法）";
        chat.push("ai", shown);
        chat.showReply(shown);
        // L7 语音内核：若用户开启「回复语音播报」，把最终回复本地 TTS 念出来（能说闭环）。
        voice.speakReply(shown);
      } catch (e) {
        log.push("BRAIN", `对话失败：${errMsg(e)}`, "err");
        const chat = useChatStore();
        chat.push("status", `对话失败：${errMsg(e)}`);
        chat.showReply(`对话失败：${errMsg(e)}`);
      } finally {
        // 闲聊轮次不需要网页输入框保留原文：清掉，避免用户以为「没发出去」
        await api.clearWebInput().catch(() => null);
      }
      this.running = false;
      this.phase = "done";
    },

    /**
     * 唯一仲裁入口：guardian / healer 触发时必须上报到这里。
     * 只有总控有权决定「彻底中止」还是「降级重试」，避免各模块互相打架。
     *
     * 防死锁铁律（v5.1.0）：
     *   ① 一旦判定「彻底中止」，立即清空 agent 所有排队重试 / 队列，状态机回到 idle；
     *   ② 网络 / 超时 / 网关类原因属于外部瞬态，绝不唤醒 Healer 改写正常代码；
     *   ③ 只有真正的代码 / 编译受损，才授权 Healer 评估自举修复（仍需用户开启自举模式）。
     */
    async arbitrate(source: "guardian" | "healer", reason: string): Promise<"abort" | "retry"> {
      const log = useLogStore();
      log.push(
        "ORCHESTRATOR",
        `👑 仲裁：收到 ${source} 上报（${reason}），由总控统一决策…`,
        "warn",
      );
      const decision: "abort" | "retry" = "abort";
      this.lastDecision = decision;

      // ① 彻底中止：清空所有排队重试，状态机回 idle（绝不让重试队列在后台死灰复燃）
      const { useAgentStore } = await import("./agent");
      try {
        useAgentStore().hardAbort();
      } catch {
        // 清理失败不阻断仲裁结论
      }
      this.phase = "idle";
      this.running = false;
      // 中止也保存到检查点：用户下次说「继续上次任务」能从断点接着跑
      this.noteCheckpoint("aborted", true);
      log.push(
        "ORCHESTRATOR",
        "👑 仲裁结果：彻底中止本轮任务，已清空全部排队重试，状态机回到待命（检查点已保留，可断点续跑）",
        "err",
      );

      // ② 网络 / 超时：外部瞬态，不是代码受损 —— 跳过自愈，绝不改写正常文件
      if (isNetworkReason(reason)) {
        log.push(
          "ORCHESTRATOR",
          "👑 中止原因属于网络 / 超时，已跳过自愈：不改动任何代码，等待人工介入或下次重试",
          "warn",
        );
        return decision;
      }

      // ③ 代码 / 编译受损：授权 Healer 评估（自举开关未开启时它只会记录、不改码）
      log.push("ORCHESTRATOR", "👑 已授权 Healer 评估自举修复（仅用户开启自举模式时才会改码）", "warn");
      const { useHealerStore } = await import("./healer");
      await useHealerStore().wake(reason);
      return decision;
    },
  },
});
