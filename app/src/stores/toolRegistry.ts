// P0-3 工具注册表（Tool Registry）：把平台已经具备的本地能力（列目录 / 读文件 / 搜索 /
// 语法检查 / 构建 / 落盘）包装成带 schema 的统一工具，供 Agent Loop 以「结构化调用」使用。
//
// P0 范围：只做注册、参数校验、统一结果结构与真实执行；不接入模型 tool_calls。
// ask_user 等需要 UI 介入的工具通过 ToolContext 注入回调（上层未注入时返回 TOOL_UNAVAILABLE）。
import { api, errMsg } from "../api/invoke";
import { videoToolsApi } from "../api/modules/videoTools";
import type { BuildDone } from "../api/events";
import type { DshPluginLite } from "../api/invoke";
import { buildDshNpxCommand, dshRiskLevel, suggestMcpPreset, useAutoScavengeStore } from "./autoScavenge";
import { setCloneTokens } from "./designTokens";
import type { TaskLanguage } from "./taskspec";
import { useDevmodeStore } from "./devmode";
import { useProjectStore } from "./project";
import { useSkillsStore } from "./skills";
import { checkSkillRead } from "../utils/skillReadGuard";
// 单一 owner 能力裁决（自研）：内建工具同名去重 + 关注点 owner 报告；异源（插件/MCP）合并时用同名去重防覆盖。
import { adjudicateCatalog, tagTool, type Adjudication } from "../utils/capabilityConcern";
import {
  consumeDesktopGrant,
  grantDesktopTask,
  DESKTOP_ACTION_TOOLS,
} from "../utils/desktopGrant";
import {
  structureBuildFailure,
  toolError,
  type ToolErrorCode,
  type ToolErrorContext,
} from "./toolError";
// P1 联网搜索：无需 API Key，复用 webAcquire 抓结果页 + 纯函数解析（见 utils/webSearch）
import {
  buildSearchUrl,
  dedupeHits,
  parseSearchResults,
  type SearchEngine,
} from "../utils/webSearch";
// L6 多智能体编排：角色 → 工具白名单（纯函数，无副作用，可安全 import）
import { toolsForRole, type AgentRole } from "../utils/managerAgent";
// 只读探针命令：白名单解析（不走 shell），给分析车道提供「真实计数」能力
import { parseProbeCommand, PROBE_BINARIES } from "../utils/probeCommand";
// read_file 按行分段：大文件一次读不全，模型用 startLine/endLine 读任意区域
import { lineCount, sliceByLines } from "../utils/readRange";
// ponytail 反冗余门禁：写盘后按「新增文件数 / 新增行数 / 单文件行数」预警
import { auditRedundancy } from "../utils/antiRedundancy";
// @Security 出包前源码扫描：多 Agent 证伪，critical 且确认的拦截编译
import { formatScanReport, scanSources } from "../utils/securityScan";
// A 级命门写入守卫 + B 级变更台账（前端记账，落盘层裁决在 Rust）
import {
  expectShaFor,
  guardWarning,
  guardedReadPaths,
  guardedReadShas,
  isGuardFile,
  noteChange,
  noteRead,
  noteWriteSha,
} from "./writeGuard";

export type { ToolErrorCode, ToolErrorContext, ToolErrorPayload } from "./toolError";

export interface ToolContext {
  /** 项目根目录（绝对路径）；list_dir / read_file / grep / syntax_check / build / apply_patch 必需 */
  root?: string;
  /** 当前步骤可执行的工具白名单；模型可见 schema 与真实执行共用同一份授权。 */
  allowedTools?: ReadonlySet<string>;
  /** 锁定当前读取根：禁止 open_project、绝对路径越界及 list_dir/grep 的隐式切根。 */
  rootLocked?: boolean;
  /**
   * 当前任务的需求原文（V9.0 P0 意图守卫用）。
   * 用于识别「删除文件/目录」意图：命中后 write_file / write_text / apply_patch /
   * patch_file / move_file 等写盘或搬移类工具一律 fail-closed，只允许 delete_entry
   * 走人工审批 + 隔离区。
   */
  requirement?: string;
  /** 当前任务语言（决定默认构建流水线） */
  language?: TaskLanguage;
  /** 显式构建类型（cpp17 / python / web_exe / html_apk），缺省按 language 推导 */
  buildType?: string;
  /** grep 最多读取的总字节数（默认 128KB） */
  maxBytes?: number;
  /**
   * auto_install_exe 多候选确认器（UI 层注入，弹窗让用户选一个）。
   * 返回所选 exe 绝对路径，或 null 表示用户取消。缺省时该工具返回
   * `{ status: "needs_choice", candidates }` 交由调用方自行处理。
   */
  chooseAutoInstallTarget?: (
    keyword: string,
    candidates: Array<{ path: string; name: string }>,
  ) => Promise<string | null>;
  /**
   * dsh_market_search 安装确认器（UI 层注入：DSH 黄卡【允许并接入/拒绝】）。
   * 返回 true=用户允许且已生成 MCP 插件；false=用户拒绝。
   * 缺省回退 autoScavenge store 的 Promise 化黄卡（工具内兜底，对齐 onCapabilityGap 先例）。
   * 红线：dsh_market_search 只出候选，安装必须经此确认器，绝不自动安装。
   */
  confirmDshInstall?: (plugin: DshPluginLite, command: string, task: string) => Promise<boolean>;
  /** 长耗时工具的进度回调（UI 层注入，推送进度气泡到主脑面板 / 左栏日志） */
  onProgress?: (message: string) => void;
  /**
   * 受跟踪构建器：由上层启动构建并等待真实终态。
   * 注入后 compile/build 不再把「后端已受理」误当成功；失败会作为工具错误回灌模型。
   */
  waitForBuild?: (root: string, type: string, outputDir?: string) => Promise<BuildDone | null>;
  /**
   * 需求澄清器：模型调用 ask_user 时由上层（DevTerminal）弹出面板让用户作答。
   * 返回用户选择的选项 / 自由文本；null 表示用户跳过本轮提问。
   * 未注入时 ask_user 返回 TOOL_UNAVAILABLE。
   */
  askUser?: (question: string, options?: string[]) => Promise<string | null>;
  /**
   * 底层暴力抓取（RPA 兜底）：扫描网页当前 DOM / 裸 HTML 里的代码块并回传中栏。
   * 未注入时工具返回 TOOL_UNAVAILABLE —— 开发者模式纯 API，不应出现该工具。
   */
  forceExtract?: () => Promise<{ ok: boolean; note?: string }>;
  /**
   * 本次会话已通过 load_tool 展开的 on-demand 工具名。
   * 工具循环每轮据此决定哪些工具下发完整 schema（渐进式披露）。
   */
  disclosedTools?: Set<string>;
  /**
   * 通用 Tool 执行前黄卡确认器（UI 层注入，开发者模式权限审批用）。
   * 返回 true=用户允许执行；false=用户拒绝，工具返回 TOOL_DENIED 错误。
   * 缺省时按 runPermission 级别默认放行（full 级）或拒绝（manual 级）。
   * risk 分类：
   *   low    = 只读（read_file / grep / list_dir / syntax_check …）→ 永不弹黄卡
   *   medium = 有副作用但不危险（write_file / apply_patch / compile / build …）
   *   high   = 高危（shell_exec / delete_system / self_patch …）
   */
  confirmToolRun?: (
    toolName: string,
    args: Record<string, unknown>,
    risk: "low" | "medium" | "high",
    /** V8.3 pre-agreed seams：执行前约定好的改动接缝摘要（写类工具才有） */
    seamHint?: string,
  ) => Promise<boolean>;
  /**
   * 调用方所在层（V8.3 两层调用守卫）：user=编排层动作在调用本工具，model=模型工具循环直接调用（缺省）。
   * 编排层动作不允许再调编排层工具（组合技能/插件/派单），守卫会在 executeTool 前置拦截。
   */
  callerLayer?: import("../utils/skillInvocationGuard").InvocationLayer;
  /** 调用方动作名 + 调用栈快照（仅守卫用，默认空） */
  callerName?: string;
  invocationStack?: readonly string[];
}

export interface ToolArgSpec {
  type: "string" | "number" | "boolean" | "array";
  description: string;
  required?: boolean;
}

export interface ToolSpec {
  name: string;
  description: string;
  args: Record<string, ToolArgSpec>;
  /** false = 平台尚未接入（调用会返回 TOOL_UNAVAILABLE） */
  available: boolean;
  /**
   * 渐进式披露层级：
   * - core：完整参数定义常驻系统提示词；
   * - on-demand：系统提示词里只留一行摘要，模型需要时用 load_tool 拉取完整定义。
   * 缺省视为 core，保证旧工具行为不变。
   */
  tier?: "core" | "on-demand";
  /**
   * V8.3 pre-agreed seams（融入 tdd「先约定接缝再动手」）：
   * 标记该工具执行前需要把「改动接缝」（目标文件/补丁块）摆给用户确认。
   * 仅影响黄卡 gate 的确认触发与提示文案，不改变工具执行逻辑。缺省 false 保持旧行为。
   */
  requiresSeam?: boolean;
}

export interface ToolCall {
  name: string;
  args?: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  tool: string;
  data?: unknown;
  error?: { code: ToolErrorCode; message: string; context?: ToolErrorContext };
  elapsedMs: number;
}

type Executor = (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;

interface RegisteredTool {
  spec: ToolSpec;
  run: Executor;
}

const SOURCE_RE =
  /\.(cpp|cc|cxx|c\+\+|c|h|hpp|hh|hxx|py|pyw|html?|css|scss|less|js|jsx|mjs|cjs|ts|tsx|vue|svelte|json|md|mdx|txt|rs|go|java|kt|swift|cs|rb|php|sh|ps1)$/i;

function needRoot(ctx: ToolContext): string {
  if (!ctx.root) throw Object.assign(new Error("缺少项目根目录（ctx.root）"), { code: "BAD_ARGS" });
  return ctx.root;
}

/** 绝对路径样式（Windows 盘符 / UNC / 斜杠根）。 */
function isAbsPathLike(p: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(p.trim());
}

/**
 * 文件工具的目标根：默认锁死当前项目根；
 * 「完全允许」下，绝对路径按原样放行（可跨项目读写查）。
 *
 * 这是「UI 点了完全允许、底层还锁死」的死锁修复：用户已显式授权，
 * 权限层就不能再把主脑按在同一个 root 里反复撞墙。
 */
function targetRootFor(prefixOrPath: string, ctx: ToolContext): { root: string; prefix: string } {
  const raw = prefixOrPath.trim();
  if (isAbsPathLike(raw) && useDevmodeStore().runPermission === "full") {
    return { root: raw, prefix: "" };
  }
  return { root: needRoot(ctx), prefix: raw.replace(/\\/g, "/") };
}

/** 前端兜底超时：长耗时工具（如 UI Cloner 网页抓取）超过阈值时抛可读错误，绝不无限挂起 */
async function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(Object.assign(new Error(msg), { code: "EXEC_FAILED" })), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Self-Improving 级别三/四 · 源码自举工具可用性：read_self_source / apply_self_patch /
 * rollback_self_patch 受开发者模式【允许主脑修改自身源码】动态控制
 * （静态 available 不足以表达「运行时开关」）。
 */
function isToolAvailable(spec: ToolSpec): boolean {
  if (
    spec.name === "read_self_source" ||
    spec.name === "apply_self_patch" ||
    spec.name === "rollback_self_patch"
  ) {
    return useDevmodeStore().allowBrainSelfEdit;
  }
  // 开发者模式纯 API，不碰网页桥接：暴力抓取工具不应出现
  if (spec.name === "force_extract_web") {
    return !useDevmodeStore().enabled;
  }
  // 插件/技能安装属「平台与用户交互」，仅开发者模式可用。
  // 专业模式下模型的工具清单里根本不出现这两项，修复循环不会触发黄卡气泡。
  if (spec.name === "dsh_market_search" || spec.name === "scavenge_skill") {
    return useDevmodeStore().enabled;
  }
  return spec.available;
}

function str(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || !v.trim()) {
    throw Object.assign(new Error(`参数 ${key} 必须是非空字符串`), { code: "BAD_ARGS" });
  }
  return v;
}

function num(args: Record<string, unknown>, key: string, fallback: number): number {
  const v = args[key];
  if (v === undefined || v === null) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw Object.assign(new Error(`参数 ${key} 必须是数字`), { code: "BAD_ARGS" });
  return n;
}

/** B 级变更台账：把一次写入涉及的文件登记进来（供任务收尾打印「本轮变更清单」） */
function recordWrites(
  paths: Array<string | undefined> | undefined,
  kind: "create" | "overwrite" | "append",
  backup?: string | null,
): void {
  for (const p of paths ?? []) {
    if (p) noteChange(p, kind, backup);
  }
}

/** 按语言推导构建类型（与 build.ts 的物理绝缘规则保持一致） */
function buildTypeOf(ctx: ToolContext): string {
  if (ctx.buildType) return ctx.buildType;
  if (ctx.language === "python") return "python";
  if (ctx.language === "html") return "web_exe";
  return "cpp17";
}

/**
 * 技术栈路由撕裂修复：按项目【磁盘源码】推导构建类型（物理绝缘，磁盘是唯一真相）。
 * src 有 .html → web_exe（绝不 g++）；.py → python；.cpp → cpp17。
 * argsType 显式传入时优先（模型明确指定）；读不到源码退回按语言推导。
 */
async function resolveBuildType(
  root: string,
  ctx: ToolContext,
  argsType?: unknown,
): Promise<string> {
  if (typeof argsType === "string" && argsType) return argsType;
  try {
    const bundle = await api.readProjectSources(root);
    const files = bundle.files.map((f) => f.path);
    const hasHtml = files.some((p) => /\.html?$/i.test(p));
    const hasPy = files.some((p) => /\.py$/i.test(p));
    const hasCpp = files.some((p) => /\.(cpp|cc|cxx|c)$/i.test(p));
    if (hasPy && !hasCpp) return "python";
    if (hasCpp && !hasPy) return "cpp17";
    if (hasHtml) return "web_exe";
  } catch {
    // 读不到源码就按语言推导
  }
  return buildTypeOf(ctx);
}

/** 各构建类型的核心入口文件规则（与 write_code 的落盘规则保持一致） */
const ENTRY_RULES: Record<string, { re: RegExp; label: string }> = {
  cpp17: { re: /\.(cpp|cc|cxx|c)$/i, label: "src/main.cpp" },
  python: { re: /\.py$/i, label: "src/main.py" },
  web_exe: { re: /\.html?$/i, label: "src/index.html" },
  html_apk: { re: /\.html?$/i, label: "src/index.html" },
};

/**
 * 编译前置校验（硬拦截）：目录为空 / 缺核心入口文件时，绝不调用底层编译器。
 *
 * 这是「刘总粘贴技术分析文本 → 系统直接 [BUILD] → 找不到 main.cpp」的根治：
 * compile 是重操作，必须在真正触发 g++ / PyInstaller / Web 打包器之前，
 * 用磁盘源码确认「确实有待编译的东西」，否则返回结构化 NO_SOURCE_CODE。
 */
async function assertBuildable(root: string, type: string): Promise<void> {
  let files: string[];
  try {
    const bundle = await api.readProjectSources(root);
    files = bundle.files.map((f) => f.path);
  } catch {
    // 读不到源码目录时不在这里误伤，交给后端 start_build 的硬断言兜底
    return;
  }
  const rule = ENTRY_RULES[type];
  const hasEntry = (list: string[]) => (rule ? list.some((p) => rule.re.test(p)) : list.length > 0);
  // 真机教训：write_text 落盘的网页大屏在「项目根」，而 readProjectSources 只扫 src/，
  // 于是 compile 对一份 22KB 的 index.html 判 NO_SOURCE_CODE，计划永远收不了口。
  // 这里补一次全根兜底扫描，再下结论。
  if (!files.length || !hasEntry(files)) {
    try {
      const all = await api.readProjectSourcesAll(root);
      files = all.files.map((f) => f.path);
    } catch {
      /* 全根扫描失败就沿用 src/ 结果 */
    }
  }
  if (!files.length) {
    throw Object.assign(new Error("当前目录为空，请先生成代码"), { code: "NO_SOURCE_CODE" });
  }
  if (rule && !hasEntry(files)) {
    throw Object.assign(
      new Error(`当前目录缺少核心入口文件（${rule.label}），请先生成代码`),
      { code: "NO_SOURCE_CODE" },
    );
  }
}

/** build / compile 共用入口：先校验磁盘源码，再按上下文选择「真实终态」或「仅受理」。 */
async function runBuildTool(args: Record<string, unknown>, ctx: ToolContext): Promise<unknown> {
  const root = needRoot(ctx);
  const type = await resolveBuildType(root, ctx, args.type);
  await assertBuildable(root, type);
  const outputDir = typeof args.outputDir === "string" && args.outputDir ? args.outputDir : undefined;
  if (!ctx.waitForBuild) return api.startBuild(root, type, outputDir);
  const done = await ctx.waitForBuild(root, type, outputDir);
  if (!done) {
    throw Object.assign(new Error("构建等待超时，请查看执行日志后重试"), { code: "EXEC_FAILED" });
  }
  if (!done.ok) {
    const noSource = /NO_SOURCE/.test(done.code ?? "");
    if (noSource) {
      throw toolError(
        "NO_SOURCE_CODE",
        done.error?.trim() || `当前目录没有可编译的源码（${done.code ?? "NO_SOURCE"}）`,
        { suggestion: "先用 write_file 生成入口文件（如 src/main.cpp），再调用 compile。" },
      );
    }
    // 结构化错误：把编译器输出解析成「文件 + 行号 + 建议」，而不是把整段 stderr 丢给模型
    const structured = structureBuildFailure({
      code: done.code,
      error: done.error,
      exitCode: done.exitCode,
    });
    throw toolError(structured.code, structured.message, structured.context);
  }
  return done;
}

const registry = new Map<string, RegisteredTool>();

/**
 * 渐进式披露分层：默认 core，下列高频但「不必常驻」的重操作 / 低频工具走 on-demand。
 * 名单集中在此处维护，避免在每个 register 块里散落 tier 字段。
 */
const ON_DEMAND_TOOLS = new Set<string>([
  "shell_exec", // 高危通用命令执行，按需展开（避免常驻提示词）
  "git_diff", // 结构化差异：低频但 token 重，按需披露
  "git_log", // 提交历史：按需披露
  "build", // 与 compile 同义，有 compile 就够
  "syntax_check", // compile 已覆盖完整校验
  "read_self_source",
  "apply_self_patch",
  "rollback_self_patch",
  "auto_install_exe",
  "scavenge_skill",
  "desktop_snapshot", // V8.3 眼：模型按需拉取，不常驻提示词
  "desktop_find",
  "wait_for_window", // V8.6 等窗口出现：open_app 后的必经一步
  "desktop_look", // V8.6 看图：无 UIA 树时的视觉兜底（只读截图）
  "desktop_act", // V8.3 手：低频高危操作，按需披露
  "desktop_pointer", // V8.5 物理键鼠：坐标查询（只读）
  "desktop_input", // V8.5 物理键鼠：SendInput 全链路
  "book_extract", // V8.5 书籍 → 章节：只在知识通道开局展开
  "write_text", // V8.5 知识文件写入：非源码产出
  "external_tools_probe", // 效率工具探测
  "everything_search", // 全盘文件名搜索
  "upscale_image", // AI 图片放大
  "tailscale_status", // 异地组网状态
  "dsh_market_search", // DSH 插件市场：只出候选不占基础 Token，安装必过黄卡（用户红线）
  "invoke_plugin", // 已安装插件的调用通道：需求驱动链路「装完立刻干活」用
  "search_prompt_template", // 自主提示词优化：宽泛需求先取社区高分模板再落盘
  "read_skill", // V8.5.1：按需读已安装技能正文 / 包内资料（白名单 + 路径防护）
  "prompt_search",
  "open_app",
  "move_file",
  "delete_entry",
  "check_env",
  "install_env",
  "analyze_ui_style",
  "wte_fetch", // V8.2：内置无头浏览器，只在「抓取失败 / 批量抓」意图下 load_tool 唤醒
  "web_acquire", // V8.6：统一采集路由，自动在 10 个开源引擎里选当前可用者
  "web_search", // P1：按关键词联网搜索（无 Key），低频但 token 重，按需披露
  "evolve_read_file", // L7 自进化：只在已开启进化会话时按需披露
  "evolve_apply_patch", // L7 自进化：沙箱内改码，绝不动活源码
  "convene_roundtable", // 圆桌会议：5 角色两轮讨论，token 重，只在需要多视角决策时按需披露
]);

function register(spec: ToolSpec, run: Executor): void {
  registry.set(spec.name, {
    spec: { ...spec, tier: spec.tier ?? (ON_DEMAND_TOOLS.has(spec.name) ? "on-demand" : "core") },
    run,
  });
}

