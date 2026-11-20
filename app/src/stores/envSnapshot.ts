// 环境快照：把「这台机器 / 这个项目 / 上次为什么挂」变成任务期间可复用的状态，
// 而不是每轮重新探一遍。规划器、修复循环和日志都从这里取同一份事实。
import { defineStore } from "pinia";
import { api } from "../api/invoke";
import { useLogStore } from "./log";

export interface RuntimeState {
  id: string;
  label: string;
  state: "missing" | "ready" | "error";
  version?: string;
}

export interface EnvSnapshot {
  at: number;
  root: string;
  language: string;
  runtimes: RuntimeState[];
  project: {
    exists: boolean;
    sourceFiles: number;
    topEntries: number;
    preview: string[];
    looksLikeInstallDir: boolean;
    reason: string;
  } | null;
  /** 最近一次真实编译失败的首段报错（供规划与修复引用） */
  lastCompileError: string;
}

const TTL_MS = 5 * 60 * 1000;

/**
 * 单行结构化环境事实（强制状态注入用）：
 *   [Environment: Files=..., Tools=..., OS=...]
 * 纯函数、不依赖 store（可单测）。快照为 null 返回「未知」占位，不阻塞主任务。
 */
export function buildEnvLine(s: EnvSnapshot | null): string {
  if (!s) return "[Environment: Files=未知, Tools=未知, OS=未知]";
  const files = s.project ? `${s.project.sourceFiles}源文件/${s.project.topEntries}顶层` : "未探测";
  const tools =
    s.runtimes.filter((r) => r.state === "ready").map((r) => r.label).join("+") || "无就绪运行时";
  const os = s.language || "未知";
  return `[Environment: Files=${files}, Tools=${tools}, OS=${os}]`;
}

export const useEnvSnapshotStore = defineStore("envSnapshot", {
  state: () => ({
    snapshot: null as EnvSnapshot | null,
    loading: false,
    inFlight: null as Promise<EnvSnapshot | null> | null,
  }),
  getters: {
    /** 单行结构化环境事实（强制状态注入用）：[Environment: Files=..., Tools=..., OS=...] */
    envLine(state): string {
      return buildEnvLine(state.snapshot);
    },
    /** 可直接塞进提示词的一行环境事实 */
    brief(state): string {
      const s = state.snapshot;
      if (!s) return "";
      const ready = s.runtimes
        .filter((r) => r.state === "ready")
        .map((r) => `${r.label}${r.version ? ` ${r.version}` : ""}`)
        .join("、");
      const missing = s.runtimes.filter((r) => r.state !== "ready").map((r) => r.label);
      const proj = s.project
        ? `项目 ${s.project.sourceFiles} 个源码文件 / 顶层 ${s.project.topEntries} 项${
            s.project.looksLikeInstallDir ? "（疑似安装目录）" : ""
          }`
        : "项目未探测";
      return [
        `语言：${s.language}`,
        `环境：${ready || "无可用运行时"}${missing.length ? `；缺失：${missing.join("、")}` : ""}`,
        proj,
        s.lastCompileError ? `上次编译错误：${s.lastCompileError.slice(0, 160)}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    },
  },
  actions: {
    /** 主动刷新（换项目、修完环境、用户点刷新时调用） */
    async refresh(root: string, language: string, force = false): Promise<EnvSnapshot | null> {
      const cur = this.snapshot;
      if (
        !force &&
        cur &&
        cur.root === root &&
        cur.language === language &&
        Date.now() - cur.at < TTL_MS
      ) {
        return cur;
      }
      if (this.inFlight) return this.inFlight;
      this.loading = true;
      this.inFlight = (async () => {
        const [health, probe] = await Promise.all([
          api.getEnvHealth().catch(() => []),
          root ? api.probeProjectRoot(root).catch(() => null) : Promise.resolve(null),
        ]);
        const runtimes: RuntimeState[] = (health || []).map((h) => ({
          id: h.id,
          label: h.displayName || h.id,
          state: h.state,
          version: h.version,
        }));
        const prev = this.snapshot;
        this.snapshot = {
          at: Date.now(),
          root,
          language,
          runtimes,
          project: probe
            ? {
                exists: probe.exists,
                sourceFiles: probe.sourceFiles,
                topEntries: probe.topEntries,
                preview: probe.preview,
                looksLikeInstallDir: probe.looksLikeInstallDir,
                reason: probe.reason,
              }
            : null,
          lastCompileError: prev && prev.root === root ? prev.lastCompileError : "",
        };
        try {
          useLogStore().push("SCOUT", `环境快照：${this.brief.replace(/\n/g, " · ")}`, "info");
        } catch {
          /* 日志不可用（单测/启动早期）不影响快照 */
        }
        return this.snapshot;
      })()
        .catch(() => null)
        .finally(() => {
          this.loading = false;
          this.inFlight = null;
        });
      return this.inFlight;
    },
    /** 编译失败时记下真实报错，下一轮规划/修复直接引用，不再重新猜 */
    recordCompileError(detail: string) {
      if (!this.snapshot) return;
      this.snapshot.lastCompileError = (detail || "").slice(0, 800);
    },
    reset() {
      this.snapshot = null;
      this.loading = false;
      this.inFlight = null;
    },
  },
});
