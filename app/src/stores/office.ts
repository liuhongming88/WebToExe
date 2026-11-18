// 办公室（Office）：人机共用的任务中枢，V8.3 P1。
//
// 设计取舍：
// 1) 工单只存「要做什么 + 谁负责 + 卡在哪」，不存执行上下文；
//    真正干活仍走主输入框 + 既有工具闭环，办公室不另造执行器（避免第二套流水线）。
// 2) 四栏是状态机而不是列表：inbox（待办）→ doing（执行中）→ blocked（受阻）↔ done（已结）。
//    每次流转都记一条 log，结单必须留结果，便于事后追责（用户要求「可追责」）。
// 3) 落盘用 localStorage（单机、无需 IPC）；数据量大时再迁 Rust，不提前引入复杂度。
// 4) 工单的 to 用名册 @ 别名，和团队页共用一套口径，点认领即得「该谁接活」。
import { defineStore } from "pinia";

export type TicketStage = "inbox" | "doing" | "blocked" | "done";
export type TicketPriority = "P0" | "P1" | "P2" | "P3";

/** 并行资源的键：与 agent_registry.json 的 resources 一致 */
export type ResourceKey = "webchat" | "gxx" | "fs" | "extproc" | "quota";

export interface TicketLog {
  at: number;
  text: string;
}

export interface Ticket {
  id: number;
  title: string;
  /** 建单理由 / 信号证据（值班员自动填，用户手建可空） */
  why: string;
  /** 建单人：用户手建为「用户」，值班员为「值班」 */
  from: string;
  /** 责任岗位：空 = 待认领 */
  to: string;
  priority: TicketPriority;
  stage: TicketStage;
  /** 需要独占的资源（可空） */
  resource?: ResourceKey;
  /** 去重键：同一信号在窗口期内不重复建单 */
  dedupKey?: string;
  createdAt: number;
  updatedAt: number;
  logs: TicketLog[];
}

export interface FileTicketInput {
  title: string;
  why?: string;
  from?: string;
  to?: string;
  priority?: TicketPriority;
  resource?: ResourceKey;
  dedupKey?: string;
}

const STORE_KEY = "wte-office-v1";
/** 工单上限：已结的只留最近 40 条，防止 localStorage 无限增长 */
const MAX_DONE = 40;
const MAX_TOTAL = 120;

function now(): number {
  return Date.now();
}

function load(): { tickets: Ticket[]; seq: number } {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return { tickets: [], seq: 0 };
    const parsed = JSON.parse(raw) as { tickets?: Ticket[]; seq?: number };
    const tickets = Array.isArray(parsed.tickets) ? parsed.tickets : [];
    const seq = Number(parsed.seq) || tickets.reduce((m, t) => Math.max(m, t.id), 0);
    return { tickets, seq };
  } catch {
    return { tickets: [], seq: 0 };
  }
}

function save(tickets: Ticket[], seq: number) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ tickets, seq }));
  } catch {
    // 落盘失败不影响内存态；下次流转会再试
  }
}

