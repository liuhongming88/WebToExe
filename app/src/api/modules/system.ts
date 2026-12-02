// system 域 IPC（由 invoke.ts 聚合为统一的 api 对象）。
import { invoke } from "@tauri-apps/api/core";
import type { CrashReport, FederationReport, FederationStatus, MemoryBundle, PublishConfig, RustApplyPatchResult, UpgradeCandidate, UserProfile } from "../types";

/** 逐 hunk Diff 的一个独立变更块（行号 1 起始） */
export interface DiffHunk {
  index: number;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  oldText: string;
  newText: string;
  added: number;
  removed: number;
}

export interface ApplyDiffHunksResult {
  ok: boolean;
  newCode: string;
  kept: number;
  restored: number;
  total: number;
}
export const systemApi = {
/** 崩溃诊断：上报结构化报告，后端返回只读诊断指令（不写盘、不改代码） */
  reportCrash: (report: CrashReport) => invoke<string>("report_crash", { report }),
/**
   * 能力升级中心 · 只读巡检已装技能/插件的上游更新。
   * domains = 常用任务画像的 top 域；传空数组 = 手动全量检查。
   */
  checkInstalledUpdates: (domains: string[]) =>
    invoke<UpgradeCandidate[]>("check_installed_updates", { domains }),
/** 打开外部应用（白名单：浏览器 / 编辑器 / 系统应用，或允许目录内可执行文件） */
  osOpenApp: (target: string, args?: string[], projectRoot?: string) =>
    invoke<{ ok: boolean; target: string; launched: boolean }>("os_open_app", {
      target,
      args: args ?? null,
      projectRoot: projectRoot ?? null,
    }),
// ---- 一键发布（Gitee / GitHub Release）----
  getPublishConfig: () => invoke<PublishConfig>("get_publish_config"),
  savePublishConfig: (cfg: PublishConfig) => invoke<PublishConfig>("save_publish_config", { cfg }),
/** 创建 Release 并上传附件；进度走 publish://log 事件，返回 Release 网页链接 */
  publishRelease: (tagName: string, title: string, notes: string, filePath: string) =>
    invoke<{ ok: boolean; url: string }>("publish_release", { tagName, title, notes, filePath }),
/** 在资源管理器中打开日志目录 */
  openLogDir: () => invoke<{ ok: boolean }>("open_log_dir"),
// ---- 联邦自进化（P1 采集 / P2 上行）：报告只落本地，默认不外发 ----
  /** 采集一份脱敏问题报告（写本地 pending，不发网络） */
  reportIssue: (args: {
    stage: string;
    errorClass: string;
    signature: string;
    detail?: string | null;
    repro?: unknown;
    fixAction?: { kind: string; applied: boolean; target?: string; description?: string } | null;
    usage?: unknown;
  }) =>
    invoke<FederationReport>("report_issue", {
      stage: args.stage,
      errorClass: args.errorClass,
      signature: args.signature,
      detail: args.detail ?? null,
      repro: args.repro ?? null,
      fixAction: args.fixAction ?? null,
      usage: args.usage ?? null,
    }),
/** 联邦上报状态：待发送条数 + 通道是否已配置（不返回 token） */
  federationStatus: () => invoke<FederationStatus>("report_status"),
/** 清空本地待发送报告 */
  clearPendingReports: () => invoke<number>("clear_pending_report_cache"),
/** 立即上报（仅 report_config.json 已启用且配置完整时可用） */
  flushReportsNow: () =>
    invoke<{ sent: number; failed: number; remaining: number }>("flush_reports_now"),
/** 保存反馈仓库上报配置（token 前后空白自动 trim） */
  saveReportConfig: (p: {
    enabled: boolean;
    owner: string;
    repo: string;
    token: string;
    endpoint?: string;
  }) => invoke<{ enabled: boolean; owner: string; repo: string; endpoint: string }>("save_report_config", p),
/** 用户画像持久化：首次安装 Onboarding 问答采集（年纪/身份/用途/平台偏好），
   *  落盘 %APPDATA%/WebToExeLhm/profile.json，重启不丢。 */
  profileLoad: () => invoke<UserProfile>("profile_load"),
  profileSave: (profile: UserProfile) => invoke<{ ok: boolean }>("profile_save", { profile }),
  getAppInfo: () => invoke<{ version: string; platform: string }>("get_app_info"),
/**
   * 主脑推理中途提问（ask_user）回传：把用户选择交给后端，恢复被暂停的主脑循环。
   * 契约：id = orchestrator://ask_user 事件里的 id；choice = 点选的 phrase 或自由文本。
   * 空串 = 用户取消/跳过，由后端决定重问或继续。
   */
  resolveAskUser: (id: string, choice: string) =>
    invoke<{ ok: boolean }>("resolve_ask_user", { id, choice }),
/** 模块二 · Rust 补丁：读文件 → 应用 SEARCH/REPLACE → 成功回写。
   *  backup=true（源码自举域）时，写入前先快照原始内容到自举沙箱，供 rollbackSelfPatch 一键还原。 */
  applySearchReplace: (
    root: string,
    path: string,
    patchText: string,
    backup = false,
    /** 并发写保护（CAS）：读到的这个文件的 sha256；磁盘已变（别人先改了）→ 拒绝应用 */
    expectSha?: string,
  ) =>
    invoke<RustApplyPatchResult>("apply_search_replace", {
      root,
      path,
      patchText,
      backup,
      expectSha: expectSha ?? null,
    }),
/** 记忆管理 Agent：读取三本长期记忆库（env / prefs / fixes） */
  memoryLoad: () => invoke<MemoryBundle>("memory_load"),
/** 记忆管理 Agent：记录一条环境经验（已部署的第三方库 → 路径），返回当前条数 */
  memoryRememberEnv: (lib: string, path: string, project: string) =>
    invoke<number>("memory_remember_env", { lib, path, project }),
/** 记忆管理 Agent：记录一条用户偏好，返回当前条数 */
  memoryRememberPref: (key: string, value: string) =>
    invoke<number>("memory_remember_pref", { key, value }),
/** 记忆管理 Agent：记录一条「报错 → 解决方案」，返回当前条数 */
  memoryRememberFix: (error: string, fix: string, req?: string) =>
    invoke<number>("memory_remember_fix", { error, fix, req: req ?? null }),
/** 记忆管理 Agent：扫描项目内已部署的库目录并沉淀成环境经验，返回新增条数 */
  memoryCaptureEnv: (root: string) => invoke<number>("memory_capture_env", { root }),
/** 记忆管理 Agent：一键清空记忆库（env | prefs | fixes | all） */
  memoryClear: (kind: string) => invoke<void>("memory_clear", { kind }),
  /** 只读计算新旧文本的独立变更块，供 Diff 审阅逐块接受/拒绝 */
  computeDiffHunks: (original: string, modified: string) =>
    invoke<DiffHunk[]>("compute_diff_hunks", { original, modified }),
  /** 应用逐块决定并写回工作区文件；磁盘已变化时后端拒绝并返回 DIFF_CONFLICT */
  applyDiffHunks: (
    root: string,
    path: string,
    original: string,
    modified: string,
    /** 要还原为旧版的 hunk 下标；其余保持新版 */
    rejected: number[],
    expectSha?: string,
  ) =>
    invoke<ApplyDiffHunksResult>("apply_diff_hunks", {
      root,
      path,
      original,
      modified,
      rejected,
      expectSha: expectSha ?? null,
    }),
};
