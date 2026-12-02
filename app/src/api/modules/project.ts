// project 域 IPC（由 invoke.ts 聚合为统一的 api 对象）。
import { invoke } from "@tauri-apps/api/core";
import type { AnalyzeResult, AuditStats, CodeIndexSearch, ExternalToolStatus, GrepResult, HistoryEntry, HistoryMeta, PathOpResult, ProjectFileEntry, ProjectMeta, RecentProject, RootProbe, SelectFilesResult, SourceBundle, SquashResult, UiStyleOutcome, WindowPixels } from "../types";
export const projectApi = {
  pickProjectDir: () => invoke<{ path: string | null }>("pick_project_dir"),
/** 未选目录时自动在默认工作区建项目目录（需求词 + 时间戳），返回英文物理目录名 */
  createAutoProject: (name: string, baseDir?: string) =>
    invoke<{ root: string; name: string; projectId: string; title: string }>(
      "create_auto_project",
      {
        name,
        baseDir: baseDir ?? null,
      },
    ),
/** RAE 规范项目创建：建 src/ + .wte/ 骨架，返回完整 ProjectMeta */
  createRaeProject: (projectName: string, rootDir?: string, template?: string) =>
    invoke<ProjectMeta>("create_rae_project", {
      projectName,
      rootDir: rootDir ?? null,
      template: template ?? null,
    }),
  validateCppProject: (root: string) =>
    invoke<{ ok: boolean; entry_files: string[]; errors: string[] }>("validate_cpp_project", {
      root,
    }),
  writeCode: (
    root: string,
    code: string,
    language?: "cpp" | "python" | "html",
    skipHtmlValidation?: boolean,
    /** A 级守卫：本轮 read_file 过的相对路径；传数组＝严格模式（覆盖命门文件前必须先读过） */
    readPaths?: string[],
    /** 并发写保护（CAS）：读到的各文件 sha256；磁盘已变（别人先改了）→ 整笔拒绝写 */
    expectShas?: Array<{ path: string; sha: string }>,
  ) =>
    invoke<{
      entryPath: string;
      files: Array<{ path: string; bytes: number; sha?: string }>;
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
      /** 落盘前的本地自动修复记录（MinGW 宽字符 L"" 等），无修复时不返回 */
      fixes?: string[];
    }>("write_code", {
      root,
      code,
      language: language ?? null,
      skipHtmlValidation: skipHtmlValidation ?? null,
      readPaths: readPaths ?? null,
      expectShas: expectShas ?? null,
    }),
/** 读取 <root>/src/ 下的全部源码（增量开发时作为上下文发给网页） */
  readProjectSources: (root: string) => invoke<SourceBundle>("read_project_sources", { root }),
/** 项目目录体检：全量语言扫整个项目根，回答「这是不是真的项目源码目录」 */
  probeProjectRoot: (root: string) => invoke<RootProbe>("probe_project_root", { root }),
/** 全量源码读取：扫整个项目根（非 C++ 专用），供分析任意项目注入真实源码 */
  readProjectSourcesAll: (root: string) => invoke<SourceBundle>("read_project_sources_all", { root }),
/** Project RAG 第一步：递归 src/ 提取目录树 + 函数/类签名 */
  analyzeProject: (root: string) => invoke<AnalyzeResult>("analyze_project", { root }),
/** 本地语义索引：按路径、符号与正文代码块检索，缓存只写平台私有目录 */
  searchProjectCode: (root: string, query: string, limit = 8) =>
    invoke<CodeIndexSearch>("search_project_code", { root, query, limit }),
/** 自检流水线确定性统计：文件数/行数/字节/语言分布，供 audit_project 模板出报告+大屏 */
  auditProjectStats: (root: string) => invoke<AuditStats>("audit_project_stats", { root }),
/** Project RAG 第二步：只读取点名文件的完整源码（白名单过滤） */
  readProjectFiles: (root: string, paths: string[]) =>
    invoke<SourceBundle>("read_project_files", { root, paths }),
/** 右栏「项目文件」树：列出项目全部源码/文本文件（跳过噪声目录与快照目录，不读内容） */
  listProjectFiles: (root: string) => invoke<ProjectFileEntry[]>("list_project_files", { root }),
/** 文件树 CRUD：新建目录（可多级） */
  createProjectDir: (root: string, path: string) =>
    invoke<PathOpResult>("create_project_dir", { root, path }),
/** 文件树 CRUD：删除文件或目录（递归） */
  deleteProjectPath: (root: string, path: string) =>
    invoke<PathOpResult>("delete_project_path", { root, path }),
/** 文件树 CRUD：重命名 / 移动（自动创建目标父目录） */
  renameProjectPath: (root: string, from: string, to: string) =>
    invoke<PathOpResult>("rename_project_path", { root, from, to }),
/** 命令面板全局搜索：大小写不敏感地扫全项目源码，返回命中行 */
  grepProject: (
    root: string,
    query: string,
    maxResults?: number,
    opts?: { caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean },
  ) =>
    invoke<GrepResult>("grep_project", {
      root,
      query,
      maxResults: maxResults ?? null,
      caseSensitive: opts?.caseSensitive ?? false,
      wholeWord: opts?.wholeWord ?? false,
      regex: opts?.regex ?? false,
    }),
/** 副大脑 RAG 选文件：按「目录树+签名」挑出相关文件，失败返回空列表走启发式 */
  selectProjectFiles: (requirement: string, tree: string, candidates: string[]) =>
    invoke<SelectFilesResult>("select_project_files", { requirement, tree, candidates }),
/**
   * DSH 一键接入前置探测：宿主是否找得到可用的 npx（托管绿色 Node / PATH / 常见安装位置）。
   * available=false 时前端应友好提示并自动环境自愈，避免拉起时弹 Windows 系统错误框。
   */
  npxProbe: () =>
    invoke<{ available: boolean; path: string; safeCwd: string }>("npx_probe"),
/**
   * Self-Improving 级别三 · 源码自举：返回平台自身源码根（已安装发行版无源码返回 null）。
   * 主脑经 read_self_source / apply_self_patch 自改源码。
   */
  getSelfSourceRoot: () => invoke<string | null>("get_self_source_root"),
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
/**
   * 语言物理绝缘：写入前清理 src/ 里其它语言的残留源码（有残留时连 dist/ 旧产物一起清空）；
   * `entry` 传需求点名的入口名（`snake.cpp`）时，会把 src/main.cpp 就地改名成它。
   * 返回 { removed: 清掉的残留数, entry: 真正改成的名（null=没改） }。
   */
  prepareProjectSrc: (root: string, language: string, entry?: string) =>
    invoke<{ removed: number; entry: string | null }>("prepare_project_src", { root, language, entry }),
/** 账本最近 N 条（默认 5，封顶 30）；文件不存在返回空数组 */
  kernelLedgerRecent: (limit = 5) =>
    invoke<
      Array<{
        taskId: string;
        ts: number;
        score: number;
        bucket: string;
        tier: string;
        rounds: number;
        tokens: number;
        costCents: number;
        ok: boolean;
        stopReason: string;
        l6Enabled?: boolean;
      }>
    >("kernel_ledger_recent", { limit }),
/**
   * 把本轮需求点名的产物名写进 `<项目>/.wte/meta.json`：
   *   product = snake（物理文件名）、productTitle = 贪吃蛇（列表展示名）。
   * 不传 product 则清除物理名覆盖，回退中文 title。
   */
  setProjectProduct: (root: string, product: string, title?: string) =>
    invoke<{ ok: boolean }>("set_project_product", { root, product, title }),
/** 跨网互联探测：本机局域网 IP + Tailscale 虚拟局域网地址（手机 4G 远控用，不需手填） */
  remoteProbe: () =>
    invoke<{
      gatewayPort: number;
      lanIp: string | null;
      tailscale: {
        installed: boolean;
        online: boolean;
        ip: string | null;
        dnsName: string | null;
        exe: string | null;
      };
      cloudflared: boolean;
      recommend: string;
    }>("remote_probe"),
/** 执行日志批量落盘（历史记录，按天一个文件） */
  appendHistoryLog: (day: string, lines: string[]) =>
    invoke<{ ok: boolean }>("append_history_log", { day, lines }),
/** 运行探针：带超时启动 exe，捕获 stdout/stderr，用于运行时错误判定。
   *  deepProbe=true 时 GUI 分支会在 Kill 前抓一次窗口像素（模块四）。 */
  runExeProbe: (path: string, timeoutMs = 3000, input?: string, deepProbe = false, launcher = false) =>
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
      /** 子进程 pid；0 = 未拿到 */
      pid: number;
      /** 模块四 · 深度 GUI 探针抓到的窗口像素；未开启或非 GUI 时为 null */
      pixels?: WindowPixels | null;
      /** G07 产物探活：超时驻留时读到的窗口标题（控制台程序为空） */
      windowTitle?: string | null;
    }>("run_exe_probe", {
      path,
      timeoutMs,
      input: input ?? null,
      deepProbe: deepProbe || null,
      launcher: launcher || null,
    }),
