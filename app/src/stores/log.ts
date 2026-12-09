// 执行日志 store：左侧「智能体执行日志」的数据源。
// 取代原来的本地 Mock 对话，只记录真实发生的三方交互：
// 用户需求 → 平台动作 → 网页状态 → 构建结果。
// 同时批量落盘到 %APPDATA%/WebToExeLhm/logs/webtoexe-YYYYMMDD.log（历史记录，重启保留）。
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
  | "SCOUT"
  | "MULTIEND"
  | "HTMLDECK"
  | "SCHEDULE";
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

/**
 * 立即把积压日志写盘（关窗 / 清空前调用）。
 * persist 的 1.5s 批量节流在进程被强关时会丢掉最多 1.5s 的日志，调试现场难还原。
 * 这里补一个同步 flush 兜底，挂到 beforeunload；模块级 ES 只加载一次，不会重复挂载。
 */
export function flushHistoryLog(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pending.length === 0) return;
  const batch = pending;
  pending = [];
  api.appendHistoryLog(dayStamp(), batch).catch(() => {});
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", flushHistoryLog);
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
      // 专业模式默认只留网页：平台日志静默记录，不自动顶开任务日志/轨迹面板。
      // 需要时由用户从底部控制坞「更多」手动展开（layout.toggleBrainPanelVisible）。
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
    /**
     * 模式隔离：切到纯 API / 开发者终端时，网页 RPA 的风控与断流告警不再属于当前上下文。
     * 只清这几类噪声，保留构建、技能、系统等其它日志。
     */
    dropWebRiskNoise() {
      this.entries = this.entries.filter(
        (e) =>
          e.tag !== "WEB" ||
          !/风控|网页状态异常|停止自动重试|网页会话已切换|网页 45 秒无响应|多次未抓到代码块/.test(e.text),
      );
    },
  },
});