export const useOfficeStore = defineStore("office", {
  state: () => {
    const boot = load();
    return {
      tickets: boot.tickets,
      seq: boot.seq,
    };
  },
  getters: {
    inbox: (s): Ticket[] => s.tickets.filter((t) => t.stage === "inbox"),
    doing: (s): Ticket[] => s.tickets.filter((t) => t.stage === "doing"),
    blocked: (s): Ticket[] => s.tickets.filter((t) => t.stage === "blocked"),
    done: (s): Ticket[] => s.tickets.filter((t) => t.stage === "done"),
    /** 四栏看板（顺序固定，UI 直接 v-for） */
    columns: (s): { id: TicketStage; title: string; hint: string; items: Ticket[] }[] => {
      const pick = (stage: TicketStage) =>
        s.tickets
          .filter((t) => t.stage === stage)
          .sort((a, b) => {
            const pa = ["P0", "P1", "P2", "P3"].indexOf(a.priority);
            const pb = ["P0", "P1", "P2", "P3"].indexOf(b.priority);
            return pa === pb ? b.updatedAt - a.updatedAt : pa - pb;
          });
      const cards = [
        { id: "inbox" as TicketStage, title: "待办", hint: "没人接 / 等排期" },
        { id: "doing" as TicketStage, title: "执行中", hint: "有明确责任人" },
        { id: "blocked" as TicketStage, title: "受阻", hint: "缺输入 / 缺资源 / 等拍板" },
        { id: "done" as TicketStage, title: "已结", hint: "留结果可追溯" },
      ];
      return cards.map((c) => ({ ...c, items: pick(c.id) }));
    },
    /** 资源占用：执行中 + 受阻的工单按 resource 计数 */
    usage: (s): Record<string, number> => {
      const out: Record<string, number> = { webchat: 0, gxx: 0, fs: 0, extproc: 0, quota: 0 };
      for (const t of s.tickets) {
        if (!t.resource) continue;
        if (t.stage === "doing" || t.stage === "blocked") out[t.resource] = (out[t.resource] ?? 0) + 1;
      }
      return out;
    },
    openCount: (s): number =>
      s.tickets.filter((t) => t.stage === "inbox" || t.stage === "doing" || t.stage === "blocked").length,
  },
  actions: {
    /** 投递工单：同一 dedupKey 已在册且未结时直接返回既有单，避免刷屏建重单 */
    file(input: FileTicketInput): Ticket | null {
      const title = String(input.title ?? "").trim();
      if (!title) return null;
      if (input.dedupKey) {
        const exist = this.tickets.find((t) => t.dedupKey === input.dedupKey && t.stage !== "done");
        if (exist) {
          exist.logs.push({ at: now(), text: `重复信号累计（${exist.logs.length + 1}）` });
          exist.updatedAt = now();
          save(this.tickets, this.seq);
          return exist;
        }
      }
      const at = now();
      const ticket: Ticket = {
        id: ++this.seq,
        title,
        why: String(input.why ?? "").trim(),
        from: input.from ?? "用户",
        to: String(input.to ?? "").trim(),
        priority: input.priority ?? "P2",
        stage: "inbox",
        resource: input.resource,
        dedupKey: input.dedupKey,
        createdAt: at,
        updatedAt: at,
        logs: [{ at, text: `建单（${input.from ?? "用户"}）` }],
      };
      this.tickets.push(ticket);
      this.prune();
      save(this.tickets, this.seq);
      return ticket;
    },

    /** 认领：把责任人从空变成具体岗位，进执行中 */
    pickup(id: number, to?: string) {
      const t = this.tickets.find((x) => x.id === id);
      if (!t) return;
      if (to) t.to = to;
      t.stage = "doing";
      t.updatedAt = now();
      t.logs.push({ at: now(), text: `认领 → ${t.to || "未指定"}` });
      save(this.tickets, this.seq);
    },

    /** 受阻：必须写清卡在哪，否则等于静默丢弃 */
    block(id: number, reason: string) {
      const t = this.tickets.find((x) => x.id === id);
      if (!t) return;
      t.stage = "blocked";
      t.updatedAt = now();
      t.logs.push({ at: now(), text: `受阻：${reason || "未说明"}` });
      save(this.tickets, this.seq);
    },

    /** 解除受阻：回到执行中或待办 */
    unblock(id: number) {
      const t = this.tickets.find((x) => x.id === id);
      if (!t) return;
      t.stage = t.to ? "doing" : "inbox";
      t.updatedAt = now();
      t.logs.push({ at: now(), text: "解除受阻" });
      save(this.tickets, this.seq);
    },

    /** 结单：留结果，产物与结论都要能追溯 */
    resolve(id: number, result: string) {
      const t = this.tickets.find((x) => x.id === id);
      if (!t) return;
      t.stage = "done";
      t.updatedAt = now();
      t.logs.push({ at: now(), text: `结单：${result || "已完成"}` });
      save(this.tickets, this.seq);
    },

    /** 重开：已结的结论不可用（用户说「还是坏的」）时回炉 */
    reopen(id: number) {
      const t = this.tickets.find((x) => x.id === id);
      if (!t) return;
      t.stage = t.to ? "doing" : "inbox";
      t.updatedAt = now();
      t.logs.push({ at: now(), text: "重开" });
      save(this.tickets, this.seq);
    },

    remove(id: number) {
      this.tickets = this.tickets.filter((t) => t.id !== id);
      save(this.tickets, this.seq);
    },

    /** 淘汰：已结只留最近 MAX_DONE，总量超 MAX_TOTAL 先删最老的已结 */
    prune() {
      const done = this.tickets
        .filter((t) => t.stage === "done")
        .sort((a, b) => b.updatedAt - a.updatedAt);
      const overflow = done.slice(MAX_DONE);
      if (overflow.length) {
        const ids = new Set(overflow.map((t) => t.id));
        this.tickets = this.tickets.filter((t) => !ids.has(t.id));
      }
      if (this.tickets.length > MAX_TOTAL) {
        const doneLeft = this.tickets
          .filter((t) => t.stage === "done")
          .sort((a, b) => a.updatedAt - b.updatedAt);
        const drop = doneLeft.slice(0, this.tickets.length - MAX_TOTAL);
        const ids = new Set(drop.map((t) => t.id));
        this.tickets = this.tickets.filter((t) => !ids.has(t.id));
      }
    },

    /** 清空已结（历史记录已在 logs 里留下痕迹） */
    clearDone() {
      this.tickets = this.tickets.filter((t) => t.stage !== "done");
      save(this.tickets, this.seq);
    },
  },
});
