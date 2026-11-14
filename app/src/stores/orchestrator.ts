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
import { useLogStore } from "./log";
import { useRequirementStore } from "./requirement";
import { initialPlan as buildInitialPlan } from "./planEvolution";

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
  /(界面|窗口|按钮|页面|布局|样式|gui|html|css|vue|react|小程序|游戏|动画|圆角|主题|配色|h5)/i;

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

      log.push("ORCHESTRATOR", "👑 总控接管：正在为您拆解任务...", "info");
      this.taskKind = classifyTask(text);
      this.lastPrompt = text;
      this.running = true;
      this.degraded = false;
      this.lastDecision = "";
      this.phase = "analyzing";
      log.push(
        "ORCHESTRATOR",
        `👑 任务类型判定：${KIND_LABEL[this.taskKind]}（最高优先级由总控掌握）`,
        "info",
      );

      // 开发者模式：总控直接转交 API 流水线。
      // 关键：绝不在这里调 requirement.analyze() —— 那会走一次不带 langOverride 的
      // LLM routeIntent（0.5–10s），而 devmode.generate 内部会再 analyze(req, langOverride)
      // 用终端硬指定语言把结果覆盖掉，等于第一次 LLM 完全白跑 + 双份环境探测 IPC。
      // 依赖阻塞日志交给 devmode 自己的 analyze 承担。
      const { useDevmodeStore } = await import("./devmode");
      if (useDevmodeStore().enabled) {
        this.phase = "generating";
        log.push("ORCHESTRATOR", "👑 代码生成中：已转交开发者工具闭环（toolRegistry 落盘 + 编译）", "info");
        // 问题②：开发者模式经 runModelToolLoop + toolRegistry（write_file / compile），
        // 不是纯文本聊天；工具闭环失败时 generateWithTools 内部自动回退纯 API 流水线。
        void useDevmodeStore().generateWithTools(text);
        this.running = false;
        return true;
      }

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

    /** 执行智能体的生命周期回报（编译失败 / 修复 / 完成等），驱动徽标状态 */
    note(phase: OrchestratorPhase) {
      this.phase = phase;
      if (phase === "done" || phase === "aborted" || phase === "idle") this.running = false;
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
