// misc 域 IPC（由 invoke.ts 聚合为统一的 api 对象）。
import { invoke } from "@tauri-apps/api/core";
import type { ApiGenerateResult, IntentResult, PluginInfo, ToolChatResult, TraySnapshot, UpgradeOutcome } from "../types";
export const miscApi = {
/**
   * 主脑自主吞噬（V6.3）：按关键字搜索本机 exe（常用目录递归 + where 兜底）。
   * 返回多个候选时前端弹窗让用户确认选哪个。
   */
  searchLocalExe: (keyword: string) =>
    invoke<Array<{ path: string; name: string }>>("search_local_exe", { keyword }),
/**
   * 主脑自动吞噬编排：搜索 → 唯一则直接封装成插件（status=installed），
   * 多个则返回候选取舍（status=needs_choice，前端弹窗确认后再 confirmAutoInstall）。
   */
  autoInstallExe: (keyword: string) =>
    invoke<
      | { status: "installed"; info: PluginInfo }
      | {
          status: "needs_choice";
          keyword: string;
          candidates: Array<{ path: string; name: string }>;
        }
    >("auto_install_exe", { keyword }),
/** 用户在候选弹窗点选后恢复封装（后端复验黑名单） */
  confirmAutoInstall: (exePath: string) =>
    invoke<PluginInfo>("confirm_auto_install", { exePath }),
/** 能力升级中心 · 用户确认后升级（技能备份回滚 / 插件原子替换） */
  upgradeInstalled: (kind: "skill" | "plugin", id: string) =>
    invoke<UpgradeOutcome>("upgrade_installed", { kind, id }),
/**
   * OS 级删除。confirm != true 只返回 preview（文件数）不删除——
   * 铁律「先 list_dir 确认再删」由主脑 Prompt + 本参数双重保证。
   */
  osDeleteEntry: (
    path: string,
    confirm: boolean,
    recursive: boolean,
    projectRoot?: string,
  ) =>
    invoke<{
      ok: boolean;
      path: string;
      deleted: boolean;
      preview: number | null;
      freedBytes: number;
      /** 删除前隔离落点（.wte-quarantine），物理删除后仍可找回 */
      quarantine?: string | null;
    }>("os_delete_entry", { path, confirm, recursive, projectRoot: projectRoot ?? null }),
/** 静默确保运行时就绪（已就绪直接返回，否则自动下载安装）；供触发点无感调用 */
  ensureRuntime: (id: string) =>
    invoke<{
      id: string;
      state: "missing" | "ready" | "error";
      version?: string;
      installPath?: string;
      error?: string;
    }>("ensure_runtime", { id }),
/** 环境体检：Node / Python / Git / MinGW 四件套状态（只读，无下载副作用） */
  getEnvHealth: () =>
    invoke<
      {
        id: string;
        displayName: string;
        state: "missing" | "ready" | "error";
        version?: string;
        installPath?: string;
        error?: string;
      }[]
    >("get_env_health"),
/** 一键修复：静默补齐所有缺失运行时，返回修复后体检清单 */
  fixAllEnv: () =>
    invoke<
      {
        id: string;
        displayName: string;
        state: "missing" | "ready" | "error";
        version?: string;
        installPath?: string;
        error?: string;
      }[]
    >("fix_all_env"),
/** 解析运行时主 bin 绝对路径（空串表示未就绪） */
  runtimeBinPath: (id: string) => invoke<string>("runtime_bin_path", { id }),
/**
   * 🛑 终止任务：强制结束本平台派生的编译/桥接子进程（g++ / cc1plus / node / python…）。
   * 只沿本进程的子进程链匹配，`dist/` 产物 exe 不在白名单，不会被误杀。
   */
  abortTask: () =>
    invoke<{ killed: string[]; skipped: string[] }>("abort_task", {}),
/** L7 安全红线：人类接管红色冻结弹窗后，复位后端连续拦截计数 */
  securityResetStrikes: () => invoke<null>("security_reset_strikes", {}),
/**
   * L7 防线二 · 任务级 Budget Cap：人类对「任务 Token 达上限」拍板。
   * @param approved true=继续（后端上调 Token 上限放行）；false=停止（任务终止）。
   */
  securityBudgetCapResolve: (approved: boolean) =>
    invoke<null>("security_budget_cap_resolve", { approved }),
/**
   * L6 预算口径：前端工具循环轮次与主脑共用 `%APPDATA%/WebToExeLhm/budget.json`。
   * 关闭（默认）时 `frontMaxTurns` 仍为 6，开启后与主脑轮次对齐（封顶 40）。
   */
  kernelLimits: () =>
    invoke<{
      enabled: boolean;
      maxRounds: number;
      frontMaxTurns: number;
      maxTokens: number;
      maxWallMs: number;
      configPath: string;
      ledgerPath: string;
    }>("kernel_limits", {}),
/** 打开/关闭 L6 预算内核（只改 enabled，其余 limits/reflect 原样保留） */
  kernelSetEnabled: (enabled: boolean) =>
    invoke<{
      enabled: boolean;
      maxRounds: number;
      frontMaxTurns: number;
      maxTokens: number;
      maxWallMs: number;
      configPath: string;
      ledgerPath: string;
    }>("kernel_set_enabled", { enabled }),
/** 账本汇总（默认最近 24 小时）：任务数 / 成功数 / 轮次 / Token / 金额（分） */
  kernelLedgerSummary: (hours = 24) =>
    invoke<{
      tasks: number;
      okTasks: number;
      rounds: number;
      tokens: number;
      costCents: number;
    }>("kernel_ledger_summary", { hours }),
/** 安卓 APK 打包环境是否可用（内置壳模板可释放即 true；false 时 H5 降级为 Windows Web 桌面应用） */
  apkReady: () => invoke<boolean>("apk_ready"),
  openOutputDir: (path: string) => invoke<{ ok: boolean }>("open_output_dir", { path }),
/** 用系统默认程序打开本地文件（图片看原图、文本进默认编辑器、exe/apk 直接启动） */
  openLocalPath: (path: string) => invoke<void>("open_local_path", { path }),
/** 在系统文件管理器中定位本地文件 / 打开所在目录 */
  revealLocalPath: (path: string) => invoke<void>("reveal_local_path", { path }),
/** 一键诊断包：把前端拼好的诊断文本落盘到应用数据目录，返回文件绝对路径 */
  writeDiagnostics: (content: string) =>
    invoke<{ path: string }>("write_diagnostics", { content }),
/** 检测 ADB 与已连接手机（available=false 时 note 为环境引导话术） */
  adbCheck: () => invoke<{ available: boolean; devices: string[]; note: string }>("adb_check"),
/** 把 dist/ 下的 APK 一键安装到已连接手机 */
  adbInstall: (root: string, path: string) =>
    invoke<{ ok: boolean; output: string }>("adb_install", { root, path }),
/** 一键放行防火墙入站端口（弹 UAC，供手机配对访问网关） */
  openFirewallPort: (port?: number) =>
    invoke<{ ok: boolean }>("open_firewall_port", { port: port ?? null }),
/** 读取「允许公网访问」开关（默认关闭，关闭时仅本机/局域网/Tailscale 可访问网关） */
  remoteAccessGet: () =>
    invoke<{ allowRemote: boolean; gatewayPort: number }>("remote_access_get"),
/** 设置「允许公网访问」开关（落盘持久化） */
  remoteAccessSet: (allow: boolean) =>
    invoke<{ allowRemote: boolean; updatedAt: number; gatewayPort: number }>("remote_access_set", {
      allow,
    }),
/** 开启零安装临时通道（Cloudflare Quick Tunnel）；首次会下载 cloudflared，约 10~30 秒 */
  remoteTunnelStart: () =>
    invoke<{ url: string; host: string; port: number; pairPage: string }>("remote_tunnel_start"),
/** 关闭临时通道（公网域名立即失效） */
  remoteTunnelStop: () => invoke<boolean>("remote_tunnel_stop"),
/** 查询临时通道是否仍在运行 */
  remoteTunnelStatus: () => invoke<boolean>("remote_tunnel_status"),
/** 查询通道地址信息（重开面板时恢复二维码/直连 APK 的 host；未运行返回 null） */
  remoteTunnelInfo: () =>
    invoke<{ url: string; host: string; port: number; pairPage: string } | null>(
      "remote_tunnel_info",
    ),
/** 内置游戏产物目录（安装后自动创建在用户数据区，绝不在代码目录） */
  kidGamesDir: () => invoke<string>("kid_games_dir"),
/** 内置游戏的绝对路径（自动释放到产物目录；仅允许内置清单内的文件名） */
  kidGamePath: (name?: string) => invoke<string>("kid_game_path", { name: name ?? null }),
/** 弹出系统「另存为」对话框，把编译产物复制到用户选择的位置 */
  saveOutputAs: (path: string) =>
    invoke<{ saved: boolean; path: string | null }>("save_output_as", { path }),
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
/** 截图转代码：弹出文件对话框选择本地图片；取消返回 null */
  pickImage: () => invoke<string | null>("pick_image"),
/** 一键截屏：截取全屏并返回临时 PNG 路径 + 缩略图 dataURL */
  captureScreen: () => invoke<{ path: string; preview: string }>("capture_screen"),
/** 截图粘贴：把剪贴板图片（data URL）存成临时 PNG，返回路径供主脑读取（复用图片视觉链路） */
  savePastedImage: (dataUrl: string) => invoke<{ path: string }>("save_pasted_image", { dataUrl }),
/** 后台 RPA 探测：在不可见 Webview 里提取精简 DOM（web-ai-dom 事件回传） */
  extractRpaDom: () => invoke<{ ok: boolean }>("extract_rpa_dom"),
/** 反自动化兜底：在指定逻辑坐标注入 OS 级真实输入（点击聚焦 + 回车键） */
  injectRealEnter: (x: number, y: number) => invoke<{ ok: boolean }>("inject_real_enter", { x, y }),
/** 终极兜底：OS 级真实粘贴（写系统剪贴板 + 真实点击输入框 + Ctrl+V） */
  injectRealPaste: (x: number, y: number, text: string) =>
    invoke<{ ok: boolean }>("inject_real_paste", { x, y, text }),
/** 自愈：副脑 API 根据 DOM 推导新选择器并落盘覆盖 */
  healSelector: (siteId: string, kind: "input" | "reply", dom: string) =>
    invoke<{ newSelector: string; oldSelector: string }>("heal_selector", { siteId, kind, dom }),
/** API 兜底生成：网页路由全部失败时直接调用保存的 OpenAI 兼容接口 */
  /** language 按当前技能传 cpp/python/html：H5 兜底必须生成 HTML，不能按 C++ 提取 */
  generateViaApi: (requirement: string, language?: string) =>
    invoke<ApiGenerateResult>("generate_via_api", { requirement, language }),
/** P1 工具循环：带 OpenAI function calling 的副脑对话（后端只透传，工具由前端执行）。
 *  role：L6 编排的当前角色，仅用于本机网关的档位选择（chat/research → fast，其余 auto）；
 *  私有 Key 直连时后端忽略该参数，不会换掉用户的模型。 */
  chatWithTools: (messages: unknown[], tools: unknown[], maxTokens?: number, role?: string) =>
    invoke<ToolChatResult>("chat_with_tools", {
      messages,
      tools,
      maxTokens: maxTokens ?? null,
      role: role ?? null,
    }),
  /** 语义召回：批量嵌入文本成向量（复用 API 兜底通道，端点 /embeddings）。
   *  未配置嵌入模型 / 网络失败时后端抛错，前端降级回 BM25，绝不阻断主流程。 */
  embedTexts: (texts: string[]) => invoke<number[][]>("embed_texts", { texts }),
/** P1 工具循环 · 开发者模式：走「开发者网关」配置（顶层 baseUrl/model/apiKey），
   *  不受 API 兜底开关限制；DevTerminal 需求经 toolRegistry 调 write_file / compile。 */
  devChatWithTools: (messages: unknown[], tools: unknown[], maxTokens?: number, model?: string) =>
    invoke<ToolChatResult>("dev_chat_with_tools", {
      messages,
      tools,
      maxTokens: maxTokens ?? null,
      model: model ?? null,
    }),
/** 🚀 开发者模式：直连外脑网关生成代码（不受 API 兜底开关限制，按语言提取代码块）。
   * stage：分阶段路由标记（module=写码 / repair=修复轮），DSH 网关按此挑模型，外部网关忽略
   * model / persona：多智能体团队岗位覆盖 —— model 为空沿用网关 auto；persona 拼在 system 最前 */
  generateDevCode: (requirement: string, language: string, stage?: string, model?: string, persona?: string) =>
    invoke<ApiGenerateResult>("dev_generate_code", {
      requirement,
      language,
      stage: stage ?? null,
      model: model ?? null,
      persona: persona ?? null,
    }),
/** V8.0 安全网关：主脑调键鼠动作时 Rust 挂起并发 security://approval 事件；
   *  用户点【允许/拒绝】后回传一次性 Token（opId = 事件里的 op_id），底层才真正执行。
   *  注意：本命令不上 toolRegistry——主脑永远拿不到 token。 */
  securityResolve: (opId: string, approve: boolean, token: string) =>
    invoke<void>("security_resolve", { opId, approve, token }),
/** 同步「权限审批级别」到 Rust 安全网关：full = 常规操作不再弹确认框
   *  （删除 / 结束进程 / 写注册表仍逐个确认；系统目录由底层路径红线硬拦截）。 */
  securitySetPermission: (level: "manual" | "auto" | "full") =>
    invoke<void>("security_set_permission", { level }),
/** 知识通道：在项目根内写任意文本文件（SKILL.md / chapters / 索引），受根目录约束。 */
  writeTextFile: (
    root: string,
    path: string,
    content: string,
    append?: boolean,
    /** A 级守卫：本轮 read_file 过的相对路径；传数组＝严格模式 */
    readPaths?: string[],
    /** 并发写保护（CAS）：读到的这个文件的 sha256；磁盘已变（别人先改了）→ 拒绝写入 */
    expectSha?: string,
  ) =>
    invoke<{ path: string; bytes: number; created: boolean; backup?: string; sha: string }>(
      "write_text_file",
      {
        root,
        path,
        content,
        append: append ?? null,
        readPaths: readPaths ?? null,
        expectSha: expectSha ?? null,
      },
    ),
/** V9.6 海报出稿：把单文件 A4 海报 HTML 用本机 Chromium 无头打印成 PDF。返回 PDF 绝对路径。 */
exportHtmlPdf: (htmlPath: string, pdfPath: string) =>
  invoke<string>("poster_export_pdf", { htmlPath, pdfPath }),
/** 第三层：副脑意图路由（强制 JSON 判断；副脑不可用回退本地关键词）
   * context：之前几轮的真实需求（对话上下文），仅供副脑消歧义（如「刚才那个方案」）。 */
  routeIntent: (requirement: string, context?: string) =>
    invoke<IntentResult>("route_intent", { requirement, context: context ?? null }),
/** 免 Key 免费池意图兜底（方案①）：副脑不可用/未命中语言时，免费池静默判断用户意图。
   * 零成本、免配置、永不抛错（失败静默回退本地关键词）。 */
  freePoolIntent: (requirement: string, context?: string) =>
    invoke<IntentResult>("free_pool_intent", { requirement, context: context ?? null }),
/** V6.0 主脑入口：登记任务并发射 orchestrator://log 接管事件（taskStore 用） */
  orchestratorStart: (taskId: string, prompt: string, root: string) =>
    invoke<{ taskId: string; accepted: boolean }>("orchestrator_start", {
      taskId,
      prompt,
      root,
    }),
/** 取消一个正在运行的主脑任务（置取消标志，后续主脑循环熔断） */
  orchestratorCancel: (taskId: string) =>
    invoke<boolean>("orchestrator_cancel", { taskId }),
/**
   * 切换「运行时」窗口图标（任务栏 / 窗口左上角 / Alt+Tab）：
   * kid=粉色、dev=亮蓝、pro（专业/正常）=深蓝。
   * 只改运行中窗口，绝不修改桌面 .lnk 快捷方式。
   */
  setRuntimeIcon: (mode: "kid" | "pro" | "dev") =>
    invoke<{ ok: boolean }>("set_app_runtime_icon", { mode }),
/** V9.0 最小挂机：托盘忙/闲状态（兼容入口，内部等价 begin/finish）。 */
  traySetBusy: (busy: boolean, label?: string) =>
    invoke<void>("tray_set_busy", { busy, label: label ?? null }),
/** V9.0 最小挂机：任务完成系统通知。尽力而为，失败不抛。 */
  notifyDone: (title: string, body: string) => invoke<void>("notify_done", { title, body }),
/** V9.0 多端协同：本机真实总控执行完远程任务后回执（false=已超时/任务不存在，前端可忽略） */
  remoteTaskResult: (taskId: string, ok: boolean, summary: string) =>
    invoke<boolean>("remote_task_result", { taskId, ok, summary }),
/** V9.0 多端协同：执行过程中的真实日志片段实时转发给手机端（false=手机已断开，可忽略） */
  remoteTaskProgress: (taskId: string, chunk: string) =>
    invoke<boolean>("remote_task_progress", { taskId, chunk }),
/** 托盘挂机状态机快照（idle/queued/running + 队列/运行数 + 最近完成） */
  trayStateGet: () => invoke<TraySnapshot>("tray_state_get"),
/** 清空「最近完成」记录（不动正在跑/排队任务） */
  trayQueueClear: () => invoke<TraySnapshot>("tray_queue_clear"),
/** 任务入队（还没开跑） */
  trayTaskPush: (label?: string) =>
    invoke<TraySnapshot>("tray_task_push", { label: label ?? null }),
/** 任务真正开跑（id 用于配对 finish） */
  trayTaskBegin: (id: string, label?: string) =>
    invoke<TraySnapshot>("tray_task_begin", { id, label: label ?? null }),
/** 任务收尾：出队 + 可选完成通知；成功产物绑定通知 ID，点击可精确定位。 */
  trayTaskFinish: (
    id: string,
    ok: boolean,
    title?: string,
    body?: string,
    notify = true,
    artifactPath?: string,
    projectRoot?: string,
  ) =>
    invoke<TraySnapshot>("tray_task_finish", {
      id,
      ok,
      title: title ?? null,
      body: body ?? null,
      notify,
      artifactPath: artifactPath ?? null,
      projectRoot: projectRoot ?? null,
    }),
/** 设置/清空托盘 tooltip 的「当前任务」文案（只影响提示，不改变排队相位）。
   *  主脑写码 / 对话 / 桌面操作等未走挂机队列的长任务用它把进度显示在托盘。 */
  traySetTask: (label?: string | null) =>
    invoke<TraySnapshot>("tray_set_task", { label: label ?? null }),
/** 环境自治部署：授权后端下载并部署缺失依赖/大模型（进度经 env://install-progress 事件回传）。
   *  ok=false + error = 下载/部署失败；canceled=true = 用户中途取消；降级走 close，不触发本命令。 */
  installMissingEnv: (libName: string) =>
    invoke<{ ok: boolean; libName: string; error?: string; canceled?: boolean }>(
      "install_missing_env",
      { libName },
    ),
/** V6.5 环境全自动供给：返回全部已部署依赖库 + 工具链可用状态（主脑 check_env 数据源） */
  envScan: () =>
    invoke<
      Array<{
        id: string;
        kind: "lib" | "toolchain";
        present: boolean;
        version?: string;
        includeDir?: string;
      }>
    >("env_scan"),
};