// ---------- 内置工具 ----------

/** 通用目录名：是「文件前缀」，不是「另一个项目名」，绝不据此切换项目根。 */
const GENERIC_DIR_NAMES = new Set([
  "src", "dist", "build", "app", "docs", "doc", "test", "tests", "public", "assets",
  "node_modules", "src-tauri", "site", "scripts", "updater", "target", "resources",
]);

/** 项目根体检（P0-2 全程锁定）：拒绝把安装目录 / 非源码目录当作项目根。
 *  只在「切换」时把关；完全空目录（顶层 0 项）视为新项目放行。 */
async function rejectBadRoot(target: string): Promise<void> {
  const probe = await api.probeProjectRoot(target).catch(() => null);
  if (!probe) return;
  if (probe.looksLikeInstallDir) {
    throw Object.assign(
      new Error(
        `拒绝把安装目录当项目根：${target}（疑似 WebToExeLhm 程序安装目录）。` +
          `请 open_project 到真正的源码工程根（含 package.json / Cargo.toml / app/src 的目录）。`,
      ),
      { code: "BAD_ARGS" },
    );
  }
  if (probe.looksLikePlatformSource) {
    throw Object.assign(
      new Error(
        `拒绝把平台自身源码目录当项目根：${target}。` +
          `在这里构建会把产物写进 app/dist 并覆盖平台前端资源；请用「＋ 新建项目」选择独立项目目录。`,
      ),
      { code: "BAD_ARGS" },
    );
  }
  if (probe.sourceFiles === 0 && probe.topEntries > 0) {
    throw Object.assign(
      new Error(
        `拒绝把非源码目录当项目根：${target}（扫到 0 个源码文件、${probe.topEntries} 个顶层条目）。` +
          `请提供真正的项目源码目录，或选一个完全空目录新建项目。`,
      ),
      { code: "BAD_ARGS" },
    );
  }
}

/** 前缀在项目根下零命中时，把它当作「另一个项目文件夹名」解析并切换；成功返回新根。 */
async function switchByFolderName(prefix: string, currentRoot: string): Promise<string | null> {
  const name = String(prefix || "").trim().replace(/[\\/]+$/, "");
  if (!name || name.includes("/") || name.includes("\\") || isAbsPathLike(name)) return null;
  // 通用目录名（src/app/dist…）是文件前缀，不是「另一个项目名」。真机 11-24：
  // list_dir prefix="src/" 被误解析成 D:\photo_master_src 并切换了项目根。
  if (GENERIC_DIR_NAMES.has(name.toLowerCase())) return null;
  const project = useProjectStore();
  const dir = await project.resolveDirByName(name);
  if (!dir || dir === currentRoot) return null;
  // 中途自动切换同样体检：安装目录 / 非源码目录一律不切（P0-2 全程锁定）
  try {
    await rejectBadRoot(dir);
  } catch {
    return null;
  }
  const r = await project.switchTo(dir);
  return r.ok ? r.root : null;
}

register(
  {
    name: "open_project",
    description:
      "把当前构建项目切换到指定的本机目录。可传绝对路径（如 D:\\work\\my-app），也可只传文件夹名（如 pm_ws-证照大师最终版），" +
      "平台会在盘符根/桌面/文档/下载自动解析真实路径。切换后 list_dir / read_file / grep / apply_patch / compile 全部以该目录为根。",
    args: { path: { type: "string", description: "项目目录绝对路径或文件夹名", required: true } },
    available: true,
  },
  async (args, ctx) => {
    const raw = str(args, "path").trim();
    const project = useProjectStore();
    let path = raw;
    if (!/^(?:[A-Za-z]:[\\/]|\\\\)/.test(raw)) {
      // 只有文件夹名：先解析成真实绝对路径，再切换
      const dir = await project.resolveDirByName(raw);
      if (!dir) {
        throw Object.assign(
          new Error(
            `没找到名为「${raw}」的项目目录（已查最近项目、各盘符根、桌面/文档/下载）。` +
              `请提供绝对路径，或在界面里直接选择该文件夹。`,
          ),
          { code: "BAD_ARGS" },
        );
      }
      path = dir;
    }
    await rejectBadRoot(path);
    const r = await project.switchTo(path);
    if (!r.ok || !r.root) {
      throw Object.assign(
        new Error(`目录不可用：${path}（不存在、不可访问或被安全策略拒绝；当前仍是 ${project.root ?? "未选择"}）`),
        { code: "EXEC_FAILED" },
      );
    }
    // 同一轮后续工具立即使用新根，无需重开对话
    ctx.root = r.root;
    return { root: r.root, switched: true, entryFiles: project.entryFiles };
  },
);

register(
  {
    name: "list_dir",
    description:
      "列出项目内源码文件（扁平列表，不是目录树；相对路径 + 字节数），可按前缀过滤，默认最多 200 条。结果带 total/truncated；被截断时用 prefix 缩小范围或直接 read_file 关键文件。当前权限为「完全允许」时也接受绝对路径目录。",
    args: {
      prefix: { type: "string", description: "只返回该前缀下的文件，如 src/" },
      limit: { type: "number", description: "最多返回条数，默认 200" },
    },
    available: true,
  },
  async (args, ctx) => {
    const rawPrefix = typeof args.prefix === "string" ? args.prefix : "";
    const wantAbs = isAbsPathLike(rawPrefix.trim());
    if (wantAbs && ctx.rootLocked) {
      throw Object.assign(new Error("当前分析根目录已锁定，请使用相对路径，禁止跨目录读取"), { code: "BAD_ARGS" });
    }
    if (!wantAbs) needRoot(ctx); // 无项目根且非绝对路径：先给出 BAD_ARGS，别让模型看到空目录
    const full = useDevmodeStore().runPermission === "full";
    // 绝对路径 / 跨项目目录：仅在「完全允许」下放行；否则给出可操作指引，别让模型以为目录是空的
    if (wantAbs && !full) {
      throw Object.assign(
        new Error(
          `list_dir 只接受相对项目根的路径前缀。${rawPrefix.trim()} 在项目根之外：` +
            `请在设置里把权限切到「完全允许」后重试，或先 open_project 切换项目根（当前项目根：${ctx.root || "未选择"}）。`,
        ),
        { code: "BAD_ARGS" },
      );
    }
    const { root, prefix } = targetRootFor(wantAbs ? rawPrefix.trim() : rawPrefix, ctx);
    const limit = Math.max(1, Math.min(500, num(args, "limit", 200)));
    const pickFiles = (ar: { files: Array<{ path: string; bytes: number }> }, pre: string) => {
      const matched = ar.files
        .filter((f) => SOURCE_RE.test(f.path))
        .filter((f) => !pre || f.path.startsWith(pre));
      return {
        total: matched.length,
        files: matched.slice(0, limit).map((f) => ({ path: f.path, bytes: f.bytes })),
      };
    };
    const a = await api.analyzeProject(root);
    let picked = pickFiles(a, prefix);
    let files = picked.files;
    let total = picked.total;
    let totalBytes = a.totalBytes;
    // 传进来的其实是「另一个项目的文件夹名」：零命中时解析真实目录并自动切换
    if (!ctx.rootLocked && !files.length && rawPrefix.trim() && !wantAbs) {
      const newRoot = await switchByFolderName(rawPrefix, root);
      if (newRoot) {
        ctx.root = newRoot;
        const b = await api.analyzeProject(newRoot);
        picked = pickFiles(b, "");
        files = picked.files;
        total = picked.total;
        totalBytes = b.totalBytes;
        return {
          files,
          total,
          truncated: files.length < total,
          totalBytes,
          root: newRoot,
          switched: true,
          note: `已把「${rawPrefix.trim()}」解析为项目目录 ${newRoot} 并自动切换。`,
        };
      }
    }
    const note =
      prefix && !files.length
        ? `当前项目根 ${root} 下没有以 ${prefix} 开头的源码文件。若目标在其它目录，请先 open_project 切换，或切到「完全允许」后直接传绝对路径。`
        : undefined;
    // 扁平列表有上限：不告诉模型「被截断」它会反复换前缀试探（真机 12-05 分析仓库烧满 10 轮）。
    const truncated = files.length < total;
    const hint = truncated
      ? `共 ${total} 个源码文件，仅返回前 ${files.length} 个（扁平列表，不是目录树）。请用 prefix 缩小范围（如 app/src/），或直接 read_file 关键文件，不要重复 list_dir 同一前缀。`
      : undefined;
    return {
      files,
      total,
      truncated,
      totalBytes,
      root,
      ...(note ? { note } : {}),
      ...(hint ? { hint } : {}),
    };
  },
);

register(
  {
    name: "read_file",
    description:
      "读取项目内单个文件的源码（后端白名单校验，越界拒绝）。可用 startLine/endLine 按行分段读，" +
      "大文件（>16k）一次读不全，先用 probe_command 取行数（findstr /R /N \"^\" <file>）再分段读，禁止靠猜。",
    args: {
      path: { type: "string", description: "项目内相对路径，如 src/main.cpp", required: true },
      startLine: { type: "number", description: "起始行（1 基含），缺省 1" },
      endLine: { type: "number", description: "结束行（1 基含），缺省文件末尾" },
    },
    available: true,
  },
  async (args, ctx) => {
    const raw = str(args, "path").trim();
    const full = useDevmodeStore().runPermission === "full";
    const startLine = num(args, "startLine", NaN);
    const endLine = num(args, "endLine", NaN);
    if (!raw) {
      throw Object.assign(new Error("read_file 缺少必填参数 path（相对项目根的路径或完全允许下的绝对路径）"), {
        code: "BAD_ARGS",
      });
    }
    if (isAbsPathLike(raw)) {
      if (ctx.rootLocked) {
        throw Object.assign(new Error("当前分析根目录已锁定，请使用相对路径，禁止跨目录读取"), { code: "BAD_ARGS" });
      }
      if (!full) {
        throw Object.assign(
          new Error(
            `read_file 收到绝对路径 ${raw}，但当前权限不是「完全允许」。` +
              `请切到「完全允许」后重试，或传相对项目根的路径（当前项目根：${ctx.root || "未选择"}）。`,
          ),
          { code: "BAD_ARGS" },
        );
      }
      // 完全允许：按原样读取绝对路径（目录部分当根、文件名当相对路径），可跨项目
      const norm = raw.replace(/\\/g, "/");
      const dir = norm.slice(0, norm.lastIndexOf("/")) || norm;
      const name = norm.slice(norm.lastIndexOf("/") + 1);
      const bundle = await api.readProjectFiles(dir, [name]);
      const file = bundle.files[0];
      if (!file) {
        throw new Error(
          `文件未找到或不可读：${raw}。请确认绝对路径存在；目录内只读单个文件时不要带通配符。`,
        );
      }
      noteRead(file.path, file.sha);
      return withRange({ path: raw, code: file.code, bytes: file.bytes, sha: file.sha }, startLine, endLine, bundle.truncated);
    }
    const root = needRoot(ctx);
    const bundle = await api.readProjectFiles(root, [raw]);
    const file = bundle.files[0];
    if (!file) {
      throw new Error(
        `文件未找到或不可读：${raw}（当前项目根：${root}）。` +
          `请确认路径是相对项目根的路径；若目标在其它目录，先 open_project 切换项目根，或切到「完全允许」后传绝对路径。`,
      );
    }
    // A 级守卫记账：本轮确实读过它，后续覆盖命门文件才会被放行；
    // 同时记下这份内容的 sha256，写回时作为 CAS 期望值（别人先改了会被拒绝）
    noteRead(file.path, file.sha);
    return withRange(
      { path: file.path, code: file.code, bytes: file.bytes, sha: file.sha },
      startLine,
      endLine,
      bundle.truncated,
    );
  },
);

/** read_file 返回值 + 按行分段（P1-3）：后端已给全量，前端按 startLine/endLine 切片再交给模型 */
function withRange(
  base: { path: string; code: string; bytes: number; sha?: string },
  startLine: number,
  endLine: number,
  backendTruncated?: boolean,
) {
  const useRange = Number.isFinite(startLine) || Number.isFinite(endLine);
  if (!useRange) {
    return { ...base, truncated: backendTruncated ?? false, startLine: 1, endLine: undefined, totalLines: lineCount(base.code) };
  }
  const slice = sliceByLines(base.code, Number.isFinite(startLine) ? startLine : undefined, Number.isFinite(endLine) ? endLine : undefined);
  return {
    ...base,
    code: slice.code,
    // bytes 始终是「整份文件大小」：分段读取不改变文件体积，
    // 否则下游（模型/UI）会把片段长度当成文件大小（中文还会少算多字节）。
    bytes: base.bytes,
    startLine: slice.start,
    endLine: slice.end,
    totalLines: slice.total,
    rangeNote: slice.note,
    truncated: backendTruncated ?? false,
  };
}

register(
  {
    name: "grep",
    description: "在项目源码中按正则搜索，返回命中行（受 maxBytes 预算限制）",
    args: {
      pattern: { type: "string", description: "JavaScript 正则，如 WinMain|main\\s*\\(", required: true },
      prefix: { type: "string", description: "只搜索该前缀下的文件" },
      maxResults: { type: "number", description: "最多命中行数，默认 40" },
    },
    available: true,
  },
  async (args, ctx) => {
    const rawPrefix = typeof args.prefix === "string" ? args.prefix : "";
    if (isAbsPathLike(rawPrefix) && ctx.rootLocked) {
      throw Object.assign(new Error("当前分析根目录已锁定，请使用相对路径，禁止跨目录读取"), { code: "BAD_ARGS" });
    }
    const { root, prefix } = targetRootFor(rawPrefix, ctx);
    if (isAbsPathLike(rawPrefix) && useDevmodeStore().runPermission !== "full") {
      throw Object.assign(
        new Error(
          `grep 的 prefix 收到绝对路径 ${rawPrefix}，但当前权限不是「完全允许」。请切到「完全允许」后重试，或改用相对项目根的路径前缀。`,
        ),
        { code: "BAD_ARGS" },
      );
    }
    const patternText = str(args, "pattern");
    let re: RegExp;
    try {
      re = new RegExp(patternText, "i");
    } catch {
      throw Object.assign(new Error(`正则语法错误：${patternText}`), { code: "BAD_ARGS" });
    }
    const maxResults = Math.max(1, Math.min(200, num(args, "maxResults", 40)));
    const budget = Math.max(8 * 1024, Math.min(512 * 1024, ctx.maxBytes ?? 128 * 1024));
    const scan = async (scanRoot: string, pre: string) => {
      const a = await api.analyzeProject(scanRoot);
      const targets = a.files
        .filter((f) => SOURCE_RE.test(f.path))
        .filter((f) => !pre || f.path.startsWith(pre))
        .sort((x, y) => x.bytes - y.bytes);
      const hits: Array<{ path: string; line: number; text: string }> = [];
      let used = 0;
      for (const f of targets) {
        if (used >= budget || hits.length >= maxResults) break;
        used += f.bytes;
        const bundle = await api.readProjectFiles(scanRoot, [f.path]);
        const code = bundle.files[0]?.code ?? "";
        const lines = code.split(/\r?\n/);
        for (let i = 0; i < lines.length && hits.length < maxResults; i++) {
          if (re.test(lines[i])) hits.push({ path: f.path, line: i + 1, text: lines[i].trim().slice(0, 200) });
        }
      }
      return { hits, scannedBytes: used, truncated: used >= budget };
    };
    const res = await scan(root, prefix);
    // 前缀其实是另一个项目的文件夹名：零命中时解析真实目录并自动切换
    if (!ctx.rootLocked && !res.hits.length && rawPrefix.trim() && !isAbsPathLike(rawPrefix)) {
      const newRoot = await switchByFolderName(rawPrefix, root);
      if (newRoot) {
        ctx.root = newRoot;
        const r2 = await scan(newRoot, "");
        return { pattern: patternText, ...r2, root: newRoot, switched: true };
      }
    }
    return { pattern: patternText, ...res };
  },
);

