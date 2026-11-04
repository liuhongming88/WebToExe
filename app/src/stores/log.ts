// 执行日志 store：左侧「智能体执行日志」的数据源。
// 取代原来的本地 Mock 对话，只记录真实发生的三方交互：
// 用户需求 → 平台动作 → 网页状态 → 构建结果。
// 同时批量落盘到 %APPDATA%/WebToExe/logs/webtoexe-YYYYMMDD.log（历史记录，重启保留）。
import { defineStore } from "pinia";
import { api } from "../api/invoke";

export type LogTag =
  | "USER"
  | "AGENT"
  | "WEB"
  | "BUILD"
  | "SYS"
  | "BRAIN"
  | "ROUTER"
  | "RAG"
  | "DEBATE"
  | "TEST"
  | "SKILL"
  | "QUEUE";
export type LogLevel = "info" | "ok" | "warn" | "err";

export interface LogEntry {
  id: number;
  time: string;
  tag: LogTag;
  text: string;
  level: LogLevel;
  /** 折叠面板完整内容（初版代码 / 审查意见等），设置后日志行渲染为可展开面板 */
  detail?: string;
}

let seq = 0;
// 日志上限：超出后从头部淘汰，防止长跑挂机 DOM 撑爆（历史记录已异步落盘，淘汰不丢档）
const MAX_ENTRIES = 1000;

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function dayStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

// ---- 历史记录落盘：积攒 1.5s 批量写一次，避免每条日志一次 IPC ----
let pending: string[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function persist(line: string) {
  pending.push(line);
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    const batch = pending;
    pending = [];
    api.appendHistoryLog(dayStamp(), batch).catch(() => {
      // 落盘失败不影响界面日志
    });
  }, 1500);
}

export const useLogStore = defineStore("log", {
  state: () => ({
    entries: [] as LogEntry[],
  }),
  actions: {
    push(tag: LogTag, text: string, level: LogLevel = "info", detail?: string) {
      const time = stamp();
      this.entries.push({ id: ++seq, time, tag, text, level, ...(detail ? { detail } : {}) });
      if (this.entries.length > MAX_ENTRIES) {
        this.entries.splice(0, this.entries.length - MAX_ENTRIES);
      }
      persist(`[${time}] [${tag}] ${text}${detail ? `\n${detail}` : ""}`);
    },
    clear() {
      this.entries = [];
    },
  },
});
