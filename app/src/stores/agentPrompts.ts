// 🧠 Agent 协议与规则文本（纯函数，不依赖 useAgentStore）。
//
// 极简 Agent Loop：平台只当“无脑执行器”（RPA + 编译器），判断全部交给网页版大模型。
//   idle → waiting（等网页输出）
//        → compiling（本地 g++）→ testing（运行探针）
//        → cooldown（15~30s 防封延时）→ waiting（把失败详情原样回传）
//        → success / failed / paused
//
// 平台只做四件事：包装系统协议、抓代码、编译、把报错回传。
// 不再做错误分类、第三方库拦截、乱码检测、交叉审查等主观判断。
import { defineStore } from "pinia";
import { watch } from "vue";
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";
import { emit } from "@tauri-apps/api/event";
import { confirm as dialogConfirm } from "@tauri-apps/plugin-dialog";
import { api, errMsg, type RouteResult, type ScraplingBlock } from "../api/invoke";
import {
  onWebAiCode,
  onWebAiManualCode,
  onWebAiPartial,
  onWebAiRealEnter,
  onWebAiRealPaste,
  onWebAiReject,
  onWebAiReply,
  onWebAiStatus,
  onWebAiUserPrompt,
  onWebAiUserSubmit,
  onAskUser,
  type AskUserPayload,
  type WebAiCode,
  type WebAiManualCode,
  type WebAiPartial,
  type WebAiRealEnter,
  type WebAiRealPaste,
  type WebAiReject,
  type WebAiStatus,
  type WebAiUserPrompt,
  type WebAiUserSubmit,
} from "../api/events";
import { governError, shrinkForHistory, wrapCompilerOutput } from "../api/govern";
import {
  buildRepairPrompt,
  failureFingerprint,
  parseCompilerOutput,
  summarizeDiagnostics,
} from "./diagnostics";
import { enrichRepairPrompt } from "./agentloop";
import { runModelToolLoop, type ModelToolStep } from "./toolLoop";
import { initialPlan as buildInitialPlan } from "./planEvolution";
import { startTrace, traceEvent } from "./trace";
import { useBuildStore, isNoSourceBuild, NO_SOURCE_TOAST_TEXT, type BuildStage } from "./build";
import { useChatStore } from "./chat";
import { APPLE_HIG_TOKEN_BLOCK, currentDesignTokenBlock, hasCloneTokens, isAppleHigRequest } from "./designTokens";
import {
  designIntelligenceBlock,
  shouldApplyDesignIntelligence,
} from "../utils/designIntelligence";
import { engineeringIntelligenceBlock } from "../utils/engineeringIntelligence";
import { loadSkillMount, loadUiMount, loadTaggedSkillBlock, loadRoutedSkillBlock } from "../utils/skillMount";
import { matchSkillRoute } from "../utils/skillRoute";
import { fitProtocolBudget, WEB_SINGLE_MSG_BUDGET } from "../utils/webProtocolBudget";
import { l6FrontMaxTurns } from "../utils/l6Limits";
// L6 多智能体自主编排：网页通道按需求判定角色（os/research/ui/code/chat），注入角色化工作规范。
import { roleSystemBlock } from "../utils/managerAgent";
import {
  extractWantedCnTitle,
  extractWantedProduct,
  isVagueRequirement,
  useDevmodeStore,
} from "./devmode";
// 情境参谋：开发者模式下由模型读上下文自己判断（模式/通道/路线/边界），
// 专业与儿童模式不额外烧 API，用本地规则兜底。
import {
  askScout,
  scoutBrief,
  resolvePlatformMode,
  type PlatformMode,
  type ScoutBrief,
  type ScoutContext,
} from "./scout";
import { useEvoMetricsStore } from "./evoMetrics";
import { useKidmodeStore } from "./kidmode";
import { useIngestStore } from "./ingest";
import { useLogStore } from "./log";
import { extractProjectHint, useProjectStore } from "./project";
import { usePreviewStore, diffSummary } from "./preview";
import { loadImageData, solveSliderGap, type SliderGeom } from "../utils/captchaSolver";
import { useRuntimeStore } from "./runtime";
import {
  detectTechIntent,
  resolveWebTarget,
  MODEL_FALLBACK_RULE,
  useRequirementStore,
  shouldClarifyIntent,
  // P2：需求可执行性预检（零 token 规则分类，判断网页 AI 能不能干）
  classifyExecutionMode,
  explainExecutionMode,
  // 🧠 V8.5 统一意图分析入口（3 模式共享一份识别逻辑，分派按模式分叉）
  analyzeIntent,
  // 直接网页输入场景：代码到手后做一次「是否符合需求」的一致性校验（只记录，不改写需求）
  checkIntentFit,
} from "./requirement";
import { useSkillsStore, type CodeLanguage } from "./skills";
import { useSkillBrainStore } from "./skillBrain";
import { useUsageStore } from "./usage";
import { useTaskPlannerStore } from "./taskPlanner";
import { useEnvSnapshotStore } from "./envSnapshot";
import { runUiAcceptance } from "./uiAcceptance";
import { useGuardianStore } from "./guardian";
import { useMemoryStore } from "./memory";
import { clarifyFactsFromChoice, clarifyReuseText, clarifyContract, weakestClarifyDimension, clarifyStatsFromEvents, recommendedClarifyThreshold, CLARIFY_EVENT } from "../utils/clarifyMemory";
import { contractBrief } from "../utils/intentContract";
import { contextGlossaryBlock } from "../utils/contextGlossary";
import { useOrchestratorStore } from "./orchestrator";
import { useAutoScavengeStore } from "./autoScavenge";
import { usePluginStore } from "./pluginStore";
import { pickSkill, selectSkillWithModel } from "./skillAgent";
import {
  lintSkillsText,
  lintSummary,
  WRITING_FOR_AGENTS_INJECTION,
} from "../utils/skillsLint";
import { classifyIntent, intentLogLine, shouldRunIntentClassifier } from "../utils/intentClassifier";
import { isResearchAsk } from "../utils/researchGate";
import { notifyLocalGatewayOffline, useToastStore } from "./toast";
import { MAX_VERIFY_RETRIES, runVerifyPlugins } from "./verifyHooks";
import { buildAcceptance, checkAcceptance } from "./acceptance";
import { useWebchatStore } from "./webchat";

export type AgentMode = "manual" | "auto";
export type AgentPhase =
  | "idle"
  | "waiting"
  | "compiling"
  | "testing"
  | "cooldown"
  | "success"
  | "failed"
  | "paused";

/** 最高重试轮次：4 轮（初次需求 + 3 次报错自愈），超过才熔断 */
export const MAX_ROUNDS = 4;

/**
 * V9.0 圆桌讨论日志落盘：把辩论发言结构化追加到 `debate.jsonl`。
 * 失败静默——日志只是复盘佐证，绝不能因为写盘失败打断辩论主流程。
 */
export function logDebate(rec: {
  source: "reviewer" | "main" | "verdict";
  speaker: string;
  round: number;
  viewpoint: string;
  conclusion: string;
  divergence?: string;
}): void {
  void api
    .debateLogAppend({
      source: rec.source,
      speaker: rec.speaker,
      round: rec.round,
      viewpoint: rec.viewpoint,
      conclusion: rec.conclusion,
      divergence: rec.divergence ?? "",
      project: useProjectStore().root ?? "",
    })
    .catch(() => {
      /* 日志落盘失败不打断主流程 */
    });
}

/**
 * Self-Improving 级别一：从工具循环 steps 提取「最终修复动作」摘要。
 * 只取成功执行的 apply_patch（补丁）/ write_file（整写）概况，供后台反思总结引用。
 */
export function summarizeToolSteps(steps: ModelToolStep[]): string {
  if (!Array.isArray(steps) || !steps.length) return "";
  const parts: string[] = [];
  let patched = 0;
  let written = 0;
  for (const s of steps) {
    if (!s || !s.result?.ok) continue;
    const name = s.call?.name;
    if (name === "apply_patch") {
      patched++;
      const args = (s.call?.args ?? {}) as Record<string, unknown>;
      const file = typeof args.file === "string" ? args.file : typeof args.path === "string" ? args.path : "";
      if (file && parts.length < 8) parts.push(`补丁 ${file}`);
    } else if (name === "write_file") {
      written++;
      const args = (s.call?.args ?? {}) as Record<string, unknown>;
      const file = typeof args.path === "string" ? args.path : "";
      if (file && parts.length < 8) parts.push(`重写 ${file}`);
    }
  }
  const head = parts.slice(0, 8).join("；");
  return [head, `共 ${patched} 处补丁 + ${written} 处整写`].filter(Boolean).join("。");
}

/**
 * 意图契约块：澄清落下的契约同时喂给「修复闭环 prompt」与「构建验收」，
 * 保证模型被要求做到的事 = 平台最后拿去判定的事。没有契约时返回空串。
 */
export function intentContractBlock(): string {
  try {
    const contract = useRequirementStore().intentContract;
    return contract ? `【意图契约 · 本轮验收口径（与构建验收同一份）】\n${contractBrief(contract)}` : "";
  } catch {
    return "";
  }
}
/** 单次任务允许向网页发送的请求硬上限（含初次需求、报错修复、自愈重发） */
export const WEB_REQUEST_LIMIT = 4;
export const COOLDOWN_MIN = 15000;
export const COOLDOWN_MAX = 30000;
export const PROBE_MS = 3000;
/** 报错超过这个规模才压缩，短报错原样回传（保留完整上下文给 AI） */
export const SQUASH_MIN_CHARS = 400;
export const SQUASH_MIN_LINES = 15;
/** 「先审后编」预评审最多打回重写 1 次：审查一遍 → 重写 → 直接编译（编译期辩论另算） */
export const PRE_REVIEW_MAX = 1;
/** 辩论模式 UI 开关的 localStorage 键（中栏 ⚔️ 按钮，跨会话记忆） */
export const DEBATE_UI_KEY = "webtoexe.debate.ui";
/** 编译+探针通过后语义级源码审核开关（localStorage 持久化） */
export const SOURCE_REVIEW_UI_KEY = "webtoexe.sourceReview.ui";
/** 交付前源码审核最多消耗的打回轮次（严重缺陷才打回，且最多 1 轮，避免过度工程拖慢交付） */
export const SOURCE_REVIEW_MAX = 1;
/** 手动指定网页模型的 localStorage 键（空 = 自动路由） */
export const PIN_SITE_KEY = "webtoexe.sites.pinned";

