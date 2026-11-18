// 执行日志 store：左侧「智能体执行日志」的数据源。
// 取代原来的本地 Mock 对话，只记录真实发生的三方交互：
// 用户需求 → 平台动作 → 网页状态 → 构建结果。
// 同时批量落盘到 %APPDATA%/WebToExeLhm/logs/webtoexe-YYYYMMDD.log（历史记录，重启保留）。
import { defineStore } from "pinia";
import { api } from "../api/invoke";
import { useLayoutStore } from "./layout";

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
  | "QUEUE"
  | "ADB"
  | "SNAP"
  | "PUBLISH"
  | "GUARDIAN"
  | "HEALER"
  | "MEMORY"
  | "ORCHESTRATOR"
  | "MCP"
  | "ENV"
  | "SCOUT";
export type LogLevel = "info" | "ok" | "warn" | "err";

export interface LogEntry {
  id: number;
  time: string;
  tag: LogTag;
  text: string;
  level: LogLevel;
  /** 折叠面板完整内容（初版代码 / 审查意见等），设置后日志行渲染为可展开面板 */
  detail?: string;
  /** 主脑 action 携带的插件 id（来自插件调度事件），日志行渲染为小徽章 */
  pluginId?: string;
}

let seq = 0;
/** 当前「原地更新」的进度行 id：同一次下载只占一行，反复刷新文案 */
let progressId = 0;
// 日志上限：超出后从头部淘汰，防止长跑挂机 DOM 撑爆（历史记录已异步落盘，淘汰不丢档）
const MAX_ENTRIES = 1000;

/**
 * 「平台在干活」的日志标签：这些一出现就必须让主脑面板自动展开。
 * 排除 USER / WEB（网页挂载、登录状态这类噪声）——只在真正的平台动作上弹面板。
 */
const PLATFORM_TAGS: LogTag[] = [
  "SYS",
  "AGENT",
  "ORCHESTRATOR",
  "ROUTER",
  "BRAIN",
  "MCP",
  "SKILL",
  "QUEUE",
  "TEST",
  "DEBATE",
  "HEALER",
  "GUARDIAN",
  "MEMORY",
  "ENV",
  "PUBLISH",
  "ADB",
  "BUILD",
  "SNAP",
  // 情境参谋（模式/通道判定）也算平台动作：出现即展开主脑面板，让用户看见口径
  "SCOUT",
];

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
    push(tag: LogTag, text: string, level: LogLevel = "info", detail?: string, pluginId?: string) {
      const time = stamp();
      this.entries.push({
        id: ++seq,
        time,
        tag,
        text,
        level,
        ...(detail ? { detail } : {}),
        ...(pluginId ? { pluginId } : {}),
      });
      if (this.entries.length > MAX_ENTRIES) {
        this.entries.splice(0, this.entries.length - MAX_ENTRIES);
      }
      // 平台一动就要被看见：专业模式下面板默认折叠，这里一出现平台动作就自动展开
      if (PLATFORM_TAGS.includes(tag)) {
        try {
          useLayoutStore().autoRevealBrainPanel();
        } catch {
          /* 非组件环境（单测 / 启动早期）拿不到 store 时不影响日志本身 */
        }
      }
      persist(`[${time}] [${tag}] ${text}${detail ? `\n${detail}` : ""}`);
    },
    /**
     * 进度行：高频刷新（下载百分比等）时复用同一行，只改文案不新增行。
     * 不落盘——进度是瞬时状态，真正的结果由后续 push 记录。
     */
    progress(tag: LogTag, text: string, level: LogLevel = "info") {
      const last = this.entries[this.entries.length - 1];
      if (progressId && last && last.id === progressId) {
        last.text = text;
        last.level = level;
        return;
      }
      const entry: LogEntry = { id: ++seq, time: stamp(), tag, text, level };
      this.entries.push(entry);
      progressId = entry.id;
      if (this.entries.length > MAX_ENTRIES) {
        this.entries.splice(0, this.entries.length - MAX_ENTRIES);
      }
    },
    /** 结束进度行：下一次 progress 会另起一行 */
    endProgress() {
      progressId = 0;
    },
    clear() {
      this.entries = [];
      progressId = 0;
    },
  },
});
