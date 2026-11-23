// V9.0 托盘挂机前端队列：把长任务接到后端 tray_idle 状态机。
// 后端队列是唯一真相；本 store 只负责生成配对 id、刷新快照、轮询展示。
// 所有托盘调用都 fire-and-forget，挂机失败绝不能影响主任务。
import { defineStore } from "pinia";
import { api, type TraySnapshot } from "../api/invoke";

let seq = 0;
let pollTimer: ReturnType<typeof setInterval> | null = null;

const IDLE: TraySnapshot = { phase: "idle", queued: 0, running: 0, label: null, finished: 0 };

export const useTrayQueueStore = defineStore("trayQueue", {
  state: () => ({
    snapshot: { ...IDLE } as TraySnapshot,
    pollMs: 3000,
  }),
  getters: {
    busy: (s) => s.snapshot.phase !== "idle",
    queued: (s) => s.snapshot.queued,
    running: (s) => s.snapshot.running,
  },
  actions: {
    async refresh() {
      try {
        this.snapshot = await api.trayStateGet();
      } catch {
        /* 托盘状态读不到不打扰主流程 */
      }
    },
    /** 入队并返回前端配对 id（后端不可用时也返回 id，begin/finish 会静默失败）。
     *  L7 安全红线：挂机须先勾选安全协议（wte.idleContractAccepted=1）且总开关开启
     *  （wte.idleEnabled!==0）。协议未勾选 → 不真正挂机（跳过队列，防 L7 全自主挂机未获授权）。 */
    async push(label: string): Promise<string> {
      const id = `tray-${Date.now()}-${++seq}`;
      const contract = localStorage.getItem("wte.idleContractAccepted") === "1";
      const enabled = localStorage.getItem("wte.idleEnabled") !== "0";
      if (!contract || !enabled) return id;
      try {
        this.snapshot = await api.trayTaskPush(label);
      } catch {
        /* 忽略：挂机指示是尽力而为 */
      }
      return id;
    },
    async begin(id: string, label: string) {
      try {
        this.snapshot = await api.trayTaskBegin(id, label);
      } catch {
        /* 忽略 */
      }
    },
    async finish(id: string, ok: boolean, title?: string, body?: string, notify = true) {
      try {
        this.snapshot = await api.trayTaskFinish(id, ok, title, body, notify);
      } catch {
        /* 忽略 */
      }
    },
    startPolling() {
      if (pollTimer != null) return;
      void this.refresh();
      pollTimer = setInterval(() => void this.refresh(), this.pollMs);
    },
    stopPolling() {
      if (pollTimer != null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    },
  },
});
