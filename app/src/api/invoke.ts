// Tauri invoke 封装：所有后端 IPC 调用统一走这里。
import { invoke } from "@tauri-apps/api/core";

export interface AppErrorPayload {
  code: string;
  message: string;
  detail?: string;
}

export function errMsg(e: unknown): string {
  const x = e as AppErrorPayload;
  if (x && x.message) return x.message;
  return String(e);
}

/** 网页站点元信息（来自 src-tauri/resources/adapters.json） */
export interface WebSiteInfo {
  id: string;
  name: string;
  category: string;
  description: string;
  /** 站点强项：语音交互 / 快速响应 / 代码纯逻辑 等 */
  strengths: string[];
  /** 语音首选站点（豆包）：切换模型弹窗与工作台会加专属标签 */
  voicePreferred: boolean;
  url: string;
  hosts: string[];
}

export interface WebSitesPayload {
  defaultSite: string;
  sites: WebSiteInfo[];
}

/** 第三方扩展环境（OpenCV / FFmpeg）引导条目 */
export interface ExtEnvInfo {
  id: string;
  name: string;
  hint: string;
  url: string;
  urlLabel: string;
  configured: boolean;
  root?: string;
}

/** API 兜底生成配置：网页路由全部失败时用该接口直接生成代码 */
export interface ApiFallbackConfig {
  enabled: boolean;
  baseUrl: string;
  model: string;
  /** 云端网关的 Bearer Key；本地免 Key 服务留空 */
  apiKey: string;
  timeoutMs: number;
}

/** 多智体辩论：编译失败时先请审查员给建议，再把建议 + 报错回传主脑 */
export interface DebateConfig {
  enabled: boolean;
  /** 审查员模型名（走同一个网关）；留空 = 用主模型 */
  reviewerModel: string;
  /** 最多辩论轮数（1~3） */
  maxRounds: number;
}

/** 副大脑（本地 OpenAI 兼容网关）配置 */
export interface BrainConfig {
  enabled: boolean;
  /** 副脑引擎：rpa（默认，走右侧网页 AI）/ api（OpenAI 兼容网关） */
  engine: "rpa" | "api";
  baseUrl: string;
  model: string;
  /** 云端网关的 Bearer Key；本地 Ollama 等免 Key 服务留空 */
  apiKey: string;
  /** 交叉审查：主模型生成后先交给备选模型审查，再本地编译 */
  crossReview: boolean;
  timeoutMs: number;
  /** 网页路由全部失败时的 API 兜底生成 */
  apiFallback: ApiFallbackConfig;
  /** 多智体辩论（编译失败时引入审查员） */
  debate: DebateConfig;
}

/** 审查员回传结果：usedBrain=false 时前端降级为普通重试 */
export interface ReviewResult {
  advice: string;
  usedBrain: boolean;
  reviewer: string;
  note?: string;
}

/** 构建产物（dist/*.exe） */
export interface Artifact {
  name: string;
  path: string;
  bytes: number;
  /** 修改时间（毫秒时间戳） */
  modifiedMs: number;
}

/** 自举打包结果 */
export interface PackageResult {
  ok: boolean;
  root: string;
  installer?: string | null;
  tail: string;
}

/** API 兜底生成结果 */
export interface ApiGenerateResult {
  ok: boolean;
  code: string;
  model: string;
  note?: string;
}

/** 项目历史源码（用于增量开发时注入上下文） */
export interface SourceFileInfo {
  path: string;
  code: string;
  bytes: number;
}

export interface SourceBundle {
  files: SourceFileInfo[];
  totalBytes: number;
  /** 源码总量超过 512 KB，已按文件顺序截断 */
  truncated: boolean;
}

/** history.json 中的快照元信息 */
export interface HistoryMeta {
  id: string;
  label: string;
  ts: number;
  root: string;
  totalBytes: number;
  fileCount: number;
}

/** 含完整源码的历史快照 */
export interface HistoryEntry extends HistoryMeta {
  files: Array<{ path: string; code: string }>;
}

/** 本地存储占用（cache / toolchains 两个目录的实际大小） */
export interface StorageUsage {
  root: string;
  cacheBytes: number;
  toolchainBytes: number;
}

/** 模型排名条目（与自动路由同一套评分规则） */
export interface ModelRankEntry {
  id: string;
  name: string;
  rating: number;
  winRate: number;
  avgLatencyMs: number;
  score: number;
}

