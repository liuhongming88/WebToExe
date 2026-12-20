// agent store 的「暂停/中止/模式硬隔离」action 簇：pause / hardAbort / suspendWebRuntime。
// 三者共用同一组收尾原语（stopTimers / stopWebCapture / clearQueue），
// 差别只在最终状态与是否保留队列——抽到这里让三处机械清理共用一份口径。
import { useLogStore } from "../log";
import { useBuildStore } from "../build";

/** 本簇用到的 store 上下文（仅声明所需成员，避免依赖 agent.ts 类型造成循环） */
export interface SuspendCtx {
  mode: string;
  phase: string;
  status: string;
  countdown: number;
  autoRunArmed: boolean;
  envRejectTimer: ReturnType<typeof setTimeout> | null;
  envRejectBusy: boolean;
  clarifyPending: boolean;
  clarifyResolve: ((choice: string | null) => void) | null;
  queue: string[];
  webGenerating: boolean;
  sentSeen: boolean;
  stopTimers(): void;
  stopWebCapture(): void;
  clearQueue(): void;
}

export function createSuspendActions() {
  return {
    /** 暂停并接管：切断延时/发送任务，恢复人工操作 */
    pause(this: SuspendCtx) {
      this.stopTimers();
      void this.stopWebCapture();
      const build = useBuildStore();
      if (build.busy) void build.cancel();
      this.mode = "manual";
      this.autoRunArmed = false; // 用户手动暂停：抓到代码也不再自动恢复托管
      this.phase = "paused";
      this.countdown = 0;
      this.status = "已暂停并接管：自动循环已停止";
      useLogStore().push("SYS", "已暂停并接管：自动循环已停止", "warn");
      if (this.queue.length > 0) {
        useLogStore().push("QUEUE", "已暂停接管：任务队列已清空", "warn");
        this.clearQueue();
      }
    },

    /**
     * 总控仲裁「彻底中止」：立即清空所有排队中的重试 / 队列任务，状态机回到 idle。
     * 只做机械清理（不弹通知、不唤自愈）—— Healer 是否动工由 Orchestrator 按原因决定，
     * 防止网络超时这类外部瞬态被误当成「代码受损」而去改写正常文件。
     */
    hardAbort(this: SuspendCtx) {
      this.stopTimers();
      void this.stopWebCapture();
      if (this.envRejectTimer !== null) {
        clearTimeout(this.envRejectTimer);
        this.envRejectTimer = null;
      }
      this.envRejectBusy = false;
      if (this.queue.length > 0) {
        useLogStore().push("QUEUE", `任务已彻底中止：清空排队重试（剩余 ${this.queue.length} 个）`, "warn");
      }
      this.clearQueue();
      this.mode = "manual";
      this.autoRunArmed = false;
      this.clarifyPending = false;
      this.clarifyResolve = null;
      this.phase = "idle";
      this.countdown = 0;
      this.status = "已终止：排队重试已全部清空";
    },

    /**
     * 模式硬隔离：切到纯 API（开发者终端）前挂起网页 RPA。
     * 网页侧的定时器、抓取、风控状态与 API 终端无关，必须全部停掉并清空瞬时字段；
     * 否则「网页状态异常或被风控」会残留在右侧状态栏，看起来像 API 模式串台。
     */
    suspendWebRuntime(this: SuspendCtx) {
      this.stopTimers();
      void this.stopWebCapture();
      if (this.envRejectTimer !== null) {
        clearTimeout(this.envRejectTimer);
        this.envRejectTimer = null;
      }
      this.envRejectBusy = false;
      this.mode = "manual";
      this.autoRunArmed = false;
      this.clarifyPending = false;
      this.clarifyResolve = null;
      this.clearQueue();
      this.webGenerating = false;
      this.sentSeen = false;
      this.phase = "idle";
      this.countdown = 0;
      this.status = "待命";
    },
  };
}
