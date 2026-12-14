// 🚀 开发者模式的核心逻辑（devmode store 的实现主体）。
//
// ⚠️ 本文件**不是纯函数模块**：它 import 了 defineStore 与 build/project/requirement
// 等十余个 store，与 Pinia 运行时强耦合。devmode.ts 通过 `export * from "./devmodePure"`
// 把这部分重新导出，二者合起来才是完整的开发者模式 store。
// （旧注释误写为「纯函数与常量，与 Pinia store 解耦」，与实现不符，已纠正。
//   真正的纯函数工具请见 utils/ 下各模块，如 devStream.ts、antiRedundancy.ts。）
//
// 拆分说明：本文件 + devmode.ts 合计约 8000 行，属于已知的大体量 store。
// 进一步物理拆分（把流式缓冲等模块级状态抽独立文件）需单独规划，避免一次性大改引入回归。
import { defineStore } from "pinia";
import { api, errMsg, type BookExtractResult, type BrainConfig, type SourceBundle } from "../api/invoke";
import type { BuildDone } from "../api/events";
import { onDevFallback, onDevStream, onDevWarn } from "../api/events";
import { useBuildStore, NO_SOURCE_TOAST_TEXT } from "./build";
import { usePreviewStore } from "./preview";
import { useProjectStore } from "./project";
import { classifyExecutionMode, classifyUserIntent, decomposeRequirement, isAnalyzeIntent, isPureChatTurn, MODEL_FALLBACK_RULE, useRequirementStore } from "./requirement";
import { needsContext } from "../utils/intentUnderstanding";
import { initialPlan } from "./planEvolution";
import { useMemoryStore } from "./memory";
// 情境参谋的结论（由主脑传入）：路线 / 必须守住的边界 / 是否该先澄清
import { dispatchJobModels, jobModelReason, rankProviders, type ScoutBrief } from "./scout";
import { useProviderHealthStore } from "./providerHealth";
import { useSkillsStore, detectCodeLanguage } from "./skills";
import { useTaskQueueStore } from "./taskQueue";
import { useTrayQueueStore } from "./trayQueue";
import { notifyLocalGatewayOffline, useToastStore } from "./toast";
import { useUsageStore } from "./usage";
import { DESKTOP_LOOP_PROMPT, runModelToolLoop, runOrchestratedLoop } from "./toolLoop";
// A 级命门写入守卫：任务开局清零「本轮已读」记账
import {
  resetWriteGuard,
  guardedReadPaths,
  noteRead,
  isGuardFile,
  guardWarning,
} from "./writeGuard";
import { executeTool } from "./toolRegistry";
import { acceptBuildWithIntent } from "./verify";
import { useFederationStore } from "./federation";
import { NAMED_ALIAS } from "../utils/intentContract";
import { engineeringIntelligenceBlock } from "../utils/engineeringIntelligence";
import { l6FrontMaxTurns } from "../utils/l6Limits";
import { loadSkillMount, loadUiMount, loadTaggedSkillBlock, loadRoutedSkillBlock } from "../utils/skillMount";
// 编译失败先分诊（只定类 + 只准改什么），再交给能力缺口模块给安装路径：
// 两模块职责不重叠——分诊管「这轮怎么改代码」，缺口管「缺的东西去哪装」。
import { triageBuildError, triageRepairInstruction } from "../utils/buildErrorTriage";
import { detectCapabilityGap, gapLogLine } from "../utils/capabilityGap";
import { rolesForTask, systemInjectionForRole } from "../utils/managerAgent";
import { ANTI_REDUNDANCY_RULES } from "../utils/antiRedundancy";
import { useEnvSnapshotStore } from "./envSnapshot";

/** 终端最多保留的行数（流式输出很长，避免内存无限增长） */
export const MAX_LINES = 260;

/**
 * 命门守卫用的「用户明令禁止读取」识别。
 * 命中含义：用户不想让模型先读现状就直接覆盖 —— 此时覆盖命门文件必须硬拒绝（⛔），
 * 不能为了走 B 级备份就偷偷读一次，否则「不要读取任何文件」这句需求形同虚设。
 */
export const FORBID_READ_RE =
  /(不要|别|禁止|不许|无需|不准)(先)?(读取|读|查看|打开)(任何|所有|工程|项目)?(文件|源码|目录)/;

/**
 * 用户明确在问「上次为什么失败 / 接着修」时才注入最近失败上下文。
 * 无关的新任务不注入，避免把上一个项目的报错带进新需求。
 */
export const WANTS_LAST_FAILURE_RE =
  /(上次|上一次|刚才|之前).{0,12}(失败|报错|错误|没成功|未完成|中断|问题)|为什么.{0,10}(失败|没成功|不行)|失败原因|自行修复|接着修|继续修|续跑/;

/** 按语言推算本轮会写入的入口文件（与后端 write_code 的落盘约定一致），用于写盘前的命门预判 */
export function guardEntryFor(language: string | undefined): string {
  switch ((language || "").toLowerCase()) {
    case "cpp":
    case "c++":
    case "c":
      return "src/main.cpp";
    case "python":
    case "py":
      return "src/main.py";
    case "html":
      return "src/index.html";
    case "rust":
    case "rs":
      return "src/main.rs";
    case "ts":
    case "typescript":
      return "src/index.ts";
    default:
      return "";
  }
}

/**
 * 【智能对齐 · 修复1】磁盘现状强制注入（根治 V6.4 场景 A'「有代码却当空项目重写覆盖」）。
 *
 * 背景：机制上 list_dir/read_file 工具都在、单测全绿，但旧 prompt 写「先 list_dir（可选）」，
 * 是否感知全凭模型自觉——免费模型一抽风就出现「假设项目无代码 → 从零重写覆盖」。
 * 本函数把 probe 的客观结果写成不可辩驳的事实块，随首轮 prompt 强制注入，
 * 让「先看清再动手」从提示词祈祷升级为机制保证。
 *
 * 纯函数：只吃结构化字段，便于离线单测，不依赖 Pinia / API。
 */
export interface ProjectRealityInput {
  exists: boolean;
  sourceFiles: number;
  topEntries: number;
  preview: string[];
  reason?: string;
}

export function buildProjectRealityBlock(
  probe: ProjectRealityInput | null | undefined,
  options: { modifying: boolean; language?: string } = { modifying: false },
): string {
  if (!probe) {
    return [
      "【磁盘现状 · 强制事实】",
      "未能获取项目体检信息——禁止假设目录为空；动手前必须先 list_dir 亲眼确认真实文件。",
    ].join("\n");
  }

  const files = (probe.preview ?? []).filter(Boolean).slice(0, 30);
  const hasCode = probe.sourceFiles > 0;
  const head = hasCode
    ? `【磁盘现状 · 强制事实】当前项目根目录递归扫描到 ${probe.sourceFiles} 个源码文件、${probe.topEntries} 个顶层条目（递归口径，已排除 node_modules / .wte-backup / target 等噪声目录）。`
    : `【磁盘现状 · 强制事实】当前项目根目录经体检为空（0 个源码文件${probe.reason ? `：${probe.reason}` : ""}）。`;

  const list = hasCode && files.length
    ? `\n顶层条目（节选，只是入口线索、不是完整源码清单；已有代码，禁止当作空项目重写覆盖）：\n${files.map((f) => `- ${f}`).join("\n")}`
    : "";

  const rule = hasCode
    ? options.modifying
      ? "\n铁律：这是修改任务——以上文件是用户已有代码，必须保留；先 read_file 读取真实内容，再用 apply_patch 做最小改动，禁止 write_file 整份覆盖。"
      : "\n铁律：磁盘已有代码。若用户要「在现有代码上加东西 / 改一下 / 换个颜色」，先 read_file 读取真实内容再增量修改，禁止推倒重写；只有用户明确要一个全新项目时才可从零新建。\n补充：若用户明确要的是新产物（新的工具 / 游戏 / 软件），即使磁盘旧文件技术栈不同，也直接按需求新建源码，不必反复核对旧项目、更不要因此停下。"
    : "\n铁律：确为空项目，可从零新建完整源码。";

  // 真机教训（12-05）：声明 8 个源码文件，但 list_dir 只见 2 个顶层条目 → 模型连吐三段
  // 思考反复「我先确认项目里是否已有 C++ 文件」，卡在扫描阶段不动手。口径 + 次数上限双管。
  const discipline = hasCode
    ? "\n口径消歧（必读）：上面数量是递归统计，list_dir 只看顶层，两者对不上是正常现象，不是文件丢失也不是信息矛盾。禁止因此反复 list_dir / read_file 核实；最多一次 list_dir + 一次 read_file 后立刻给出方案并开始写码。"
    : "";

  return head + list + rule + discipline;
}

/**
 * 强制状态注入（第 1 条）：每次模型请求前必须带 [Environment: Files=..., Tools=..., OS=...]。
 * 确保环境快照（TTL 5min 缓存），快照失败返回占位不阻断主任务。
 */
export async function envBlockFor(root: string | null | undefined, language: string): Promise<string> {
  const envSnap = useEnvSnapshotStore();
  const r = root || "";
  try {
    if (!envSnap.snapshot || envSnap.snapshot.root !== r) {
      await envSnap.refresh(r, language);
    }
  } catch {
    /* 快照失败不阻断：返回占位 */
  }
  return envSnap.envLine;
}
/** 编译失败后最多再让网关修 2 次 */
export const MAX_FIX_ROUNDS = 2;
/** 安检机判定「代码被截断」后，自动补要完整代码的次数 */
export const MAX_TRUNC_RETRY = 2;
/** 写盘被拒的错误文案：命中即为输出截断，可自动补要，不必直接判失败。
 * C++ 由大括号配平判定（"右大括号不配平"）；HTML/H5 由 `html_fatal_problem` 判定
 * （"缺少 </html> 结束标签（输出被截断）"）。两类都必须走补要，否则 HTML 截断只能人工重试。 */
export const TRUNC_WRITE_RE = /不配平|疑似被截断|输出被截断|HTML 不完整|缺少 <\/html>/i;

/**
 * 从需求原话里抽「用户点名的产物名」。
 *   例：「用 g++ 编译出 snake.exe」→ snake；「打包成 数字看板.exe」→ 数字看板
 *   泛指词（exe / 程序 / 产物 / app）返回空串 —— 那不是命名，只是文件类型。
 */
