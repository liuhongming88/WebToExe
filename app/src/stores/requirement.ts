// 需求理解（像人一样先听懂再动手）：
//   自然语言需求 → 结构化（目标 / 交付形态 / 语言 / GUI / 依赖 / 网络）
//   → 能力探测（Qt / OpenCV / FFmpeg / 重型系统依赖）
//   → 三态决策（可用 / 可降级 / 阻断）
//   → 注入 Prompt 环境契约，并把编译报错归因回依赖清单。
//
// 这里只做「理解与决策」，不阻断发送：卡片是提示，Prompt 才是实际约束。
import { defineStore } from "pinia";
import { api, type ExtEnvInfo, type IntentResult } from "../api/invoke";
import {
  classifyIntent,
  pickBrainActionHint,
  type IntentClassifyResult,
  type BrainActionHint,
} from "../utils/intentClassifier";
import {
  buildIntentAgentPrompt,
  parseIntentAgentReply,
  normalizeIntentText,
  resolveContrast,
  resolveAnaphora,
  needsContext,
  mergeIntentSlots,
  slotsToContext,
  buildIntentEcho,
  type IntentEcho,
  type IntentSlotState,
  type IntentTaskDraft,
  type SlotId,
} from "../utils/intentUnderstanding";
import {
  buildUnifiedIntentIR,
  renderIRBlock,
  type UnifiedIntentIR,
} from "../utils/intentIR";
import { buildIntentFeedbackContext, retrieveIntentFeedback, calibrateIntentConfidence } from "../utils/intentFeedback";
import { stripTargetBlock } from "../utils/targetBlock";
import { useLogStore } from "./log";
import { useSkillsStore, detectCodeLanguage, type CodeLanguage } from "./skills";
import { useMemoryStore } from "./memory";
import { usePreviewStore } from "./preview";
import { useProjectStore } from "./project";
import { buildTaskSpec, toPromptBlock, type TaskSpec } from "./taskspec";
import type { IntentContract } from "../utils/intentContract";
import { useTaskProfileStore } from "./taskProfile";
import { useToastStore } from "./toast";
import { isDashboardRequirement } from "./reqLastText";
import {
  detectExplicitLanguage,
  detectRequirementLanguage,
  detectUnsupportedLanguage,
  stripNegatedWebHints,
  resolveNegatedLanguage,
  GUI_RE,
  NET_RE,
  CPP_NAME_RE,
  PY_NAME_RE,
} from "./requirement/lang";
import {
  POOL_CONGESTED_TEXT,
  POOL_DEGRADED_TEXT,
  DEGRADE_RULE,
  BOARD_INTENT_RE,
  BOARD_ROUTE_RE,
  MOBILE_INTENT_RE,
  GENERIC_WEB_INTENT_RE,
  REPLICATE_INTENT_RE,
  IMAGE_INTENT_RE,
  ANALYZE_INTENT_RE,
  CHAT_ONLY_MIN_CHARS,
  DELETE_FILE_ACTION_RE,
  MOVE_FILE_ACTION_RE,
} from "./requirement/constants";
export {
  detectExplicitLanguage,
  detectRequirementLanguage,
  detectUnsupportedLanguage,
  stripNegatedWebHints,
  resolveNegatedLanguage,
  GUI_RE,
  NET_RE,
  CPP_NAME_RE,
  PY_NAME_RE,
} from "./requirement/lang";
export {
  POOL_CONGESTED_TEXT,
  POOL_DEGRADED_TEXT,
  DEGRADE_RULE,
  BOARD_INTENT_RE,
  BOARD_ROUTE_RE,
  MOBILE_INTENT_RE,
  GENERIC_WEB_INTENT_RE,
  REPLICATE_INTENT_RE,
  IMAGE_INTENT_RE,
  ANALYZE_INTENT_RE,
  CHAT_ONLY_MIN_CHARS,
  DELETE_FILE_ACTION_RE,
  MOVE_FILE_ACTION_RE,
} from "./requirement/constants";
import {
  classifyExecutionMode,
  explainExecutionMode,
  decomposeRequirement,
  type ExecutionMode,
} from "./requirement/execution";
export {
  classifyExecutionMode,
  explainExecutionMode,
  decomposeRequirement,
  type ExecutionMode,
} from "./requirement/execution";
import {
  clearIntentCache,
  intentCache,
  intentCacheKey,
  INTENT_CACHE_TTL_MS,
  INTENT_CACHE_MAX,
  type IntentCacheEntry,
} from "./requirement/intentCache";
export {
  clearIntentCache,
  intentCache,
  intentCacheKey,
  INTENT_CACHE_TTL_MS,
  INTENT_CACHE_MAX,
  type IntentCacheEntry,
} from "./requirement/intentCache";
import {
  LS_DEPLOYED,
  LS_FORCE_DEGRADE,
  DEPLOY_META,
  readDeployed,
  setDeployResolver,
  takeDeployResolver,
} from "./requirement/deploy";
export {
  LS_DEPLOYED,
  LS_FORCE_DEGRADE,
  DEPLOY_META,
  readDeployed,
  setDeployResolver,
  takeDeployResolver,
} from "./requirement/deploy";
import {
  CONSTRAINT_RULES,
  requirementKeywords,
  checkIntentFit,
  domainLockBlock,
  type IntentFitResult,
  type IntentFitContext,
} from "./requirement/intentFit";
export {
  CONSTRAINT_RULES,
  requirementKeywords,
  checkIntentFit,
  domainLockBlock,
  type IntentFitResult,
  type IntentFitContext,
} from "./requirement/intentFit";
import {
  analyzeIntent,
  resolveWebTarget,
  type WebTargetPick,
  type DispatchedMode,
  type IntentAnalysis,
} from "./requirement/intentAnalyze";
export {
  analyzeIntent,
  resolveWebTarget,
  type WebTargetPick,
  type DispatchedMode,
  type IntentAnalysis,
} from "./requirement/intentAnalyze";
import {
  isAnalyzeIntent,
  isMetaSelfQuestion,
  isChatOnlyIntent,
  LOCAL_SOURCE_FILE_RE,
  classifyUserIntent,
  isPureChatTurn,
  type UserIntent,
} from "./requirement/intentClassify";
export {
  isAnalyzeIntent,
  isMetaSelfQuestion,
  isChatOnlyIntent,
  LOCAL_SOURCE_FILE_RE,
  classifyUserIntent,
  isPureChatTurn,
  type UserIntent,
} from "./requirement/intentClassify";
import {
  type IntentSource,
  type IntentDomain,
  type IntentDecision,
  type IntentTrace,
  type IntentCtx,
} from "./requirement/intentTypes";
export {
  type IntentSource,
  type IntentDomain,
  type IntentDecision,
  type IntentTrace,
  type IntentCtx,
} from "./requirement/intentTypes";
import {
  buildWebAiIntentPrompt,
  parseWebAiIntent,
  skillLanguageOf,
  uiTypeFromSkill,
  uiTypeFromLang,
  domainFromText,
  dimConfs,
  memoryDominantLanguage,
  decideIntent,
  shouldClarifyIntent,
  detectTechIntent,
  isBareDeliveryRequest,
  type TechIntent,
  type TechIntentResult,
} from "./requirement/intentDecide";
export {
  buildWebAiIntentPrompt,
  parseWebAiIntent,
  skillLanguageOf,
  uiTypeFromSkill,
  uiTypeFromLang,
  domainFromText,
  dimConfs,
  memoryDominantLanguage,
  decideIntent,
  shouldClarifyIntent,
  detectTechIntent,
  isBareDeliveryRequest,
  type TechIntent,
  type TechIntentResult,
} from "./requirement/intentDecide";
import {
  DEP_META,
  type CapState,
  type CapCheck,
  type RequirementSpec,
  type BuildDepNote,
  type EnvState,
  type DeployAsk,
} from "./requirement/capabilityTypes";
import {
  detectRequirementDeps,
  deliverableOf,
  buildCapChecks,
  feasibilityOf,
  buildPromptBlock,
  MODEL_FALLBACK_RULE,
} from "./requirement/capability";
export {
  type CapState,
  type CapCheck,
  type RequirementSpec,
  type BuildDepNote,
  type DeployAsk,
} from "./requirement/capabilityTypes";
export {
  detectRequirementDeps,
  deliverableOf,
  buildCapChecks,
  feasibilityOf,
  MODEL_FALLBACK_RULE,
  buildPromptBlock,
} from "./requirement/capability";