/** 连通性测试结果 */
export interface BrainConnection {
  ok: boolean;
  latencyMs: number;
  message: string;
}

/** 单个模型的战绩（文件 model_stats.json 使用 snake_case） */
export interface ModelStat {
  compile_success_count: number;
  compile_fail_count: number;
  fixed_count: number;
  probe_fail_count: number;
  timeout_count: number;
  avg_latency_ms: number;
  latency_samples: number;
  score: number;
  updated_at: number;
}

export interface ModelStats {
  models: Record<string, ModelStat>;
}

/** 最近项目（工作区记忆，%APPDATA%/WebToExe/workspace.json，新→旧最多 10 条） */
export interface RecentProject {
  path: string;
  /** 最后使用的技能名（决定 C++/Python 流水线） */
  skill: string;
  /** 最后打开时间（epoch 毫秒） */
  ts: number;
  /** 最后状态备注（如「构建成功 · main.exe」） */
  note: string;
}

/** 报错清洗结果：usedBrain=false 表示走了本地正则兜底 */
export interface SquashResult {
  text: string;
  usedBrain: boolean;
  note?: string;
}

/** 任务路由结果：target 为站点 id（如 deepseek / kimi） */
export interface RouteResult {
  target: string;
  prompt: string;
  usedBrain: boolean;
  note?: string;
  /** 得分顺延的备选站点（首选失败/10 秒无响应时降级使用） */
  alternatives: string[];
  rating: number;
  winRate: number;
  avgLatencyMs: number;
}

/** Project RAG：单文件结构分析（路径 + 签名） */
export interface AnalyzedFile {
  path: string;
  bytes: number;
  signatures: string[];
}

export interface AnalyzeResult {
  files: AnalyzedFile[];
  totalBytes: number;
}

/** 技能元信息（skills/ 目录下的散装 .md 或技能包目录 <id>/） */
export interface SkillMeta {
  name: string;
  title: string;
  bytes: number;
  /** 目标语言：python / cpp（决定写入文件名与构建流水线） */
  language: string;
  /** 技能包描述（散装 md 为空串） */
  description: string;
  /** 技能包版本（散装 md 为空串） */
  version: string;
  /** 是否为 zip 技能包安装（skills/<id>/ 目录） */
  packaged: boolean;
}

/** 副大脑 RAG 选文件结果：usedBrain=false 时前端走本地启发式 */
export interface SelectFilesResult {
  files: string[];
  usedBrain: boolean;
  note?: string;
}