/** 后台 RPA 探测：拉起不可见 Webview 加载目标 URL（网页插件接入用，不占可见网页区） */
  spawnRpaProbe: (url: string, themeMode?: string | null) =>
    invoke<{ ok: boolean }>("spawn_rpa_probe", { url, themeMode: themeMode ?? null }),
/** 后台 RPA 探测：关闭不可见 Webview（拿完结果 / 出错都调用，避免残留） */
  closeRpaProbe: () => invoke<{ ok: boolean }>("close_rpa_probe"),
/** 本地 HTML 验收探针：隐藏 Webview 加载 file:// 页面并自动点击，结果经 probe-ui-result 事件回传 */
  spawnUiProbe: (htmlPath: string) =>
    invoke<{ ok: boolean }>("spawn_ui_probe", { htmlPath }),
/** 关闭本地 HTML 验收探针 */
  closeUiProbe: () => invoke<{ ok: boolean }>("close_ui_probe"),
/** 🎨 UI Cloner：截图或网址 → 设计令牌（Rust 原生，零新依赖）。
   *  imagePath 传本地截图绝对路径；url 传 http(s) 网址。二者给其一。
   *  成功时 tokens 含强约束注入块（tokensBlock），前端写入 designTokens 后随下次代码生成注入 System Prompt。 */
  analyzeUiStyle: (imagePath?: string | null, url?: string | null) =>
    invoke<UiStyleOutcome>("analyze_ui_style", {
      imagePath: imagePath ?? null,
      url: url ?? null,
    }),