export const useRequirementStore = defineStore("requirement", {
  state: () => ({
    spec: null as RequirementSpec | null,
    /** 卡片展开/收起（新需求自动展开） */
    visible: true,
    qtReady: false,
    opencvReady: false,
    ffmpegReady: false,
    qtRoot: "",
    opencvRoot: "",
    ffmpegRoot: "",
    /** 最近一次编译失败命中的依赖 id（熔断提示只说这些，避免张冠李戴） */
    lastFailIds: [] as string[],
    /** 设置里的「强制降级」总开关：默认关 —— 第一反应永远是帮用户装环境 */
    forceDegrade: localStorage.getItem(LS_FORCE_DEGRADE) === "1",
    /** 本轮任务用户在弹窗里选择了「强制降级」（只影响当前任务） */
    degradeOnce: false,
    /** 已通过一键部署装好的依赖 id */
    deployed: readDeployed(),
    /** 正在等待用户决策的部署请求（null = 无） */
    deployAsk: null as DeployAsk | null,
    /** 三层叠加意图路由：最近一次决策（UI 展示判定来源 / 语言下拉） */
    intentDecision: null as IntentDecision | null,
    /** 最近一次 P0 动作分类（副脑结果已并入）：供 routeSkill 日志与流水线复用 */
    intentAction: null as IntentClassifyResult | null,
    /** 动作分类实际采信的模型通道（brain / free-pool / web-ai / local / null），用于留痕排障 */
    intentActionSource: null as BrainActionHint["source"] | null,
    /** 判定来源标签（context / brain / memory / local），卡片展示用 */
    intentSource: null as IntentSource | null,
    /** 🧠 意图拆解在途（主脑正在思考）：路由/兜底未返回时置真，
     *  UI 据此显示流式「思考气泡」，让用户知道主脑在思考而非死机（14.56s 延迟修复） */
    intentThinking: false,
    /** P0：意图结构化产物（目标 / 必须满足 / 禁止 / 验收标准 / 未确定项） */
    taskSpec: null as TaskSpec | null,
    /**
     * 本轮意图契约：用户澄清后由 clarifyContract 生成，
     * 执行 prompt（修复闭环）与构建验收共用同一份，杜绝两套口径。
     */
    intentContract: null as IntentContract | null,
    /** P2：最近几轮真实需求（对话上下文，供副脑消歧义 + 记忆主题加权），去重、最多 5 条 */
    recentDialogue: [] as string[],
    /** P0-1：理解回显（我理解你要…），澄清卡与日志共用 */
    intentEcho: null as IntentEcho | null,
    /** P0-2：当前真正缺失的槽位（content 优先），澄清只问缺的 */
    intentSlots: [] as SlotId[],
    /** P0-8 多轮会话槽位表：跨轮保留已确认的语言 / 形态 / 功能，支撑「再大一点」 */
    intentSlotState: null as IntentSlotState | null,
    /** P0-9 决策可观测：最近一次意图判定依据（需求卡展示「为什么这么判」） */
    intentTrace: null as IntentTrace | null,
    /** 意图唯一事实源：动作/语言/语义/排除项一处收敛，供执行层与验收层共同消费 */
    intentIR: null as UnifiedIntentIR | null,
    /** 最近一次真实模型返回的多步骤任务草稿；本地兜底不会编造任务。 */
    intentTasks: [] as IntentTaskDraft[],
  }),
  getters: {
    promptBlock: (s): string => (s.spec ? buildPromptBlock(s.spec) : ""),
    /** P0：注入系统协议的任务规格块（空 = 尚未结构化） */
    taskSpecBlock: (s): string => (s.taskSpec ? toPromptBlock(s.taskSpec) : ""),
    /** 是否允许向 Prompt 注入降级约束：设置总开关 或 本轮明确选择降级 */
    shouldDegrade: (s): boolean => s.forceDegrade || s.degradeOnce,
    /** Qt 被阻断：发送前可据此把 cpp_qt 技能降级为 Win32 GUI */
    qtUnavailable: (s): boolean => {
      const qt = s.spec?.checks.find((c) => c.id === "qt");
      return !!qt && qt.state === "blocked";
    },
    /** 熔断时的友好提示：区分「环境已配置但不通」与「环境缺失」 */
    fuseHint: (s): string => {
      const failed = (s.spec?.checks ?? []).filter((c) => s.lastFailIds.includes(c.id));
      const blocked = failed.find((c) => c.state === "blocked");
      if (blocked) return `${blocked.name} 当前不可用（${blocked.detail}），建议先配置环境或改用替代方案。`;
      const env = failed.find((c) => DEP_META[c.id]?.kind === "env" && c.state === "available");
      if (env) {
        return `${env.name} 环境已配置但仍无法编译，请检查环境路径，或导出代码到 Visual Studio 继续开发。`;
      }
      if (failed.length) {
        return `${failed.map((c) => c.name).join("、")} 无法在当前环境编译，建议配置环境或导出到 Visual Studio 继续开发。`;
      }
      return "该需求依赖高级系统库，当前平台暂不支持。建议使用 Visual Studio 或补充本地环境后编译。";
    },
  },
  actions: {
    envState(): EnvState {
      const has = (id: string) => this.deployed.includes(id);
      return {
        qt: this.qtReady,
        opencv: this.opencvReady || has("opencv"),
        ffmpeg: this.ffmpegReady || has("ffmpeg"),
        whisper: has("whisper"),
        qtRoot: this.qtRoot,
        opencvRoot: this.opencvRoot || (has("opencv") ? "toolchains/（一键部署）" : ""),
        ffmpegRoot: this.ffmpegRoot || (has("ffmpeg") ? "toolchains/（一键部署）" : ""),
      };
    },

    /** 按当前环境 + 降级决策重建能力清单（部署 / 降级 / 切语言后立即生效） */
    rebuildChecks(): void {
      const spec = this.spec;
      if (!spec) return;
      const checks = buildCapChecks(
        spec.language,
        spec.deps,
        this.envState(),
        NET_RE.test(spec.goal),
        this.shouldDegrade,
      );
      this.spec = { ...spec, checks, feasibility: feasibilityOf(checks) };
      this.refreshTaskSpec();
    },

    /**
     * P0-1：按最新 spec / 意图决策重建 TaskSpec。
     * 语言改判、部署 / 降级、环境缺失、编译归因后都必须调用，否则 Prompt 里的验收标准会过期。
     */
    refreshTaskSpec(): void {
      const spec = this.spec;
      if (!spec) {
        this.taskSpec = null;
        return;
      }
      const skillName = useSkillsStore().current;
      this.taskSpec = buildTaskSpec(spec.goal, {
        language: spec.language,
        ui: uiTypeFromSkill(skillName) || this.intentDecision?.ui_type || uiTypeFromLang(spec.language, spec.goal),
        domain: domainFromText(spec.goal) || this.intentDecision?.domain || "",
        deliverable: spec.deliverable,
        deps: spec.deps,
        gui: spec.gui,
        confidence: this.intentDecision?.confidence ?? this.taskSpec?.confidence,
        source: this.intentDecision?.source ?? this.taskSpec?.source,
        unavailableDeps: spec.checks.filter((c) => c.state !== "available").map((c) => c.name),
      });
    },

    /**
     * 记录 / 清空本轮意图契约（澄清答案契约化的落点）。
     * 只在澄清闸门与中途 ask_user 回写时调用；普通需求不设置，验收回退到按原话生成。
     */
    setIntentContract(contract: IntentContract | null): void {
      this.intentContract = contract;
    },

    /**
     * 前置环境嗅探：缺库时挂起当前任务，等用户在部署弹窗里做选择。
     * 返回 "deploy" = 用户要装环境（调用方随后按真实环境重建清单）；
     * 返回 "degrade" = 用户拒绝部署（调用方标记本轮降级）。
     */
    askDeploy(check: CapCheck): Promise<"deploy" | "degrade"> {
      const meta = DEPLOY_META[check.id] ?? { libName: check.id };
      this.deployAsk = {
        id: check.id,
        name: check.name,
        libName: meta.libName,
        sizeMB: meta.sizeMB,
      };
      return new Promise((resolve) => {
        // 单槽 resolver（前端 F5）：并发 askDeploy 时后一次会覆盖前一次，导致前一个
        // promise 永久悬挂（analyze 卡死、busy 不释放、弹窗回包只唤醒后一次）。
        // 先取出旧回调并以 degrade 兜底唤醒，再装新 resolver。
        const stale = takeDeployResolver();
        stale?.("degrade");
        setDeployResolver(resolve);
      });
    },

    /** 部署弹窗回传用户选择（只负责唤醒挂起的 analyze，不直接改环境） */
    answerDeploy(choice: "deploy" | "degrade"): void {
      this.deployAsk = null;
      const fn = takeDeployResolver();
      fn?.(choice);
    },

    /** 一键部署成功：记住该库已就位，按新环境重建清单（此后按真实完整代码编译，绝不降级） */
    markDeployed(id: string): void {
      if (!this.deployed.includes(id)) {
        this.deployed = [...this.deployed, id];
        localStorage.setItem(LS_DEPLOYED, JSON.stringify(this.deployed));
      }
      this.rebuildChecks();
    },

    /** 用户拒绝部署：本轮改为降级，重建清单让下一轮 Prompt 带上降级约束 */
    markDegraded(): void {
      this.degradeOnce = true;
      this.rebuildChecks();
    },

    /** 设置页「强制降级」开关（默认关：优先引导部署环境） */
    setForceDegrade(on: boolean): void {
      this.forceDegrade = on;
      localStorage.setItem(LS_FORCE_DEGRADE, on ? "1" : "0");
      this.rebuildChecks();
    },

    /**
     * P2：记一轮真实需求进对话上下文（去重、最多 5 条，最新在尾）。
     * 供副脑消歧义（route_intent context）与记忆主题加权（memoryDominantLanguage）。
     * 只记用户亲口发的需求，不记「澄清回写」变体，避免污染历史。
     */
    rememberDialogue(text: string): void {
      const t = (text || "").trim();
      if (!t) return;
      const next = this.recentDialogue.filter((x) => x !== t);
      next.push(t);
      this.recentDialogue = next.slice(-5);
    },

    /**
     * 三层叠加意图路由：组装上下文（技能挂载 / 预览代码 / 历史记忆），
     * 调副脑（第三层）拿强制 JSON 判断，再经 decideIntent 组合出最终语言。
     * 副脑不可用（断网/未启用）时 routeIntent 已在 Rust 端回退本地关键词，
     * 前端 decideIntent 再叠加上下文锚定与记忆唤醒，绝不让意图判断落空。
     * P2：把之前几轮需求作为对话上下文传给副脑，用于多轮消歧义（「刚才那个方案」）。
     */
    async resolveIntent(
      text: string,
      opts?: { brainOnly?: boolean },
    ): Promise<IntentDecision> {
      const skills = useSkillsStore();
      // P0-9 决策可观测：从入口开始计时（含二次模型调用 / 网页兜底）
      const t0 = Date.now();
      // 意图拆解在途（路由 + 兜底可能数秒），让 UI 显示「主脑思考中」
      this.intentThinking = true;
      // 开发者模式「直走 API」：只问副脑（本身走 API 通道），
      // 绝不降级到免费池（单轮预算 50s）/ 网页 AI（45s）——那两条是
      // 儿童/专业模式（网页 + 免费池）专属。副脑也要硬超时，防止慢网关拖住。
      const brainOnly = opts?.brainOnly === true;
      const BRAIN_ONLY_TIMEOUT_MS = 8000;
      // 免费池拥堵提示：只在真正开始调用免费池后才挂 3s 定时器。
      // 不能像以前那样在 resolveIntent 开头无条件启动——开发者模式 brainOnly
      // 根本不走免费池，但副脑有 8s 硬超时，3s 提示会先弹出来，用户看到
      // 「当前免费模型拥挤」却明明选了 API 直连（实测误报，见 2026-12-05 截图）。
      let congestedNotice: ReturnType<typeof setTimeout> | null = null;
      let freePoolTried = false;
      const notify = (msg: string, ms: number) => {
        try {
          useToastStore().push(msg, ms);
        } catch {
          // 单测/无 Pinia 环境不因提示中断意图判定
        }
      };
      try {
        // P0-3：先归一化 + 否定/对比归约 + 指代消解，再交给规则/副脑。
        // 「不是网页，要能双击运行的 exe」「刚才那个改成深色」都在这里变成可判断的文本。
        const normalized = normalizeIntentText(text);
        const contrast = resolveContrast(normalized);
        // P0-8：是不是「接着上一轮改」的跟进轮（再大一点 / 换成深色）——槽位表只在这类轮次注入
        const followUp = needsContext(contrast.text);
        const effective = resolveAnaphora(contrast.text, this.recentDialogue);
        // 第三层：副脑推理（判断权交给 API；失败/异常静默，由 decideIntent 兜底）
        // P2：传入之前几轮真实需求（排除当前这条）作为多轮消歧义上下文
        const dialogue = this.recentDialogue.filter((x) => x.trim() !== text.trim()).join("\n");
        // P0-6：同类需求曾被用户纠正过的样本一并注入（按项目隔离），few-shot 防重犯。
        const feedback = buildIntentFeedbackContext(effective, {
          scope: useProjectStore().root ?? "",
          limit: 3,
        });
        // 可观测：命中几条纠错样本 + 首条摘要（不额外请求，直接解析已生成的片段）
        const feedbackLines = feedback ? feedback.split("\n").filter((l) => l.startsWith("- ")) : [];
        const slotCtx = followUp ? slotsToContext(this.intentSlotState) : "";
        const context = [dialogue, feedback, slotCtx].filter(Boolean).join("\n");
        // 语义缓存命中：同样的句子 + 同样的上下文，10 分钟内不再重复打模型
        const cacheKey = intentCacheKey(effective, context);
        const cached = intentCache.get(cacheKey);
        const cacheHit = !!cached && Date.now() - cached.ts < INTENT_CACHE_TTL_MS;
        let brain: IntentResult | null = cacheHit ? cached!.brain : null;
        let freePool: IntentResult | null = cacheHit ? cached!.freePool : null;
        let webAi: IntentResult | null = cacheHit ? cached!.webAi : null;
        // 规则已能确定的纯寒暄/闲聊（「你好」P0 判 chat 90）不再走
        // 副脑 → 免费池 → 网页 AI 三轮网络兜底。免费池一轮总预算 50s、
        // 网页 AI 兜底 45s，开发者模式一句「你好」会因此卡近一分钟才吐字；
        // 直接落到本地决策，下游照常走纯对话通道，且 intentTasks 会被清空。
        const rulePureChat = isPureChatTurn(effective);
        if (!cacheHit && !rulePureChat) {
          try {
            // 副脑单次判定：本身走 API 通道（load_config 的 BaseURL/Model）。
            // brainOnly 时给它硬超时，慢网关不至于让开发者模式等 cfg.timeout 秒。
            const routePromise = api.routeIntent(effective, context || undefined);
            const r = brainOnly
              ? await Promise.race([
                  routePromise,
                  new Promise<null>((resolve) => setTimeout(() => resolve(null), BRAIN_ONLY_TIMEOUT_MS)),
                ])
              : await routePromise;
            if (r && typeof r === "object" && "ok" in r) brain = r;
          } catch {
            brain = null;
          }
          // ③.5 免 Key 免费池兜底（方案① · 架构师最高裁决）：只有真实副脑命中才跳过免费池；
          // source=local 即使带语言也只是本地降级，仍须尝试真实模型，不能提前收口。
          // 开发者模式直走 API，不降级到免费池（儿童/专业模式才走这条）。
          if (!brainOnly && (!brain || brain.source !== "brain" || !brain.language)) {
            freePoolTried = true;
            // 免费池真的开始跑了：超过 3s 未返回才提示拥挤（绝不误报 API 直连）
            congestedNotice = setTimeout(() => notify(POOL_CONGESTED_TEXT, 8000), 3000);
            try {
              const fr = await api.freePoolIntent(effective, context || undefined);
              if (fr && typeof fr === "object" && "ok" in fr) freePool = fr;
            } catch {
              freePool = null;
            }
          }
          // ③.6 网页 AI 兜底：免费网关/免费池全灭时，只要用户已挂载网页 AI，就还能做出真实判断。
          // 「网关全瘫 ≠ 智能全瘫」——网页还在，就不该被迫退回本地正则。
          // 开发者模式直走 API，不降级到网页 AI。
          //
          // ⚠️ 真机 12-06 06:14 重大修正：网页已挂载且用户可见时，**绝不能**拿它做意图分类。
          // 因为 brainAsk 是把「你是 WebToExeLhm 平台的意图理解 Agent…只输出一行 JSON」
          // 直接注入用户正在看的那个对话窗口 —— 用户亲眼能看到平台内部提示词，
          // 网页 AI 接着吐一行 {"action":"create",…} 被 RPA 当成「回复」去抓代码，
          // 于是连抓 3 次失败中止，用户的需求则根本没发出去（现场日志：670x336 注入 + 3 连 RPA 空转）。
          // 结论：网页车道里，意图分类只能靠 真实副脑 / 免费池 / 本地规则，不许动用户那根网线。
          const realBrainNow = !!brain && brain.source === "brain" && !!brain.language;
          const realPoolNow = !!freePool && freePool.source === "free-pool" && !!freePool.language;
          if (!brainOnly && !realBrainNow && !realPoolNow) {
            const { useWebchatStore } = await import("./webchat");
            const { useDevmodeStore } = await import("./devmode");
            const webchat = useWebchatStore();
            // 网页是用户正在看的对话窗口（专业/儿童模式）→ 禁止污染，直接放弃网页意图通道
            const webIsUserFacing = webchat.mounted && !useDevmodeStore().enabled;
            if (webIsUserFacing) {
              webAi = null;
              notify("主脑与免费池暂不可用：本轮意图按本地规则判定（不改动你的网页对话）", 6000);
            } else {
              try {
                // 开发者模式默认不挂网页，这里按需后台挂载（隐藏），否则会误判成「没有网页可兜底」
                if (!webchat.mounted) {
                  await webchat.attach(true);
                }
                if (webchat.mounted) {
                  notify("免费模型不可用，正在改用网页 AI 兜底判断…", 8000);
                  const raw = await webchat.brainAsk(buildWebAiIntentPrompt(effective, context || undefined), 45000);
                  webAi = parseWebAiIntent(raw);
                }
              } catch {
                webAi = null;
              }
            }
          }
          // 只缓存真实模型命中：本地降级结果不缓存，避免把「当时不可用」冻结 10 分钟
          const realHit =
            brain?.source === "brain" ||
            freePool?.source === "free-pool" ||
            (!!webAi && !!webAi.language);
          if (realHit) {
            if (intentCache.size >= INTENT_CACHE_MAX) {
              let oldestKey = "";
              let oldestTs = Infinity;
              intentCache.forEach((v, k) => {
                if (v.ts < oldestTs) {
                  oldestTs = v.ts;
                  oldestKey = k;
                }
              });
              if (oldestKey) intentCache.delete(oldestKey);
            }
            intentCache.set(cacheKey, { brain, freePool, webAi, ts: Date.now() });
          }
        }
        // 第一层：上下文锚定（manual 模式 = 用户锁定技能；auto 模式 = 预览代码强信号）
        const contextLang = skills.mode === "manual" ? skills.language : null;
        const previewCode = usePreviewStore().code || "";
        const previewLang = previewCode ? detectCodeLanguage(previewCode) : null;
        // 第二层：历史记忆主导语言（技能偏好 + 最近对话主题共同加权 → 模棱两可词兜底）
        const memoryLang = memoryDominantLanguage(this.recentDialogue);
        const decision = decideIntent(effective, {
          contextLang,
          contextSkill: skills.mode === "manual" ? skills.current : undefined,
          previewLang,
          memoryLang,
          brain,
          freePool,
          webAi,
        });
        // 模型链动作裁决（补漏）：三路真实模型的动作语义按「主模型 > 免费池 > 网页 AI > 本地」
        // 收敛成一份，主模型真实命中即封顶，下游不得覆盖；弱判（<55）视为没判出，继续降级。
        const actionHint = pickBrainActionHint([brain, freePool, webAi]);
        decision.actionHint = actionHint;
        // 不静默降级：尝试过真实模型但没命中，且最终靠本地/记忆兜底时，必须明示。
        const realModelHit =
          decision.source === "brain" ||
          decision.source === "free-pool" ||
          decision.source === "web-ai";
        const explicitUserAnchor = decision.confidence >= 70 && decision.source !== "memory";
        if (freePoolTried && !realModelHit && !explicitUserAnchor) {
          notify(POOL_DEGRADED_TEXT, 9000);
        }
        this.intentDecision = decision;
        this.intentTasks = brain?.tasks?.length
          ? brain.tasks
          : freePool?.tasks?.length
            ? freePool.tasks
            : (webAi?.tasks ?? []);
        // 副脑结果并入动作分类：routeSkill / 日志直接用这一份，不再各自重跑纯规则
        // 用模型链裁决结果（不是只喂副脑），免费池 / 网页 AI 的动作语义不再丢失
        this.intentAction = classifyIntent(effective, actionHint ?? decision.brain);
        this.intentActionSource = actionHint?.source ?? null;
        this.intentSource = decision.source;
        // 【置信度校准 ⑤】模型自评 confidence 不是真实准确率，平台不能拿 55/70/90 当校准阈值。
        // 用与本次需求最像的历史纠错样本做证据加权：同类需求曾被用户纠正过 → 降置信度逼出
        // 澄清/追问，而不是硬开工。只降不拔高，保留模型主体地位（不代替模型判断）。
        if (this.intentAction && this.intentAction.confidence >= 55) {
          const scope = useProjectStore().root ?? "";
          const feedbackSamples = retrieveIntentFeedback(effective, { scope, limit: 3 });
          if (feedbackSamples.length) {
            const calibrated = calibrateIntentConfidence(
              this.intentAction.confidence,
              effective,
              feedbackSamples,
            );
            if (calibrated < this.intentAction.confidence) {
              const before = this.intentAction.confidence;
              this.intentAction = {
                ...this.intentAction,
                confidence: calibrated,
                needsClarify: calibrated < 70,
              };
              useLogStore().push(
                "ORCHESTRATOR",
                `⚖️ 置信度校准：命中 ${feedbackSamples.length} 条历史纠错样本，${before}→${calibrated}（逼出澄清）`,
                "warn",
              );
            }
          }
        }
        // P0-1/P0-2：生成理解回显与缺口清单（澄清只问缺的槽位）。
        const echo = buildIntentEcho({
          text: effective,
          originalText: text,
          language: decision.language,
          uiType: decision.ui_type,
          action: this.intentAction?.action,
          agent: webAi
            ? {
                goal: webAi.goal,
                language: webAi.language,
                ui_type: webAi.ui_type,
                domain: webAi.domain,
                features: webAi.features,
                constraints: webAi.constraints,
                missing_slots: webAi.missing_slots as SlotId[],
              }
            : brain &&
                (brain.goal ||
                  brain.features?.length ||
                  brain.constraints?.length ||
                  brain.missing_slots?.length)
              ? {
                  goal: brain.goal,
                  language: brain.language,
                  ui_type: brain.ui_type,
                  domain: brain.domain,
                  features: brain.features,
                  constraints: brain.constraints,
                  missing_slots: (brain.missing_slots ?? []) as SlotId[],
                }
              : null,
        });
        this.intentEcho = echo;
        this.intentSlots = echo.missing;
        // P0-8：把本轮结果并进跨轮槽位表（跟进轮沿用旧槽位，只更新被明确改变的字段）
        this.intentSlotState = mergeIntentSlots(this.intentSlotState, {
          text: effective,
          action: this.intentAction?.action,
          language: decision.language,
          uiType: decision.ui_type,
          features: echo.features,
          constraints: echo.constraints,
          project: useProjectStore().root ?? "",
          followUp,
        });
        // P0-9：把判定依据留痕，需求卡直接展示「来源 / 置信 / 耗时 / 命中样本」
        this.intentTrace = {
          text: effective.slice(0, 80),
          source: decision.source,
          confidence: decision.confidence,
          dims: {
            language: decision.language_conf,
            domain: decision.domain_conf,
            uiType: decision.ui_type_conf,
          },
          elapsedMs: Date.now() - t0,
          cacheHit,
          feedbackHits: feedbackLines.length,
          feedbackSample: feedbackLines[0] ?? "",
          slotUsed: !!slotCtx,
          missing: this.intentSlots,
          channel: { brain: !!brain, freePool: !!freePool, webAi: !!webAi },
          ts: Date.now(),
        };
        // 【智能对齐 · 修复2】构建意图唯一事实源：把规则裁决 + 副脑语义 + 用户回显
        // 收敛为一份 IR，强制走归一化/否定对比/指代消解。执行 prompt 与验收
        // 从同一份取值，杜绝「动作一套、语言一套、契约又一套」的漂移。
        this.intentIR = buildUnifiedIntentIR({
          raw: effective,
          action: this.intentAction?.action ?? "",
          language: decision.language,
          uiType: decision.ui_type,
          domain: decision.domain,
          intentType: decision.intent_type,
          source: decision.source,
          confidence: decision.confidence,
          agent: brain ?? webAi ?? null,
          echo: this.intentEcho,
          recent: this.recentDialogue,
        });
        return decision;
      } finally {
        if (congestedNotice) clearTimeout(congestedNotice);
        // 意图拆解完成/异常：收起思考气泡（无论命中/降级/异常）
        this.intentThinking = false;
      }
    },

    /**
     * 分析需求：结构化 + 能力探测 + 三态决策。
     * langOverride 用于开发者模式（语言由终端选择，而不是从文本推断）。
     */
    async analyze(text: string, langOverride?: CodeLanguage): Promise<void> {
      const clean = text.trim();
      if (!clean) {
        this.spec = null;
        this.taskSpec = null;
        this.intentEcho = null;
        this.intentSlots = [];
        return;
      }
      // 新需求 = 新决策：上一轮的澄清契约不延续（澄清闸门会在 analyze 之后重新写入）
      this.intentContract = null;
      // 新需求 = 新决策：上一轮弹窗里的「强制降级」不延续（设置总开关除外）
      this.degradeOnce = false;
      let ext: ExtEnvInfo[] = [];
      let qt: { qtRoot: string } | null = null;
      try {
        ext = await api.getExtEnvs();
      } catch {
        ext = [];
      }
      try {
        qt = await api.getQtEnv();
      } catch {
        qt = null;
      }
      const ocv = ext.find((e) => e.id === "opencv");
      const ff = ext.find((e) => e.id === "ffmpeg");
      this.qtReady = !!qt?.qtRoot;
      this.qtRoot = qt?.qtRoot ?? "";
      this.opencvReady = ocv?.configured === true;
      this.opencvRoot = ocv?.root ?? "";
      this.ffmpegReady = ff?.configured === true;
      this.ffmpegRoot = ff?.root ?? "";

      const skills = useSkillsStore();
      // 三层叠加认知架构：上下文锚定 > 副脑推理 > 记忆唤醒 > 本地正则。
      // 开发者模式指定（langOverride）永远最高优先级；否则走三层叠加决策。
      const decision = langOverride
        ? {
            language: langOverride,
            intent_type: "code" as const,
            ui_type: uiTypeFromLang(langOverride, clean),
            domain: domainFromText(clean) || ("" as const),
            source: "local" as const,
            brain: null,
            // 开发者模式：语言由终端硬性指定，置信度拉满，绝不触发澄清弹窗
            confidence: 100,
            ...dimConfs("explicit", domainFromText(clean) || "", uiTypeFromLang(langOverride, clean)),
          }
        : await this.resolveIntent(clean);
      const dashboardWeb = isDashboardRequirement(clean);
      // 大屏/看板/驾驶舱天生 web 载体：语言与交付形态按 HTML 走，压住副脑/记忆/项目文件带来的 cpp 惯性
      const language: CodeLanguage = dashboardWeb ? "html" : decision.language;
      const deps = detectRequirementDeps(clean);
      const gui = language === "cpp" && GUI_RE.test(clean);
      const network = NET_RE.test(clean);
      const checks = buildCapChecks(language, deps, this.envState(), network, this.shouldDegrade);
      this.spec = {
        goal: clean,
        language,
        domain: decision.domain || domainFromText(clean),
        deliverable: deliverableOf(language, gui, skills.current),
        gui,
        deps,
        checks,
        notes: [],
        feasibility: feasibilityOf(checks),
      };
      // 大屏题材：意图卡/日志同步显示 web + html，避免「我理解的需求」仍写成 Windows 桌面程序
      this.intentDecision = dashboardWeb
        ? { ...decision, language: "html", ui_type: "web" }
        : decision;
      // 副脑结果并入动作分类：routeSkill / 日志直接用这一份，不再各自重跑纯规则
      this.intentAction = classifyIntent(clean, decision.actionHint ?? decision.brain);
      this.intentActionSource = decision.actionHint?.source ?? null;
      // 【语义接住 · 执行侧】intentAction 已带 domain/features/constraints/target（副脑理解），
      // 必须灌进 spec——否则执行层拿到的规格对象没有这些字段，功能点/约束/产物名只停留在
      // 回显、进不了生成提示词（真机「3D迷宫要通关动画」的 features 曾在执行层丢失）。
      if (this.intentAction) {
        this.spec.features = this.intentAction.features ?? this.spec.features;
        this.spec.constraints = this.intentAction.constraints ?? this.spec.constraints;
        if (this.intentAction.target) this.spec.target = this.intentAction.target;
      }
      // P0-1/P0-2：开发者模式硬指定语言时也要有理解回显（缺口照常计算）
      const echo = buildIntentEcho({
        text: normalizeIntentText(clean),
        originalText: clean,
        language: decision.language,
        uiType: decision.ui_type,
        action: this.intentAction?.action,
      });
      this.intentEcho = echo;
      this.intentSlots = echo.missing;
      // 开发者模式（终端硬指定语言）不经过 resolveIntent：这里补一条可观测留痕 + 槽位合并
      if (langOverride) {
        this.intentSlotState = mergeIntentSlots(this.intentSlotState, {
          text: clean,
          action: this.intentAction?.action,
          language,
          uiType: decision.ui_type,
          features: echo.features,
          constraints: echo.constraints,
          project: useProjectStore().root ?? "",
        });
        this.intentTrace = {
          text: normalizeIntentText(clean).slice(0, 80),
          source: "local",
          confidence: decision.confidence,
          dims: {
            language: decision.language_conf,
            domain: decision.domain_conf,
            uiType: decision.ui_type_conf,
          },
          elapsedMs: 0,
          cacheHit: false,
          feedbackHits: 0,
          feedbackSample: "",
          slotUsed: false,
          missing: echo.missing,
          channel: { brain: false, freePool: false, webAi: false },
          ts: Date.now(),
        };
      }
      // 常用任务画像：只统计真实进入需求分析的任务，作为「能力升级 / 推荐安装」的唯一依据。
      // 同一句需求重复 analyze（语言校正 / 澄清重跑）由 store 内部 5 分钟去重。
      try {
        useTaskProfileStore().record({
          goal: clean,
          domain: decision.domain || domainFromText(clean),
          uiType: decision.ui_type,
          language,
        });
      } catch {
        /* 画像只是推荐依据，失败绝不影响任务主流程 */
      }
      // P0-1 意图结构化：把「语言 / UI / 依赖 / 能力三态 / 置信度」压成可验收的 TaskSpec。
      // TaskSpec 只是路由结果的上层产物，不改变原有决策；发送前由 buildProtocol 注入 Prompt。
      this.refreshTaskSpec();
      this.lastFailIds = [];
      // 正常分析完成后默认收起：只在右侧保留一条窄条，绝不挤压代码预览区
      this.visible = false;
      // 前置环境嗅探（核心顺序）：缺库先挂起任务问用户「部署 or 降级」，
      // 绝不默认注入降级约束；只有用户拒绝部署（或设置里强制降级）才允许阉割代码。
      const pending = checks.find((c) => c.state === "pending");
      if (pending && !this.shouldDegrade) {
        const choice = await this.askDeploy(pending);
        if (choice === "deploy") this.markDeployed(pending.id);
        else this.markDegraded();
      }
    },

    /** 技能路由完成后校正语言（自动模式可能把需求判成 H5 / Python） */
    applyLanguage(language: CodeLanguage): void {
      const spec = this.spec;
      if (!spec || spec.language === language) return;
      const skillName = useSkillsStore().current;
      const checks = buildCapChecks(
        language,
        spec.deps,
        this.envState(),
        NET_RE.test(spec.goal),
        this.shouldDegrade,
      );
      const gui = language === "cpp" && GUI_RE.test(spec.goal);
      const deliverable = deliverableOf(language, gui, skillName);
      this.spec = {
        ...spec,
        language,
        gui,
        deliverable,
        checks,
        feasibility: feasibilityOf(checks),
      };
      // P0-1：技能路由把语言改判成 H5 / Python 时，TaskSpec 必须同步重建，
      // 否则 Prompt 里的验收标准仍停留在旧语言（例如让 H5 去通过 g++ 编译）。
      this.refreshTaskSpec();
    },

    /** 构建时直接报「环境未配置」：把对应依赖标为阻断，并给出配置指引 */
    markEnvMissing(code: string): void {
      const spec = this.spec;
      if (!spec) return;
      const ids = code === "MISSING_QT_ENV" ? ["qt"] : ["opencv", "ffmpeg"];
      let changed = false;
      const checks = spec.checks.map((c) => {
        if (!ids.includes(c.id)) return c;
        changed = true;
        return {
          ...c,
          state: "blocked" as CapState,
          detail: "构建阶段检测到该环境未配置",
          plan: `请到「设置 → 环境向导」配置 ${DEP_META[c.id]?.name ?? c.id} 后重新发送需求`,
        };
      });
      if (!changed) return;
      const note = `构建时检测到环境未配置（${code}），已暂停自动重试`;
      const notes = spec.notes.includes(note) ? spec.notes : [...spec.notes, note];
      this.spec = { ...spec, checks, notes, feasibility: feasibilityOf(checks) };
      this.refreshTaskSpec();
      this.visible = true;
    },

    /**
     * 编译报错归因：缺头文件 / undefined reference → 反查依赖清单。
     * 已配置 → 说明平台会自动补 -I/-L；未配置 → 切换降级方案，下一轮 Prompt 生效。
     */
    noteBuildError(detail: string): BuildDepNote {
      const spec = this.spec;
      const empty: BuildDepNote = { touched: false, configured: false, degraded: false, names: [] };
      if (!spec || !detail.trim()) return empty;

      const found = new Set<string>();
      if (/opencv2\//i.test(detail) || /undefined reference to `[^\n]*cv::/i.test(detail)) {
        found.add("opencv");
      }
      if (/libav(codec|format|util|swscale)|undefined reference to `[^\n]*av(codec|format|util)_/i.test(detail)) {
        found.add("ffmpeg");
      }
      if (/mmdeviceapi|audioclient|IAudioClient|IMMDevice/i.test(detail)) found.add("wasapi");
      if (/whisper\.h|whisper_|undefined reference to `[^\n]*whisper/i.test(detail)) found.add("whisper");
      if (/QtCore|QtWidgets|QtGui|QApplication|QWidget|undefined reference to `[^\n]*Q[A-Z]/i.test(detail)) {
        found.add("qt");
      }

      // 未命中的缺失头文件：交给平台依赖自寻址，卡片只做备注
      if (found.size === 0) {
        const missing = [...detail.matchAll(/fatal error:\s*([^\s:]+):\s*No such file or directory/gi)].map(
          (m) => m[1],
        );
        const header = missing.find((h) => !/opencv2|libav|whisper|mmdeviceapi|audioclient/i.test(h));
        if (!header) return empty;
        const note = `缺失头文件 ${header}：平台会先自动寻址下载 MinGW 兼容包，失败后再降级`;
        if (spec.notes.includes(note)) return empty;
        this.spec = { ...spec, notes: [...spec.notes, note] };
        this.visible = true;
        return { touched: true, configured: false, degraded: false, names: [header] };
      }

      const names: string[] = [];
      let configured = false;
      let degraded = false;
      let touched = false;
      this.lastFailIds = [...found];
      const notes = [...spec.notes];
      const pushNote = (note: string) => {
        if (notes.includes(note)) return;
        notes.push(note);
        touched = true;
      };

      for (const id of found) {
        const meta = DEP_META[id];
        if (!meta) continue;
        names.push(meta.name);
        const isConfigured =
          (id === "qt" && this.envState().qt) ||
          (id === "opencv" && this.envState().opencv) ||
          (id === "ffmpeg" && this.envState().ffmpeg) ||
          (id === "whisper" && this.envState().whisper);
        if (isConfigured) {
          configured = true;
          pushNote(`${meta.name} 环境已配置：编译会自动追加 include/lib，若仍缺头文件请检查环境路径`);
        } else {
          degraded = true;
          // 后置兜底顺序：编译器报缺库 → 先暂停降级，等部署弹窗（missing_env_detected）问用户；
          // 用户点「强制降级」后 markDegraded() 会把这里改成真正的降级约束。
          pushNote(`${meta.name} 不可用：已暂停降级，先询问是否一键部署环境`);
        }
      }

      const deps = [...new Set([...spec.deps, ...found])];
      const checks = buildCapChecks(
        spec.language,
        deps,
        this.envState(),
        NET_RE.test(spec.goal),
        this.shouldDegrade,
      );
      const feasibility = feasibilityOf(checks);
      if (
        notes.length !== spec.notes.length ||
        deps.length !== spec.deps.length ||
        feasibility !== spec.feasibility
      ) {
        this.spec = { ...spec, deps, checks, notes, feasibility };
        this.refreshTaskSpec();
        this.visible = true;
        touched = true;
      }
      return { touched, configured, degraded, names };
    },

    clear(): void {
      this.spec = null;
      this.taskSpec = null;
      this.visible = false;
      this.lastFailIds = [];
      this.intentTrace = null;
    },
  },
});