export const api = {
  pickProjectDir: () => invoke<{ path: string | null }>("pick_project_dir"),
  validateCppProject: (root: string) =>
    invoke<{ ok: boolean; entry_files: string[]; errors: string[] }>("validate_cpp_project", {
      root,
    }),
  writeCode: (root: string, code: string, language?: "cpp" | "python" | "html") =>
    invoke<{
      entryPath: string;
      files: Array<{ path: string; bytes: number }>;
      backup: string | null;
      /** 写入目标是平台自身源码：前端改动热重载，Rust 改动需重启 */
      selfUpdate: boolean;
      /** Diff 增量结果：补丁已应用到本地原文件 */
      diff?: {
        applied: number;
        /** REPLACE 片段里的非空行（前端绿色高亮） */
        addedLines: string[];
        /** 应用补丁后的完整源码 */
        newCode: string;
      };
    }>("write_code", { root, code, language: language ?? null }),
  /** 读取 <root>/src/ 下的全部源码（增量开发时作为上下文发给网页） */
  readProjectSources: (root: string) => invoke<SourceBundle>("read_project_sources", { root }),
  /** Project RAG 第一步：递归 src/ 提取目录树 + 函数/类签名 */
  analyzeProject: (root: string) => invoke<AnalyzeResult>("analyze_project", { root }),
  /** Project RAG 第二步：只读取点名文件的完整源码（白名单过滤） */
  readProjectFiles: (root: string, paths: string[]) =>
    invoke<SourceBundle>("read_project_files", { root, paths }),
  /** 副大脑 RAG 选文件：按「目录树+签名」挑出相关文件，失败返回空列表走启发式 */
  selectProjectFiles: (requirement: string, tree: string, candidates: string[]) =>
    invoke<SelectFilesResult>("select_project_files", { requirement, tree, candidates }),
  /** 技能列表（%APPDATA%/WebToExe/skills/*.md） */
  getSkills: () => invoke<SkillMeta[]>("get_skills"),
  /** 读取技能 md 全文（拼到系统 Prompt 最前方） */
  readSkill: (name: string) => invoke<string>("read_skill", { name }),
  /** 弹出文件对话框选择技能包 zip；用户取消返回 null */
  pickSkillPackage: () => invoke<string | null>("pick_skill_package"),
  /** 安装技能包：解压 zip 到 skills/<id>/（防路径穿越，同名覆盖升级） */
  installSkillPackage: (zipPath: string) =>
    invoke<SkillMeta>("install_skill_package", { zipPath }),
  /** 卸载技能：删除技能包目录或散装 md（内置技能不可卸载） */
  uninstallSkill: (name: string) => invoke<void>("uninstall_skill", { name }),
  /** 编译成功后保存当前源码快照到 history.json */
  saveCodeHistory: (root: string, label: string) =>
    invoke<HistoryMeta>("save_code_history", { root, label }),
  /** 历史版本列表（按项目根过滤，新→旧） */
  listCodeHistory: (root?: string) =>
    invoke<HistoryMeta[]>("list_code_history", { root: root ?? null }),
  /** 取含完整源码的历史快照（用于预览） */
  getCodeHistory: (id: string) => invoke<HistoryEntry>("get_code_history", { id }),
  /** 回滚到指定历史版本：写回 src/ 并清理快照之外的源码 */
  restoreCodeHistory: (root: string, id: string) =>
    invoke<{ entryPath: string; files: Array<{ path: string; bytes: number }> }>(
      "restore_code_history",
      { root, id },
    ),
  getToolchainStatus: (id: string) =>
    invoke<{
      id: string;
      state: "unknown" | "checking" | "missing" | "installing" | "ready" | "error";
      version?: string;
      installPath?: string;
      error?: string;
    }>("get_toolchain_status", { id }),
  installToolchain: (id: string) =>
    invoke<{ accepted: boolean }>("install_toolchain", { id }),
  cancelToolchainInstall: (id: string) =>
    invoke<{ ok: boolean }>("cancel_toolchain_install", { id }),
  /** 卸载工具链：删除安装目录并清除安装记录 */
  uninstallToolchain: (id: string) =>
    invoke<{ ok: boolean; freedBytes: number }>("uninstall_toolchain", { id }),
  /** 缓存与工具链目录的实际占用 */
  getStorageUsage: () => invoke<StorageUsage>("get_storage_usage"),
  startBuild: (root: string, type: string, outputDir?: string, buildId?: string) =>
    invoke<{ buildId: string }>("start_build", { root, type, outputDir, buildId }),
  cancelBuild: (buildId: string) => invoke<{ ok: boolean }>("cancel_build", { buildId }),
  /** 安卓 APK 打包环境是否可用（内置壳模板可释放即 true；false 时 H5 降级为 Windows Web 桌面应用） */
  apkReady: () => invoke<boolean>("apk_ready"),
  openOutputDir: (path: string) => invoke<{ ok: boolean }>("open_output_dir", { path }),
  /** 当前项目 dist/ 下的构建产物（按修改时间倒序） */
  listArtifacts: (root: string) => invoke<Artifact[]>("list_artifacts", { root }),
  /** 直接运行 dist/ 下的 exe 产物 */
  runArtifact: (root: string, path: string) =>
    invoke<{ ok: boolean }>("run_artifact", { root, path }),
  /** 检测 ADB 与已连接手机（available=false 时 note 为环境引导话术） */
  adbCheck: () => invoke<{ available: boolean; devices: string[]; note: string }>("adb_check"),
  /** 把 dist/ 下的 APK 一键安装到已连接手机 */
  adbInstall: (root: string, path: string) =>
    invoke<{ ok: boolean; output: string }>("adb_install", { root, path }),
  /** 弹出系统「另存为」对话框，把编译产物复制到用户选择的位置 */
  saveOutputAs: (path: string) =>
    invoke<{ saved: boolean; path: string | null }>("save_output_as", { path }),
  /** 执行日志批量落盘（历史记录，按天一个文件） */
  appendHistoryLog: (day: string, lines: string[]) =>
    invoke<{ ok: boolean }>("append_history_log", { day, lines }),
  /** 在资源管理器中打开日志目录 */
  openLogDir: () => invoke<{ ok: boolean }>("open_log_dir"),
  /** 运行探针：带超时启动 exe，捕获 stdout/stderr，用于运行时错误判定 */
  runExeProbe: (path: string, timeoutMs = 3000, input?: string) =>
    invoke<{
      exitCode: number | null;
      timedOut: boolean;
      stdout: string;
      stderr: string;
      durationMs: number;
      interactive: boolean;
      inputSent: boolean;
      /** 异常秒退：退出码 0、运行不足 0.5 秒且无任何输出 */
      instantExit: boolean;
    }>("run_exe_probe", { path, timeoutMs, input: input ?? null }),
  /** AI 自动测试：请求副大脑根据源码生成 stdin/stdout 测试用例（失败返回空 cases） */
  generateTestCases: (root: string, language: "cpp" | "python" | "html") =>
    invoke<{
      cases: Array<{ input: string; expectedOutput: string }>;
      usedBrain: boolean;
      note?: string;
    }>("generate_test_cases", { root, language }),
  /** 逐条运行测试用例：写入 stdin、捕获 stdout 与期望值比对 */
  runTestCases: (path: string, cases: Array<{ input: string; expectedOutput: string }>, timeoutMs?: number) =>
    invoke<{
      total: number;
      passed: number;
      failed: number;
      cases: Array<{
        input: string;
        expectedOutput: string;
        actualOutput: string;
        stderr?: string;
        passed: boolean;
        timedOut: boolean;
        exitCode: number | null;
      }>;
    }>("run_test_cases", { path, cases, timeoutMs: timeoutMs ?? null }),
  /** 站点清单（「切换模型」弹窗使用） */
  getWebSites: () => invoke<WebSitesPayload>("get_web_sites"),
  /** 在右栏矩形内挂载（或切换站点）子 Webview；坐标为主窗口客户区逻辑像素 */
  mountWebChat: (siteId: string | undefined, x: number, y: number, width: number, height: number) =>
    invoke<{ ok: boolean; existed: boolean; siteId: string; url: string }>("mount_web_chat", {
      siteId: siteId ?? null,
      x,
      y,
      width,
      height,
    }),
  /** 仅更新子 Webview 矩形（右栏缩放时调用） */
  setWebChatBounds: (x: number, y: number, width: number, height: number) =>
    invoke<{ ok: boolean; mounted: boolean }>("set_web_chat_bounds", { x, y, width, height }),
  /** 显示/隐藏子 Webview（打开弹窗或离开工作台时隐藏，页面状态保留） */
  setWebChatVisible: (visible: boolean) =>
    invoke<{ ok: boolean; mounted: boolean; visible?: boolean }>("set_web_chat_visible", { visible }),
  sendWebPrompt: (text: string) =>
    invoke<{ ok: boolean; mode?: "direct" | "file"; chars?: number; parts?: number; file?: string }>(
      "send_web_prompt",
      { text },
    ),
  /** 截图转代码：弹出文件对话框选择本地图片；取消返回 null */
  pickImage: () => invoke<string | null>("pick_image"),
  /** 截图转代码：把本地图片经 RPA 注入网页附件框并自动发送指令 */
  sendWebImage: (imagePath: string, prompt?: string) =>
    invoke<{ ok: boolean; fileName: string; bytes: number }>("send_web_image", {
      imagePath,
      prompt: prompt ?? null,
    }),
  /** 用系统默认浏览器打开外链（仅 http/https） */
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  /** Qt 环境：读取已保存的 Qt MinGW 工具链路径（未配置返回 null） */
  getQtEnv: () => invoke<{ qtRoot: string } | null>("get_qt_env"),
  /** Qt 环境：校验并保存 Qt MinGW 工具链路径（如 C:\Qt\6.5.0\mingw_64） */
  saveQtEnv: (qtRoot: string) => invoke<{ qtRoot: string }>("save_qt_env", { qtRoot }),
  /** 第三方扩展环境：引导中心列表（OpenCV / FFmpeg） */
  getExtEnvs: () => invoke<ExtEnvInfo[]>("get_ext_envs"),
  /** 第三方扩展环境：严格校验并保存（自动修正时返回 corrected） */
  saveExtEnv: (lib: string, root: string) =>
    invoke<{ root: string; corrected?: string | null }>("save_ext_env", { lib, root }),
  /** 副脑 RPA 代发：结果经 web-ai-brain-reply 事件回传 */
  sendWebBrainPrompt: (prompt: string, timeoutMs?: number) =>
    invoke<{ ok: boolean }>("send_web_brain_prompt", { prompt, timeoutMs }),
  /** 自愈：提取网页精简 DOM（web-ai-dom 事件回传） */
  extractWebDom: () => invoke<{ ok: boolean }>("extract_web_dom"),
  /** 自愈：关闭右侧网页 webview（下次挂载按新选择器重建） */
  closeWebChat: () => invoke<{ ok: boolean }>("close_web_chat"),
  /** 向前端子 Webview 注入任意 JS（主题 CSS 注入、bridge 方法调用等） */
  execWebviewScript: (script: string) =>
    invoke<{ ok: boolean; mounted: boolean; error?: string }>("exec_webview_script", { script }),
  /** 自愈：副脑 API 根据 DOM 推导新选择器并落盘覆盖 */
  healSelector: (siteId: string, kind: "input" | "reply", dom: string) =>
    invoke<{ newSelector: string; oldSelector: string }>("heal_selector", { siteId, kind, dom }),
  /** 副脑扩展包：选择本地 JSON 并解析关键字段 */
  pickBrainPack: () =>
    invoke<{ baseUrl: string; model: string; apiKey: string; timeoutMs?: number } | null>(
      "pick_brain_pack",
    ),
  /** 手动兜底：读取系统剪贴板并提取 C++ 代码（中栏「从剪贴板读取代码」） */
  readClipboardCode: () => invoke<{ code: string; bytes: number }>("read_clipboard_code"),
  /** 手动兜底：让网页桥接立即全页扫描代码块并通过 web-ai-code 回传 */
  forceExtractWebCode: () => invoke<{ ok: boolean }>("force_extract_web_code"),
  getBrainConfig: () => invoke<BrainConfig>("get_brain_config"),
  saveBrainConfig: (config: BrainConfig) =>
    invoke<BrainConfig>("save_brain_config", { config }),
  /** 测试副大脑连通性：不抛错，用 ok=false + message 表示失败 */
  testBrainConnection: (config: BrainConfig) =>
    invoke<BrainConnection>("test_brain_connection", { config }),
  getModelStats: () => invoke<ModelStats>("get_model_stats"),
  /** 模型排名（交叉审查选备选模型、战绩排序共用） */
  getModelRank: () => invoke<ModelRankEntry[]>("get_model_rank"),
  /** 记录模型战绩：success / fixed / compile_fail / probe_fail / timeout / latency */
  recordModelStat: (
    model: string,
    event: "success" | "fixed" | "compile_fail" | "probe_fail" | "timeout" | "latency",
    latencyMs?: number,
  ) => invoke<ModelStat>("record_model_stat", { model, event, latencyMs: latencyMs ?? null }),
  resetModelStats: () => invoke<{ ok: boolean }>("reset_model_stats"),
  /** 编译报错清洗：后端保证不抛错，失败时返回本地正则压缩结果 */
  squashErrors: (raw: string) => invoke<SquashResult>("squash_errors", { raw }),
  /** 多智体辩论：请审查员审查「代码 + 报错」；后端保证不抛错 */
  reviewCode: (code: string, error: string) =>
    invoke<ReviewResult>("review_code", { code, error }),
  /** 自举打包：在平台自身源码目录执行 npx tauri build */
  packageSelf: (root?: string) =>
    invoke<PackageResult>("package_self", { root: root ?? null }),
  /** API 兜底生成：网页路由全部失败时直接调用保存的 OpenAI 兼容接口 */
  generateViaApi: (requirement: string) =>
    invoke<ApiGenerateResult>("generate_via_api", { requirement }),
  /** 需求路由：后端保证不抛错，副大脑不可用时按本地关键词兜底 */
  routePrompt: (requirement: string) =>
    invoke<RouteResult>("route_prompt", { requirement }),
  getAppInfo: () => invoke<{ version: string; platform: string }>("get_app_info"),
  clearCache: () => invoke<{ ok: boolean; freedBytes: number }>("clear_cache"),
  /** 最近打开的项目列表（工作区记忆） */
  getRecentProjects: () => invoke<RecentProject[]>("get_recent_projects"),
  /** 记录一次项目打开/状态更新（同路径去重上移；note 为空时保留旧状态） */
  recordProjectOpen: (path: string, skill: string, note: string) =>
    invoke<void>("record_project_open", { path, skill, note }),
};
