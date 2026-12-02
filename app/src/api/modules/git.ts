// Git 域 IPC（由 invoke.ts 聚合为统一的 api 对象）。
// 后端复用工具链托管的 Git 可执行文件，只操作当前项目根。
import { invoke } from "@tauri-apps/api/core";

/** 单个变更文件（porcelain v1 的 XY 两列 + 派生标记） */
export interface GitFileEntry {
  path: string;
  /** 暂存区状态列（M/A/D/R/? 等，空格表示无） */
  index: string;
  /** 工作区状态列 */
  worktree: string;
  /** 是否有已暂存改动 */
  staged: boolean;
  /** 是否为未跟踪文件 */
  untracked: boolean;
}

export interface GitStatus {
  isRepo: boolean;
  branch: string;
  files: GitFileEntry[];
  stagedCount: number;
  unstagedCount: number;
}

export interface GitCommit {
  hash: string;
  shortHash: string;
  author: string;
  /** 提交时间（毫秒时间戳） */
  timeMs: number;
  subject: string;
}

export interface GitBranches {
  current: string;
  branches: string[];
}

export interface GitFileContent {
  content: string;
  exists: boolean;
}

export const gitApi = {
  /** 项目 Git 状态；非仓库返回 isRepo=false（不抛错） */
  gitStatus: (root: string) => invoke<GitStatus>("git_status", { root }),
  /** 初始化仓库（已初始化则直接返回状态） */
  gitInit: (root: string) => invoke<GitStatus>("git_init", { root }),
  /** 差异文本：staged=true 为暂存区 vs HEAD，false 为工作区 vs 暂存区 */
  gitDiff: (root: string, path: string, staged: boolean) =>
    invoke<string>("git_diff", { root, path, staged }),
  /** 读取文件在 head 或 index 中的内容（供 Diff 左右两侧） */
  gitShowFile: (root: string, path: string, rev: "head" | "index") =>
    invoke<GitFileContent>("git_show_file", { root, path, rev }),
  /** 暂存文件；paths 省略/为空表示暂存全部 */
  gitStage: (root: string, paths?: string[]) =>
    invoke<void>("git_stage", { root, paths: paths ?? null }),
  /** 取消暂存；paths 省略/为空表示取消全部 */
  gitUnstage: (root: string, paths?: string[]) =>
    invoke<void>("git_unstage", { root, paths: paths ?? null }),
  /** 提交暂存区内容，返回短哈希 */
  gitCommit: (root: string, message: string) =>
    invoke<string>("git_commit", { root, message }),
  gitBranches: (root: string) => invoke<GitBranches>("git_branches", { root }),
  gitLog: (root: string, limit?: number) =>
    invoke<GitCommit[]>("git_log", { root, limit: limit ?? null }),
};