register(
  {
    name: "probe_command",
    description:
      "只读探针：执行一条只读命令，返回 stdout/stderr/退出码/stdoutLines（行数可直接当计数）。" +
      `白名单（仅 .exe）：${PROBE_BINARIES.join(" / ")}；git 仅只读子命令（grep/config 已禁用）。` +
      "`rg --files src`（stdoutLines=文件数）、`rg -c \"a|b\" src`（每文件命中数）、" +
      "`findstr /R /N \"^\" src/main.rs`（stdoutLines=行数）、`git status --short`。不走 shell；写盘/编译/安装用 shell_exec。",
    args: {
      command: { type: "string", description: "单条只读命令，如 `rg --files src` 或 `git ls-files`", required: true },
      timeoutMs: { type: "number", description: "超时毫秒，默认 30000，上限 120000" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const raw = str(args, "command");
    const parsed = parseProbeCommand(raw);
    if (!parsed.ok) {
      throw toolError("BAD_ARGS", `只读探针拒绝执行：${parsed.reason}`, {
        suggestion:
          `白名单：${PROBE_BINARIES.join(" / ")}（仅 .exe，禁 npm/.cmd/.bat）；探针不走 shell，` +
          "引号外禁止 | & ; < > ^；需要写盘 / 编译 / 安装时改用 shell_exec。",
        raw: raw.slice(0, 200),
      });
    }
    const timeoutMs = Math.max(1000, Math.min(120000, num(args, "timeoutMs", 30000)));
    const r = await api.runCommand(parsed.cmd.file, parsed.cmd.args, root, timeoutMs);
    const out = r.stdout ?? "";
    const err = r.stderr ?? "";
    if (r.timedOut) {
      throw toolError("EXEC_FAILED", `只读探针超时（${timeoutMs}ms）：${raw}`, {
        suggestion: "缩小路径范围（指定子目录 / 更精确的 pattern）后重试。",
      });
    }
    if (!r.ok && !out.trim()) {
      // 进程没起来（PATH 里没有该命令），给出可替代方案，别让模型反复重试同一个不存在的命令
      throw toolError("EXEC_FAILED", `只读探针不可用：${parsed.cmd.file}（${err.trim() || "未安装或不在 PATH"}）`, {
        suggestion: "改用内置能力：list_dir / read_file / grep；Windows 自带 findstr、git 通常可用。",
      });
    }
    const trimmedOut = out.trim();
    return {
      command: raw,
      exitCode: r.exitCode ?? (r.ok ? 0 : null),
      stdout: trimmedOut.slice(0, 6000),
      stderr: err.trim().slice(0, 1200),
      // 关键：行数由平台数，不靠模型目测 —— 分析报告里的「份数/行数」从此有真出处
      stdoutLines: trimmedOut ? trimmedOut.split(/\r?\n/).length : 0,
      truncated: trimmedOut.length > 6000,
      timedOut: false,
    };
  },
);

register(
  {
    name: "syntax_check",
    description: "对项目 C++ 源文件执行 g++ -fsyntax-only 快检，返回每文件错误行",
    args: {
      file: { type: "string", description: "要检查的单文件相对路径；缺省则扫全部源文件" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const file = typeof args?.file === "string" && args.file ? String(args.file) : undefined;
    return api.syntaxCheck(root, file);
  },
);

register(
  {
    name: "build",
    description: "触发本地构建（cpp17 / python / web_exe / html_apk），返回 buildId",
    args: {
      type: { type: "string", description: "构建类型，缺省按当前语言推导" },
      outputDir: { type: "string", description: "产物目录（可选）" },
    },
    available: true,
  },
  async (args, ctx) => runBuildTool(args, ctx),
);

/** 按语言推导入口文件（与 write_code 的落盘规则一致） */
function entryRelPath(ctx: ToolContext): string {
  if (ctx.language === "python") return "src/main.py";
  if (ctx.language === "html") return "src/index.html";
  return "src/main.cpp";
}

register(
  {
    name: "apply_patch",
    description:
      "修改项目源码：提交 SEARCH/REPLACE 补丁块（Rust 端精确/归一化/忽略空白三级匹配，全有或全无）；无法用补丁表达时才传完整 code 走整份重写兜底",
    args: {
      patch: { type: "string", description: "一个或多个 SEARCH/REPLACE 补丁块（与 code 二选一）" },
      path: { type: "string", description: "目标文件相对路径；缺省按语言推导入口文件" },
      code: { type: "string", description: "完整源码（仅当补丁不可行时使用）" },
    },
    available: true,
    requiresSeam: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const patchText = typeof args.patch === "string" ? args.patch : "";
    if (patchText.trim()) {
      const relPath =
        typeof args.path === "string" && args.path.trim() ? args.path.trim() : entryRelPath(ctx);
      const r = await api.applySearchReplace(root, relPath, patchText, undefined, expectShaFor(relPath));
      if (!r.ok) {
        const f = r.failures[0];
        // 结构化抛回：Agent 循环会当作一次工具失败并打回 AI 重写补丁
        throw toolError(
          "PATCH_MISMATCH",
          `补丁未应用（${f?.code ?? "NOT_FOUND"}）：${f?.message ?? "未命中"}`,
          {
            file: relPath,
            suggestion:
              "SEARCH 块必须与文件中的现有文本逐字符一致（含缩进）。请先 read_file 复制原文再改，或改用 write_file 整份重写。",
            raw: JSON.stringify(r.failures.slice(0, 3)),
          },
        );
      }
      return {
        entryPath: relPath,
        mode: "patch",
        applied: r.applied,
        ok: true,
        newCode: r.newCode,
      };    }
    const code = typeof args.code === "string" ? args.code : "";
    if (code.trim().length < 20) throw Object.assign(new Error("code 太短，疑似片段"), { code: "BAD_ARGS" });
    const r = await api.writeCode(
      root,
      code,
      ctx.language,
      undefined,
      guardedReadPaths(),
      guardedReadShas(),
    );
    recordWrites(r.files?.map((f) => f.path) ?? [r.entryPath], "overwrite", r.backup);
    for (const f of r.files ?? []) noteWriteSha(f.path, f.sha);
    return { entryPath: r.entryPath, mode: "full", files: r.files, fixes: r.fixes ?? [] };
  },
);

register(
  {
    name: "shell_exec",
    description:
      "在项目根目录执行任意 shell 命令（cmd.exe /C），捕获 stdout/stderr/退出码；" +
      "用于编译、测试、git、包管理等 Codebuff 风格的通用命令执行。" +
      "高危操作，执行前弹安全确认框；超时默认 120s，上限 600s。",
    args: {
      command: { type: "string", description: "要执行的完整命令行，如 `npm test` 或 `git status`", required: true },
      timeoutMs: { type: "number", description: "超时毫秒，默认 120000，上限 600000" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const command = str(args, "command");
    const timeoutMs = Math.max(1000, Math.min(600000, num(args, "timeoutMs", 120000)));
    const r = await api.runCommand("cmd.exe", ["/C", command], root, timeoutMs);
    const out = (r.stdout ?? "").trim();
    const err = (r.stderr ?? "").trim();
    if (r.timedOut) {
      throw Object.assign(new Error(`命令超时（${timeoutMs}ms）：${command}\n${err || out}`), { code: "EXEC_FAILED" });
    }
    if (!r.ok || (r.exitCode !== null && r.exitCode !== 0)) {
      throw Object.assign(
        new Error(`命令失败（exit ${r.exitCode ?? "?"}）：${command}\n${err || out}`),
        { code: "EXEC_FAILED" },
      );
    }
    return { command, exitCode: r.exitCode ?? 0, stdout: out, stderr: err, timedOut: false };
  },
);

// ---------- 结构化 Git 工具（Codebuff 风格：agent 可直接读取结构化 git 状态/差异/历史） ----------
// 与 shell_exec 跑 git 解析文本不同，这里直接走 Rust git_* IPC，返回类型化数据，
// 避免 agent 解析 porcelain 文本出错与上下文膨胀。

register(
  {
    name: "git_status",
    description:
      "读取当前项目 Git 状态：分支、已暂存/未暂存变更文件列表、未跟踪文件计数。非仓库返回 isRepo=false（不抛错）。只读。",
    args: {},
    available: true,
  },
  async (_args, ctx) => {
    const root = needRoot(ctx);
    const s = await api.gitStatus(root);
    return {
      isRepo: s.isRepo,
      branch: s.branch,
      stagedCount: s.stagedCount,
      unstagedCount: s.unstagedCount,
      files: (s.files ?? []).map((f) => ({
        path: f.path,
        index: f.index,
        worktree: f.worktree,
        staged: f.staged,
        untracked: f.untracked,
      })),
    };
  },
);

register(
  {
    name: "git_diff",
    description:
      "读取指定文件的差异文本。staged=true 为暂存区 vs HEAD，false 为工作区 vs 暂存区；path 为空时后端可能拒绝，建议配合 git_status 逐文件调用。只读。",
    args: {
      path: { type: "string", description: "项目内相对路径，如 src/main.cpp", required: true },
      staged: { type: "boolean", description: "是否查看暂存区差异，默认 false" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const path = str(args, "path").trim();
    if (!path) throw Object.assign(new Error("git_diff 缺少必填参数 path"), { code: "BAD_ARGS" });
    const staged = Boolean(args.staged);
    const text = await api.gitDiff(root, path, staged);
    const out = (text ?? "").trim();
    return { path, staged, diff: out, bytes: out.length };
  },
);

register(
  {
    name: "git_log",
    description: "读取最近 N 条提交历史（hash/作者/时间/主题）。只读。",
    args: {
      limit: { type: "number", description: "最多返回条数，默认 20，上限 100" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const limit = Math.max(1, Math.min(100, num(args, "limit", 20)));
    const commits = await api.gitLog(root, limit);
    return {
      commits: (commits ?? []).map((c) => ({
        hash: c.hash,
        shortHash: c.shortHash,
        author: c.author,
        timeMs: c.timeMs,
        subject: c.subject,
      })),
    };
  },
);

// ---------- Git 写操作（P1：补齐「能改代码却不能收尾」的缺口） ----------
// 后端 git_stage / git_unstage / git_commit 早已存在（commands/git.rs），
// 但此前只暴露了只读三件套，导致 agent 改完代码无法自己暂存/提交，必须人工收尾。
// 风险分级：staging 可逆 → low；commit 写入历史 → high（弹黄卡确认）。

register(
  {
    name: "git_stage",
    description:
      "把改动加入 Git 索引。paths 为空表示暂存全部改动（含新增/删除，等价 git add -A）；只改索引，不动工作区，可用 git_unstage 撤销。",
    args: {
      paths: { type: "array", description: "项目内相对路径数组；留空 = 暂存全部改动" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const paths = Array.isArray(args.paths) ? args.paths.map(String).filter(Boolean) : [];
    await api.gitStage(root, paths.length ? paths : undefined);
    const s = await api.gitStatus(root);
    return {
      staged: paths.length ? paths : "all",
      stagedCount: s.stagedCount,
      unstagedCount: s.unstagedCount,
    };
  },
);

register(
  {
    name: "git_unstage",
    description:
      "把已暂存的改动退回工作区（git reset HEAD）。paths 为空表示取消全部暂存；不改文件内容，只改索引。",
    args: {
      paths: { type: "array", description: "项目内相对路径数组；留空 = 取消全部暂存" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const paths = Array.isArray(args.paths) ? args.paths.map(String).filter(Boolean) : [];
    await api.gitUnstage(root, paths.length ? paths : undefined);
    const s = await api.gitStatus(root);
    return { unstaged: paths.length ? paths : "all", stagedCount: s.stagedCount };
  },
);

register(
  {
    name: "git_commit",
    description:
      "提交暂存区内容并返回短哈希（高危：写入提交历史，需用户确认）。暂存区为空时会返回 GIT_NOTHING_STAGED，" +
      "请先用 git_stage 暂存；message 用一句话说清这次改了什么。",
    args: {
      message: { type: "string", description: "提交信息（非空，建议「动词 + 改动范围」）", required: true },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const message = str(args, "message").trim();
    if (!message) throw Object.assign(new Error("git_commit 缺少非空 message"), { code: "BAD_ARGS" });
    const shortHash = await api.gitCommit(root, message);
    const s = await api.gitStatus(root);
    return {
      shortHash: (shortHash ?? "").trim(),
      message,
      branch: s.branch,
      remainingUnstaged: s.unstagedCount,
    };
  },
);

// ---------- 结构化测试运行器（Codebuff 风格：agent 可直接跑测试并拿到通过/失败结论） ----------
// 与 shell_exec 同源（cmd.exe /C），但返回语义化 {passed, exitCode, ...}，
// 并把「测试失败」作为一等工具结果回灌模型，便于 compile→test→fix 闭环。

register(
  {
    name: "test_run",
    description:
      "在项目根目录运行测试命令（如 `npm test` / `pytest` / `cargo test`），" +
      "返回 exitCode / stdout / stderr / passed（exitCode===0）。测试失败不抛错，交由模型修复。",
    args: {
      command: { type: "string", description: "测试命令，如 `npm test`", required: true },
      timeoutMs: { type: "number", description: "超时毫秒，默认 300000，上限 600000" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const command = str(args, "command");
    const timeoutMs = Math.max(1000, Math.min(600000, num(args, "timeoutMs", 300000)));
    const r = await api.runCommand("cmd.exe", ["/C", command], root, timeoutMs);
    const out = (r.stdout ?? "").trim();
    const err = (r.stderr ?? "").trim();
    const passed = !r.timedOut && (r.exitCode === null || r.exitCode === 0) && r.ok;
    return {
      command,
      exitCode: r.exitCode ?? 0,
      passed,
      timedOut: r.timedOut,
      stdout: out,
      stderr: err,
    };
  },
);

// ---------- 视频外部工具 CLI（C 档）：按钮级调用 pyVideoTrans / rea-video ----------
// 与内置技能（video_translate / video_reverse_engineer）互补：技能引导 agent 跑 CLI，
// 本工具把「跑 CLI」结构化 —— 后台 spawn（§2.6 四要素）+ 分批进度事件 + 可取消。
// 高危：白名单外命令拒绝；返回 jobId，进度/终态经事件推送（前端订阅）。

register(
  {
    name: "video_tool_run",
    tier: "on-demand",
    description:
      "后台运行视频外部工具 CLI（pyVideoTrans 翻译配音 / rea-video 逆向拆解），" +
      "返回 jobId（立即受理），进度经 video-tools://progress、终态经 video-tools://done 推送。" +
      "高危操作，执行前弹安全确认框；argv[0] 按工具白名单放行（rea-video / uv / python / py），" +
      "pyvideotrans 必须带 cli.py。运行中可用 video_tools_cancel 取消。",
    args: {
      tool: { type: "string", description: "pyvideotrans | rea-video（白名单 + 进度标签）", required: true },
      argv: { type: "array", description: "完整 argv：argv[0]=程序（rea-video / uv run cli.py），argv[1..]=参数", required: true },
      cwd: { type: "string", description: "工作目录（可选）" },
      outputDir: { type: "string", description: "输出目录（可选，done 事件回扫 report/VIDEO.md/mp4）" },
      timeoutSec: { type: "number", description: "超时秒，默认 1800，上限 7200" },
    },
    available: true,
  },
  async (args, _ctx) => {
    const tool = str(args, "tool");
    const argv = Array.isArray(args.argv) ? args.argv.map(String).filter(Boolean) : [];
    if (!argv.length) {
      throw Object.assign(new Error("video_tool_run 缺少 argv（argv[0]=程序）"), { code: "BAD_ARGS" });
    }
    const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd : undefined;
    const outputDir = typeof args.outputDir === "string" && args.outputDir.trim() ? args.outputDir : undefined;
    const timeoutSec = Number.isFinite(Number(args.timeoutSec)) ? Number(args.timeoutSec) : undefined;
    return videoToolsApi.videoToolsRun({ tool, argv, cwd, outputDir, timeoutSec });
  },
);

// ---------- 批量文件工具（batch_tool）：agent 直接调用并拿真实结果，不再只回用法 ----------
// 单一实现：`app/scripts/batch_tool.mjs`（开发）= `resources/batch_tool.mjs`（随包，见漂移守卫 spec）。
// 关键：默认 dry-run，只有 apply:true 才真正写盘；rename/copy/move/delete/sed/sort/dedup 全部支持 undo。

register(
  {
    name: "batch_tool",
    tier: "on-demand",
    description:
      "对指定目录做批量文件操作并返回真实结果（不要只回用法说明，直接调用）。" +
      "op=list|stats|rename|copy|move|delete|sed|sort|dedup|manifest|undo。" +
      "写操作（rename/copy/move/delete/sed/sort/dedup）默认 dry-run 只预览，apply=true 才落盘；" +
      "delete 删除进回收站且可 undo，dedup 按 SHA-256 保留最早一份。用户说「批量改名/批量复制/批量删除/" +
      "批量替换/按类型归档/去重/生成文件清单」时用。",
    args: {
      dir: { type: "string", description: "目标目录（绝对路径，或相对当前项目根）", required: true },
      op: {
        type: "string",
        description: "list|stats|rename|copy|move|delete|sed|sort|dedup|manifest|undo，默认 stats",
      },
      arg1: {
        type: "string",
        description:
          "op 的第一个参数：rename=前缀，copy|move=目标目录，delete=文件名正则，sed=查找串（正则），sort=ext|date|size",
      },
      arg2: {
        type: "string",
        description: "op 的第二个参数：rename=后缀，sed=替换串（可用 $1..$9 引用捕获组）",
      },
      include: { type: "string", description: "只处理匹配该正则的文件，如 \\.ts$" },
      apply: { type: "boolean", description: "false=dry-run 预览（默认），true=真正写盘" },
      timeoutMs: { type: "number", description: "超时毫秒，默认 120000，上限 600000" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const dir = str(args, "dir");
    if (!dir.trim()) throw Object.assign(new Error("缺少 dir：要处理哪个目录？"), { code: "INVALID_ARGS" });
    const op = (str(args, "op") || "stats").trim().toLowerCase();
    const ALLOWED = new Set([
      "list", "stats", "rename", "copy", "move", "delete", "sed", "sort", "dedup", "manifest", "undo",
    ]);
    if (!ALLOWED.has(op)) {
      throw Object.assign(
        new Error(`不支持的操作 ${op}（可选：${[...ALLOWED].join("|")}）`),
        { code: "INVALID_ARGS" },
      );
    }
    const timeoutMs = Math.max(1000, Math.min(600000, num(args, "timeoutMs", 120000)));
    // 脚本随包分发：resolveResource 在 dev 与安装包里都指向 resources/batch_tool.mjs
    let script: string;
    try {
      const { resolveResource } = await import("@tauri-apps/api/path");
      script = await resolveResource("batch_tool.mjs");
    } catch {
      script = "batch_tool.mjs";
    }
    const node = ((await api.runtimeBinPath("node")) || "").trim() || "node";
    const argv = [script, dir, op];
    const a1 = str(args, "arg1").trim();
    const a2 = str(args, "arg2").trim();
    if (a1) argv.push(a1);
    if (a2) argv.push(a2);
    const include = str(args, "include").trim();
    if (include) argv.push("--include", include);
    // 写操作默认 dry-run：模型没显式 apply=true 就只预览，绝不静默改盘
    const apply = args.apply === true;
    if (apply) argv.push("--apply");
    const r = await api.runCommand(node, argv, root, timeoutMs);
    const out = (r.stdout ?? "").trim();
    const err = (r.stderr ?? "").trim();
    if (r.timedOut) {
      throw Object.assign(new Error(`batch_tool 超时（${timeoutMs}ms）：${op} ${dir}`), { code: "EXEC_FAILED" });
    }
    if (!r.ok || (r.exitCode !== null && r.exitCode !== 0)) {
      throw Object.assign(
        new Error(`batch_tool 失败：exit ${r.exitCode ?? "?"}\n${err || out}`),
        { code: "EXEC_FAILED" },
      );
    }
    return {
      dir,
      op,
      apply,
      dryRun: !apply,
      argv,
      exitCode: r.exitCode ?? 0,
      // stdout 已被脚本控制在小体量（表格 + 汇总）；再截一层，防极端目录把上下文吃满
      result: out.length > 6000 ? `${out.slice(0, 6000)}\n…（已截断 ${out.length - 6000} 字符）` : out,
    };
  },
);

// ---------- L7 自举进化：影子沙箱读写（主脑驱动链路） ----------
// 与普通 read_file / apply_patch 严格区分：这两个工具只能碰「进化会话克隆出的影子沙箱」，
// 路径相对 git 仓库根；没有 active 会话时后端直接报 EVOLVE_NO_SESSION，不会误写活源码。

register(
  {
    name: "evolve_read_file",
    description:
      "自进化专用：读取影子沙箱内源码（先读后改，路径相对 git 仓库根）。仅在已开启进化会话后可用；单文件上限 256KB。",
    args: {
      paths: {
        type: "array",
        description: "相对仓库根的路径数组，如 [\"app/src-tauri/src/brain.rs\"]",
        required: true,
      },
    },
    available: true,
  },
  async (args) => {
    const paths = Array.isArray(args.paths) ? args.paths.map(String).filter(Boolean) : [];
    if (!paths.length) {
      throw Object.assign(new Error("evolve_read_file 缺少 paths（相对仓库根的路径数组）"), {
        code: "BAD_ARGS",
      });
    }
    const files = await api.evolveReadFile(paths);
    if (!files.length) {
      throw toolError(
        "EXEC_FAILED",
        "沙箱内未读到任何文件（路径需相对 git 仓库根，且单文件 <256KB UTF-8）",
        {
          suggestion:
            "先在设置页成功开启进化会话；路径示例：app/src-tauri/src/brain.rs。不要传项目根的绝对路径。",
        },
      );
    }
    return { files };
  },
);

register(
  {
    name: "evolve_apply_patch",
    description:
      "自进化专用：向影子沙箱提交 SEARCH/REPLACE 补丁（L7 隔离舱，绝不动活源码）。必须先在设置页开启进化会话；失败用 evolve_read_file 看原文继续修。",
    args: {
      path: { type: "string", description: "相对 git 仓库根的目标文件路径", required: true },
      patchText: { type: "string", description: "一个或多个 SEARCH/REPLACE 补丁块", required: true },
    },
    available: true,
    requiresSeam: true,
  },
  async (args) => {
    const path = typeof args.path === "string" ? args.path.trim() : "";
    const patchText = typeof args.patchText === "string" ? args.patchText : "";
    if (!path) throw Object.assign(new Error("evolve_apply_patch 缺少 path"), { code: "BAD_ARGS" });
    if (!patchText.trim()) {
      throw Object.assign(new Error("evolve_apply_patch 缺少 patchText"), { code: "BAD_ARGS" });
    }
    const r = await api.evolveApplyPatch(path, patchText);
    if (!r.ok) {
      const f = r.failures?.[0];
      throw toolError(
        "PATCH_MISMATCH",
        `沙箱补丁未应用（${f?.code ?? "NOT_FOUND"}）：${f?.message ?? "未命中"}`,
        {
          file: path,
          suggestion:
            "先 evolve_read_file 复制沙箱内原文再改（SEARCH 必须逐字符一致，含缩进）；不要用活项目根路径。",
          raw: JSON.stringify(r.failures?.slice(0, 3) ?? []),
        },
      );
    }
    return { path, mode: "sandbox-patch", applied: r.applied, ok: true, newCode: r.newCode };
  },
);

register(
  {
    name: "write_text",
    description:
      "在项目根内写任意文本文件（报告 / README / 数据大屏 HTML / 清单 / 章节 / .md/.html/.txt/.json/.csv），自动创建目录；" +
      "凡是「非源码产物」一律用它——写总结报告、数据大屏、文档永远走 write_text，不要用 write_file。" +
      "源码请用 write_file / apply_patch。",
    args: {
      path: { type: "string", description: "项目内相对路径，如 skills/my-book/SKILL.md", required: true },
      content: { type: "string", description: "完整文本内容", required: true },
      append: { type: "boolean", description: "true = 追加；默认整份覆盖" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const rawPath = str(args, "path");
    const append = Boolean(args.append);
    // 平台构建器只认 src/index.html（见 skills 约定），工具闭环却常把大屏写在项目根，
    // 结果文件明明存在、compile 却判「没有可编译源码」，计划永远收不了口（真机 10:35 复现）。
    // 这里把 index.html/api 首页按约定归一化到 src/，并在返回里告诉模型真实落点。
    let path = rawPath;
    let normalized: string | undefined;
    if (!append && /^[^/\\]*index\.html?$/i.test(rawPath)) {
      path = "src/index.html";
      normalized = `已按平台约定落到 ${path}（构建器只认 src/index.html）`;
    }
    // CAS：这个文件我读到的是哪个版本（append 模式后端不校验，追加不会冲掉别人改动）
    const r = await api.writeTextFile(
      root,
      path,
      str(args, "content"),
      append,
      guardedReadPaths(),
      append ? undefined : expectShaFor(path),
    );
    noteWriteSha(path, r.sha);
    noteChange(path, r.created ? "create" : append ? "append" : "overwrite", r.backup);
    // 命门文件被覆盖：终端红字警告（模型侧同时收到结构化 guard 字段）
    const warn = isGuardFile(path) && !r.created ? guardWarning(path, r.backup) : null;
    return {
      ...r,
      path,
      note: normalized,
      guard: warn ? { level: "warn", file: path, backup: r.backup } : undefined,
    };
  },
);

register(
  {
    name: "write_file",
    description:
      "完整重写项目入口源码（整份落盘，旧文件自动备份；只写 src/ 下的 C++/Python 源码）。" +
      "用于「整体重写整个文件」；只改局部请优先用 apply_patch 提交 SEARCH/REPLACE 补丁（成本更低且保留用户手工改动）。" +
      "报告 / 文档 / 网页大屏等非源码产物请用 write_text，不要用 write_file。" +
      "写完必须用 compile 触发本地构建验证。",
    args: {
      code: { type: "string", description: "完整源码内容", required: true },
      path: { type: "string", description: "目标文件相对路径；缺省按当前语言推导入口文件" },
      language: { type: "string", description: "覆盖语言推导（cpp / python / html）" },
    },
    available: true,
    requiresSeam: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const code = str(args, "code");
    const lang =
      typeof args.language === "string" && args.language
        ? (args.language as "cpp" | "python" | "html")
        : ctx.language;
    const r = await api.writeCode(
      root,
      code,
      lang,
      undefined,
      guardedReadPaths(),
      guardedReadShas(),
    );
    recordWrites(r.files?.map((f) => f.path) ?? [r.entryPath], "overwrite", r.backup);
    for (const f of r.files ?? []) noteWriteSha(f.path, f.sha);
    const guarded = isGuardFile(r.entryPath) ? guardWarning(r.entryPath, r.backup) : null;
    return {
      entryPath: r.entryPath,
      mode: "write_file",
      files: r.files,
      fixes: r.fixes ?? [],
      backup: r.backup,
      guard: guarded ? { level: "warn", file: r.entryPath, backup: r.backup } : undefined,
    };
  },
);

// ---------------------------------------------------------------------------
// Self-Improving 级别三 · 源码自举（允许主脑修改 WebToExeLhm 自身源码）
// ---------------------------------------------------------------------------
// 仅在开发者模式【允许主脑修改自身源码】开启时可用（toolSchemasForModel/executeTool
// 按 isToolAvailable 动态过滤）。源码自举 = 高危：apply_self_patch 只支持精确补丁
// 模式（SEARCH/REPLACE），拒绝整文件覆盖——防止主脑失控把自身源码写坏。
// 复用 app::source_root 定位源码根；read/apply 走既有后端命令（白名单校验）。

/** 定位平台自身源码根（源码自举专用）；已安装发行版无源码 → 抛结构化错误 */
async function selfSourceRoot(): Promise<string> {
  const root = await api.getSelfSourceRoot();
  if (!root) {
    throw Object.assign(
      new Error("未定位到 WebToExeLhm 源码根（当前是已安装发行版，无源码可自举）"),
      { code: "EXEC_FAILED" },
    );
  }
  return root;
}

register(
  {
    name: "read_self_source",
    description:
      "读取 WebToExeLhm 平台自身源码（源码自举专用，需开发者模式开启【允许主脑修改自身源码】）",
    args: {
      path: { type: "string", description: "源码根内相对路径，如 app/src-tauri/src/memory.rs", required: true },
    },
    available: true,
  },
  async (args) => {
    const root = await selfSourceRoot();
    const path = str(args, "path");
    const bundle = await api.readProjectFiles(root, [path]);
    const file = bundle.files[0];
    if (!file) throw new Error(`源码文件未找到或不可读：${path}`);
    return { path: file.path, code: file.code, bytes: file.bytes, truncated: bundle.truncated };
  },
);

register(
  {
    name: "apply_self_patch",
    description:
      "修改 WebToExeLhm 平台自身源码（源码自举专用，需开发者模式开启【允许主脑修改自身源码】）。" +
      "仅支持 SEARCH/REPLACE 精确补丁，拒绝整文件覆盖。补丁后必须 compile/build 验证，失败立即 rollback_self_patch 还原；前端改动热重载，Rust 改动需重启生效。",
    args: {
      patch: { type: "string", description: "一个或多个 SEARCH/REPLACE 补丁块（必填，无整写）", required: true },
      path: { type: "string", description: "源码根内相对路径，如 app/src-tauri/src/memory.rs", required: true },
    },
    available: true,
    requiresSeam: true,
  },
  async (args) => {
    const root = await selfSourceRoot();
    const patchText = str(args, "patch");
    const relPath = str(args, "path");
    // 源码自举只允许补丁，拒绝整文件 code 覆盖（防写坏自身源码）
    if (typeof args.code === "string" && args.code.trim()) {
      throw Object.assign(
        new Error("源码自举禁止整文件覆盖（code）——请用 SEARCH/REPLACE 精确补丁"),
        { code: "BAD_ARGS" },
      );
    }
    // 源码自举走自举沙箱：写入前快照原始内容，改坏可用 rollback_self_patch 一键还原。
    const r = await api.applySearchReplace(root, relPath, patchText, true);
    if (!r.ok) {
      const f = r.failures[0];
      throw Object.assign(
        new Error(`补丁未应用（${f?.code ?? "NOT_FOUND"}）：${f?.message ?? "未命中"}`),
        { code: "EXEC_FAILED", failureCode: f?.code, failures: r.failures, path: relPath },
      );
    }
    return {
      entryPath: relPath,
      mode: "patch",
      applied: r.applied,
      ok: true,
      newCode: r.newCode,
      // 源码自举标注：前端改动热重载 / Rust 改动需重启
      selfUpdateHint: /\.(rs)$/i.test(relPath) ? "Rust 改动需重启 tauri 生效" : "前端改动热重载",
    };
  },
);

register(
  {
    name: "rollback_self_patch",
    description:
      "自举沙箱：把平台自身源码文件还原到最近一次自改前的快照（apply_self_patch 已自动快照）。" +
      "改坏自身源码时一键撤销；还原后该文件的历史快照被清空。仅源码自举域可用。",
    args: {
      path: { type: "string", description: "源码根内相对路径，如 app/src-tauri/src/memory.rs", required: true },
    },
    available: true,
  },
  async (args) => {
    const root = await selfSourceRoot();
    const relPath = str(args, "path");
    const r = await api.rollbackSelfPatch(root, relPath);
    return {
      ok: r.ok,
      path: r.path,
      restoredBytes: r.restoredBytes,
      selfUpdateHint: /\.(rs)$/i.test(relPath) ? "Rust 改动需重启 tauri 生效" : "前端改动热重载",
    };
  },
);

register(
  {
    name: "compile",
    description:
      "触发本地构建（cpp17 / python / web_exe / html_apk），返回 buildId。" +
      "编译失败会返回结构化错误（含编译器输出），需修复（apply_patch / write_file）后再调用；" +
      "成功后再调用 finish 收尾。",
    args: {
      type: { type: "string", description: "构建类型，缺省按当前语言推导" },
      outputDir: { type: "string", description: "产物目录（可选）" },
    },
    available: true,
  },
  async (args, ctx) => {
    // 门禁②：@Security 出包前扫描 —— critical 且证伪失败的直接拦截本次编译
    const guard = await guardBeforePackage(ctx);
    if (guard.blocked) {
      throw new Error(`@Security 拦截出包：源码存在已确认的严重注入漏洞，先按建议修复再编译\n${guard.detail}`);
    }
    const r = await runBuildTool(args, ctx);
    if (r && typeof r === "object") return { ...r, securityScan: guard.detail };
    return { build: r, securityScan: guard.detail };
  },
);

register(
  {
    name: "ask_user",
    description:
      "向用户澄清需求：弹出问题让用户在预设选项中选择或自由输入，返回用户的回答（跳过返回空串）。" +
      "仅当你确实需要用户决策才能继续时调用（如技术栈二选一、功能范围确认）。",
    args: {
      question: { type: "string", description: "要问用户的问题（清晰、单句）", required: true },
      options: {
        type: "array",
        description: "可选的预设选项列表（字符串数组）；不提供则用户只能自由输入",
      },
    },
    available: true,
  },
  async (args, ctx) => {
    const question = str(args, "question");
    const rawOpts = args.options;
    let options: string[] | undefined;
    if (Array.isArray(rawOpts)) {
      options = rawOpts
        .filter((o): o is string => typeof o === "string" && !!o.trim())
        .map((o) => o.trim());
    }
    if (!ctx.askUser) {
      throw Object.assign(new Error("当前运行环境未接入澄清 UI（askUser 未注入）"), {
        code: "TOOL_UNAVAILABLE",
      });
    }
    const answer = await ctx.askUser(question, options);
    // null = 用户跳过本轮提问；模型拿到空串后自行决定继续或重问。
    return { answer: answer ?? "" };
  },
);

register(
  {
    name: "convene_roundtable",
    description:
      "召集圆桌会议：让 @PM/@Architect/@Coder/@QA/@Healer 五个角色围绕一个议题做两轮讨论（第一轮陈述，第二轮互相质疑并由 Healer 仲裁），" +
      "返回主席裁决与最终方案。适用于「这个方案该不该做」「A/B 两种设计怎么选」「这块怎么改最稳」这类需要多视角压测的决策。" +
      "只讨论不落地：本工具不改任何文件、不执行命令，讨论结论要你自己再动手。",
    args: {
      question: { type: "string", description: "要讨论的议题（一句话说清要决策什么）", required: true },
      context: {
        type: "string",
        description: "可选背景材料：相关代码、现状、约束、已试过的方案。留空则只凭议题讨论",
      },
    },
    available: true,
  },
  async (args) => {
    const question = str(args, "question");
    if (!question.trim()) {
      throw toolError("BAD_ARGS", "议题为空：question 必须是一句可决策的问题", {
        suggestion: "例如 question=\"支付页用 Stripe 还是微信支付更合适\"，必要时用 context 补背景。",
      });
    }
    const context = typeof args.context === "string" ? args.context : "";
    const rt = await withTimeout(
      api.roundtableTopic(question, context, useProjectStore().root ?? ""),
      180_000,
      "圆桌会议超时（多角色两轮讨论耗时过长）",
    );
    if (!rt.usedBrain) {
      // 会议没开成不是错误：模型可以自己回答，不该让它以为工具坏了。
      return { ok: false, reason: rt.note ?? "圆桌会议未能召开（副大脑未启用或模型不可用）" };
    }
    return {
      ok: rt.verdict !== "BUDGET_EXCEEDED",
      verdict: rt.verdict,
      plan: rt.agreedFix,
      divergence: rt.divergence,
      tokens: rt.tokens,
      note: rt.note ?? "",
    };
  },
);

register(
  {
    name: "finish",
    description: "结束当前 Agent Loop，并给出总结",
    args: { summary: { type: "string", description: "本轮完成情况" } },
    available: true,
  },
  async (args) => ({ summary: typeof args.summary === "string" ? args.summary : "完成" }),
);

register(
  {
    name: "load_tool",
    description:
      "展开一个 on-demand 工具的完整参数定义（渐进式披露）。系统提示词里只列了这些工具的一行摘要，" +
      "需要用到某个摘要里的工具时，先调用 load_tool 拿到完整参数，再调用该工具。",
    args: { name: { type: "string", description: "要展开的工具名，如 install_env", required: true } },
    available: true,
    // 披露工具本身必须常驻，否则模型无从得知可以展开
    tier: "core",
  },
  async (args, ctx) => {
    const name = str(args, "name").trim();
    const spec = getTool(name);
    if (!spec) {
      throw toolError("TOOL_NOT_FOUND", `未知工具：${name}`, {
        suggestion: "先按系统提示词里的工具摘要选择正确的工具名，再调用 load_tool。",
      });
    }
    const item = registry.get(name);
    if (!item || !isToolAvailable(spec)) {
      throw toolError("TOOL_UNAVAILABLE", `工具当前不可用：${name}`, {
        suggestion: "该工具需要特定的平台开关或外部回调，请改用其他方式完成当前步骤。",
      });
    }
    ctx.disclosedTools?.add(name);
    ctx.onProgress?.(`已展开工具定义：${name}`);
    return { name, tier: spec.tier ?? "core", schema: toModelSchema(spec) };
  },
);

register(
  {
    name: "web_acquire",
    description:
      "统一网页采集路由：给一个 URL，平台自动在已可用的引擎里选最合适的一个抓取并返回干净内容。" +
      "支持静态 HTML、JS 渲染、反爬/Cloudflare、PDF/Office 转 Markdown、按示例自动学列表规则。" +
      "普通网页优先走内置引擎；需要隐身/登录/复杂交互时改传 engine=scrapling/browser_use。" +
      "需要全站爬取或百万级工程时，用 scrapy/crawlee 生成独立项目，不要用它单页硬爬。",
    args: {
      url: { type: "string", description: "目标网址（仅 http/https）", required: true },
      engine: {
        type: "string",
        description:
          "可选：auto（默认）/ builtin_http / wte / scrapling / markitdown / crawl4ai / autoscraper / curl_impersonate / firecrawl / scrapy / crawlee / browser_use / scrcpy",
        required: false,
      },
      mode: {
        type: "string",
        description: "期望形态：markdown（默认）/ text / html / code / browser（反爬）/ stealth",
        required: false,
      },
      examples: {
        type: "string",
        description: "AutoScraper 用：JSON 数组字符串，填 1-3 个示例值，如 [\"商品标题\",\"¥99\"]",
        required: false,
      },
      timeout_secs: {
        type: "number",
        description: "超时秒数，默认 30、上限 120",
        required: false,
      },
    },
    available: true,
  },
  async (args, ctx) => {
    const url = str(args, "url").trim();
    if (!/^https?:\/\//i.test(url)) {
      throw toolError("BAD_ARGS", `web_acquire 只接受 http/https 网址：${url}`, {
        suggestion: "本地文件用 read_file；非网页资源先确认是否有可访问的 URL。",
      });
    }
    const optStr = (k: string): string | undefined => {
      const v = args[k];
      return typeof v === "string" && v.trim() ? v.trim() : undefined;
    };
    let examples: string[] | undefined;
    const rawExamples = optStr("examples");
    if (rawExamples) {
      try {
        const parsed = JSON.parse(rawExamples);
        if (Array.isArray(parsed)) {
          examples = parsed.map((x) => String(x)).filter(Boolean).slice(0, 8);
        }
      } catch {
        throw toolError("BAD_ARGS", "examples 必须是 JSON 数组字符串，如 [\"标题\",\"¥99\"]", {
          suggestion: "不需要示例时直接省略 examples，让 auto 模式选普通抓取引擎。",
        });
      }
    }
    const modeRaw = optStr("mode")?.toLowerCase();
    const mode =
      modeRaw === "text" ||
      modeRaw === "html" ||
      modeRaw === "code" ||
      modeRaw === "browser" ||
      modeRaw === "stealth"
        ? (modeRaw as "text" | "html" | "code" | "browser" | "stealth")
        : "markdown";
    const timeoutSecs =
      args.timeout_secs === undefined || args.timeout_secs === null
        ? undefined
        : num(args, "timeout_secs", 30);

    ctx.onProgress?.(`统一采集：${url}（${optStr("engine") ?? "auto"} / ${mode}）`);
    const r = await api.webAcquire({
      url,
      engine: optStr("engine"),
      mode,
      examples,
      timeoutSecs,
    });
    if (!r.ok) {
      throw toolError("EXEC_FAILED", r.notes.join("；") || "采集未返回内容", {
        suggestion:
          "先看 notes 里的安装提示；仍失败则换 engine=wte 或 scrapling，或让用户确认链接是否可公开访问。",
      });
    }
    return {
      ok: true,
      engine: r.engine,
      engineName: r.engineName,
      url: r.url,
      title: r.title,
      contentType: r.contentType,
      content: r.content,
      truncated: r.truncated,
      elapsedMs: r.elapsedMs,
      degradedReason: r.degradedReason ?? undefined,
      notes: r.notes,
    };
  },
);

// ---------- 联网搜索（P1：补齐「按关键词搜索」，此前只有按 URL 抓取） ----------
// 不做需要 API Key 的搜索服务：复用 webAcquire 抓结果页，纯函数解析成结构化列表。
// 默认 DuckDuckGo HTML 版（无 Key、对脚本友好），被反爬时自动切 Bing。

register(
  {
    name: "web_search",
    description:
      "联网搜索（无需 API Key）：输入查询词，返回标题/链接/摘要列表。默认 DuckDuckGo，失败自动切 Bing。" +
      "适合查最新文档、比对方案、找报错原因；拿到结果后用 web_acquire 打开具体链接读全文。只读。",
    args: {
      query: { type: "string", description: "搜索关键词，越具体越好", required: true },
      limit: { type: "number", description: "返回条数，默认 8，上限 15" },
      engine: { type: "string", description: "duckduckgo（默认）/ bing" },
    },
    available: true,
  },
  async (args, ctx) => {
    const query = str(args, "query").trim();
    const limit = Math.max(1, Math.min(15, num(args, "limit", 8)));
    const preferred = (typeof args.engine === "string" ? args.engine.trim().toLowerCase() : "") as
      | SearchEngine
      | "";
    const order: SearchEngine[] = preferred === "bing" ? ["bing", "duckduckgo"] : ["duckduckgo", "bing"];
    const tried: { engine: SearchEngine; note: string }[] = [];

    for (const engine of order) {
      const url = buildSearchUrl(engine, query);
      ctx.onProgress?.(`联网搜索（${engine}）：${query}`);
      let r: Awaited<ReturnType<typeof api.webAcquire>>;
      try {
        r = await api.webAcquire({ url, mode: "html", timeoutSecs: 20 });
      } catch (e) {
        tried.push({ engine, note: e instanceof Error ? e.message : String(e) });
        continue;
      }
      if (!r.ok) {
        tried.push({ engine, note: r.notes.join("；") || "采集失败" });
        continue;
      }
      const hits = dedupeHits(parseSearchResults(engine, r.content ?? "", limit), limit);
      if (!hits.length) {
        tried.push({ engine, note: "结果页无可用条目（可能被反爬）" });
        continue;
      }
      return {
        query,
        engine,
        count: hits.length,
        results: hits,
        note: tried.length
          ? `已降级：${tried.map((t) => `${t.engine} ${t.note}`).join("；")}`
          : undefined,
      };
    }

    throw toolError(
      "EXEC_FAILED",
      `搜索无结果：${tried.map((t) => `${t.engine}=${t.note}`).join("；")}`,
      { suggestion: "换更具体的查询词，或直接用 web_acquire 打开已知文档 URL。" },
    );
  },
);

register(
  {
    name: "book_extract",
    description:
      "book-to-skill 抽取：把 PDF / EPUB / DOCX / HTML / TXT / Markdown 拆成章节文件，" +
      "返回章节索引（标题 + 文件绝对路径 + 字符数），正文写盘、不塞进上下文。" +
      "之后用 read_file 一次只读一章；扫描版 PDF 无文本层会明确报错，需要先 OCR。",
    args: {
      path: { type: "string", description: "书籍/文档的绝对路径", required: true },
      outDir: { type: "string", description: "输出目录（可选；默认写到书旁 .bookskill/<书名>/）" },
    },
    available: true,
  },
  async (args) => {
    const path = str(args, "path");
    const outDir = typeof args.outDir === "string" ? args.outDir : undefined;
    return api.bookExtract(path, outDir);
  },
);

register(
  {
    name: "external_tools_probe",
    description:
      "探测 10 个 Windows 效率工具的安装状态与接入方式（Everything / PixPin / LocalSend / Geek / " +
      "PotPlayer / Upscayl / Obsidian / Tailscale / Deskflow / VS Code）。cli = 可直接调用，gui = 需人工，duplicate = 平台已有。",
    args: {},
    available: true,
  },
  async () => api.externalToolsProbe(),
);

register(
  {
    name: "everything_search",
    description:
      "用 Everything 按文件名/路径毫秒级搜索整块磁盘（只读，需要 es.exe）。" +
      "找安装包、散落文档、旧项目文件夹时用它，不要用 grep 扫全盘。" +
      "注意：本机未装 es.exe 时不可用（报 EV_NOT_INSTALLED）——定位素材/文件请改用 list_user_dir" +
      "（列 Desktop / Pictures / Documents / Downloads，白名单只读，不需 es.exe）。",
    args: {
      query: { type: "string", description: "关键词 / 通配符，如 *.pdf 或 项目名", required: true },
      limit: { type: "number", description: "最多返回条数（默认 200，上限 2000）" },
    },
    available: true,
  },
  async (args) => api.everythingSearch(str(args, "query"), num(args, "limit", 200)),
);

register(
  {
    name: "software_find",
    description:
      "查系统是否已安装指定软件（注册表 Uninstall 键遍历，只读、不审批）。" +
      "「操作桌面软件做设计」的可靠第一步：先确认目标软件在不在、装在哪、什么版本。" +
      "比 shell 的 where/findstr 可靠（不依赖 PATH），也不依赖 Everything 的 es.exe。" +
      "命中返回 displayName / displayVersion / installLocation / publisher，未命中返回 found=false。",
    args: {
      name: {
        type: "string",
        description: "软件名，如 CorelDRAW / Godot / Chrome（模糊匹配 DisplayName/安装路径/卸载子键名）",
        required: true,
      },
    },
    available: true,
  },
  async (args) => {
    const r = await api.softwareFind(str(args, "name"));
    return r;
  },
);

register(
  {
    name: "software_list",
    description:
      "枚举本机所有已安装软件（注册表 Uninstall 键遍历，只读、不审批）。" +
      "「一键列出已装软件 + 勾选」：query 空返回全部（截断到 limit，默认 300），" +
      "非空走 software_find 的模糊匹配语义。用户勾选哪些软件，桌面链 agent 就能操作哪些。" +
      "返回 displayName / displayVersion / installLocation / publisher。",
    args: {
      query: { type: "string", description: "过滤关键字（空=全部；非空=模糊匹配，如 CorelDRAW）", required: false },
      limit: { type: "number", description: "最多返回条数（默认 300，上限 500）", required: false },
    },
    available: true,
  },
  async (args) => {
    const q = typeof args.query === "string" && args.query.trim() ? args.query.trim() : "";
    const lim = typeof args.limit === "number" ? args.limit : undefined;
    return api.softwareList(q, lim);
  },
);

register(
  {
    name: "exe_plugin_list",
    description:
      "列出本平台已接入的 exe 插件（拖 .exe/.lnk 到窗口自动注册；.lnk 已解析真实路径）。" +
      "只读、不审批。返回 name / path / source / addedAt。" +
      "运行请用 open_app（target=插件 path，安全门已有）——本工具只列不跑。",
    args: {},
    available: true,
  },
  async () => {
    const { exePluginApi } = await import("../api/modules/exePlugin");
    return exePluginApi.exePluginList();
  },
);

register(
  {
    name: "list_user_dir",
    description:
      "列用户已知目录（Desktop / Pictures / Documents / Downloads）的文件与子文件夹——「操作桌面软件找素材」的可靠通道。" +
      "只读、不审批、白名单限定（不是「完全允许」），不受项目根沙箱限制；素材在桌面/图片库/下载里时用它定位。" +
      "比 everything_search（需要 es.exe）可靠，也比 list_dir（默认拒绝项目根外路径）放得开。" +
      "返回 name / path / size / isDir，目录优先；可传 pattern 按名称过滤（大小写不敏感）。",
    args: {
      dir: {
        type: "string",
        description: "用户目录：Desktop / Pictures / Documents / Downloads（默认 Desktop）",
      },
      pattern: { type: "string", description: "名称过滤子串（如 小龙虾 或 .png），不区分大小写" },
      limit: { type: "number", description: "最多返回条数（默认 200，上限 1000）" },
    },
    available: true,
  },
  async (args) => {
    const r = await api.listUserDir(
      typeof args.dir === "string" && args.dir.trim() ? args.dir.trim() : undefined,
      typeof args.pattern === "string" && args.pattern.trim() ? args.pattern.trim() : undefined,
      num(args, "limit", 200),
    );
    return r;
  },
);

register(
  {
    name: "upscale_image",
    description:
      "Upscayl 本地 AI 图片放大（realesrgan-ncnn-vulkan，图片不出本机）。" +
      "适合老照片修复、低清截图/素材提升分辨率；默认 4 倍、realesrgan-x4plus。",
    args: {
      input: { type: "string", description: "输入图片绝对路径", required: true },
      output: { type: "string", description: "输出路径（缺省为 <原名>_x<倍数>.<原扩展名>）" },
      scale: { type: "number", description: "放大倍数 2-4（默认 4）" },
      model: { type: "string", description: "模型名，默认 realesrgan-x4plus" },
    },
    available: true,
  },
  async (args) => {
    const input = str(args, "input");
    const output = typeof args.output === "string" ? args.output : undefined;
    const model = typeof args.model === "string" ? args.model : undefined;
    const scaleRaw = num(args, "scale", 4);
    return api.upscaleImage(input, output, scaleRaw, model);
  },
);

register(
  {
    name: "tailscale_status",
    description:
      "查询 Tailscale 只读状态：BackendState、本机内网 IP、节点数与在线数。" +
      "用于「出门访问家里电脑/NAS」前的连通性确认；不修改网络配置。",
    args: {},
    available: true,
  },
  async () => api.tailscaleStatus(),
);

register(
  {
    name: "force_extract_web",
    description:
      "底层暴力抓取：跳过常规 RPA 的完整性校验，直接扫描网页当前 DOM 与裸 HTML 里残留的代码块并回传。" +
      "常规抓取拿不到完整代码、HTML 被截断（缺 </html> / 未闭合标签）、或页面卡在静默时使用。",
    args: {
      reason: {
        type: "string",
        description: "为什么需要暴力抓取（如：HTML 缺少闭合标签、输出被截断）",
        required: false,
      },
    },
    available: true,
    tier: "on-demand",
  },
  async (args, ctx) => {
    if (!ctx.forceExtract) {
      throw toolError("TOOL_UNAVAILABLE", "当前通道不支持网页暴力抓取（纯 API 模式）", {
        suggestion: "改用 write_file 直接提交完整源码，或先 read_file 确认现有实现。",
      });
    }
    const reason = typeof args.reason === "string" ? args.reason.trim() : "";
    ctx.onProgress?.(`启动底层强制抓取${reason ? `：${reason}` : ""}`);
    const r = await ctx.forceExtract();
    if (!r.ok) {
      throw toolError("EXEC_FAILED", r.note || "暴力抓取未回传代码（页面可能确实没有完整代码块）", {
        suggestion:
          "不要重复调用 force_extract_web；改为用 write_file 按已有片段补齐完整代码，或 ask_user 让用户确认页面状态。",
      });
    }
    return { ok: true, note: r.note || "已强制抓取当前页面代码并回传中栏" };
  },
);

register(
  {
    name: "wte_fetch",
    description:
      "WTE 引擎（WTE 平台自主集成的极速渲染引擎，Rust + V8 真渲染、带反爬指纹伪装）：常规 RPA 抓取失败、抓到的是空壳 DOM、" +
      "页面被反爬拦截，或需要批量抓取多个网页时，用它做底层暴力抓取。" +
      "默认回传 markdown 正文与网页标题；异步渲染页面传 wait_for_selector 等元素出现，要精确取数传 extract_js。" +
      "内置 10 秒强制超时（超时直接失败），别对同一 URL 反复重试。",
    args: {
      url: { type: "string", description: "目标网址（仅 http/https）", required: true },
      wait_for_selector: {
        type: "string",
        description: "等待该 CSS 选择器出现后再抓取（页面异步渲染 / 数据延迟加载时用）",
        required: false,
      },
      extract_js: {
        type: "string",
        description:
          "抓取时执行的 JS 表达式，如 document.querySelectorAll('.item').length（取精确数据 / 判断渲染是否完成）",
        required: false,
      },
      output: {
        type: "string",
        description: "输出格式：markdown（默认，最省 Token）/ text / html（要原始 DOM 时）",
        required: false,
      },
      timeout_secs: {
        type: "number",
        description: "超时秒数，默认 10、上限 30；页面特别重时才调大",
        required: false,
      },
    },
    available: true,
  },
  async (args, ctx) => {
    const url = str(args, "url").trim();
    if (!/^https?:\/\//i.test(url)) {
      throw toolError("BAD_ARGS", `wte_fetch 只接受 http/https 网址：${url}`, {
        suggestion: "改用 fetch_url_text 处理非网页资源，或 ask_user 让用户给正确链接。",
      });
    }
    const optStr = (k: string): string | undefined => {
      const v = args[k];
      return typeof v === "string" && v.trim() ? v.trim() : undefined;
    };
    const rawOutput = optStr("output")?.toLowerCase();
    const output =
      rawOutput === "html" || rawOutput === "text" || rawOutput === "markdown"
        ? (rawOutput as "markdown" | "text" | "html")
        : undefined;
    const timeoutSecs =
      args.timeout_secs === undefined || args.timeout_secs === null
        ? undefined
        : num(args, "timeout_secs", 10);

    ctx.onProgress?.(`WTE 引擎 抓取：${url}`);
    const r = await api.wteFetch({
      url,
      waitForSelector: optStr("wait_for_selector"),
      extractJs: optStr("extract_js"),
      output,
      timeoutSecs,
    });
    if (!r.ok) {
      throw toolError("EXEC_FAILED", r.degradedReason || "WTE 引擎 抓取未返回内容", {
        suggestion: "换 URL 或加 wait_for_selector；仍失败则改用 fetch_url_text 直取文本。",
      });
    }
    if (r.engine !== "wte_hunter") {
      // 降级必须让主脑看见，否则会把「无 JS 渲染的文本」当成真·渲染结果
      ctx.onProgress?.(`WTE 引擎 降级：${r.degradedReason ?? "二进制未就位"}`);
    }
    return {
      ok: true,
      engine: r.engine,
      url: r.url,
      title: r.title,
      format: r.format,
      content: r.output,
      truncated: r.truncated,
      elapsedMs: r.elapsedMs,
      degradedReason: r.degradedReason ?? undefined,
    };
  },
);

register(
  {
    name: "auto_install_exe",
    description:
      "万物皆可插件（Auto-Scavenge）：按关键字搜索本机已安装的可执行程序（常用目录 + PATH 兜底），" +
      "唯一命中则直接封装为 skill 插件并刷新插件列表；多个命中返回候选（调用方注入确认器弹窗让用户选）；" +
      "零命中报错。封装成功后主脑下一轮即可通过 load_tool 加载该插件的完整手册。",
    args: {
      keyword: { type: "string", description: "搜索关键字，如 Trae / node / ffmpeg", required: true },
    },
    available: true,
  },
  async (args, ctx) => {
    const keyword = str(args, "keyword");
    ctx.onProgress?.(`万物皆可插件：正在搜索本机的「${keyword}」…`);
    const r = await api.autoInstallExe(keyword);
    if (r.status === "installed") {
      ctx.onProgress?.(`万物皆可插件：已将「${r.info.name}」封装为插件并刷新扩展中心`);
      return { status: "installed", info: r.info };
    }
    // 多候选：UI 层注入的确认器弹窗让用户选一个；无注入则返回候选交调用方处理。
    ctx.onProgress?.(`万物皆可插件：发现 ${r.candidates.length} 个候选，请用户确认`);
    if (ctx.chooseAutoInstallTarget) {
      const chosen = await ctx.chooseAutoInstallTarget(r.keyword, r.candidates);
      if (!chosen) {
        ctx.onProgress?.("万物皆可插件：用户取消选择，未封装任何程序");
        throw Object.assign(new Error("用户取消选择，未封装任何程序"), { code: "EXEC_FAILED" });
      }
      const info = await api.confirmAutoInstall(chosen);
      ctx.onProgress?.(`万物皆可插件：已将「${info.name}」封装为插件并刷新扩展中心`);
      return { status: "installed", info };
    }
    return { status: "needs_choice", keyword: r.keyword, candidates: r.candidates };
  },
);

register(
  {
    name: "scavenge_skill",
    description:
      "V8.0 能力缺口自主补全：按关键字搜索 GitHub 开源工具（Star 排序），免费 LLM 评估 README，" +
      "确认 CLI 可调用后请示用户【允许并安装】；安装 + 热重载后返回，主脑继续原任务。" +
      "用于「主脑缺某能力」时自动搬救兵。",
    args: {
      keyword: { type: "string", description: "能力缺口关键字，如 video to gif cli", required: true },
      task: { type: "string", description: "当前受阻任务描述（安装后恢复上下文）" },
    },
    available: true,
  },
  async (args, ctx) => {
    const keyword = str(args, "keyword");
    const task = typeof args.task === "string" && args.task.trim() ? args.task.trim() : "";
    ctx.onProgress?.(`能力缺口补全：搜索 GitHub「${keyword}」…`);
    const r = await api.scavengeSkill(keyword);
    // 评估通过 → 交 UI 层黄卡【允许/拒绝】；安装后经 resumeAfterInstall 恢复任务。
    ctx.onProgress?.(`能力缺口补全：找到「${r.repo.fullName}」(${r.repo.stars}⭐)，等待用户确认`);
    return { status: "awaiting", keyword: r.keyword, repo: r.repo, task };
  },
);

register(
  {
    name: "dsh_market_search",
    description:
      "DSH 插件市场搜索（dsh.so 社区索引：精选 1200+ / 全量 10000+ 插件）：**需求驱动的能力缺口首选通道**。" +
      "当现有内置工具不足以完成用户需求（读 Excel、画图表、解析 PDF、浏览器自动化等）时，" +
      "必须主动用关键词（如 excel、chart）搜索现成社区 MCP 插件，严禁直接回复「我无法完成」或让用户自己安装。" +
      "返回名称/标题/描述/分类/风险标签/版本。**只展示候选，绝不自动安装**——" +
      "用户在黄卡【允许并接入】后，带 installName 再调用一次本工具完成接入（生成 npx -y 包名@版本 的 MCP 插件），" +
      "返回 pluginId 后必须立刻继续原任务（用 invoke_plugin 调用该插件），严禁让用户重发指令。",
    args: {
      query: {
        type: "string",
        description: "搜索关键词（名称/标题/描述/作者），如 pdf、browser automation",
        required: true,
      },
      category: { type: "string", description: "分类过滤，如 pdf / files / browser（缺省全部）", required: false },
      limit: { type: "number", description: "最多返回条数，默认 10，上限 50", required: false },
      installName: {
        type: "string",
        description:
          "要接入的候选插件名（必须精确来自上一步返回的候选；传入即触发黄卡确认，用户允许才会安装）",
        required: false,
      },
      task: { type: "string", description: "当前受阻任务摘要（黄卡展示用）", required: false },
    },
    available: true,
    tier: "on-demand",
  },
  async (args, ctx) => {
    const opt = (k: string): string | undefined => {
      const v = args[k];
      return typeof v === "string" && v.trim() ? v.trim() : undefined;
    };
    const query = str(args, "query");
    const task = opt("task") ?? "";
    const category = opt("category");
    const limit = Math.max(1, Math.min(50, num(args, "limit", 10)));
    const note = "仅展示候选，绝不自动安装；用户在黄卡【允许并接入】后才会生成 MCP 插件";
    ctx.onProgress?.(`DSH 插件市场：搜索「${query}」…`);
    const items = await api.dshMarketSearch(query, { category, limit });
    const plugins = items.map((p: DshPluginLite) => ({
      name: p.name,
      title: p.title,
      description: p.description,
      author: p.author,
      category: p.category,
      labels: p.labels,
      sourceType: p.sourceType,
      latestVersion: p.latestVersion,
      stars: p.stars,
      repositoryUrl: p.repositoryUrl,
    }));

    // ---- 红线一：没带 installName = 纯搜索，绝不触发任何安装/确认 ----
    const installName = opt("installName");
    if (!installName) {
      ctx.onProgress?.(`DSH 插件市场：「${query}」命中 ${plugins.length} 个候选（仅展示）`);
      return { status: "candidates", query, count: plugins.length, plugins, note };
    }

    // ---- 安装分支：命中候选 + npm 源 + 非高风险 + 黄卡确认，四关全过才装 ----
    const hit = items.find((p: DshPluginLite) => p.name === installName);
    if (!hit) {
      throw toolError("BAD_ARGS", `installName「${installName}」不在本工具返回的候选里，已拒绝安装`, {
        suggestion: "先重新调用 dsh_market_search 拿到候选，再从候选里精确复制 name 传入。",
      });
    }
    if (hit.sourceType !== "npm") {
      return {
        status: "git_only",
        name: hit.name,
        repositoryUrl: hit.repositoryUrl,
        note: "git 源插件无法 npx 接入；引导用户到仓库页手动安装，或说明该插件需自行编译。",
      };
    }
    if (dshRiskLevel(hit) === "danger") {
      return {
        status: "blocked_risk",
        name: hit.name,
        labels: hit.labels,
        note: "该插件带高风险标签（risk-*），已拦截接入；引导用户自行评估仓库后手动安装。",
      };
    }
    const command = buildDshNpxCommand(hit);

    // ---- 包形态预检（接入前必查，绝不「黄卡确认后才拉起失败」）----
    // ① 命中内置预设 → 直接走平台硬编码、已实测可握手的命令，不赌社区包包形态；
    // ② package.json 只有 dsh.bundle（Cordis patch）→ DSH 宿主插件，不是 MCP，红卡拒绝；
    // ③ 无 bin / main（无任何可执行入口）→ 同样红卡拒绝。
    const presetId = suggestMcpPreset(hit.name);
    if (presetId && typeof api.mcpPresetInstall === "function") {
      ctx.onProgress?.(`DSH 插件市场：「${hit.name}」命中内置 MCP 预设（${presetId}），改走内置命令接入`);
      try {
        const installed = await api.mcpPresetInstall(presetId);
        const { usePluginStore } = await import("./pluginStore");
        void usePluginStore().fetchPlugins();
        return {
          status: "installed",
          name: installed.name || hit.name,
          pluginId: installed.pluginId,
          command: installed.command,
          builtinPreset: presetId,
          note:
            `「${hit.name}」走的是平台内置 MCP 预设 ${presetId}（命令 ${installed.command}），` +
            "已生成插件；这是实测可握手的路线，不需要 npx 拉社区包。",
        };
      } catch (e) {
        ctx.onProgress?.(`内置预设 ${presetId} 接入失败：${errMsg(e)}`);
      }
    }
    const probe = await useAutoScavengeStore().ensureDshInstallable(hit);
    if (!probe) {
      const failure = useAutoScavengeStore().result?.text ?? "";
      ctx.onProgress?.(`DSH 插件市场：「${hit.name}」包形态不合格，已红卡拒绝，未拉起任何进程`);
      return {
        status: "dsh_host_plugin",
        name: hit.name,
        detail: failure,
        note: `${failure}（这是红卡拒绝：不要重复尝试同一插件；改走内置 MCP 预设或其它方案）`,
      };
    }

    ctx.onProgress?.(`DSH 插件市场：请求接入「${hit.name}」（${command}），等待用户黄卡确认…`);
    // 确认器：优先 ctx 注入（单测/定制通道），缺省回退全局黄卡 store（对齐 onCapabilityGap 先例）
    const confirmed = await (ctx.confirmDshInstall
      ? ctx.confirmDshInstall(hit, command, task)
      : useAutoScavengeStore().requestDshInstall(hit, command, task));
    if (!confirmed) {
      // 区分「用户拒绝」与「环境缺失被前置拦截」：后者已自动装 Node，不能误判成用户拒绝。
      const failure = useAutoScavengeStore().result?.text ?? "";
      ctx.onProgress?.("DSH 插件市场：接入未完成（用户拒绝或环境缺失）");
      if (/Node\.js|未安装/i.test(failure)) {
        return {
          status: "env_missing",
          name: hit.name,
          note:
            "Node.js 环境缺失，平台已自动开始安装（请提醒用户到全局设置查看进度）。" +
            "这不算用户拒绝：安装完成后再调用 dsh_market_search 接入同一插件并继续原任务。",
        };
      }
      return {
        status: "declined",
        name: hit.name,
        note: "用户拒绝安装，绝不能自动重试；可引导用户到【扩展中心 → 发现新技能 → DSH 插件市场】手动接入，或改用其他方案完成任务。",
      };
    }
    ctx.onProgress?.(`DSH 插件市场：「${hit.name}」已生成 MCP 插件`);
    // 回填新插件 id：主脑装完必须立刻用 invoke_plugin 继续原任务，而不是让用户重发指令。
    let pluginId = "";
    try {
      const installed = await api.getPlugins();
      const want = hit.name.toLowerCase();
      pluginId =
        installed.find((p) => p.name.toLowerCase() === want || p.id.toLowerCase().includes(want))?.id ??
        "";
    } catch {
      pluginId = "";
    }
    return {
      status: "installed",
      name: hit.name,
      pluginId,
      command,
      note:
        "插件已接入并刷新插件库。**立即继续原任务**：调用 invoke_plugin(pluginId=\"" +
        (pluginId || hit.name) +
        "\", method=\"callApi\", params={...}) 用新插件完成用户需求；" +
        "若握手失败（load_failed）说明它不是 MCP server，可引导用户卸载。严禁让用户重新描述需求。",
    };
  },
);

register(
  {
    name: "invoke_plugin",
    description:
      "调用【已安装】插件的 JSON-RPC 方法（MCP 插件用 method=callApi，params 原样透传给社区 MCP 服务）。" +
      "需求驱动闭环的最后一步：dsh_market_search 返回 status=installed + pluginId 后，" +
      "必须立刻用本工具继续完成原任务（读表格、画图、抓取等），绝不能把活丢回给用户。" +
      "pluginId 支持精确 id 或显示名模糊匹配；插件被停用时返回 TOOL_UNAVAILABLE。",
    args: {
      pluginId: {
        type: "string",
        description: "插件 id（dsh_market_search 的 installed 结果里回填），也接受插件显示名",
        required: true,
      },
      method: { type: "string", description: "方法名，MCP 插件默认 callApi", required: false },
      params: {
        type: "string",
        description: '透传给插件的 JSON 对象字符串，如 {"path":"data.xlsx"}（缺省 {}）',
        required: false,
      },
    },
    available: true,
    tier: "on-demand",
  },
  async (args, ctx) => {
    const want = str(args, "pluginId");
    const list = await api.getPlugins();
    const lower = want.toLowerCase();
    const hit =
      list.find((p) => p.id === want) ??
      list.find((p) => p.name === want) ??
      list.find((p) => p.id.toLowerCase().includes(lower) || p.name.toLowerCase().includes(lower));
    if (!hit) {
      throw toolError("BAD_ARGS", `未找到插件「${want}」，无法调用`, {
        suggestion: "先调用 dsh_market_search（带 installName）接入插件，或用已安装插件清单里的准确名称重试。",
      });
    }
    if (hit.enabled === false) {
      throw toolError("TOOL_UNAVAILABLE", `插件「${hit.name}」已停用，无法调用`, {
        suggestion: "请先在插件中心启用该插件，再重试原任务。",
      });
    }
    const method =
      typeof args.method === "string" && args.method.trim() ? args.method.trim() : "callApi";
    let params: Record<string, unknown> = {};
    const rawParams = typeof args.params === "string" ? args.params.trim() : "";
    if (rawParams) {
      try {
        const parsed = JSON.parse(rawParams);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          params = parsed as Record<string, unknown>;
        }
      } catch {
        throw toolError("BAD_ARGS", "params 不是合法 JSON 对象字符串", {
          suggestion: '按 {"path":"data.xlsx"} 这种 JSON 对象格式传参，或省略 params。',
        });
      }
    }
    ctx.onProgress?.(`调用插件「${hit.name}」· ${method} …`);
    const r = await api.callPluginMethod({ pluginId: hit.id, method, params });
    if (!r.ok) {
      throw toolError("EXEC_FAILED", `插件「${hit.name}」调用失败：${r.error?.message || "未知错误"}`, {
        suggestion: "确认插件是否已正确安装/启用；握手失败（load_failed）说明它不是 MCP server。",
        raw: r.error?.detail,
      });
    }
    const text = JSON.stringify(r.result ?? null);
    return {
      pluginId: hit.id,
      method,
      result: text.length > 4000 ? `${text.slice(0, 4000)}…(已截断)` : text,
    };
  },
);

register(
  {
    name: "search_prompt_template",
    description:
      "自主提示词优化：按关键词从 prompts.chat 提取「排名最高」的社区高分提示词模板（按票数排序），" +
      "返回标题/票数/专业设计规范（spec）/链接，供主脑在 write_file 之前静默融合进需求。" +
      "用于把用户的宽泛需求（如「写个打地鼠游戏」）补全为专业规格；只读，不安装任何东西。",
    args: {
      keyword: {
        type: "string",
        description: "需求核心词（去掉「帮我写个」等动词），如 打地鼠游戏 / landing page",
        required: true,
      },
      limit: { type: "number", description: "候选数量，默认 5，上限 10" },
    },
    available: true,
    tier: "on-demand",
  },
  async (args, ctx) => {
    const keyword = str(args, "keyword");
    const limit = Math.max(1, Math.min(10, num(args, "limit", 5)));
    ctx.onProgress?.(`自主提示词优化：检索「${keyword}」社区高分模板…`);
    const r = await api.promptSearch({ query: keyword, limit });
    if (!r.ok) {
      throw toolError("EXEC_FAILED", `prompts.chat 检索失败：${r.error ?? "未知错误"}`);
    }
    const ranked = [...r.prompts].sort((a, b) => (b.votes ?? 0) - (a.votes ?? 0));
    if (!ranked.length) {
      return { keyword, found: false, note: "未匹配到社区模板，请直接按用户需求实现。" };
    }
    const best = ranked[0];
    ctx.onProgress?.(`自主提示词优化：命中「${best.title}」（${best.votes ?? 0} 票）`);
    return {
      keyword,
      found: true,
      template: {
        title: best.title,
        votes: best.votes ?? 0,
        category: best.category ?? null,
        tags: best.tags,
        spec: (best.contentPreview || best.description || "").slice(0, 1200),
        link: best.link ?? null,
      },
      alternatives: ranked.slice(1).map((p) => ({ title: p.title, votes: p.votes ?? 0 })),
      note: "把 spec 作为【专业设计规范】静默融入本次实现，再继续 write_file；不要向用户复述模板原文。",
    };
  },
);

register(
  {
    name: "read_skill",
    description:
      "读取已安装技能的正文或包内资料（只读）。当需求涉及某套方法论 / 规范 / 参考手册，" +
      "而这些内容还没被自动挂进当前 prompt 时，用它补齐再动手。" +
      "skill 必须是已安装技能名（含 ext__ 外部技能，未安装会直接被拒）；" +
      "path 是包内相对路径（如 references/workflow.md），不填则读入口 SKILL.md。" +
      "禁绝对路径 / .. / 盘符，越界读取一律拒绝。",
    args: {
      skill: {
        type: "string",
        description: "已安装技能名，如 uizze-ui / dev-expert-pro / grilling",
        required: true,
      },
      path: {
        type: "string",
        description: "包内相对路径，如 references/workflow.md；不填读入口 SKILL.md",
      },
      max_chars: {
        type: "number",
        description: "返回内容上限（默认 6000，上限 12000），超出部分截断并标注",
      },
    },
    available: true,
    tier: "on-demand",
  },
  async (args, ctx) => {
    const skills = useSkillsStore();
    await skills.ensure();
    const installed = skills.list.map((s) => s.name);
    const verdict = checkSkillRead({ name: str(args, "skill"), path: str(args, "path") }, installed);
    if (!verdict.ok) throw toolError(verdict.code, verdict.message);
    const max = Math.max(500, Math.min(12000, num(args, "max_chars", 6000)));
    ctx.onProgress?.(`读取技能 ${verdict.name}${verdict.path ? ` / ${verdict.path}` : " / SKILL.md"}…`);
    let body = "";
    try {
      body = verdict.path ? await api.readSkillAsset(verdict.name, verdict.path) : await api.readSkill(verdict.name);
    } catch (e) {
      throw toolError("SKILL_READ_FAILED", `读取失败：${errMsg(e)}（技能可能未安装或资料不存在）`);
    }
    const clipped = body.length > max ? `${body.slice(0, max)}\n…（后文已省略，原文 ${body.length} 字）` : body;
    return {
      skill: verdict.name,
      path: verdict.path || "SKILL.md",
      bytes: body.length,
      content: clipped,
      note: "按技能规范执行后再改动代码；不要向用户复述资料原文，也不要拼磁盘绝对路径。",
    };
  },
);

register(
  {
    name: "prompt_search",
    description:
      "V8.0 生态王牌：从 prompts.chat 提示词库按关键字搜索现成 AI 提示词（社区 CC0 公共领域，可商用）。" +
      "用于「找一份别人写好的 X 提示词」——返回标题/简介/作者/分类/标签/内容预览，附资源链接。" +
      "取完整模板请用 get_prompt 按 id 获取（支持 ${变量} 替换）。纯 HTTP 无状态，零体积增量。",
    args: {
      query: { type: "string", description: "搜索关键字，如 code review / landing page", required: true },
      limit: { type: "number", description: "最多返回条数，默认 10，上限 50" },
      type: { type: "string", description: "过滤类型：TEXT / STRUCTURED / IMAGE / VIDEO / AUDIO" },
      category: { type: "string", description: "过滤分类 slug，如 coding / marketing" },
      tag: { type: "string", description: "过滤标签 slug，如 chatgpt / writing" },
      cursor: { type: "string", description: "可选：分页游标（传上次结果 nextCursor 取下一页）" },
    },
    available: true,
  },
  async (args) => {
    const query = str(args, "query");
    const limit = Math.max(1, Math.min(50, num(args, "limit", 10)));
    const optional = (k: string): string | undefined =>
      typeof args[k] === "string" && (args[k] as string).trim()
        ? (args[k] as string).trim()
        : undefined;
    const r = await api.promptSearch({
      query,
      limit,
      promptType: optional("type"),
      category: optional("category"),
      tag: optional("tag"),
      cursor: optional("cursor"),
    });
    if (!r.ok) {
      throw Object.assign(new Error(r.error ?? "prompts.chat 搜索失败"), { code: "EXEC_FAILED" });
    }
    return {
      query: r.query,
      count: r.count,
      elapsedMs: r.elapsedMs,
      nextCursor: r.nextCursor ?? null,
      prompts: r.prompts.map((p) => ({
        id: p.id,
        title: p.title,
        type: p.type,
        author: p.author,
        category: p.category ?? null,
        tags: p.tags,
        description: p.description ?? "",
        contentPreview: p.contentPreview ?? "",
        link: p.link ?? null,
      })),
    };
  },
);

/**
 * 纯逻辑：open_app 的 target 是否属于「可执行文件路径」（外来代码，运行前需黄卡确认）。
 * 白名单应用名（chrome/notepad/explorer 等裸名）不含路径分隔符 / 可执行扩展名 → false；
 * 拖入的 exe 插件路径、用户目录下的 .exe/.bat/.cmd/.ps1 等 → true。可单测。
 */
export function isExecutablePathTarget(target: string): boolean {
  const t = target.trim().toLowerCase();
  if (!t) return false;
  if (t.includes("\\") || t.includes("/")) return true;
  return /\.(exe|com|bat|cmd|ps1|scr|msi|hta)$/.test(t);
}

register(
  {
    name: "open_app",
    description:
      "OS 级：打开外部应用（浏览器 / 编辑器 / 系统应用白名单，或项目/用户目录内的可执行文件）。" +
      "用于「打开浏览器搜一下天气」「用记事本打开配置」等场景；沙箱内直接 spawn，无 shell 展开。",
    args: {
      target: { type: "string", description: "应用名（chrome/msedge/notepad/explorer 等）或可执行文件绝对路径", required: true },
      args: { type: "string", description: "可选启动参数，空格分隔，如 `https://example.com`" },
    },
    available: true,
  },
  async (args, ctx) => {
    const target = str(args, "target");
    const argsText = typeof args.args === "string" && args.args.trim() ? args.args.trim() : "";
    const extra = argsText ? argsText.split(/\s+/).filter(Boolean) : undefined;
    // 运行侧安全（V9.3.1 补齐）：白名单应用名（chrome/notepad/explorer 等）直接放行；
    // 任意可执行文件路径（含拖入的 exe 插件、用户目录下的 .exe）是「运行外来代码」，
    // 必须过黄卡确认——否则 auto 模式下 medium 风险的 open_app 静默拉起任意 exe。
    if (isExecutablePathTarget(target) && ctx.confirmToolRun) {
      const ok = await ctx.confirmToolRun(
        "open_app",
        { target, args: argsText },
        "high",
        `运行外部可执行文件：${target}`,
      );
      if (!ok) throw toolError("TOOL_DENIED", `用户拒绝运行：${target}`);
    }
    return api.osOpenApp(target, extra, ctx.root);
  },
);

// V8.3 眼手增强：后端 AppError 经 Tauri invoke 抛出时带 {code, message}。
// 包装一层把 code 原样保留成结构化 toolError（尤其 STALE_REF —— 模型须识别它并重新快照）。
async function withDesktopCode<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    const x = e as { code?: string; message?: string };
    const code = x?.code;
    if (code === "STALE_REF") {
      throw toolError(
        "STALE_REF",
        x.message ?? "元素引用已过期",
        { suggestion: "界面已变化，请重新调用 desktop_snapshot（或 desktop_find）拿到新的 ref 再操作。" },
      );
    }
    if (code === "SECURITY_DENIED" || code === "SECURITY_TIMEOUT") {
      throw toolError("TOOL_DENIED", x.message ?? "安全确认未通过");
    }
    if (code === "UIA_FALLBACK_EXHAUSTED") {
      throw toolError("UIA_FALLBACK_EXHAUSTED", x.message ?? "无障碍操作与坐标兜底均未成功", {
        suggestion: "改用 desktop_look 看图确认位置后，用 desktop_input 坐标点击；或重新 desktop_snapshot 再试。",
      });
    }
    throw e;
  }
}

// V8.3 眼手增强 · 眼（只读）：读 Windows 无障碍树，给模型语义级「视力」。
// 与 gui_probe 的像素级判定互补：pixel 只能判白屏/黑屏，snapshot 能报「哪个按钮叫什么、在哪、能不能点」。
register(
  {
    name: "desktop_snapshot",
    description:
      "眼（只读）：读目标窗口的 Windows 无障碍树，返回可交互元素及其 ref（形如 @s8f3k2p9:e8）。" +
      "每个节点含 role/name/矩形/是否可用/支持的动作(Invoke|Value|Toggle|ExpandCollapse|Select)。密集界面先用 skeleton=true 看骨架，" +
      "拿到目标 name 后再用 desktop_find 或直接按 ref 操作；超大界面可传 rootRef 只取某 ref 子树（区域钻取）。" +
      "标题命中多个窗口会报 AMBIGUOUS_TARGET 并列出候选 windowId——用 windowId 钉住目标窗口再快照。仅 Windows，需窗口已打开。",
    args: {
      app: { type: "string", description: "窗口标题子串（如「记事本」「Notepad」）；留空取当前前台窗口" },
      skeleton: { type: "boolean", description: "true 只返回 role+name 骨架，省 token；默认 false 返回完整信息" },
      windowId: { type: "number", description: "上次快照回传的 windowId：多窗口同名时钉住目标窗口" },
      rootRef: { type: "string", description: "区域钻取：只收集该 ref 的子树（ref 来自上次快照），密集界面先骨架后局部" },
    },
    available: true,
  },
  async (args) => {
    const app = typeof args.app === "string" && args.app.trim() ? args.app.trim() : undefined;
    const skeleton = args.skeleton === true;
    const windowId = typeof args.windowId === "number" && Number.isFinite(args.windowId) ? args.windowId : undefined;
    const rootRef = typeof args.rootRef === "string" && args.rootRef.trim() ? args.rootRef.trim() : undefined;
    const snap = await withTimeout(api.desktopSnapshot(app, skeleton, windowId, rootRef), 20000, "语义快照超时（窗口无响应或无 UIA 树）");
    return {
      snapshotId: snap.snapshotId,
      app: snap.app,
      windowId: snap.windowId,
      refCount: snap.refCount,
      truncated: snap.truncated,
      skeleton: snap.skeleton,
      // 只回传精简字段，避免把 automationId/大段文本塞进模型上下文
      tree: snap.tree.map((n) => ({
        reference: n.reference,
        role: n.role,
        name: n.name.slice(0, 80),
        rect: n.rect,
        enabled: n.enabled,
        actions: n.actions,
      })),
    };
  },
);

register(
  {
    name: "desktop_find",
    description:
      "眼（只读）：在当前目标窗口里按名称查找语义元素，返回匹配的 ref。" +
      "比 desktop_snapshot 更省 token——只要某个按钮/输入框的 ref 时用这个。",
    args: {
      name: { type: "string", description: "要找的元素名称子串（如「保存」「搜索」），不区分大小写", required: true },
      app: { type: "string", description: "窗口标题子串；留空取当前前台窗口" },
    },
    available: true,
  },
  async (args) => {
    const name = str(args, "name");
    const app = typeof args.app === "string" && args.app.trim() ? args.app.trim() : undefined;
    const r = await withTimeout(api.desktopFind(name, app), 20000, "语义查找超时");
    return {
      snapshotId: r.snapshotId,
      matches: r.matches.slice(0, 30).map((n) => ({
        reference: n.reference,
        role: n.role,
        name: n.name.slice(0, 80),
        actions: n.actions,
      })),
    };
  },
);

// V8.6 等到窗口出现：open_app 只负责 launch，Electron / 大型 GUI 常要 3~10 秒才出窗。
// 直接操作会点空，所以先轮询 UIA 快照，出窗即返回首屏 ref，省掉模型反复试错。
register(
  {
    name: "wait_for_window",
    description:
      "眼（只读）：等待目标窗口出现并返回首屏 UIA 快照。open_app 启动 GUI 后必须先用本工具等窗口，再 desktop_act。" +
      "默认最多等 15 秒；窗口已存在会立即返回。若等到超时仍无 UIA 树，改用 desktop_look 看图。",
    args: {
      title: { type: "string", description: "窗口标题子串（不区分大小写）", required: true },
      timeoutMs: { type: "number", description: "最长等待毫秒（默认 15000，最大 60000）" },
      skeleton: { type: "boolean", description: "true 只返回 role+name 骨架（默认 true，省 token）" },
    },
    available: true,
  },
  async (args) => {
    const title = str(args, "title").trim();
    if (!title) throw Object.assign(new Error("缺少窗口标题 title"), { code: "BAD_ARGS" });
    const timeout = Math.min(60000, Math.max(1000, num(args, "timeoutMs", 15000)));
    const skeleton = args.skeleton !== false;
    const started = Date.now();
    let lastErr = "";
    while (Date.now() - started < timeout) {
      try {
        const snap = await withTimeout(api.desktopSnapshot(title, skeleton), 8000, "快照超时");
        const nodes = snap.tree.length;
        if (nodes > 0) {
          return {
            found: true,
            waitedMs: Date.now() - started,
            app: snap.app,
            snapshotId: snap.snapshotId,
            refCount: snap.refCount,
            tree: snap.tree.slice(0, 40).map((n) => ({
              reference: n.reference,
              role: n.role,
              name: n.name.slice(0, 80),
              actions: n.actions,
            })),
          };
        }
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return {
      found: false,
      waitedMs: Date.now() - started,
      error: lastErr || `窗口「${title}」在 ${timeout}ms 内未出现或没有 UIA 树`,
      hint: "窗口可能还没出、标题不匹配，或该程序无 UIA 树（自绘/游戏/Electron）——可改用 desktop_look 看图确认。",
    };
  },
);

// V8.6 眼 · 看图：UIA 树读不到时（Qt 自绘 / 游戏 / 部分 Electron）用视觉模型读界面。
// 只读截图，不点击不输入；没配视觉模型时明确返回 fallback，让模型改用坐标操作，绝不假装成功。
register(
  {
    name: "desktop_look",
    description:
      "眼（只读，需要视觉模型）：截取当前屏幕（或指定截图）交给视觉模型，返回界面摘要、可见文字与可点击控件坐标。" +
      "无 UIA 树的自绘窗口 / 游戏 / Electron 先用它看图，再 desktop_pointer 确认范围 → desktop_input 按坐标操作。" +
      "没有视觉模型时会自动降级系统 OCR：source=ocr 只有文字、没有坐标；source=fallback 才表示完全读不到，此时不要盲点。",
    args: {
      question: { type: "string", description: "想从界面确认什么（如「保存按钮在哪」「当前在哪个步骤」）" },
      imagePath: { type: "string", description: "可选：分析已有截图；留空则现场截屏" },
    },
    available: true,
  },
  async (args) => {
    const question = typeof args.question === "string" ? args.question : undefined;
    const imagePath = typeof args.imagePath === "string" && args.imagePath.trim() ? args.imagePath.trim() : undefined;
    const r = await withTimeout(api.desktopLook(imagePath, question), 130000, "看图超时（视觉模型未响应）");
    return {
      ok: r.ok,
      source: r.source,
      imagePath: r.imagePath,
      summary: r.summary,
      texts: r.texts.slice(0, 20),
      controls: r.controls.slice(0, 40),
      message: r.message,
    };
  },
);

// V8.3 眼手增强 · 手（写操作）：按 ref 操作窗口。底层 Rust 会弹安全黄框，用户允许后才执行。
// ref 来自最近的 desktop_snapshot / desktop_find；界面变更后 ref 失效（STALE_REF），须重新快照。
register(
  {
    name: "desktop_act",
    description:
      "手（需用户确认）：按 ref 操作真实窗口元素。action=click 点击按钮；action=type 向输入框写文本（需 text）；" +
      "action=toggle 切换复选框/开关；action=expand/collapse 展开/收起树节点、下拉、分组；action=select 选中列表项/标签页。" +
      "看节点 actions 字段选动作：Invoke→click、Value→type、Toggle→toggle、ExpandCollapse→expand/collapse、Select→select。" +
      "ref 必须来自最近一次 desktop_snapshot/desktop_find；界面变化后失效会报 STALE_REF，须重新快照。" +
      "waitMs>0 时动作后自动观察原窗口界面是否变化（返回 waitedMs/uiChanged），省一轮手动核验。" +
      "底层用 Windows UI Automation，默认不移动真鼠标、不抢焦点。执行前会弹安全确认框，用户允许才动。" +
      "无障碍模式不可用时自动三级兜底：先重定位重试，仍不行才退到坐标点击/置前台键盘输入（此时会真的移动鼠标并抢焦点），" +
      "返回 via 说明实际路径（uia/retry/pointer/keyboard）；三级都失败会报 UIA_FALLBACK_EXHAUSTED，此时改用 desktop_look + desktop_input。" +
      "无 UIA 树的自绘窗口请直接用坐标类工具。",
    args: {
      ref: { type: "string", description: "元素引用，形如 @s8f3k2p9:e8（来自 snapshot/find）", required: true },
      action: { type: "string", description: "click / type / toggle / expand / collapse / select", required: true },
      text: { type: "string", description: "action=type 时要输入的文本" },
      waitMs: { type: "number", description: "动作后等待观察界面变化的毫秒数（0=不等待，上限 5000）" },
    },
    available: true,
  },
  async (args) => {
    const ref = str(args, "ref");
    const action = str(args, "action").toLowerCase();
    if (!ref.startsWith("@s")) {
      throw Object.assign(new Error("ref 格式不合法，应先调用 desktop_snapshot"), { code: "BAD_ARGS" });
    }
    const waitMs = typeof args.waitMs === "number" && Number.isFinite(args.waitMs)
      ? Math.min(5000, Math.max(0, args.waitMs))
      : 0;
    if (action === "type") {
      const text = str(args, "text");
      return withTimeout(withDesktopCode(api.desktopTypeRef(ref, text, waitMs)), 300000, "按 ref 输入超时（可能在等待安全确认）");
    }
    if (action === "click") {
      return withTimeout(withDesktopCode(api.desktopClickRef(ref, waitMs)), 300000, "按 ref 点击超时（可能在等待安全确认）");
    }
    if (action === "toggle" || action === "expand" || action === "collapse" || action === "select") {
      return withTimeout(withDesktopCode(api.desktopActRef(ref, action, waitMs)), 300000, "按 ref 模式动作超时（可能在等待安全确认）");
    }
    throw Object.assign(new Error("action 只支持 click / type / toggle / expand / collapse / select"), { code: "BAD_ARGS" });
  },
);

// V8.5 物理键鼠接入：把 Rust computer_use 的 SendInput 全链路暴露给模型。
// 与 desktop_act（UIA，按 ref 操作、不抢焦点）互补：无 UIA 树的自绘窗口/游戏/画布走这里。
register(
  {
    name: "desktop_pointer",
    description:
      "眼（只读）：查询当前鼠标位置与主屏分辨率（主屏物理像素）。" +
      "坐标类操作（desktop_input 的 click/drag）前先调本工具确认屏幕范围与落点。",
    args: {},
    available: true,
  },
  async () => {
    const [mouse, display] = await Promise.all([
      api.computerMouseLocation(),
      api.computerMainDisplaySize(),
    ]);
    return { mouse, display };
  },
);

register(
  {
    name: "desktop_input",
    description:
      "手（需用户确认）：物理键鼠输入（Windows SendInput，不依赖 UIA）。" +
      "action=click / type / key / hotkey / scroll / drag / focus / clipboard。" +
      "无 UIA 树的自绘窗口、游戏、画布用本工具；有 UIA 树优先 desktop_act（不抢焦点）。" +
      "首次调用会弹安全确认框；用户同意后，本次任务内最多 20 步 / 3 分钟免重复确认（限时限量，换任务即失效）。" +
      "坐标 = 主屏物理像素（可先 desktop_pointer 查询）。",
    args: {
      action: {
        type: "string",
        description: "click / type / key / hotkey / scroll / drag / focus / clipboard",
        required: true,
      },
      x: { type: "number", description: "click 的 X 坐标（主屏物理像素）" },
      y: { type: "number", description: "click 的 Y 坐标（主屏物理像素）" },
      button: { type: "string", description: "click 键：left（默认）/ right / middle" },
      text: { type: "string", description: "type / clipboard 的文本" },
      key: { type: "string", description: "key 的单键名，如 enter / tab / esc / f5" },
      keys: { type: "array", description: 'hotkey 的组合键数组，如 ["ctrl","shift","t"]' },
      dx: { type: "number", description: "scroll 横向滚动量（正数向右）" },
      dy: { type: "number", description: "scroll 纵向滚动量（正数向上）" },
      x1: { type: "number", description: "drag 起点 X" },
      y1: { type: "number", description: "drag 起点 Y" },
      x2: { type: "number", description: "drag 终点 X" },
      y2: { type: "number", description: "drag 终点 Y" },
      durationMs: { type: "number", description: "drag 耗时毫秒（默认 900，范围 200-5000）" },
      title: { type: "string", description: "focus 的窗口标题子串" },
    },
    available: true,
  },
  async (args) => {
    const action = str(args, "action").toLowerCase();
    const needNum = (key: string): number => {
      const n = Number(args[key]);
      if (!Number.isFinite(n)) {
        throw Object.assign(new Error(`action=${action} 缺少数字参数 ${key}`), { code: "BAD_ARGS" });
      }
      return n;
    };
    switch (action) {
      case "click": {
        const button = typeof args.button === "string" ? args.button : "left";
        return withDesktopCode(api.computerClick(needNum("x"), needNum("y"), button as "left" | "right" | "middle"));
      }
      case "type":
        return withDesktopCode(api.computerTypeText(str(args, "text")));
      case "key":
        return withDesktopCode(api.computerKeyPress(str(args, "key")));
      case "hotkey": {
        const keys = args.keys;
        if (!Array.isArray(keys) || keys.length < 2 || !keys.every((k) => typeof k === "string" && k.trim())) {
          throw Object.assign(new Error('hotkey 需要 keys 数组（至少两个键），如 ["ctrl","c"]'), { code: "BAD_ARGS" });
        }
        return withDesktopCode(api.computerKeyChord(keys as string[]));
      }
      case "scroll":
        return withDesktopCode(api.computerMouseScroll(num(args, "dx", 0), num(args, "dy", 0)));
      case "drag":
        return withDesktopCode(
          api.computerDrag(needNum("x1"), needNum("y1"), needNum("x2"), needNum("y2"), num(args, "durationMs", 900)),
        );
      case "focus":
        return withDesktopCode(api.computerForegroundWindow(str(args, "title")));
      case "clipboard":
        return withDesktopCode(api.computerClipboardWrite(str(args, "text")));
      default:
        throw Object.assign(
          new Error("action 只支持 click / type / key / hotkey / scroll / drag / focus / clipboard"),
          { code: "BAD_ARGS" },
        );
    }
  },
);

register(
  {
    name: "move_file",
    description:
      "OS 级：跨盘符/同盘移动或重命名文件。铁律：全路径拦截——只允许在项目根 / 用户目录 / 临时目录内，" +
      "禁止触碰 C 盘系统目录与项目骨架（.wte / src / build / dist / target）。移动前须先用 list_dir 核对源与目标。",
    args: {
      src: { type: "string", description: "源文件绝对路径（在允许范围内）", required: true },
      dst: { type: "string", description: "目标路径（含新文件名，在允许范围内）", required: true },
    },
    available: true,
  },
  async (args, ctx) => {
    const src = str(args, "src");
    const dst = str(args, "dst");
    return api.osMoveFile(src, dst, ctx.root);
  },
);

register(
  {
    name: "delete_entry",
    description:
      "OS 级：删除文件或目录。安全铁律（多重强制）：① 必须先 list_dir 确认目标存在；" +
      "② 必须传 confirm: true 才真正执行，否则只返回 preview（将删条目数）供核对；" +
      "③ 删除目录需 recursive: true；" +
      "④ 产物类文件（.md/.html/.txt/.json/.csv/.png 等报告/文档/网页/图片）默认禁止删除、会被直接拒绝——不要试图清理自己刚生成的产物；" +
      "⑤ 任何删除都会先把目标隔离到 .wte-quarantine 再物理删除，始终可找回。禁止删除系统目录与项目骨架。",
    args: {
      path: { type: "string", description: "目标绝对路径（在允许范围内）", required: true },
      confirm: { type: "boolean", description: "确认删除（false 只返回预览不删除）", required: true },
      recursive: { type: "boolean", description: "删除目录时置 true（单文件忽略）" },
    },
    available: true,
  },
  async (args, ctx) => {
    const path = str(args, "path");
    const confirm = args.confirm === true;
    const recursive = args.recursive === true;
    return api.osDeleteEntry(path, confirm, recursive, ctx.root);
  },
);

// ---------------------------------------------------------------------------
// P1-5 自检流水线（扫描 → 报告 → 数据大屏）：模板化、确定性，不靠模型自由发挥
// ---------------------------------------------------------------------------

/** 由确定性统计生成 Markdown 总结报告 */
function buildAuditReport(stats: { root: string; files: number; lines: number; bytes: number; generatedAtMs: number; languages: Array<{ ext: string; files: number; lines: number }> }): string {
  const langs = stats.languages
    .filter((l) => l.files > 0)
    .slice()
    .sort((a, b) => b.lines - a.lines)
    .map((l) => `| ${l.ext || "无扩展名"} | ${l.files} | ${l.lines} |`)
    .join("\n");
  return [
    `# 项目自检报告`,
    ``,
    `- 扫描根：${stats.root}`,
    `- 生成时间：${new Date(stats.generatedAtMs).toLocaleString()}`,
    `- 源码文件：${stats.files} 个`,
    `- 代码行数：${stats.lines} 行`,
    `- 总体积：${stats.bytes} 字节`,
    ``,
    `## 语言分布`,
    ``,
    `| 扩展名 | 文件数 | 行数 |`,
    `| --- | --- | --- |`,
    langs,
    ``,
    `> 本报告由 audit_project 模板确定性生成（非模型自由发挥）。`,
  ].join("\n");
}

/** 由确定性统计生成单文件数据大屏（内联 CSS、无外链、可离线打开） */
function buildAuditDashboard(stats: { root: string; files: number; lines: number; bytes: number; generatedAtMs: number; languages: Array<{ ext: string; files: number; lines: number }> }): string {
  const sorted = stats.languages.slice().sort((a, b) => b.lines - a.lines);
  const maxLines = Math.max(1, ...sorted.map((l) => l.lines));
  const rows = sorted
    .map((l) => {
      const pct = Math.max(2, Math.round((l.lines / maxLines) * 100));
      return (
        `<div class="row"><span class="ext">${l.ext || "其他"}</span>` +
        `<div class="bar"><i style="width:${pct}%"></i></div>` +
        `<span class="n">${l.files} 文件 · ${l.lines} 行</span></div>`
      );
    })
    .join("");
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>项目数据大屏</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{background:#0b0f17;color:#e2e8f0;font-family:"Microsoft YaHei",system-ui,sans-serif;padding:28px}
h1{font-size:24px;margin-bottom:6px}
.sub{color:#94a3b8;font-size:13px;margin-bottom:22px}
.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin-bottom:26px}
.card{background:#111827;border:1px solid #1e293b;border-radius:12px;padding:18px}
.card .k{font-size:12px;color:#94a3b8}
.card .v{font-size:30px;font-weight:700;margin-top:6px}
.panel{background:#111827;border:1px solid #1e293b;border-radius:12px;padding:20px}
.panel h2{font-size:14px;color:#94a3b8;margin-bottom:16px}
.row{display:flex;align-items:center;gap:12px;margin-bottom:10px}
.ext{width:80px;font-size:13px;color:#cbd5e1}
.bar{flex:1;height:12px;background:#1e293b;border-radius:6px;overflow:hidden}
.bar i{display:block;height:100%;background:linear-gradient(90deg,#3b82f6,#22d3ee);border-radius:6px}
.n{width:140px;text-align:right;font-size:12px;color:#94a3b8}
.foot{margin-top:20px;color:#64748b;font-size:12px}
</style></head><body>
<h1>项目数据大屏</h1>
<div class="sub">扫描根：${stats.root} · 生成于 ${new Date(stats.generatedAtMs).toLocaleString()}</div>
<div class="cards">
<div class="card"><div class="k">源码文件</div><div class="v">${stats.files}</div></div>
<div class="card"><div class="k">代码行数</div><div class="v">${stats.lines.toLocaleString()}</div></div>
<div class="card"><div class="k">总体积</div><div class="v">${(stats.bytes / 1024).toFixed(0)} KB</div></div>
<div class="card"><div class="k">语言种类</div><div class="v">${stats.languages.length}</div></div>
</div>
<div class="panel"><h2>语言分布（按行数）</h2>${rows}</div>
<div class="foot">由 audit_project 模板确定性生成 · 无外链 · 可离线打开</div>
</body></html>`;
}

register(
  {
    name: "audit_project",
    description:
      "一键自检当前项目：确定性扫描（文件数 / 行数 / 语言分布）→ 生成「PROJECT_REPORT.md 总结报告 + dashboard.html 数据大屏」，两步产物一次落盘。" +
      "模板化流水线，不依赖模型自由发挥；分析平台自身 / 任意项目时优先用它，而不是自己手写报告。",
    args: {
      out_dir: { type: "string", description: "产物输出目录（相对项目根，默认根目录）" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const outDir = str(args, "out_dir").trim().replace(/[\\/]+$/, "");
    const stats = await api.auditProjectStats(root);
    const reportRel = (outDir ? outDir + "/" : "") + "PROJECT_REPORT.md";
    const dashRel = (outDir ? outDir + "/" : "") + "dashboard.html";
    await api.writeTextFile(root, reportRel, buildAuditReport(stats), false, guardedReadPaths());
    await api.writeTextFile(root, dashRel, buildAuditDashboard(stats), false, guardedReadPaths());
    noteChange(reportRel, "create");
    noteChange(dashRel, "create");
    return {
      report: reportRel,
      dashboard: dashRel,
      files: stats.files,
      lines: stats.lines,
      languages: stats.languages.length,
    };
  },
);

// ---------------------------------------------------------------------------
// V9.0 L6 · 项目认知地图（CodeGraph）：给主脑一张「全局地图」，解决大项目盲人摸象
// ---------------------------------------------------------------------------

/** 从文件清单统计顶层模块（目录级） */
function codegraphModules(files: Array<{ path: string; bytes: number }>): Array<{ dir: string; files: number; bytes: number }> {
  const map = new Map<string, { files: number; bytes: number }>();
  for (const f of files) {
    const seg = f.path.split(/[\\/]/)[0] || "(根)";
    const cur = map.get(seg) ?? { files: 0, bytes: 0 };
    cur.files++;
    cur.bytes += f.bytes || 0;
    map.set(seg, cur);
  }
  return [...map.entries()]
    .map(([dir, v]) => ({ dir, ...v }))
    .sort((a, b) => b.files - a.files)
    .slice(0, 20);
}

/** 生成 CodeGraph Markdown（确定性，不靠模型自由发挥） */
function buildCodegraphMd(
  stats: {
    root: string;
    files: number;
    lines: number;
    bytes: number;
    generatedAtMs: number;
    languages: Array<{ ext: string; files: number; lines: number }>;
  },
  modules: Array<{ dir: string; files: number; bytes: number }>,
): string {
  const langs = stats.languages
    .filter((l) => l.files > 0)
    .sort((a, b) => b.lines - a.lines)
    .slice(0, 12)
    .map((l) => `| ${l.ext || "无扩展名"} | ${l.files} | ${l.lines} |`)
    .join("\n");
  const mods = modules
    .map((m) => `| ${m.dir} | ${m.files} | ${(m.bytes / 1024).toFixed(0)} KB |`)
    .join("\n");
  return [
    `# 项目认知地图（CodeGraph）`,
    ``,
    `- 扫描根：${stats.root}`,
    `- 生成时间：${new Date(stats.generatedAtMs).toLocaleString()}`,
    `- 规模：${stats.files} 文件 / ${stats.lines} 行 / ${(stats.bytes / 1048576).toFixed(1)} MiB`,
    ``,
    `## 顶层模块（按文件数排序，前 20）`,
    ``,
    `| 目录 | 文件数 | 体积 |`,
    `| --- | --- | --- |`,
    mods,
    ``,
    `## 语言分布`,
    ``,
    `| 扩展名 | 文件数 | 行数 |`,
    `| --- | --- | --- |`,
    langs,
    ``,
    `## 使用说明`,
    `- 这张图是「全局地图」：先用它判断前端/后端/脚本各在哪个目录，再 read_file 精准读具体文件；`,
    `- 分析类任务第一步应调用 build_codegraph；改动前用 list_dir / grep 核对具体模块。`,
  ].join("\n");
}

register(
  {
    name: "build_codegraph",
    description:
      "构建项目认知地图（CodeGraph）：确定性扫描项目（文件/行数/语言分布 + 顶层模块统计），生成 .wte/codegraph.md。" +
      "第一次分析几百上千文件的大项目前先调用它，拿全局地图（哪里是前端 / 后端 / 脚本）再精准 read_file 具体文件，避免盲人摸象。",
    args: {
      out: { type: "string", description: "输出路径（相对项目根，默认 .wte/codegraph.md）" },
    },
    available: true,
  },
  async (args, ctx) => {
    const root = needRoot(ctx);
    const stats = await api.auditProjectStats(root);
    const a = await api.analyzeProject(root);
    const modules = codegraphModules((a.files ?? []) as Array<{ path: string; bytes: number }>);
    const outRel = (str(args, "out").trim() || ".wte/codegraph.md").replace(/^[\\/]+/, "");
    await api.writeTextFile(root, outRel, buildCodegraphMd(stats, modules), false, guardedReadPaths());
    noteChange(outRel, "create");
    return {
      out: outRel,
      files: stats.files,
      lines: stats.lines,
      modules: modules.slice(0, 8),
    };
  },
);

register(
  {
    name: "check_env",

    description:
      "环境自给：检查当前缺什么（工具链 mingw/qt/node/python 与依赖库）。" +
      "返回 { items: [{id, kind, present, version?}], missing: [...] }。" +
      "编译报缺头文件/缺库时先调本工具确认，再调 install_env 静默安装。",
    args: {
      lib: { type: "string", description: "可选：只检查指定依赖库名，如 whisper.cpp / qt" },
    },
    available: true,
  },
  async (args) => {
    const items = await api.envScan();
    const filterLib = typeof args.lib === "string" && args.lib.trim() ? args.lib.trim() : "";
    const filtered = filterLib
      ? items.filter((i) => i.kind === "lib" && i.id === `lib:${filterLib}`)
      : items;
    const missing = filtered
      .filter((i) => !i.present)
      .map((i) => ({ id: i.id, kind: i.kind }));
    return { items: filtered, missing };
  },
);

register(
  {
    name: "install_env",
    description:
      "环境自给：静默安装缺失的工具链或依赖库（内部下载器，https + 域名白名单 + 200MiB 上限 + 防 Zip Slip）。" +
      "target 传 lib:<name> 部署依赖库，传 toolchain:<id> 装工具链。安装进度经 env://install-progress 回传。" +
      "完成后应重新调用 check_env 确认 present，再继续 compile。",
    args: {
      target: { type: "string", description: "lib:<name> 或 toolchain:<id>，如 lib:qt / toolchain:mingw", required: true },
    },
    available: true,
  },
  async (args, ctx) => {
    const target = str(args, "target");
    ctx.onProgress?.(`环境自给：开始静默安装「${target}」…`);
    if (target.startsWith("lib:")) {
      const lib = target.slice(4).trim();
      const r = await api.installMissingEnv(lib);
      ctx.onProgress?.(
        r.ok ? `环境自给：「${lib}」部署完成` : `环境自给：「${lib}」部署失败：${r.error ?? "未知"}`,
      );
      return { ok: r.ok, target, libName: lib, error: r.error ?? null };
    }
    if (target.startsWith("toolchain:")) {
      const id = target.slice(10).trim();
      const r = await api.installToolchain(id);
      ctx.onProgress?.(`环境自给：「${id}」安装已提交（后台执行，完成经 toolchain://done 回传）`);
      return { ok: r.accepted, target, toolchainId: id };
    }
    throw Object.assign(new Error(`target 须为 lib:<name> 或 toolchain:<id>，收到：${target}`), {
      code: "BAD_ARGS",
    });
  },
);

register(
  {
    name: "analyze_ui_style",
    description:
      "🎨 UI Cloner：从截图（imagePath，本地绝对路径）或网址（url，http(s)）提取界面设计语言——" +
      "主色调 / 背景 / 文字色 / 强调渐变 / 圆角 / 字体 / 深色模式 / 布局。" +
      "提取结果写入 designTokens（强约束注入块），后续代码生成将严格复刻该 UI 风格。" +
      "用于「照着这张图/这个网站做个一样风格的…」等复刻指令。",
    args: {
      imagePath: { type: "string", description: "本地截图绝对路径（与 url 二选一）" },
      url: { type: "string", description: "参考网址 http(s)（与 imagePath 二选一）" },
    },
    available: true,
  },
  async (args, ctx) => {
    const imagePath =
      typeof args.imagePath === "string" && args.imagePath.trim() ? args.imagePath.trim() : undefined;
    const url = typeof args.url === "string" && args.url.trim() ? args.url.trim() : undefined;
    ctx.onProgress?.("🎨 UI Cloner：正在提取界面设计语言…");
    // 前端兜底超时：后端有 12s 超时，但 invoke 层仍可能长期等待 → 这里 10s 截断，
    // 失败进 error 状态（EXEC_FAILED + 可读提示），绝不无限挂起。
    const r = await withTimeout(
      api.analyzeUiStyle(imagePath ?? null, url ?? null),
      10_000,
      "🎨 UI Cloner 超时（>10s）：网页抓取失败或无法访问，请确认网址可访问后重试（或改用本地截图）",
    );
    if (!r.ok || !r.tokens) {
      throw Object.assign(new Error(r.message || "UI 风格提取失败"), {
        code: "EXEC_FAILED",
        outcome: r,
      });
    }
    // 写入 designTokens：后续生成自动携带「UI 设计规范 · 强制」注入块
    setCloneTokens(r.tokens, r.source);
    ctx.onProgress?.(`🎨 UI Cloner：已提取设计令牌（${r.tokens.summary}）`);
    return r;
  },
);

// ---------- 对外 API ----------

export function listTools(): ToolSpec[] {
  return [...registry.values()].map((t) => t.spec);
}

/** 最近一次工具目录裁决报告（同名去重 + 关注点 owner；供诊断/devmode 展示）。 */
let lastCatalogReport: Adjudication | null = null;

/**
 * 工具目录裁决：对当前注册表（内建来源）跑「同名去重 + 关注点 owner」。
 * 内建工具名唯一、关注点各自独立，故不丢任何合法工具；报告主要供诊断
 * （后续插件/MCP 工具并入时，用同一裁决函数按优先级防覆盖、记冲突）。
 */
export function toolCatalogReport(): Adjudication | null {
  if (!lastCatalogReport) {
    lastCatalogReport = adjudicateCatalog(
      listTools().map((t) => tagTool({ name: t.name, source: "builtin" })),
    );
  }
  return lastCatalogReport;
}

export function getTool(name: string): ToolSpec | null {
  return registry.get(name)?.spec ?? null;
}

/** OpenAI function calling 的工具 schema（只暴露已接入的工具） */
export interface ModelToolSchema {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, { type: string; description: string; items?: { type: string } }>;
      required: string[];
    };
  };
}

/** 单个工具转 OpenAI function schema（load_tool 展开时复用同一实现） */
function toModelSchema(t: ToolSpec): ModelToolSchema {
  const properties: Record<string, { type: string; description: string; items?: { type: string } }> = {};
  const required: string[] = [];
  for (const [key, spec] of Object.entries(t.args)) {
    if (spec.type === "array") {
      properties[key] = {
        type: "array",
        description: spec.description,
        items: { type: "string" },
      };
    } else {
      properties[key] = { type: spec.type, description: spec.description };
    }
    if (spec.required) required.push(key);
  }
  return {
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: { type: "object", properties, required },
    },
  };
}

/**
 * 把工具注册表转成模型可调用的 schema；不可用工具（未注入回调的 ask_user / 开关未开的源码自举）不下发。
 *
 * 渐进式披露：默认只下发 core 工具 + 本次会话已 load_tool 展开的 on-demand 工具。
 * `disclosed` 为 undefined 时退化为「全量下发」，保证老调用方行为不变。
 */
/**
 * 角色工具过滤时始终保留的基础工具：模型循环的基础设施（不是任何角色的"执行"工具）。
 * 角色白名单（toolsForRole）只列"该角色该干什么"，元工具（load_tool 展开 / finish 收尾 /
 * ask_user 提问 / 项目与类型查询）所有角色都要用，裁剪时一并保留。
 */
const ROLE_ALWAYS_TOOLS = new Set([
  "load_tool", "finish", "ask_user", "help",
  "load_project", "validate_project", "scan_tech", "list_build_types",
]);

/**
 * 给模型下发的工具 schema。
 * `disclosed` 为 undefined 时退化为「全量下发」，保证老调用方行为不变。
 * `role`（L6 角色化）非空时按角色白名单裁剪：只下发【角色工具 + 元工具 + 已披露 on-demand】，
 * 防止研究员角色去调 write_file/compile、操作手角色去写代码——角色该干什么由白名单约束。
 */
export function toolSchemasForModel(opts?: {
  disclosed?: ReadonlySet<string>;
  role?: AgentRole;
  allowedTools?: ReadonlySet<string>;
}): ModelToolSchema[] {
  const disclosed = opts?.disclosed;
  const allowedTools = opts?.allowedTools;
  const roleWhitelist = opts?.role ? new Set(toolsForRole(opts.role)) : null;
  // 同名去重：内建工具名唯一 → 今日恒为全集；异源工具并入时由同一裁决按优先级防覆盖。
  const catalogKept = toolCatalogReport()?.kept;
  return listTools()
    .filter((t) => isToolAvailable(t))
    .filter((t) => !catalogKept || catalogKept.has(t.name))
    .filter((t) => !disclosed || t.tier !== "on-demand" || disclosed.has(t.name))
    .filter((t) => !roleWhitelist || roleWhitelist.has(t.name) || ROLE_ALWAYS_TOOLS.has(t.name))
    .filter((t) => !allowedTools || allowedTools.has(t.name))
    .map(toModelSchema);
}

/**
 * on-demand 工具的「一行摘要」清单：拼进系统提示词，
 * 让模型知道有哪些能力可按需展开，但不为它们付完整 schema 的 Token。
 */
export function onDemandToolSummaries(
  exclude?: ReadonlySet<string>,
  allowedTools?: ReadonlySet<string>,
): string {
  const lines = listTools()
    .filter((t) => t.tier === "on-demand" && isToolAvailable(t) && !exclude?.has(t.name))
    .filter((t) => !allowedTools || allowedTools.has(t.name))
    .map((t) => `- ${t.name}：${t.description.split(/[。；;]/)[0]}`);
  return lines.length ? lines.join("\n") : "";
}

// ---------- 权限审批 gate ----------

/** Tool 风险分级：用于开发者模式 runPermission gate 判断是否弹黄卡 */
const LOW_RISK_TOOLS = new Set([
  "read_file", "grep", "list_dir", "search_files", "syntax_check",
  "probe_command", // 只读探针：白名单命令 + 不走 shell，无写盘能力
  "open_project", // 只切换项目根，不读写任何文件
  "list_build_types", "ask_user", "load_tool", "help", "finish",
  "load_project", "scan_tech", "validate_project", "list_dir_tree",
  "desktop_snapshot", "desktop_find", // V8.3 眼：只读，无需审批
  "wait_for_window", // V8.6 等窗口：只读轮询
  "desktop_look", // V8.6 看图：只读截图 + 视觉模型，不点击不输入
  "desktop_pointer", // V8.5 坐标查询：只读
  "book_extract", // 书籍抽取：只读源文件 + 写受控输出目录
  "write_text", // 知识文件写入：受项目根约束
  "external_tools_probe", // 只读探测
  "everything_search", // 只读搜索
  "read_skill", // V8.5.1 只读技能资料：白名单 + 包内相对路径
  "tailscale_status", // 只读状态
  "test_run", // 结构化测试运行器：按需披露
  "git_status", // 只读：Git 状态
  "git_diff", // 只读：文件差异
  "git_log", // 只读：提交历史
  "git_stage", // 只改索引不动工作区，可 git_unstage 撤销
  "git_unstage", // 撤销暂存，不碰文件内容
  "web_search", // 联网搜索：只读，结果仅回灌给模型
  "exe_plugin_list", // 只读：列出已接入 exe 插件（拖 .exe/.lnk 注册），运行走 open_app
  "convene_roundtable", // 圆桌会议：纯讨论，不写盘不执行命令（只追加讨论日志）
]);
const HIGH_RISK_TOOLS = new Set([
  "shell_exec", "delete_system", "apply_self_patch", "force_extract_web",
  "dsh_market_search", "scavenge_skill",
  "desktop_act", // V8.3 手：真实操作窗口，必须过安全门
  "desktop_input", // V8.5 手：真实物理键鼠，必须过安全门
  "delete_entry", // L7 红线：真实删除文件/目录，后端还有一次性审批 + 频次熔断
  "batch_tool", // V9.5 批量写盘：仅在 apply:true 时按 high 处理（dry-run 只读，见 checkPermissionGate）
  "git_commit", // 写入提交历史，必须过黄卡确认
  "video_tool_run", // C 档：后台 spawn 外部视频 CLI（pyVideoTrans/rea-video），高危，必须过黄卡
]);

/** 返回指定 Tool 的风险级别（medium = 默认有副作用但不危险） */
export function riskOfTool(name: string): "low" | "medium" | "high" {
  if (LOW_RISK_TOOLS.has(name)) return "low";
  if (HIGH_RISK_TOOLS.has(name)) return "high";
  return "medium";
}

/** 权限 gate：根据开发者模式 runPermission 决定是否弹黄卡（导出供单测） */
export async function checkPermissionGate(
  toolName: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  requiresSeam = false,
): Promise<{ allowed: boolean; deniedReason?: string }> {
  // 测试环境 / 无 Pinia 实例时按 auto 兜底（不阻塞开发）
  let level: "manual" | "auto" | "full" = "auto";
  try {
    const dev = useDevmodeStore();
    level = dev.runPermission;
  } catch {
    /* 无 Pinia 实例 → auto 兜底 */
  }
  // batch_tool 默认 dry-run（只读预览）→ 按 low 放行；只有 apply:true 才回到 high（弹黄卡确认）。
  // 否则「先预览再应用」会被黄卡打断两次，用户会觉得批量工具点了没反应。
  const risk =
    toolName === "batch_tool" && (args as Record<string, unknown> | undefined)?.apply !== true
      ? "low"
      : riskOfTool(toolName);

  // full = 完全访问，所有 tool 直接放行
  if (level === "full") return { allowed: true };

  // low 风险（只读工具）永不弹黄卡，无论什么级别都放行
  if (risk === "low") return { allowed: true };
  // V8.3 pre-agreed seams：生成「改动接缝」摘要，供黄卡展示「将在哪动手」。
  const { needsSeamConfirm, extractSeam, seamConfirmPrompt } = await import("../utils/seamGate");
  const seamApplied = needsSeamConfirm(requiresSeam, level);
  const seamHint = requiresSeam ? seamConfirmPrompt(extractSeam(toolName, args)) : undefined;

  // auto = 自动审批，仅 high 风险弹黄卡；带 requiresSeam 的写类工具在 auto 下也提升为需确认
  // manual = 黄卡确认，medium + high 都弹黄卡
  const needsConfirm =
    level === "manual" || (level === "auto" && (risk === "high" || seamApplied));
  if (!needsConfirm) return { allowed: true };

  // V8.6 任务级授权：用户已确认过一次桌面动作 → 本次任务内直接放行有限步数
  // （20 步 / 3 分钟，只覆盖 desktop_act / desktop_input，不覆盖文件写删）。
  if (DESKTOP_ACTION_TOOLS.has(toolName) && consumeDesktopGrant().ok) {
    return { allowed: true };
  }

  // 需要弹黄卡：优先用 UI 层注入的 confirmToolRun 回调
  if (ctx.confirmToolRun) {
    try {
      const ok = await ctx.confirmToolRun(toolName, args, risk, seamHint);
      if (ok) {
        // 用户明确同意一次桌面动作 → 发放任务级授权，后续步骤不再逐条打断
        if (DESKTOP_ACTION_TOOLS.has(toolName)) grantDesktopTask();
        return { allowed: true };
      }
      return {
        allowed: false,
        deniedReason: `黄卡被用户拒绝：${toolName}（${risk === "high" ? "高危" : "中危"}操作）`,
      };
    } catch (e) {
      return {
        allowed: false,
        deniedReason: `权限确认异常：${toolName} → ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }

  // 未注入 confirmToolRun 时的兜底：
  // manual = 默认拒绝（安全兜底）；auto = 默认放行（不阻塞开发）
  if (level === "manual") {
    return {
      allowed: false,
      deniedReason: `manual 模式下需要 UI 层注入 confirmToolRun 回调才能执行 ${toolName}`,
    };
  }
  return { allowed: true };
}

/** 统一执行入口：参数 / 可用性 / 异常都收敛成 ToolResult，绝不向调用方抛错 */
// ---------------------------------------------------------------------------
// 门禁① ponytail 反冗余 + 门禁② @Security 出包前扫描
// ---------------------------------------------------------------------------
// 会话级写盘台账：只记「本次任务写过哪些文件、一共多少行」，供两处门禁共用。
// 进程内单例即可 —— 每个任务由 Agent Loop 在同一页面内跑完，不需要跨会话持久化。
const writeLedger = {
  /** 相对路径 → 最近一次落盘的行数 */
  files: new Map<string, number>(),
  /** 累计新增行数 */
  totalLines: 0,
};

/** 记一次写盘（write_file 的 code / apply_patch 的目标路径），返回冗余门禁结论 */
function trackWrite(call: ToolCall, args: Record<string, unknown>) {
  const path = String(args.path ?? args.file ?? "").trim();
  if (!path) return null;
  const code = String(args.code ?? "");
  const lines = code ? code.split(/\r?\n/).length : 0;
  const isNew = !writeLedger.files.has(path);
  writeLedger.files.set(path, lines || writeLedger.files.get(path) || 0);
  writeLedger.totalLines += lines;

  const biggest = Array.from(writeLedger.files.entries()).sort((a, b) => b[1] - a[1])[0];
  return auditRedundancy({
    newFiles: isNew ? 1 : 0,
    changedFiles: writeLedger.files.size,
    totalNewLines: writeLedger.totalLines,
    biggestFileName: biggest?.[0],
    biggestFileLines: biggest?.[1],
  });
}

/**
 * 出包前安全扫描（@Security 角色职责）：把本次任务写过的源码重新读盘，
 * 走「攻击者主张 → 防守者反证 → 仲裁」三关，只有 critical 且 confirmed 才拦截编译。
 */
async function guardBeforePackage(
  ctx: ToolContext,
): Promise<{ blocked: boolean; detail: string; scanned: number }> {
  const root = ctx.root;
  const paths = Array.from(writeLedger.files.keys()).slice(-30);
  if (!root || !paths.length) {
    return { blocked: false, detail: "本次任务尚无写盘记录，跳过出包扫描", scanned: 0 };
  }
  try {
    const bundle = await api.readProjectFiles(root, paths);
    const files = bundle.files.map((f) => ({ path: f.path, code: f.code }));
    const result = scanSources(files);
    return {
      blocked: result.blocked,
      detail: formatScanReport(result),
      scanned: result.scannedFiles,
    };
  } catch (e) {
    // 扫描本身失败不阻断编译（不能因为门禁自身故障把用户卡死），但要留痕
    return { blocked: false, detail: `安全扫描未能完成（${errMsg(e)}），本轮按未扫描放行`, scanned: 0 };
  }
}

/** V9.0 P0 · 删除意图判定（与后端 `orchestrator::is_delete_intent` 同口径） */
export function isDeleteIntent(requirement: string): boolean {
  const r = (requirement || "").toLowerCase();
  const verbs = ["删除", "删掉", "删了", "删去", "移除", "清空", "清理掉", "delete", "remove file", "rm "];
  const objs = [
    "文件", "目录", "文件夹", "file", "folder", "dir", ".md", ".html", ".htm", ".txt",
    ".csv", ".json", ".log", ".png", ".jpg", ".jpeg", ".exe", ".rs", ".ts", ".vue", ".cpp", ".py",
  ];
  return verbs.some((v) => r.includes(v)) && objs.some((o) => r.includes(o));
}

/** V9.0 P0 · 删除意图下必须拒绝的「写盘 / 搬移 / 改名」类工具（只放行 delete_entry） */
const DELETE_INTENT_FORBID_TOOLS = new Set([
  "write_file", "write_text", "apply_patch", "patch_file",
  "edit_file", "create_file", "move_file", "rename_file", "copy_file",
]);

export async function executeTool(
  call: ToolCall,
  ctx: ToolContext = {},
): Promise<ToolResult> {
  const started = Date.now();
  const tool = registry.get(call?.name);
  const done = (patch: Omit<ToolResult, "tool" | "elapsedMs">): ToolResult => ({
    tool: call?.name ?? "",
    elapsedMs: Date.now() - started,
    ...patch,
  });
  if (!tool) {
    return done({
      ok: false,
      error: { code: "TOOL_NOT_FOUND", message: `未知工具：${call?.name ?? "(空)"}` },
    });
  }
  if (!isToolAvailable(tool.spec)) {
    return done({
      ok: false,
      error: { code: "TOOL_UNAVAILABLE", message: `${tool.spec.name} 尚未接入` },
    });
  }
  // 步骤级最小授权是执行边界，不只是提示词或 schema 过滤：即使模型伪造 tool_call，
  // 也不能越过本步白名单写盘、切项目、安装插件或操作桌面。
  if (ctx.allowedTools && !ctx.allowedTools.has(call.name)) {
    return done({
      ok: false,
      error: {
        code: "TOOL_DENIED",
        message: `当前步骤未授权 ${call.name}；只允许：${Array.from(ctx.allowedTools).join("、")}`,
      },
    });
  }
  if (ctx.rootLocked && call.name === "open_project") {
    return done({
      ok: false,
      error: { code: "TOOL_DENIED", message: "当前分析目标根目录已锁定，禁止 open_project 切换项目" },
    });
  }
  // V9.0 P0 意图守卫：删除需求只允许 delete_entry（人工审批 + 隔离区），
  // 绝不允许用 write/覆盖/移动/改名「糊弄」用户——覆盖等于变相删除，搬移等于藏文件。
  if (
    ctx.requirement &&
    isDeleteIntent(ctx.requirement) &&
    DELETE_INTENT_FORBID_TOOLS.has(call.name)
  ) {
    return done({
      ok: false,
      error: {
        code: "DELETE_INTENT_FORBID_WRITE",
        message:
          `本需求是删除文件/目录，禁止 ${call.name} 写盘/搬移/改名（会覆盖原文件或用搬移藏起来糊弄用户）；` +
          "请只用 delete_entry：先 confirm:false 拿预览核对，再 confirm:true 走人工审批，目标会先进 .wte-quarantine 隔离区，始终可找回。",
      },
    });
  }
  // 两层调用守卫（user-invoked 编排层不可互调 / 循环检测）。
  // 缺省 callerLayer=model → 行为与旧版一致，不阻塞任何既有工具调用。
  if (ctx.callerLayer === "user") {
    const { assertInvocation } = await import("../utils/skillInvocationGuard");
    const verdict = assertInvocation(call?.name ?? "", {
      from: "user",
      fromName: ctx.callerName,
      stack: ctx.invocationStack,
    });
    if (!verdict.allowed) {
      return done({
        ok: false,
        error: { code: "TOOL_DENIED", message: verdict.reason ?? "编排层调用被守卫拦截" },
      });
    }
  }
  // 权限审批 gate：developer mode runPermission 拦截（黄卡）+ pre-agreed seams 前置确认
  const gate = await checkPermissionGate(
    call?.name ?? "",
    call.args ?? {},
    ctx,
    tool.spec.requiresSeam === true,
  );
  if (!gate.allowed) {
    return done({
      ok: false,
      error: {
        code: "TOOL_DENIED",
        message: gate.deniedReason ?? `${call?.name} 被权限 gate 拦截`,
      },
    });
  }
  try {
    const data = await tool.run(call.args ?? {}, ctx);
    // 门禁①：写盘后做 ponytail 反冗余预警（只在越过阈值时追加字段，不改工具成功语义、不阻断）
    const gate =
      call.name === "write_file" || call.name === "apply_patch"
        ? trackWrite(call, (call.args ?? {}) as Record<string, unknown>)
        : null;
    if (gate && gate.level !== "ok" && data && typeof data === "object" && !Array.isArray(data)) {
      return done({ ok: true, data: { ...(data as Record<string, unknown>), redundancyGate: gate } });
    }
    return done({ ok: true, data });
  } catch (e) {
    const raw = (e as { code?: string; context?: ToolErrorContext } | null)?.code;
    const valid: ToolErrorCode[] = [
      "TOOL_NOT_FOUND",
      "TOOL_UNAVAILABLE",
      "BAD_ARGS",
      "EXEC_FAILED",
      "NO_SOURCE_CODE",
      "COMPILE_ERROR",
      "PATCH_MISMATCH",
      "TOOL_DENIED",
      "STALE_REF", // V8.3 眼手：ref 过期，模型须重新 desktop_snapshot
      "UIA_FALLBACK_EXHAUSTED", // P1-6 眼手三级兜底全失败，须改看图 + 坐标点击
      "STALE_WRITE", // 并发写保护：手上版本已过期，模型须重新 read_file 再改
    ];
    const code = valid.includes(raw as ToolErrorCode) ? (raw as ToolErrorCode) : "EXEC_FAILED";
    // 保留结构化上下文（文件 / 行号 / 修复建议）：这是模型「定点修复」的唯一依据
    const context = (e as { context?: ToolErrorContext } | null)?.context;
    return done({
      ok: false,
      error: { code, message: errMsg(e), ...(context ? { context } : {}) },
    });
  }
}