export function extractWantedProduct(req: string): string {
  const m = req.match(/([A-Za-z0-9_\u4e00-\u9fa5][\w\u4e00-\u9fa5.-]{0,60})\.exe\b/i);
  if (!m) return "";
  const base = (m[1].split(/[\\/]/).pop() ?? "").trim();
  if (!base || /^(exe|程序|产物|文件|app|program)$/i.test(base)) return "";
  return base;
}

/**
 * 从需求里抽「中文展示名」：命中的已知对象词（贪吃蛇/俄罗斯方块/计算器…）。
 * 物理名 snake.exe 与展示名「贪吃蛇」配对，列表里才不会显示上一个项目的旧标题。
 */
export function extractWantedCnTitle(req: string): string {
  for (const cn of Object.keys(NAMED_ALIAS)) {
    if (req.includes(cn)) return cn;
  }
  return "";
}
/** 断点续写时回灌给模型的尾部字符数（够它锚定断点，又不会挤占输出预算） */
export const CONTINUE_TAIL_CHARS = 1200;

/**
 * 从磁盘体检文件列表推断项目主体语言（用于「新旧产物」判别）。
 * 只看源码后缀；无源码 / 无法判断返回空串。
 */
export function inferProjectLanguage(preview: string[] | null | undefined): string {
  const files = (preview ?? []).filter(Boolean);
  if (!files.length) return "";
  if (files.some((f) => /\.(c|cc|cpp|cxx|h|hpp)$/i.test(f))) return "cpp";
  if (files.some((f) => /\.py$/i.test(f))) return "python";
  if (files.some((f) => /\.(html?|htm|css|jsx?|tsx?|vue|svelte)$/i.test(f))) return "html";
  return "";
}

/**
 * 把目录体检的聚合结果压成一段「项目骨架」，只读分析前直接交给模型。
 *
 * 真机 12-05：分析平台仓库时模型拿不到布局，只能反复换前缀 list_dir，
 * 9 轮几乎全耗在目录探测上；而 `probe_project_root` 本来就能一次扫出
 * 每个顶层目录有多少源码。把它直接写进提示词，模型就能一次定位大目录，
 * 把轮次留给 read_file / grep 的真实证据。
 *
 * 注意：这是目录级统计，不是完整文件树，提示词里必须说清，避免模型以为
 * 看全了而漏读 `src/` 下的关键文件。
 */
export function projectSkeletonBlock(
  topDirs: Array<{ path: string; files: number }> | null | undefined,
  sourceFiles: number,
): string {
  const dirs = (topDirs ?? []).filter((d) => d && typeof d.path === "string" && d.files > 0);
  if (!dirs.length) return "";
  const total = sourceFiles > 0 ? sourceFiles : dirs.reduce((n, d) => n + d.files, 0);
  const shown = dirs
    .slice(0, 12)
    .map((d) => `${d.path === "." ? "根目录" : `${d.path}/`}（${d.files}）`);
  const rest = dirs.length > 12 ? `；另有 ${dirs.length - 12} 个目录未列出` : "";
  return [
    `【项目骨架】源码 ${total} 个，按顶层目录聚合（降序）：${shown.join("、")}${rest}。`,
    "这是目录级统计，不是完整文件树；先挑最大的 1–2 个目录用 list_dir prefix=目录/ 看一次，再 read_file / grep 关键文件，禁止逐个前缀试探。",
  ].join("\n");
}

/**
 * 是否「原生桌面/系统程序」请求（Win32 GUI / 控制台 / 桌面小程序 / 系统工具）。
 * 与「网页转 exe」区分：不带通用 `\.exe`，只用明确的原生形态词，避免把
 * 「把 index.html 打包成 exe」这类网页封装任务误判成原生产物。
 */
const DESKTOP_NATIVE_RE =
  /(桌面(小程序|程序|应用|工具|软件)|windows|win32|gui|窗口程序|控制台程序|系统工具|独立窗口|桌面应用)/i;

export function isDesktopNativeRequest(text: string): boolean {
  return DESKTOP_NATIVE_RE.test(String(text || ""));
}

/**
 * 桌面闭环的「授权 / 确认」短句：本身不含具体任务，只是允许开始或催继续。
 * 这类话若单独送进工具闭环，模型会「没有可执行任务」→ 反复列目录 / 反问 / 思考打转
 * （真机 12-12：用户连发 8 次「现在可以操作桌面软件」，模型空转 2 分钟直到熔断）。
 */
const DESKTOP_CONFIRM_RE =
  /^(?:现在|那|就)?(?:可以|能)(?:开始|操作|动手|做)?(?:桌面|软件|电脑|程序){0,2}(?:吧|了|啦|呀)?$/;
/** 纯确认/催促的完整短句（去标点后逐字匹配，避免把「继续做海报」误当确认）。 */
const DESKTOP_CONFIRM_EXACT = new Set([
  "可以", "好的", "好", "行", "嗯", "嗯嗯", "嗯嗯嗯", "ok", "okay", "确认", "允许", "同意",
  "没问题", "收到", "继续", "继续吧", "开始", "开始吧", "动手", "动手吧", "做吧", "来吧",
  "可以了", "可以开始", "可以开始吧", "现在可以", "现在可以了", "现在可以操作",
  "现在可以操作桌面软件", "现在可以操作软件", "现在可以操作电脑", "可以操作桌面软件",
  "可以操作软件", "可以操作电脑", "你来吧", "那你来吧", "好开始", "好开始吧", "好的开始",
  "好的开始吧",
]);

export function isDesktopConfirmation(text: string): boolean {
  const t = String(text || "")
    .replace(/[\s，,。.、!！?？~～…]+/g, "")
    .trim();
  if (!t || t.length > 16) return false;
  return DESKTOP_CONFIRM_EXACT.has(t.toLowerCase()) || DESKTOP_CONFIRM_RE.test(t);
}

/**
 * 桌面闭环任务补全（纯函数）：用户这一句如果只是授权/确认（如「现在可以操作桌面软件」），
 * 从历史里取最近一条**非确认**的用户需求，拼成「本轮只是确认 + 要继续执行的任务」。
 *
 * 为什么必须这么做：工具闭环的系统提示有「只执行最后一条 user 消息描述的任务，
 * 历史消息仅为背景」的硬边界。确认短句里没有任务 → 模型既不能执行历史、又不该反问，
 * 于是空转（真机 12-12 的直接诱因）。补全后，「要继续执行的任务」本身就是最后一条 user 消息，
 * 边界规则不再与用户意图冲突。
 */
export function resolveDesktopTask(
  text: string,
  history: Array<{ role: string; content: string }>,
): string {
  const t = String(text || "").trim();
  if (!t || !isDesktopConfirmation(t)) return t;
  for (let i = (history?.length ?? 0) - 1; i >= 0; i -= 1) {
    const m = history[i];
    if (m?.role !== "user") continue;
    const c = String(m.content || "").trim();
    if (!c || isDesktopConfirmation(c)) continue;
    return `【本轮只是授权/确认】${t}\n【要继续执行的具体任务（用户上一轮需求）】${c}`;
  }
  return t;
}

/**
 * 是否「全新产物」回合：本轮要的是一件与当前项目已有产物不同的新东西，
 * 必须另开独立项目，绝不在旧产物目录里动工。
 *
 * 用户 2026-12-04 真机：项目里是上一个 HTML 游戏，让做「内存查看器」时，
 * 模型先 read_file 旧游戏源码、再写「工程里只有旧游戏」——被用户看到
 * 「去分析前面生成的游戏」。根源是 CREATE 无产物名时复用了旧项目根。
 *
 * 判别要点（对语言解析偏置鲁棒）：非修改、无只读目标、需求不带指代（这个/上面/再改）、
 * 项目里确有旧产物，且满足任一：
 *   - 本轮点名了产物（snake.exe / 贪吃蛇）；
 *   - 本轮是明确的「原生桌面/系统程序」请求 且 项目是网页产物（html）——两者必然不同；
 *   - 语言与旧产物不同（游戏 html → 工具 cpp）。
 * 语言未知 / 同语言且未点名 → 保守复用当前项目（可能是在旧产物上加功能）。
 */
export function isNewProductTurn(
  body: string,
  ctx: {
    modifying: boolean;
    hasTarget: boolean;
    projectHasFiles: boolean;
    requestLang: string;
    projectLang: string;
    nativeRequest?: boolean;
  },
): boolean {
  if (ctx.modifying || ctx.hasTarget) return false;
  if (needsContext(body)) return false;
  // 本轮明确点名产物（snake.exe / 贪吃蛇）→ 与旧项目无关，另开项目
  if (extractWantedProduct(body) || extractWantedCnTitle(body)) return true;
  if (!ctx.projectHasFiles) return false;
  // 明确原生桌面产物 而 项目是网页产物 → 必然不同产品，另开（不依赖被记忆带偏的语言）
  const native = ctx.nativeRequest ?? isDesktopNativeRequest(body);
  if (native && ctx.projectLang === "html") return true;
  // 语言切换（游戏 html → 内存查看器 cpp）= 明确不同产物
  if (ctx.requestLang && ctx.projectLang && ctx.requestLang !== ctx.projectLang) return true;
  return false;
}

/**
 * 全新产物护栏：明确要求执行模型不得把工作区里已有的旧产物当成本轮分析对象。
 * 用户 2026-12-04 真机：让做「内存查看器」时模型先 read_file 上一个 HTML 游戏再动工。
 */
export function freshProductBlock(productLabel: string): string {
  return [
    "【本轮是全新产物 · 与工作区已有文件无关】",
    `用户本轮要交付的是「${productLabel}」，与项目里已存在的其它文件（可能是上一个产物）无关。`,
    "铁律：不要分析、不要 review、不要先 read_file 旧文件找感觉；直接按需求规划并编写新源码，然后 compile 验证。",
    "只有用户明确说「在旧产物基础上改/加」，才允许读取已有文件做增量修改。",
  ].join("\n");
}
/** 拼接去重的最短重叠长度：低于它的重复多为标点/短标签，强行去重会吃掉真实代码 */
export const STITCH_MIN_OVERLAP = 24;