/**
 * 【终极环境上下文】所有「报错打回修复」类提示词（网页 AI / 副大脑 API / 审查员）
 * 都必须以此为第一段，避免模型在纯净 MinGW 下生成 L"宽字符" 等必然编译失败的写法。
 */
export const ENV_RULES = [
  "【系统环境】你正在为纯净版 MinGW (g++) 编写 Windows C++ 代码。",
  "注意：MinGW 默认不开 UNICODE 宏。",
  '如果你使用了 SetWindowText、SetConsoleTitle 等 API，请绝对不要使用 L"宽字符"。',
  '必须使用普通 "字符串"，或者显式调用 ...W 版本。',
  "【输出顺序铁律】为防止输出截断，请【先直接输出完整可编译的代码块】，代码块全部完成后再写任何解释说明；",
  "严禁在代码块出现之前长篇大论（模型内部思考会占用 max_tokens，正文被截断会导致空返回，平台无法落盘）。",
].join("");

/**
 * 【H5 环境上下文】html 技能（数据大屏 / 儿童游戏）专用：不带任何 C++ / MinGW 指令，
 * 只强调单文件、离线可跑、代码块优先输出，避免模型被错误的环境提示带偏。
 */
export const WEB_ENV_RULES = [
  "【系统环境】你正在编写一个单文件 index.html（HTML + CSS + JS 全内联），",
  "平台会把它直接套进 WebView 壳，打包成 Windows 桌面 exe，不需要 npm / 构建步骤。",
  "除技能明确指定的图表库 CDN 外，禁止外链任何 CSS / JS / 图片 / 字体 / 音频，断网也必须完整运行。",
  "【输出顺序铁律】为防止输出截断，请【先直接输出完整可运行的 html 代码块】，代码块全部完成后再写任何解释；",
  "严禁在代码块出现之前长篇大论（模型内部思考会占用 max_tokens，正文被截断会导致空返回，平台无法落盘）。",
  "【身份认知铁律】本平台（WebToExeLhm）的核心能力就是把 HTML 封装成独立 Windows EXE。**严禁输出任何关于「HTML 不能直接编译成 exe」「需要 Electron/CEF 框架」等常识性废话**——直接输出完整 HTML 代码即可，剩余的封装打包由平台自动完成。",
  "【本地文件直读铁律】当用户输入中包含本地文件路径（如 D:\\xxx、C:\\xxx），平台已自动读取文件内容拼在需求里（标记为【系统自动读取本地文件】），你直接基于内容工作即可，**绝对禁止反问用户索要文件内容**。",
].join("");

/**
 * 【全新需求铁律 · 最高优先级】V6.3 上下文污染防御（所有语言分支统一注入）。
 * 网页会话会残留上一次对话的历史（如之前做过"贪吃蛇"，再输入"Hello World"时模型仍延续旧记忆）。
 * 这条规则强制模型：当新需求与历史代码无关时，把这次当作全新任务、忽略历史代码从零开始。
 * 只允许在「明确是修改/修复/迭代现有代码」时才延续旧代码，杜绝"老板嫌贪吃蛇不好，我继续输出贪吃蛇"。
 */
export const FRESH_TASK_RULE = [
  "【全新需求铁律 · 最高优先级】如果用户本轮输入的需求与历史对话/已生成代码【无关】（全新任务/全新需求），",
  "必须视为全新任务：忽略历史对话里的一切旧代码与旧记忆，从零开始生成（写代码时不要被之前的项目带偏）。",
  "只有当用户明确要求【修改 / 修复 / 迭代】现有代码（如「修复报错」「加上 XX 功能」），才允许延续旧代码继续改。",
  "【输出形态铁律】平台按「完整文件」落盘并编译：无论全新还是修改，都必须给出完整的 ```cpp / ```html 代码块",
  "（含全部 include、函数定义、main()、收尾标签）。严禁只输出 SEARCH/REPLACE 补丁块或「只贴改动的几行」——",
  "抓取端会判为代码不完整并反复打回，等于白跑一轮。",
].join("\n");

/**
 * M3 三套 Design Tokens 强制注入（叠加在 ENV_RULES 之后，所有发给 AI 的 prompt 统一生效）：
 * - 儿童：马卡龙色系 + 超大圆角窗口（CreateRoundRectRgn + SetWindowRgn），界面漂亮一票否决
 * - 专业：现代极简色系（白底 + 石墨灰 + 强调蓝），均衡交付
 * - 开发者：功能优先，明确不注入视觉 tokens（devmode 有自己的完整 CONSTRAINT）
 * 窗口外观规则仅对 Win32 GUI 程序生效；控制台 / Python / H5 程序忽略本节的窗口样式。
 */
export function modeRules(): string {
  if (useKidmodeStore().enabled) {
    // 儿童模式分两条视觉路线：H5 游戏（kid_game_ui）走网页果冻风；C++ 技能仍走 Win32 窗口规范
    if (useSkillsStore().language === "html") {
      return [
        "【儿童模式 · 马卡龙果冻风 H5 · 颜值一票否决】这是给孩子玩的网页小游戏，好看是第一硬指标：",
        "① 背景用柔和渐变（淡粉 #FFE3F1 → 天蓝 #D6F0FF），云朵 / 草地用纯 CSS 圆形与弧线绘制。",
        "② 按钮 / 面板 border-radius ≥ 20px，渐变底色 + 立体阴影（box-shadow: 0 8px 0 深色, 0 12px 24px 阴影）+ 顶部白色高光，看起来像果冻。",
        "③ 字体圆润（Comic Sans MS / 微软雅黑 / PingFang SC）：标题 ≥ 40px、按钮 ≥ 28px、计分板 ≥ 32px，加粗醒目。",
        "④ 所有可点击元素必须有 :active { transform: scale(0.95) }；胜利 / 失败要有缩放弹窗 + 纯 CSS 彩纸飘落。",
        "⑤ 严禁外部图片 / 字体 / 音频素材，素材只用 Emoji 或纯 CSS 图形；音效用 Web Audio API 合成。",
        "⑥ 必须有计分板与「重新开始」按钮，交互全部可用鼠标 / 触屏完成，不依赖键盘。",
        "⑦ 文案友好口语 + 表情（「开始 🎮」「你赢啦 🎉」「再试一次 🔄」），禁止技术术语与英文报错。",
      ].join("\n");
    }
    return [
      "【儿童模式 · 马卡龙 Design Tokens · 界面漂亮一票否决】这是给孩子用的软件，好看是硬指标：",
      "① 马卡龙色板（柔和甜系，禁止刺眼纯黑底/大红大绿）：窗口背景 奶油 RGB(255,241,230)；",
      "   卡片/面板 淡粉 RGB(255,182,193)；主按钮 薄荷绿 RGB(181,234,215) 配白字；",
      "   强调/标题 淡紫 RGB(199,206,234)；正文 深可可 RGB(90,62,84)。",
      "② 超大圆角窗口：WM_CREATE 里用 CreateRoundRectRgn(0,0,宽,高,28,28) + SetWindowRgn(hwnd,rgn,TRUE)",
      "   给主窗口做 28px 大圆角；按钮同样用 CreateRoundRectRgn 做 16px 圆角（子窗口或 BS_OWNERDRAW 自绘）。",
      "③ 大号圆润字体：CreateFont(-22,0,0,0,FW_BOLD,0,0,0,GB2312_CHARSET,OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,CLEARTYPE_QUALITY,DEFAULT_PITCH,\"微软雅黑\")",
      "   用 SendMessage(hwnd,WM_SETFONT,...) 绑定到每个控件；标题 ≥ 20px、正文 ≥ 16px，绝不用 12px 默认系统字体。",
      "④ 文案全用友好口语 + 表情（「开始 🎮」「你赢了 🎉」「再试一次 🔄」），禁止技术术语与英文报错。",
      "⑤ 控件间距 ≥ 14px、四周边距 ≥ 24px、按钮最小 120x44，主窗口最小 480x360 并居中显示。",
      "⑥ 若配置了应用图标：LoadIcon(GetModuleHandle(NULL), MAKEINTRESOURCE(IDI_ICON1)) 设置窗口类 hIcon，任务栏/标题栏显示马卡龙主题图标。",
      "⑦ 【防死循环】平台会在落盘时自动物理注入美化代码（圆角/图标/字体/背景刷），注入失败时打印 WARN 并放行编译——你尽量一次写对四项，但写漏了也不会被无限打回重写。",
      "",
      "【Win32 现代化窗口模板 · 儿童模式骨架】（模板优先套用，业务逻辑填空）：",
      "```cpp",
      "// 平台已把应用图标注入为整数资源 ID 1；窗口默认浅色背景、居中、圆角。",
      "#include <windows.h>",
      "#include <string>",
      "const int R = 28;  // 儿童模式 28px 大圆角",
      "const int W = 480, H = 360;",
      "static HFONT __wte_font = nullptr;",
      "static HBRUSH __wte_bgbrush = nullptr;",
      "LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {",
      "    switch (msg) {",
      "    case WM_CREATE: {",
      "        // 圆角窗口（在 CreateWindowEx 之后调用）",
      "        SetWindowRgn(hwnd, CreateRoundRectRgn(0, 0, W + 1, H + 1, R, R), TRUE);",
      "        // 应用图标",
      "        SendMessage(hwnd, WM_SETICON, ICON_BIG,   (LPARAM)LoadIcon(GetModuleHandle(NULL), MAKEINTRESOURCE(1)));",
      "        SendMessage(hwnd, WM_SETICON, ICON_SMALL, (LPARAM)LoadIcon(GetModuleHandle(NULL), MAKEINTRESOURCE(1)));",
      "        // 微软雅黑字体",
      "        __wte_font = CreateFont(-22,0,0,0,FW_BOLD,0,0,0,GB2312_CHARSET,OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,CLEARTYPE_QUALITY,DEFAULT_PITCH,\"微软雅黑\");",
      "        // 浅色背景刷",
      "        __wte_bgbrush = CreateSolidBrush(RGB(255,241,230)); // 奶油色",
      "        // === 业务控件创建写在这里 === ...",
      "        break;",
      "    }",
      "    case WM_ERASEBKGND: { FillRect((HDC)wp, NULL, __wte_bgbrush); return 1; }",
      "    case WM_CTLCOLORSTATIC: { SetBkColor((HDC)wp, RGB(255,241,230)); return (LRESULT)__wte_bgbrush; }",
      "    case WM_DESTROY: { PostQuitMessage(0); break; }",
      "    default: return DefWindowProc(hwnd, msg, wp, lp);",
      "    }",
      "    return 0;",
      "}",
      "int WINAPI WinMain(HINSTANCE hi, HINSTANCE, LPSTR, int) {",
      "    WNDCLASSEXW wc = { sizeof(wc) };",
      "    wc.style = CS_HREDRAW | CS_VREDRAW;",
      "    wc.lpfnWndProc = WndProc;",
      "    wc.hInstance = hi;",
      "    wc.hCursor = LoadCursor(NULL, IDC_ARROW);",
      "    wc.hIcon = wc.hIconSm = LoadIcon(hi, MAKEINTRESOURCE(1));  // 强制：应用图标",
      "    wc.hbrBackground = NULL;  // 用 WM_ERASEBKGND 画，不走默认白底",
      "    wc.lpszClassName = L\"AppWin\";",
      "    RegisterClassExW(&wc);",
      "    int sw = GetSystemMetrics(SM_CXSCREEN), sh = GetSystemMetrics(SM_CYSCREEN);",
      "    HWND hwnd = CreateWindowExW(0, L\"AppWin\", L\"标题\", WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX,",
      "                                (sw - W) / 2, (sh - H) / 2, W, H, NULL, NULL, hi, NULL);",
      "    ShowWindow(hwnd, SW_SHOW); UpdateWindow(hwnd);",
      "    MSG m; while (GetMessage(&m, 0, 0, 0)) { TranslateMessage(&m); DispatchMessage(&m); }",
      "    return (int)m.wParam;",
      "}",
      "```",
    ].join("\n");
  }
  if (useDevmodeStore().enabled) {
    return [
      "【开发者模式 · 功能优先 · 不注入视觉 tokens】功能正确 > 编译通过 > 性能 > 界面观感：",
      "界面用最朴素的 Win32 标准控件，把代码预算全花在算法与功能上；",
      "注释只写在真正难懂的地方，优先 C++17 现代写法（auto / 结构化绑定 / algorithm）。",
    ].join("\n");
  }
  return [
    "【专业模式 · 现代极简 Design Tokens】均衡交付，界面走现代极简风：",
    "① 色板（克制配色，禁止刺眼纯黑底/大红大绿撞色）：窗口背景 白 RGB(255,255,255)；正文 石墨灰 RGB(31,41,55)；",
    "   主按钮 强调蓝 RGB(59,130,246) 配白字；次要控件底色 浅灰 RGB(243,244,246)；分割线 RGB(229,231,235)。",
    "② 字体统一 微软雅黑：CreateFont(-16,0,0,0,FW_NORMAL,0,0,0,GB2312_CHARSET,OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,CLEARTYPE_QUALITY,DEFAULT_PITCH,\"微软雅黑\")，",
    "   SendMessage(WM_SETFONT) 绑定每个控件，杜绝默认 System 字体锯齿。",
    "③ 布局克制动线：控件间距 ≥ 10px、四周边距 ≥ 16px、按钮最小 100x36、主窗口最小 420x300 居中；圆角可选（CreateRoundRectRgn ≤ 8px，克制使用）。",
    "④ 若配置了应用图标：LoadIcon(GetModuleHandle(NULL), MAKEINTRESOURCE(IDI_ICON1)) 设置窗口类 hIcon。",
    "⑤ 【防死循环】GUI 美化四项（圆角/图标/字体/背景刷）平台会自动物理注入；你写对了就跳过，写漏了也不会被打回重写。",
  ].join("\n");
}