/** 编译报错清洗：后端保证不抛错，失败时返回本地正则压缩结果 */
  squashErrors: (raw: string) => invoke<SquashResult>("squash_errors", { raw }),
/** 10 个 Windows 效率工具的安装与接入状态（cli / gui / duplicate）。 */
  externalToolsProbe: () => invoke<ExternalToolStatus[]>("external_tools_probe"),
/** 选择一张 PNG 作为应用图标：转多尺寸 ICO 写入 <root>/assets/app.ico，下次构建自动注入 exe。
   *  返回 null = 用户取消；ok=false + error = 选图后处理失败。 */
  pickAppIcon: (root: string) =>
    invoke<{
      ok: boolean;
      icoPath: string | null;
      bytes: number;
      sizes: number[];
      canceled: boolean;
      error: string | null;
    } | null>("pick_app_icon", { root }),
/** 选择一张 PNG 作为 Web 桌面应用的启动屏：校验后写入 <root>/assets/splash.png，
   *  下次 H5→exe 构建以 RCDATA 内嵌，启动器先显示再拉起浏览器。
   *  返回 null = 用户取消；ok=false + error = 选图后处理失败。 */
  pickAppSplash: (root: string) =>
    invoke<{
      ok: boolean;
      pngPath: string | null;
      bytes: number;
      canceled: boolean;
      error: string | null;
    } | null>("pick_app_splash", { root }),
/** 最近打开的项目列表（工作区记忆） */
  getRecentProjects: () => invoke<RecentProject[]>("get_recent_projects"),
  /** 按目录名在常见位置（盘符根/桌面/文档/下载）浅层查找目录，返回候选绝对路径 */
  findDirByName: (name: string) => invoke<string[]>("find_dir_by_name", { name }),
/** 记录一次项目打开/状态更新（同路径去重上移；note 为空时保留旧状态） */
  recordProjectOpen: (path: string, skill: string, note: string) =>
    invoke<void>("record_project_open", { path, skill, note }),
  /** 从最近项目记忆里彻底移除一条（只删记录，不删磁盘目录） */
  forgetRecentProject: (path: string) => invoke<void>("forget_recent_project", { path }),
};
