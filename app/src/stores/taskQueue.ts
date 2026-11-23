// 任务队列：忙时收下新需求而不是静默丢弃，并支持「取消当前任务」与「从断点续跑」。
//
// 设计取舍：
// 1) 队列只存「需求文本 + 状态」，不存执行上下文；执行一律回到 DevTerminal 的工具闭环，
//    避免再造一套执行器。
// 2) 取消是协作式的：置 cancelRequested 后，工具循环在下一轮开头检查 shouldStop 退出，
//    不会硬杀正在进行的编译（编译由 build store 自己的取消机制处理）。
// 3) 续跑不重放历史工具调用，只把「原需求 + 已完成执行摘要」交回模型，
//    让它从中断处继续，避免重复写盘与重复构建。
// 4) 队列持久化到 localStorage：重启后待执行任务仍在、失败原因不丢；
//    重启前正在执行的任务一律转为「中断」（可续跑），绝不自动重放写盘/编译。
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
/** 失败上下文里原因 / 摘要的长度上限 */
const FAILURE_REASON_CHARS = 600;
const FAILURE_SUMMARY_CHARS = 800;
/** 本地持久化 key（重启恢复用） */
const LS_KEY = "webtoexe.taskQueue.v1";
/** 重启时标记中断的原因：明确告诉模型/用户这不是用户取消 */
const RESTART_INTERRUPT_REASON = "应用重启，任务已中断（可续跑）";
/** 同一需求重复失败时合并的时间窗，避免同一错误刷出一堆记录 */
const FAILURE_MERGE_WINDOW_MS = 10 * 60 * 1000;

const STATUSES: QueuedTaskStatus[] = ["queued", "running", "done", "failed", "canceled"];