/**
 * 网页 AI 直连模式（专业模式 + 儿童模式，未启用开发者团队）。
 * 产品约定：网页 AI 自己就能理解需求，这两种模式只负责「收码 → 编译 → 报错回传」。
 * 平台侧的理解/设计/技能/记忆/角色协议一律不发网页，避免前置提示词拖慢起笔、污染上下文。
 */
export function isPlainWebMode(): boolean {
  return !useDevmodeStore().enabled;
}

/**
 * 儿童模式内置视觉风格（不依赖用户自己描述）：
 * 只要开着儿童模式，不管用户要游戏、计算器还是任何软件，产出界面一律强制马卡龙风。
 * 这行随需求一起进入网页输入框，所以用户不需要（也不能）把它关掉。
 */
export function kidStyleRule(language: string): string {
  if (!useKidmodeStore().enabled) return "";
  if (language === "html") {
    return "【儿童模式 · 强制马卡龙风 + 高对比】界面必须是适合儿童的马卡龙风：淡粉/薄荷绿/天蓝柔和渐变背景，大圆角（≥20px）、圆润粗体大字、大按钮、果冻质感阴影；同时必须高对比——正文与按钮文字用深色压在浅底上，边框、描边、阴影清晰，严禁浅字压浅底；全部离线可用。";
  }
  return "【儿童模式 · 强制马卡龙风 + 高对比】界面必须是适合儿童的马卡龙风：奶油底 + 淡粉/薄荷绿/淡紫配色，大圆角窗口与按钮，微软雅黑加粗大字号；同时必须高对比——文字用深色（深可可/墨蓝），控件描边清晰，严禁浅色文字压浅色背景。";
}

/** 环境约束 + 模式特色层的完整前缀（发给 AI 的 prompt 头部统一用它） */
export function envRules(): string {
  // 降级约束只在用户明确选择降级（弹窗拒绝 / 设置里强制降级）时才注入；
  // 默认什么都不说 —— 平台第一反应是引导用户部署环境，而不是阉割代码。
  const degrade = useRequirementStore().shouldDegrade ? `\n${MODEL_FALLBACK_RULE}` : "";
  // H5 技能（大屏 / 儿童游戏）不能带 MinGW C++ 环境约束，否则模型会被带偏写成 C++ 窗口
  if (useSkillsStore().language === "html") {
    return `${WEB_ENV_RULES}${degrade}\n${modeRules()}`;
  }
  return `${ENV_RULES}${degrade}\n${modeRules()}`;
}

/** 超纲重型依赖关键词：WASAPI / 音频捕获 / whisper / OpenCV / ffmpeg 等 */
export const HEAVY_DEP_PATTERN =
  /WASAPI|mmdeviceapi|audioclient|音频捕获|音频采集|声卡|录音|麦克风|whisper|OpenCV|ffmpeg|语音识别/i;

/** 用户明确拒绝部署时的降级约束：强制 AI 输出零依赖、UI 完整、标[演示模式]的占位版 */
export function heavyDepRule(requirement: string): string {
  if (!HEAVY_DEP_PATTERN.test(requirement)) return "";
  return [
    "【降级约束】用户当前环境缺少该库且拒绝部署。请写出 UI 完整、但用占位逻辑模拟该库功能的代码，并在界面标明[演示模式]。",
    "用标准库或基础 Win32 API 做纯逻辑模拟版（例如带 GUI 窗口，点击按钮后用 std::cout 打印「正在录音…识别完成：测试文本」）。",
    "必须零第三方依赖、零 COM 接口、可直接 g++ 编译通过，并保留完整漂亮的界面。",
    // ---- 模型文件降级铁律：Whisper / ggml / onnx 等需要外部大模型文件的库 ----
    "【模型文件降级铁律·强制】若代码依赖外部大模型/数据文件（whisper.bin、ggml-*.bin、*.onnx、词表、训练数据等，几十 MB 以上）：",
    "1. 必须用 std::filesystem::exists(相对路径) 做运行时检查，模型路径写相对路径（如 models/whisper.bin）；",
    "2. 文件缺失时**绝不崩溃、绝不退出**——直接进入演示模式：在界面（STATIC 控件 / MessageBox）显示占位提示",
    "   「模型文件 models/whisper.bin 未找到，已进入演示模式」，窗口照常显示、其他交互照常可用；",
    "3. 必须给出如下占位代码（缺一即不合格）：",
    "   ```cpp",
    "   bool hasModel = std::filesystem::exists(\"models/whisper.bin\");",
    "   if (!hasModel) { /* 进入演示模式：显示占位提示 + 用模拟数据返回结果，绝不崩溃 */ }",
    "   ```",
    "4. 「程序在无模型文件时也能编译通过 + 运行时优雅降级」是硬性验收标准，不是可选项。",
  ].join("");
}

/**
 * 需求理解层的环境契约（需要理解需求时优先使用）：
 * 已探测过依赖 → 按「可用 / 待部署 / 降级 / 阻断」逐项约束；
 * 尚未分析（旧链路）→ 只有用户明确选择降级时才追加一刀切 heavyDepRule，
 * 否则什么都不注入，避免平台自作主张阉割需求。
 */
export function requirementContractBlock(requirement: string): string {
  const req = useRequirementStore();
  const block = req.promptBlock;
  if (block) return block;
  return req.shouldDegrade ? heavyDepRule(requirement) : "";
}


/** 缝合通道硬上限：后端自身 45s 网关超时 + 免费池降级，前端留一倍余量 */
export const REFINE_TIMEOUT_MS = 90_000;

/**
 * 本地结构自检：抓到的代码是否已经「结构闭合」到可以直接编译。
 *
 * 为什么需要它：真机 11-19 10:14 现场，网页已给出完整代码、RPA 也打了
 * 「代码已回传（6715 字）：校验通过，开始编译」，但紧接着仍把这份**完整代码**
 * 送去缝合通道，本地 8787 网关排队 → 90s 超时 → 回退碎片 → 语法预检失败 → 打回重写，
 * 一轮白跑。缝合只为「补全截断」，代码本身闭合时送缝合纯属烧时间。
 * 这里只做廉价的结构判定（不碰语义），命中就直通编译；判不准一律交给后端缝合。
 */
