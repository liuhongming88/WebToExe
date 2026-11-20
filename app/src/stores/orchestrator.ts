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
import {
  classifyUserIntent,
  isPureChatTurn,
  useRequirementStore,
  type UserIntent,
} from "./requirement";
import { initialPlan as buildInitialPlan } from "./planEvolution";
import { useProjectStore } from "./project";
import { useChatStore } from "./chat";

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
  ANALYZE: "分析（注入项目上下文，纯文本答复）",
  CREATE: "创建（生成完整源码并构建）",
  MODIFY: "修改（保留现有源码，最小补丁）",
  BUILD: "构建（已有项目直接编译）",
};

/** 纯聊天回合的系统约束：只对话，绝不输出代码块或触发工具链 */
const CHAT_TURN_SYSTEM = [
  "【对话】用户这一轮没有要求执行开发任务，正常对话即可。",
  "风格：简体中文，直接给结论，像同事说话；一句话能说完就一句。",
  "禁止：复述用户原话、列「1./2.」问题清单、说明自己处于什么模式、输出 ``` 代码围栏、声称已写文件或已编译。",
  "只有确实缺一个无法自行判断的关键信息时才追问，最多一句；其余情况直接回答。",
].join("\n");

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
    /** 本轮是否已经降级重试过（仲裁用，当前骨架保持 false） */
    degraded: false,
    /** 最近一次仲裁结论，便于 UI / 日志追溯 */
    lastDecision: "" as "" | "abort" | "retry",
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
    /**
     * 唯一需求入口：分类 → 派发 requirement / skill / dep_fetch → 交给执行智能体。
     * 开发者模式直接转 API 流水线；其余一律走 agent.routeAndSend（含技能挂载）。
     */
    async dispatch(prompt: string): Promise<boolean> {
      const text = prompt.trim();
      if (!text) return false;
      const log = useLogStore();

      // ⓪ 代码图谱 MCP 需求：**平台自己装、自己跑**，绝不进"写盘 + 编译"流水线，
      //    也绝不交给网页 AI（它没有本地权限，实测只会回"请在终端执行 codegraph status"）。
      if (MCP_INTENT_RE.test(text)) return await this.runMcpIntent(text);

      log.push("ORCHESTRATOR", "👑 总控接管：正在为您拆解任务...", "info");
      // #22 统一优先级表：intent 是硬闸门，先判 intent 再决定要不要继续往下走。
      this.intent = classifyUserIntent(text);
      log.push("ORCHESTRATOR", `👑 意图判定：${INTENT_LABEL[this.intent]}`, "info");
      this.lastPrompt = text;
      this.running = true;
      this.degraded = false;
      this.lastDecision = "";
      this.phase = "analyzing";

      // 开发者模式：总控直接转交 API 流水线（开发者是主动模式，不做闲聊拦截）。
      const { useDevmodeStore } = await import("./devmode");
      if (useDevmodeStore().enabled) {
        this.phase = "generating";
        log.push("ORCHESTRATOR", "👑 代码生成中：已转交开发者工具闭环（toolRegistry 落盘 + 编译）", "info");
        void useDevmodeStore().generateWithTools(text);
        this.running = false;
        return true;
      }

      // #P0：闲聊/提问/确认 一律不进派发——硬闸门，优先级高于一切 taskKind / Plan v1。
      if (isPureChatTurn(text)) {
        log.push("ORCHESTRATOR", "💬 判定为闲聊 / 讨论：不建项目、不编译，只回复对话", "info");
        this.phase = "generating";
        await this.replyChat(text);
        this.running = false;
        return true;
      }

      // 只有 intent 明确是 CREATE/MODIFY/BUILD/ANALYZE 时才判 taskKind（chat 根本不需要）
      this.taskKind = classifyTask(text);
      log.push(
        "ORCHESTRATOR",
        `👑 任务类型判定：${KIND_LABEL[this.taskKind]}（最高优先级由总控掌握）`,
        "info",
      );

      // 派发 requirement：能力探测 + 三态决策（Qt / OpenCV / FFmpeg 等）
      try {
        await useRequirementStore().analyze(text);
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
        const seed = buildInitialPlan(taskSpec?.id ?? null, acceptance);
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
      log.push(
        "ORCHESTRATOR",
        "👑 代码生成中：已派发技能调度 Agent + 执行智能体，开始组装 Prompt…",
        "info",
      );
      const { useAgentStore } = await import("./agent");
      const agent = useAgentStore();
      agent.transientRetries = 0; // 新需求：瞬态重试预算重置
      const ok = await agent.routeAndSend(text);
      this.running = false;
      if (!ok) {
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
      log.push(
        "ORCHESTRATOR",
        "👑 仲裁结果：彻底中止本轮任务，已清空全部排队重试，状态机回到待命",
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