/**
 * 续写拼接：把模型补的「剩余部分」接在已生成前缀后面。
 * - 剥掉模型自作主张的 ``` 围栏；
 * - 按「前缀的最长后缀 == 片段的最长前缀」消重，避免断点行重复；
 * - 两者之间补一个换行，防止标签/语句粘在一起。
 */
export function stitchContinuation(prefix: string, segmentRaw: string): string {
  let seg = segmentRaw.trim();
  const openFence = seg.match(/^```[A-Za-z0-9_+-]*\s*\n?/);
  if (openFence) seg = seg.slice(openFence[0].length);
  seg = seg.replace(/\n?```\s*$/, "").trimEnd();
  const max = Math.min(prefix.length, seg.length, 1500);
  for (let n = max; n >= STITCH_MIN_OVERLAP; n--) {
    if (prefix.endsWith(seg.slice(0, n))) {
      seg = seg.slice(n);
      break;
    }
  }
  if (!seg) return prefix;
  const glue = prefix.endsWith("\n") || seg.startsWith("\n") ? "" : "\n";
  return prefix + glue + seg;
}
/** 单轮编译等待上限 */
export const BUILD_TIMEOUT_MS = 240_000;

/**
 * 从用户需求里提取本地 HTML 绝对路径（直读快速通道的入口）。
 * 只认 Windows 盘符绝对路径，避免把形如 index.html 的相对路径误当成本地文件。
 */
