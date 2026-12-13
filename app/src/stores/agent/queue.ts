// agent store 的「任务队列」action 簇。
// 工厂返回方法对象，主 store actions 里 `...createQueueActions()` 展开——
// 方法用 this 运行时绑定（Pinia 注入 store 实例），公开 API 与跨簇互调均不受影响。
import { useLogStore } from "../log";
import { useOrchestratorStore } from "../orchestrator";

/** 本簇用到的 store 上下文（仅声明所需成员，避免依赖 agent.ts 类型造成循环） */
export interface QueueCtx {
  queue: string[];
  queueTotal: number;
  clearQueue(): void;
  runQueueHead(): Promise<boolean>;
}

export function createQueueActions() {
  return {
    /** 任务队列：接收多段需求，队首立即执行，其余排队（前一个出 exe 后自动接力） */
    async enqueue(this: QueueCtx, items: string[]): Promise<boolean> {
      const list = items.map((s) => s.trim()).filter(Boolean);
      if (!list.length) return false;
      const log = useLogStore();
      this.queue = [...list];
      this.queueTotal = list.length;
      log.push("QUEUE", `已排入 ${list.length} 个任务，平台将无人值守依次执行`, "ok");
      return this.runQueueHead();
    },

    /** 队列进行中追加需求到队尾（队列运行期间输入框仍可发送） */
    appendQueue(this: QueueCtx, items: string[]) {
      const list = items.map((s) => s.trim()).filter(Boolean);
      if (!list.length) return;
      this.queue.push(...list);
      this.queueTotal += list.length;
      useLogStore().push(
        "QUEUE",
        `已追加 ${list.length} 个需求到队尾（队列累计 ${this.queueTotal} 个任务）`,
        "ok",
      );
    },

    /** 执行队首任务；派发失败则清空队列避免卡死 */
    async runQueueHead(this: QueueCtx): Promise<boolean> {
      const log = useLogStore();
      const current = this.queue[0];
      if (!current) {
        this.queueTotal = 0;
        return false;
      }
      const idx = this.queueTotal - this.queue.length + 1;
      const next = this.queue[1];
      // 技能路由统一交给 routeAndSend 里的 routeSkill（自动识别 / 手动锁定），
      // 队列每个任务都走同一套判断，不再单独切换
      log.push(
        "QUEUE",
        `当前 ${idx}/${this.queueTotal} 任务：${current}${next ? `，下一个：${next}` : "（最后一个）"}`,
        "ok",
      );
      const ok = await useOrchestratorStore().dispatch(current);
      if (!ok) {
        log.push("QUEUE", "任务派发失败，队列已停止并清空", "err");
        this.clearQueue();
      }
      return ok;
    },

    clearQueue(this: QueueCtx) {
      this.queue = [];
      this.queueTotal = 0;
    },
  };
}
