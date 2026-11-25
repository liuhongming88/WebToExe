// V9.0 托盘挂机前端队列：把长任务接到后端 tray_idle 状态机。
// 后端队列是唯一真相；本 store 只负责生成配对 id、刷新快照、轮询展示。
// 所有托盘调用都 fire-and-forget，挂机失败绝不能影响主任务。
import { defineStore } from "pinia";
import { api, type TraySnapshot } from "../api/invoke";

let seq = 0;
let pollTimer: ReturnType<typeof setInterval> | null = null;

const IDLE: TraySnapshot = { phase: "idle", queued: 0, running: 0, label: null, finished: 0, recent: [] };

/** 安全读取本地开关：Node 单测 / 受限 WebView 没有 localStorage 时按默认值处理，绝不抛错。 */
function readFlag(key: string): string | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** 通知策略：`always`（默认，完成即通知）/ `fail`（仅失败通知）。 */
const NOTIFY_POLICY_KEY = "wte.notifyPolicy";

/** 当前通知策略（读不到/非法值按 always）。 */
export function notifyPolicy(): "always" | "fail" {
  return readFlag(NOTIFY_POLICY_KEY) === "fail" ? "fail" : "always";
}

/** 本任务是否应弹完成通知（成功时按「仅失败通知」过滤；失败始终通知）。 */
export function shouldNotifyDone(ok: boolean): boolean {
  return !ok || notifyPolicy() === "always";
}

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
        // 单测 / 浏览器预览里该 IPC 可能未 mock（返回 undefined），回落后端结构会打爆面板渲染
        this.snapshot = (await api.trayStateGet()) ?? { ...IDLE };
      } catch {
        /* 托盘状态读不到不打扰主流程 */
      }
    },
    /** 入队并返回前端配对 id；被 L7 闸门拦下时返回空串（begin/finish 会直接跳过）。
     *
     *  L7 安全红线：**自主挂机**须先勾选安全协议（wte.idleContractAccepted=1）且总开关开启
     *  （wte.idleEnabled!==0）。协议未勾选 → 不真正挂机（防 L7 全自主挂机未获授权）。
     *  `force=true` 仅供「用户当前正在前台使用的长任务」记账（TitleBar 的 dev.busy），
     *  它不产生任何自主执行，只是把真实在跑的任务显示进队列面板。 */
    async push(label: string, force = false): Promise<string> {
      const id = `tray-${Date.now()}-${++seq}`;
      if (!force) {
        const contract = readFlag("wte.idleContractAccepted") === "1";
        const enabled = readFlag("wte.idleEnabled") !== "0";
        if (!contract || !enabled) return "";
      }
      try {
        this.snapshot = (await api.trayTaskPush(label)) ?? this.snapshot;
        return id;
      } catch {
        /* 忽略：挂机指示是尽力而为 */
        return "";
      }
    },
    async begin(id: string, label: string) {
      if (!id) return;
      try {
        this.snapshot = (await api.trayTaskBegin(id, label)) ?? this.snapshot;
      } catch {
        /* 忽略 */
      }
    },
    async finish(
      id: string,
      ok: boolean,
      title?: string,
      body?: string,
      notify = true,
      artifactPath?: string,
      projectRoot?: string,
    ) {
      if (!id) return;
      try {
        this.snapshot =
          (await api.trayTaskFinish(id, ok, title, body, notify, artifactPath, projectRoot)) ??
          this.snapshot;
      } catch {
        /* 忽略 */
      }
    },
    /** 清空「最近完成」记录（不动正在跑/排队任务）。 */
    async clear() {
      try {
        this.snapshot = (await api.trayQueueClear()) ?? this.snapshot;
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
