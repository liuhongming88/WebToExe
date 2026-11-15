// 任务队列：忙时收下新需求而不是静默丢弃，并支持「取消当前任务」与「从断点续跑」。
//
// 设计取舍：
// 1) 队列只存「需求文本 + 状态」，不存执行上下文；执行一律回到 DevTerminal 的工具闭环，
//    避免再造一套执行器。
// 2) 取消是协作式的：置 cancelRequested 后，工具循环在下一轮开头检查 shouldStop 退出，
//    不会硬杀正在进行的编译（编译由 build store 自己的取消机制处理）。
// 3) 续跑不重放历史工具调用，只把「原需求 + 已完成的执行摘要」交回模型，
//    让它从中断处继续，避免重复写盘与重复构建。
import { defineStore } from "pinia";

export type QueuedTaskStatus = "queued" | "running" | "done" | "failed" | "canceled";

export interface QueuedTask {
  id: number;
  prompt: string;
  status: QueuedTaskStatus;
  /** 入队时间戳 */
  createdAt: number;
  /** 失败 / 取消原因 */
  reason?: string;
  /** 执行完成后回填的执行摘要（续跑时作为「已完成部分」） */
  summary?: string;
}

/** 队列上限：防止用户狂敲把内存撑爆 */
const MAX_QUEUE = 20;
/** 续跑时回灌的摘要上限（够模型锚定断点，不挤占输出预算） */
const RESUME_SUMMARY_CHARS = 800;

export const useTaskQueueStore = defineStore("taskQueue", {
  state: () => ({
    tasks: [] as QueuedTask[],
    seq: 0,
    /** 是否有取消请求（协作式：由 runner 轮询） */
    cancelRequested: false,
    /** 正在执行的任务 id（0 = 空闲） */
    activeId: 0,
    /** 最近一次被中断（取消 / 失败）的任务 id，用于续跑 */
    interruptedId: 0,
  }),
  getters: {
    /** 等待执行的任务（不含正在执行） */
    pending: (s) => s.tasks.filter((t) => t.status === "queued"),
    /** 当前正在执行的任务 */
    active: (s) => s.tasks.find((t) => t.id === s.activeId) ?? null,
    /** 可续跑的任务（被取消或失败） */
    resumable: (s) => s.tasks.find((t) => t.id === s.interruptedId) ?? null,
  },
  actions: {
    /** 入队；超过上限时丢弃最老的排队任务（保留正在执行的） */
    enqueue(prompt: string): QueuedTask | null {
      const text = String(prompt || "").trim();
      if (!text) return null;
      const task: QueuedTask = {
        id: ++this.seq,
        prompt: text,
        status: "queued",
        createdAt: Date.now(),
      };
      this.tasks.push(task);
      const queued = this.tasks.filter((t) => t.status === "queued");
      if (queued.length > MAX_QUEUE) {
        const drop = queued[0];
        this.tasks = this.tasks.filter((t) => t.id !== drop.id);
      }
      return task;
    },

    /** 取出下一个待执行任务并标记为 running */
    next(): QueuedTask | null {
      const t = this.tasks.find((x) => x.status === "queued");
      if (!t) return null;
      t.status = "running";
      this.activeId = t.id;
      this.cancelRequested = false;
      return t;
    },

    /** 标记执行结果；失败 / 取消的记录为可续跑 */
    finish(id: number, result: { ok: boolean; canceled?: boolean; reason?: string; summary?: string }) {
      const t = this.tasks.find((x) => x.id === id);
      if (this.activeId === id) this.activeId = 0;
      if (!t) return;
      if (result.canceled) {
        t.status = "canceled";
        t.reason = result.reason ?? "用户取消";
        t.summary = result.summary;
        this.interruptedId = id;
      } else if (result.ok) {
        t.status = "done";
        t.summary = result.summary;
      } else {
        t.status = "failed";
        t.reason = result.reason ?? "执行失败";
        t.summary = result.summary;
        this.interruptedId = id;
      }
    },

    /** 请求取消：runner 在下一轮开头检查 shouldStop 后退出 */
    requestCancel(reason = "用户取消") {
      this.cancelRequested = true;
      const active = this.active;
      if (active) active.reason = reason;
      // 排队中的任务直接取消，避免「点了停止还继续跑下一个」
      for (const t of this.tasks) {
        if (t.status === "queued") {
          t.status = "canceled";
          t.reason = "队列已取消";
          if (!this.interruptedId) this.interruptedId = t.id;
        }
      }
    },

    /** 工具循环每轮开头调用 */
    shouldStop(): boolean {
      return this.cancelRequested;
    },

    /**
     * 生成续跑需求：把中断任务的原需求 + 已完成摘要交回模型，从中断处继续。
     * 没有可续跑任务时返回 null。
     */
    buildResumePrompt(): string | null {
      const t = this.resumable;
      if (!t) return null;
      const summary = (t.summary ?? "").trim().slice(0, RESUME_SUMMARY_CHARS);
      return [
        "【续跑】继续上次被中断的任务，不要从头重写。",
        `原需求：${t.prompt}`,
        summary ? `已完成部分：\n${summary}` : "已完成部分：中断前尚未产生可用摘要。",
        "请先用 list_dir / read_file 确认当前代码状态，再从断点继续；已经完成的部分不要重复生成。",
      ].join("\n");
    },

    /** 续跑完成后清除中断标记，避免反复续跑同一个任务 */
    consumeResume() {
      this.interruptedId = 0;
    },

    /** 清空队列（不影响历史记录） */
    clear() {
      this.tasks = [];
      this.activeId = 0;
      this.interruptedId = 0;
      this.cancelRequested = false;
    },
  },
});
