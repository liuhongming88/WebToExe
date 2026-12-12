// build 域 IPC（由 invoke.ts 聚合为统一的 api 对象）。
import { invoke } from "@tauri-apps/api/core";
import type { Artifact, BootstrapApplyResult, BootstrapConfig, BootstrapPatch, BootstrapSourceFile, BuildOutputSlice, CcachePref, ExtEnvInfo, PackageResult, SmokeVerdict, StorageUsage, SyntaxReport } from "../types";
export const buildApi = {
/**
   * npm 包形态预检（DSH 市场接入前必查）：`npm view` 读真实 package.json。
   * `dshBundle && !hasBin && !hasMain` = DSH 宿主插件（Cordis patch），npx 拉不起来；
   * `runnable` 才代表可以 `npx -y name@ver` 当 MCP server 拉起。
   */
  npmProbePackage: (name: string, version?: string | null) =>
    invoke<{
      ok: boolean;
      spec: string;
      name?: string;
      version?: string;
      hasBin: boolean;
      hasMain: boolean;
      dshBundle: boolean;
      runnable: boolean;
      detail: string;
    }>("npm_probe_package", { name, version: version ?? null }),
  getToolchainStatus: (id: string) =>
    invoke<{
      id: string;
      state: "unknown" | "checking" | "missing" | "installing" | "ready" | "error";
      version?: string;
      installPath?: string;
      error?: string;
    }>("get_toolchain_status", { id }),
  /** 工具链下载源列表（首选 + 备用镜像），前端展示可点击下载链接 */
  getToolchainDownloads: (id: string) =>
    invoke<{
      id: string;
      displayName: string;
      version: string;
      sizeBytes: number;
      urls: { label: string; url: string }[];
    }>("get_toolchain_downloads", { id }),
  installToolchain: (id: string) =>
    invoke<{ accepted: boolean }>("install_toolchain", { id }),
  cancelToolchainInstall: (id: string) =>
    invoke<{ ok: boolean }>("cancel_toolchain_install", { id }),
/** 卸载工具链：删除安装目录并清除安装记录 */
  uninstallToolchain: (id: string) =>
    invoke<{ ok: boolean; freedBytes: number }>("uninstall_toolchain", { id }),
/** 缓存与工具链目录的实际占用 */
  getStorageUsage: () => invoke<StorageUsage>("get_storage_usage"),
/** 构建产物模式：kid=儿童 / pro=专业（默认）/ dev=开发者，决定注入的专属 Logo 与标题 Emoji */
  startBuild: (root: string, type: string, outputDir?: string, buildId?: string, mode?: "kid" | "pro" | "dev", sourceHtmlPath?: string) =>
    invoke<{ buildId: string }>("start_build", { root, type, outputDir, buildId, mode: mode ?? "pro", sourceHtmlPath }),
  cancelBuild: (buildId: string) => invoke<{ ok: boolean }>("cancel_build", { buildId }),
/**
   * M3-1 yield 构建会话：按 offset 增量拉取构建输出（与 build://log 事件互补，
   * 用于补齐历史与断点续传）。offset 首次传 0，返回 nextOffset 供下次使用。
   */
  getBuildOutput: (buildId: string, offset: number) =>
    invoke<BuildOutputSlice>("get_build_output", { buildId, offset }),
/** 当前项目 dist/ 下的构建产物（按修改时间倒序） */
  listArtifacts: (root: string) => invoke<Artifact[]>("list_artifacts", { root }),
/** 直接运行 dist/ 下的 exe 产物 */
  runArtifact: (root: string, path: string) =>
    invoke<{ ok: boolean }>("run_artifact", { root, path }),
/** 删除 dist/ 下的某个构建产物（产物列表的垃圾桶按钮） */
  deleteArtifact: (root: string, path: string) =>
    invoke<{ ok: boolean }>("delete_artifact", { root, path }),
/** 在系统文件管理器中定位并选中 dist/ 下的构建产物（「打开」按钮） */
  revealArtifact: (root: string, path: string) =>
    invoke<{ ok: boolean }>("reveal_artifact", { root, path }),
/** 一键生成手机端 APK：内置单文件 H5 + 平台内置壳模板（无需 Android SDK），产物复制到桌面 */
  buildMobileApk: (opts?: { host?: string; port?: number; secure?: boolean }) =>
    invoke<{ ok: boolean; apkPath: string; note: string }>("build_mobile_apk", {
      host: opts?.host ?? null,
      port: opts?.port ?? null,
      secure: opts?.secure ?? null,
    }),
/** G07 产物探活统一裁决：一次调用返回 ok / 退出码 / 存活时长 / 窗口标题 / 原因 */
  probeArtifact: (path: string, timeoutMs = 3000, launcher = false) =>
    invoke<SmokeVerdict>("probe_artifact", { path, timeoutMs, launcher }),
/** Qt 环境：读取已保存的 Qt MinGW 工具链路径（未配置返回 null） */
  getQtEnv: () => invoke<{ qtRoot: string } | null>("get_qt_env"),
/** Qt 环境：校验并保存 Qt MinGW 工具链路径（如 C:\Qt\6.5.0\mingw_64） */
  saveQtEnv: (qtRoot: string) => invoke<{ qtRoot: string }>("save_qt_env", { qtRoot }),
/** 第三方扩展环境：引导中心列表（OpenCV / FFmpeg） */
  getExtEnvs: () => invoke<ExtEnvInfo[]>("get_ext_envs"),
/** 第三方扩展环境：严格校验并保存（自动修正时返回 corrected） */
  saveExtEnv: (lib: string, root: string) =>
    invoke<{ root: string; corrected?: string | null }>("save_ext_env", { lib, root }),
/** 自举打包：在平台自身源码目录执行 npx tauri build */
  packageSelf: (root?: string) =>
    invoke<PackageResult>("package_self", { root: root ?? null }),
/** 自举更新：写临时 bat → 静默安装新包 → 重启；后端启动脚本后立即退出当前进程 */
  applyBootstrapUpdate: (setupPath: string, appExePath?: string | null) =>
    invoke<void>("apply_bootstrap_update", { setupPath, appExePath: appExePath ?? null }),
/** ccache 编译缓存偏好：读取 / 保存（默认关）。构建侧据此做确定性分派。 */
  ccacheGetPref: () => invoke<CcachePref>("ccache_get_pref"),
  ccacheSetPref: (pref: CcachePref) => invoke<{ ok: boolean }>("ccache_set_pref", { pref }),
/** M2 语法预检门禁：g++ -fsyntax-only 逐文件快检（<1s），只拦确定语法错误，工具链异常一律放行。
 *  file（可选）：相对项目根的单文件路径，写后增量验证只查这一个文件，避免全项目 8 并发 g++。 */
  syntaxCheck: (root: string, file?: string) =>
    invoke<SyntaxReport>("syntax_check", { root, file: file ?? null }),
  clearCache: () => invoke<{ ok: boolean; freedBytes: number }>("clear_cache"),
/** 开发者自举：读取/保存配置（开关 + 绑定源码根） */
  getBootstrapConfig: () => invoke<BootstrapConfig>("get_bootstrap_config"),
  saveBootstrapConfig: (config: BootstrapConfig) =>
    invoke<BootstrapConfig>("save_bootstrap_config", { config }),
/** 安全打补丁：先备份 .bak 再写入源码根内的相对路径 */
  bootstrapApplyPatches: (root: string, patches: BootstrapPatch[]) =>
    invoke<BootstrapApplyResult>("bootstrap_apply_patches", { root, patches }),
/** 编译失败回滚：用 .bak 还原指定文件 */
  bootstrapRollback: (root: string, paths: string[]) =>
    invoke<string[]>("bootstrap_rollback", { root, paths }),
/** 读取源码根内的文件片段作为 AI 上下文（单文件上限 256KB） */
  bootstrapReadFiles: (root: string, paths: string[]) =>
    invoke<BootstrapSourceFile[]>("bootstrap_read_files", { root, paths }),
/** 把修复 Prompt 发给副大脑，返回原始 Markdown（含 ```rust/ts 文件名 代码块） */
  bootstrapAskAi: (prompt: string) => invoke<string>("bootstrap_ask_ai", { prompt }),
/** Self-Improving 级别四 · 自举沙箱：把平台自身源码文件还原到最近一次自改前的快照。 */
  rollbackSelfPatch: (root: string, path: string) =>
    invoke<{ ok: boolean; path: string; restoredBytes: number }>("rollback_self_patch", {
      root,
      path,
    }),
};
