// multiend 域 IPC：多端协同 —— 本机 AI 工具（编译助手）发现 / 启动 / 任务注入 / 窗口管理。
// 平台=总控，把 WorkBuddy / Trae / 豆包 / 千问 / DeepSeek / OpenCode / Cursor / Claude Code /
// Codex / Gemini 等本机同类型 AI 编译软件接成「多端」。
import { invoke } from "@tauri-apps/api/core";

/** 单个「端」（检测结果，与 Rust `EndInfo` camelCase 对齐） */
export interface MultiEndInfo {
  id: string;
  name: string;
  /** model（API provider）/ agent（CLI 可注入）/ ide（IDE 端） */
  kind: "model" | "agent" | "ide";
  /** discover（自动发现）/ preset（平台预置）/ custom（自定义） */
  source: "discover" | "preset" | "custom";
  found: boolean;
  processAlive: boolean;
  /** 命中进程的 pid（实时监控/窗口最小化用；未在跑为 null） */
  pid: number | null;
  exePath: string | null;
  cliCmd: string | null;
  cliVersion: string | null;
  providerRef: string | null;
  specialty: string[];
  note: string | null;
}

export const multiendApi = {
  /** 检测本机多端（只读，不审批）：进程快照 + 安装路径 + CLI 探活 → 多端清单。
   *  light=true 跳过 CLI 探活，供总控大屏实时轮询。 */
  detectEnds: (light = false) =>
    invoke<{ ok: boolean; ends: MultiEndInfo[] }>("detect_ends", { light }),
  /** 一键启动某端（detached 子进程，不弹窗）；cmd/args 由前端适配器给出 */
  spawnEnd: (cmd: string, args: string[]) =>
    invoke<{ ok: boolean; pid: number | null; err: string | null }>("spawn_end", {
      cmd,
      args,
    }),
  /** Agent 端任务注入：spawn cmd+args，在 workdir 捕获 stdout/stderr/退出码，超时可杀 */
  runCommand: (cmd: string, args: string[], workdir: string, timeoutMs: number) =>
    invoke<{
      ok: boolean;
      exitCode: number | null;
      stdout: string;
      stderr: string;
      timedOut: boolean;
    }>("run_command", { cmd, args, workdir, timeoutMs }),
  /** 协作开始：最小化给定 pids 的可见顶层窗口（SW_MINIMIZE） */
  minimizeWindows: (pids: number[]) =>
    invoke<{ ok: boolean; windows: number }>("minimize_windows", { pids }),
  /** 协作结束 / 聚焦某端窗口：SW_RESTORE + SetForegroundWindow */
  focusWindow: (pid: number) =>
    invoke<{ ok: boolean; windows: number }>("focus_window", { pid }),
};