/** 读取本地持久化任务；损坏/越界数据直接丢弃，绝不让脏数据卡住启动 */
function readPersisted(): QueuedTask[] {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_KEY) || "null") as unknown;
    if (!Array.isArray(raw)) return [];
    const out: QueuedTask[] = [];
    for (const item of raw) {
      const t = item as Partial<QueuedTask> | null;
      if (!t || typeof t.prompt !== "string" || !t.prompt.trim()) continue;
      const id = Number(t.id);
      if (!Number.isFinite(id) || id <= 0) continue;
      const status = STATUSES.includes(t.status as QueuedTaskStatus)
        ? (t.status as QueuedTaskStatus)
        : "canceled";
      out.push({
        id,
        prompt: t.prompt.trim(),
        status,
        createdAt: Number.isFinite(Number(t.createdAt)) ? Number(t.createdAt) : Date.now(),
        reason: typeof t.reason === "string" ? t.reason : undefined,
        summary: typeof t.summary === "string" ? t.summary : undefined,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** 时间戳 → 本地短时间（失败上下文展示用） */
function fmtTime(ts: number): string {
  try {
    const d = new Date(ts);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  } catch {
    return "";
  }
}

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
    /** 写回本地存储；存储不可用时本次会话仍可用，只是不记忆 */
    persist() {
      try {
        localStorage.setItem(LS_KEY, JSON.stringify(this.tasks));
      } catch {
        /* 隐私模式 / 配额满：忽略，不影响内存状态 */
      }
    },

    /**
     * 重启恢复：显式调用（应用启动时），不隐式读盘。
     * - queued 保持排队（等用户点发送/续跑，绝不自动执行）；
     * - running 一律转为 canceled 并记录原因（安全：不重放写盘/编译）；
     * - failed/canceled 原样恢复，失败原因与摘要不丢。
     */
    restore() {
      this.tasks = readPersisted().map((t) =>
        t.status === "running"
          ? { ...t, status: "canceled" as const, reason: RESTART_INTERRUPT_REASON }
          : t,
      );
      this.seq = this.tasks.reduce((max, t) => Math.max(max, t.id), 0);
      this.activeId = 0;
      this.cancelRequested = false;
      const lastBroken = [...this.tasks]
        .reverse()
        .find((t) => t.status === "failed" || t.status === "canceled");
      this.interruptedId = lastBroken?.id ?? 0;
      this.persist();
    },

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
      this.persist();
      return task;
    },

    /** 取出下一个待执行任务并标记为 running */
    next(): QueuedTask | null {
      const t = this.tasks.find((x) => x.status === "queued");
      if (!t) return null;
      t.status = "running";
      this.activeId = t.id;
      this.cancelRequested = false;
      this.persist();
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
      this.persist();
    },

    /**
     * 记录一次「不在队列里」的执行失败（例如用户直接发的单任务）。
     * 让「分析上次失败原因」有持久、结构化的事实可查，而不是让模型猜。
     * 同一需求 10 分钟内重复失败只更新最近一条，避免刷屏。
     */
    recordFailure(input: { prompt: string; reason?: string; summary?: string }) {
      const text = String(input.prompt || "").trim();
      if (!text) return;
      const reason = String(input.reason || "").trim() || "执行失败";
      const summary = String(input.summary || "").trim() || undefined;
      const recent = [...this.tasks]
        .reverse()
        .find(
          (t) =>
            t.prompt === text &&
            (t.status === "failed" || t.status === "running") &&
            Date.now() - t.createdAt < FAILURE_MERGE_WINDOW_MS,
        );
      if (recent) {
        recent.reason = reason;
        recent.summary = summary ?? recent.summary;
        if (recent.status === "failed") this.interruptedId = recent.id;
      } else {
        const task: QueuedTask = {
          id: ++this.seq,
          prompt: text,
          status: "failed",
          createdAt: Date.now(),
          reason,
          summary,
        };
        this.tasks.push(task);
        this.interruptedId = task.id;
      }
      this.persist();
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
      this.persist();
    },

    /** 工具循环每轮开头调用 */
    shouldStop(): boolean {
      return this.cancelRequested;
    },

    /**
     * 生成续跑需求：把中断任务的原需求 + 中断原因 + 已完成摘要交回模型，
     * 从中断处继续。没有可续跑任务时返回 null。
     */
    buildResumePrompt(): string | null {
      const t = this.resumable;
      if (!t) return null;
      const summary = (t.summary ?? "").trim().slice(0, RESUME_SUMMARY_CHARS);
      const reason = (t.reason ?? "").trim().slice(0, FAILURE_REASON_CHARS);
      return [
        "【续跑】继续上次被中断的任务，不要从头重写。",
        `原需求：${t.prompt}`,
        reason ? `上次中断原因：${reason}` : "",
        summary ? `已完成部分：\n${summary}` : "已完成部分：中断前尚未产生可用摘要。",
        "请先用 list_dir / read_file 确认当前代码状态，再从断点继续；已经完成的部分不要重复生成。",
      ]
        .filter(Boolean)
        .join("\n");
    },

    /**
     * 最近一次失败的结构化上下文（持久化记录）。
     * 供「分析上次失败原因并自行修复」这类请求注入模型输入；没有失败记录返回 null。
     */
    failureContextBlock(): string | null {
      const last = [...this.tasks].reverse().find((t) => t.status === "failed");
      if (!last) return null;
      const reason = (last.reason ?? "").trim().slice(0, FAILURE_REASON_CHARS);
      const summary = (last.summary ?? "").trim().slice(0, FAILURE_SUMMARY_CHARS);
      const when = fmtTime(last.createdAt);
      return [
        "【最近一次失败任务（平台持久化记录，请据此分析真实原因并修复，不要臆测）】",
        `原需求：${last.prompt}`,
        `失败原因：${reason || "（未记录到具体原因）"}`,
        summary ? `已产生内容摘要：\n${summary}` : "",
        when ? `失败时间：${when}` : "",
        "修复前先核对当前磁盘与构建状态，再动手；已经完成的部分不要重复生成。",
      ]
        .filter(Boolean)
        .join("\n");
    },

    /** 续跑完成后清除中断标记，避免反复续跑同一个任务 */
    consumeResume() {
      this.interruptedId = 0;
      this.persist();
    },

    /** 清空队列（不影响历史记录） */
    clear() {
      this.tasks = [];
      this.activeId = 0;
      this.interruptedId = 0;
      this.cancelRequested = false;
      this.persist();
    },
  },
});