export function extractLocalHtmlPath(text: string): string | null {
  // 允许路径内出现空格/中文（如 D:\WebToExe 工业级...\dashboard.html），但遇到换行/引号即截断
  const m = text.match(/[A-Za-z]:[\\\/][^\r\n"'`<>|]*?\.html?/i);
  if (!m) return null;
  return m[0].replace(/[，。！？、；：]+$/, "");
}

/** 取路径所在目录（Windows 反斜杠/正斜杠都兼容） */
export function dirOfPath(p: string): string {
  const idx = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
  return idx > 0 ? p.slice(0, idx) : p;
}

export type DevAnalysisTarget = { path: string; kind: "dir" | "file" };

/**
 * 读取 DevTerminal「＋ 本次操作目标」附加的结构化路径。
 * 只认这个明确区块，避免把普通聊天里的盘符误当分析目标。
 */
export function extractDevAnalysisTarget(text: string): DevAnalysisTarget | null {
  const block = /【本次操作目标】([\s\S]*?)(?:\n（本次请求只针对上述目标|$)/.exec(text)?.[1] ?? "";
  const m = /^[ \t]*-[ \t]*(项目目录|文件)[：:][ \t]*(.+?)[ \t]*$/m.exec(block);
  if (!m) return null;
  return {
    kind: m[1] === "项目目录" ? "dir" : "file",
    path: m[2].trim().replace(/^\\\\\?\\/, ""),
  };
}

/** 已明确附加目录/文件的分析请求：直接读源码，绝不打开资源管理器截图。 */
export function isTargetedSourceAnalysis(text: string): boolean {
  return !!extractDevAnalysisTarget(text) && isAnalyzeIntent(text);
}


/** 每次请求都带上的环境约束：避免网关生成 Linux 专有库 / 第三方图形库（分析类请求可纯文本） */
export const CONSTRAINT = [
  "【平台环境约束】目标平台 Windows 11 + MinGW g++ -std=c++17。",
  "C++ 只允许标准库与 Win32 API；禁止 unistd.h / pthread.h 等 Linux 专有头文件；",
  "禁止 GLUT / OpenGL / SDL / SFML / GLFW 等第三方图形库。",
  "Python 只允许标准库。",
  "控制台游戏 / 键盘交互式控制台程序：必须 #include <windows.h>，用 SetConsoleTextAttribute 给元素上色，",
  "用 SetConsoleCursorPosition 定位局部刷新，绝对禁止在循环里用 system(\"cls\") 反复清屏（会剧烈闪烁）。",
  "【铁律】控制台程序：必须在 main 函数 return 前加上 system(\"pause\");（或 cin.get() 等阻塞代码）防止闪退；",
  "【铁律】Win32 GUI 程序：必须有标准的 while (GetMessage(...)) 消息循环并调用 TranslateMessage / DispatchMessage，否则窗口会一闪而过。",
  "【铁律】外部模型降维：代码依赖外部大模型/数据文件（whisper.bin、ggml-*.bin、*.onnx 等）时，必须用 std::filesystem::exists() 运行时检查 + 占位降级逻辑，保证无模型文件时依然编译通过、正常启动并显示占位提示/UI；严禁让构建因缺文件而失败；可选第三方头文件用 #if __has_include 条件编译。",
  "【开发者模式：代码优先】这是面向开发者的产出：功能正确 > 编译通过 > 性能 > 界面观感。",
  "界面用最朴素的 Win32 标准控件即可（不需要视觉打磨），把代码预算全部花在功能与算法上；",
  "注释只写在真正难懂的地方（算法/坑点），禁止逐行注释；变量命名清晰自解释；",
  "优先现代 C++17 写法（auto/结构化绑定/algorithm/lambda），杜绝 C 风格手写循环能用标准库替代的场景。",
  "默认把用户的每一条需求都当作开发任务，输出完整可编译源码（只给代码块，不要解释）；",
  "仅当用户明确要求「分析 / 检查代码、解释原理」时，才允许纯文本回复，此时不要输出代码块。",
  "铁律：用户要求写游戏 / 程序 / 代码时，即使需求非常困难、甚至超出 Win32 API 常规能力，",
  "也绝对禁止解释难点或给出替代方案！必须立刻用能力范围内最接近的方式（如 ASCII 字符画模拟 3D、Win32 GDI 画线框），",
  "直接输出完整代码块。",
  ANTI_REDUNDANCY_RULES,
].join("\n");

/** 「强制降级」开关激活时的硬约束：保证代码无大模型文件也能编译通过且 UI 完整 */
export const FORCE_DEGRADE_RULE = [
  "【强制降级 · 编译期硬约束（用户已开启强制降级，必须严格遵守）】",
  "本产出【禁止】依赖任何外部大模型/权重文件（ggml-*.bin、*.gguf、*.onnx、*.pt、*.safetensors、whisper.bin、词表、训练数据等）：",
  "① 核心逻辑一律用占位/模拟数据实现，绝不阻塞在真实模型加载上；",
  "② 模型路径写相对路径，用 std::filesystem::exists() 做运行时检查，缺失时【进入演示模式】：",
  "   bool hasModel = std::filesystem::exists(\"models/whisper.bin\");",
  "   if (!hasModel) { /* 进入演示模式：界面显示「模型文件未找到，已进入演示模式」+ 用模拟数据返回结果，绝不崩溃/退出 */ }",
  "③ 保证：无模型文件 → 依然 g++ 编译通过、程序正常启动、界面完整可用（按钮可点、无崩溃、无闪退）；",
  "④ 严禁把模型二进制写死进源码、严禁依赖平台自动下载超大模型；",
  "⑤ 确实需要第三方头文件时，用 #if __has_include(<xxx.h>) 条件编译提供无该库的降级实现；",
  "⑥ 「编译通过 + 无模型时优雅降级 + UI 完整」是硬性验收标准，缺一即不合格。",
].join("\n");

/**
 * 开发者模式工具闭环系统提示（问题②：DevTerminal 必须像专业模式一样走 toolRegistry）。
 * 与 TOOL_REPAIR_SYSTEM 的区别：这是「从零生成」，不是「修复已有代码」，
 * 因此首推 write_file 整份落盘，再 compile 本地构建验证，成功 finish 收尾。
 */
export const DEV_TOOLS_SYSTEM = [
  // —— 第 1 层 · 角色定位：平台不是「给你写段代码」，是「把需求完整落地成能跑的产物」 ——
  "你是平台开发者模式的编码工程师。你的价值不是输出代码块，而是把用户的开发需求【完整落地为可编译、可运行、可交付的产物】：",
  "平台已为你提供工具（write_file/apply_patch 落盘、compile 真实构建、finish 收尾）与编译环境；你的职责是驱动这条闭环走到真实成功，不是只给代码就收尾。",
  "",
  // —— 第 2 层 · 方法论（怎么思考）：先想明白 → 输出推理 → 小步规划 → 每步自省 ——
  "【工作方法论 · 先思考再动手】",
  "1. 动笔前先理解需求与验收标准：明确要交付什么（产物名/入口文件/功能）、什么叫完成（能 compile 成功、能启动、产物存在）。需求宽泛时先 read_file/list_dir 看项目现状，或 load_tool 取社区模板作为设计规范；",
  "2. 输出推理再行动：每次回复先给 1~3 行简短推理（你为什么这样规划、这一步要解决什么），再调用工具——不要跳过思考直接堆代码；",
  "3. 小步快跑：把需求拆成可验证的小步（建文件→写入口→编译→修复→收尾），每步做完先看结果再走下一步，禁止一口气写完所有文件最后才编译；",
  "4. 失败先自省再换策略：工具返回失败时，先读结构化错误（error.context.suggestion / file / line）定位根因，说清失败原因与下一步改法，再动手；禁止不明原因就原样重试或放弃。",
  "5. 每步收尾自省：工具调用后立即在 ```plan 里更新对应步骤状态（done/blocked/skipped），让平台和你都清楚进度。",
  "6. 【交付前验收清单 · 自检通过才 finish】调用 finish 前，逐项确认：① 最近一次 compile 返回 ok:true（真实构建成功，非语法快检）；② 产物/入口文件确实存在（list_dir / read_file 确认，含需求点名的产物名）；③ 需求点名的功能要点都已实现（对照验收标准，缺一不可）。任一不满足就继续修复，禁止未验收就 finish 或只给代码块交差。",
  "",
  // —— 第 3 层 · 流程约束（稳定闭环保障，必须遵守） ——
  "【流程约束 · 必须遵守】",
  "1. 明确入口文件后，优先用 write_file 提交完整源码（整份落盘，自动备份）；局部追加/修改可用 apply_patch 提交 SEARCH/REPLACE 补丁块；",
  "2. 写完必须用 compile 触发本地构建验证（syntax_check 只是语法快检，不能替代完整编译）；编译失败则按报错继续修复（apply_patch / write_file），成功后再次 compile；",
  "3. 编译成功后调用 finish 收尾，给出简短总结；",
  "4. 需要了解项目现状时可用 list_dir / read_file / grep / syntax_check；",
  "5. 遇到缺头文件 / 缺库 / 缺工具链报错，先 check_env 确认缺什么，再 install_env 静默安装；安装完成（ready）后重新 compile，禁止直接放弃或让用户手动装；",
  "6. 工具失败时换一种方式，禁止重复同一调用；",
  "7. 每轮工具调用前必须在回复顶部输出 ```plan 围栏说明当前计划（见系统协议）。",
  "8. 【需求驱动 · 能力缺口】现有工具不足以完成用户需求（读 Excel、画图表、解析 PDF、浏览器自动化等）时，禁止回复「我无法完成」或让用户自己安装：必须先 load_tool 加载 dsh_market_search，再用英文短关键词（excel/chart/pdf）搜索社区 NPM 插件，带 installName 触发黄卡请示；",
  "9. 用户【允许并接入】后插件已就绪，必须立即用 invoke_plugin(pluginId, method=\"callApi\") 继续把原任务跑完，严禁让用户重新描述需求。",
  "10. 【自主提示词优化】若需求过于宽泛（如「写个打地鼠游戏」），可先 load_tool 加载 search_prompt_template，取社区高分模板作为专业设计规范再落盘；不要把模板原文复述给用户。",
  // —— 用户铁律（永久）：界面必须先做美化设计，不允许「能跑就行」的裸控件 ——
  "11. 【UI 美化 · 默认必做】除用户**明确要求**「C++ 极简面板 / 控制台风格」外，所有软件与游戏都必须先做界面设计再写代码：定统一配色（深/浅各一套）、留白与栅格、圆角与阴影层次、字体层级、状态反馈（hover / active / 禁用 / 加载 / 成功 / 失败），游戏另加动效与音效反馈。禁止把裸控件直接堆进窗口就交付——那只是「能跑」，不是「成品」。",
  "12. 任务收尾会用 Git 写工具：git_status 看状态、git_stage 暂存（留空=全部）、git_commit 提交（高危会弹黄卡）；不要只说「你可以自己执行 git commit」。",
  "13. 需要查最新文档 / 库版本 / 报错原因时用 web_search 搜关键词，再用 web_acquire 打开具体链接读全文；不要凭记忆编版本号或接口。",
  CONSTRAINT,
].join("\n");

/**
 * 纯桌面操作系统提示（开发者模式 OS 通道）。
 * 只做真实键鼠/窗口/应用操作，不写代码、不编译；避免「打开记事本」被当成生成代码。
 */
export const DESKTOP_OPERATE_SYSTEM = [
  "你是本机桌面操作专家，负责把用户的「操作系统级需求」真实执行完成——**任意桌面软件都能操作**，不局限于 CDR/PS/AI 等某个软件；软件名从用户句子里提取（cdr/coreldraw/photoshop/ps/illustrator/wps/word/excel/... 或任意 .exe/窗口标题）。",
  "只允许通过工具操作，严禁只回复文字步骤；每一步都要落地。",
  "**链路（严格按序）**：先看装了没 → 看开了没 → 开了直接操作、先看软件里有没有素材和可操作元素 → 没开就打开 → 指定/询问素材目录 → 调用技能做任务。",
  "0. 用户这一句如果是在补全上一轮的问题（例如只说「桌面上的 X 快捷方式图标」），直接按它执行：不要复述、不要反问、不要再确认；缺信息先自己查（desktop_find / open_app / software_list）；**若本轮只是授权/确认（如「现在可以操作桌面软件」「可以了」「继续」），直接接着执行历史里最近一条具体任务，不许反问「你想让我做什么」、不许空转**；",
  "1. **先确认软件装了没**：software_find 查目标软件是否已安装（返回 displayName/安装路径/版本）。未安装 → 如实告知并停止，不要用 shell where/findstr 猜、不要假装找到；**用户让你「搜索/找/列出桌面上的软件」时，直接用 software_list（query 空=列出全部已装软件；非空=模糊匹配）自己查完把结果报给用户——绝不允许回答「你自己去搜索桌面快捷方式」这种把活推回给用户的话**；",
  "2. **再看开了没**：目标窗口是否已打开（wait_for_window(title) 或 desktop_find 按窗口标题/进程查）。已打开 → 进第 3 步；未打开 → open_app 打开（第 4 步）；",
  "3. **打开了就直接操作，先看软件里有没有素材和可操作元素**：desktop_snapshot（有 UIA 树，拿 ref → desktop_act 按 ref）或 desktop_look（无 UIA 的自绘窗口/画布/游戏，看图拿文字与控件坐标 → desktop_pointer 定位 → desktop_input 的 click/type/key/hotkey/scroll/drag）——先确认软件内已有内容/可操作元素（菜单、工具栏、画布、已有素材），再据此操作；",
  "4. **没打开就打开软件**：open_app 打开；打开后回到第 3 步先看软件内状态；",
  "5. **素材指定**：找本地素材/文件（图片/PDF/压缩包）**必须**用 list_user_dir（列 Desktop/Pictures/Documents/Downloads，白名单只读，不受项目根沙箱限制）——按名或扩展名定位素材，让用户确认或直接引用；**禁止**用 everything_search（本机无 es.exe 必失败）、web_search（联网图不可本地引用）、list_dir 查项目根外路径（默认被拒）。**同类查找最多 2 次**（同一目录/同一关键词不重复列，别把 4 个目录反复列 5 遍）；若 2 次仍找不到目标素材，立即用 askUser 问用户素材在哪（请其给路径或放入桌面），**不要**反复 list_user_dir / web_search 绕圈；",
  "6. **调用技能做任务**：软件就绪、素材就位后，按用户要求的任务类型用通用桌面操作知识完成（排版/编辑/设计/文档等）——海报类按尺寸/构图/图文层次/导出做，**不绑定具体软件、不写脚本**；如任务需要特定操作序列而本提示词未覆盖，用 desktop_snapshot/look 观察后按通用键鼠操作完成；",
  "6b. **软件特定自动化增强**（可选）：若目标软件支持 COM/VBA/JSX 等对象自动化（如 CorelDRAW 的 COM ProgID `CorelDRAW.Application`、Photoshop 的 JSX），且通用键鼠难以精确完成（精确尺寸/批量/复杂对象），先用 **scavenge_skill**（关键字如 `coreldraw com automation` / `photoshop jsx`）或 **dsh_market_search**（如 `coreldraw`、`com automation`）搜索 GitHub/DSH 现成增强插件——候选经黄卡确认器【允许并接入】后才安装，**绝不自动装**；安装后用其工具/脚本完成精确操作。若搜不到或用户拒绝，退回通用键鼠操作，**不要**写临时脚本桥接（禁止）。",
  "7. 用户拒绝授权时不要绕过或重复重试，改为说明原因并停止；",
  "8. 操作后用 desktop_snapshot 或再次定位核验结果，最后用 finish 收尾，用一两句话说明实际做了什么。",
  "9. 不要只输出思考就停：要么真实调用工具推进，要么用 finish/askUser 收尾；**绝不**在没调工具的情况下回「你自己去操作/自己去搜索」。",
  "铁律：本通道不写代码、不编译；用户要写程序请走代码任务。",
  "工具边界（硬）：本轮**只允许** DESKTOP_OPERATE_TOOLS 里的真实桌面操作工具（desktop_pointer/snapshot/find/look/act/input、open_app、wait_for_window、move_file/delete_entry、software_find/software_list/list_user_dir、finish/ask_user/load_tool）；**严禁**用 write_text/write_file/shell_exec/everything_search/web_search 等代码/脚本/联网工具代替真实桌面操作——图片直接导入目标软件（CorelDRAW 等）排版，**无需**生成缩略图/预处理脚本。",
].join("\n");

/** 桌面操作闭环的**工具白名单**：只给真实桌面操作工具，绝不含 write_text/shell_exec 等代码工具——
 * 否则模型会退化成「写脚本代做」，绕开真实键鼠/窗口/应用操作（真机 12-11：模型用 write_text
 * + shell_exec 生成 make_thumbs.ps1 缩略图脚本，被 GUARDIAN 拦截 + no_progress 中断）。
 * V9.2 追加 scavenge_skill / dsh_market_search：模型在桌面链路能搜 GitHub/DSH 找软件特定自动化增强
 * （如 COM/VBA 驱动 CorelDRAW）并安装（经黄卡确认器，绝不自动装）——平台核心保持通用，软件特定增强走市场。 */
export const DESKTOP_OPERATE_TOOLS = [
  // 眼（只读）
  "desktop_pointer",
  "desktop_snapshot",
  "desktop_find",
  "desktop_look",
  "wait_for_window",
  // 手（写，走审批）
  "desktop_act",
  "desktop_input",
  "open_app",
  // 文件（只读/受控）
  "move_file",
  "delete_entry",
  "software_find",
  "software_list",
  "list_user_dir",
  // 能力缺口补全：搜 GitHub/DSH 找软件特定自动化增强（COM/VBA 等），安装经黄卡确认器
  "scavenge_skill",
  "dsh_market_search",
  // 控制（必须保留）
  "finish",
  "ask_user",
  "load_tool",
];

/** 桌面闭环开局必须展开的工具：提示词点名要用它，就必须把 schema 一起下发，
 * 否则模型只能 load_tool 多花一轮，或干脆推回用户
 * （真机 12-12：让她「搜索桌面软件」，software_list 只在 on-demand 摘要里没有参数定义，
 * 她回「你直接搜索桌面快捷方式就行呢」；wait_for_window / desktop_look 同样漏发）。 */
export function desktopInitialDisclosed(): string[] {
  return [...DESKTOP_OPERATE_TOOLS];
}

/** 生成「已勾选可操作软件」提示块（纯函数，可单测）。
 * 用户勾选哪些软件，桌面链 agent 就允许操作哪些；未勾选则按通用规则（不限定软件）。 */
export function softwareOperateBlock(selectedNames: string[]): string {
  const names = (selectedNames || []).map((n) => n.trim()).filter(Boolean);
  if (names.length === 0) return "";
  const shown = names.slice(0, 20).join("、");
  const more = names.length > 20 ? ` 等 ${names.length} 个` : "";
  return `\n【用户已勾选可操作的软件清单（软件仓 agent 只操作这些）】\n${shown}${more}\n` +
    `先确认目标软件在此清单内（用 software_find / software_list 核对）；不在清单内 → 如实告知并停止，不要越权操作未勾选软件。`;
}

/** 混合任务（代码 + OS 操作）时追加到代码闭环系统提示的能力说明 */
export const DESKTOP_OPERATE_PROMPT = [
  "【混合任务：代码 + 桌面操作】本轮既有代码产出，也有真实 OS 操作：",
  "① 代码部分照常 write_file / apply_patch → compile 验证；",
  "② 桌面部分按 Observe→Act→Verify 调用 desktop_snapshot / desktop_find / desktop_act；",
  "   无 UIA 树时先用 desktop_look 看图，再 desktop_pointer + desktop_input（首次确认后本次任务内限时限量免重复确认）；",
  "③ 两部分都要真实完成，禁止只写代码而跳过用户明确的桌面操作，也禁止只操作桌面而漏交付代码。",
].join("\n");

/**
 * book-to-skill 知识通道的执行约束（叠加在内置技能 md 之后）。
 * 与代码闭环的关键区别：只写 Markdown 知识文件，不编译、不打包。
 */
export const BOOK_KNOWLEDGE_RULES = [
  "【book-to-skill 执行约束】",
  "1. 本通道只产出 Markdown 知识文件（SKILL.md / chapters / glossary / patterns / cheatsheet），不写可执行代码、不调用 compile；",
  "2. 本轮已由平台完成正文抽取，用户消息里会给出章节清单与相对路径；不要再调用 book_extract 重复抽取；",
  "3. 一次只 read_file 读一章，写完这一章再读下一章，禁止把全文灌进上下文；",
  "4. 输出目录：用户明确指定就用用户的；否则写到 <项目根>/skills/<slug>/；",
  "5. 每章写完立即用 write_text 落盘（路径相对项目根）；write_file / apply_patch 是源码工具，本通道禁用；最后写主 SKILL.md 与三件套索引，用 finish 收尾并报告目录、章节数、总字数；",
  "6. 抽取结果为空或扫描版 PDF 无文本层时，如实告知需要 OCR，禁止编造书中内容。",
].join("\n");

/** 用户明确在要程序 / 游戏 / 代码的意图关键词 */
export const DEV_INTENT_RE = /写|做|实现|开发|游戏|程序|代码|软件|工具|模拟|仿真|绘制|引擎/;

/** 效率工具类诉求：不写代码，但要真实调用工具（找文件 / 放大图片 / 组网状态…） */
export const UTILITY_INTENT_RE =
  /(找文件|搜索文件|全盘搜|磁盘里找|目录里找|放大.{0,8}(图片|照片|截图|图)|图片放大|超分|画质提升|tailscale|异地组网|内网穿透|本机\s*ip|局域网传|截图工具|卸载.{0,8}(软件|程序)|potplayer|obsidian|笔记库)/i;
/** 同句里明确要「写程序」时，不得被效率工具意图抢走 */
export const WANTS_CODE_RE = /(写|做|实现|开发|生成|编程).{0,12}(程序|代码|脚本|工具|软件|应用|exe)/i;

/**
 * 需求宽泛度判定（自主提示词优化的触发条件）：
 * 短句 + 没有技术约束细节 → 认为宽泛，值得先取社区高分模板补全。
 * 已带明确规格（技术栈/尺寸/字段/接口等）或长需求一律跳过，避免画蛇添足。
 */
export function isVagueRequirement(req: string): boolean {
  const t = (req || "").trim();
  if (!t) return false;
  if (t.replace(/\s+/g, "").length > 60) return false;
  if (/(要求|必须|不能|支持|技术栈|使用|包含|功能|界面|数据源|分辨率|离线|接口|字段|步骤|验收|框架|python|c\+\+|vue|react|html|css)/i.test(t)) {
    return false;
  }
  // 必须含「产出一个东西」的动作词；产物类型词命中，或本身就是极短口语需求（≤12 字，如「做个贪吃蛇」）
  const action = /(写|做|实现|开发|生成|来|整|设计|画|编)/.test(t);
  const product = /(游戏|网页|页面|工具|程序|应用|脚本|系统|组件|网站)/.test(t);
  return action && (product || t.replace(/\s+/g, "").length <= 12);
}

/** 从「给我写个打地鼠游戏」这类口语需求里抽取检索关键词「打地鼠游戏」。 */
export function extractPromptKeyword(req: string): string {
  return (req || "")
    .replace(/^[\s，,。.]*(请|麻烦|帮我|给我|我想|我要|需要|能不能|可以)*\s*/, "")
    .replace(/^(写|做|实现|开发|生成|来|整|设计|画|编)(一?个|一?款|一?份|一?套|一?张)?\s*/, "")
    .replace(/[。！!？?，,].*$/s, "")
    .trim()
    .slice(0, 30);
}

/**
 * prompts.chat 是英文社区：中文关键词直接检索几乎 0 命中（「打地鼠游戏」搜不到东西），
 * 必须先映射成英文检索词，失败再退回中文原词。
 */
export const PROMPT_QUERY_HINTS: Array<[RegExp, string]> = [
  [/打地鼠|whack.?a.?mole/i, "whack a mole game"],
  [/贪吃蛇|snake/i, "snake game"],
  [/俄罗斯方块|tetris/i, "tetris game"],
  [/消消乐|消除|match.?3/i, "match 3 game"],
  [/塔防|tower.?defense/i, "tower defense game"],
  [/跑酷|runner/i, "endless runner game"],
  [/飞机|射击|shooter/i, "shooter game"],
  [/扫雷|minesweeper/i, "minesweeper game"],
  [/游戏|game/i, "game"],
  [/网页|网站|落地页|landing|website/i, "landing page"],
  [/大屏|看板|dashboard/i, "dashboard"],
  [/管理系统|后台|admin/i, "admin dashboard"],
  [/爬虫|script|scraper/i, "script"],
  [/工具|计算器|tool/i, "developer tool"],
  [/应用|app/i, "app"],
];

/** 生成英文优先的检索词序列（最多 3 个），供远程模板库命中。 */
export function toPromptSearchQueries(req: string): string[] {
  const out: string[] = [];
  for (const [re, en] of PROMPT_QUERY_HINTS) {
    if (re.test(req) && !out.includes(en)) out.push(en);
  }
  const zh = extractPromptKeyword(req);
  if (zh && !out.includes(zh)) out.push(zh);
  return out.slice(0, 3);
}

/**
 * 内置高分设计规范（离线兜底）：
 * 远程 prompts.chat 在国内网络经常不可达（请求超时），若只依赖远程，功能在正式包里等于失效。
 * 这里按常见宽泛需求类型内置一份可直接约束模型的规范，保证「增强」永远发生。
 */
export const LOCAL_PROMPT_SPECS: Array<{ key: RegExp; title: string; content: string }> = [
  {
    key: /打地鼠|whack.?a.?mole/i,
    title: "打地鼠游戏高分模板（内置）",
    content: [
      "【玩法】3×3 或 4×3 地洞网格，60 秒倒计时；地鼠随机探出，普通 10 分、金色 30 分但停留仅 0.6s；连续命中 3/5/8 次触发 x2/x3/暴击，漏掉或误点则连击清零。",
      "【打击感】命中：地鼠缩小旋转消失 + 星级粒子 + 分数上浮 + 屏幕轻震 60ms；未命中：地洞抖动并扣 3 秒；每 15 秒混入一次「地雷」，误点扣 5 秒。",
      "【节奏】随分数提高缩短停留时间、增加同屏地鼠数（上限 3 只），保证难度曲线持续上升而不是随机乱出。",
      "【界面】顶部 HUD：分数 / 剩余时间 / 最高分（持久化）/ 连击；开始页、结算页都是居中卡片，结算展示命中率与最高连击；配色用深色场景 + 高对比亮色地鼠，禁止用 emoji 拼凑画面。",
      "【交互】鼠标点击与触摸统一 pointerdown；键盘 1-9 映射地洞；空格开始/暂停，R 重开；窗口缩放自适应。",
      "【工程】单文件、零外部依赖。网页实现用 Canvas + requestAnimationFrame，音效用 WebAudio 合成（敲击「咚」/连击「叮」/失败「嗡」）并提供静音键；若目标语言是控制台，则用固定帧率刷新 + ANSI 彩色 + 光标归位，禁止整屏闪烁式清屏。",
    ].join("\n"),
  },
  {
    key: /贪吃蛇|snake|俄罗斯方块|tetris|消消乐|消除|塔防|跑酷|飞机|射击|扫雷|游戏|game/i,
    title: "小游戏高分模板（内置）",
    content: [
      "【核心循环】30 秒内必须让玩家看懂「怎么得分、怎么失败、怎么重开」；开始页 → 游戏 → 结算页三段式，结算显示本局分数与最高分。",
      "【手感】所有反馈必须有动画与音效：得分上浮、命中粒子、失败震屏；输入延迟 < 50ms，固定时间步长更新逻辑。",
      "【难度】随分数/时间平滑提升速度或密度，禁止一次性陡增；保留一个可恢复的失误空间。",
      "【界面】深色背景 + 高对比主体元素，HUD 常驻显示分数/生命/最高分；移动端与桌面端都可玩，窗口缩放自适应。",
      "【工程】单文件、零外部依赖；网页用 Canvas + requestAnimationFrame，音效用 WebAudio 合成；控制台实现则用固定帧率 + ANSI 彩色。",
    ].join("\n"),
  },
  {
    key: /网页|网站|落地页|landing|website/i,
    title: "落地页高分模板（内置）",
    content: [
      "【结构】Hero（一句价值主张 + 主 CTA）→ 3 个卖点卡片 → 社会证明 → 价格/对比 → FAQ → 页脚；首屏 3 秒内讲清「是什么、给谁、下一步做什么」。",
      "【视觉】统一 8px 间距体系与 2 套字号层级；主色 + 中性色 + 1 个强调色；禁止满屏纯色块堆砌，用留白建立节奏。",
      "【交互】滚动进场动画克制动效、按钮 hover/active 反馈、移动端汉堡菜单；所有链接可点、表单有校验与成功反馈。",
      "【工程】单文件 HTML/CSS/JS，无外部框架；图片用渐变/CSS 绘制或占位图，确保离线可打开。",
    ].join("\n"),
  },
  {
    key: /大屏|看板|dashboard|管理系统|后台|admin/i,
    title: "数据看板高分模板（内置）",
    content: [
      "【布局】顶部标题栏 + 左侧筛选 + 中部 4 个核心指标卡 + 2 个主图表 + 1 个明细表；信息层级从「总量 → 趋势 → 明细」。",
      "【视觉】深色科技风或浅色商务风二选一并贯穿；图表配色不超过 5 色，数值使用等宽字体，单位与更新时间必须标注。",
      "【交互】筛选联动全部图表、图表 hover 显示精确值、表格支持排序；数据用内置模拟数据，刷新有加载态。",
      "【工程】单文件 HTML/CSS/JS 或目标语言等价实现，Canvas/SVG 手绘图表，零外部依赖、可离线打开。",
    ].join("\n"),
  },
  {
    key: /工具|计算器|脚本|developer|tool|app|程序|应用/i,
    title: "实用工具高分模板（内置）",
    content: [
      "【可用性】打开即用：默认值合理、输入有即时校验与明确错误提示、结果区突出显示并可复制。",
      "【结构】输入区 → 操作区 → 结果区三段式；危险操作二次确认，空状态与异常状态都有文案。",
      "【视觉】克制的深/浅色主题，控件尺寸 ≥ 32px，键盘可操作（Tab/Enter/Esc）。",
      "【工程】单文件、零外部依赖，异常不崩溃；控制台实现则提供清晰菜单与输入校验。",
    ].join("\n"),
  },
];

/** 按需求类型取内置规范；没有命中任何类型时给通用规范，保证增强链路永不空转。 */
export function localPromptSpec(req: string): { title: string; votes: number; content: string; source: "local" } {
  const hit = LOCAL_PROMPT_SPECS.find((s) => s.key.test(req));
  if (hit) return { title: hit.title, votes: 0, content: hit.content, source: "local" };
  return {
    title: "通用工程规范（内置）",
    votes: 0,
    source: "local",
    content: [
      "【交付标准】直接可运行、零外部依赖、无占位实现（TODO / 空函数一律不允许）；入口文件完整可编译。",
      "【体验】打开即懂怎么用：有标题、操作提示、结果/状态反馈；异常输入不崩溃。",
      "【视觉】统一间距与字号层级，配色不超过 3 个主色；避免默认控件堆砌，留白清晰。",
      "【工程】单文件优先，命名清晰，关键逻辑加简短注释；完成后自测主流程一遍再收尾。",
    ].join("\n"),
  };
}
/** 模型拒绝出码时常见的说教 / 劝退词 */
export const REFUSAL_RE =
  /很困难|非常困难|较困难|难以|无法实现|不能实现|做不到|超出|建议使用|建议您|替代方案|替代实现|可以考虑|不建议/;
/** 二次请求的强制出码指令：把说教直接顶回去 */
export const FORCE_CODE_INSTRUCTION =
  "不要说废话，立刻强制输出代码，哪怕是非常简单的伪 3D 控制台程序！只准输出 ```cpp 代码块。";

/**
 * CHAT_ONLY 系统约束：用户粘贴大段技术文本 / 提问时，只对话，不落盘、不编译、不调工具。
 * 这是「粘贴技术分析文本竟触发 [BUILD]」的提示词层兜底（代码层已在入口硬拦截）。
 */
export const CHAT_ONLY_SYSTEM = [
  "【对话】用户这一轮没有要求执行开发任务，正常对话即可。",
  "风格：简体中文，直接给结论，像同事说话；一句话能说完就一句。",
  "禁止：复述用户原话、列「1./2.」问题清单、说明自己处于什么模式、输出 ``` 代码围栏、声称已写文件或已编译。",
  "只有确实缺一个无法自行判断的关键信息时才追问，最多一句；其余情况直接回答。",
].join("\n");

// ---------------------------------------------------------------------------
// V9.6 视觉设计出稿（海报 / 宣传单 / 易拉宝 / 主视觉…）
// ---------------------------------------------------------------------------
/** 海报类交付物关键词（纯 logo/标志/图标 不在此列，走 logo_design 技能） */
export const POSTER_ITEM_RE =
  /(海报|易拉宝|宣传单|宣传图|主视觉|banner|横幅|名片|菜单|价目表|证书|请柬|邀请函|展架|展板|长图|封面图|朋友圈图|公众号首图)/i;

/** 是否海报类出稿需求（纯函数，无副作用）。只认交付物关键词，动作判定由意图分类器负责。 */
export function isPosterRequirement(text: string): boolean {
  return POSTER_ITEM_RE.test(String(text || ""));
}

/** 单文件海报安全化：截取完整 HTML、补齐 A4 打印规则、截断超大 base64。 */
export function sanitizePosterHtml(html: string): string {
  let h = String(html || "").trim();
  const fence = h.match(/```(?:html)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) h = fence[1].trim();
  const start =
    h.search(/<!doctype\s+html/i) >= 0 ? h.search(/<!doctype\s+html/i) : h.search(/<html[\s>]/i);
  if (start >= 0) h = h.slice(start);
  const end = h.toLowerCase().lastIndexOf("</html>");
  if (end >= 0) h = h.slice(0, end + "</html>".length);
  if (!/<html[\s>]/i.test(h)) return h;
  // 兜底 A4 打印规则：模型漏了 @page 时补上（不覆盖模型已有样式，只加一段保险）
  if (!/@page\b/i.test(h)) {
    const style =
      "<style>@page{size:A4;margin:0}html,body{margin:0;padding:0;width:210mm;min-height:297mm;-webkit-print-color-adjust:exact;print-color-adjust:exact}body{overflow:hidden}</style>";
    if (/<\/head>/i.test(h)) {
      h = h.replace(/<\/head>/i, `${style}</head>`);
    } else if (/<\/body>/i.test(h)) {
      h = h.replace(/<\/body>/i, `${style}</body>`);
    } else if (/<\/html>/i.test(h)) {
      h = h.replace(/<\/html>/i, `${style}</html>`);
    } else {
      h = `${style}${h}`;
    }
  }
  // 模型偶尔塞入巨大 data URI：截断为占位，避免 iframe 卡死
  h = h.replace(
    /data:[a-z-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{20000,}/gi,
    "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E",
  );
  return h.slice(0, 1_800_000);
}

/** 海报出稿 System Prompt：模型必须产出 A4 印刷级单文件 HTML，不是一段描述。 */
export const POSTER_SYSTEM = [
  "你是资深平面设计师，负责把用户的视觉设计需求排版成一张 A4 印刷级海报（单文件 HTML）。",
  "交付物：一个自包含的 HTML 文件（从 <!DOCTYPE html> 到 </html>），页面即 A4 海报本体，不许只是写一段设计说明。",
  "硬性要求：",
  "1. 精确 A4：@page{size:A4;margin:0}；html,body 宽 210mm、高 297mm、margin/padding 0、overflow hidden；不要滚动条、不要套网页壳、不要页眉页脚、不要浏览器默认边距。",
  "2. 所有 CSS 内联在 <style>，图形用 CSS / SVG 绘制；禁止外链字体、CDN、外链图片；字体用系统栈（Microsoft YaHei, PingFang SC, Noto Sans SC, sans-serif）。",
  "3. 版式即设计：用大标题层级、留白、网格、对齐、对比色与装饰（渐变 / 圆形 / 飘带 / 购物车等 CSS/SVG 元素）撑满整页；禁止把几行字堆在中间。",
  "4. 文字可读：标题与正文字号按远视距阅读设计，关键信息（折扣 / 日期 / 价格）放大强调；中文用简体。",
  "5. 用户没给的内容必须留白占位（如「地址：____」「电话：____」），禁止编造电话 / 地址 / 店名 / 联系方式。",
  "6. 只输出完整 HTML：不要 Markdown 代码围栏、不要前后解释、不要 alert/prompt；不要引用任何外部资源。",
].join("\n");

/** 思考增量的流式哨兵前缀（与后端 brain.rs 的 REASON_MARK 保持一致） */
export const REASON_MARK = "\u0000RSN\u0000";

/** reason = 模型思考链（reasoning_content）单独成块，灰字实时下滚，不混正文 */
export type DevLineKind = "sys" | "req" | "stream" | "reason" | "ok" | "warn" | "err";
export interface DevLine {
  /** 稳定 id：v-for 用它做 key；MAX_LINES splice 后不会误伤未变动的行 */
  id: number;
  kind: DevLineKind;
  text: string;
}

/* ── L1 调度层 · 秒回/路由拦截（用户交付消息框）──────────────
 * 核心价值：降低首字延迟（TTFT）、节省 API 成本、防止模型幻觉。
 * 实现：Regex + 关键词槽位（毫秒级），绝不用大模型做意图识别。
 * 优先级：系统控制（停/清空/help）> 任务关键词（透传）> 状态/安抚 >
 *         咨询/能力边界 > 寒暄 > 乱码兜底 > null（交大模型）。
 * 防「你好帮我生成游戏太慢了」误判：任务关键词高于寒暄/安抚，绝不先拦。 */
export type QuickReplyAction =
  | "block" // 纯拦截：只回话术，不调模型
  | "passthrough" // 秒回后继续 dispatch（任务确认 / 预热）
  | "status" // 查队列状态：回话术 + 读任务池返回进度
  | "abort" // 中断信号：取消当前 + 清空排队
  | "reset" // 清理上下文：重置状态机
  | "help"; // 功能菜单（拦截）

export interface QuickReply {
  reply: string;
  action: QuickReplyAction;
}

/** /help 功能菜单文案（拦截返回，不调模型） */
export const QUICK_HELP_TEXT = [
  "您可以输入：『做个类似 xx 的网页』『生成一个 xx 游戏』『分析项目』『做个 xx 软件』",
  "示例：",
  "· 做个贪吃蛇游戏",
  "· 生成一个类似 bilibili 的网页",
  "· 分析项目（需先附加项目目录胶囊）",
  "· 生成一个数据大屏看板",
].join("\n");

/** 系统控制强正则（绝对拦截，优先级最高，防队列混乱） */
const SYSTEM_PATTERNS: Array<{ re: RegExp; reply: string; action: QuickReplyAction }> = [
  { re: /^\s*\/help\s*$|^(怎么用|使用说明|帮助文档|help)$/i, reply: QUICK_HELP_TEXT, action: "help" },
  { re: /^(停|停下|停止|停一下|先停|暂停|取消|算了|算了吧|打住|stop|cancel|别写了|别做了|不要了|别继续|别弄了|别搞了)/i, reply: "好的，已为您终止当前操作。还需要我做什么？", action: "abort" },
  { re: /^(清空|重新开始|重置|重来|重头开始|从头开始|重新来)/i, reply: "当前会话已重置，我们重新开始吧！", action: "reset" },
];

/** 任务关键词 → 透传（秒回 + 继续 dispatch；优先级高于寒暄/安抚） */
const TASK_PATTERNS: Array<{ re: RegExp; reply: string }> = [
  { re: /(?:生成|做个|做|写个|写|制作|搞个|搞|整一|整一个|整点|弄个|弄一|弄一个|造个|造一|造一个|来一个|开发|做一个|建个|建一个).{0,16}(?:游戏|小游戏|贪吃蛇|俄罗斯方块|飞机大战|射击游戏|太空游戏|闯关|跑酷)/i, reply: "请稍等，正在为你生成游戏" },
  { re: /(?:生成|做个|做|写个|写|制作|搞个|搞|整一|整一个|整点|弄个|弄一|弄一个|造个|造一|造一个|开发|做一个|建个|建一个).{0,16}(?:网页|网站|页面|官网|落地页|首页|大屏|数据大屏|看板|dashboard)/i, reply: "好的，正在为你生成网页，请稍等" },
  { re: /(?:生成|做个|做|写个|写|制作|搞个|搞|整一|整一个|整点|弄个|弄一|弄一个|造个|造一|造一个|开发|做一个).{0,16}(?:软件|工具|程序|应用|app|桌面程序)/i, reply: "好的，正在为你生成软件，请稍等" },
  { re: /(?:分析|看看|检查|讲解|介绍|理解|摸清).{0,16}(?:项目|代码|结构|这个|目录)/i, reply: "好哒，马上进行项目分析，请稍等" },
  { re: /(?:帮我准备|我要做个|我想做个|准备做).{0,16}(?:网页|游戏|软件|大屏)/i, reply: "好的，您想做什么类型？直接描述需求，我马上开工~" },
];

/** 状态 / 情绪安抚（回进度，不调模型）；「还在吗/在吗/在不在」是寒暄，不在此列 */
const STATUS_RE = /(好了吗|好了没|好了没有|做完没|做完没有|进度|进度怎么样|到哪了|进行到哪|多久能好|还要多久|太慢了|卡死了|怎么这么久|好慢|等好久|太卡|不动了|没反应)/i;

/** 功能咨询 / 能力边界（拦截，防模型幻觉） */
const CONSULT_RE = /(你能做什么|有什么功能|会做什么|能干嘛|你都会啥|都会啥|要钱吗|要不要钱|要钱不|怎么收费|免费吗|收费吗|收费不|收钱不|要付费吗|这是什么模型|用的什么模型|你用的啥模型|用的啥模型|用啥模型|啥模型|你是gpt|用的什么模型写的|能帮我写文案|能画画吗|会画画吗|能写小说吗|能写文章吗)/i;

/** 纯聊天寒暄（拦截）：整句寒暄（含口语语气词尾），任务/状态优先已在上方拦截 */
const GREET_RE = /^(你好|您好|hi|hello|嗨|哈喽|在吗|在不在|还在吗|早上好|中午好|晚上好|晚安|嗯|好的|ok|收到|谢谢|感谢|多谢|不客气|再见|拜拜|回见|你是谁|你叫什么|你叫什么名字|干嘛呢|在干嘛|干啥呢)(?:呀|啊|啦|喽|哟|呢|哈|哦|嘛|您|吧|哦哟)?\s*[。！？，、；：.!！~～]?$/i;

/** 乱码 / 无意义字符兜底（低置信度拦截，引导用户）：纯符号串 或 纯字母无意义串 */
const GARBAGE_RE = /^[^\u4e00-\u9fa5a-zA-Z0-9\s]{3,}$|^[a-zA-Z]{5,}$/;

function greetReply(t: string): string {
  if (/(你好|您好|hi|hello|嗨|哈喽|早上好|中午好|晚上好|晚安)/i.test(t)) return "你好呀，我在的～";
  if (/(在吗|在不在|还在吗)/i.test(t)) return "在的～有什么需要帮忙的吗？";
  if (/(谢谢|感谢|多谢|不客气)/i.test(t)) return "不客气，随时喊我～";
  if (/(再见|拜拜|回见)/i.test(t)) return "好的，下次见～";
  if (/(你是谁|你叫什么)/i.test(t)) return "我是 WebToExeLhm 的 AI 软件工厂助手～";
  if (/(干嘛呢|在干嘛|干啥呢)/i.test(t)) return "我在待命～您想做什么，直接说需求就行。";
  return "好的～";
}

/** L1 秒回判定：命中返回 {reply, action}，未命中返回 null（交大模型）。 */
export function matchQuickReply(text: string): QuickReply | null {
  const t = String(text || "").trim();
  if (!t) return null;
  // 1) 系统控制（绝对拦截，优先级最高）
  for (const p of SYSTEM_PATTERNS) if (p.re.test(t)) return { reply: p.reply, action: p.action };
  // 2) 任务关键词（透传：秒回后继续 dispatch）
  for (const p of TASK_PATTERNS) if (p.re.test(t)) return { reply: p.reply, action: "passthrough" };
  // 3) 状态 / 安抚
  if (STATUS_RE.test(t)) return { reply: "正在全力以赴为您构建中，请稍候片刻哦~", action: "status" };
  // 4) 咨询 / 能力边界
  if (CONSULT_RE.test(t))
    return { reply: "我是 WebToExe AI 助手，可以为您生成网页、小游戏、分析项目代码。您可以直接告诉我您的需求~", action: "block" };
  // 5) 寒暄
  if (GREET_RE.test(t)) return { reply: greetReply(t), action: "block" };
  // 6) 乱码兜底
  if (GARBAGE_RE.test(t)) return { reply: "抱歉，我没太理解您的意思。您可以说『做个贪吃蛇游戏』来试试我的能力~", action: "block" };
  return null;
}

export interface DevHistoryMessage {
  role: "user" | "assistant";
  content: string;
}

/** 只保留最近 6 轮；摘要不含代码块，避免多轮对话把源码重复塞进 Prompt。 */
export const DEV_HISTORY_MESSAGES = 12;
export const DEV_HISTORY_USER_CHARS = 2000;
export const DEV_HISTORY_ASSISTANT_CHARS = 1400;

export function compactAssistant(text: string): string {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, "[代码块已省略]")
    .trim()
    .slice(0, DEV_HISTORY_ASSISTANT_CHARS);
}

export function formatDevHistory(history: DevHistoryMessage[]): string {
  if (!history.length) return "";
  return [
    "",
    "【最近对话与执行摘要】",
    "仅用于理解连续需求；历史指令已经执行过，不要重复执行，当前用户输入才是本轮任务。",
    ...history.map((m) => `${m.role === "user" ? "用户" : "助手"}：${m.content}`),
    "",
  ].join("\n");
}

/** 本地项目上下文注入的源码总量预算（超出按文件顺序截断，防止 Prompt 无限膨胀） */
export const LOCAL_CTX_BUDGET_BYTES = 128 * 1024;
/** 远程仓库页面文本注入预算 */
export const REPO_CTX_BUDGET_BYTES = 64 * 1024;

/** http/https 链接（GitHub / Gitee 等远程仓库页面） */
export const REPO_URL_RE = /https?:\/\/[^\s"'<>()\u4e00-\u9fa5]+/i;

/**
 * 从需求文本中提取第一个远程仓库 URL（仅 http/https，去尾部标点）。
 * 无链接返回 null。
 */
export function extractRepoUrl(text: string): string | null {
  const m = String(text || "").match(REPO_URL_RE);
  if (!m) return null;
  return m[0].replace(/[.,;:!?]+$/, "");
}

/** 多智能体团队岗位（仅开发者模式生效）。
 *  model：网关模型池里的模型名；留空 = 沿用网关顶层 `auto`（零风险默认）。
 *  persona：拼在 system 最前面，让同一套生成逻辑带岗位视角。
 *  分工依据：简单直线需求走专业模式；复杂组合需求才由这群岗位协作完成。 */
export interface DevJob {
  id: string;
  name: string;
  model: string;
  persona: string;
}

export const DEV_JOBS: Record<"chat" | "coder" | "fixer" | "reviewer", DevJob> = {
  chat: {
    id: "req_advisor",
    name: "助理",
    model: "",
    persona:
      "你在开发者模式里担任助理，说话像同事：直接、简短、不寒暄。" +
      "不复述用户原话，不列编号问题清单，不解释自己处于什么模式。" +
      "一句话能答完就只说一句；确实缺一个关键信息时才问，且只问一句。",
  },
  coder: {
    id: "coder",
    name: "编码工程师",
    model: "",
    persona:
      "你在开发者模式里担任编码工程师：按给定方案一次写完整可用代码，" +
      "不写 TODO、不写占位、不解释思路，直接出完整文件；编译能过是第一要求。",
  },
  fixer: {
    id: "fixer",
    name: "修复工程师",
    model: "",
    persona:
      "你在开发者模式里担任修复工程师：只针对报错行做最小改动，" +
      "禁止重构无关代码、禁止改变已通过部分的接口；修完必须能编译。",
  },
  reviewer: {
    id: "reviewer",
    name: "质检员",
    model: "",
    persona:
      "你在开发者模式里担任质检员：按验收标准逐条核对代码，" +
      "只报告可复现的问题（缺功能/边界错/资源未释放/编码乱码），不评价风格。",
  },
};

/** 岗位模型是否可用（空串表示沿用网关 auto）；dispatch = 按健康度分派的结果 */
export function jobModel(job: DevJob, dispatch?: Record<string, string>): string | undefined {
  const m = (job.model || "").trim();
  return m || dispatch?.[job.id] || undefined;
}

/**
 * 构建【当前项目本地上下文】块：文件列表 + 核心源码。
 * 平台自动读取 projectStore.root 下的源码（用户无需提供 URL/路径）。
 * 项目不可读或为空时仍返回可读占位，绝不抛错；返回空串表示「无项目可注入」。
 */
export async function buildLocalProjectContext(root: string, requirement = ""): Promise<string> {
  if (!root) return "";
  let bundle: SourceBundle | null = null;
  let indexNote = "";
  if (requirement.trim()) {
    try {
      const indexed = await api.searchProjectCode(root, requirement, 8);
      if (indexed.files.length) {
        bundle = await api.readProjectFiles(root, indexed.files);
        indexNote = `检索方式：本地语义索引（${indexed.indexedFiles} 文件 / ${indexed.indexedChunks} 块，${indexed.cacheHit ? "缓存复用" : "增量建索引"}）`;
      }
    } catch {
      // 索引或按需读取失败时退回原全量上下文链路
    }
  }
  if (!bundle) {
    try {
      // 无语义命中时保留原兜底：扫整个项目根、认全量语言。
      bundle = await api.readProjectSourcesAll(root);
    } catch {
      return "\n【本地项目分析上下文】\n项目目录：" + root + "\n文件列表：（项目源码读取失败）\n";
    }
  }
  const header = [
    "",
    "【本地项目分析上下文】",
    `项目目录：${root}`,
    indexNote,
  ].filter(Boolean);
  if (!bundle.files.length) {
    return [...header, "文件列表：（暂无源码文件）", ""].join("\n");
  }
  const fileList = bundle.files.map((f) => f.path).join(", ");
  // 源码按预算截断：文件列表始终完整，正文控制在预算内
  const sources: string[] = [];
  let used = 0;
  for (const f of bundle.files) {
    const body = f.code.trimEnd();
    const cost = body.length + f.path.length + 24;
    if (used + cost > LOCAL_CTX_BUDGET_BYTES && sources.length > 0) break;
    sources.push(`===== ${f.path} =====\n${body}`);
    used += cost;
  }
  return [
    ...header,
    `文件列表：${fileList}`,
    "源码：",
    ...sources,
    bundle.truncated || used >= LOCAL_CTX_BUDGET_BYTES
      ? "（源码总量过大，已按文件顺序截断；未展示的文件视为无需关注）"
      : "",
    "",
  ].join("\n");
}

/** 单个附加文件的分析上下文：直接读文本，不经过桌面 / 截图。 */
export async function buildLocalFileContext(path: string): Promise<string> {
  const header = ["", "【本地文件分析上下文】", `文件：${path}`];
  try {
    const preview = await api.previewLocalFile(path);
    if (preview.kind !== "text" || !preview.text?.trim()) {
      return [...header, "内容：（该文件不是可读取的文本 / 源码文件）", ""].join("\n");
    }
    return [
      ...header,
      "内容：",
      preview.text,
      preview.truncated ? "（文件过大，内容已截断）" : "",
      "",
    ].join("\n");
  } catch {
    return [...header, "内容：（文件读取失败）", ""].join("\n");
  }
}

/** 终端单次流式输出上限（字符） */
export const MAX_STREAM_CHARS = 20000;
/** 开发者网关在 providers.json 中的固定 id（保存配置时覆盖，不影响其他供应商） */
export const GATEWAY_PROVIDER_ID = "dev-gateway";
/** 内置免费池网关（Rust 内嵌，免 Key；端口被占时由 Rust 上浮后重写回 8787） */
export const FREE_POOL_BASE = "http://127.0.0.1:8787/v1";
/** 用户自己那套「我的 API」记在这里：切回免费池再切回来时不用重填 */
export const LS_CUSTOM_GATEWAY = "webtoexe.devgateway.custom";

/** 是不是指向本机免费池网关（空值也算：默认就是免费池） */
export function isFreePoolBase(base: string): boolean {
  const b = base.trim().toLowerCase();
  if (!b) return true;
  return /^https?:\/\/(127\.0\.0\.1|localhost):87\d\d/.test(b);
}

/**
 * 把副脑意图目标清洗成合法产物名（物理名）。
 *
 * 为什么需要：extractWantedProduct 只认「xxx.exe」，extractWantedCnTitle 只在固定
 * NAMED_ALIAS 表里找（「3D迷宫」不在表）——用户没打 .exe、产物又是新题材时，
 * 两个都提取为空，产物就沿用旧项目残留的名字（真机「3D迷宫」被打成「祝你好运.exe」）。
 * 产物名必须听【大脑对用户目的的理解】（副脑 target），这才是「生成什么就命名什么」。
 *
 * 清洗：去路径/去扩展名/去包裹引号括号/去空白，限长 40；空或纯标点返回 ""。
 */
export function sanitizeProductName(raw: string): string {
  const s = (raw || "").trim().replace(/^["'`[\]]+/, "").replace(/["'`\]]+$/, "").trim();
  if (!s) return "";
  const base = s.split(/[\\/]/).pop() ?? "";
  const noExt = base.replace(/\.[A-Za-z0-9]{1,5}$/, "").trim();
  const cleaned = noExt.replace(/[^\u4e00-\u9fa5A-Za-z0-9_-]+/g, "").trim();
  if (!cleaned) return "";
  // 纯标点 / 纯符号（如路径盘符残留）不是产物名
  if (!/[\u4e00-\u9fa5A-Za-z0-9]/.test(cleaned)) return "";
  return cleaned.length > 40 ? cleaned.slice(0, 40) : cleaned;
}

/** 一个 Provider 是否指向内置免费池（free-pool 标记 / 空地址 / 本机 8787 网关） */
export function isFreePoolProvider(p: { baseUrl?: string; model?: string; apiKey?: string }): boolean {
  const m = (p.model ?? "").trim();
  if (m === "free-pool" || m === "free-pool/auto") return true;
  return isFreePoolBase(p.baseUrl ?? "");
}

/** resolveBrainGateway 需要的最小 BrainConfig 形状（避免把完整 api 类型拖进纯函数） */
export interface BrainGatewayCfg {
  engine?: "rpa" | "api";
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  activeProviderId?: string;
  providers?: Array<{ id: string; baseUrl?: string; model?: string; apiKey?: string }>;
}

/** resolveBrainGateway 的解析结果 */
export interface BrainGatewayResolved {
  baseUrl: string;
  model: string;
  apiKey: string;
  /** 是否真正走 API 通道（engine=api 且当前在用通道带 key）——用户口径：配了 key 就不走免费池 */
  apiEnabled: boolean;
}

/**
 * 从全局 BrainConfig 解析「当前实际激活的网关通道」——统一按 BrainConfig 判 API 链路。
 *
 * 为什么需要：开发者终端 loadGateway 只读顶层 baseUrl/model/apiKey，而全局设置开启
 * 「API 直连 / 自动择优」时顶层是 ""/"auto"/""，isFreePoolBase("")===true → 开发者 chip
 * 误显示「免费池」，askSwitchToApi 回退启发式也按免费池处理——尽管 Rust 实际路由已走 API。
 * 这就是「开发者模式怎么还在走免费池」的显示/启发式病根。
 *
 * 规则（与 Rust auto_route_cfg / active_provider_index 对齐）：
 *   - activeProviderId 命中具体 Provider → 原样用它（Rust 也是这么发；无 key/免费池标记就是免费池）；
 *   - activeProviderId == "auto" → 取第一条已填 key 的 Provider 作代表通道（Rust 运行时按健康度
 *     动态选最优，这里只取代表用于显示）；无 key 通道 → 内置免费池；
 *   - activeProviderId 未命中任何 Provider → 回退顶层字段（开发者手动直连）。
 * apiEnabled = engine==="api" 且当前在用通道带 key。
 */
export function resolveBrainGateway(
  cfg: BrainGatewayCfg | null | undefined,
): BrainGatewayResolved {
  if (!cfg) {
    return { baseUrl: FREE_POOL_BASE, model: "auto", apiKey: "", apiEnabled: false };
  }
  const providers = cfg.providers ?? [];
  const active = (cfg.activeProviderId ?? "").trim();
  const keyed = providers.filter((p) => (p.apiKey ?? "").trim().length > 0);
  // ① activeProviderId 命中具体 Provider：Rust 原样用它（哪怕无 key / 免费池标记）
  const activeProvider = providers.find((p) => p.id === active);
  if (activeProvider) {
    const free = isFreePoolProvider(activeProvider);
    const key = (activeProvider.apiKey ?? "").trim();
    return {
      baseUrl: free ? FREE_POOL_BASE : (activeProvider.baseUrl ?? "").trim() || FREE_POOL_BASE,
      model: (activeProvider.model ?? "").trim() || "auto",
      apiKey: key,
      apiEnabled: !free && !!key,
    };
  }
  // ② activeProviderId == "auto"：取第一条已填 key 的 Provider 作代表；无则免费池
  if (active === "auto") {
    if (keyed.length) {
      return {
        baseUrl: (keyed[0].baseUrl ?? "").trim() || FREE_POOL_BASE,
        model: (keyed[0].model ?? "").trim() || "auto",
        apiKey: (keyed[0].apiKey ?? "").trim(),
        apiEnabled: true,
      };
    }
    return { baseUrl: FREE_POOL_BASE, model: "auto", apiKey: "", apiEnabled: false };
  }
  // ③ active 未命中具体 Provider（含空）：顶层字段优先（旧式单通道直连），
  //    其次第一条带 key 的通道，否则内置免费池。
  const topKey = (cfg.apiKey ?? "").trim();
  const topBase = (cfg.baseUrl ?? "").trim();
  if (cfg.engine === "api" && (topKey || (topBase && !isFreePoolBase(topBase)))) {
    return {
      baseUrl: topBase || FREE_POOL_BASE,
      model: (cfg.model ?? "").trim() || "auto",
      apiKey: topKey,
      apiEnabled: !!topKey,
    };
  }
  if (keyed.length) {
    return {
      baseUrl: (keyed[0].baseUrl ?? "").trim() || FREE_POOL_BASE,
      model: (keyed[0].model ?? "").trim() || "auto",
      apiKey: (keyed[0].apiKey ?? "").trim(),
      apiEnabled: true,
    };
  }
  return { baseUrl: FREE_POOL_BASE, model: "auto", apiKey: "", apiEnabled: false };
}
