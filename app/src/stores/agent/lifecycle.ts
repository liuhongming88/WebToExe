// agent store 的「任务生命周期收尾」action 簇：dismiss / stopTimers / stop。
// 工厂返回方法对象，主 store actions 里 `...createLifecycleActions()` 展开。
// stop 依赖失败归因（failureTriage）与队列清理，与簇内 stopTimers 联动。
import { useLogStore } from "../log";
import { useOrchestratorStore } from "../orchestrator";
import {
  classifyFailure,
  formatStrategyLine,
  noteStrategy,
  planRetry,
  saveStrategyStats,
  type FailureKind,
  type StrategyStats,
} from "../../utils/failureTriage";
import { notifyBuildResult, type AgentPhase } from "../agentPrompts";
import { isTransientFailure } from "../../utils/agentPromptBuild";
import { useEvoMetricsStore } from "../evoMetrics";

/** 本簇用到的 store 上下文（仅声明所需成员，避免依赖 agent.ts 类型造成循环） */
export interface LifecycleCtx {
  mode: string;
  phase: AgentPhase;
  status: string;
  countdown: number;
  autoRunArmed: boolean;
  sendBackstopSeq: number;
  timer: ReturnType<typeof setTimeout> | null;
  ticker: ReturnType<typeof setInterval> | null;
  transientTimer: number | null;
  transientRetries: number;
  lastFailureKind: "" | FailureKind;
  strategyStats: StrategyStats;
  originalRequirement: string;
  selfEvoCtx: { req: string; error: string; fixSummary: string } | null;
  queue: string[];
  routeAndSend(requirement: string): Promise<boolean>;
  clearQueue(): void;
  stopTimers(): void;
}

export function createLifecycleActions() {
  return {
    /** 收起终态监控面板（success / failed / paused） */
    dismiss(this: LifecycleCtx) {
      if (this.mode === "auto") return;
      this.phase = "idle";
      this.status = "待命：在中间网页提问即可开始";
      this.countdown = 0;
    },

    stopTimers(this: LifecycleCtx) {
      // 发送兜底（8s 后真实回车）必须随停止一起作废：否则失败停止后它仍会去按回车，
      // 把用户刚手动输入的新内容直接发出去（seq 对不上 → 定时器自行 return）。
      this.sendBackstopSeq += 1;
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      if (this.ticker) {
        clearInterval(this.ticker);
        this.ticker = null;
      }
      if (this.transientTimer !== null) {
        clearTimeout(this.transientTimer);
        this.transientTimer = null;
      }
    },

    stop(this: LifecycleCtx, phase: AgentPhase, status: string) {
      this.stopTimers();
      // 失败归因：先判定是哪类失败（超时 / 模型 / 参数 / 环境），再决定「原样重试还是换做法」，
      // 并累计策略战绩。环境缺失这类重试必败的直接停手，不再白等两轮；
      // 其余仍保留最多 2 次自动重试，但第二次的做法建议与第一次不同（不再把同一个坑踩两遍）。
      const kind = phase === "failed" ? classifyFailure(status) : "unknown";
      const plan = planRetry(kind, this.transientRetries + 1, 2);
      if (
        phase === "failed" &&
        this.originalRequirement &&
        this.transientRetries < 2 &&
        isTransientFailure(status) &&
        plan.action !== "stop"
      ) {
        this.transientRetries += 1;
        this.lastFailureKind = kind;
        this.strategyStats = noteStrategy(this.strategyStats, kind, false);
        saveStrategyStats(this.strategyStats);
        const n = this.transientRetries;
        const record = formatStrategyLine(this.strategyStats, kind);
        this.phase = "waiting";
        this.countdown = 0;
        this.status = `⚠ ${status}；归因=${kind}，${plan.advice}（${n}/2）${record ? ` · ${record}` : ""}`;
        useLogStore().push(
          "AGENT",
          `[WARN] ${status}；归因=${kind}，${plan.advice}，自动重试（${n}/2）${record ? ` · 战绩 ${record}` : ""}`,
          "warn",
        );
        useOrchestratorStore().note("repairing");
        this.transientTimer = window.setTimeout(() => {
          this.transientTimer = null;
          // routeAndSend 的防重入看 mode：先复位再重发，重试期间会重新 arm 回 auto
          this.mode = "manual";
          void this.routeAndSend(this.originalRequirement);
        }, 2500);
        return;
      }
      // 重试后成功：给上一轮归因记一胜（战绩要能回答「这类失败重试到底值不值」）
      if (phase === "success" && this.lastFailureKind) {
        this.strategyStats = noteStrategy(this.strategyStats, this.lastFailureKind, true);
        saveStrategyStats(this.strategyStats);
        this.lastFailureKind = "";
      }
      this.mode = "manual";
      // 只有「任务成功」或「用户主动取消」才算本轮托管真正结束；
      // failed 只是当前轮失败，网页可能仍在生成代码，抓到后仍要恢复托管并编译。
      if (phase === "success" || phase === "paused") this.autoRunArmed = false;
      this.phase = phase;
      this.countdown = 0;
      this.status = status;
      // 自进化评估：任务失败且本轮用过自进化修复 → 记一败。失败即丢弃反思上下文，
      // 避免陈旧 selfEvoCtx 污染下一轮成功（顺带修掉潜在陈旧上下文误触发自进化）。
      if (phase === "failed" && this.selfEvoCtx) {
        this.selfEvoCtx = null;
        useEvoMetricsStore().noteLoss();
      }
      // 总控徽标同步：成功 / 中止 / 暂停 由执行智能体回报给 Orchestrator
      const orch = useOrchestratorStore();
      if (phase === "success") orch.note("done");
      else if (phase === "failed") orch.note("aborted");
      else if (phase === "paused") orch.note("idle");
      // 构建彻底失败（含队列熔断）：弹系统通知提醒用户回来看日志
      if (phase === "failed") {
        void notifyBuildResult(false, 0);
      }
      // 队列中某个任务彻底失败：停止并清空队列，避免错误连环扩散
      if (phase === "failed" && this.queue.length > 0) {
        useLogStore().push(
          "QUEUE",
          `当前任务失败，队列已停止（剩余 ${this.queue.length} 个任务已清空）`,
          "err",
        );
        this.clearQueue();
      }
    },
  };
}