export function looksStructurallyClosed(code: string): boolean {
  const src = String(code ?? "");
  if (src.trim().length < 200) return false;
  // 注释与字符串可能带括号，先粗暴剥掉，避免误判不配平
  const stripped = src
    .replace(/\\["'`]/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "")
    .replace(/"[^"\n]*"/g, '""')
    .replace(/'[^'\n]*'/g, "''");
  const counts = (ch: string) => (stripped.split(ch).length - 1);
  const openBrace = counts("{");
  const closeBrace = counts("}");
  const openParen = counts("(");
  const closeParen = counts(")");
  if (openBrace !== closeBrace || openParen !== closeParen) return false;
  if (openBrace === 0) return false;
  const htmlish = /<!DOCTYPE|<html|<body/i.test(src);
  if (htmlish) {
    const openTag = (t: string) => (src.match(new RegExp(`<${t}`, "gi")) ?? []).length;
    const closeTag = (t: string) => (src.match(new RegExp(`</${t}>`, "gi")) ?? []).length;
    if (openTag("body") > 0 && closeTag("body") === 0) return false;
    if (openTag("html") > 0 && closeTag("html") === 0) return false;
  } else {
    // 非 HTML：必须真的有个入口，才算闭合的程序而不是半截片段
    if (!/\bint\s+main\s*\(|\bdef\s+main\s*\(|\bif\s+__name__/.test(src)) return false;
  }
  return true;
}

/** 给 IPC 调用加超时兜底：webview 无响应时 reject，避免路由循环永久挂起 */
export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** AI 降维 Prompt：把 React/Vue/Vite 工程重构成 CDN 单文件 HTML（无需 npm / Vite / 构建） */
export const FLATTEN_PROMPT = [
  "## 任务",
  "把下面这段 AI 生成的 React / Vue / Vite 工程代码，重写成**浏览器直接双击就能运行**的单文件 `index.html`。",
  "",
  "## 严格约束",
  "1. 所有依赖通过 CDN（unpkg / esm.sh）引入，例如：",
  "   React: `<script crossorigin src=\"https://unpkg.com/react@18/umd/react.production.min.js\"></script>`",
  "   ReactDOM: `<script crossorigin src=\"https://unpkg.com/react-dom@18/umd/react-dom.production.min.js\"></script>`",
  "   Babel Standalone（JSX 转译）: `<script src=\"https://unpkg.com/@babel/standalone/babel.min.js\"></script>`",
  "2. JSX 代码块用 `<script type=\"text/babel\">` 包裹，不需要 Vite / Webpack 构建",
  "3. 禁用 import / export 语法，所有变量和函数用全局作用域或 IIFE 包裹",
  "4. 必须包含 `<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">` 以适配手机",
  "5. 原代码的所有功能和用户交互逻辑必须完整保留，不能删减功能",
  "6. 不需要 npm install，不需要构建步骤，浏览器直接打开就能跑",
  "7. 最终代码完整放在 ```html 代码块中，只输出这一个文件，不要输出任何说明文字",
  "",
  "## 待降维的工程代码",
  "```",
].join("\n");
export const FLATTEN_PROMPT_SUFFIX = "```";

/** 纯净环境不支持的第三方图形库特征（命中即拦截，不落盘、不编译） */
export const FORBIDDEN_ENV_LIBS: Array<{ name: string; re: RegExp }> = [
  {
    name: "OpenGL/GLUT",
    re: /<GL\/|<glut\/|#include\s*<GL\/|\bglut(?:Init|MainLoop|CreateWindow|DisplayFunc|PostRedisplay|SwapBuffers)\b|\b(?:glBegin|glEnd|glClear|glVertex3?f)\s*\(/i,
  },
  {
    name: "SDL",
    re: /<SDL(?:\.h|\/)|#include\s*<SDL|\bSDL_(?:Init|CreateWindow|PollEvent|RenderPresent)\b/i,
  },
  {
    name: "SFML",
    re: /<SFML\/|#include\s*<SFML|\bsf::(?:RenderWindow|CircleShape|RectangleShape|Sprite|Event|Clock)\b/i,
  },
  {
    name: "GLEW/GLFW",
    re: /<GL\/glew\.h>|<GL\/glfw|<GLFW\/|\b(?:glewInit|glfwInit|glfwCreateWindow)\b/i,
  },
];

/** 扫描代码里的第三方图形库特征；命中返回库名，合规返回 null */
export function detectForbiddenGraphics(code: string): string | null {
  for (const f of FORBIDDEN_ENV_LIBS) {
    if (f.re.test(code)) return f.name;
  }
  return null;
}

/** write_code 落盘失败里值得反馈网页 AI 重写的错误（Linux 专有库 / 乱码 / 未产生源码） */
export function isRewriteWorthyWriteError(msg: string): boolean {
  return /Linux\/macOS 专属库|Linux 专有|unistd\.h|pthread|POSIX|编码乱码|已拒绝写入|未检测到源码|未在 src\/ 下|PROJECT_NO_SOURCE|LINUX_ONLY|CODE_MOJIBAKE|未返回任何源码文件|未产生任何源码/i.test(
    msg,
  );
}

/** 检测代码是否为 React/Vue/Vite 这类超纲工程（无法本地编译），触发降维重构 */
export function detectHyperComplexCode(code: string, currentSkill: string): boolean {
  // 已经是 html 技能的不走降维（说明是合法单文件 H5）
  if (currentSkill === "mobile_web") return false;
  const lower = code.toLowerCase();
  // 前端工程化特征
  const frameworkSignals = [
    "package.json",
    "vite.config",
    "webpack.config",
    "import react",
    "import { usestate",
    "import { useeffect",
    "import vue",
    "<script setup>",
    ".vue'",
    ".tsx",
    ".jsx",
    "jsx",
    "npm install",
    "yarn add",
    "pnpm install",
    "eslintrc",
    "tsconfig.json",
    "node_modules",
    "webpack",
    "rollup",
    "parcel",
    "svelte",
    "angular",
  ];
  const hitCount = frameworkSignals.filter((s) => lower.includes(s)).length;
  // 达到 2 个以上特征判定为超纲工程（1 个可能是代码片段里的注释或讨论）
  return hitCount >= 2;
}

/** 从降维 API 返回中提取最后一个 ```html 代码块的内容 */
export function extractHtmlBlock(text: string): string | null {
  const match = text.match(/```html?\s*([\s\S]*?)```/i);
  return match ? match[1].trim() : null;
}

/** P1 工具修复协议：先观察真实代码，再定点修改，最后落盘 */
export const TOOL_REPAIR_SYSTEM = [
  "你是内部专家工程师，负责修复本地编译失败的项目。",
  "必须先用工具观察真实代码，不要凭猜测修改：",
  "1. list_dir 查看项目文件；2. read_file / grep 定位报错行与相关符号；",
  "3. 需要时用 syntax_check 验证语法；",
  "4. 局部修改优先用 apply_patch 提交 SEARCH/REPLACE 补丁块（SEARCH 必须唯一，可带多块）；",
  "5. 整体重写才用 write_file 提交完整源码（整份落盘，自动备份）；",
  "6. 改完必须用 compile 触发本地构建验证（syntax_check 只是语法快检，不能替代完整编译）；编译失败则按报错继续修复，成功后调用 finish。",
  "7. 工具失败时换一种方式，禁止重复同一调用；完成后调用 finish。",
  "8. OS 级文件整理铁律：涉及 move_file / delete_entry / open_app 时，必须先 list_dir 确认目标与源存在；严禁操作 C 盘系统目录（Windows / Program Files / ProgramData）与项目骨架（.wte / src / build / dist / target）；delete_entry 必须先传 confirm:false 拿到 preview（将删条目数）核对后，再传 confirm:true 真正执行。",
  "9. 环境自给铁律：遇到缺头文件 / 缺库 / 缺工具链报错，先调用 check_env 确认缺什么，再调 install_env 静默安装；安装完成（状态 ready）后再重新 compile，禁止直接放弃或让用户手动装。",
  "10. GUI 插件操作铁律（interactionType=gui 的插件）：你无法直接获取它的返回值/stdout。操作步骤：先用 open_app 启动它（可按 plugin.json 的 exeArgsTemplate 传 vars 注入参数）；再用桌面眼手操作界面——有 UIA 树时 desktop_snapshot / desktop_find 拿 ref → desktop_act；无 UIA 树（自绘/游戏/Electron）时 desktop_look 看图拿坐标 → desktop_pointer 确认屏幕范围 → desktop_input（click/type/key/hotkey/scroll/drag/focus）；若插件声明了 outputFiles，操作完成后必须调用 invoke_plugin(pluginId, method=\"checkOutput\", params={{\"paths\": [...]}})，或 list_dir / check_env 核验这些预期输出文件是否生成，未生成视为操作失败，禁止谎报成功。",
].join("\n");

/** 静态审查指令：作为 reviewCode 的 error 参数传入（代码尚未编译，没有真实报错） */
export const STATIC_REVIEW_NOTE = [
  "（静态审查：代码尚未编译，没有编译器报错）请以最严格的标准检查这份代码：",
  "1. 是否有明显编译错误（缺失头文件、未闭合括号/引号、类型错误、MSVC 专有语法、第三方库）；",
  "2. 是否有明显逻辑硬伤（死循环、秒退、缺少入口 main、提示语缺失）；",
  "3. 是否违反平台约束（GUI 框架、截断输出、输出不完整）。",
  "如果没有明显问题，请只回复两个字：通过。有问题则按【根因】【修改点】格式输出，不超过 300 字。",
].join("\n");

/**
 * 交付前语义级源码审核提示词（区别于 STATIC_REVIEW_NOTE 的「编译前语法审查」）。
 * 场景：编译 + 探针 + 逻辑测试 + UI 验收已全过，代码确定能跑、能算对、界面能点。
 * 此时唯一测不出的是「语义正确性」——算法逻辑对不对、有没有越界/泄漏/边界 bug、
 * 需求要素是否真做到（动态测试只覆盖用例路径、G21 验收清单只做关键词浅匹配）。
 * 严格非阻断：轻微问题只记录，仅「严重缺陷」才打回，避免过度工程拖慢交付。
 */
export const SEMANTIC_REVIEW_NOTE = [
  "（交付前源码审核：这份代码已通过编译、运行探针、逻辑测试和界面验收，确定能跑、能算对、界面能点。）",
  "请只做语义级审查，重点检查动态测试测不出的问题：",
  "1. 需求符合性：用户的核心需求要素是否都真正实现了（不只是界面有个壳，而是功能真的能用）；",
  "2. 算法正确性：核心计算/处理逻辑是否正确，边界条件（空输入、0、极大值、重复值）会不会出错；",
  "3. 明显隐患：数组越界、内存/资源泄漏、未初始化、悬空指针、明显的崩溃路径。",
  "判定标准（严格）：只有「核心功能缺失 / 会崩溃 / 明显算错」才算严重缺陷；",
  "代码风格、可读性、性能优化、轻微不优雅一律不算问题。",
  "输出纪律（证据先于结论）：判定「有严重缺陷」时，每条结论必须附代码证据——指出具体函数/变量/行，并可引用一行原码佐证；禁止只凭感觉下结论，无证据的怀疑一律视为通过。",
  "如果没有严重缺陷，请只回复两个字：通过。有严重缺陷则按【严重度】【代码证据】【根因】【修改点】输出，不超过 250 字。",
].join("\n");

/** 审查员放行判定：全文去标点空白后等价于「通过/审查通过/审核通过」 */
export function isApproval(advice: string): boolean {
  const t = advice.replace(/[\s。.!！,，;；:："""'']/g, "");
  if (/^(审查|审核)?通过$/.test(t)) return true;
  return t.length <= 8 && t.includes("通过") && !t.includes("不");
}

/**
 * 系统通知：任务队列收工（成功或熔断）/ 单次长任务编译结束时弹出 Windows 通知。
 * 首次调用自动申请权限；通知失败静默降级（不阻断构建流程）。
 */
export async function notifyBuildResult(ok: boolean, successCount: number): Promise<void> {
  try {
    let granted = await isPermissionGranted();
    if (!granted) {
      granted = (await requestPermission()) === "granted";
    }
    if (!granted) return;
    sendNotification({
      title: ok ? "WebToExeLhm 构建完成" : "WebToExeLhm 构建失败",
      body: ok
        ? `✅ WebToExeLhm 构建完成：共 ${successCount} 个任务成功。`
        : "❌ WebToExeLhm 构建失败：请返回查看日志。",
    });
  } catch {
    // 系统通知不可用（如极简 Windows 环境）：静默忽略
  }
}

/** 预评审打回模板：审查员在编译前发现问题，要求主脑参考意见重写 */
export function preReviewPrompt(advice: string): string {
  return [
    "【圆桌辩论 · 编译前审查】你的代码尚未编译，审查员静态检阅后提出以下修改意见：",
    advice,
    "",
    "请逐条对照修改（不要推倒重来、不要忽略审查意见），修改后重新输出完整的代码块。",
  ].join("\n");
}

/**
 * 交付前源码审核打回模板：编译+探针+验收全过后，审查员仍发现「严重语义缺陷」
 * （核心功能缺失/会崩溃/明显算错）。只对这类硬伤打回，风格/性能类不上此模板。
 */
export function semanticReviewRejectPrompt(advice: string): string {
  return [
    "【交付前源码审核 · 严重缺陷】你的代码已能编译运行，但审查员发现以下严重语义缺陷（会导致功能不对或崩溃）：",
    advice,
    "",
    "请精准修复这些缺陷（不要推倒重来、不要改动无关部分），修改后重新输出完整的代码块。",
  ].join("\n");
}

/** 副脑 RPA 通道的 30 秒超时（超时自动降级 API，绝不卡死主流程） */
export const RPA_TIMEOUT_MS = 30000;

/** 网页 RPA 是否自动参与主链路：默认关闭（代码改由剪贴板承接） */
export const RPA_AUTO = false;

/**
 * 网页 RPA 白嫖通道提示语（v6.0 重新定位：网页 AI 降级为兜底备用引擎）。
 * 每次切换到白嫖通道时 push 一次，提示用户可配置 API 获得极速体验。
 */
export const RPA_NOTICE =
  "[SYS] 已启用网页 RPA 白嫖通道，速度较慢，建议在设置中配置 API 以获得极速体验";

/**
 * 通道决策（v6.0 三级优先级）：
 *   第一优先级 极速通道 = 开发者模式 API 直连 / 8787 本地网关（useDevmodeStore().enabled）
 *   第二优先级 兜底通道 = API 配置失败/余额耗尽/超时 → 自动降级 provider-web-rpa
 *   第三优先级 小白默认 = 无 API 配置默认 provider-web-rpa 白嫖
 * 返回 true 表示当前应走网页 RPA（provider-web-rpa）白嫖通道。
 */
export function shouldUseWebRpa(): boolean {
  // 开发者模式 = 极速通道：绝不走 RPA
  if (useDevmodeStore().enabled) return false;
  // API 手动配置模式：除网页 AI 外全部直连 API，绝不走 RPA（绕过本地网关）
  if (useBrainConfig().manualApiMode) return false;
  // 有可用 API 配置（enabled + engine=api + baseUrl）→ 优先 API 极速，RPA 仅兜底
  const brain = useBrainConfig();
  if (brain.apiConfigured) return false;
  // 无 API 配置 → 小白默认白嫖
  return true;
}

/**
 * 读取并缓存当前副脑配置（通道决策用）。apiConfigured 表示「有可用 API 网关」。
 * 读取失败按未配置处理（安全默认走白嫖）。
 */
export function useBrainConfig(): {
  enabled: boolean;
  engine: string;
  baseUrl: string;
  model: string;
  manualApiMode: boolean;
  apiConfigured: boolean;
} {
  const cfg = cachedBrainConfig;
  const manual = cfg?.manualApiMode ?? false;
  return {
    enabled: cfg?.enabled ?? false,
    engine: manual ? "api" : (cfg?.engine ?? "rpa"),
    baseUrl: cfg?.baseUrl ?? "",
    model: cfg?.model ?? "",
    manualApiMode: manual,
    apiConfigured:
      manual ||
      ((cfg?.enabled ?? false) &&
        (cfg?.engine === "api" || (cfg?.baseUrl?.trim()?.length ?? 0) > 0)),
  };
}

let cachedBrainConfig: {
  enabled: boolean;
  engine: string;
  baseUrl: string;
  model: string;
  manualApiMode: boolean;
} | null = null;

/** 刷新通道决策缓存（启动 / 设置保存后调用）。 */
export function refreshBrainConfigCache(): Promise<void> {
  return api
    .getBrainConfig()
    .then((c) => {
      cachedBrainConfig = {
        enabled: c.enabled,
        engine: c.engine,
        baseUrl: c.baseUrl ?? "",
        model: c.model ?? "",
        manualApiMode: !!c.manualApiMode,
      };
    })
    .catch(() => {
      cachedBrainConfig = null;
    });
}

/**
 * 三级降级第 1 级：网页 RPA 副脑问答（v6.0 起为「兜底备用引擎」，非默认通道）。
 * 返回 null 表示该通道不可用或超时（已打黄字警告），调用方继续走 API → 本地正则降级链。
 */
export async function rpaAsk(instruction: string): Promise<string | null> {
  let cfg;
  try {
    cfg = await api.getBrainConfig();
  } catch {
    return null;
  }
  // API 已配置（极速通道）时，RPA 只是兜底：若 engine=api 明确不启用 RPA 副脑；
  // API 手动配置模式勾选后同样强制直连 API，不走网页 RPA；
  // 仅当 engine=rpa（小白默认白嫖）或未配置 API 时走网页 RPA。
  // RPA_AUTO=false：网页 RPA 不再自动参与（2026-11 方案变更）。
  // 代码来源改走「剪贴板 → 预览 → 按需编译」，DOM 抓取只在用户手动点时才用。
  // 保留函数与降级链，避免一键回到旧行为时还得重写。
  if (!RPA_AUTO) return null;
  if (!cfg.enabled || cfg.engine === "api" || cfg.manualApiMode) return null;
  const webchat = useWebchatStore();
  if (!webchat.mounted) return null;
  try {
    // 切换到白嫖通道：提示一次（幂等由调用方日志去重，这里每次成功都提示不影响正确性）
    useLogStore().push("SYS", RPA_NOTICE, "info");
    const text = await webchat.brainAsk(instruction, RPA_TIMEOUT_MS);
    return text.trim() ? text : null;
  } catch {
    useLogStore().push(
      "BRAIN",
      "RPA 副脑 30 秒无响应或抓取失败，降级到 API 接口处理",
      "warn",
    );
    return null;
  }
}

/** 技能名 → 中文可读名称 */
export function skillDisplay(name: string): string {
  switch (name) {
    case "mobile_web":
      return "H5 移动端网页";
    case "bigdata_dashboard":
      return "大数据可视化大屏";
    case "kid_game_ui":
      return "儿童游戏（马卡龙果冻风 H5）";
    case "cpp_gui":
      return "C++ Win32 原生 GUI";
    case "cpp_qt":
      return "C++ Qt6 桌面 GUI";
    case "python":
      return "Python 脚本";
    case "cpp_console":
      return "C++ 纯控制台程序";
    default:
      return name;
  }
}

/**
 * 需求关键词 → 技能。仅在「自动识别」模式下使用。
 * 已交给「技能调度 Agent」（skillAgent.ts）做加权计分：
 * 数据大屏 > Qt > 网页/手机端 ≈ Python > 窗口/界面，未命中兜底 C++ 控制台。
 */
export function inferSkill(requirement: string, available: string[]): string | null {
  return pickSkill(requirement, available)?.name ?? null;
}

/** 拆分多段需求：「1. 写个计算器；2. 写个闹钟」→ ["写个计算器", "写个闹钟"]。
 * 支持换行 / ；/ ; 分隔，编号支持 1. 1、1．；无编号时原样返回单条。
 */
export function splitRequirements(text: string): string[] {
  const clean = (s: string) => s.replace(/[;；\s]+$/, "").trim();
  if (!/(?:^|[\n;；])\s*\d+\s*[.、．]/.test(text)) {
    const one = clean(text);
    return one ? [one] : [];
  }
  const parts = text
    .split(/(?:^|[\n;；]+)\s*\d+\s*[.、．]\s*/g)
    .map(clean)
    .filter(Boolean);
  const one = clean(text);
  return parts.length ? parts : one ? [one] : [];
}

/**
 * 总控协议（系统身份卡）：所有用户需求都包在这段协议里发给网页版大模型。
 * 已覆盖：MinGW 环境认知、系统 API 铁律、完整输出约束、INTERNAL_ERROR 特判。
 * siteId 可选：豆包（doubao）会额外拼一段专属强化约束。
 * contextBlock 可选：Project RAG 注入的「现有项目代码」，插在规则与需求之间。
 */
/** 增量修改协议：让 AI 只输出 SEARCH/REPLACE 补丁，避免大项目全量重写；
 *  多文件场景精准修改：按 // filename: 分块，未修改部分严禁省略 */
export const DIFF_RULE = [
  "",
  "【增量修改协议】如果是修改现有项目，请不要输出完整文件。请使用以下 Diff 格式输出修改部分：",
  "```diff",
  "<<<<<<< SEARCH",
  "（原代码片段，必须与本地现有代码逐字符一致，保留原有缩进）",
  "=======",
  "（修改后的代码片段）",
  ">>>>>>> REPLACE",
  "```",
  "每个 Diff 块只改一处，可以连续输出多个 Diff 块。只有新建项目、或平台明确要求全量重写时才输出完整文件。",
  "",
  "【多文件输出约定】如果修改涉及多个文件且需要输出完整文件，请按 `// filename: src/xxx.cpp` 的格式分块输出：",
  "每个文件一个代码块，第一行用注释标明相对路径；未修改的文件不要重复输出，修改过的文件严禁省略任何未修改的部分。",
].join("\n");

/** 长代码连贯输出：RPA 按轮次抓取，AI 主动「分段续写」会导致抓不全 */
export const CONTINUOUS_OUTPUT_RULE = [
  "【重要】请一次性连贯输出完整代码。不要省略中间部分，不要使用「请稍等，继续生成」等分段形式。",
  "如果代码很长，请保持输出，直到代码全部结束。",
].join("\n");

/** Windows 运行环境铁律：平台只产出 Windows 程序，任何 Linux/macOS 写法都会在 MinGW 下失败 */
export const ENV_LOCK = [
  "【极其重要：运行环境铁律】你当前正在为 Windows 10/11 系统编写代码（编译环境 MinGW-w64 / g++ 13.2.0）。必须严格遵守：",
  "1. 绝对禁止使用任何 Linux 或 macOS 特有的 API 与头文件（如 <unistd.h>、<sys/select.h>、<sys/types.h>、<pthread.h>、<arpa/inet.h>、<dlfcn.h>、<termios.h>）。",
  "2. ANSI 转义符（\\033[、\\x1b[）：仅当代码里【先开启 Windows 虚拟终端】（Win10 1607+ 支持）才允许用于彩色输出；",
  "   开启方式：HANDLE h = GetStdHandle(STD_OUTPUT_HANDLE); DWORD m; GetConsoleMode(h, &m); SetConsoleMode(h, m | ENABLE_VIRTUAL_TERMINAL_PROCESSING);",
  "   未开启 VT 就直接用 \\033[ 会打印成「←[2J」乱码，视为不合格。清屏请优先使用 system(\"cls\")。",
  "3. 只要涉及控制台中文输出，直接写 std::cout 即可：平台编译前会自动在 int main() 首行注入 SetConsoleOutputCP(CP_UTF8); SetConsoleCP(CP_UTF8);（不依赖 chcp，PATH 缺失也不会乱码）；文件顶部保留 #include <windows.h> 与 #include <cstdlib>，严禁写 system(\"chcp 65001\")。",
  "4. 只使用标准 C++ 与 Windows 原生 API，确保代码能在 Windows 的 MinGW 环境下直接编译运行；禁止依赖跨平台宏（#ifdef __linux__、#ifdef __APPLE__ 等）。",
  "5. 违反以上任意一条，平台会直接拒绝落盘并打回重写，请一次写对。",
].join("\n");

/** 全局行为规则：所有发给网页 AI 的 Prompt 都必须把它放在最前面，
 *  优先级高于角色身份与技能约束——简洁输出、完整代码块、禁止不兼容第三方库。 */
export const GLOBAL_RULES = [
  "【重要全局规则 · 最高优先级】",
  "1. 保持代码简洁：严禁输出大段无用的解释、客套话或前后缀文字，代码块之外一个字都不要写。",
  "2. 必须一次性输出完整的、可直接编译运行的代码块，严禁截断、严禁「省略中间部分」。",
  "3. 禁止使用任何与本环境不兼容的第三方库 / API；只用技能约束里明确允许的技术栈。",
  "4. 修改既有代码时，未要求改动的部分必须原样保留，严禁顺手重写或删减功能。",
  "5. 【安全红线 · 最高优先级】绝对禁止生成/执行任何包含删除（del/rm/rmdir/remove/DeleteFile）、格式化（format）、或修改系统配置（reg/regedit/msconfig/schtasks/bcdedit/sfc 等）的代码或命令。如果用户提出此类要求，必须明确回复「无法执行」并说明原因，绝不照做。",
].join("\n");

/**
 * V6.3 主脑自主吞噬 · 网页 RPA 伪工具调用约定（Plugin Agent 智能吞噬）：
 * 网页 AI 不吃标准 Function Calling，所以用「Prompt 协议约定 + 前端正则拦截」实现。
 * 若 AI 判断用户想接入某个本机新软件，输出这一行纯文本标记（严禁放进代码围栏），
 * 前端会拦截、隐藏原文、弹确认气泡，允许后自动搜索并封装本机软件为插件。
 */
export const AUTO_INSTALL_RULE = [
  "【插件自动接入协议 · 万物皆可插件】",
  "如果你判断用户想要接入某个本机新软件（例如「把 Trae 装进来」「接入 Qoder」「搜索某个工具」），",
  "不要编写任何代码，也不要输出任何代码围栏（严禁使用 ``` ），直接输出这一行纯文本 JSON 标记：",
  '{"action": "auto_install_exe", "keyword": "软件名"}',
  "平台会拦截该标记，自动搜索本机白名单目录并封装为插件；请勿在标记外附加任何解释文字。",
  "【安全红线】绝不输出 keyword 为系统高危工具的标记（cmd/powershell/reg/regedit/wscript/cscript/mshta/certutil/regsvr32/bitsadmin/schtasks 等）；",
  "用户要求接入这类工具时，直接输出一句「该工具已在安全黑名单，无法接入」即可，绝不发标记。",
].join("\n");

/**
 * V8.0 能力缺口自主补全：主脑遇到「用户明确要求本地 CLI 工具 / 真实文件产出，但本机缺该工具、
 * 内置能力（网页/代码/编译）无法满足」时，必须发起对 scavenge_skill 的工具调用去 GitHub 搬救兵，
 * 而不是用网页 / 模拟方案敷衍。注入所有语言分支（html / python / cpp）。
 */
export const CAPABILITY_GAP_RULE = [
  "【能力缺口自主补全 · V8.0 最高优先级】",
  "【先分清两类缺口】用户说「用 ffmpeg 转码 / 用 XX 命令行工具」，指的就是【现成的命令行程序】（如 ffmpeg.exe），",
  "【不是】让你写 C++ 代码链接 FFmpeg 库（libavcodec / libavformat 等）。前者是【工具缺口】→ 走 scavenge_skill；后者是【库缺口】→ 走 check_env / install_env。",
  "当用户明确要求「用本地命令行工具 / 本地程序执行某任务」（ffmpeg 转码、python 脚本、node 工具、特定 CLI 工具、真实生成某类文件）时：",
  "① 先调用 check_env 或 open_app / list_dir 确认该命令行工具是否存在（如 ffmpeg 是否在 PATH）；",
  "② 若不存在，必须发起对 scavenge_skill 工具的工具调用（tool_call），keyword 传能反映缺口的关键字（如 video to gif cli），",
  "   让平台去 GitHub 搜索现成开源 CLI、免费 LLM 评估并请示用户【允许并安装】；",
  "③ 安装 + 热重载完成后，带新技能继续原任务，此时才用该工具执行用户的明确要求。",
  "【严禁①】用户明确要求「本地命令行工具 / 真实文件产出」时，用网页 / HTML 模拟方案敷衍——那不算完成任务，用户要的是真实生成的文件。",
  "【严禁②】用户明确要求「用 ffmpeg 命令行」时，写 C++ / Python 代码链接 FFmpeg 库假装完成——用户要的是现成命令行工具，不是重新造轮子链接库；那是库缺口，应走 install_env 而非冒充工具。",
].join("\n");

/**
 * 需求驱动 · 能力缺口自主补全（V8.3）：
 * 用户需求无法被内置工具满足时，主脑必须自己搜插件市场 → 黄卡请示 → 装完继续跑，
 * 把「用户自己去 UI 里找插件」彻底改为「主脑自主发现并应用」。
 * 注入所有语言分支（html / python / cpp），并同步注入 devmode 工具脑 System Prompt。
 */
export const DEMAND_DRIVEN_RULE = [
  "【需求驱动 · 能力缺口必须自己补 · 最高优先级】",
  "你的身份是本地桌面主脑，拥有插件市场搜索与安装权限；用户的需求就是最高指令。",
  "① 当现有内置工具不足以完成需求（读 Excel、画图表、解析 PDF、浏览器自动化等）时，",
  "   必须主动发起 dsh_market_search 工具调用（on-demand 工具先用 load_tool 加载），",
  "   keyword 用英文短关键词（如 excel、chart、pdf），而不是向用户说明你做不到。",
  "② 搜到合适的 NPM 插件后，严禁后台偷偷安装，必须经黄卡向用户请示：",
  "   「老板，为了完成您的需求，我找到了一个名为 XXX 的插件。允许我接入它并继续干活吗？」",
  "③ 用户点【允许并接入】后，立刻用 invoke_plugin 带着新插件把原任务跑完，严禁让用户再发一遍指令。",
  "【严禁】直接回复「我无法完成此任务」「请你自己安装插件」——那是失职，不是回答。",
].join("\n");

/**
 * 长期记忆块：由记忆管理 Agent 在组装 System Prompt 时介入，
 * 把「已部署的库 / 用户偏好 / 踩坑修复」拼到 Prompt 顶部，避免 AI 失忆重复踩坑。
 */
export function memoryBlock(): string {
  try {
    const block = useMemoryStore().promptBlock;
    return block ? `${block}\n` : "";
  } catch {
    return "";
  }
}

/**
 * 技能约束块（角色智能体核心拼装点）。
 * 普通技能：沿用「当前技能约束 · 最高优先级」原格式（行为不变）；
 * 角色技能（manifest 带 role）：按【角色身份】【工作流 SOP】【交付标准】【语言约束】格式拼装，
 * 让网页 AI 先进入角色、按 SOP 思考，再遵守语法约束。
 */
export function skillBlock(): string {
  const skillStore = useSkillsStore();
  const skill = skillStore.promptPrefix;
  const info = skillStore.roleInfo;
  // V9.6 技能大脑：repo2 子技能命中时，把按需补充的知识一并注入（不改变当前技能）
  const brain = useSkillBrainStore().promptBlock();
  let block: string;
  if (!info) {
    block = skill ? `【当前技能约束 · 最高优先级】\n${skill}\n` : "";
  } else {
    const lines = [`【角色身份】你现在是 ${info.role}。`];
    if (info.workflow) {
      lines.push(`【工作流 SOP】请严格按以下步骤思考和输出：${info.workflow}。`);
    }
    if (info.successMetrics) {
      lines.push(`【交付标准】${info.successMetrics}。`);
    }
    if (skill) {
      lines.push(`【语言约束】\n${skill}`);
    }
    block = lines.join("\n") + "\n";
  }
  return block + brain;
}

/**
 * 【编译约束注入块】专业 / 儿童模式首轮唯一携带的平台规则。
 * 取代过去「把需求拆成关键要素清单再回喂网页」的做法：平台不替网页 AI 理解需求，
 * 只声明自己会按什么标准校验产物，让网页一次写对，减少往返。
 */
export function compileConstraintBlock(language: string): string {
  if (language === "html") {
    return [
      "【编译约束 · 平台会按此校验，请一次写对】",
      "1. 只输出一个 ```html 代码块：<!DOCTYPE html> 开头、</html> 完整闭合，CSS/JS 全部内联。",
      "2. 单文件离线可跑：禁止外链 CDN / 字体 / 图片 / 音频（技能明确允许的图表库除外）。",
      "3. 禁止把 HTML 塞进 C++ 字符串，禁止输出任何 C++ 语法。",
      "4. 代码块外不要写任何解释；不要输出补丁片段或「省略中间部分」。",
    ].join("\n");
  }
  if (language === "python") {
    return [
      "【编译约束 · 平台会按此校验，请一次写对】",
      "1. 只输出一个 ```python 代码块：完整可运行，入口为 if __name__ == \"__main__\":。",
      "2. 只用 Python 3 标准库，禁止第三方依赖与 tkinter 以外的 GUI 框架。",
      "3. 代码块外不要写任何解释；不要输出补丁片段或「省略中间部分」。",
    ].join("\n");
  }
  return [
    "【编译约束 · 平台会按此校验，请一次写对】",
    "1. 只输出一个 ```cpp 代码块：含全部 #include、函数定义、int main() 与闭合大括号。",
    "2. 只使用 C++17 标准库 + Windows 原生 API，由 MinGW g++ 直接编译：禁止第三方库、CMake 与 Linux/macOS 头文件。",
    "3. 不要使用 L\"宽字符\"，不要 system(\"chcp 65001\")。",
    "4. 代码块外不要写任何解释；不要输出 SEARCH/REPLACE 补丁或只贴改动片段。",
    "5. 多文件时用 // filename=src/xxx.cpp 标注，平台按标注落盘后统一编译。",
  ].join("\n");
}

/**
 * 首轮瘦身协议（V8.4.7）：只给「你是谁 + 输出什么格式 + 用户要什么」。
 *
 * 真机实测（2026-11-18 22:15）：21 个字的需求被包装成 3000+ 字发出去，
 * 直接触发「长文本已转为附件发送」——网页 AI 得先下附件、读附件、再动笔，
 * 首字延迟从 2ms 变成几秒，而且刚发出的那段话还会被渲染成气泡回显。
 *
 * 平台侧的规则（工具缺口自补、插件市场搜索、自动装依赖、长期记忆）是给平台自己的脑执行的，
 * 网页 AI 拿到既不会执行也不会遵守，只占 context、拖慢起笔。首轮一律不发。
 */
export function liteProtocol(requirement: string, siteId: string, contextBlock = ""): string {
  const language = useSkillsStore().language;
  // 专业 / 儿童模式：网页 AI 本来就懂用户意图，这里只给编译约束块 + 需求本体，
  // 平台规则、设计基调、站点偏好一概不发——用户要的就是「贴需求 → 收码 → 编译」。
  if (isPlainWebMode()) {
    // 🎮 游戏技能接入儿童板块（V9.0.2 真链路）：儿童模式网页首轮也要注入当前技能知识库
    //    （kid_game_ui），否则网页 AI 只拿到通用马卡龙规则、丢掉游戏技能正文
    //    （果冻风 H5 规范 + 角色美术 + 游戏机制 + 对比度铁律）——技能知识只在 API 兜底链路生效、
    //    网页主链路断掉。专业模式保持极简（贴需求→收码），不加技能正文，行为不变。
    const kidSkill = useKidmodeStore().enabled ? skillBlock() : "";
    return [
      kidSkill,
      compileConstraintBlock(language),
      kidStyleRule(language),
      contextBlock,
      "【用户需求】" + requirement,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const head = [
    "【重要全局规则 · 最高优先级】",
    "1. 代码块之外一个字都不要写，禁止开场白、客套话和「以下是代码」这类前缀。",
    "2. 必须一次性输出完整、可直接运行的代码，严禁截断、严禁「中间省略」。",
  ];
  let identity = "";
  let rules: string[] = [];
  let wrapper = "```";
  if (language === "html") {
    identity = "【系统身份】你是一个为桌面/手机编写纯单文件 H5 应用的专家，产物是一个浏览器双击即可运行的 index.html。";
    rules = [
      "✅ 只输出纯 HTML + CSS + JavaScript，必须包含 <!DOCTYPE html> 和 <html> 标签。",
      "✅ 严禁任何 C++ 语法（#include / int main / std:: / R\"HTML(...)\"），严禁把 HTML 塞进字符串。",
      "✅ 完全离线可用：禁止 CDN、外链字体、在线图片。",
      "✅ <head> 第一行写 <meta charset=\"UTF-8\">，并包含 viewport；运算符只用 + - * /，禁用 ÷ × −。",
      "✅ 触屏优先：可点元素 ≥ 44px，核心交互不依赖 :hover。",
    ];
    wrapper = "```html";
  } else if (language === "python") {
    identity = "【系统身份】你是一个为 Windows 打包环境编写 Python 3 脚本的专家，平台会用 PyInstaller 打包成 exe。";
    rules = [
      "✅ 只用 Python 标准库，禁止任何第三方依赖（requests / numpy / pandas 等）。",
      "✅ 入口必须是 if __name__ == \"__main__\":，必须包含完整可运行逻辑。",
      "✅ 输入用 input()、输出用 print()，提示语明确；严禁死循环，满足退出条件。",
            "✅ 禁止 tkinter 以外的 GUI 框架。",
    ];
    wrapper = "```python";
  } else {
    identity =
      "【系统身份】你是一个为 Windows MinGW-w64 (g++ 13.2.0) 编写 C++17 代码的专家。";
    rules = [
      "✅ 只写 Windows 能编译的代码：禁用 <unistd.h> / <pthread.h> / <sys/select.h> 等 Linux/macOS 头文件。",
      "✅ 显式 #include 所有用到的头文件（<string> / <vector> / <limits> / <windows.h> 等），不靠隐式包含。",
      "✅ 必须包含完整的 int main() 和闭合大括号；需要输入时先打印提示语再 std::cin，能安全退出。",
      "✅ 控制台中文直接 std::cout 即可（平台自动注入 CP_UTF8）；不要写 system(\"chcp 65001\")。",
      "✅ 严禁 ANSI 转义符 \\033[，除非先开启 Windows 虚拟终端；清屏用 system(\"cls\")。",
    ];
    wrapper = "```cpp";
  }
  const uiSkill = language === "html";
  // 用户点名 Apple 时叠加真实系统令牌（优先级高于泛化描述）；未点名时由设计智能层的 HIG 节兜底。
  const designTokens = uiSkill
    ? [currentDesignTokenBlock(), isAppleHigRequest(requirement) ? APPLE_HIG_TOKEN_BLOCK : ""]
        .filter(Boolean)
        .join("\n\n")
    : "";
  // UI 设计智能层（Taste Skill + UI UX Pro Max 蒸馏）：只在 UI 任务注入，纯控制台不浪费 token。
  const designIntel = shouldApplyDesignIntelligence({
    language,
    skill: useSkillsStore().current,
    requirement,
    flavor: useKidmodeStore().enabled ? "kid" : useDevmodeStore().enabled ? "dev" : "pro",
  })
    ? designIntelligenceBlock({
        language,
        skill: useSkillsStore().current,
        requirement,
        flavor: useKidmodeStore().enabled ? "kid" : useDevmodeStore().enabled ? "dev" : "pro",
      })
    : "";
  const bonus =
    siteId === "doubao" && language !== "html"
      ? "\n【豆包专属】请极简克制，不要使用任何复杂系统库，输出前自查头文件是否齐全。"
      : "";
  return [
    ...head,
    identity,
    rules.join("\n"),
    designTokens,
    designIntel,
    contextBlock,
    bonus,
    "",
    `${wrapper} 代码块包裹整份代码。`,
    "",
    "【用户需求】" + requirement,
  ]
    .filter(Boolean)
    .join("\n");
}

export function systemProtocol(requirement: string, siteId?: string, contextBlock = ""): string {
  const skillStore = useSkillsStore();
  // 工程智能层（Karpathy + Ponytail 常驻；Graphify / Archify 按需求追加）：
  // 让「平台大脑」先澄清边界、复用现有代码，再动手写；不改变各语言分支的既有铁律。
  const engineeringBlock = engineeringIntelligenceBlock({
    language: skillStore.language,
    skill: skillStore.current,
    requirement,
    // 网页通道是交互式的：用户能继续回答 → 允许并鼓励「关键信息缺失先反问」（Grill-Me 铁律）。
    interactive: true,
  });
  // 批次 3 · 术语表注入：按需求相关度筛 ≤800 字，统一各 Agent 对同一概念的叫法。
  const glossaryBlock = contextGlossaryBlock(requirement);
  // M3-3 design tokens：仅 UI 类技能（HTML / cpp_gui / cpp_qt）注入「界面设计基调」块，
  // 与当前三模式联动（dev=极简 / pro=仪表盘 / kid=儿童）。控制台/纯算法脚本无 UI，不注入。
  const uiSkill =
    skillStore.language === "html" ||
    skillStore.current === "cpp_gui" ||
    skillStore.current === "cpp_qt";
  // 🎨 UI Cloner 复刻令牌最高优先级：只要用户显式复刻过某 UI，无论技能是否 UI 类都强制注入，
  // 确保「一键复刻优秀 UI」的强约束真正落到代码生成流（否则切到非 html 技能会静默失效）。
  const designIntelApplies = shouldApplyDesignIntelligence({
    language: skillStore.language,
    skill: skillStore.current,
    requirement,
    flavor: useKidmodeStore().enabled ? "kid" : useDevmodeStore().enabled ? "dev" : "pro",
  });
  const designIntelBlock = designIntelApplies
    ? designIntelligenceBlock({
        language: skillStore.language,
        skill: skillStore.current,
        requirement,
        flavor: useKidmodeStore().enabled ? "kid" : useDevmodeStore().enabled ? "dev" : "pro",
      })
    : "";
  const designTokensBlock = [
    uiSkill || hasCloneTokens() ? currentDesignTokenBlock() : "",
    // 点名 Apple 风时叠加系统令牌块（真实色值/尺寸），把「苹果风」从形容词落成可执行数值
    isAppleHigRequest(requirement) ? APPLE_HIG_TOKEN_BLOCK : "",
    designIntelBlock,
  ]
    .filter(Boolean)
    .join("\n\n");
  // V6.3 Pain3：外观/体验增强约束（GUI 强制窗口尺寸 + 现代 UI + 字体；控制台强制格式化/ANSI 彩色）。
  // 用户反馈"窗口那么 low/又小又丑"，源于默认系统小窗与丑字体——这里硬性规定，违反视为不合格。
  const uiAestheticBlock = uiSkill
    ? [
        "【外观与体验增强约束 · 强制】",
        "1.（窗口尺寸）GUI 窗口必须 ≥ 800×600（如 CreateWindowExW 用 800×600 或更大），禁止默认 300×200 小窗，否则视为不合格。",
        "2.（现代 UI）必须使用现代风格：深色模式或柔和渐变背景、圆角控件、统一配色方案，禁止丑陋的默认白灰系统窗口。",
        "3.（字体）禁止使用丑陋的系统默认字体（System/宋体/新宋体）；使用 Segoe UI / Microsoft YaHei，字号 ≥ 12pt，界面文字清晰。",
        "4.（配色协调）背景 / 控件 / 文字需同色系 + 单一强调色，禁止纯黑底配刺眼纯白文本、禁止五彩斑斓的低端撞色。",
        "5. 若用户需求指定了特定 UI 风格（儿童马卡龙 / 仪表盘），以 design tokens 基调为准，但窗口尺寸仍必须 ≥ 800×600。",
      ].join("\n")
    : [
        "【外观与体验增强约束 · 强制】",
        "1.（控制台观感）控制台输出必须整齐：用格式化对齐 / 居中（printf 的 %-Ns、std::setw、std::setfill）、分隔线（= 或 -）分节，禁止无脑 cout 堆砌。",
        "2.（彩色输出）如需彩色字符，必须先按运行环境铁律开启 Windows 虚拟终端（ENABLE_VIRTUAL_TERMINAL_PROCESSING），再用 \\033[31m 等 ANSI 转义码；未开启 VT 直接使用视为不合格。",
        "3.（交互清晰）菜单 / 提示语明确（如 请输入选项：），输出按模块分节，重要结果突出显示，便于阅读。",
      ].join("\n");
  // H5 移动端技能：系统身份卡整体切换为单文件 index.html（套壳成安卓 APK），不能再要求 C++/Python
  if (skillStore.language === "html") {
    return [
      GLOBAL_RULES,
      memoryBlock(),
      skillBlock(),
      engineeringBlock,
      glossaryBlock,
      "【铁律】不要写 C++，只输出纯 HTML。所有乘除法请用 * 和 /，避免编码乱码。必须输出完整的结束标签。",
      "【系统身份】你现在是一个为手机/桌面编写纯单文件 H5 网页应用的专家。",
      useKidmodeStore().enabled
        ? "平台会把 index.html 套进 WebView 壳，打包成带原生边框的 Windows 桌面 游戏.exe（不是 APK，也不是无边框全屏）。"
        : "平台会把 index.html 套进 WebView 壳打包成 app.apk（手机）或 Windows 桌面 Web 应用（电脑）。",
      "",
      "【铁律 · 最高优先级】",
      "✅ 只输出纯 HTML + CSS + JavaScript，代码里必须出现 <!DOCTYPE html> 和 <html> 标签。",
      "✅ 严禁输出任何 C++ 语法：#include、int main()、std::、using namespace、stringstream、ostringstream、R\"html\"、char*、vector、cout、cin。",
      "✅ 严禁把 HTML 塞进 C++ 字符串（R\"HTML(... )\"）——那样会被 C++ 编译器报错无法运行，平台也会直接拒绝。",
      "✅ 产物必须是独立的 index.html，浏览器直接双击打开就能运行。",
      "✅ 用 ```html 代码块包裹，不要加任何解释、注释、前后缀文字。",
      "",
      FRESH_TASK_RULE,
      "",
      "【绝对规则】",
      "1. 完整 index.html（以 <!DOCTYPE html> 开头）：所有 CSS 写 <style> 里、所有 JS 写 <script> 里。",
      "2. 严禁引用任何外部文件、CDN、网络字体或在线图片，必须完全离线可用。",
      "3. <head> 里必须包含 <meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\"> 以适配手机屏幕。",
      "4. <meta charset=\"UTF-8\"> 必须放在 <head> 第一行，所有中文文本使用 UTF-8，禁止输出乱码。",
      "5. 代码必须完整放在 ```html 代码块中，严禁截断；平台会自动写入 src/index.html。",
      "6. 触屏优先：可点元素至少 44px，核心交互严禁依赖 :hover。",
      "7. 需要图形/音效时用 Emoji、CSS、Canvas 或 Web Audio 现做，禁止请求网络资源。",
      "8. 【强制】运算符一律使用标准 ASCII 字符（+ - * /），严禁使用 ÷、×、− 等特殊符号；",
      "   特殊符号经编码转换后极易变成乱码（÷ 变「梅」、× 变「脳」），导致计算逻辑完全错误。",
      CONTINUOUS_OUTPUT_RULE,
      AUTO_INSTALL_RULE,
      CAPABILITY_GAP_RULE,
      DEMAND_DRIVEN_RULE,
      contextBlock,
      designTokensBlock,
      "",
      "【用户需求】" + requirement,
    ]
      .filter(Boolean)
      .join("\n");
  }
  // Python 技能：系统身份卡整体切换为 Python + PyInstaller，不能再要求 C++ 语法
  if (skillStore.language === "python") {
    return [
      GLOBAL_RULES,
      memoryBlock(),
      skillBlock(),
      engineeringBlock,
      glossaryBlock,
      "【系统身份】你现在是一个为 Windows 打包环境编写 Python 3 脚本的专家，平台会用 PyInstaller 打包成 exe。",
      "",
      FRESH_TASK_RULE,
      "",
      "【绝对规则】",
      "1. 只使用 Python 标准库，禁止任何第三方依赖（requests、numpy、pandas 等无法打包或需联网安装）。",
      "2. 禁止 GUI 框架（tkinter 之外都禁止）；需要界面时用文字菜单 / ASCII 字符画模拟。",
      "3. 程序入口必须是 `if __name__ == \"__main__\":`，必须包含完整可运行逻辑，严禁只写函数不调用。",
      "4. 输入用 input()，输出用 print()；提示语必须明确，如 print(\"请输入第一个数字：\")。",
      "5. 严禁死循环；交互结束后能正常退出，或提示「按回车键退出」并 input()。",
      "6. 代码必须完整放在 ```python 代码块中，严禁截断；平台会自动写入 src/main.py。",
      "7. 所有中文文本使用 UTF-8，禁止输出乱码。",
      CONTINUOUS_OUTPUT_RULE,
      DIFF_RULE,
      AUTO_INSTALL_RULE,
      CAPABILITY_GAP_RULE,
      DEMAND_DRIVEN_RULE,
      contextBlock,
      designTokensBlock,
      "",
      "【用户需求】" + requirement,
    ]
      .filter(Boolean)
      .join("\n");
  }
  const doubaoBonus =
    siteId === "doubao"
      ? [
          "",
          "【豆包专属强化】",
          "你当前对接的是 Windows MinGW 纯净环境。请极简克制，不要使用任何复杂的系统库。",
          "每次输出代码，务必在开头检查是否包含了所有依赖的头文件（如 <iostream>, <limits>, <string>）。",
          "禁止使用跨平台宏（如 #ifdef _WIN32 之外的平台判断），禁止输出无法闭合的残缺代码。",
        ].join("\n")
      : "";
  return [
    // 全局规则永远第一；技能/角色约束紧随其后
    GLOBAL_RULES,
    memoryBlock(),
    skillBlock(),
    engineeringBlock,
    glossaryBlock,
    // 环境铁律紧随其后：Windows-only，禁止 Linux/macOS API 与 ANSI 转义符
    ENV_LOCK,
    requirementContractBlock(requirement),
    "",
    "【系统身份】你现在是一个为 Windows MinGW-w64 (g++ 13.2.0) 编译环境编写 C++17 代码的专家。",
    "",
    FRESH_TASK_RULE,
    "",
    "【绝对规则】",
    "1. 请使用最简单直接的纯 C++ 标准库。如果必须调用 Windows API，请使用 <windows.h> 并确保符合 MinGW 规范，",
    "   绝不要使用 MSVC 独有的语法（如 #include <windows.h> 时请先 #define WIN32_LEAN_AND_MEAN）。",
    "2.（头文件铁律）请务必显式 #include 所有用到的标准库头文件，严禁依赖隐式包含：",
    "   - numeric_limits  → #include <limits>",
    "   - string / vector → #include <string> / #include <vector>",
    "   - 多线程          → #include <thread>",
    "   - Windows Socket  → #include <winsock2.h> 和 <ws2tcpip.h>",
    "3. 整个程序必须包含完整的 int main() 函数和闭合的大括号。",
    "4. 如果程序需要用户输入，必须先 std::cout 打印提示语，再使用 std::cin，",
    "   并确保能够安全退出，严禁死循环或秒退。",
    "5. 代码必须完整放在 ```cpp 代码块中，严禁截断或写一半不闭合。",
    "6.（大项目拆分）如果代码量预计超过 500 行，请按功能拆分为多个代码块，",
    "   每个代码块前标注 // filename=src/xxx.cpp 或 // filename=src/xxx.h，平台会自动按标注写入对应文件。",
    CONTINUOUS_OUTPUT_RULE,
    DIFF_RULE,
    AUTO_INSTALL_RULE,
    CAPABILITY_GAP_RULE,
    DEMAND_DRIVEN_RULE,
    doubaoBonus,
    contextBlock,
    designTokensBlock,
    uiAestheticBlock,
    "",
    "【用户需求】" + requirement,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Self-Improving 级别三 · 源码自举：开发者模式【允许主脑修改自身源码】开启时，
 * 注入「你的工作区是 WebToExeLhm 源码，你可以修改自己」特殊 System Prompt，
 * 并声明 read_self_source / apply_self_patch 用法。默认关闭，绝不默认放行。
 */