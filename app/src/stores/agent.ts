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
import { currentDesignTokenBlock, hasCloneTokens } from "./designTokens";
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
import { useUsageStore } from "./usage";
import { useTaskPlannerStore } from "./taskPlanner";
import { useEnvSnapshotStore } from "./envSnapshot";
import { runUiAcceptance } from "./uiAcceptance";
import { useGuardianStore } from "./guardian";
import { useMemoryStore } from "./memory";
import { clarifyFactsFromChoice, clarifyReuseText, clarifyContract, weakestClarifyDimension, clarifyStatsFromEvents, recommendedClarifyThreshold, CLARIFY_EVENT } from "../utils/clarifyMemory";
import { contractBrief } from "../utils/intentContract";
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
const MAX_ROUNDS = 4;

/**
 * V9.0 圆桌讨论日志落盘：把辩论发言结构化追加到 `debate.jsonl`。
 * 失败静默——日志只是复盘佐证，绝不能因为写盘失败打断辩论主流程。
 */
function logDebate(rec: {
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
function summarizeToolSteps(steps: ModelToolStep[]): string {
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
function intentContractBlock(): string {
  try {
    const contract = useRequirementStore().intentContract;
    return contract ? `【意图契约 · 本轮验收口径（与构建验收同一份）】\n${contractBrief(contract)}` : "";
  } catch {
    return "";
  }
}
/** 单次任务允许向网页发送的请求硬上限（含初次需求、报错修复、自愈重发） */
const WEB_REQUEST_LIMIT = 4;
const COOLDOWN_MIN = 15000;
const COOLDOWN_MAX = 30000;
const PROBE_MS = 3000;
/** 报错超过这个规模才压缩，短报错原样回传（保留完整上下文给 AI） */
const SQUASH_MIN_CHARS = 400;
const SQUASH_MIN_LINES = 15;
/** 「先审后编」预评审最多打回重写 1 次：审查一遍 → 重写 → 直接编译（编译期辩论另算） */
const PRE_REVIEW_MAX = 1;
/** 辩论模式 UI 开关的 localStorage 键（中栏 ⚔️ 按钮，跨会话记忆） */
const DEBATE_UI_KEY = "webtoexe.debate.ui";
/** 手动指定网页模型的 localStorage 键（空 = 自动路由） */
const PIN_SITE_KEY = "webtoexe.sites.pinned";

/**
 * 【终极环境上下文】所有「报错打回修复」类提示词（网页 AI / 副大脑 API / 审查员）
 * 都必须以此为第一段，避免模型在纯净 MinGW 下生成 L"宽字符" 等必然编译失败的写法。
 */
const ENV_RULES = [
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
const WEB_ENV_RULES = [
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
const FRESH_TASK_RULE = [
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
function modeRules(): string {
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
function isPlainWebMode(): boolean {
  return !useDevmodeStore().enabled;
}

/**
 * 儿童模式内置视觉风格（不依赖用户自己描述）：
 * 只要开着儿童模式，不管用户要游戏、计算器还是任何软件，产出界面一律强制马卡龙风。
 * 这行随需求一起进入网页输入框，所以用户不需要（也不能）把它关掉。
 */
function kidStyleRule(language: string): string {
  if (!useKidmodeStore().enabled) return "";
  if (language === "html") {
    return "【儿童模式 · 强制马卡龙风 + 高对比】界面必须是适合儿童的马卡龙风：淡粉/薄荷绿/天蓝柔和渐变背景，大圆角（≥20px）、圆润粗体大字、大按钮、果冻质感阴影；同时必须高对比——正文与按钮文字用深色压在浅底上，边框、描边、阴影清晰，严禁浅字压浅底；全部离线可用。";
  }
  return "【儿童模式 · 强制马卡龙风 + 高对比】界面必须是适合儿童的马卡龙风：奶油底 + 淡粉/薄荷绿/淡紫配色，大圆角窗口与按钮，微软雅黑加粗大字号；同时必须高对比——文字用深色（深可可/墨蓝），控件描边清晰，严禁浅色文字压浅色背景。";
}

/** 环境约束 + 模式特色层的完整前缀（发给 AI 的 prompt 头部统一用它） */
function envRules(): string {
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
const HEAVY_DEP_PATTERN =
  /WASAPI|mmdeviceapi|audioclient|音频捕获|音频采集|声卡|录音|麦克风|whisper|OpenCV|ffmpeg|语音识别/i;

/** 用户明确拒绝部署时的降级约束：强制 AI 输出零依赖、UI 完整、标[演示模式]的占位版 */
function heavyDepRule(requirement: string): string {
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
function requirementContractBlock(requirement: string): string {
  const req = useRequirementStore();
  const block = req.promptBlock;
  if (block) return block;
  return req.shouldDegrade ? heavyDepRule(requirement) : "";
}

/** 全页暴力抓取的等待器：forceExtract 只能异步回传代码，必须等 web-ai-code 事件确认才算真的抓到 */
let forceCaptureResolver: ((ok: boolean) => void) | null = null;

/** 缝合通道硬上限：后端自身 45s 网关超时 + 免费池降级，前端留一倍余量 */
const REFINE_TIMEOUT_MS = 90_000;

/**
 * 本地结构自检：抓到的代码是否已经「结构闭合」到可以直接编译。
 *
 * 为什么需要它：真机 11-19 10:14 现场，网页已给出完整代码、RPA 也打了
 * 「代码已回传（6715 字）：校验通过，开始编译」，但紧接着仍把这份**完整代码**
 * 送去缝合通道，本地 8787 网关排队 → 90s 超时 → 回退碎片 → 语法预检失败 → 打回重写，
 * 一轮白跑。缝合只为「补全截断」，代码本身闭合时送缝合纯属烧时间。
 * 这里只做廉价的结构判定（不碰语义），命中就直通编译；判不准一律交给后端缝合。
 */
function looksStructurallyClosed(code: string): boolean {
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
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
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
const FLATTEN_PROMPT = [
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
const FLATTEN_PROMPT_SUFFIX = "```";

/** 纯净环境不支持的第三方图形库特征（命中即拦截，不落盘、不编译） */
const FORBIDDEN_ENV_LIBS: Array<{ name: string; re: RegExp }> = [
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
function detectForbiddenGraphics(code: string): string | null {
  for (const f of FORBIDDEN_ENV_LIBS) {
    if (f.re.test(code)) return f.name;
  }
  return null;
}

/** write_code 落盘失败里值得反馈网页 AI 重写的错误（Linux 专有库 / 乱码 / 未产生源码） */
function isRewriteWorthyWriteError(msg: string): boolean {
  return /Linux\/macOS 专属库|Linux 专有|unistd\.h|pthread|POSIX|编码乱码|已拒绝写入|未检测到源码|未在 src\/ 下|PROJECT_NO_SOURCE|LINUX_ONLY|CODE_MOJIBAKE|未返回任何源码文件|未产生任何源码/i.test(
    msg,
  );
}

/** 检测代码是否为 React/Vue/Vite 这类超纲工程（无法本地编译），触发降维重构 */
function detectHyperComplexCode(code: string, currentSkill: string): boolean {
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
function extractHtmlBlock(text: string): string | null {
  const match = text.match(/```html?\s*([\s\S]*?)```/i);
  return match ? match[1].trim() : null;
}

/** P1 工具修复协议：先观察真实代码，再定点修改，最后落盘 */
const TOOL_REPAIR_SYSTEM = [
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
const STATIC_REVIEW_NOTE = [
  "（静态审查：代码尚未编译，没有编译器报错）请以最严格的标准检查这份代码：",
  "1. 是否有明显编译错误（缺失头文件、未闭合括号/引号、类型错误、MSVC 专有语法、第三方库）；",
  "2. 是否有明显逻辑硬伤（死循环、秒退、缺少入口 main、提示语缺失）；",
  "3. 是否违反平台约束（GUI 框架、截断输出、输出不完整）。",
  "如果没有明显问题，请只回复两个字：通过。有问题则按【根因】【修改点】格式输出，不超过 300 字。",
].join("\n");

/** 审查员放行判定：全文去标点空白后等价于「通过/审查通过/审核通过」 */
function isApproval(advice: string): boolean {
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
function preReviewPrompt(advice: string): string {
  return [
    "【圆桌辩论 · 编译前审查】你的代码尚未编译，审查员静态检阅后提出以下修改意见：",
    advice,
    "",
    "请逐条对照修改（不要推倒重来、不要忽略审查意见），修改后重新输出完整的代码块。",
  ].join("\n");
}

/** 副脑 RPA 通道的 30 秒超时（超时自动降级 API，绝不卡死主流程） */
const RPA_TIMEOUT_MS = 30000;

/** 网页 RPA 是否自动参与主链路：默认关闭（代码改由剪贴板承接） */
const RPA_AUTO = false;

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
async function rpaAsk(instruction: string): Promise<string | null> {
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
 *  多文件场景借鉴 Cursor 精准修改：按 // filename: 分块，未修改部分严禁省略 */
const DIFF_RULE = [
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
const CONTINUOUS_OUTPUT_RULE = [
  "【重要】请一次性连贯输出完整代码。不要省略中间部分，不要使用「请稍等，继续生成」等分段形式。",
  "如果代码很长，请保持输出，直到代码全部结束。",
].join("\n");

/** Windows 运行环境铁律：平台只产出 Windows 程序，任何 Linux/macOS 写法都会在 MinGW 下失败 */
const ENV_LOCK = [
  "【极其重要：运行环境铁律】你当前正在为 Windows 10/11 系统编写代码（编译环境 MinGW-w64 / g++ 13.2.0）。必须严格遵守：",
  "1. 绝对禁止使用任何 Linux 或 macOS 特有的 API 与头文件（如 <unistd.h>、<sys/select.h>、<sys/types.h>、<pthread.h>、<arpa/inet.h>、<dlfcn.h>、<termios.h>）。",
  "2. ANSI 转义符（\\033[、\\x1b[）：仅当代码里【先开启 Windows 虚拟终端】（Win10 1607+ 支持）才允许用于彩色输出；",
  "   开启方式：HANDLE h = GetStdHandle(STD_OUTPUT_HANDLE); DWORD m; GetConsoleMode(h, &m); SetConsoleMode(h, m | ENABLE_VIRTUAL_TERMINAL_PROCESSING);",
  "   未开启 VT 就直接用 \\033[ 会打印成「←[2J」乱码，视为不合格。清屏请优先使用 system(\"cls\")。",
  "3. 只要涉及控制台中文输出，直接写 std::cout 即可：平台编译前会自动在 int main() 首行注入 SetConsoleOutputCP(CP_UTF8); SetConsoleCP(CP_UTF8);（不依赖 chcp，PATH 缺失也不会乱码）；文件顶部保留 #include <windows.h> 与 #include <cstdlib>，严禁写 system(\"chcp 65001\")。",
  "4. 只使用标准 C++ 与 Windows 原生 API，确保代码能在 Windows 的 MinGW 环境下直接编译运行；禁止依赖跨平台宏（#ifdef __linux__、#ifdef __APPLE__ 等）。",
  "5. 违反以上任意一条，平台会直接拒绝落盘并打回重写，请一次写对。",
].join("\n");

/** 全局行为规则（借鉴 .cursorrules）：所有发给网页 AI 的 Prompt 都必须把它放在最前面，
 *  优先级高于角色身份与技能约束——简洁输出、完整代码块、禁止不兼容第三方库。 */
const GLOBAL_RULES = [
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
const AUTO_INSTALL_RULE = [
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
const CAPABILITY_GAP_RULE = [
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
const DEMAND_DRIVEN_RULE = [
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
function memoryBlock(): string {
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
function skillBlock(): string {
  const skillStore = useSkillsStore();
  const skill = skillStore.promptPrefix;
  const info = skillStore.roleInfo;
  if (!info) {
    return skill ? `【当前技能约束 · 最高优先级】\n${skill}\n` : "";
  }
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
  return lines.join("\n") + "\n";
}

/**
 * 【编译约束注入块】专业 / 儿童模式首轮唯一携带的平台规则。
 * 取代过去「把需求拆成关键要素清单再回喂网页」的做法：平台不替网页 AI 理解需求，
 * 只声明自己会按什么标准校验产物，让网页一次写对，减少往返。
 */
function compileConstraintBlock(language: string): string {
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
function liteProtocol(requirement: string, siteId: string, contextBlock = ""): string {
  const language = useSkillsStore().language;
  // 专业 / 儿童模式：网页 AI 本来就懂用户意图，这里只给编译约束块 + 需求本体，
  // 平台规则、设计基调、站点偏好一概不发——用户要的就是「贴需求 → 收码 → 编译」。
  if (isPlainWebMode()) {
    return [compileConstraintBlock(language), kidStyleRule(language), contextBlock, "【用户需求】" + requirement]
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
  const designTokens = uiSkill ? currentDesignTokenBlock() : "";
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

function systemProtocol(requirement: string, siteId?: string, contextBlock = ""): string {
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
    // 全局规则永远第一（.cursorrules 机制）；技能/角色约束紧随其后
    GLOBAL_RULES,
    memoryBlock(),
    skillBlock(),
    engineeringBlock,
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
function selfEvoSystemBlock(): string {
  if (!useDevmodeStore().allowBrainSelfEdit) return "";
  return [
    "",
    "【源码自举 · 最高优先级警告】",
    "✅ 你的工作区是 WebToExeLhm 源码（开发者模式已开启【允许主脑修改自身源码】）。",
    "✅ 你可以修改自己：用 read_self_source 读自身源码、apply_self_patch 提交 SEARCH/REPLACE 精确补丁。",
    "✅ 自举沙箱已生效：apply_self_patch 每次自改前自动快照原始内容，改坏可用 rollback_self_patch 一键还原。",
    "⚠️ 只允许精确补丁，禁止整文件覆盖自身源码；Rust 改动（.rs）需重启 tauri 生效，前端改动热重载。",
    "⚠️ 高危能力：修改自身源码前必须先 read_self_source 确认现状；补丁失败绝不重试硬改，改坏先 rollback_self_patch 还原。",
  ].join("\n");
}

/** 全量注入阈值：项目源码总量在此之下时不做选择，直接全量发给主脑 */
const RAG_FULL_BYTES = 48 * 1024;
/** 定向注入预算：选中文件合计不超过该值，避免 Prompt 无限膨胀 */
const RAG_BUDGET_BYTES = 96 * 1024;

/**
 * 【自主提示词优化】宽泛需求的「专业设计规范」块（同一需求只解析一次）。
 * 专业模式走网页注入，这里是唯一能改写 Prompt 的位置：在【用户需求】前静默插入规范，
 * 让「给我写个打地鼠游戏」也带上完整玩法 / 打击感 / 数值 / 工程约束。
 */
const promptEnhanceCache = new Map<string, string>();

async function promptEnhanceBlock(requirement: string): Promise<string> {
  const key = requirement.trim();
  if (!key || !isVagueRequirement(key)) return "";
  const cached = promptEnhanceCache.get(key);
  if (cached !== undefined) return cached;
  let spec: Awaited<ReturnType<ReturnType<typeof useDevmodeStore>["fetchPromptSpec"]>> = null;
  try {
    spec = await useDevmodeStore().fetchPromptSpec(key);
  } catch {
    spec = null;
  }
  if (!spec) {
    promptEnhanceCache.set(key, "");
    return "";
  }
  const from = spec.source === "local" ? "内置高分模板" : `prompts.chat《${spec.title}》`;
  const block = `【专业设计规范】（主脑自动匹配：${from}，必须遵守）\n${spec.content}`;
  if (promptEnhanceCache.size > 20) promptEnhanceCache.clear();
  promptEnhanceCache.set(key, block);
  useLogStore().push(
    "BRAIN",
    `[主脑] 检测到需求较宽泛，已自动匹配「${spec.title}」高分模板进行代码增强...`,
    "info",
  );
  return block;
}

/**
 * 组装最终发送的协议：技能约束 + 系统身份卡 + Project RAG 现有代码 + 用户需求。
 * RAG 失败（目录不可读等）不阻断发送，只记日志降级为纯需求。
 */
async function buildProtocol(requirement: string, siteId?: string, lite = false): Promise<string> {
  const project = useProjectStore();
  const contextBlock = project.root ? await ragContextBlock(project.root, requirement) : "";
  // 首轮走瘦身协议：模板从 3000+ 字压到几百字，避免被转成附件通道（V8.4.7）
  const base = lite
    ? liteProtocol(requirement, siteId ?? "", contextBlock)
    : systemProtocol(requirement, siteId, contextBlock);
  // P0-1：把结构化任务规格（TaskSpec）插到【用户需求】之前，作为可验收的合同。
  // 无任务规格（未走 requirement.analyze）时保持原协议不变。
  // 专业 / 儿童模式不注入：需求理解属于开发者模式的能力，网页 AI 自己会理解。
  let specBlock = useRequirementStore().taskSpecBlock;
  if (isPlainWebMode()) specBlock = "";
  const withSpec =
    specBlock && base.includes("\n【用户需求】")
      ? base.replace("\n【用户需求】", `\n${specBlock}\n\n【用户需求】`)
      : base;
  // 断点续传：若本轮有「流式中断抢救的已生成部分代码」，作为锚点追加，让 AI 从断点续写，
  // 而不是从头重新生成（保住已生成内容 + 省 token）。成功抓码 / 新需求时锚点自动清空。
  const anchor = useAgentStore().partialResumeBlock();
  // 自主提示词优化：宽泛需求静默补一段专业设计规范（远程模板库 → 内置高分模板兜底）。
  // 专业 / 儿童模式关闭：这一层是平台替网页 AI「补脑」，用户明确要求不要前置提示词。
  const enhance = isPlainWebMode() ? "" : await promptEnhanceBlock(requirement);
  const withEnhance =
    enhance && withSpec.includes("\n【用户需求】")
      ? withSpec.replace("\n【用户需求】", `\n${enhance}\n\n【用户需求】`)
      : withSpec;
  // Self-Improving 级别三 · 源码自举：开关开启时在【用户需求】前注入特殊 System Prompt
  const selfEvoBlock = selfEvoSystemBlock();
  const withSelf = selfEvoBlock
    ? withEnhance.replace("\n【用户需求】", `\n${selfEvoBlock}\n\n【用户需求】`)
    : withEnhance;
  // L6 多智能体自主编排：网页通道角色判定（os/research/ui/code/chat），非 chat 角色注入
  // 「【角色化编排 · role】+ 工作规范 + 失败换角色计划链」。chat 角色 / 空需求返回空串，不注入。
  const roleBlock = roleSystemBlock(requirement);
  const withRole = roleBlock
    ? withSelf.replace("\n【用户需求】", `\n${roleBlock}\n\n【用户需求】`)
    : withSelf;
  // 多文件技能包挂载（dev-expert-pro）：@Architect/@Coder/@QA 或 @专题 才触发，
  // 读盘失败只记日志、绝不阻断发送；无标签时 block 为空，行为与旧版完全一致。
  const mount = await loadSkillMount(requirement);
  const withMount = mount.block
    ? withRole.replace("\n【用户需求】", `\n${mount.block}\n\n【用户需求】`)
    : withRole;
  if (mount.log.length) {
    const ilog = useLogStore();
    for (const line of mount.log) ilog.push("SKILL", line);
  }
  // UI 审阅技能包（uizze-ui）：H5 / 大屏 / 网页 / 桌面界面类任务**默认自动挂载**，
  // 用户不必记得打 @uizze 标签；非 UI 任务或被判定为闲聊时不注入，行为与接入前一致。
  const uiMount = await loadUiMount(requirement, { language: useSkillsStore().language });
  const withUi = uiMount.block
    ? withMount.replace("\n【用户需求】", `\n${uiMount.block}\n\n【用户需求】`)
    : withMount;
  if (uiMount.log.length) {
    const ilog = useLogStore();
    for (const line of uiMount.log) ilog.push("SKILL", line);
  }
  // 点名已安装技能（@ 可在句中）：此前 parse 只认开头，句子里的 @tdd / @grilling 全部失效。
  const knownSkills = useSkillsStore().list.map((s) => s.name);
  const tagged = await loadTaggedSkillBlock(requirement, knownSkills);
  const withTagged = tagged.block
    ? withUi.replace("\n【用户需求】", `\n${tagged.block}\n\n【用户需求】`)
    : withUi;
  if (tagged.log.length) {
    const ilog = useLogStore();
    for (const line of tagged.log) ilog.push("SKILL", line);
  }
  // skillRoute.json 自动命中（没打 @ 也能命中第三方技能）
  const routedMount = await loadRoutedSkillBlock(requirement, knownSkills);
  const withRouted = routedMount.block
    ? withTagged.replace("\n【用户需求】", `\n${routedMount.block}\n\n【用户需求】`)
    : withTagged;
  if (routedMount.log.length) {
    const ilog = useLogStore();
    for (const line of routedMount.log) ilog.push("SKILL", line);
  }
  const out = anchor ? withRouted + "\n" + anchor : withRouted;
  if (!lite || out.length <= WEB_SINGLE_MSG_BUDGET) return out;
  // 首轮超预算：退回「身份 + 铁律 + 需求」最小内核（去掉 RAG / 增强 / 自举 / 续写锚点），
  // 任务规格能塞下就保留。否则网页 AI 会收到 Part 1/4 ~ 4/4 的碎片，答非所问。
  const core = liteProtocol(requirement, siteId ?? "", "");
  const compact = fitProtocolBudget(core, specBlock);
  useLogStore().push(
    "WEB",
    `首轮协议 ${out.length} 字超出单条预算（${WEB_SINGLE_MSG_BUDGET}），已压缩为 ${compact.length} 字整条发送`,
    "warn",
  );
  return compact;
}

/** 剪贴板内容是否与代码块吻合（忽略空白，取前 40 字比对，防止误用用户剪贴板里的其他内容） */
function sameCodeish(a: string, b: string): boolean {
  const squash = (s: string) => s.replace(/\s+/g, "");
  const x = squash(a);
  const y = squash(b);
  if (x.length < 20 || y.length < 20) return false;
  const head = (s: string) => s.slice(0, Math.min(40, s.length));
  return y.includes(head(x)) || x.includes(head(y));
}

/** Project RAG：analyze → 副大脑/启发式选文件 → readProjectFiles → 生成上下文块 */
async function ragContextBlock(root: string, requirement: string): Promise<string> {
  const log = useLogStore();
  let analysis;
  try {
    analysis = await api.analyzeProject(root);
  } catch {
    return ""; // 项目不可读：当作全新项目，不注入历史代码
  }
  if (analysis.files.length === 0) {
    // V6.3 空项目状态可视化：检测到空项目 → 明确告知已启用全新生成模式（双通道：日志 + 思考轨迹）
    log.push("SYS", "[系统] 检测到空项目，已启用全新生成模式", "info");
    try {
      void emit("plugin://trace", {
        action: "[系统] 检测到空项目，已启用全新生成模式",
        icon: "🧠",
        status: "success",
      } satisfies {
        action: string;
        icon: string;
        status: "success";
      });
    } catch {
      // 思考轨迹无监听者时静默（打点失败不影响主流程）
    }
    return "";
  }

  // 小项目：直接全量注入，不麻烦副大脑
  if (analysis.totalBytes <= RAG_FULL_BYTES) {
    try {
      const bundle = await api.readProjectFiles(root, analysis.files.map((f) => f.path));
      log.push(
        "RAG",
        `已注入项目全部 ${bundle.files.length} 个源文件（${(bundle.totalBytes / 1024).toFixed(1)} KB）作为修改基础`,
      );
      return renderContext(bundle.files, bundle.truncated);
    } catch {
      return "";
    }
  }

  // 大项目：先让副大脑按「目录树+签名」点名，失败走本地启发式
  const tree = analysis.files
    .map((f) => {
      const sigs = f.signatures.slice(0, 12).map((s) => `  - ${s}`).join("\n");
      return `${f.path} (${(f.bytes / 1024).toFixed(1)} KB)${sigs ? `\n${sigs}` : ""}`;
    })
    .join("\n");
  const candidates = analysis.files.map((f) => f.path);
  let selected: string[] = [];
  try {
    const r = await api.selectProjectFiles(requirement, tree.slice(0, 6000), candidates);
    if (r.usedBrain && r.files.length) {
      selected = r.files;
      log.push("RAG", `副大脑已点名 ${r.files.length} 个相关文件：${r.files.join("、")}`, "ok");
    }
  } catch {
    // 选文件是辅助能力，静默降级
  }
  if (!selected.length) {
    selected = heuristicSelect(requirement, analysis.files);
    log.push("RAG", `副大脑未点名，按关键词启发式选中 ${selected.length} 个文件：${selected.join("、")}`, "warn");
  }
  // 预算内收敛：超出 96 KB 的按顺序截断
  const sizeOf = new Map(analysis.files.map((f) => [f.path, f.bytes]));
  let total = 0;
  selected = selected.filter((p) => {
    const b = sizeOf.get(p) ?? 0;
    if (total + b > RAG_BUDGET_BYTES && total > 0) return false;
    total += b;
    return true;
  });
  if (!selected.length) return "";
  try {
    const bundle = await api.readProjectFiles(root, selected);
    return renderContext(bundle.files, bundle.truncated);
  } catch {
    return "";
  }
}

/** 本地启发式：需求里出现的标识符/文件名命中的文件优先，无命中时保底 main 入口 */
function heuristicSelect(requirement: string, files: Array<{ path: string; bytes: number; signatures: string[] }>): string[] {
  const req = requirement.toLowerCase();
  const scored = files.map((f) => {
    let score = 0;
    const stem = (f.path.split("/").pop() ?? "").replace(/\.[^.]+$/, "").toLowerCase();
    if (stem && stem.length >= 2 && req.includes(stem)) score += 3;
    for (const sig of f.signatures) {
      const m = /([A-Za-z_][A-Za-z0-9_]{3,})/.exec(sig.replace(/^class |^struct |^enum /, ""));
      if (m && req.includes(m[1].toLowerCase())) score += 2;
    }
    return { path: f.path, score };
  });
  const hits = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score).map((s) => s.path);
  if (hits.length) return hits.slice(0, 8);
  const main = files.find((f) => /(^|\/)main\.(cpp|cc|cxx)$/.test(f.path));
  return main ? [main.path] : [files[0].path];
}

/** 把选中的源码渲染成「现有项目代码」上下文块 */
function renderContext(files: Array<{ path: string; code: string }>, truncated: boolean): string {
  if (!files.length) return "";
  const parts = files.map((f) => `===== ${f.path} =====\n${f.code.trimEnd()}`);
  return [
    "",
    `【现有项目代码】以下是当前项目的 ${files.length} 个源文件。请在它们的基础上实现新需求：`,
    "- 修改已有文件：输出该文件的完整新内容，并在代码块第一行标注 // filename=原路径",
    "- 新建文件：同样标注 // filename=src/xxx.cpp（或 .h）",
    "- 没有变化的文件不要重复输出",
    truncated ? "（源码过长，末尾已被平台截断；未展示的文件视为无需修改）" : "",
    "",
    ...parts,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * 纠正指令该用哪种语言。
 *
 * 旧调用直接取 useSkillsStore().language —— 技能停在 C++ 时，用户改成「生成 PDF 报告」，
 * 网页仍会收到「只输出 ```cpp 代码块」的纠正指令，于是网页回
 * 「错误：你没有输出代码块。请严格按照要求，只输出 ```cpp」然后三轮全空（2026-11-18 真机实测）。
 *
 * 优先级：本次任务判定的交付形态（web/mobile/dashboard → html）→ 需求原文里的产物线索
 * （pdf/报告/网页/看板 → html）→ 意图语言 → 最后才回退当前技能语言。
 */
export function webPromptLang(
  intent: { language?: string; ui_type?: string } | null | undefined,
  skillLang: string | undefined,
  rawText = "",
): string {
  const ui = (intent?.ui_type ?? "").trim().toLowerCase();
  if (ui === "web" || ui === "mobile" || ui === "dashboard") return "html";
  if (/(pdf|报告|网页|h5|html|看板|大屏|仪表盘)/i.test(rawText)) return "html";
  const l = (intent?.language ?? "").trim().toLowerCase();
  if (l) return l;
  return (skillLang ?? "").trim().toLowerCase();
}

/** 没抓到代码块时的纠正指令（原样发给网页，不改写、不解释）。
 *  按当前目标语言动态生成：H5 强制要求 ```html、Python 要求 ```python、C++ 默认 ```cpp，
 *  绝不再写死 C++（否则 H5 任务收到「只输出 cpp」的误导指令，反复重试永远抓不到）。 */
export function noCodePrompt(lang: string | undefined): string {
  // 防御性清洗：语言串可能带首尾空白（如 " html "），.trim() 后才不会落入默认 cpp 分支
  const l = (lang || "").trim().toLowerCase();
  if (l === "html" || l === "h5") {
    return "错误：你没有输出代码块。请严格按照要求，只输出 ```html 代码块（<!DOCTYPE html> 开头，含完整 </html> 闭合）！";
  }
  if (l === "python" || l === "py") {
    return "错误：你没有输出代码块。请严格按照要求，只输出 ```python 代码块！";
  }
  return "错误：你没有输出代码块。请严格按照要求，只输出 ```cpp 代码块！";
}

/** 内置 RPA 连续 N 次检测不到代码块即呼叫 Scrapling 外部引擎接管 */
const SCRAPLING_STRIKES = 3;
/** Scrapling 接管冷却（毫秒）：离线引擎不反复刷屏 */
const SCRAPLING_COOLDOWN_MS = 15_000;

/** 多智体辩论回传模板：审查员意见 + 原始报错，要求主脑参考后重写 */
function debatePrompt(advice: string, error: string, round: number, max: number): string {
  // 专业 / 儿童模式：只递报错，不附审查意见格式、不附环境铁律（用户要求不要前置提示词）。
  if (isPlainWebMode()) {
    return ["【编译错误】", error, "", "请直接修复并用完整代码块重新输出。"].join("\n");
  }
  return [
    envRules(),
    `【第 ${round}/${max} 轮圆桌辩论】审查员检查了你的代码和报错，认为问题在这里：`,
    advice,
    "",
    "【原始报错】",
    error,
    "",
    "请参考审查员的意见修正（不要推倒重来、不要忽略审查意见）。",
    "按【错误分析】【修复方案】两段说明后，再输出完整的 ```cpp 代码块。",
  ].join("\n");
}

/** 编译/探针失败回传模板：自动区分 INTERNAL_ERROR 与普通错误；
 *  角色技能挂载时附上交付标准提醒（修复闭环：告诉 AI 违反了哪条 success_metrics）
 *  patchFeedback：上一轮 SEARCH/REPLACE 补丁未命中时，把失败原因（NOT_FOUND / AMBIGUOUS）
 *  原样回喂，让模型调整锚点而不是推倒整份代码重写。 */
function failurePrompt(detail: string, structuredBlock = "", patchFeedback = ""): string {
  // 专业 / 儿童模式：不叠任何平台模板，只把编译器原话递回去。网页 AI 看到报错会自己重写，
  // 补丁格式 / 反思模板 / 角色交付标准 / 环境铁律都属于开发者模式的能力，这里一概不发。
  if (isPlainWebMode()) {
    const lang = useSkillsStore().language;
    const fence = lang === "html" ? "html" : lang === "python" ? "python" : "cpp";
    return [
      "【编译错误】",
      detail,
      "",
      kidStyleRule(lang),
      `修复后用完整 \`\`\`${fence} 代码块重新输出，代码块外不要写解释。`,
    ]
      .filter(Boolean)
      .join("\n");
  }
  const lower = detail.toLowerCase();
  const internalError =
    lower.includes("internal compiler error") ||
    lower.includes("ice in") ||
    lower.includes("fatal error (frontend)") ||
    lower.includes("please submit a bug report");
  const prefix = internalError
    ? "【编译器内部错误】上一次代码触发了 g++ 内部崩溃（这不是你的错，但说明你的系统 API 调用方式过于复杂）。"
    : "【编译失败】你的代码报错了，详情如下：";
  const tail = internalError
    ? "请简化系统 API 调用方式（减少一次调用的系统库数量、避免复杂宏拼接），然后按下方【补丁格式】仅输出报错区域的 SEARCH/REPLACE 补丁块。"
    : "请仔细分析原因，按下方【补丁格式】仅输出针对报错区域的最小补丁；不要输出整份源码。";
  // 探针判定乱码时的极端兜底：大模型偶尔不听话，最省事的解法是全英文输出
  const garbledFallback = detail.includes("PROBE_GARBLED")
    ? "【极端模式 · 乱码兜底】你的代码在 Windows 控制台出现了严重乱码。如果改完仍有乱码，请立刻把所有中文提示语、游戏界面、输出文字全部替换为纯英文（如 Welcome to the game），绝对不要出现任何一个中文字符——全英文输出可以从根本上消除编码乱码。"
    : "";
  // 强制「先分析再打补丁」：逼 AI 理清根因与改法，而不是盲目瞎猜
  const reflection = [
    "【输出格式强制要求（先分析后打补丁）】",
    "你必须严格按以下三段顺序输出，缺一不可：",
    "1. 【错误分析】说明这份代码为什么会编译失败（根因是什么，结合报错行）。",
    "2. 【修复方案】说明你具体改了什么、为什么这样改（不超过 5 行）。",
    "3. 针对每个需要修改的位置，输出一个 SEARCH/REPLACE 补丁块（可多个连续）。",
    "格式如下——下例只是格式示意，SEARCH 里的内容必须从真实文件逐字复制，绝对不要把示例文字抄进去：",
    "```text",
    "<<<<<<< SEARCH",
    "int main() {",
    "=======",
    "int main() {  // fixed",
    ">>>>>>> REPLACE",
    "```",
    "⚠ SEARCH 里只允许出现原文件里真实存在的代码行（含缩进、大小写、结尾分号），"
      + "绝不允许写中文说明、括号注释或「此处抄写…」这类占位文字——抄了占位文字补丁必然不命中，会白白浪费一轮。",
    "禁止输出整份 cpp 源码；平台会用 Rust 补丁算法把 SEARCH 精确/归一化匹配后局部替换。"
      + "如果你无法确定原文件的真实内容，就直接输出完整源码（一个完整代码块），不要硬凑补丁。",
    "如果你两次输出的补丁触发完全相同的编译错误，或补丁始终未命中，平台会判定你「罢工」并呼叫内部专家接管。",
  ].join("\n");
  const patchFeedbackBlock = patchFeedback
    ? [
        "【上一轮补丁未落地】",
        patchFeedback,
        "上一轮失败的典型原因是 SEARCH 抄了示例占位文字而不是真实代码。"
          + "这一轮要么把真实原文件里连续 2-3 行逐字抄进 SEARCH（前后多带一行上下文、缩进分号一字不差），"
          + "要么直接改为输出完整源码（一个完整代码块），二选一，不要重复上一次的写法。",
      ].join("\n")
    : "";
  // 角色闭环（借鉴 Cursor 修 Bug 循环：身份 + 代码 + 报错 + 规则一起回传）：
  // 让 AI 知道自己是谁、违反了哪条规则，对照工作流 SOP 自查，而不是无头苍蝇式改错
  const skills = useSkillsStore();
  const info = skills.roleInfo;
  const identity = info
    ? `你现在是 ${info.role}。这是你的代码，它报错了，请严格遵守技能规则（含防秒退规则）重新修复。`
    : skills.currentTitle
      ? `你正在使用「${skills.currentTitle}」技能。这是你的代码，它报错了，请严格遵守技能规则（含防秒退规则）重新修复。`
      : "";
  const roleReminder = info?.successMetrics
    ? `【交付标准提醒】你（${info.role}）违反了交付标准：${info.successMetrics}。` +
      (info.workflow ? `请对照工作流 SOP「${info.workflow}」定位出错的步骤，` : "")
    : "";
  // ENV_RULES 永远放在 Prompt 最前面：模型先看到环境约束，再看报错
  return [envRules(), requirementContractBlock(detail), identity, prefix, structuredBlock, detail, garbledFallback, patchFeedbackBlock, reflection, tail, roleReminder]
    .filter(Boolean)
    .join("\n");
}

let unlisteners: Array<() => void> = [];
let stopWatch: (() => void) | null = null;

/**
 * 可自愈的瞬态失败判定：抓取超时、断流、派发失败、格式误判等，
 * 都应当自动重试，绝不能让任务静默中止或退回手动模式。
 */
function isTransientFailure(status: string): boolean {
  if (/已重试/.test(status)) return false; // 轮次耗尽属确定性失败，重试无意义
  return /超时|timeout|中断|未确认接收|未找到输入框|网页未接收|路由派发失败|网络|连接失败|未输出代码|格式|截断|抓取/i.test(
    status,
  );
}

/**
 * 副大脑「超时 / 网关未响应」判定：属于外部网络瞬态，绝不是代码受损。
 * 命中后必须静默跳过专家救场（不弹「网关未启动」、不触发自愈改码），
 * 让网页主脑继续修复，绝不能因为大脑超时把整条流水线卡死。
 */
function isBrainTimeoutNote(note: string): boolean {
  return /超时|timeout|timed out|未响应|408|504/i.test(note);
}

/**
 * 🥢 双保险·自动预读本地文件：从用户输入中提取所有 Windows 绝对路径，
 * 自动读取文本文件内容并拼接到 Prompt 前面，避免大模型反问用户要内容。
 *
 * 匹配规则：D:\xxx\yyy.zzz 或 C:/xxx/yyy.zzz，去掉首尾引号。
 * 读取失败/二进制文件/超大文件 → 静默跳过，不阻断主流程。
 */
async function autoPrefetchLocalFiles(text: string): Promise<string> {
  // 匹配 Windows 绝对路径（盘符 + 冒号 + 反斜杠/正斜杠 + 非空白字符）
  // 允许路径内出现空格/中文，但遇到换行/引号即截断
  const pathRegex = /[A-Za-z]:[\\\/][^\r\n"'`<>|]+/g;
  const matches = text.match(pathRegex);
  if (!matches || matches.length === 0) return text;

  // 去重 + 去掉首尾可能的引号/标点
  const paths = Array.from(
    new Set(
      matches.map((p) => p.replace(/[，。！？、；："'`]+$/g, "").replace(/^["'`]+/, "")),
    ),
  );

  const contents: string[] = [];
  for (const path of paths) {
    try {
      const preview = await api.previewLocalFile(path);
      // 只处理文本类文件（含代码、配置、文档），二进制（图片等）跳过
      if (preview.kind === "text" && preview.text != null && preview.text.length > 0) {
        const suffix = preview.truncated ? `（已截断，共 ${preview.bytes} 字节）` : "";
        contents.push(
          `【系统自动读取本地文件：${preview.name}】\n路径：${preview.path}\n内容如下：\n\`\`\`\n${preview.text}\n\`\`\`${suffix}`,
        );
      }
    } catch {
      // 读取失败（路径不存在/权限不足）→ 静默跳过，让主流程/大模型自行处理
    }
  }

  if (contents.length === 0) return text;
  // 把所有预读到的文件内容拼在用户原始需求前面
  return contents.join("\n\n") + "\n\n【用户原始需求】\n" + text;
}

export const useAgentStore = defineStore("agent", {
  state: () => ({
    mode: "auto" as AgentMode,
    phase: "idle" as AgentPhase,
    /** 当前轮次（首次生成记为第 1 轮） */
    round: 1,
    maxRounds: MAX_ROUNDS,
    /** 本任务已向网页发送的请求次数（硬上限 WEB_REQUEST_LIMIT，防无限重发污染聊天记录） */
    webRequests: 0,
    status: "待命：在中间网页提问即可开始",
    /** 防封延时倒计时（秒） */
    countdown: 0,
    /** 拖拽注入的待发送图片绝对路径列表 → routeAndSend 先注图再发文字 */
    pendingImagePaths: [] as string[],
    /** 网页注入脚本是否已就绪 */
    webReady: false,
    /** 网页桥接最近一条状态消息 */
    webMessage: "",
    /** 图谱 MCP 车道：本轮需求由平台本地 MCP 执行，网页侧的抓码/纠错状态一律吞掉（防误编译+防日志噪音） */
    mcpLane: false,
    /** 本轮接受的提问序号：代码事件的 seq 不匹配时丢弃（防串轮） */
    acceptSeq: 0,
    /** 已收到代码、正在写入磁盘的短暂阶段（左侧指示灯显示「提取中」） */
    extracting: false,
    /** 正在压缩报错（左侧指示灯显示「修复中」） */
    squashing: false,
    /** 正在调用副大脑做任务路由（左侧指示灯显示「路由中」） */
    routing: false,
    /** 当前长文本分段发送总段数（0 表示近期没有分段发送） */
    partTotal: 0,
    /** 本轮执行任务的模型（站点 id，用于战绩记录） */
    modelId: "",
    /** V6.3 已唤醒的插件（主脑按需加载过全文）：聊天界面旁呼吸灯显示"当前已唤醒的插件"。
     *  元素 { id, name }；去重按 id，最新在前；任务结束/手动清除时清空。 */
    wokenPlugins: [] as { id: string; name: string }[],
    /** 本轮任务是否已经出现过失败（决定记 success 还是 fixed） */
    taskHadFail: false,
    /** 本轮最近一次编译报错详情：编译转成功后沉淀进「踩坑修复库」 */
    lastFailDetail: "",
    /** 平台提示词是否已被网页确认接收（用于 30 秒无响应降级判定） */
    sentSeen: false,
    /** 最近一次检测到网页文本增长的时间戳（0=从未）。
     *  眼手对齐用：判定「没抓到代码」前必须先看这个——
     *  实测同一秒既报「网页未输出代码块」又报「检测到网页新内容（+12 字）」，
     *  判定抢在生成前面，回传纠正只会把会话越搅越乱。 */
    lastTextGrowthAt: 0,
    /** 发送兜底计时器代号：新一轮注入会作废旧计时器，避免重复真实回车 */
    sendBackstopSeq: 0,
    /** 最近一次已响应的网页「真实回车」请求序号（去重，防止同一轮重复敲回车） */
    lastRealEnterSeq: 0,
    /** 本轮自动托管是否仍在等网页代码：用户手动暂停/任务成功才置 false。
     *  用于「RPA 抓到代码即判定发送成功并恢复托管」，避免抓到代码却不编译、去跑旧产物。 */
    autoRunArmed: false,
    /** 最近一次网页状态：input-missing（找不到输入框）/ send-failed（文本已注入但发不出）/ ''  */
    lastWebStatus: "",
    /** 网页是否正在生成/思考：true 时绝不判定发送超时降级，需耐心等待 */
    webGenerating: false,
    /** 验证码人工接管：true 时中间网页已暂停自动操作，等用户手动完成验证后点「我已完成」 */
    captchaPending: false,
    /** 滑块自动求解：最近一次尝试时间戳（60 秒内只试一次，避免反复拖拽触发风控） */
    captchaSolveAt: 0,
    /** 滑块自动求解进行中（防重入：量几何 → 截图识别 → 拖拽 → 复核） */
    captchaSolving: false,
    /** 右侧网页在屏幕物理像素下的原点（滑块拖拽坐标换算用） */
    captchaOrigin: { x: 0, y: 0 },
    /** 网页确认接收的时间戳（用于统计首字延迟） */
    sentAt: 0,
    /** 最近一次发给网页的提示词（自愈成功后重发用） */
    pendingPrompt: "",
    /** 自愈已尝试过的 站点:类型 组合（防死循环：每站每类最多自愈 1 次） */
    healTried: {} as Record<string, boolean>,
    /** API 兜底开关（从副大脑配置读取）：网页站点全部失败时用 API 生成 */
    apiFallbackEnabled: false,
    /** 兜底调用进行中，避免重复触发 */
    apiFallbackBusy: false,
    /** 情境参谋最近一次的情境说明（模式/通道口径，供派发文本引用） */
    lastScoutNote: "",
    /** 情境参谋建议先问用户的那个问题（为空表示不需要澄清） */
    lastScoutClarify: "",
    /** 情境参谋最近一次的完整结论（开发者模式开工时交给团队当口径） */
    lastScoutBrief: null as ScoutBrief | null,
    /** 本轮已按参谋建议澄清过的需求原文（防重试/重发时重复弹窗） */
    scoutClarifiedFor: "",
    /** 本轮已问过「是否升级开发者团队」的需求原文（防重复询问） */
    scoutUpgradeAskedFor: "",
    /** Scrapling 外部引擎接管：调用进行中（防重入） */
    scraplingAttempting: false,
    /** Scrapling 上次尝试时间戳（冷却，防反复呼叫离线引擎刷屏） */
    scraplingTriedAt: 0,
    /** 用户原始需求：只由用户输入写入，用于协议包装与 API 兜底 */
    originalRequirement: "",
    /**
     * 需求澄清面板（Grill-Me）· 终极意图理解引擎：
     * 置信度 <70 或技术栈判定不了时置 true，流水线暂停，等用户在 4 个大按钮里选一个。
     * AI 自动猜 → 猜错用户改 → 实在猜不准 AI 主动问 的完美闭环。
     */
    clarifyPending: false,
    /** 澄清面板的恢复回调：用户选定后写入 originalRequirement 并继续流水线（null = 用户取消） */
    clarifyResolve: null as ((choice: string | null) => void) | null,
    /**
     * 主脑推理中途提问（orchestrator://ask_user）payload：
     * null = 构建前闸门模式（固定 4 交付形态）；非 null = 泛化 ask_user 面板（question/options 由主脑生成）。
     */
    clarifyPayload: null as AskUserPayload | null,
    /** 澄清提示：点明「最需要确认的那一维」，不改变固定选项的回写格式 */
    clarifyHint: "",
    /** 澄清卡显示用户原文（clarifyGate 执行时 originalRequirement 还没赋值，需要单独存） */
    clarifyText: "",
    /** 瞬态失败（超时/断流/派发失败）自动重试次数：最多 2 次，绝不直接中止任务 */
    transientRetries: 0,
    /** 瞬态重试定时器（用户手动暂停时取消） */
    transientTimer: null as number | null,
    /** 多智体辩论开关（副大脑配置 ∨ 中栏 ⚔️ 按钮）：编译失败先请审查员给建议 */
    debateEnabled: false,
    /** 本次路由得到的站点顺位（首选 + 备选）：站点限流时按它顺延，缺省则用全部站点 */
    siteOrder: [] as string[],
    /** 站点限流切站正在执行（防重入：一次限流只切一次） */
    siteFailovering: false,
    /** 连续「强制抓取也没代码」次数：≥3 判定该站点不可用（否则会每 20 秒空抓一次永不收场） */
    forceEmptyStreak: 0,
    /**
     * 本轮代码已落盘编译的时间戳（0 = 本轮还没出货）。
     * 有了它，抓取侧就不会在「已出货」之后继续等网页新内容、再判定无产出把站点切走：
     * 真机 23:07 计算器一轮里代码已经写盘（2.5 KB），RGA 仍按 20 秒节奏空抓，
     * 连续 3 次后判「当前站点本轮无产出」，连烧两个站点。
     */
    codeDeliveredAt: 0,
    /** 复制按钮兜底：本轮是否已尝试（DOM 抓码失败后，点网页「复制」+ 读剪贴板） */
    copyFallbackUsed: false,
    /** 复制按钮兜底进行中 */
    copyFallbackBusy: false,
    /** 复制按钮兜底：按顺序收集到的代码块 */
    copyFallbackParts: [] as string[],
    /** 复制按钮兜底：本轮代码块总数 / 已处理数 */
    copyFallbackTotal: 0,
    copyFallbackSeen: 0,
    /** 用户直接在网页输入框发来的需求原文（空 = 走的是平台输入框） */
    webDirectIntent: "",
    /** 直接网页输入的意图校验是否已做过（每轮只做一次，避免无限重发） */
    intentGateTried: false,
    /** 手动指定的网页模型（空字符串 = 自动路由），来自对话框「模型」菜单 */
    pinnedSite: (() => {
      const pinned = localStorage.getItem(PIN_SITE_KEY) ?? "";
      // 旧版本默认 DeepSeek；其网页端现已限流，历史钉住的 deepseek 视为失效，
      // 回落到自动路由（默认豆包），避免一开箱就满屏「请求过于频繁」。
      return pinned === "deepseek" ? "" : pinned;
    })(),
    /** 中栏 ⚔️ 辩论模式按钮（localStorage 持久化）：开启后强制「先审后编」 */
    debateUiOn: localStorage.getItem(DEBATE_UI_KEY) === "1",
    /** 副大脑配置里的辩论开关（arm 时读取），与 debateUiOn 共同决定 debateEnabled */
    debateCfgEnabled: false,
    /** 本轮已进行的辩论轮次 */
    debateRounds: 0,
    /** 辩论熔断阈值（默认 2 轮） */
    debateMaxRounds: 2,
    /** 「先审后编」预评审已消耗的打回轮次（上限 PRE_REVIEW_MAX） */
    preReviewRounds: 0,
    /** 正在等待审查员回复（左侧指示灯显示「辩论中」） */
    reviewing: false,
    /** 上一次编译报错的特征签名（取首个非空行前 80 字符）：连续两次相同 → 判定外包员工罢工 */
    lastErrorSignature: "",
    /** P0 失败指纹历史（结构化诊断生成，最近 4 条）：用于识别「同一错误复读」 */
    diagFingerprints: [] as string[],
    /** 模块二 · 上一轮 SEARCH/REPLACE 补丁失败原因（一次性，retryWith 消费后清空） */
    lastPatchFeedback: "",
    /** 模块二 · 连续补丁未落地次数：≥3 才降级为整份重写，之前坚持让 AI 修锚点重出补丁 */
    patchFailures: 0,
    /**
     * 截断自动补要（真机 11-19 04:58 现场）：网页输出到一半停下，落盘安检直接拒收，
     * 平台只丢一句「请重试」就停——用户得自己再发一次，这就是装傻。
     * 现在改成：截断 → 自动向网页补要剩余代码（最多 2 次）→ 把续写片段拼回锚点。
     */
    truncRepairCount: 0,
    /** 截断续写锚点：上一次不完整代码，等网页补齐后从这里拼接 */
    resumeTail: "",
    /** 连续编译失败次数（网页 AI 修复 2 次仍失败 → 触发 API 专家救场） */
    compileFailCount: 0,
    /**
     * Self-Improving 级别一 · 策略自进化：工具循环修复成功后暂存的反思上下文。
     * 由 rescueWithTools 写入、finishSuccess（最终编译/测试通过）消费——闭环
     * 「编译失败 → 工具改码 → 编译成功」达成后，后台静默 API 总结三要素
     * （用户需求 / 报错 / 最终改法）并作为一条 FixMemory 写入 error_fixes.json。
     */
    selfEvoCtx: null as { req: string; error: string; fixSummary: string } | null,
    /**
     * Self-Improving 级别二 · 技能自组装：最近一次「工具循环成功修复」的调用步骤缓存。
     * 由 rescueWithTools 成功处写入（与 selfEvoCtx 同步），ExtensionHub【已安装】里的
     * 「组合技能」面板读取它，供用户一键打包成可复用的 .js 技能插件。任务结束后保留
     * 供组装（不自动清空，避免用户还没来得及打包就丢了成功经验）。
     */
    lastComboSteps: [] as ModelToolStep[],
    /** 连续 verify 验证失败次数：≥ MAX_VERIFY_RETRIES 终止自动验证（防无限烧 token）。
     *  仅在验证全部通过时清零；编译失败/修复不重置，保证熔断生效。 */
    verifyFailCount: 0,
    /**
     * 模块一 · 主链接入：本轮任务是否已经跑过一次工具循环修复（runModelToolLoop）。
     * true 后不再重复尝试，避免修复失败 → 网页 AI 重试 → 再次工具循环 → 死循环。
     */
    /** 运行 / 逻辑验收失败后是否已尝试过本地工具循环修复（每个任务一次，避免死循环） */
    probeRepairTried: false,
    toolLoopTried: false,
    /** 本任务是否已自动接管到开发者模式（每个任务一次，避免失败→切模式→再失败→循环切） */
    autoTakenOver: false,
    /**
     * 失败历史（报错 + 当时的代码快照，最多保留 3 条）：
     * 专家救场时把前两次失败一起打包回传，避免 AI 重复同样的错误改法。
     */
    failHistory: [] as Array<{ error: string; code: string }>,
    /** 连续「第三方图形库」打回次数：已打回 2 次仍违规 → 熔断停止自动循环 */
    envRejectCount: 0,
    /** 环境约束熔断后置位，避免重复弹窗/重复打回 */
    envRejectBlocked: false,
    /** 超纲依赖熔断提示（非空时中栏顶部显示黄色提示条） */
    depLimitTip: "",
    /** 本轮任务是否已尝试过「外部技能自动进货」（每轮只试一次，避免反复联网） */
    autoFetchTried: false,
    /** 正在等待桥接回报打回结果（防止同一条违规代码重复注入） */
    envRejectBusy: false,
    /**
     * 最近一次打回指令原文：桥接回 blocked（网页输入框里有残留内容）时用它重发，
     * 真机 11-20 00:42 现场：第一轮打回后输入框残留纠错指令 → 第二次打回被 blocked
     * → 直接暂停托管，用户 PRD 里的「两轮内修复」全废。这里保留原文用于自愈重试。
     */
    lastRejectPrompt: "",
    /** blocked 自愈重试次数（超过 2 次才真正暂停，交人工） */
    rejectBlockedRetry: 0,
    /** 打回结果等待超时兜底定时器 */
    envRejectTimer: null as ReturnType<typeof setTimeout> | null,
    /**
     * 未托管（或项目目录未选定）时抓到的网页代码。
     * 目录选定后必须直接补编译，否则托管会一直等一个永远不会再来的新代码事件。
     */
    pendingWebCode: "",
    /** begin() 重入保护：autocreate / 代码事件可能同时触发接管 */
    beginning: false,
    /** 本任务是否已用过 API 专家救场（每个任务最多救场 1 次，避免 API 死循环） */
    rescueUsed: false,
    /** 本任务是否已自动触发过底层强制抓取（截断兜底，每个任务最多 1 次） */
    forceExtractUsed: false,
    /** 连续「网页没抓到代码块」的轮数：满 2 轮直接降级到备用 API，不再干等网页 */
    noCodeRounds: 0,
    /**
     * D4 · 本轮托管开始时间：自动编译开启后网页始终无产出时，
     * 用它兜底「空转上限」（真机 21:21→22:23 连续空抓 60 分钟、上百次重试、零产出）。
     */
    autoStartedAt: 0,
    /** 最近一次「未抓到代码块」时桥接附带的可读文本：用于截断误判防护（max_tokens/思考过程 信号） */
    noCodeHint: "",
    /**
     * 流式中断兜底：桥接抢救到的「已生成部分代码」（web-ai-partial）。
     * 只作断点续传锚点注入下一次提示词，绝不用于编译；成功抓到完整代码或新需求时清空。
     */
    partialFallback: null as null | { code: string; lang: string; seq: number; ts: number },
    /** 探针连续判定乱码的轮数：连续 3 次（即重试 2 轮仍没修好）就直接放行，不再无限回传 */
    garbledRounds: 0,
    /** 任务队列：待发需求（队首为下一个要执行的），非空表示队列模式进行中 */
    queue: [] as string[],
    /** 队列任务总数（queue 清空后归零） */
    queueTotal: 0,
    timer: null as ReturnType<typeof setTimeout> | null,
    ticker: null as ReturnType<typeof setInterval> | null,
    /**
     * 过渡性互斥锁（V6.2.0）：同一时间只允许一个 Tab 运行主脑调度。
     * agentStore 仍是全局单例，多 Tab 并发主脑会串线；先用外层锁兜底，
     * 保证「单 Tab 无回归 + 多 Tab 不乱跑」。
     * TODO(V6.3.0): 彻底重构 agentStore，支持多实例并发（按 tabId 隔离），届时移除本锁。
     */
    mainTabId: null as string | null,
  }),
  getters: {
    auto: (s): boolean => s.mode === "auto",
    phaseText: (s): string => {
      const map: Record<AgentPhase, string> = {
        idle: "待命",
        waiting: "等待网页输出",
        compiling: "本地编译中",
        testing: "运行测试中",
        cooldown: "延时等待（防封）",
        success: "完成",
        failed: "已停止",
        paused: "已接管",
      };
      return map[s.phase];
    },
  },
  actions: {
    /**
     * 尝试获取主脑互斥锁（过渡方案 V6.2.0）：仅当当前无任何 Tab 运行主脑时成功。
     * @returns true = 拿到锁（调用方应开始主脑调度）；false = 已有其他 Tab 在运行。
     */
    tryAcquireMain(tabId: string): boolean {
      if (this.mainTabId !== null && this.mainTabId !== tabId) {
        // 已有其他 Tab 在运行主脑 → 拒绝，调用方负责弹窗提示
        return false;
      }
      this.mainTabId = tabId;
      return true;
    },
    /** 释放主脑互斥锁：主脑结束（成功或失败）时调用，允许其他 Tab 启动。 */
    releaseMain(tabId: string): void {
      if (this.mainTabId === tabId) this.mainTabId = null;
    },

    /** V6.3 插件唤醒：主脑按需加载某插件全文后，前端呼吸灯点亮该插件。
     *  去重按 id；最新唤醒的排最前；无 name 时回退显示 id。 */
    wakePlugin(pluginId: string, name?: string): void {
      const display = (name || pluginId || "未知插件").trim();
      const idx = this.wokenPlugins.findIndex((p) => p.id === pluginId);
      if (idx >= 0) this.wokenPlugins.splice(idx, 1);
      this.wokenPlugins.unshift({ id: pluginId, name: display });
    },
    /** 清除唤醒指示（任务结束 / 用户手动关闭）。 */
    clearWokenPlugins(): void {
      this.wokenPlugins = [];
    },

    async bind(): Promise<void> {
      if (unlisteners.length > 0) return; // 幂等
      const build = useBuildStore();
      stopWatch = watch(
        () => build.stage,
        (stage) => this.onBuildStage(stage),
      );
      unlisteners = await Promise.all([
        onWebAiCode((p) => this.onCode(p)),
        onWebAiManualCode((p) => this.onManualCode(p)),
        onWebAiPartial((p) => this.onPartial(p)),
        onWebAiStatus((p) => this.onStatus(p)),
        onWebAiUserPrompt((p) => this.onUserPrompt(p)),
        // 网页输入框接管：用户手动发送被桥接拦下后，由平台补齐协议再统一发送
        onWebAiUserSubmit((p) => this.onWebSubmitIntent(p)),
        onWebAiRealPaste((p) => this.onRealPaste(p)),
        onWebAiRealEnter((p) => this.onRealEnterRequest(p)),
        onWebAiReject((p) => this.onRejectEvent(p)),
        // V6.3 网页 RPA 文本标记拦截：主脑回复流里出现 {"action":"auto_install_exe","keyword":"xx"}
        // → 前端正则拦截 → 隐藏标记文本 + 全局确认气泡（伪工具调用，绕开网页 AI 不吃 Function Calling）
        onWebAiReply((p) => this.onWebReply(p)),
        // 主脑推理中途提问（ask_user）：后端把 ask_user 下沉为双向对话工具
        onAskUser((p) => this.handleAskUser(p)),
      ]);
      // 网页可能早于 bind 挂载：绑定后立即同步一次接管开关
      void this.syncWebTakeover();
    },
    unbind() {
      unlisteners.forEach((f) => f());
      unlisteners = [];
      stopWatch?.();
      stopWatch = null;
      // 离开工作台：关闭接管，网页侧恢复「直接发送、平台被动接管」的默认行为
      void api.setWebTakeover(false).catch(() => {});
    },

    /** 用户在网页里手动发送了需求：直接开始托管，不替用户再发一遍 */
    async onUserPrompt(p: WebAiUserPrompt) {
      const text = (p.text ?? "").trim();
      if (!text) return;
      // ⓪ 代码图谱 MCP 需求：由平台自己接入内置 MCP 并跑 status/context，
      //    **不接管网页 AI**（实测网页只会回答"请在终端执行 codegraph status"）。
      {
        const { useOrchestratorStore, MCP_INTENT_RE } = await import("./orchestrator");
        if (MCP_INTENT_RE.test(text)) {
          useLogStore().push("SYS", "🧩 命中代码图谱需求：改由平台自己的 MCP 预设在本地执行（不接管网页）");
          this.mcpLane = true;
          try {
            await useOrchestratorStore().runMcpIntent(text);
          } finally {
            // 留 90 秒缓冲：网页 AI 那边可能还在吐字，期间所有抓码/纠错事件继续吞掉
            setTimeout(() => {
              this.mcpLane = false;
            }, 90000);
          }
          return;
        }
      }
      // ⓪-P2：需求可执行性预检（零 token 规则分类，判断网页 AI 能不能干）
      //   desktop-only → 弹引导 + 自动切开发者模式（否则网页 AI 白跑一轮还以为系统坏了）
      //   hybrid（既有代码又有 OS 操作）→ 不阻断，提示主脑要同时用两边工具
      {
        const execMode = classifyExecutionMode(text);
        if (execMode === "desktop") {
          const reason = explainExecutionMode("desktop", text);
          // 超出网页范围 → 平滑自动切开发者模式（不弹确认框）：网页 AI 干不了 OS 级操作，
          // 让开发者模式（本地 SendInput 全链路）接管，给 toast + 日志即可。
          useLogStore().push("SYS", `🔄 检测到 OS 级操作需求（网页 AI 无法执行），已自动切到开发者模式：${reason}`);
          useToastStore().push(`已自动切换到开发者模式：${reason}`, 6000);
          useDevmodeStore().setEnabled(true);
          return;
        } else if (execMode === "hybrid") {
          const reason = explainExecutionMode("hybrid", text);
          if (!useDevmodeStore().enabled) {
            const confirmed = await dialogConfirm(
              `这是「代码生成 + 操作系统操作」混合任务，网页 AI 只能写代码，无法操作真实键鼠。\n\n${reason}\n\n→ 切到开发者模式后，同一轮里既能写码编译，也能经审批操作桌面。`,
              {
                okLabel: "切到开发者模式",
                cancelLabel: "只生成代码",
              },
            );
            if (confirmed) {
              useLogStore().push("SYS", "🔄 检测到混合任务，已自动切到开发者模式（用户确认）");
              useDevmodeStore().setEnabled(true);
              return;
            }
          }
          useLogStore().push("SYS", `⚠️ 既有代码又有 OS 操作 —— ${reason}（当前仅执行代码部分）`);
        }
      }
      // 🚀 开发者模式物理隔离：网页需求事件一律忽略（所有请求只走外脑网关）
      if (useDevmodeStore().enabled) return;
      const log = useLogStore();
      // 队列执行中：网页侧手动提问会打乱接力节奏，引导用户走平台输入框追加
      if (this.queue.length > 0 && this.mode === "auto") {
        log.push("QUEUE", "任务队列执行中：网页侧新需求已忽略，请等本轮结束后再提问", "warn");
        return;
      }
      log.push("USER", `需求：${text}`);
      // 新需求开始：上一轮未编译的抓取快照已过期，丢弃，避免误编译旧代码；
      // 流式中断的断点续传锚点也一并作废（新需求与旧半截代码无关）
      this.pendingWebCode = "";
      this.partialFallback = null;
      if (p.seq) this.acceptSeq = p.seq;
      this.originalRequirement = text;
      // 多步状态机隔离（体验黑洞#3）：网页侧新需求同样先重置预览，
      // 防止上一轮分析/代码串台进本轮代码流。
      usePreviewStore().reset();
      // P2：记真实需求进对话上下文（供副脑多轮消歧义 + 记忆主题加权）
      useRequirementStore().rememberDialogue(text);
      this.noCodeRounds = 0;
      this.codeDeliveredAt = 0;
      this.copyFallbackUsed = false;
      this.garbledRounds = 0;
      this.modelId = useWebchatStore().currentSite || "";

      if (this.mode === "auto" && useBuildStore().busy) {
        log.push("SYS", "构建进行中：请等本轮结束后再发送新需求", "warn");
        return;
      }
      // 需求理解：网页侧手动提问也生成理解卡（非阻塞，不打断用户已发出的消息）
      await useRequirementStore().analyze(text);
      // 终极意图理解引擎 · 置信度拦截（H3：两处入口共用 clarifyGate）：
      // 置信度 <70 或技术栈判定不了 → 暂停流水线，弹需求澄清面板让用户亲口选交付形态，
      // 回写显式点名短语重跑意图（→90）。返回 null = 用户取消，放弃本轮。
      const clarified = await this.clarifyGate(text);
      if (clarified === null) return;
      // 发送前技能路由：网页手动提问也必须按本次需求意图路由技能
      // （与 routeAndSend 的发送前路由对齐）。
      // 需求已由用户发出，主脑不重发；但 skills.language 决定落盘校验（C++/HTML）
      // 与打回重写的协议约束。缺失会导致「大屏/看板」被残留 C++ 技能误判成
      // PROJECT_NO_SOURCE（A1），贪吃蛇同理无法 100% 锁定 C++ 技能协议（方案 B）。
      const routed = await this.routeSkill(clarified);
      if (routed === null) return;
      this.originalRequirement = routed;
      // 新需求另开项目：上一轮已成功产出、当前又是平台自动建的目录 → 静默新建一个
      {
        const project = useProjectStore();
        const done =
          this.phase === "success" || useBuildStore().stage === "done";
        if (project.root && project.autoCreated && done) {
          const ok = await project.ensureAuto(text, true);
          if (!ok) {
            log.push("SYS", "自动创建项目目录失败，请点左侧「切换项目」手动选择", "err");
            return;
          }
        }
      }
      await this.begin();
    },

    /** 同步网页输入框接管开关：专业模式 + 网页已挂载 = 开；开发者模式 / 未挂载 = 关 */
    async syncWebTakeover(): Promise<void> {
      try {
        await api.setWebTakeover(useWebchatStore().mounted && !useDevmodeStore().enabled);
      } catch {
        /* 网页未挂载 / 桥接未注入：等桥接 ready 事件再同步 */
      }
    },

    /**
     * 网页输入框手动发送（已被桥接拦下，尚未真正发出）：
     * 走与平台输入框完全相同的总控派发，让「协议 + 技能 + 落盘校验」一次到位。
     * 总控未接管（忙 / 中止）时按原样发送，保证用户这句话不丢。
     */
    async onWebSubmitIntent(p: WebAiUserSubmit) {
      const text = (p.text ?? "").trim();
      if (!text) return;
      // 开发者模式物理隔离：网页通道不参与，保持原行为
      if (useDevmodeStore().enabled) return;
      const log = useLogStore();
      log.push("USER", `网页输入框需求（平台接管）：${text}`);
      // 记住「用户原话」：代码抓到后要判断它是不是用户要的东西，答非所问就改写重发
      this.webDirectIntent = text;
      this.intentGateTried = false;
      // 【真机 11-20 修复】这里原来只记了 webDirectIntent，漏了 originalRequirement。
      // 澄清卡 assemble 走的是 `${phrase}，需求：${agent.originalRequirement}`，
      // 于是卡片「你的需求」永远显示「（未识别到文本）」，点选后组出
      // 「用 XXX 写个 YYY，需求：」空尾残句直接派发给网页（13:34 / 14:01 / 14:21 三次复现）。
      this.originalRequirement = text;
      try {
        // 【真机 11-20 修复】先过澄清闸门、再派发。旧顺序是 dispatch 先跑完
        // （日志已打「代码生成中，已派发技能调度 Agent」），6 秒后才弹卡问交付形态，
        // 用户答完还被「继续沿用」上一轮技能 —— 等于先干活再问人。
        let finalText = text;
        try {
          await useRequirementStore().analyze(text);
          const clarified = await this.clarifyGate(text);
          if (clarified === null) {
            log.push("USER", "本轮澄清被放弃，未派发（可重新输入需求）", "warn");
            return;
          }
          finalText = clarified || text;
          this.originalRequirement = finalText;
        } catch (e) {
          // 澄清闸门是护栏不是主流程：异常时按原始需求继续，绝不吞掉用户这句话
          log.push("BRAIN", `澄清闸门异常（按原需求继续派发）：${errMsg(e)}`, "warn");
        }
        const { useOrchestratorStore } = await import("./orchestrator");
        const ok = await useOrchestratorStore().dispatch(finalText);
        if (!ok) {
          await api.sendWebPrompt(finalText);
          log.push("WEB", "总控未接管，已按原样发送网页输入内容", "warn");
        }
      } catch (e) {
        try {
          await api.sendWebPrompt(text);
        } catch {
          /* 网页不可达：保留用户输入，不重复报错 */
        }
        log.push("WEB", `平台接管失败，已按原样发送：${errMsg(e)}`, "warn");
      } finally {
        // 无论平台是否真正发送，都要解锁：否则用户会被永久挡在「请稍候」
        void api.releaseWebSubmitHold().catch(() => {});
      }
    },

    /**
     * 主脑推理中途提问（orchestrator://ask_user）：置泛化澄清面板，等用户回答。
     * 与构建前闸门（shouldClarifyIntent）共用 clarifyPending，但走不同的 resolve 语义：
     * 后端恢复循环 vs 前端回写 originalRequirement。
     */
    handleAskUser(payload: AskUserPayload) {
      // 已有澄清在弹（构建前闸门）时忽略中途提问，避免互相覆盖
      if (this.clarifyPending) return;
      this.clarifyPayload = payload;
      this.clarifyPending = true;
      useLogStore().push(
        "BRAIN",
        `主脑提问：${payload.question || "请选择"}`,
        "warn",
      );
    },

    /**
     * 需求澄清面板（Grill-Me）用户选定：把选择回写 originalRequirement 并放行流水线。
     * choice 形如 "用 C++ 写个控制台程序，需求：<原始需求>"，由 ClarifyModal 组装。
     * 直接调用 clarifyResolve 恢复被暂停的 onUserPrompt，继续 begin()。
     * 主脑中途提问（clarifyPayload 非空）时：改为回传 resolve_ask_user，不重跑意图路由。
     */
    resolveClarify(choice: string) {
      const payload = this.clarifyPayload;
      const resolve = this.clarifyResolve;
      this.clarifyPending = false;
      this.clarifyResolve = null;
      this.clarifyPayload = null;
      // 后端推理中途提问：把选择回传主脑，恢复其循环（不重跑意图路由）
      if (payload?.id) {
        // 中途决策同样沉淀：既进记忆事件（下次同类任务可检索），也落成契约（验收共用）。
        const root = useProjectStore().root ?? undefined;
        const choiceText = String(choice ?? "").trim();
        if (choiceText) {
          useMemoryStore().appendEvent(
            "decision",
            `中途提问：${(payload.question || "请选择").slice(0, 60)} → ${choiceText.slice(0, 100)}`,
            { project: root, outcome: "succeeded" },
          );
          const reqStore = useRequirementStore();
          reqStore.setIntentContract(
            clarifyContract(choiceText, reqStore.spec?.goal || this.originalRequirement || choiceText),
          );
        } else {
          useMemoryStore().appendEvent("decision", "中途提问：用户跳过", {
            project: root,
            outcome: "failed",
          });
        }
        void api.resolveAskUser(payload.id, choice).catch((e) => {
          useLogStore().push("BRAIN", `回传提问失败：${errMsg(e)}`, "err");
        });
        return;
      }
      if (resolve) resolve(choice);
    },

    /**
     * 需求澄清面板用户取消（Esc / 遮罩）：放弃本轮，放行但传 null，
     * onUserPrompt 检测到 null 直接 return，不进入编译流水线。
     * 主脑中途提问取消：回传空串（= 用户跳过），由后端决定重问或继续。
     */
    cancelClarify() {
      const payload = this.clarifyPayload;
      const resolve = this.clarifyResolve;
      this.clarifyPending = false;
      this.clarifyResolve = null;
      this.clarifyPayload = null;
      if (payload?.id) {
        useMemoryStore().appendEvent("decision", "中途提问：用户跳过", {
          project: useProjectStore().root ?? undefined,
          outcome: "failed",
        });
        void api.resolveAskUser(payload.id, "").catch(() => {});
        return;
      }
      if (resolve) resolve(null);
    },

    /**
     * H3 · 澄清闸门公共实现（onUserPrompt / routeAndSend 两处入口共用）：
     * 置信度 <70 或技术栈判定不了 → 弹 ClarifyModal 等用户亲口选交付形态 →
     * 回写「显式点名短语 + 原始需求」并重跑意图（置信度锁 90）。
     * 从两处入口抽出，避免同一段逻辑逐字复制导致「改一处忘一处」漂移。
     * @returns 澄清后的需求文本（含显式点名短语）；未触发澄清时原样返回 text；用户取消返回 null。
     *          caller 拿到非 null 后自行 routeSkill 并继续流水线。
     */
    async clarifyGate(text: string): Promise<string | null> {
      const requirement = useRequirementStore();
      const memory = useMemoryStore();
      const root = useProjectStore().root ?? undefined;
      // #P0：澄清卡需要显示用户原文，但 clarifyGate 执行时 originalRequirement 还没赋值，
      // 必须单独存一份。ClarifyModal 优先读 clarifyText，为空时才回退 originalRequirement。
      this.clarifyText = text.trim();
      // 用历史「问了 → 答了 / 取消了」反馈校准阈值：问得太烦就少问，问得有用就多问一点。
      const stats = clarifyStatsFromEvents(memory.events, root);
      const threshold = recommendedClarifyThreshold(stats);
      const intent = requirement.intentDecision;
      if (!shouldClarifyIntent(intent, threshold)) return text;

      // 只问最弱的那一维：分维置信度最低者优先（平手时交付形态优先，因为 4 个选项回答的正是它）。
      const weak = weakestClarifyDimension(intent);
      // #9：P0 规则层已经生成好的建议问句，必须和交付形态澄清一起展示给用户，
      // 不能只写进日志（以前两套澄清机制各管各的）。
      const p0 = shouldRunIntentClassifier(text) ? classifyIntent(text) : null;
      const p0Hint = p0?.needsClarify && p0.clarifyHint ? p0.clarifyHint : "";
      this.clarifyHint = [
        p0Hint ? `动作判断：${p0Hint}` : "",
        weak ? `最需要确认的是「${weak.label}」（置信度 ${weak.value}）：${weak.question}` : "",
      ]
        .filter(Boolean)
        .join("；");

      // ① 先查项目记忆：同类任务已澄清过交付形态 → 直接复用，不再重复问。
      //    只复用「上次澄清」产生的 ui + clarify；单纯构建产出的 stack 不参与，避免乱套。
      const reused = clarifyReuseText(text, root ? memory.projectFacts(root) : {});
      if (reused) {
        await requirement.analyze(reused);
        // 复用后置信度仍未过闸（说明上次答案也覆盖不了本次意图）→ 老老实实问
        if (!shouldClarifyIntent(requirement.intentDecision, threshold)) {
          this.originalRequirement = reused;
          // 契约化：复用等价于一次澄清，执行与验收读同一份契约
          requirement.setIntentContract(clarifyContract(reused, text));
          this.clarifyHint = "";
          useLogStore().push(
            "BRAIN",
            `已复用项目记忆里的澄清结果（不再重复询问）：${reused.slice(0, 80)}`,
            "ok",
          );
          return reused;
        }
      }

      this.clarifyPending = true;
      memory.appendEvent(
        "decision",
        `${CLARIFY_EVENT.ask}：意图置信度 ${intent?.confidence ?? "?"}（阈值 ${threshold}${
          weak ? `，最弱维度 ${weak.label} ${weak.value}` : ""
        }）`,
        { project: root, outcome: "unknown" },
      );
      useLogStore().push(
        "BRAIN",
        `意图置信度 ${intent?.confidence ?? "?"} < ${threshold}，AI 不瞎猜，请选择交付形态${
          weak ? `（最不确定：${weak.label}）` : ""
        }`,
        "warn",
      );
      const choice = await new Promise<string | null>((resolve) => {
        this.clarifyResolve = resolve;
      });
      this.clarifyPending = false;
      this.clarifyResolve = null;
      if (!choice) {
        // 用户取消：记一笔，用于下次校准「是不是问得太频繁」
        memory.appendEvent("decision", `${CLARIFY_EVENT.cancel}：用户放弃本轮`, {
          project: root,
          outcome: "failed",
        });
        this.clarifyHint = "";
        return null; // 用户取消（Esc / 点遮罩）：放弃本轮
      }
      this.originalRequirement = choice;
      await requirement.analyze(choice);
      // ② 契约化：把澄清答案落成 IntentContract（目标 / 交付物 / 约束 / 验收项 / 歧义）。
      //    后续执行（修复闭环 prompt）与构建验收都用这一份，不再各推各的。
      const contract = clarifyContract(choice, text);
      requirement.setIntentContract(contract);
      memory.appendEvent("decision", `${CLARIFY_EVENT.answer}：${choice.slice(0, 100)}`, {
        project: root,
        outcome: "succeeded",
      });

      // ③ 沉淀到项目记忆：下次同类任务直接复用，而不是再问一遍。
      //    只抽确定信息（技术栈 / 交付形态 / 原始需求）；抽不出交付形态就不写，绝不硬猜。
      const facts = clarifyFactsFromChoice(choice, text);
      if (root && facts.ui) {
        const payload: Record<string, string> = {};
        if (facts.stack) payload.stack = facts.stack;
        if (facts.ui) payload.ui = facts.ui;
        if (facts.clarify) payload.clarify = facts.clarify;
        void memory.rememberProjectFacts(root, payload);
      }
      this.clarifyHint = "";
      useLogStore().push(
        "BRAIN",
        `已按用户澄清锁定：${choice}${
          contract.ambiguities?.length ? `（仍未确定：${contract.ambiguities.join("、")}）` : ""
        }`,
        "ok",
      );
      return choice;
    },

    /**
     * 网页桥接求助：JS 注入被富文本编辑器（千问 Lexical 等）忽略后，
     * 由 Rust 走 OS 级真实粘贴（系统剪贴板 + 真实点击 + Ctrl+V）把文本送进输入框。
     * 桥接侧会自动轮询输入框内容，成功后会继续点发送，这里只负责执行与记录。
     */
    async onRealPaste(p: WebAiRealPaste) {
      const text = p.text ?? "";
      if (!text.trim()) return;
      const log = useLogStore();
      const ok = await useWebchatStore().realPasteFallback(text, { x: p.x, y: p.y });
      log.push(
        "WEB",
        ok
          ? "网页忽略了 JS 注入，已改用系统级真实粘贴"
          : "系统级真实粘贴不可用：中间网页未显示",
        ok ? "warn" : "err",
      );
    },

    /**
     * 桥接请求「系统级真实回车」：JS 注入成功但网页不响应合成点击（千问 / 豆包常见），
     * 桥接会在文本确认填入后直接发这个事件，由 Rust 真实点击输入框并敲一次 Enter，
     * 不再依赖网页自己的「发送成功」回调。同一轮（seq）只执行一次，人工暂停/待命时不打扰。
     */
    async onRealEnterRequest(p: WebAiRealEnter) {
      const seq = p.seq ?? 0;
      if (seq > 0) {
        if (seq === this.lastRealEnterSeq) return; // 同一轮重复请求：忽略
        this.lastRealEnterSeq = seq;
      }
      if (this.phase === "paused" || this.phase === "idle") return;
      const webchat = useWebchatStore();
      if (!webchat.shouldShow) return; // 中间网页不可见：真实键鼠会打到主界面上
      const log = useLogStore();
      const ok = await webchat.realEnterFallback();
      log.push(
        "WEB",
        ok
          ? "已注入文本，执行系统级真实回车发送"
          : "系统级真实回车不可用：中间网页未显示",
        ok ? "ok" : "err",
      );
    },

    /**
     * 发送兜底：文本已填进输入框，但网页不响应 JS 合成点击（豆包等站点的发送键
     * 只认可信事件），表现就是「文本在框里、怎么都不发出去」。
     * 注入后 5 秒仍未收到 sent，就用 OS 级真实输入（真实点击输入框 + 真实回车）催发一次。
     * 已确认发送（sentSeen）或人工暂停时跳过。
     */
    scheduleSendBackstop() {
      const seq = ++this.sendBackstopSeq;
      setTimeout(async () => {
        if (seq !== this.sendBackstopSeq) return; // 已有新的一轮注入
        if (this.sentSeen || this.phase === "paused" || this.phase === "idle") return;
        // 真机 11-19：豆包首字常要 5–6 秒才到，原来 5 秒就真按回车 → 白按一次，还可能打断流式。
        // 网页侧只要已经报出「已发送 / 生成中 / 首字 / 回复」这类状态，就说明它在干活，不再催。
        if (/已发送|生成|首字|回复|输出中/.test(useChatStore().status || "")) return;
        const webchat = useWebchatStore();
        if (!webchat.shouldShow) return;
        const log = useLogStore();
        const ok = await webchat.realEnterFallback();
        log.push(
          "WEB",
          ok
            ? "网页未响应点击发送，已用系统级真实回车催发一次"
            : "网页未确认发送，且中间网页不可见，无法催发",
          ok ? "warn" : "err",
        );
      }, 8000);
    },

    /** 项目目录校验与定时器清理（开始托管 / 路由派发共用） */
    async prepare(): Promise<boolean> {
      const project = useProjectStore();
      const log = useLogStore();
      this.stopTimers();

      if (!project.root) {
        // 全自动静默建项目：不弹系统对话框，直接在默认工作区按需求词 + 时间戳建目录
        const ok = await project.ensureAuto(this.originalRequirement || "");
        if (!ok) {
          const msg = "自动创建项目目录失败，请点左侧「切换项目」手动选择目录";
          log.push("SYS", msg, "err");
          this.status = msg;
          return false;
        }
      }
      if ((await project.validate()) === "unusable") {
        const msg = `项目目录不可用：${project.errors[0] ?? "请重新选择项目目录"}`;
        log.push("SYS", msg, "err");
        this.status = msg;
        return false;
      }
      return true;
    },

    /**
     * D2 · 产物名跟随本轮需求：新需求不得沿用上一轮项目的产物名。
     * 真机 11-20：番茄钟产物被存成 `3d迷宫游戏.exe`，meta.title 仍是上一个项目。
     * 修改/迭代类需求不动名字（避免「把按钮改大」把项目改名）。
     */
    async syncProductName(requirement: string): Promise<void> {
      const root = useProjectStore().root;
      const req = requirement.trim();
      if (!root || !req) return;
      if (/改成|修改|修复|加上|增加|调整|优化|换个|更新|迭代|删除|去掉|重命名/i.test(req)) return;
      const product = extractWantedProduct(req);
      const title = extractWantedCnTitle(req) || extractProjectHint(req);
      if (!product && !title) return;
      try {
        await api.setProjectProduct(root, product, title);
        useLogStore().push(
          "SYS",
          product
            ? `产物名跟随需求：${product}.exe（列表显示「${title || product}」）`
            : `产物名跟随需求：「${title}」`,
          "info",
        );
      } catch {
        // 命名失败不影响构建：产物名回退到 meta.title
      }
    },

    /** 进入托管等待：需求已经由用户在网页里发出，平台只负责收码与后续闭环 */
    async begin() {
      // 重入保护：自动建目录期间 begin 会被 onCode 再次触发，这里只允许一轮
      if (this.beginning) return;
      this.beginning = true;
      try {
        if (!(await this.prepare())) return;
        // D2：本轮产物名必须刷新（放在 prepare 之后，root 已就绪）
        await this.syncProductName(this.originalRequirement || "");
        this.webRequests = 0; // 用户手动提问：新的任务预算
        await this.arm(
          "已捕获网页需求，等待生成代码…",
          "需求已发送至网页，平台开始接管（收码 → 编译 → 运行测试 → 报错回传）",
        );
        // 自动建目录 / 选目录期间网页可能已经把代码生成完并回传：
        // 此时必须直接把这份代码送进编译流水线，否则托管会一直干等一个
        // 永远不会再来的新 web-ai-code 事件（表现为「开始接管后就不动了」）
        const pending = this.pendingWebCode;
        if (pending && this.phase === "waiting" && !useBuildStore().busy) {
          useLogStore().push(
            "AGENT",
            "检测到自动建目录期间已抓取网页代码，直接进入编译流水线（无需等待新生成）",
            "ok",
          );
          this.phase = "compiling";
          this.extracting = true;
          try {
            await this.applyCode(pending);
          } finally {
            this.extracting = false;
          }
        }
      } finally {
        this.beginning = false;
      }
    },

    /** 切到托管状态（需求已确认发出，等待网页输出），并幂等贴靠网页 */
    async arm(status: string, note: string) {
      this.mode = "auto";
      this.autoRunArmed = true;
      this.autoStartedAt = Date.now();
      this.phase = "waiting";
      this.round = 1;
      this.countdown = 0;
      this.partTotal = 0;
      this.sentSeen = false;
      this.lastWebStatus = "";
      this.webGenerating = false;
      // 新一轮把增长时间戳清零：否则上一轮的「刚有增长」会让本轮第一次判定被误拦
      this.lastTextGrowthAt = 0;
      this.captchaPending = false;
      this.sentAt = 0;
      this.taskHadFail = false;
      this.lastFailDetail = "";
      this.apiFallbackBusy = false;
      this.debateRounds = 0;
      this.preReviewRounds = 0;
      this.lastErrorSignature = "";
      this.diagFingerprints = [];
      this.compileFailCount = 0;
      this.toolLoopTried = false;
      this.probeRepairTried = false;
      this.autoTakenOver = false;
      this.failHistory = [];
      this.envRejectCount = 0;
      this.envRejectBlocked = false;
      this.envRejectBusy = false;
      this.depLimitTip = "";
      if (this.envRejectTimer) {
        clearTimeout(this.envRejectTimer);
        this.envRejectTimer = null;
      }
      this.rescueUsed = false;
      this.forceExtractUsed = false;
      // 新任务：截断补要计数与续写锚点归零，避免上一轮的残片拼进这一轮
      this.truncRepairCount = 0;
      this.resumeTail = "";
      this.status = status;
      useLogStore().push("SYS", note);
      try {
        const cfg = await api.getBrainConfig();
        this.apiFallbackEnabled = cfg.apiFallback?.enabled === true;
        this.debateCfgEnabled = cfg.debate?.enabled === true;
        this.debateEnabled = this.debateCfgEnabled || this.debateUiOn;
        this.debateMaxRounds = Math.min(3, Math.max(1, cfg.debate?.maxRounds ?? 2));
      } catch {
        this.apiFallbackEnabled = false;
        this.debateCfgEnabled = false;
        this.debateEnabled = this.debateUiOn;
      }
      // 网页本来就是右栏常驻窗口，这里只做一次幂等贴靠，失败不影响主流程
      const err = await useWebchatStore().attach();
      if (err) useLogStore().push("WEB", `网页贴靠异常：${err}`, "warn");
    },

    /**
     * 单次任务的请求预算：每向网页发一次请求消耗 1 次。
     * 超限立即熔断——绝不允许无限重发把用户的聊天历史刷成垃圾场。
     */
    guardWebRequest(): boolean {
      if (this.webRequests >= WEB_REQUEST_LIMIT) {
        this.stop(
          "failed",
          `已向网页发送 ${this.webRequests} 次请求，达到单任务硬上限（${WEB_REQUEST_LIMIT} 次）仍未拿到完整代码，自动托管已熔断`,
        );
        return false;
      }
      this.webRequests += 1;
      return true;
    },

    /**
     * 手动新建对话（仅在用户主动清空对话 / 切换 AI 模型时调用）。
     * 发送需求时不再自动调用，避免网络卡顿产生空壳对话、丢失上下文。
     */
    async ensureFreshChat(): Promise<void> {
      try {
        await api.execWebviewScript(
          "window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.newChat && window.__WTE_BRIDGE__.newChat();",
        );
        // 给 SPA 一点时间切到空白对话
        await new Promise((r) => setTimeout(r, 1000));
      } catch {
        // 桥接未就绪 / 网页没有新建按钮：继续当前对话，不阻断
      }
    },

    /**
     * 验证码人工接管：用户手动完成中间网页验证码后点「我已完成」，
     * 通知桥接恢复自动发送流程（验证码仍存在时桥接会重新进入接管，不会误放行）。
     */
    async confirmCaptcha(): Promise<void> {
      const log = useLogStore();
      try {
        await api.execWebviewScript(
          "window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.resumeCaptcha && window.__WTE_BRIDGE__.resumeCaptcha();",
        );
      } catch (e) {
        log.push("SYS", `恢复自动流程失败：${errMsg(e)}`, "err");
      }
      this.captchaPending = false;
      this.status = "待命：验证已确认完成，平台会自动继续";
    },

    /**
     * 滑块验证码半自动求解（第 1 步）：量屏幕几何 + 让桥接量网页内几何。
     * 同一轮验证码只尝试 1 次（60 秒冷却），避免反复拖拽触发风控；
     * 识别/拖拽失败不会改变 captchaPending，仍保留原有人工接管提示。
     */
    async tryAutoSolveCaptcha(): Promise<void> {
      if (this.captchaSolving) return;
      if (Date.now() - this.captchaSolveAt < 60_000) return;
      this.captchaSolveAt = Date.now();
      this.captchaSolving = true;
      // 看门狗：几何事件万一没回来（桥接异常/网页改版），20 秒后允许后续重试，避免永久卡住
      window.setTimeout(() => {
        this.captchaSolving = false;
      }, 20_000);
      const log = useLogStore();
      try {
        log.push("WEB", "检测到滑块验证：正在尝试自动拖拽（会弹出安全审批，允许后执行）…", "info");
        const rect = await api.webViewGeometry();
        if (!rect.ok) throw new Error(rect.message || "未取到右侧网页的屏幕位置");
        this.captchaOrigin = { x: rect.screenX ?? 0, y: rect.screenY ?? 0 };
        // 桥接量完几何会以 captcha-slider-geom 事件回传，后续在 onStatus 里继续
        await api.execWebviewScript(
          "window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__._captcha && window.__WTE_BRIDGE__._captcha.sliderInfo && window.__WTE_BRIDGE__._captcha.sliderInfo();",
        );
      } catch (e) {
        this.captchaSolving = false;
        log.push("WEB", `滑块自动求解不可用：${errMsg(e)}，请在右侧手动完成验证`, "warn");
      }
    },

    /**
     * 滑块验证码半自动求解（第 2 步）：截图 → 识别缺口 → 拟人拖拽 → 交回桥接复核。
     * 任一步失败都静默回落人工接管，不抛错、不切站。
     */
    async solveCaptchaSlider(geom: SliderGeom): Promise<void> {
      // 防重入：重复的几何事件只处理一次
      if (!this.captchaSolving) return;
      const log = useLogStore();
      try {
        if (!geom.handle || !geom.image || !geom.viewport) throw new Error("滑块几何不完整");
        const shot = await api.captureWebPixels();
        if (!shot.ok || !shot.image || !shot.pixelWidth || !shot.pixelHeight) {
          throw new Error(shot.message || "网页截图失败");
        }
        const img = await loadImageData(shot.image);
        const found = solveSliderGap(img, shot.pixelWidth, shot.pixelHeight, geom);
        if (!found) throw new Error("未能识别验证码缺口");

        const scaleX = shot.pixelWidth / geom.viewport.w;
        const scaleY = shot.pixelHeight / geom.viewport.h;
        const startX = Math.round(this.captchaOrigin.x + (geom.handle.x + geom.handle.w / 2) * scaleX);
        const startY = Math.round(this.captchaOrigin.y + (geom.handle.y + geom.handle.h / 2) * scaleY);
        const endX = Math.round(startX + found.offsetCss * scaleX);
        log.push(
          "WEB",
          `识别到缺口：需右移 ${Math.round(found.offsetCss)}px（置信度 ${found.confidence.toFixed(2)}），执行拟人拖拽`,
          "info",
        );
        await api.computerDrag(startX, startY, endX, startY, 950);
        // 拖完交给桥接复核（验证码弹窗有退出动画，桥接会重试 3 次再判结果）
        await api.execWebviewScript(
          "window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__._captcha && window.__WTE_BRIDGE__._captcha.checkAfterDrag && window.__WTE_BRIDGE__._captcha.checkAfterDrag();",
        );
      } catch (e) {
        log.push("WEB", `自动拖拽未完成：${errMsg(e)}，请在右侧手动完成滑块验证`, "warn");
      } finally {
        this.captchaSolving = false;
      }
    },

    /**
     * 复制按钮兜底：DOM 抓码失败时，让桥接逐块点击网页「复制」，
     * 平台逐块读剪贴板拿站点原文，最后按顺序拼装后直接走既有编译流水线。
     * 每轮只尝试一次；任何一步失败都只记日志，不影响手动路径。
     */
    async tryCopyFallback(): Promise<void> {
      if (this.copyFallbackBusy || this.copyFallbackUsed) return;
      this.copyFallbackUsed = true;
      this.copyFallbackBusy = true;
      this.copyFallbackParts = [];
      this.copyFallbackTotal = 0;
      this.copyFallbackSeen = 0;
      const log = useLogStore();
      log.push("WEB", "[RPA] DOM 抓码失败：尝试点击网页「复制」按钮读取完整代码…", "info");
      try {
        await api.execWebviewScript(
          "window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__._capture && window.__WTE_BRIDGE__._capture.copyAllBlocks && window.__WTE_BRIDGE__._capture.copyAllBlocks();",
        );
        // 看门狗：桥接一个事件都没回就收场，避免兜底把主流程拖死
        window.setTimeout(() => {
          if (this.copyFallbackBusy) this.finishCopyFallback("15 秒内未收到网页代码块");
        }, 15_000);
      } catch (e) {
        this.copyFallbackBusy = false;
        log.push("WEB", `复制兜底不可用：${errMsg(e)}`, "warn");
      }
    },

    /** 复制兜底：处理单个代码块（有按钮优先读剪贴板，读不到用 DOM 文本） */
    async collectCopyBlock(ev: { index: number; total: number; code: string; hasBtn: boolean }): Promise<void> {
      if (!this.copyFallbackBusy) return;
      this.copyFallbackTotal = Math.max(this.copyFallbackTotal, ev.total);
      // 站点写剪贴板是异步的：桥接点击后已等 450ms，这里再补 280ms 余量
      await new Promise<void>((resolve) => window.setTimeout(resolve, 280));
      const domCode = ev.code.trim();
      let code = "";
      if (ev.hasBtn) {
        try {
          const r = await api.readClipboardCode();
          const clip = String(r.code || "").trim();
          // 剪贴板是全局资源：只接受与当前代码块吻合的内容，避免把用户自己复制的东西当代码
          if (clip && sameCodeish(clip, domCode)) code = clip;
        } catch {
          code = "";
        }
      }
      if (!code) code = domCode;
      if (code) this.copyFallbackParts.push(code);
      this.copyFallbackSeen = Math.max(this.copyFallbackSeen, ev.index + 1);
      if (this.copyFallbackTotal > 0 && this.copyFallbackSeen >= this.copyFallbackTotal) {
        this.finishCopyFallback("");
      }
    },

    /** 复制兜底：拼装并送入既有编译流水线 */
    finishCopyFallback(reason: string): void {
      if (!this.copyFallbackBusy) return;
      this.copyFallbackBusy = false;
      const log = useLogStore();
      const parts = this.copyFallbackParts;
      this.copyFallbackParts = [];
      const code = parts.join("\n\n").trim();
      if (!code) {
        log.push("WEB", `复制兜底失败：${reason || "网页复制按钮没有可读内容"}，请手动复制或重试`, "warn");
        return;
      }
      if (this.mode !== "auto") {
        usePreviewStore().set(code, "网页复制兜底（剪贴板拼装）");
        log.push("WEB", `复制兜底拿到 ${(code.length / 1024).toFixed(1)} KB，未在自动模式，已放入预览`, "warn");
        return;
      }
      log.push(
        "WEB",
        `[RPA] 复制兜底成功：拼装 ${parts.length} 个代码块（${(code.length / 1024).toFixed(1)} KB），进入编译`,
        "ok",
      );
      this.onCode({
        code,
        bytes: code.length,
        source: "copy-fallback",
        afterPrompt: true,
        seq: this.acceptSeq,
        ts: Date.now(),
        raw: code,
      } as WebAiCode);
    },

    /**
     * 🧠 V8.5 routeSkill：意图识别统一走 analyzeIntent（纯函数，requirement.ts 里），
     * 本函数负责分派（按当前模式分流 + 模型/规则技能选择 + 技能挂载）。
     * 3 模式（儿童/专业/开发者）共享一份识别逻辑，区别仅在分派：
     *   - 儿童模式 → 强制 kid_game_ui（识别结果无关）
     *   - 专业版（自动）→ analyzeIntent.mode 决定挂什么 skill + onUserPrompt 里决定走哪条 AI 通道
     *   - 开发者模式 → analyzeIntent.mode="developer" 的直接走本地直连
     */
    async routeSkill(requirement: string, modelAssist = true): Promise<string | null> {
      const skills = useSkillsStore();
      const log = useLogStore();
      await skills.ensure();
      const available = skills.list.map((s) => s.name);
      const reqStore = useRequirementStore();
      const devmode = useDevmodeStore();

      // ── P0 意图分类器前置（纯函数、零模型、O(1)） ──
      // 跟 analyzeIntent 互补：analyzeIntent 判交付形态/技术栈，P0 判动作类型 + 置信度。
      // needsClarify=true 时仅记日志提示，不阻断（澄清面板由下游 clarifyGate 统一弹）；
      // shouldRunIntentClassifier 过滤掉寒暄/明确 build 的简单场景，避免日志噪音。
      if (shouldRunIntentClassifier(requirement)) {
        // 副脑结果并入动作分类：用本轮 analyze 已经拿到的 brain 结论，避免规则与副脑两套口径
        const p0 = classifyIntent(requirement, reqStore.intentDecision?.brain ?? null);
        log.push("SKILL", intentLogLine(p0), p0.needsClarify ? "warn" : "info");
      }

      // ── 模式分派：儿童模式硬拦（优先一切） ──
      if (useKidmodeStore().enabled) {
        if (!available.includes("kid_game_ui")) return requirement;
        if (skills.current === "kid_game_ui") return requirement;
        const err = await skills.applyAuto("kid_game_ui");
        if (err) { log.push("SKILL", `儿童模式强制挂载失败：${err}`, "err"); return requirement; }
        log.push("SKILL", "👦 儿童模式：已强制挂载「儿童游戏界面（马卡龙果冻风 H5）」", "ok");
        return requirement;
      }

      // 手动模式：用户锁了技能，不做识别
      if (!skills.isAuto) return requirement;

      // ── 调统一意图分析（纯函数，零副作用） ──
      const intent = analyzeIntent(requirement, available);

      // ── 只有 L1 纯 OS 操作才阻断 ──
      // mode="developer" 的含义是「必须本地编译」，包含 L1 OS 操作 / L3 技术栈 / L4 领域三类。
      // 后两类（C++/Rust/Go/嵌入式…）专业模式完全能做：网页 AI 出码 → 抓取 → 本地编译交付，
      // 绝不能当成 OS 级操作阻断，否则「写个 Foundry 智能合约」会被误拦。
      if (intent.layer === "L1 OS硬拦" && !devmode.enabled) {
        log.push("SKILL", `🛑 阻断：${intent.reason}`, "warn");
        // 注意：onUserPrompt 开头会弹 dialog 让用户切开发者模式；routeSkill 不直接切，留给 UI 决策
        return requirement;
      }
      // 混合任务（代码 + OS 操作）：网页 AI 只能做代码那一半，必须走开发者模式才能闭环
      if (intent.mode === "hybrid" && !devmode.enabled) {
        log.push("SKILL", `🛑 混合任务需要开发者模式：${intent.reason}`, "warn");
        return requirement;
      }
      // 知识技能（书籍 → 技能）：要读本地 PDF/EPUB 并按章写文件，网页 AI 做不到
      if (intent.skill === "book_to_skill" && !devmode.enabled) {
        log.push("SKILL", "📚 书籍/文档 → 技能：需要开发者模式（本地文件读写 + 章节抽取），请切换后发送。", "warn");
        return requirement;
      }

      // ── 第三方 / 知识类技能路由（skillRoute.json）──
      // 内置规则完全没命中（L5 兜底）时，先让第三方技能接一手：例如「帮我拷问这个架构方案」
      // 此前落到 cpp_console，现在命中 grilling 并切换过去。只接管 L5，避免抢内置 L3/L4 的活。
      if (intent.layer.startsWith("L5")) {
        const routed = matchSkillRoute(requirement, available);
        if (routed && routed.mode === "select") {
          const err = await skills.applyAuto(routed.id);
          log.push(
            "SKILL",
            err
              ? `🎯 第三方技能 ${routed.id} 切换失败：${err}`
              : `🎯 需求命中第三方技能「${routed.title}」（得分 ${routed.score}，触发：${[...routed.strong, ...routed.weak].slice(0, 2).join("/")}），已自动切换。`,
            err ? "err" : "ok",
          );
          if (!err) return requirement;
        }
      }

      // ── 分派：按 intent.mode + intent.skill 挂载技能 ──
      log.push("SKILL", `🧠 [${intent.layer}] ${intent.reason}`, "info");
      if (intent.mode === "hybrid") {
        log.push("SKILL", "🖐 混合任务：代码与桌面操作将在开发者模式同一轮执行（键鼠动作走安全审批）", "info");
      }

      if (!intent.skill && !(modelAssist && available.length > 1 && /^(L4|L5)/.test(intent.layer))) {
        // 没命中技能（可能是 L2 网页 AI 硬拦、或者分析结果没有匹配的可用技能）。
        // V8.5.1：L4/L5 且只有一个候选为空时，仍然交给模型仲裁——否则「分析客户流失」
        // 这类需求在没装 web 技能的环境里会被直接掐断，连第三方技能都没机会出手。
        return requirement;
      }

      let target = intent.skill;
      // G11：明确语言/框架的 L3 硬锁不动；跨域与弱兜底才让模型做语义仲裁。
      if (modelAssist && available.length > 1 && /^(L4|L5)/.test(intent.layer)) {
        const fallbackConfidence = intent.layer.startsWith("L4") ? 0.86 : 0.35;
        const decision = await selectSkillWithModel(
          requirement,
          skills.list.map((s) => ({
            name: s.name,
            title: s.title,
            description: s.description,
            language: s.language,
          })),
          { name: target, reason: intent.reason, score: fallbackConfidence * 100 },
          async (messages, maxTokens) => {
            const r = await api.chatWithTools(messages, [], maxTokens);
            if (!r.ok) throw new Error(r.note || "网关未返回技能选择");
            return r.content;
          },
          { fallbackConfidence },
        );
        log.push(
          "SKILL",
          `${decision.source === "model" ? "🤖 模型技能仲裁" : "🧭 规则技能兜底"}：` +
            `${decision.pick?.name ?? "未选择"} · 置信度 ${Math.round(decision.confidence * 100)}%` +
            (decision.notice ? ` · ${decision.notice}` : ""),
          decision.needsClarify || decision.notice ? "warn" : "info",
        );

        if (decision.needsClarify) {
          const question = decision.clarifyQuestion || "你希望使用哪种技术栈或交付形态？";
          this.clarifyPayload = {
            id: "",
            question,
            dims: [{ label: "技能路由", val: Math.round(decision.confidence * 100) }],
          };
          this.clarifyPending = true;
          const choice = await new Promise<string | null>((resolve) => {
            this.clarifyResolve = resolve;
          });
          this.clarifyPending = false;
          this.clarifyResolve = null;
          this.clarifyPayload = null;
          if (!choice) return null;
          const clarified = `${choice}\n原始需求：${requirement}`;
          this.originalRequirement = clarified;
          await reqStore.analyze(clarified);
          // 技能路由阶段的中途澄清同样契约化（执行/验收共用）
          reqStore.setIntentContract(clarifyContract(choice, requirement));
          log.push("SKILL", "已按用户澄清重新判定技能，本轮不再重复追问", "ok");
          // 用户已经定方向：第二轮只走确定性规则，避免模型反复低置信度形成提问死循环。
          return await this.routeSkill(clarified, false);
        }
        target = decision.pick?.name ?? target;
      }

      // Qt 环境降级
      if (target === "cpp_qt" && reqStore.qtUnavailable && available.includes("cpp_gui")) {
        log.push("SKILL", "未配置 Qt 环境，已自动降级为 Win32 原生 GUI（可在「设置 → 环境向导」配置 Qt）", "warn");
        target = "cpp_gui";
      }

      if (target === skills.current) {
        skills.detected = target;
        log.push("SKILL", `🎯 技能调度 Agent：继续沿用「${skillDisplay(target)}」。`);
        return requirement;
      }
      const err = await skills.applyAuto(target);
      log.push("SKILL", err ? `🎯 切换技能失败：${err}` : `🎯 已自动切换技能：${skillDisplay(target)}。`, err ? "err" : "ok");
      return requirement;
    },

    /**
     * 平台输入框下发需求：战绩库自动选模型 → 切换站点 → 注入「系统协议 + 需求」。
     * 首选发送失败或 10 秒内未确认接收时，按得分顺延到下一个模型。
     */
    async routeAndSend(requirement: string): Promise<boolean> {
      let text = requirement.trim();
      if (!text) return false;
      // ⓪ 代码图谱 MCP 需求：平台自己装、自己跑，绝不进网页注入 + 抓码 + 编译流水线
      {
        const { useOrchestratorStore, MCP_INTENT_RE } = await import("./orchestrator");
        if (MCP_INTENT_RE.test(text)) return await useOrchestratorStore().runMcpIntent(text);
      }
      // 🔎 自主研究通道（V8.3）：装配评估型需求（「某项目能不能接、要改哪几行」）
      // 由平台自己取证（URL / owner-repo README / GitHub 搜索）→ 自己出结论，
      // 不进网页注入流水线，更不把「你把地址贴过来」退回用户。
      if (isResearchAsk(text) && !useDevmodeStore().enabled) {
        const { useResearchLaneStore } = await import("./researchLane");
        useLogStore().push("BRAIN", "🔎 命中装配评估需求：走自主研究通道（平台自己取证）");
        return await useResearchLaneStore().run(text);
      }
      // #P0：澄清闸门插在 routeAndSend 开头（与 onUserPrompt 对齐），保证两条派发路径
      // 都会在任何真实执行（autoPrefetch / scout / routeSkill）之前先弹卡。
      // 特殊通道（MCP/research）在上层已经 return，不会走到这。
      const clarified = await this.clarifyGate(text);
      if (clarified === null) {
        useLogStore().push("BRAIN", "用户放弃本轮（澄清卡右上角关闭）", "warn");
        return false;
      }
      text = clarified;
      // 🥢 双保险·自动预读本地文件：用户输入里只要带绝对路径（D:\xxx、C:\xxx），
      // 就自动把文件内容读出来拼到 Prompt 前面，不让大模型瞎猜或反问用户要内容。
      text = await autoPrefetchLocalFiles(text);
      // 🖼️ 多模态：有拖拽注入的图片 → 先调 sendWebImage 注图（prompt 空串只注图不发），
      // 然后走正常 routeAndSend 发文字 prompt。最多 9 张图，单张 ≤20MB（Rust 端校验）。
      if (this.pendingImagePaths.length > 0) {
        const imgs = this.pendingImagePaths.slice(0, 9);
        this.pendingImagePaths = []; // 先清空，防重复注图
        const imgLog = useLogStore();
        imgLog.push("SYS", `🖼️ 正在向网页 AI 附加 ${imgs.length} 张图片…`);
        try {
          for (const p of imgs) {
            // prompt 传空串 → Rust 端 Some("") → JS 端只注图不发 prompt
            await api.sendWebImage(p, "");
          }
          imgLog.push("SYS", `✅ ${imgs.length} 张图片已附加到网页 AI，将跟文字一起发送`, "ok");
        } catch (e) {
          imgLog.push("SYS", `⚠️ 图片附加失败：${errMsg(e)}，将仅发送文字`, "warn");
        }
        // 🎨 视觉链路自动接线（用户不再需要手动点 analyze_ui_style）：
        // 拖入图片 + 说「照着做 / 复刻 / 仿制 / 参考这张图」→ 前端主动提取设计令牌，
        // ① 写入 designTokens（开发者模式生成时自动带「界面设计规范 · 强制」注入块）；
        // ② 同时把 tokensBlock 拼进本次 text，保证网页 AI 与网关两条链路都吃得到视觉特征。
        if (/(照着|复刻|仿制|参考|模仿|一样|按图|按这张|照这个|还原)/i.test(text)) {
          try {
            imgLog.push("SYS", "🎨 命中「按图复刻」：自动提取参考图设计令牌…");
            const { setCloneTokens } = await import("./designTokens");
            const r = await api.analyzeUiStyle(imgs[0], null);
            if (r.ok && r.tokens) {
              setCloneTokens(r.tokens, r.source);
              text = `${text}\n\n【参考图视觉特征（自动提取 · 必须严格复刻）】\n${r.tokens.tokensBlock || r.tokens.summary}`;
              imgLog.push("SYS", `🎨 已提取设计令牌：${r.tokens.summary}`, "ok");
            } else {
              imgLog.push("SYS", `⚠️ 参考图风格提取未成功：${r.message || "未知原因"}`, "warn");
            }
          } catch (e) {
            imgLog.push("SYS", `⚠️ 参考图风格提取异常：${errMsg(e)}（继续按原需求执行）`, "warn");
          }
        }
      }
      // P2：记真实需求进对话上下文（供副脑多轮消歧义 + 记忆主题加权）
      useRequirementStore().rememberDialogue(text);
      const log = useLogStore();
      // 🧭 情境参谋（mode_scout_agent）：不是查表，是读上下文自己判断。
      // 开发者模式本来就走网关 API，让参谋真读一遍（模式/项目/对话/渠道健康）再下结论；
      // 专业与儿童模式的算力是白嫖网页，不额外烧 API 请求，用本地规则兜底。
      // 参谋只出结论、不改原有分流逻辑（后续再由派发步骤消费它的结论）。
      // #21：模式判定与 @情境（employee）共用同一个入口，避免两处口径漂移
      const platformMode: PlatformMode = resolvePlatformMode(
        useDevmodeStore().enabled,
        useKidmodeStore().enabled,
      );
      try {
        const scoutCtx: ScoutContext = {
          mode: platformMode,
          text,
          projectName: useProjectStore().root || undefined,
          webHealthy: !this.captchaPending,
        };
        const thought = useDevmodeStore().enabled
          ? await askScout(scoutCtx, async (messages, maxTokens, model) => {
              const r = await api.devChatWithTools(messages, [], maxTokens, model);
              if (!r.ok) throw new Error(r.note || "网关未返回内容");
              return r.content || "";
            })
          : {
              brief: scoutBrief(scoutCtx),
              reasoning: "（本模式不额外调用模型：按平台规则判定）",
              source: "rule" as const,
            };
        const b = thought.brief;
        this.lastScoutNote = b.note;
        this.lastScoutClarify = b.mustClarify
          ? (thought.clarifyQuestion ||
            "这个需求涉及多个模块。请补充：目标用户、3~5 条核心功能、数据来源、验收标准（怎样算做完）？")
          : "";
        this.lastScoutBrief = { ...b, clarifyQuestion: thought.clarifyQuestion };
        log.push(
          "SCOUT",
          `🧭 ${b.note}\n   通道=${b.channel} · 路线=${b.route} · 判定来源=${thought.source === "model" ? "参谋自判" : "规则兜底"}` +
            (b.constraints.length ? `\n   边界：${b.constraints.join("；")}` : "") +
            (thought.clarifyQuestion ? `\n   ❓ 建议先问：${thought.clarifyQuestion}` : ""),
          b.mustClarify ? "warn" : "info",
        );
      } catch (e) {
        // 参谋是旁路，绝不能因它影响主流程
        log.push("SCOUT", `情境判定失败（已忽略，不影响发送）：${errMsg(e)}`, "warn");
      }
      // 🧭 参谋结论落地（专业/儿童模式）：mustClarify 不再只写日志，而是真的先问用户。
      // 复用主流程已有的 clarifyPayload/ClarifyModal，避免两套澄清机制各管各的。
      if (
        !useDevmodeStore().enabled &&
        this.lastScoutClarify &&
        !this.clarifyPending &&
        this.scoutClarifiedFor !== text &&
        this.scoutClarifiedFor !== this.originalRequirement
      ) {
        this.clarifyPayload = {
          id: "",
          question: this.lastScoutClarify,
          dims: [{ label: "情境参谋", val: 70 }],
        };
        this.clarifyPending = true;
        const choice = await new Promise<string | null>((resolve) => {
          this.clarifyResolve = resolve;
        });
        this.clarifyPending = false;
        this.clarifyResolve = null;
        this.clarifyPayload = null;
        if (!choice) return false;
        this.scoutClarifiedFor = `${choice}\n原始需求：${text}`;
        text = `${choice}\n原始需求：${text}`;
        this.originalRequirement = text;
        useRequirementStore().setIntentContract(clarifyContract(choice, text));
        log.push("SCOUT", "已按参谋建议补齐关键要素，继续本轮", "ok");
      }
      // 🚀 参谋路线落地（#20）：专业模式的复杂需求不再只提示「可升级」，
      // 而是征询用户后真的切到开发者团队（dev-team）执行。
      if (
        !useDevmodeStore().enabled &&
        this.lastScoutBrief?.route === "dev-team" &&
        this.scoutUpgradeAskedFor !== text &&
        this.scoutUpgradeAskedFor !== this.originalRequirement
      ) {
        this.scoutUpgradeAskedFor = text;
        const upgrade = await dialogConfirm(
          "这是复杂需求（多模块/带业务/带界面体系）。\n\n是否升级到开发者团队，用网关 API 走「需求→编码→质检→修复」？\n选择「否」将继续用网页 AI 出方案（不消耗 API）。",
          { title: "升级开发者团队", kind: "info" },
        ).catch(() => false);
        if (upgrade) {
          const dev = useDevmodeStore();
          dev.enabled = true;
          log.push("SCOUT", "已按参谋路线升级到开发者团队（dev-team）", "ok");
          void dev.generate(text, this.lastScoutBrief);
          return true;
        }
        log.push("SCOUT", "用户选择保持专业模式：继续网页通道出方案", "info");
      }
      // 🚀 开发者模式：平台输入框直接转纯 API 流水线，绝不走网页注入（sendCorrection）
      if (useDevmodeStore().enabled) {
        // 参谋结论随需求一起交给团队：它说「必须先澄清」时，团队会先把问题抛回用户
        void useDevmodeStore().generate(text, this.lastScoutBrief);
        return true;
      }
      // 多步状态机隔离（体验黑洞#3）：新需求（非重试，text ≠ 当前任务）先重置预览，
      // 避免上一轮「分析（长文本）」/旧代码残留进本轮代码流步骤造成串台。
      // 重试（routeAndSend(originalRequirement)）文本相同，不重置，保留当前代码。
      if (text !== this.originalRequirement) {
        usePreviewStore().reset();
      }
      // 新需求软复位：上一轮若停在「已中止/死等」的 auto 托管态（网页已静默不再输出），
      // 会卡在「等待网页继续输出」导致新需求被串行保护拒绝、无法再次发送。
      // 此时把 mode 复位为 manual、phase 归 idle，允许重新启动；
      // 若仍在正常生成（build busy / webGenerating）则不动，继续走串行保护。
      if (this.mode === "auto" && !useBuildStore().busy && !this.webGenerating) {
        this.mode = "manual";
        this.phase = "idle";
        this.autoRunArmed = false;
        this.pendingWebCode = "";
        log.push(
          "SYS",
          "检测到上一轮停留在自动托管态（可能已中止/死等），已复位状态机，允许重新发送需求",
          "info",
        );
      }
      // 所有需求统一进入开发流水线：有任务在跑时只做串行保护
      if (this.mode === "auto" || useBuildStore().busy) {
        log.push("SYS", "当前有任务进行中：请等本轮结束后再下发新需求", "warn");
        return false;
      }
      // 没目录就静默建；已有「平台自动建的项目」时新需求另开新项目——
      // 绝不复用旧目录，否则新游戏会沿用旧项目名、旧 exe 残留还会被当成新产物运行
      {
        const project = useProjectStore();
        // 上一轮已经成功（游戏已产出）→ 这是全新需求，另开项目；失败重试则留在原项目
        const needNew =
          project.autoCreated &&
          (this.phase === "success" || useBuildStore().stage === "done");
        const ok = await project.ensureAuto(text, needNew);
        if (!ok) {
          log.push("SYS", "自动创建项目目录失败，请点左侧「切换项目」手动选择", "err");
          return false;
        }
      }
      if (!(await this.prepare())) return false;
      this.webRequests = 0; // 新任务：请求预算清零（初次需求 + 报错修复合计最多 3 次）
      this.autoFetchTried = false; // 新任务：允许再尝试一次外部技能自动进货
      // 需求理解：先结构化 + 能力探测（非阻塞卡片），再按技能路由；Qt 未配置时可自动降级
      {
        const requirement = useRequirementStore();
        await requirement.analyze(text);
        // 终极意图理解引擎 · 置信度拦截（H3：与 onUserPrompt 共用 clarifyGate）：
        // 置信度 <70 或技术栈判定不了 → 弹澄清面板，回写显式点名短语重跑分析。
        // 返回 null = 用户取消，放弃本轮。
        const clarified = await this.clarifyGate(text);
        if (clarified === null) return false;
        text = clarified;
        // 发送前先按技能模式路由（自动识别 / 手动锁定），必须在拼 Prompt 之前完成
        const routed = await this.routeSkill(text);
        if (routed === null) return false;
        text = routed;
        requirement.applyLanguage(useSkillsStore().language);
        // 知识技能：网页 AI 无法读本地书 / 按章写文件，直接交给开发者模式的知识通道，
        // 避免写出的 SKILL.md 被当成源码去编译。
        if (useSkillsStore().current === "book_to_skill") {
          if (!useDevmodeStore().enabled) {
            log.push("SYS", "📚 book_to_skill 需要开发者模式：请先切到开发者模式（知识通道只写 Markdown，不编译）。", "warn");
            return false;
          }
          return await useDevmodeStore().knowledge(text);
        }
      }

      const webchat = useWebchatStore();
      await webchat.attach();

      this.originalRequirement = text;
      // D2：平台输入框路径同样刷新产物名（技能已路由完成）
      await this.syncProductName(text);
      // 自主任务结构：先用固定流水线占位，再由免费池拆成可验收步骤（不阻塞发需求）。
      // 环境快照与计划都进入同一条可观测链路，供修错循环引用。
      void useTaskPlannerStore().ensure(
        text,
        useSkillsStore().language,
        useProjectStore().root ?? "",
      );
      void useEnvSnapshotStore().refresh(
        useProjectStore().root ?? "",
        useSkillsStore().language,
      );
      // 本轮不是「用户在网页输入框里原话发来的需求」（比如平台输入框、或预读路径改写过文本）：
      // 作废旧的一致性校验意图，避免拿上一轮的话去卡这一轮的代码。
      if (text !== this.webDirectIntent) {
        this.webDirectIntent = "";
        this.intentGateTried = false;
      }
      startTrace(text);
      // 🔧 V8.5 全链路 trace：用户发需求 → intent 阶段 → 面板显示
      traceEvent("intent", true, `收到需求：${text.slice(0, 80)}${text.length > 80 ? "…" : ""}`);
      this.noCodeRounds = 0;
      this.copyFallbackUsed = false;
      this.garbledRounds = 0;
      // 全新需求：流式中断的断点续传锚点作废（与上一段半截代码无关）
      this.partialFallback = null;
      this.routing = true;
      log.push("USER", `需求：${text}`);
      log.push("BRAIN", "正在分析需求并路由…");
      // API 手动配置模式：主脑先直连 API 生成（绕过本地 8787 网关，质量优先），
      // 失败再降级网页 AI（web AI 兜底，不阻断主流程）。
      if (useBrainConfig().manualApiMode) {
        if (await this.manualApiGenerate(text)) return true;
        log.push("SYS", "API 手动模式未产出代码，降级网页 AI 通道", "warn");
      }
      try {
        let routed: RouteResult;
        try {
          // 对话框「模型」菜单：手动指定时跳过智能路由，直接发给该站点；空 = 自动路由
          routed = this.pinnedSite
            ? {
                target: this.pinnedSite,
                prompt: text,
                usedBrain: false,
                note: "手动指定模型",
                // 手动指定失败时仍顺延其他可用站点，避免单点失败卡死流程
                alternatives: webchat.sites
                  .filter((s) => s.id !== this.pinnedSite)
                  .map((s) => s.id),
                rating: 0.5,
                winRate: 0.5,
                avgLatencyMs: 0,
              }
            : await api.routePrompt(text);
        } catch (e) {
          routed = {
            target: webchat.currentSite || webchat.defaultSite || "deepseek",
            prompt: text,
            usedBrain: false,
            note: `路由请求失败（${errMsg(e)}）`,
            alternatives: [],
            rating: 0.5,
            winRate: 0.5,
            avgLatencyMs: 0,
          };
        }

        const primary = routed.target || webchat.defaultSite || "deepseek";
        // 首选 + 顺延候选，过滤掉 adapters.json 里不存在的站点
        const order = [...new Set([primary, ...(routed.alternatives ?? [])])].filter((id) =>
          webchat.sites.some((s) => s.id === id),
        );
        if (!order.length) order.push(primary);
        this.siteOrder = order; // 站点限流时按这个顺位自动切下一个
        const nameOf = (id: string) => webchat.sites.find((s) => s.id === id)?.name ?? id;

        const winPct = Math.round((routed.winRate ?? 0.5) * 100);
        const latency =
          routed.avgLatencyMs > 0 ? `${(routed.avgLatencyMs / 1000).toFixed(1)}s` : "暂无";
        log.push(
          "ROUTER",
          this.pinnedSite
            ? `使用手动指定模型 ${nameOf(primary)}`
            : `评估完成，自动选择 ${nameOf(primary)} 执行 (胜率 ${winPct}%，延迟 ${latency})`,
          "ok",
        );

        let lastErr = "";
        for (let i = 0; i < order.length; i++) {
          const id = order[i];
          const name = nameOf(id);
          if (i > 0) {
            log.push(
              "ROUTER",
              `${nameOf(order[i - 1])} 无响应，自动降级到 ${name}（第 ${i + 1}/${order.length} 顺位）`,
              "warn",
            );
          }
          this.modelId = id;
          // 桥接丢失后的「重新注入 + 重发」每个站点只做一次，避免死循环
          let reinjectTried = false;

          // 站点切换起点：用于统计「网页打开耗时」（导航 + 桥接建立基线）
          let switchAt = 0;
          if (webchat.currentSite !== id) {
            if (i > 0) {
              // 降级前强行清空上一站输入框：上一站文本已注入但没发出去，
              // 留着脏数据会在切回该站时被误判/误发，必须先清干净再导航。
              const prevName = nameOf(order[i - 1]);
              const cleared = await api.clearWebInput().catch(() => null);
              const ok = cleared?.ok === true;
              log.push(
                "WEB",
                ok
                  ? `已清空 ${prevName} 输入框残留文本（降级前清理）`
                  : `${prevName} 输入框残留文本未能清空（网页不可写时忽略）`,
                ok ? "ok" : "warn",
              );
            }
            this.webReady = false; // 导航后旧页面的 ready 不能沿用
            log.push("WEB", `切换网页到 ${name}…`);
            switchAt = Date.now();
            const err = await withTimeout(
              webchat.switchSite(id),
              20000,
              `切换到 ${name}`,
            ).catch((e) => errMsg(e));
            if (err) {
              lastErr = `切换到 ${name} 失败：${err}`;
              log.push("SYS", lastErr, "err");
              await this.recordStat("timeout");
              continue;
            }
          }
          await withTimeout(webchat.attach(), 15000, `挂载网页（${name}）`).catch(() => null);
          if (!(await this.waitWebReady(webchat.readyTimeoutMs))) {
            // 严禁在网页加载/生成期间重新注入桥接：重注入会重置桥接快照、丢失已抓取的文本，
            // 还会让观察器短暂断开，表现就是「网页 DOM 清空、RPA 什么都抓不到」。
            // 这里只静默等 3 秒再确认一次，绝不刷新页面、绝不重注入。
            log.push("WEB", `${name} 桥接未就绪，静默等待 3 秒后重试（不重新注入桥接）`, "warn");
            await new Promise((r) => setTimeout(r, 3000));
            if (await this.waitWebReady(3000)) {
              log.push("WEB", `${name} 桥接已就绪`, "ok");
            } else {
              log.push("WEB", `${name} 加载较慢，继续发送（桥接会自动等待输入框）`, "warn");
            }
          } else if (switchAt > 0) {
            log.push("WEB", `${name} 网页就绪，耗时 ${((Date.now() - switchAt) / 1000).toFixed(1)} 秒`, "ok");
          }

          await this.arm(
            `第 1 轮：正在向 ${name} 发送需求…`,
            `已路由至 ${name}，平台开始接管（收码 → 编译 → 运行测试 → 报错回传）`,
          );
          this.acceptSeq = 0; // 新一轮需求：序号由桥接的 sent 事件同步
          // 不再自动点「新建对话」：需求直接在当前对话窗口发送，
          // 避免网络卡顿时反复新建产生一堆空壳对话、丢失上下文。
          // 只有用户手动点「清空对话」或切换 AI 模型时才触发新建。
          try {
            // 平台不再是"传话筒"：所有需求统一包装成系统协议（含技能约束 + RAG 现有代码）后再发给网页
            // 专业 / 儿童模式：网页输入框里只有「一句格式要求 + 用户需求」。
            // 记忆、任务规格、设计规范、技能人设一概不发——网页 AI 自己懂需求。
            // 开发者模式不走这条链路（它有自己的 System Prompt 与工具闭环）。
            const protocol = await buildProtocol(text, webchat.currentSite, true);
            if (!this.guardWebRequest()) return false;
            this.pendingPrompt = protocol; // 自愈成功后重发用
            this.lastWebStatus = ""; // 发送前重置网页状态，避免上一轮残留影响判定
            await withTimeout(api.sendWebPrompt(protocol), 15000, `发送需求到 ${name}`);
          } catch (e) {
            lastErr = `发送到 ${name} 失败：${errMsg(e)}`;
            log.push("SYS", lastErr, "err");
            await this.recordStat("timeout");
            continue;
          }

          if (!(await this.waitSent(webchat.sendTimeoutMs))) {
            const wasSendFailed = this.lastWebStatus === "send-failed";
            const wasInputMissing = this.lastWebStatus === "input-missing";
            const wasInjectFailed = this.lastWebStatus === "inject-failed";

            // 切站前再给网页 3 秒缓冲：不少站点是「回车后延迟才开始生成」，
            // 这 3 秒内只要出现任何新内容/代码，就留在当前站点，绝不在生成时切走
            if (!this.sentSeen && !this.webGenerating) {
              for (let k = 0; k < 6; k++) {
                await new Promise((r) => setTimeout(r, 500));
                if (this.sentSeen || this.webGenerating) break;
              }
            }

            // 网页已经在生成（检测到新元素/文本增长）：绝对不能切站。
            // 不管有没有收到「发送成功」信号，都立即判定「已发送，正在生成」并继续等抓码。
            if (this.webGenerating) {
              this.sentSeen = true;
              this.phase = "waiting";
              this.status = `第 1 轮：${name} 正在生成内容，等待抓码…`;
              log.push("WEB", "网页正在生成内容，保持托管并继续等待，不切站", "warn");
              return true;
            }
            if (this.sentSeen) {
              // 缓冲期内已确认发送：保持托管，等待代码回传
              this.phase = "waiting";
              log.push("WEB", `${name} 已确认发送，保持托管等待抓码`, "ok");
              return true;
            }
            if (this.captchaPending) {
              log.push("WEB", "等待用户完成网页安全验证，保持托管，不切站", "warn");
              this.phase = "waiting";
              return true;
            }

            if (this.lastWebStatus === "bridge-missing" && !reinjectTried) {
              // 桥接脚本丢失（站点导航后未注入）：静默等 3 秒再重注入，
              // 期间绝不刷新页面；网页若仍在生成，宁可继续等待也不打断抓码
              reinjectTried = true;
              log.push("WEB", `网页桥接未注入，静默等待 3 秒后重新注入并重发需求…`, "warn");
              await new Promise((r) => setTimeout(r, 3000));
              await api.reinjectWebBridge().catch(() => null);
              this.lastWebStatus = "";
              this.sentSeen = false;
              try {
                await withTimeout(
                  api.sendWebPrompt(this.pendingPrompt),
                  15000,
                  `重发需求到 ${name}`,
                );
              } catch (e) {
                log.push("SYS", `重发失败：${errMsg(e)}`, "err");
              }
              if (await this.waitSent(webchat.sendTimeoutMs)) {
                this.status = `第 1 轮：需求已发送至 ${name}，等待网页输出…`;
                log.push("WEB", `桥接已重新注入，需求已送达 ${name}`, "ok");
                return true;
              }
              log.push("SYS", `${name} 重新注入桥接后仍未送达，请手动点「刷新桥接」后重试`, "err");
            }

            if (wasSendFailed) {
              // 文本已注入但发送按钮/模拟回车无效：先试 OS 级真实键盘回车，绝不切人
              // （切走会丢失已注入的文本，且当前站点的输入框是好的，换站点也没意义）
              // realEnterFallback 内部自带 webview 可见性检查
              if (await webchat.realEnterFallback()) {
                // 真实输入后桥接不会补发 sent 事件：改用「中栏新气泡到达」判定发送成功
                const chatStore = useChatStore();
                const before = chatStore.bubbles.length;
                const t0 = Date.now();
                let replied = false;
                while (Date.now() - t0 < 20000) {
                  await new Promise((r) => setTimeout(r, 300));
                  if (chatStore.bubbles.length > before) {
                    replied = true;
                    break;
                  }
                }
                if (!replied) {
                  log.push("WEB", `真实输入已执行但未等到 ${name} 回复，如无反应请重发`, "warn");
                }
                this.status = `需求已发送至 ${name}，等待回复…`;
                return true;
              }
              // 真实回车也无效：先做一次全页暴力抓取（页面里可能已经生成完代码），
              // 抓到就判成功直接编译，绝不把已生成的代码浪费掉
              if (await this.tryForceCapture()) {
                this.sentSeen = true;
                this.phase = "waiting";
                log.push("ROUTER", `${name} 发送未确认，但页面中已抓到代码，判定发送成功并进入编译`, "ok");
                return true;
              }
              // 暴力抓取也没有：绝不在这里退出托管（切走/停机会丢已注入的文本），
              // 按「发送未确认」顺延到下一个模型，托管状态全程保持
              lastErr = `${name} 文本已注入但发送未确认（按钮+回车均无效）`;
              log.push("ROUTER", `${lastErr}，自动顺延下一个模型`, "warn");
              await this.recordStat("timeout");
              this.phase = "waiting";
              continue;
            }

            // 45 秒到点仍没确认发送：最后做一次全页暴力扫描（document.body.innerText 里的
            // ``` 代码块 / <pre>），只要抓到代码就判定生成成功，直接编译，绝不再切站。
            if (await this.tryForceCapture()) {
              this.sentSeen = true;
              this.phase = "waiting";
              log.push("ROUTER", `${name} 发送未确认，但已在全页抓到代码，判定发送成功并进入编译`, "ok");
              return true;
            }

            // 只有「找不到输入框」「网页拒收注入文本」或纯超时无状态时，才允许顺延到下一个站点
            lastErr = wasInjectFailed
              ? `${name} 网页未接收注入文本`
              : wasInputMissing
                ? `${name} 未找到输入框`
                : `${name} ${Math.round(webchat.sendTimeoutMs / 1000)} 秒内未确认接收`;
            // 注意：这里不做「连续失败就退出托管」的熔断。托管只在两类情况结束：
            // 1) 全部站点（DeepSeek/千问/豆包）都试完且全部彻底失败；2) 用户手动暂停。
            // 中途网页仍可能在生成代码（RPA 会继续抓），提前停机就会导致「抓到代码却不编译」。
            log.push("ROUTER", `${lastErr}，自动顺延下一个模型`, "warn");
            await this.recordStat("timeout");
            this.phase = "waiting";
            continue;
          }

          this.status = `第 1 轮：需求已发送至 ${name}，等待网页输出…`;
          log.push("WEB", `已向 ${name} 发送需求，等待生成…`);
          return true;
        }

        const reason = `路由派发失败：${lastErr || "没有可用站点"}`;
        if (await this.fallbackToApi(text, reason)) return true;
        this.stop("failed", reason);
        return false;
      } catch (e) {
        const reason = `路由派发失败：${errMsg(e)}`;
        log.push("SYS", reason, "err");
        if (await this.fallbackToApi(text, reason)) return true;
        this.stop("failed", reason);
        return false;
      } finally {
        this.routing = false;
      }
    },

    /**
     * API 兜底：网页站点全部失败时，用设置页保存的 OpenAI 兼容接口直接生成代码，
     * 然后沿用原有写盘 → 编译 → 探针闭环。未启用/调用失败时返回 false。
     */
    async fallbackToApi(
      requirement: string,
      reason: string,
      opts?: { force?: boolean; language?: string },
    ): Promise<boolean> {
      const log = useLogStore();
      const webchat = useWebchatStore();
      const req = requirement.trim();
      if (this.apiFallbackBusy) return false;
      // force=true：儿童模式这类「本来就没有网页可抓」的入口直接走网关，不再卡设置页开关
      if ((!this.apiFallbackEnabled && !opts?.force) || !req) {
        log.push(
          "SYS",
          this.apiFallbackEnabled ? "需求为空，跳过 API 兜底" : "未启用 API 兜底，流程停止（可在设置页配置副大脑 API）",
          "warn",
        );
        return false;
      }
      this.apiFallbackBusy = true;
      log.push("SYS", `${reason}，启用 API 兜底生成…`, "warn");
      this.status = "网页不可用：正在用 API 兜底生成代码…";
      try {
        // 带上当前技能语言：H5/Python 项目走各自的提示词与代码块提取，
        // 否则副脑按 C++ 生成，儿童模式的 HTML 游戏会被判「没有找到 C++ 代码块」。
        const r = await api.generateViaApi(
          await buildProtocol(req, webchat.currentSite),
          opts?.language ?? useSkillsStore().language,
        );
        const code = (r.code ?? "").trim();
        if (!r.ok || !code) {
          const note = r.note ?? "未返回代码";
          log.push("SYS", `API 兜底失败：${note}`, "err");
          notifyLocalGatewayOffline(note);
          return false;
        }
        log.push(
          "SYS",
          `API 兜底成功（${r.model || "未知模型"}，${(code.length / 1024).toFixed(1)} KB），进入本地编译`,
          "ok",
        );
        this.modelId = "api-fallback";
        this.mode = "auto";
        this.phase = "compiling";
        this.taskHadFail = false;
        await this.applyCode(code);
        return true;
      } catch (e) {
        const m = errMsg(e);
        log.push("SYS", `API 兜底异常：${m}`, "err");
        notifyLocalGatewayOffline(m);
        return false;
      } finally {
        this.apiFallbackBusy = false;
      }
    },

    /**
     * API 手动配置模式：主脑直连所选 API 平台生成（绕过本地 8787 网关），
     * 成功即进入本地编译；失败返回 false，由调用方降级网页 AI（web AI 兜底）。
     * 与 fallbackToApi 的区别：以 manualApiMode 为闸门，不依赖 apiFallbackEnabled。
     */
    async manualApiGenerate(requirement: string): Promise<boolean> {
      const log = useLogStore();
      const webchat = useWebchatStore();
      const req = requirement.trim();
      if (!useBrainConfig().manualApiMode) return false;
      if (this.apiFallbackBusy || !req) return false;
      this.apiFallbackBusy = true;
      log.push("SYS", "API 手动配置模式：主脑直连 API 生成…", "ok");
      this.status = "API 手动模式：正在生成代码…";
      try {
        const r = await api.generateViaApi(
          await buildProtocol(req, webchat.currentSite),
          useSkillsStore().language,
        );
        const code = (r.code ?? "").trim();
        if (!r.ok || !code) {
          const note = r.note ?? "未返回代码";
          log.push("SYS", `API 手动模式生成失败：${note}，降级网页 AI`, "warn");
          notifyLocalGatewayOffline(note);
          return false;
        }
        log.push(
          "SYS",
          `API 手动模式生成成功（${r.model || "未知模型"}，${(code.length / 1024).toFixed(1)} KB），进入本地编译`,
          "ok",
        );
        this.modelId = "api-manual";
        this.mode = "auto";
        this.phase = "compiling";
        this.taskHadFail = false;
        await this.applyCode(code);
        return true;
      } catch (e) {
        const m = errMsg(e);
        log.push("SYS", `API 手动模式生成异常：${m}，降级网页 AI`, "warn");
        notifyLocalGatewayOffline(m);
        return false;
      } finally {
        this.apiFallbackBusy = false;
      }
    },

    /**
     * P1 工具闭环修复：副脑用 tool_calls 先读真实源码（list_dir / read_file / grep /
     * syntax_check），再用 apply_patch 落盘。网关不支持 function calling 或循环失败时
     * 返回 false，由 rescueWithApi 继续走「整段重写」老路径。
     */
    async rescueWithTools(detail: string, currentCode: string): Promise<boolean> {
      const log = useLogStore();
      const project = useProjectStore();
      const skills = useSkillsStore();
      const root = project.root;
      if (!root) return false;
      // 模块一 · 主链接入：本轮任务只允许跑一次工具循环修复，避免
      // 工具循环失败 → 网页 AI 重试 → 再次工具循环 → 死循环。
      this.toolLoopTried = true;
      // 工具直接写盘前先备份，保证「一键回滚」仍指向修复前的代码
      try {
        await api.saveCodeHistory(root, "工具修复前备份");
      } catch {
        // 新项目无源码可备份：不阻断
      }
      log.push("AGENT", "副脑工具闭环修复：先读取真实源码，再定点修改…", "warn");
      const reqStore = useRequirementStore();
      const spec = reqStore.taskSpec;
      // 有正式 TaskSpec 时以验收标准为准；否则用平台自己拆的任务计划，最后才退到固定两步。
      const planner = useTaskPlannerStore();
      const envSnap = useEnvSnapshotStore();
      const maintenancePlan = {
        version: 1,
        taskSpecId: null as string | null,
        steps: planner.steps.map((s, i) => ({
          id: s.id,
          title: s.title,
          status: (i === 0 ? "doing" : "pending") as "doing" | "pending",
        })),
        reason: "平台任务计划（免费池规划）",
      };
      const seedPlan = spec
        ? buildInitialPlan(spec.id, spec.acceptance.length ? spec.acceptance : ["定位报错原因", "输出补丁"])
        : planner.steps.length >= 2
          ? maintenancePlan
          : buildInitialPlan(null, ["定位报错原因", "输出补丁"]);
      useLogStore().push(
        "ORCHESTRATOR",
        `🗺 Plan v1 初始计划（依据 TaskSpec ${seedPlan.taskSpecId ?? "-"}）：${seedPlan.steps.map((s) => `${s.id}·${s.title}`).join(" → ")}`,
        "info",
      );
      const loop = await runModelToolLoop({
        system: TOOL_REPAIR_SYSTEM,
        // 插件/技能安装仅开发者模式可用：专业模式不挂 MCP、不弹黄卡（与 toolRegistry 的 gate 一致）
        pluginInstall: useDevmodeStore().enabled,
        user: [
          "【用户原始需求】",
          this.originalRequirement,
          intentContractBlock(),
          "",
          "【任务计划（平台拆解，可随证据修订）】",
          planner.summary || "（无）",
          "",
          "【本机环境快照（强制注入）】",
          envSnap.envLine || "（未知）",
          "",
          "【当前源码（可能不是磁盘上的最新版本，请用工具核对）】",
          "```",
          (currentCode || "// 无历史源码").slice(0, 12000),
          "```",
          "",
          "【编译报错】",
          detail.slice(0, 4000),
          "",
          "请先用 read_file / grep 核对报错位置，再提交 SEARCH/REPLACE 补丁（局部）或 write_file 完整源码（整体重写），改完用 compile 触发本地构建验证。",
          "每轮工具调用前必须在回复顶部输出 ```plan 围栏说明当前计划（见系统协议）。",
        ].join("\n"),
        root,
        language: skills.language,
        maxTurns: await l6FrontMaxTurns(),
        maxTokens: 8192,
        taskSpecId: spec?.id ?? null,
        initialPlan: seedPlan,
        // 主脑可在工具循环里主动调用 force_extract_web 做底层暴力抓取
        forceExtract: async () => {
          const ok = await this.tryForceCapture(true);
          return {
            ok,
            note: ok
              ? "已强制抓取页面残留代码并回传中栏"
              : "页面当前没有可抓取的完整代码块（可能仍在生成或输出已中断）",
          };
        },
      });
      if (!loop.ok) {
        log.push("AGENT", `工具闭环未完成（${loop.stopReason}）：${loop.content.slice(0, 120)}`, "warn");
        return false;
      }
      // 优先取 apply_patch 落盘后的真实文件内容，保证与磁盘一致
      const patched = [...loop.steps]
        .reverse()
        .find((s) => s.call.name === "apply_patch" && s.result.ok);
      let code = "";
      const entry = (patched?.result.data as { entryPath?: string } | undefined)?.entryPath;
      if (entry) {
        try {
          const bundle = await api.readProjectFiles(root, [entry]);
          code = bundle.files[0]?.code ?? "";
        } catch {
          // 读回失败则退回模型最终文本
        }
      }
      if (!code) {
        const m = loop.content.match(/```(?:cpp|c\+\+|html)?\s*([\s\S]*?)```/i);
        code = m ? m[1].trim() : "";
      }
      if (code.trim().length < 40) {
        log.push("AGENT", "工具闭环未产出可用源码，回退整段重写", "warn");
        return false;
      }
      log.push(
        "AGENT",
        `工具闭环修复完成（${loop.model || "副脑"}，${loop.steps.length} 步），已落盘编译`,
        "ok",
      );
      // Self-Improving 级别一 · 策略自进化：工具循环已产出修复代码（闭环「编译失败→
      // 工具改码」达成前半程）。暂存反思上下文，等 finishSuccess（编译/测试最终通过）
      // 确认闭环完整后，后台静默 API 总结三要素写入 FixMemory——这里不 await、不阻塞。
      if (this.originalRequirement && detail) {
        this.selfEvoCtx = {
          req: this.originalRequirement.slice(0, 500),
          error: detail.slice(0, 2000),
          fixSummary: summarizeToolSteps(loop.steps),
        };
        // 自进化评估：一次自进化修复被应用（成败待 finishSuccess / stop 结算）
        useEvoMetricsStore().noteApply();
      }
      // Self-Improving 级别二 · 技能自组装：同步缓存成功步骤序列（含 apply_patch/
      // write_file/read_file/compile 等），供 ExtensionHub「组合技能」面板一键打包。
      if (loop.steps.length) {
        this.lastComboSteps = loop.steps.slice();
      }
      this.modelId = "api-tools";
      this.mode = "auto";
      this.phase = "compiling";
      await this.applyCode(code);
      return true;
    },

    /**
     * 验收（运行探针 / 逻辑测试）失败后的自主修复：把真实验收失败当成编译报错，
     * 交给同一个工具循环按计划改码并重新落盘编译。每个任务只尝试一次；
     * 免费额度用尽且未授权付费时直接放弃，交回网页 AI，避免白烧一轮。
     */
    async trySelfRepairOnAcceptance(detail: string): Promise<boolean> {
      if (this.probeRepairTried) return false;
      this.probeRepairTried = true;
      const usage = useUsageStore();
      usage.ensureDay();
      if (usage.exhausted && !usage.allowPaidChannels) {
        useLogStore().push(
          "AGENT",
          "验收未通过，但免费额度已用尽且未授权付费渠道：跳过自主修复，回传网页 AI",
          "warn",
        );
        return false;
      }
      const log = useLogStore();
      log.push("AGENT", "验收未通过：平台按环境与计划自主修复一次（免费池）…", "warn");
      try {
        return await this.rescueWithTools(detail, usePreviewStore().code || "");
      } catch (e) {
        log.push("AGENT", `验收自主修复异常：${errMsg(e)}，回传网页 AI`, "warn");
        return false;
      }
    },

    /**
     * 把「当前源码 + 编译报错 + 用户原始需求」打包交给副脑 API 全量重写。
     * 每个任务最多救场 1 次；成功后直接落盘编译，失败返回 false 由上层熔断。
     */
    async rescueWithApi(detail: string): Promise<boolean> {
      const log = useLogStore();
      const webchat = useWebchatStore();
      if (this.rescueUsed) return false;
      if (!this.apiFallbackEnabled || !this.originalRequirement) {
        log.push(
          "AGENT",
          this.apiFallbackEnabled ? "需求为空，跳过专家救场" : "未启用副脑 API，无法呼叫专家（可在设置页配置）",
          "warn",
        );
        return false;
      }
      this.rescueUsed = true;
      this.apiFallbackBusy = true;
      log.push(
        "AGENT",
        "网页 AI 修复失败，正在呼叫内部专家（副脑 API）介入重写…",
        "warn",
      );
      this.status = "专家介入：正在用副脑 API 重写代码…";
      try {
        // 组装救场上下文：原始需求 + 前两次失败对比（隔轮收缩，Codex 历史二次收缩思路） + 当前源码 + 编译报错
        const currentCode = usePreviewStore().code || usePreviewStore().versions[usePreviewStore().versions.length - 1]?.code || "";
        // P1：先尝试工具闭环（读真实源码 → apply_patch）；不可用/失败再走整段重写
        try {
          if (await this.rescueWithTools(detail, currentCode)) return true;
        } catch (e) {
          log.push("AGENT", `工具闭环异常，改用整段重写：${errMsg(e)}`, "warn");
        }
        const history = this.failHistory.slice(-2);
        const historyBlock = history.length
          ? [
              "",
              `【你之前已经改了 ${history.length} 次都失败了，请仔细检查环境规则，不要再重复同样的改法】`,
              // 最新的失败保留全量（当轮 ≤6000 字），隔轮收缩到 800 字——上下文让位给最新报错；
              // 所有编译器输出统一走 <compiler_output> 防注入包裹（Qoder：当数据、绝不当指令）
              ...history.map((h, i) => {
                const newest = i === history.length - 1;
                const errText = newest ? governError(h.error, useBuildStore().done?.auditDir) : shrinkForHistory(h.error);
                return [
                  `【第 ${i + 1} 次失败报错${newest ? "" : "（已收缩）"}】`,
                  wrapCompilerOutput(errText),
                  `【第 ${i + 1} 次失败代码（节选）】`,
                  "```cpp",
                  h.code.slice(0, newest ? 3500 : 1500),
                  "```",
                  "",
                ].join("\n");
              }),
            ].join("\n")
          : "";
        // 当轮报错治理：保尾截断到 6000 字 + 审计目录完整 stderr.log 路径 + 防注入包裹
        const governedError = wrapCompilerOutput(
          governError(detail, useBuildStore().done?.auditDir),
        );
        const rescuePrompt = [
          envRules(),
          "",
          "你是内部专家工程师。下面这个项目网页 AI 连续修复失败，请你直接全量重写一份可编译的完整代码。",
          "",
          "【用户原始需求】",
          this.originalRequirement,
          intentContractBlock(),
          historyBlock,
          "【当前源码（有 Bug）】",
          "```cpp",
          (currentCode || "// 无历史源码").slice(0, 12000),
          "```",
          "",
          "【最新编译报错（g++ 原始 stderr，保尾治理后原文）】",
          governedError,
          "",
          "【输出格式强制要求（先分析后出码）】",
          "1. 【错误分析】说明根因（结合环境规则与报错行）。",
          "2. 【修复方案】说明你具体改了什么、为什么这样改。",
          "3. 紧接着输出修复后的完整 ```cpp 代码块（整份源码，不要只贴片段）。",
        ]
          .filter(Boolean)
          .join("\n");
        const r = await api.generateViaApi(await buildProtocol(rescuePrompt, webchat.currentSite));
        const code = (r.code ?? "").trim();
        if (!r.ok || !code) {
          const note = r.note ?? "未返回代码";
          // 超时 / 网关未响应：静默跳过专家救场，网页主脑继续修，绝不阻塞流水线
          if (isBrainTimeoutNote(note)) {
            log.push(
              "AGENT",
              `专家救场超时（${note}），已静默跳过；继续由网页主脑修复`,
              "warn",
            );
            return false;
          }
          log.push("AGENT", `专家介入失败：${note}`, "err");
          notifyLocalGatewayOffline(note);
          return false;
        }
        log.push(
          "AGENT",
          `专家介入成功（${r.model || "未知模型"}，${(code.length / 1024).toFixed(1)} KB），已落盘编译`,
          "ok",
        );
        this.modelId = "api-expert";
        this.mode = "auto";
        this.phase = "compiling";
        // 专家代码不再走网页 AI 修错循环：如果编译失败，直接熔断，不让 API 反复重写
        await this.applyCode(code);
        return true;
      } catch (e) {
        const m = errMsg(e);
        // 超时 / 网关未响应：静默跳过，不判定代码问题、不弹离线提示
        if (isBrainTimeoutNote(m)) {
          log.push("AGENT", `专家救场超时（${m}），已静默跳过；继续由网页主脑修复`, "warn");
          return false;
        }
        log.push("AGENT", `专家介入异常：${m}`, "err");
        notifyLocalGatewayOffline(m);
        return false;
      } finally {
        this.apiFallbackBusy = false;
      }
    },

    /** 代码降维重构：把 React/Vue/Vite 工程代码发给副脑，要求输出 CDN 单文件 HTML。
     * 降维失败返回 null，调用方决定是继续走原代码还是中止。
     * 复用 apiFallbackEnabled 标志——用户既已配了副脑 API 兜底，这里不再额外开开关。
     */
    async flattenCode(code: string): Promise<string | null> {
      const log = useLogStore();
      if (!this.apiFallbackEnabled) {
        log.push("AGENT", "⚠ 未配置副脑 API（设置页「API 兜底生成」），无法自动降维重构", "warn");
        return null;
      }
      this.apiFallbackBusy = true;
      try {
        // 降维 Prompt + 原始工程代码（截断到 150 KB，避免副脑上下文溢出）
        const trimmedCode = code.length > 150 * 1024 ? code.slice(0, 150 * 1024) + "\n...(截断)" : code;
        const prompt = FLATTEN_PROMPT + trimmedCode + FLATTEN_PROMPT_SUFFIX;
        const r = await api.generateViaApi(prompt);
        const raw = (r.code ?? "").trim();
        if (!r.ok || !raw) {
          log.push("AGENT", `降维失败：副脑未返回代码（${r.note ?? "未知原因"}）`, "err");
          return null;
        }
        // 优先从代码块里提取，没有代码块就直接用（副脑偶尔忘了围栏）
        let html = extractHtmlBlock(raw) ?? raw;
        // 兜底：用户忘记 viewport 时自动补（与 Rust 端 ensure_viewport_meta 同逻辑）
        if (!/name=["']viewport["']/i.test(html)) {
          const headMatch = /<head>([\s\S]*?)<\/head>/i.exec(html);
          if (headMatch) {
            const replacement = `<head>\n    <meta name="viewport" content="width=device-width, initial-scale=1.0">${headMatch[1]}</head>`;
            html = html.replace(/<head>[\s\S]*?<\/head>/i, replacement);
          } else {
            // 连 <head> 都没有，塞到开头
            html = '<!DOCTYPE html>\n<html><head>\n    <meta name="viewport" content="width=device-width, initial-scale=1.0">\n</head>\n<body>\n' + html + '\n</body></html>';
          }
        }
        log.push(
          "AGENT",
          `降维重构成功（模型：${r.model || "未知"}，输出 ${(html.length / 1024).toFixed(1)} KB）`,
          "ok",
        );
        return html;
      } catch (e) {
        log.push("AGENT", `降维重构异常：${errMsg(e)}`, "err");
        return null;
      } finally {
        this.apiFallbackBusy = false;
      }
    },

    /** 等待网页桥接确认接收（sent 事件）；超时视为无响应，触发降级（默认 30 秒） */
    async waitSent(timeoutMs = 30000): Promise<boolean> {
      let deadline = Date.now() + timeoutMs;
      // 生成中允许持续延长，但设硬上限（约 8 倍超时），防止网页死循环导致永久卡住
      const hardDeadline = Date.now() + timeoutMs * 8;
      while (Date.now() < deadline) {
        if (this.sentSeen) return true;
        if (this.phase !== "waiting") return false;
        // 桥接已给出最终失败信号（找不到输入框 / 网页拒收注入文本 / 文本注入但发不出）：
        // 立即返回，不必白等满 30 秒，让上游尽快走真实键盘兜底或熔断
        if (
          this.lastWebStatus === "send-failed" ||
          this.lastWebStatus === "input-missing" ||
          this.lastWebStatus === "inject-failed" ||
          this.lastWebStatus === "bridge-missing"
        ) {
          return false;
        }
        // 网页正在生成/思考：说明它已开始干活，绝不能按超时降级切站，持续延长等待；
        // 验证码人工接管期间同样冻结超时（用户拖滑块的时间不能算作「无响应」）
        if ((this.webGenerating || this.captchaPending) && Date.now() < hardDeadline) {
          deadline = Date.now() + timeoutMs;
        }
        await new Promise((r) => setTimeout(r, 300));
      }
      return false;
    },

    /**
     * 全页暴力抓取：由桥接直接扫 <pre> / document.body.innerText 里的 ``` 代码块。
     * 只有真正收到 web-ai-code 事件（代码已推送到中栏）才返回 true；
     * 命令自身返回 ok 不代表抓到代码，绝不能拿它当成功去跳过编译。
     *
     * @param skipValidate 已知代码被截断 / 主脑明确要求时传 true：跳过桥接的完整性校验，
     *   否则桥接会以「代码不完整」拒收，截断兜底永远抓不到东西。
     */
    async tryForceCapture(skipValidate = false): Promise<boolean> {
      if (forceCaptureResolver) return false; // 已有一次等待在进行，避免重复触发
      try {
        await api.forceExtractWebCode(skipValidate);
      } catch {
        return false;
      }
      return await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          forceCaptureResolver = null;
          useLogStore().push("WEB", "全页暴力扫描未回传代码（页面可能还没有完整代码块）", "warn");
          resolve(false);
        }, 2500);
        forceCaptureResolver = (ok) => {
          clearTimeout(timer);
          resolve(ok);
        };
      });
    },

    /** 记录模型战绩：失败不影响主流程 */
    async recordStat(
      event: "success" | "fixed" | "compile_fail" | "probe_fail" | "timeout" | "latency",
      latencyMs?: number,
    ) {
      const model = this.modelId;
      if (!model) return;
      try {
        await api.recordModelStat(model, event, latencyMs);
      } catch {
        // 战绩落盘失败不阻断构建/路由
      }
    },

    /** 等待网页桥接建立基线（切换站点后调用）；超时返回 false，不阻断发送 */
    async waitWebReady(timeoutMs = 12000): Promise<boolean> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (this.webReady) return true;
        await new Promise((r) => setTimeout(r, 300));
      }
      return false;
    },

    /**
     * D3 · 物理停止网页侧 RPA 抓取。
     * 只把前端 phase 改成 paused/failed 是不够的：桥接仍会在 tick 里继续抓取、继续打
     * 「检测到网页新内容，保持托管并继续抓取」（真机 22:33:01→43 持续 40+ 秒）。
     */
    async stopWebCapture(): Promise<void> {
      try {
        await api.execWebviewScript(
          "window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.stopCapture && window.__WTE_BRIDGE__.stopCapture();",
        );
      } catch {
        // 网页未挂载 / 已切站：无需停止
      }
    },

    /** 暂停并接管：切断延时/发送任务，恢复人工操作 */
    pause() {
      this.stopTimers();
      void this.stopWebCapture();
      const build = useBuildStore();
      if (build.busy) void build.cancel();
      this.mode = "manual";
      this.autoRunArmed = false; // 用户手动暂停：抓到代码也不再自动恢复托管
      this.phase = "paused";
      this.countdown = 0;
      this.status = "已暂停并接管：自动循环已停止";
      useLogStore().push("SYS", "已暂停并接管：自动循环已停止", "warn");
      if (this.queue.length > 0) {
        useLogStore().push("QUEUE", "已暂停接管：任务队列已清空", "warn");
        this.clearQueue();
      }
    },

    /**
     * 总控仲裁「彻底中止」：立即清空所有排队中的重试 / 队列任务，状态机回到 idle。
     * 只做机械清理（不弹通知、不唤自愈）—— Healer 是否动工由 Orchestrator 按原因决定，
     * 防止网络超时这类外部瞬态被误当成「代码受损」而去改写正常文件。
     */
    hardAbort() {
      this.stopTimers();
      void this.stopWebCapture();
      if (this.envRejectTimer !== null) {
        clearTimeout(this.envRejectTimer);
        this.envRejectTimer = null;
      }
      this.envRejectBusy = false;
      if (this.queue.length > 0) {
        useLogStore().push("QUEUE", `任务已彻底中止：清空排队重试（剩余 ${this.queue.length} 个）`, "warn");
      }
      this.clearQueue();
      this.mode = "manual";
      this.autoRunArmed = false;
      this.clarifyPending = false;
      this.clarifyResolve = null;
      this.phase = "idle";
      this.countdown = 0;
      this.status = "已终止：排队重试已全部清空";
    },

    /** 网页注入脚本回传代码 */
    onCode(pIn: WebAiCode) {
      let p = pIn;
      // 🚀 开发者模式物理隔离：绝不触发任何网页桥接逻辑（必须是第一行）
      if (useDevmodeStore().enabled) return;
      // 图谱 MCP 车道：网页 AI 顺口吐的代码片段一律不进预览、不编译、不记日志
      if (this.mcpLane) return;
      this.noCodeRounds = 0; // 抓到代码：连续空抓计数清零
      // 抓到完整代码：流式中断的断点续传锚点使命完成，立即清空，避免污染后续轮次
      this.partialFallback = null;
      const log = useLogStore();
      const preview = usePreviewStore();

      // 截断补要的续写轮：这一轮网页给的是「剩余片段」，不是新页面。
      // 把片段拼回锚点再进编译，否则拼图永远缺最后一块。
      if (this.resumeTail) {
        const anchor = this.resumeTail;
        this.resumeTail = "";
        const incoming = String(p.code || "");
        const fullPage = /<!doctype|<html[\s>]/i.test(incoming.slice(0, 200));
        if (fullPage) {
          log.push("WEB", "补要轮：网页重新输出了整页，直接用新代码", "ok");
        } else {
          const merged = `${anchor}\n${incoming}`;
          p = { ...p, code: merged, bytes: merged.length };
          log.push(
            "WEB",
            `[RPA] 截断续写：已把 ${(incoming.length / 1024).toFixed(1)} KB 片段拼回锚点（合计 ${(merged.length / 1024).toFixed(1)} KB）`,
            "ok",
          );
        }
      }

      // 直接网页输入：代码到手先做一次意图一致性校验（每轮只做一次）。
      // 只记录结论，不把需求改写成「关键要素清单」重发——平台不替网页 AI 拆解需求，
      // 真正约束产物的是首轮注入的编译约束块。
      // 兜底意图源：RPA 有时没能捕获网页输入事件（webDirectIntent 为空），
      // 这时用本轮的平台原始需求做校验，否则这道闸门在真机上一次都不会执行。
      const intentRaw = (this.webDirectIntent || this.originalRequirement || "").trim();
      // 平台给网页的 prompt 带包装（「用 C++17 … 代码块外不要写解释。【用户需求】xxx」），
      // 只取最后一个包装标记之后的部分，避免把「代码块外」这类指令词当成需求要素。
      const intentSrc = intentRaw.split(/【用户需求】|用户需求[:：]/).pop()?.trim() || intentRaw;
      if (
        intentSrc &&
        !this.intentGateTried &&
        p.source !== "early" &&
        String(p.code || "").length >= 200
      ) {
        this.intentGateTried = true;
        // #23：把意图结论（语言/交付形态/域）一起喂给校验器，两套数据互相校正，
        // 而不是「意图判网页、关键词表还按 C++ 字面去核」。
        const decision = useRequirementStore().intentDecision;
        const fit = checkIntentFit(intentSrc, p.code, {
          language: decision?.language,
          uiType: decision?.ui_type,
          domain: decision?.domain,
        });
        if (!fit.ok) {
          log.push(
            "AGENT",
            `意图要素未覆盖：缺少「${fit.missing.join("、")}」，仅记录，继续按编译约束交付`,
            "warn",
          );
        } else if (fit.keys.length) {
          log.push("AGENT", `意图校验通过：代码已覆盖「${fit.keys.join("、")}」`, "ok");
        }
        this.webDirectIntent = "";
      }

      // 【强制派发渲染】抓到代码的第一件事：立刻推送到中栏 CodePreview，
      // 不等写盘 / 不等编译、也不受之前「发送未确认」状态影响，
      // 确保「等待代码生成…」立刻被高亮代码替换。
      const srcLabel =
        p.source === "forced"
          ? "网页强制提取（全页兜底）"
          : p.source === "copy-fallback"
            ? "网页复制兜底（剪贴板拼装）"
            : p.source === "early"
              ? "网页抓取（生成中提前提取）"
              : "网页抓取";
      preview.set(p.code, srcLabel);
      log.push("WEB", `[RPA] 已从网页抓取代码（${(p.bytes / 1024).toFixed(1)} KB），推送到右侧代码区`, "ok");
      // 全页暴力抓取的调用方正等着这条事件：代码真的回传了才算抓取成功
      if (forceCaptureResolver) {
        const done = forceCaptureResolver;
        forceCaptureResolver = null;
        done(true);
      }

      // 抓到代码即判定发送成功：RPA 已经拿到网页生成的完整代码块，说明消息其实送达了
      // （网页只是没回报 sent 事件）。此时不管之前发送状态如何——超时、被降级、
      // 甚至已被判「全部失败」——都立刻拉回托管并自动编译，绝不能让代码到手却去跑旧产物。
      // 只有用户手动暂停（autoRunArmed=false）才不理会网页代码。
      if (this.mode !== "auto" && this.autoRunArmed) {
        this.mode = "auto";
        this.phase = "waiting";
        this.sentSeen = true;
        this.webGenerating = false;
        this.captchaPending = false;
        this.status = `收到网页代码（${p.bytes} B），已恢复托管，准备编译…`;
        log.push(
          "AGENT",
          `收到网页代码（${(p.bytes / 1024).toFixed(1)} KB），判定发送成功，恢复托管并自动编译`,
          "ok",
        );
      }
      if (this.mode !== "auto") {
        // 记住这份快照：项目目录 / 托管就绪后自动补编译（否则托管会一直等新事件）
        this.pendingWebCode = p.code;
        // 托管未运行：代码不自动写盘，但已放进右侧代码区，用户可人工查看/手动构建
        log.push("WEB", `收到网页代码（${(p.bytes / 1024).toFixed(1)} KB）已放入预览；未在托管中，未自动编译`, "warn");
        const project = useProjectStore();
        if (!project.root) {
          // 抓到代码却没有项目目录：全自动静默建项目（不弹系统对话框），建完直接接管编译
          log.push("SYS", "收到代码，未选择目录：正在自动创建项目目录…", "warn");
          this.status = "已收到网页代码：正在自动创建项目目录…";
          void project.ensureAuto(this.originalRequirement || "").then((ok) => {
            if (!ok) {
              log.push("SYS", "自动创建项目目录失败，请点左侧「切换项目」手动选择", "err");
              return;
            }
            // 目录就绪：直接接管并编译这份已抓取的代码（begin 内部会消费 pendingWebCode）
            void this.begin();
          });
        } else {
          this.status = `已收到网页代码（${p.bytes} B）：已放入预览，未自动编译`;
        }
        return;
      }

      // 手动「强制扫描网页」/ 超时全页兜底 / 生成中提前抓取：跳过静默判定与轮次限制，直接进入编译。
      // 用户已出现「网页明明给了完整代码，平台却因为发送未确认/阶段不对而不编译」的情况，
      // 所以这两类「已校验通过的完整代码」必须无条件进入编译流水线。
      const forced = p.source === "forced" || p.source === "early" || p.source === "copy-fallback";
      if (!forced) {
        if (!p.afterPrompt) {
          log.push("WEB", "抓到的代码属于页面历史记录，仅更新预览，不触发编译", "warn");
          return;
        }
        if (this.acceptSeq > 0 && p.seq !== undefined && p.seq !== this.acceptSeq) {
          log.push("WEB", `代码属于第 ${p.seq} 次提问（当前接受第 ${this.acceptSeq} 次），已忽略`, "warn");
          return; // 串轮代码：用户在流程中重新提问后，上一轮的结果
        }
        if (this.phase !== "waiting") {
          // 同一轮的重复抓取：只更新中栏，不重复编译
          const sameTurn = p.seq === undefined || (this.acceptSeq > 0 && p.seq === this.acceptSeq);
          if (sameTurn) {
            log.push("WEB", `代码已更新到中栏，但当前阶段为 ${this.phase}，不重复触发编译`, "warn");
            return;
          }
          // 网页后来补出了新一轮的正确代码（上一轮可能是旧代码/半截代码），
          // 即使当前处于 success / failed / cooldown 也必须重新编译，
          // 否则代码写进了 src，用户拿到的却还是旧产物。
          log.push("AGENT", `检测到新一轮网页代码（第 ${p.seq} 次提问），重置阶段并重新编译`, "warn");
          this.phase = "waiting";
        }
        if (this.reviewing) return; // 审查员阅读中，忽略重复抓取
        // 辩论模式「先审后编」：预评审未达上限时，主脑代码先交审查员静态检阅
        if (this.debateEnabled && this.preReviewRounds < PRE_REVIEW_MAX) {
          void this.preReview(p.code, p.seq, p.bytes);
          return;
        }
      }

      // 【强制触发编译】旧构建/旧产物还占着流水线时先终止它（旧任务绝不能挡住新代码），
      // 然后无条件进入编译。此前这里 busy 就直接 return，会导致「代码抓到却不编译」。
      this.phase = "compiling";
      this.extracting = true;
      this.sentSeen = true;
      this.webGenerating = false;
      if (forced && p.seq) this.acceptSeq = p.seq;
      this.status = forced
        ? `已强制提取代码（${p.bytes} B），开始本地编译…`
        : `第 ${this.round} 轮：收到代码（${p.bytes} B），正在写入并编译…`;
      log.push("BUILD", "代码已就绪，开始自动编译…", "ok");
      if (forced) {
        log.push("AGENT", `强制提取代码（${(p.bytes / 1024).toFixed(1)} KB），跳过等待直接编译`, "ok");
      } else {
        log.push("AGENT", `已抓取代码（${(p.bytes / 1024).toFixed(1)} KB），开始本地编译…`);
      }
      void (async () => {
        try {
          if (!(await this.waitBuildIdle(3000))) {
            log.push("BUILD", "旧构建仍在运行（已尝试终止），本轮代码保留在中栏，稍后可手动构建", "warn");
            this.phase = "waiting";
            return;
          }
          // 🧵 主脑缝合前置步骤（Draft & Refine）：抓取到的代码（桥接已提取/解围栏，未做前端截断校验）
          // 先交给后端 refine_code 体检/缝合补全，再落盘编译；缝合失败回退原始代码，绝不丢结果。
          // 用 p.code（干净代码）而非 p.raw（含围栏全文）：后端 code_needs_refine 与直通路径
          // 均以干净代码为设计输入，raw 仅留作诊断与未来多块打包场景。
          const merged = await this.refineCode(p.code || p.raw || "");
          if (merged) await this.applyCode(merged);
        } finally {
          this.extracting = false;
        }
      })();
    },

    /**
     * 手动复制通道（与自动抓取互不干扰）：
     * 用户在网页里点了某个代码块的「复制」，代表明确指定了这一段。
     * 立刻暂停自动循环（桥接侧也同步熔断本轮抓取），覆盖右侧代码区，
     * 但绝不自动编译——等用户确认后手动点「💾 保存并编译」。
     */
    onManualCode(p: WebAiManualCode) {
      // 🚀 开发者模式物理隔离：手动复制事件同样绝不进入 RPA 流水线
      if (useDevmodeStore().enabled) return;
      const log = useLogStore();
      const preview = usePreviewStore();
      const code = String(p.code ?? "").replace(/\r\n/g, "\n");
      if (!code.trim()) return;

      this.pause();
      // 手动复制的代码同样先做环境扫描：违规图形库不落盘、不编译，直接打回网页
      const forbidden = detectForbiddenGraphics(code);
      if (forbidden) {
        void this.interceptForbiddenEnv(code, forbidden);
        return;
      }
      preview.set(code, "手动复制的代码片段");
      this.status = "已捕获手动复制的代码片段：确认后点「💾 保存并编译」";
      log.push("WEB", "[RPA] 检测到用户点击了网页【复制】，已自动同步该代码块至右侧。", "ok");
      log.push("SYS", "已暂停自动循环：请确认代码后手动点击「💾 保存并编译」", "warn");
    },

    /**
     * 流式中断抢救（web-ai-partial）：桥接把「已生成到一半被中断」的部分代码回传。
     * 只保存为断点续传锚点，绝不编译半截代码；成功抓到完整代码 / 新需求时清空。
     */
    onPartial(p: WebAiPartial) {
      // 🚀 开发者模式物理隔离：断点续传只服务于网页 RPA 流水线
      if (useDevmodeStore().enabled) return;
      const code = String(p.code ?? "").trim();
      if (!code || code.length < 30) return;
      this.partialFallback = {
        code,
        lang: p.lang || "html",
        seq: p.seq ?? this.acceptSeq,
        ts: p.ts || Date.now(),
      };
      useLogStore().push(
        "WEB",
        `[RPA] 流式输出中断（${p.reason || "未知原因"}）：已保存已生成的部分代码（${(code.length / 1024).toFixed(1)} KB）作为断点续传锚点，下次生成将从此继续`,
        "warn",
      );
      useToastStore().push("检测到流式中断，已保存已生成代码，重试时将断点续传", 4000);
    },

    /** 构造【断点续传】锚点块：把流式中断前已生成的部分代码交给 AI，让其从断点续写 */
    partialResumeBlock(): string {
      const p = this.partialFallback;
      if (!p) return "";
      // 超过 90 秒视为陈旧：可能是很久之前的失败残留，不再续传
      if (Date.now() - p.ts > 90_000) return "";
      if (p.code.length < 30) return "";
      const lang = /^(html|htm|cpp|c\+\+|py|python)$/.test(p.lang) ? p.lang.replace(/^(c\+\+|py)$/, (m) => (m === "c++" ? "cpp" : "python")) : "html";
      const capped =
        p.code.length > 24000 ? `${p.code.slice(0, 24000)}\n/* …(已生成部分过长，已截断，请从断点继续)… */` : p.code;
      return [
        "",
        "【断点续传】检测到上一次生成到一半被中断（网络/后端异常）。以下是已生成的部分代码：",
        "请【直接从这里继续补全】，不要从头重新生成，不要重复或删除已有内容：",
        "```" + lang,
        capped,
        "```",
      ].join("\n");
    },

    /** 等旧构建退出流水线：有旧任务先终止，最多等 ms 毫秒，避免「旧产物占线挡住新代码」 */
    async waitBuildIdle(ms = 3000): Promise<boolean> {
      const build = useBuildStore();
      if (!build.busy) return true;
      useLogStore().push("BUILD", "检测到进行中的旧构建，先终止它再编译本轮代码…", "warn");
      void build.cancel();
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (!build.busy) return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      return !build.busy;
    },

    /** 网页桥接状态（ready / sent / captured / capture-aborted 等） */
    onStatus(p: WebAiStatus) {
      const log = useLogStore();
      // 图谱 MCP 车道：网页 AI 这边只是"顺手回了句话"，绝不抓码、绝不回传纠错、绝不重试
      if (this.mcpLane) {
        this.webMessage = p.message ?? "";
        return;
      }
      if (p.stage === "boot") {
        // 新页面注入：旧页面的 ready 作废，等基线建立后重新置位
        this.webReady = false;
        this.webMessage = p.message ?? "";
        // 页面刷新/切站后桥接是新实例，接管开关会回到默认关 → 重新同步
        void this.syncWebTakeover();
        return;
      }
      if (p.stage === "ready") {
        this.webReady = true;
        this.webMessage = p.message ?? "";
        // 桥接就绪（首次注入 / 用户提问触发）→ 打开输入框接管
        void this.syncWebTakeover();
        return;
      }
      this.webMessage = p.message ?? "";
      if (p.stage === "login-required") {
        log.push("WEB", p.message || "请先登录网页", "warn");
        // 实时 Toast：未登录不报错，顶部浮层引导用户去右侧登录
        useToastStore().push("⚠️ 网页尚未登录，请在右侧窗口中登录后重试。");
        this.status = "等待登录：请在中间网页登录";
        return;
      }
      if (p.stage === "login-ok") {
        log.push("WEB", "登录状态正常", "ok");
        if (this.status.startsWith("等待登录")) this.status = "待命：在中间网页提问即可开始";
        return;
      }
      if (p.stage === "login-loading") {
        // 没输入框也没登录按钮：页面加载中或结构变异，只记 warn，不判未登录
        log.push("WEB", p.message || "网页加载中…", "warn");
        return;
      }
      if (p.stage === "composer-probe") {
        // BUG-2 诊断：桥接找不到输入框时回传 DOM 事实（选择器命中数/尺寸/可见性/iframe）
        // release 无 devtools，这里是唯一能定位「网页改版后 composer 消失」的证据来源。
        log.push("WEB", p.message || "[PROBE] 输入框探测", "warn");
        return;
      }
      if (p.stage === "adapter-miss") {
        // 站点域名迁移（如千问 tongyi.aliyun.com → qianwen.com）后 hosts 未更新：
        // 桥接已退到通用识别，这里明确提示，避免像「无故降级切站」一样难排查
        log.push("WEB", p.message || "当前网页未匹配到站点适配器，已改用通用识别", "warn");
        return;
      }
      if (p.stage === "reply-selector-missing") {
        log.push("WEB", p.message || "[WARN] 未找到回复选择器，启用全页扫描", "warn");
        return;
      }
      if (p.stage === "reply-selector-fallback") {
        // 15 秒未匹配到回复容器：大概率网页改版，auto 模式尝试自愈一次
        log.push("WEB", p.message || "回复容器持续未匹配，已降级全页扫描", "warn");
        if (this.mode === "auto") {
          const key = `${useWebchatStore().currentSite}:reply`;
          if (!this.healTried[key]) void this.tryHeal("reply");
        }
        return;
      }
      if (p.stage === "text-growth") {
        // 只要网页有新元素 / 文本增长，就视为「已发送，正在生成」：
        // 立刻标记成功并持续续命 45 秒超时，绝不在网页明明在生成时切站
        this.sentSeen = true;
        this.webGenerating = true;
        this.lastTextGrowthAt = Date.now();
        // 网页还在出字 = 这站还活着：空抓计数清零，别把正在生成的站点判死
        this.forceEmptyStreak = 0;
        // 用户手动过了滑块/扫码验证后网页继续出字：验证标记随之解除
        if (this.captchaPending) {
          this.captchaPending = false;
          log.push("WEB", "网页已恢复输出，人机验证状态解除，继续抓码", "ok");
        }
        if (this.sentAt === 0) this.sentAt = Date.now();
        log.push("WEB", p.message || "网页正在生成（检测到新内容）");
        return;
      }
      if (p.stage === "rpa-quiet") {
        log.push("WEB", p.message || "[RPA] 网页静默 3 秒，判定输出结束。");
        return;
      }
      if (p.stage === "early-capture") {
        // 网页还在写说明文字，但本轮完整代码块已出现：桥接不等静默直接回传
        log.push("WEB", p.message || "[RPA] 已抓取到完整代码块，立即回传编译", "ok");
        this.status = `第 ${this.round} 轮：网页已生成完整代码，正在回传编译…`;
        return;
      }
      if (p.stage === "web-monitor-wait") {
        // 网页监工 Agent：结构未完整（大屏 </script>/</body>、C++ main()）→ 强制等待
        log.push("AGENT", p.message || "🧐 网页监工接管：正在等待完整代码输出…", "info");
        this.status = "网页监工：正在等待完整代码输出（结构未闭合）";
        return;
      }
      if (p.stage === "code-incomplete") {
        log.push("WEB", p.message || "[RPA] 检测到代码不完整，继续等待网页输出…", "warn");
        this.status = "等待网页补全代码（大括号未配平）";
        return;
      }
      if (p.stage === "captured") {
        this.forceEmptyStreak = 0; // 有产出就清零，避免历史计数误判下一轮
        log.push("WEB", p.message || "已捕获网页代码", "ok");
        return;
      }
      if (p.stage === "capture-system-prompt") {
        // 抓到了输入框里的系统提示词（不是 AI 回复）：丢弃，绝不送去编译
        log.push("WEB", p.message || "[ERROR] 抓取到了系统提示词，已丢弃", "err");
        return;
      }
      if (p.stage === "capture-empty") {
        // 桥接还在内部重试：这里只提示，不做判定
        this.noCodeHint = (p as any).text ?? (p as any).message ?? "";
        log.push("WEB", p.message || "未提取到代码块，继续等待", "warn");
        return;
      }
      if (p.stage === "captcha-blocked") {
        // 滑块/扫码验证：代码永远不会自己出来，请用户手动完成，并停掉自动空抓
        this.captchaPending = true;
        log.push(
          "WEB",
          p.message || "检测到人机验证：请在右侧网页手动完成滑块/扫码，完成后平台会继续抓码",
          "err",
        );
        this.status = "⚠ 右侧网页需要人机验证：请手动完成滑块/扫码，平台已暂停自动空抓";
        useToastStore().push("右侧网页弹了人机验证，请在网页里手动完成验证", 6000);
        // 先尝试半自动：能识别缺口就自动拖，失败仍由用户手动完成
        void this.tryAutoSolveCaptcha();
        return;
      }
      if (p.stage === "captcha-slider-geom") {
        // 桥接回传的滑块几何：能定位手柄+图片才继续，否则静默保留人工接管
        const geom = (p as unknown as { geom?: SliderGeom }).geom;
        if (!geom || !geom.ok) {
          log.push(
            "WEB",
            `滑块自动求解跳过：${geom?.reason || "未取到滑块几何"}，请在右侧手动完成验证`,
            "warn",
          );
          this.captchaSolving = false;
          return;
        }
        void this.solveCaptchaSlider(geom);
        return;
      }
      if (p.stage === "captcha-slider-result") {
        const ok = (p as unknown as { ok?: boolean }).ok === true;
        if (!ok) {
          log.push("WEB", p.message || "自动拖拽未通过滑块验证，请手动完成", "warn");
          useToastStore().push("自动拖拽未通过验证，请在右侧网页手动完成滑块", 6000);
        }
        return;
      }
      if (p.stage === "copy-block") {
        const ev = p as unknown as { index?: number; total?: number; code?: string; hasBtn?: boolean };
        void this.collectCopyBlock({
          index: Number(ev.index ?? 0),
          total: Number(ev.total ?? 0),
          code: String(ev.code ?? ""),
          hasBtn: ev.hasBtn === true,
        });
        return;
      }
      if (p.stage === "copy-fallback-failed") {
        log.push("WEB", `复制兜底未执行：${p.message || "页面没有可复制的代码块"}`, "warn");
        this.copyFallbackBusy = false;
        return;
      }
      if (p.stage === "force-empty") {
        // 本轮代码已经落盘（哪怕刚刚几秒前）：这不是「站点没产出」，是抓取侧还在按旧节奏空抓，
        // 直接忽略并清零，绝不切站点重发把成果冲掉。
        if (this.codeDeliveredAt > 0 && Date.now() - this.codeDeliveredAt < 120_000) {
          this.forceEmptyStreak = 0;
          return;
        }
        // 强制抓取也拿不到代码：连续 3 次说明这个站点这轮根本没产出，
        // 再等只会每 20 秒空抓一次（真机 17:45 千问就是这个死循环），必须收场。
        this.forceEmptyStreak += 1;
        log.push("WEB", p.message || "强制抓取未找到代码块", "warn");
        // DOM 抓码失败 → 先试「点网页复制 + 读剪贴板」兜底（每轮只试一次）
        if (!this.copyFallbackUsed && this.mode === "auto" && !this.captchaPending) {
          void this.tryCopyFallback();
        }
        if (this.forceEmptyStreak >= 3) {
          this.forceEmptyStreak = 0;
          this.webGenerating = false; // 别再被「仍在生成」挡住判废
          // D4：先判空转上限，超过 5 分钟直接停，不再无限切站重发
          if (this.guardNoProgress()) return;
          log.push("SYS", "连续 3 次强制抓取仍无代码：判定当前站点本轮无产出，切换备用站点", "warn");
          if (this.mode === "auto") void this.failoverSite("连续 3 次强制抓取无代码");
        }
        return;
      }
      if (p.stage === "engine-limited") {
        // 站点明说限流/额度用完（DeepSeek「使用额度已达上限，将于 … 恢复」等）：
        // 绝不回传纠正指令死等，直接按路由顺位切下一个站点并重发。
        this.noCodeHint = "";
        log.push("WEB", p.message || "当前网站限流，自动切换下一个站点", "warn");
        if (this.mode === "auto") void this.failoverSite(p.message || "");
        return;
      }
      if (p.stage === "reply-timeout") {
        // 45 秒内网页一点新内容都没有（不是「生成中抓不到」，那种情况会被 text-growth 续命）：
        // 回传纠正指令重试一轮，达到轮次上限才停，不在生成期间切站
        this.noCodeHint = (p as any).text ?? (p as any).message ?? "";
        log.push("WEB", p.message || "网页 45 秒无响应，未抓到代码", "err");
        if (this.mode === "auto" && this.phase === "waiting") void this.retryNoCode();
        return;
      }
      if (p.stage === "capture-aborted") {
        // 网页连续多次没吐出代码块：不再本地判定，直接把纠正指令回传网页
        this.noCodeHint = (p as any).text ?? (p as any).message ?? "";
        log.push("WEB", p.message || "多次未抓到代码块，回传纠正指令", "err");
        if (this.mode === "auto" && this.phase === "waiting") void this.retryNoCode();
        return;
      }
      if (p.stage === "session-drift") {
        // 用户中途切到另一条会话：旧轮次就地终止，不得抓新会话代码，也不自动重发。
        this.noCodeHint = "";
        this.webGenerating = false;
        this.copyFallbackBusy = false;
        this.copyFallbackParts = [];
        log.push("WEB", p.message || "网页会话已切换，本轮抓取已停止", "warn");
        this.status = "⚠ 网页会话已切换，本轮抓取已停止，请重新发起";
        if (this.mode === "auto") {
          this.stop("failed", "网页会话已切换，为避免混入其他对话代码，本轮已停止");
        }
        return;
      }
      if (p.stage === "rpa-abort") {
        // RPA 风控/非对话页熔断：立即停止自动重试，绝不死循环注入（防猝死）
        this.noCodeHint = "";
        log.push("WEB", p.message || "[RPA] 网页状态异常或被风控，请手动刷新或更换网页！", "err");
        this.status = "⚠ 网页状态异常或被风控，已停止自动重试。请手动刷新或更换网页";
        if (this.mode === "auto") {
          this.stop("failed", "网页状态异常或被风控，已停止自动重试。请手动刷新或更换网页后重新发起");
        }
        return;
      }
      if (p.stage === "capture-error") {
        log.push("WEB", p.message || "提取代码异常", "err");
        return;
      }
      if (p.stage === "first-token") {
        // 网页开始输出 = 消息已经被接受：直接判「已发送，正在生成」，不等网页自己的 sent 回调
        this.sentSeen = true;
        this.webGenerating = true;
        this.status = `第 ${this.round} 轮：网页已开始生成，等待抓码…`;
        if (this.sentAt > 0) {
          const ms = Date.now() - this.sentAt;
          log.push("WEB", `网页开始输出，首字延迟 ${ms}ms`);
          this.sentAt = 0;
          void this.recordStat("latency", ms);
        } else {
          log.push("WEB", p.message || "网页开始输出");
        }
        return;
      }
      // 拟人化节奏：注入后停顿 → 点击发送 → 再停顿，让用户看清过程并降低风控
      if (p.stage === "inject-pre") {
        log.push("WEB", p.message || "正在注入需求，准备发送...");
        // 文本已确认填进输入框（桥接成功注入后才会报 inject-pre 的前置状态）
        this.scheduleSendBackstop();
        return;
      }
      // 已确认填入：给用户一个明确反馈（此前该状态不落日志，看起来像「没填进去」）
      if (p.stage === "filled") {
        log.push("WEB", p.message || "已填入提示词，准备点击发送");
        return;
      }
      if (p.stage === "click-send") {
        log.push("WEB", p.message || "点击发送完成，等待 AI 响应...");
        return;
      }
      if (p.stage === "part-cooldown") {
        log.push("SYS", p.message || "休息 2 秒后发送下一段...");
        return;
      }
      if (p.stage === "parts-aborted") {
        // 分段发送中途失败：桥接已就地终止队列，这里必须同时停掉自动循环，
        // 否则会立刻判「网页无代码」再触发一条长纠错，形成失败风暴。
        this.partTotal = 0;
        log.push("WEB", p.message || "分段发送失败，已终止分段队列", "err");
        this.status = "分段发送已终止：网页输入框没清空，请手动点一次发送";
        this.pause();
        return;
      }
      if (p.stage === "sending-part") {
        const m = /第\s*(\d+)\s*\/\s*(\d+)\s*段/.exec(p.message ?? "");
        const i = m ? Number(m[1]) : 1;
        const n = m ? Number(m[2]) : 1;
        if (this.partTotal === 0) {
          this.partTotal = n;
          log.push("SYS", `检测到长文本，已分段发送 Part ${i}/${n}…`, "warn");
        } else {
          log.push("SYS", `已分段发送 Part ${i}/${n}…`, "warn");
        }
        this.status = `第 ${this.round} 轮：正在分段发送长文本（Part ${i}/${n}）…`;
        return;
      }
      if (p.stage === "file-attached") {
        log.push("SYS", `长文本已转为附件发送：${p.message || "webtoexe-prompt.txt"}`, "ok");
        this.status = `第 ${this.round} 轮：长文本已作为附件发送，等待网页读取…`;
        return;
      }
      if (p.stage === "upload-unavailable" || p.stage === "upload-failed") {
        log.push("SYS", p.message || "网页文件入口不可用，已改为分段发送", "warn");
        return;
      }
      if (p.stage === "generation-done") {
        this.partTotal = 0;
        log.push("SYS", p.message || "分段发送完毕，等待网页输出最终代码");
        this.status = `第 ${this.round} 轮：长文本已全部发送，等待网页输出…`;
        return;
      }
      if (p.stage === "sent") {
        if (p.seq) this.acceptSeq = p.seq; // 平台代发成功：同步桥接侧的提问序号
        this.sentSeen = true;
        this.sentAt = Date.now();
        this.webGenerating = false; // 已确认发送，生成标记交给后续 thinking 重新置位
        // 分段发送期间由 sending-part 统一反馈，避免每段重复刷「已发送」
        if (this.partTotal === 0) log.push("WEB", "已发送提示词，网页正在生成…");
      } else if (p.stage === "chat-entry") {
        // 桥接尝试点击「日常/新建对话」进入聊天界面：只记录，不判失败
        log.push("WEB", p.message || "尝试进入对话界面…", "warn");
      } else if (p.stage === "captcha-detected") {
        // 人工接管：网页已暂停自动操作，右侧浮层提示用户手动完成，平台不切站、不判失败
        this.captchaPending = true;
        log.push("WEB", p.message || "检测到网页安全验证，已暂停自动操作", "warn");
        useToastStore().push(
          "⚠️ 检测到安全验证：正在尝试 Scrapling 外部引擎接管，同时可手动完成验证。",
        );
        // 🕷️ 页面报 Cloudflare/安全验证 → 立即呼叫 Scrapling 外部引擎接管
        //（StealthyFetcher 可穿透 Cloudflare Turnstile；离线则静默，不影响手动验证）
        void this.scraplingTakeover();
        // 先尝试半自动滑块（识别不出会静默回落到上面的手动提示）
        void this.tryAutoSolveCaptcha();
      } else if (p.stage === "captcha-resolved") {
        this.captchaPending = false;
        log.push("WEB", p.message || "已确认完成验证，恢复自动发送", "ok");
        useToastStore().push("✅ 验证已完成，平台已恢复自动发送。");
      } else if (p.stage === "captcha-timeout") {
        this.captchaPending = false;
        log.push("WEB", p.message || "验证码等待超时", "warn");
      } else if (p.stage === "thinking") {
        // AI 正在思考/生成：消息已送达，绝不切走，耐心等待
        this.webGenerating = true;
        this.sentSeen = true;
        log.push("WEB", p.message || "网页正在生成回复…", "info");
      } else if (p.stage === "generating") {
        // AI 还在生成上一轮：安全锁等待，不注入新需求
        this.webGenerating = true;
        log.push("WEB", p.message || "网页仍在生成上一个任务，等待中…", "info");
      } else if (p.stage === "inject-retry") {
        // 注入后 500ms 复查为空：说明网页框架把文本抹掉了，桥接正在重塞
        log.push("WEB", p.message || "网页未接收注入文本，正在重试…", "warn");
      } else if (p.stage === "inject-realpaste") {
        // 重塞仍失败：桥接请求 OS 级真实粘贴兜底
        log.push("WEB", p.message || "网页忽略 JS 注入，正在改用系统级真实粘贴…", "warn");
      } else if (p.stage === "inject-failed") {
        // 重试后输入框依然为空：如实报错，绝不当成「已发送」（否则会白等超时再切站）
        this.lastWebStatus = "inject-failed";
        log.push("WEB", p.message || "注入失败：网页未接收文本", "err");
      } else if (p.stage === "bridge-missing") {
        // 站点导航后桥接脚本丢失：消息根本没送达网页，立刻报错并触发重新注入
        this.lastWebStatus = "bridge-missing";
        log.push("WEB", p.message || "网页桥接未注入，消息未送达网页", "err");
      } else if (p.stage === "input-missing" || p.stage === "send-failed") {
        // 假失败防线（21:38 真机）：网页回复区已经在出字（+138/+23 字），
        // 千问/豆包的输入框却没被清空，桥接误报 send-failed；旧逻辑立刻自愈刷新，
        // 把正在生成的回答整页打断，还重发一遍需求。生成中/刚有新增时一律不信这个信号。
        if (
          p.stage === "send-failed" &&
          (this.webGenerating ||
            this.sentSeen ||
            (this.lastTextGrowthAt > 0 && Date.now() - this.lastTextGrowthAt < 8000))
        ) {
          log.push("WEB", "网页仍在生成/刚有新内容，忽略发送失败信号，继续托管抓取", "warn");
          return;
        }
        this.lastWebStatus = p.stage; // 区分「找不到输入框」与「文本已注入但发不出」
        log.push("WEB", p.message || "网页输入框不可用", "err");
        if (this.mode === "auto") {
          // 路由顺延过程中：不触发 stop / 自愈 / API 兜底，统一交给循环里的熔断计数器处理，
          // 避免 stop("failed") 与循环 continue 互相打架造成状态混乱
          if (this.routing) {
            return;
          }
          // RPA 自愈：每站点每类一次；成功则原地恢复，失败/已试过走原有兜底
          const key = `${useWebchatStore().currentSite}:input`;
          if (!this.healTried[key]) {
            void this.tryHeal("input").then((healed) => {
              if (!healed) this.handleInputMissingFinal(p);
            });
            return;
          }
          this.handleInputMissingFinal(p);
        }
      }
    },

    /** 输入框失效的最终兜底：自愈未果后，API 兜底生成或判定失败 */
    handleInputMissingFinal(p: WebAiStatus) {
      const log = useLogStore();
      // 所有站点都失败且启用兜底：改用 API 直接生成
      if (this.apiFallbackEnabled && this.originalRequirement && !this.apiFallbackBusy) {
        const reason = p.message || "网页输入框不可用";
        void this.fallbackToApi(this.originalRequirement, reason).then((ok) => {
          if (!ok) this.stop("failed", `${reason}；API 兜底未成功，请人工接管`);
        });
        return;
      }
      this.stop("failed", p.message || "网页输入框不可用，请人工接管");
    },

    /**
     * 🧵 主脑缝合（Draft & Refine）：把网页抓取到的碎片化代码（含 markdown 标记、未做任何前端
     * 截断校验）交给后端 `refine_code` 缝合，补全截断/未闭合的标签与大括号后返回可编译代码。
     *
     * 后端 `orchestrator::code_needs_refine` 先做完整性体检：代码已完整 → refined=false 原码直通
     * （不浪费一次 API 调用）；确实截断才调模型缝合（refined=true）。
     * 这是「抓取 → 写盘 → 编译」链路的固定前置步骤：每次抓取都先体检/缝合再落盘。
     * 缝合通道失败（API 兜底未启用 / 网关未就绪 / 模型异常）时回退用原始抓取代码，绝不丢结果——
     * 宁可让编译器报错走原报错打回流程，也不让抓取成果付诸东流。
     * @returns 待落盘编译的代码；输入为空时原样返回空串（调用方据此跳过编译）
     */
    async refineCode(rawCode: string): Promise<string> {
      const log = useLogStore();
      const raw = String(rawCode ?? "").trim();
      if (!raw) return raw;
      // 结构已闭合：不送缝合，直接编译。缝合是「补全截断」的兜底，不是每轮的必经步骤；
      // 完整代码送进去只会在本地网关排队 90s，然后把本来就好的代码退回来。
      if (looksStructurallyClosed(raw)) {
        log.push("AGENT", "[主脑] 结构自检通过（括号/标签已闭合），跳过缝合直接编译", "ok");
        return raw;
      }
      // 失败降级：免费额度已用尽且用户未授权付费渠道时，平台不再发起缝合调用。
      // 缝合只会再撞一次 429、白等一轮；直接用原始代码进编译，把真实报错交给网页 AI。
      const usage = useUsageStore();
      usage.ensureDay();
      if (usage.exhausted && !usage.allowPaidChannels) {
        log.push(
          "AGENT",
          "[主脑] 免费额度已用尽且未授权付费渠道：跳过缝合，直接用原始代码编译（保留真实报错）",
          "warn",
        );
        this.status = "免费额度已用尽：跳过缝合，直接编译原始代码";
        return raw;
      }
      log.push("AGENT", "[主脑] 正在接管网页碎片代码，进行 API 极速缝合…", "warn");
      this.status = "主脑正在缝合网页碎片代码（补全截断/未闭合标签）…";
      try {
        // 真机 11-19 04:39 现场：缝合通道在「正在缝合…」处挂了 2 分钟没有任何下文
        // （后端 45s 网关超时后会降级免费池，免费池再挂就等于无限等）。前端必须有闸门：
        // 超时就回退原始抓取代码，让编译器报错走原打回流程，绝不把整个任务停在一条日志上。
        const r = await withTimeout(api.refineCode(raw), REFINE_TIMEOUT_MS, "缝合通道");
        if (r?.ok && r.code && r.code.trim()) {
          if (r.refined) {
            log.push(
              "AGENT",
              `[主脑] 代码缝合成功，已补全缺失标签（${(r.code.length / 1024).toFixed(1)} KB），正在编译…`,
              "ok",
            );
          } else {
            log.push(
              "AGENT",
              `[主脑] 完整性体检通过，代码无需缝合，直接编译（${(r.code.length / 1024).toFixed(1)} KB）`,
              "ok",
            );
          }
          return r.code;
        }
        log.push("AGENT", "[主脑] 缝合通道未返回可编译代码，已回退用原始抓取代码编译", "warn");
        return raw;
      } catch (e) {
        log.push("AGENT", `[主脑] 缝合通道异常（${errMsg(e)}），已回退用原始抓取代码编译`, "warn");
        return raw;
      }
    },

    async applyCode(code: string) {
      const log = useLogStore();
      const skills = useSkillsStore();
      // 代码已进入流水线：清空「等目录后补编译」的快照，避免重复消费
      this.pendingWebCode = "";
      // --- 路线零：环境硬拦截（不落盘、不编译） ---
      // 纯净环境没有 OpenGL/SDL/SFML 等第三方图形库：命中即打回网页要求 AI 重写
      const forbidden = detectForbiddenGraphics(code);
      if (forbidden) {
        await this.interceptForbiddenEnv(code, forbidden);
        return;
      }
      // 【真机 11-20 修复】原来这里每收到一版新代码就把打回计数归零，
      // 于是熔断阈值（旧为 2）永远达不到 —— 实测同一条需求里「第 1 次打回」刷了 11 次，
      // 「第 2 次」「第 3 次」一次都没出现，等于无限重试、永不收敛。
      // 现在只在「编译通过」(onBuildStage done 分支 5119 行) 与「新需求 begin」(2532 行) 处归零。
      // --- 路线一：超纲工程自动降维 ---
      // React/Vue/Vite 等前端工程化代码无法在本地编译，触发副脑重构为 CDN 单文件 HTML
      if (detectHyperComplexCode(code, skills.current)) {
        log.push(
          "AGENT",
          "⚠ 检测到 React/Vue/Vite 等超纲工程代码，自动触发 AI 降维重构（重写为 CDN 单文件 HTML）…",
          "warn",
        );
        this.status = "检测到超纲工程代码，正在降维重构为单文件 H5…";
        const flattened = await this.flattenCode(code);
        if (flattened) {
          log.push(
            "AGENT",
            `✅ 降维成功（${(flattened.length / 1024).toFixed(1)} KB），已切换到 H5 套壳打包`,
            "ok",
          );
          // 降维后强制走 H5 套壳：大屏/看板需求保持桌面 bigdata_dashboard（web_exe → .exe），
          // 只有移动端/通用 H5 才切 mobile_web。绝不把大屏降维后打成安卓 APK。
          const keepBoard =
            skills.current === "bigdata_dashboard" || skills.detected === "bigdata_dashboard";
          const h5Skill = keepBoard ? "bigdata_dashboard" : "mobile_web";
          if (skills.current !== h5Skill) {
            const err = await skills.select(h5Skill, false);
            if (err) {
              log.push("AGENT", `切换 H5 技能失败：${err}，尝试继续用原技能写入`, "warn");
            }
          }
          code = flattened;
        } else {
          log.push(
            "AGENT",
            "⚠ 降维重构失败，尝试继续用原代码写入（可能无法编译）",
            "warn",
          );
        }
      }
      // --- 以下为原有逻辑 ---
      const preview = usePreviewStore();
      const prev = preview.versions[preview.versions.length - 1]?.code;
      const msg = await useIngestStore().apply(code, `第 ${this.round} 轮`);
      traceEvent("patch", msg.startsWith("已写入") || msg.startsWith("已应用补丁"), msg.slice(0, 120), {
        round: this.round,
        bytes: code.length,
      });
      if (msg.startsWith("已写入") || msg.startsWith("已应用补丁")) {
        // Diff 模式下 preview.code 是打补丁后的完整源码，用它算改动量才准确
        const nowCode = usePreviewStore().code;
        if (prev && prev !== nowCode) {
          const d = diffSummary(prev, nowCode);
          useLogStore().push("AGENT", `本轮改动：+${d.added}/-${d.removed} 行（中栏可切换历史版本回看）`);
        }
        this.status = msg.startsWith("已应用补丁")
          ? `第 ${this.round} 轮：${msg.replace("，已开始构建", "")}，正在编译…`
          : `第 ${this.round} 轮：已写入源码，正在编译…`;
        // 本轮成果已落地：立刻收掉「等网页新内容」的抓取态。
        // 不收的话 RGA 会继续 20 秒一次空抓，凑满 3 次就判「当前站点无产出」→ 切站重发，
        // 把已经编译成功的这一轮当成失败（真机 23:07 计算器连切 2 个站点）。
        this.codeDeliveredAt = Date.now();
        this.autoStartedAt = Date.now(); // 本轮有产出：空转计时重新起算
        this.webGenerating = false;
        this.forceEmptyStreak = 0;
        this.noCodeRounds = 0;
        return;
      }
      // Diff 补丁未命中：先让 AI 修锚点重出一次补丁，
      // 连续 2 次仍不命中就降级为整份重写——实测第 3 次往往是同一种抄模板错误，
      // 再烧一轮（20 秒+）毫无收益，只会把会话上下文越搅越乱。
      if (msg.startsWith("补丁未能应用")) {
        this.patchFailures += 1;
        if (this.patchFailures < 2) {
          useLogStore().push(
            "AGENT",
            `⚠ 补丁未命中（第 ${this.patchFailures} 次），要求 AI 调整 SEARCH 锚点重出补丁`,
            "warn",
          );
          this.lastPatchFeedback = msg.replace(/^补丁未能应用[：:]?\s*/, "");
          this.taskHadFail = true;
          this.status = `补丁未命中（第 ${this.patchFailures} 次），正在要求 AI 重出补丁…`;
          await this.retryWith(msg);
          return;
        }
        useLogStore().push("AGENT", `⚠ ${msg} → 连续 2 次未命中，降级为全量重写`, "warn");
        this.patchFailures = 0;
        this.lastPatchFeedback = "";
        this.taskHadFail = true;
        this.status = "补丁未命中，正在要求网页改为输出完整代码…";
        await this.retryWith(
          "上次的 Diff 补丁连续 2 次未能在本地文件中找到对应的 SEARCH 片段（SEARCH 里混入了说明文字或原文抄错）。"
            + "请不要再输出任何 Diff/补丁，直接输出完整源码（一个完整代码块），不要写【错误分析】【修复方案】以外的多余段落。",
        );
        return;
      }
      // 补丁成功落地：清零连续计数
      if (msg.startsWith("已应用补丁")) {
        this.patchFailures = 0;
      }
      // 历史：Rust 侧大括号配平校验返回「截断」会让平台进入「等待网页继续输出」死等态，
      // 而网页早已静默不会再输出 → 永久卡死。现 Rust 已改为弱告警不阻断写入；
      // 此处保留兼容分支：若仍收到截断类消息，绝不进入 waiting 死等。
      // 真机 11-19 04:58：24.6 KB 大屏代码末尾缺 </html>，平台只提示「请重试」就停 —— 不自动补要就是装傻。
      if (msg.includes("截断")) {
        if (this.truncRepairCount < 2 && this.mode === "auto") {
          this.truncRepairCount += 1;
          this.resumeTail = code;
          useLogStore().push(
            "AGENT",
            `⛔ ${msg}（已生成 ${(code.length / 1024).toFixed(1)} KB，缺少结尾）`,
            "warn",
          );
          useLogStore().push(
            "AGENT",
            `[主脑] 自动补要剩余代码（第 ${this.truncRepairCount}/2 次），不用你手动重发`,
            "warn",
          );
          this.status = `代码被截断，正在自动让网页补完剩余部分（${this.truncRepairCount}/2）…`;
          await this.sendRepair(
            "上一次输出在末尾被截断了（" +
              msg +
              "）。请【直接从截断处继续输出剩余代码】，不要重复已输出的内容，不要从头重来，不要加任何解释文字，只输出剩余部分。",
          );
          return;
        }
        useLogStore().push(
          "AGENT",
          `${msg}（自动补要 ${this.truncRepairCount} 次仍未拿到完整代码，可点「手动确认抓取完毕」或重新发送需求）`,
          "warn",
        );
        this.status = "代码疑似截断：已停止自动等待，请手动确认或重新发送需求";
        return;
      }
      // 落盘被后端安检机拒绝（Linux 专有库 / 编码乱码 / 未产生源码）：
      // 绝不直接判负，立刻把后端的原始原因反馈网页 AI 要求重写
      if (isRewriteWorthyWriteError(msg)) {
        await this.onWriteRejected(code, msg);
        return;
      }
      useLogStore().push("SYS", `写入失败：${msg}`, "err");
      this.stop("failed", `自动托管已停止：${msg}`);
    },

    /**
     * 用户手动纠正语言（防呆安全网下拉）：更新需求理解卡 → 切对应技能 →
     * 重置编译流水线重新编译。绝不重新生成代码（代码已在预览区），只重编译。
     */
    async recompileWithLanguage(language: CodeLanguage): Promise<void> {
      const log = useLogStore();
      const skills = useSkillsStore();
      const req = useRequirementStore();
      const preview = usePreviewStore();
      const code = preview.code || "";
      // 1. 更新需求理解卡（语言 / 交付形态 / 依赖清单 / 三态）
      req.applyLanguage(language);
      // 2. 切对应技能（决定 write_code 落盘目标与编译流水线）
      const skillFor: Record<CodeLanguage, string> = {
        cpp: "cpp_console",
        html: "mobile_web",
        python: "python",
      };
      const want = skillFor[language] ?? "cpp_console";
      if (skills.current !== want) {
        const err = await skills.select(want, false);
        if (err) log.push("AGENT", `切换技能失败：${err}`, "warn");
      }
      // 3. 无代码可重编译：只更新意图卡，提示用户
      if (!code.trim()) {
        log.push("AGENT", `已按「${language}」更新意图，暂无代码可重新编译`, "info");
        return;
      }
      // 4. 重置编译流水线并重新编译（复用 applyCode 的写盘 + 编译闭环）
      log.push("AGENT", `意图已纠正为「${language}」，正在重置流水线重新编译…`, "warn");
      this.phase = "compiling";
      this.taskHadFail = false;
      await this.applyCode(code);
    },

    /** 环境扫描：返回命中的第三方图形库名（合规返回 null），供手动保存前预检 */
    scanForbiddenEnv(code: string): string | null {
      return detectForbiddenGraphics(code);
    },

    /**
     * 统一「打回网页要求重写」通道：熔断 / 防抖 / 安全注入 / 超时兜底。
     * force=true 表示用户手动点了「强制请求 AI 重写」：清空熔断计数，重新给网页 AI 机会。
     * 返回 true 表示本次代码已被拦截（调用方应立即 return）。
     */
    async rejectToWeb(prompt: string, label: string, force = false): Promise<boolean> {
      const log = useLogStore();
      if (force) {
        this.envRejectCount = 0;
        this.envRejectBlocked = false;
      } else if (this.envRejectCount >= 3) {
        // 熔断保护：已连续 3 次打回仍不合规。阈值取 3 而非 2 —— 一轮里常见
        // 「语法 → 结构 → 消息循环」多种错依次出现，给够容错；但绝不允许无限刷
        // （旧阈值 2 因为计数被 applyCode 误清零，真机上从未生效过）。
        if (!this.envRejectBlocked) {
          this.envRejectBlocked = true;
          const msg = `❌ 已连续 ${this.envRejectCount} 次打回仍未产出合规代码，本轮已中止：请手动改写需求或更换模型。`;
          log.push("AGENT", msg, "err");
          useToastStore().push(msg, 8000);
          this.autoRunArmed = false; // 熔断=本轮彻底结束，禁止抓到页面残留代码后又自动复活
          this.stop("failed", msg);
          // 熔断属于「本轮彻底结束」：物理停掉网页侧抓取，别让日志判中止后 RPA 还在跑
          void this.stopWebCapture();
        }
        return true;
      }
      // 防抖：上一条打回指令还在发送/等待中，不重复轰炸网页输入框
      if (this.envRejectBusy) {
        log.push("AGENT", "⚠ 上一条纠错指令仍在发送/等待中，本次违规代码已跳过重复打回", "warn");
        return true;
      }
      this.status = `已拦截（${label}），正在打回网页要求 AI 重写…`;
      this.phase = "waiting";
      this.acceptSeq = 0; // 打回后网页重新生成，放开 seq 校验
      this.envRejectBusy = true;
      this.lastRejectPrompt = prompt;
      if (force) this.rejectBlockedRetry = 0;
      try {
        const r = await api.execWebviewScript(
          `window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.sendCorrection && window.__WTE_BRIDGE__.sendCorrection(${JSON.stringify(prompt)});`,
        );
        if (!r.ok) throw new Error(r.error || "网页未挂载或脚本注入失败");
      } catch (e) {
        this.envRejectBusy = false;
        log.push("AGENT", `⚠ 自动打回失败：${errMsg(e)}，已暂停托管，请手动发送纠错指令`, "warn");
        this.pause();
        return true;
      }
      // 安全注入已一分为二：真实结果由桥接的 web-ai-reject 事件回传（sent / blocked）。
      // 这里只做 8 秒无回音的兜底，避免桥接异常时 envRejectBusy 永久卡死。
      this.envRejectTimer = setTimeout(() => {
        if (!this.envRejectBusy) return;
        this.envRejectBusy = false;
        this.envRejectTimer = null;
        log.push("AGENT", "⚠ 打回指令发送超时（8 秒无回音），请手动检查网页输入框", "warn");
      }, 8000);
      return true;
    },

    /**
     * 命中第三方图形库：不落盘、不编译，构造环境约束提示词打回网页要求 AI 重写。
     * 熔断：连续打回 2 次仍违规 → 停止自动循环并提示换模型 / 改用 Win32 API。
     */
    async interceptForbiddenEnv(code: string, lib: string): Promise<boolean> {
      const log = useLogStore();
      log.push(
        "AGENT",
        "❌ 检测到不兼容的第三方图形库，已拦截！准备打回网页要求 AI 重写。",
        "err",
      );
      log.push("AGENT", `命中特征：${lib}（纯净环境不提供该库）`, "warn");
      const prompt = [
        `【编译失败】你刚才生成的代码包含了当前纯净环境不支持的第三方库（${lib}，如 OpenGL/GLUT）。`,
        "请立刻重构代码！强制要求：",
        "① 绝对禁止使用任何第三方库（禁止 GL/glut.h、SDL、SFML、GLFW、DirectX SDK 等）；",
        "② 只能使用 C++ 标准库，或 Windows 原生 Win32 API（windows.h / gdi32 / user32）；",
        "③ 控制台程序请用 ASCII 字符画实现画面；带界面请用 Win32 GDI 绘制窗口与图形；",
        "④ 不要解释、不要省略，请重新输出完整的代码块（单文件可编译）。",
      ].join("\n");
      return this.rejectToWeb(prompt, `第三方图形库 ${lib}`);
    },

    /**
     * write_code 落盘安检拦截（Linux 专有库 / 编码乱码 / 未产生源码）：
     * 不直接判负，立刻把后端给出的原因反馈网页 AI 要求重写。
     */
    async onWriteRejected(code: string, msg: string): Promise<void> {
      const log = useLogStore();
      log.push("AGENT", `❌ 写入被就地拦截：${msg}`, "err");
      // 语言错配：抓到的代码与本轮技能语言不一致（如 C++ 技能抓到上一轮残留的 HTML）。
      // 打回语必须点名「你输出的是 HTML、应落盘 src/main.cpp」，否则网页 AI 每轮只会重复同一错误。
      // 兼容后端两种文案：「技能要求 cpp，但…」与「技能要求 cpp（入口 src/main.cpp），但…」
      const mismatch = /语言错配：本轮技能要求 (\w+)(?:（[^）]*）)?，但抓到的代码内容是 (\w+)/.exec(msg);
      if (mismatch) {
        const expected = mismatch[1];
        const detected = mismatch[2];
        const nameOf = (lang: string) =>
          lang === "cpp" ? "C++" : lang === "python" ? "Python" : lang === "html" ? "HTML" : lang;
        const fence = expected === "python" ? "python" : expected === "html" ? "html" : "cpp";
        const entry = expected === "python" ? "src/main.py" : expected === "html" ? "src/index.html" : "src/main.cpp";
        const bodyRule =
          expected === "cpp"
            ? "必须包含 #include <iostream> 或 <windows.h> 以及 int main()，每个函数的 { } 都必须闭合。"
            : expected === "python"
              ? '必须包含完整的 import 与 def / if __name__ == "__main__" 入口。'
              : "必须从 <!DOCTYPE html> 开始、到 </html> 结束，样式与脚本全部内联。";
        await this.rejectToWeb(
          [
            `【落盘语言错配】你本轮输出的是 ${nameOf(detected)} 代码，不是本项目要求的 ${nameOf(expected)}。`,
            `平台已拒绝写入 src/（不会把 ${nameOf(detected)} 存成 ${entry}），所以编译门禁不可能通过。`,
            `请立刻只输出一个完整的 \`\`\`${fence} 代码块：${bodyRule}`,
            "不要输出解释，不要沿用历史对话里的旧项目代码。",
          ].join("\n"),
          `落盘语言错配（${nameOf(detected)} → ${nameOf(expected)}）`,
        );
        return;
      }
      const header = msg.match(/<([^<>]+\.h)>/)?.[1];
      const isLinux = /Linux\/macOS|Linux 专有|unistd|pthread|POSIX|sys\/|专有库/i.test(msg);
      const prompt = isLinux
        ? `【编译失败】你生成的代码使用了 ${header ? `<${header}>` : "Linux 专有头文件"}，当前为 Windows 环境，禁止使用 Linux 专有库。请立刻用纯 C++ 标准库和 Win32 API 重写。`
        : `【编译失败】${msg}\n当前为 Windows 环境，请立刻修正上述问题，并用纯 C++ 标准库 / Win32 API 重新输出完整代码块。`;
      await this.rejectToWeb(prompt, isLinux ? `Linux 专有库 ${header ?? ""}` : "代码写入安检");
    },

    /** CodePreview「🔄 强制请求 AI 重写」：用当前报错构造 Prompt 发给网页并恢复自动循环 */
    async forceRewrite(reason: string): Promise<void> {
      const detail = reason.trim() || "代码无法通过本地编译";
      useLogStore().push("AGENT", "🔄 用户请求强制重写：正在把当前报错反馈给网页 AI…", "warn");
      await this.rejectToWeb(
        `【编译失败】${detail}\n请在 Windows 环境下用纯 C++ 标准库或 Win32 API 重写，禁止 Linux 专有库与第三方图形库；重新输出完整的代码块。`,
        "手动强制重写",
        true,
      );
    },

    /** 桥接回传的打回结果（sent / blocked）→ 推进状态机与连续违规计数 */
    async onRejectEvent(p: WebAiReject) {
      const log = useLogStore();
      if (this.envRejectTimer) {
        clearTimeout(this.envRejectTimer);
        this.envRejectTimer = null;
      }
      if (p.status === "sent") {
        this.envRejectBusy = false;
        this.envRejectCount += 1;
        this.rejectBlockedRetry = 0;
        // 打回成功：回到托管态，等 AI 重新生成合规代码后自动编译
        this.mode = "auto";
        this.autoRunArmed = true;
        this.phase = "waiting";
        this.sentSeen = false;
        this.webGenerating = true;
        this.status = "已将环境约束反馈给网页 AI，等待其重新生成…";
        log.push(
          "AGENT",
          `已将环境约束反馈给网页 AI，等待其重新生成...（第 ${this.envRejectCount} 次打回）`,
          "ok",
        );
        return;
      }
      // blocked：网页输入框里有用户未发送（或上一轮残留）的内容，桥接拒绝覆盖注入。
      // 真机 11-20 00:42：第 2 次打回就卡在这里并直接暂停托管 → 两轮修复率归零。
      // 自愈：先清空网页输入框，再把同一条纠错指令重发一次，最多 2 次；仍失败才交人工。
      this.envRejectBusy = false;
      if (this.lastRejectPrompt && this.rejectBlockedRetry < 2) {
        this.rejectBlockedRetry += 1;
        log.push(
          "AGENT",
          `⚠ 网页输入框有残留内容，已自动清空并重发纠错指令（第 ${this.rejectBlockedRetry}/2 次）`,
          "warn",
        );
        try {
          await api.clearWebInput();
        } catch {
          /* 清空失败不阻断，继续尝试注入（桥接会再次回报 blocked） */
        }
        await new Promise((r) => setTimeout(r, 800));
        this.envRejectBusy = true;
        this.status = "已清空网页输入框，正在重新发送纠错指令…";
        try {
          const r = await api.execWebviewScript(
            `window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__.sendCorrection && window.__WTE_BRIDGE__.sendCorrection(${JSON.stringify(
              this.lastRejectPrompt,
            )});`,
          );
          if (!r.ok) throw new Error(r.error || "网页未挂载或脚本注入失败");
          this.envRejectTimer = setTimeout(() => {
            if (!this.envRejectBusy) return;
            this.envRejectBusy = false;
            this.envRejectTimer = null;
            log.push("AGENT", "⚠ 清空重发后 8 秒无回音，请手动检查网页输入框", "warn");
          }, 8000);
          return;
        } catch (e) {
          this.envRejectBusy = false;
          log.push("AGENT", `⚠ 清空重发失败：${errMsg(e)}`, "warn");
        }
      }
      log.push(
        "AGENT",
        "[WARN] 检测到违规代码，但网页输入框有内容，请在发送后自动重试或手动发送纠错指令。",
        "warn",
      );
      this.status = "违规代码已拦截：网页输入框有内容，未自动打回";
      this.pause();
    },

    /**
     * V6.3 网页 RPA 回复流标记拦截：主脑完整回复里若带吞噬标记
     * `{"action":"auto_install_exe","keyword":"xx"}`，交给 autoScavenge 全局 store 接管：
     * 隐藏标记原文 + 弹全局确认气泡；用户允许后由 store 跑搜索+封装编排。
     * 聊天层（chat.ts）渲染前也会再 strip 一次，保证标记文本绝不显示给用户。
     */
    onWebReply(p: { text: string }) {
      // 专业模式下平台不与用户交互：吞噬标记只由聊天层（chat.ts）strip 展示，
      // 不触发全局确认气泡；开发者模式才交给 autoScavenge 接管（确认 → 搜索 → 封装）。
      if (useDevmodeStore().enabled) {
        useAutoScavengeStore().scanWebReply(p.text);
      }
    },

    onBuildStage(stage: BuildStage) {
      if (this.mode !== "auto" || this.phase !== "compiling") return;
      const build = useBuildStore();
      if (build.startError) return; // 受理失败由 applyCode 统一处理
      // 🔧 V8.5 trace：编译阶段切换 → 面板显示
      if (stage === "compiling") {
        traceEvent("build", true, `编译中（${stage}）…`);
      }
      if (stage === "done") {
        const out = build.done?.outputPath;
        if (!out) {
          // 【V8.2.2 竞态修复】stage=done 事件可能早于 buildDone 事件到达，
          // 此时 tab.done 还是 null，outputPath 当然读不到。旧代码直接判失败，
          // 于是「产物明明躺在 dist/ 里」却被报成「编译成功但未找到产物」
          // （2026-11-18 实测：贪吃蛇小游戏.exe 853KB 已生成，底栏却显示未找到）。
          // 修法：短暂轮询等 buildDone 补位，拿到再重入成功分支，1 秒还拿不到才判失败。
          void (async () => {
            for (let i = 0; i < 10; i++) {
              await new Promise((r) => setTimeout(r, 100));
              const late = useBuildStore().done?.outputPath;
              if (late) {
                this.onBuildStage("done");
                return;
              }
            }
            this.stop("failed", "编译成功但未找到产物");
          })();
          return;
        }
        // 编译通过：重置连续失败计数与报错签名（熔断状态归零）
        this.compileFailCount = 0;
        this.lastErrorSignature = "";
        this.envRejectCount = 0;
        this.envRejectBlocked = false;
        // 🔧 V8.5 trace：编译成功 → 面板显示绿色勾
        traceEvent("build", true, `编译成功 → ${out.split(/[\\/]/).pop() ?? out}`);
        // 检查点使命完成（M1-D）：编译通过的现场不需要回滚，清掉快照释放磁盘
        const projectRoot = useProjectStore().root;
        if (projectRoot) {
          api.clearSnapshots(projectRoot).catch(() => {
            /* 快照清理失败不影响主流程，残留目录会在下轮写入时被 prune */
          });
        }
        // 记忆管理 Agent（场景 A）：编译成功 → 把项目内已部署的库沉淀为环境经验，
        // 下次启动即使换会话也能想起「这个库装在哪」。
        void useMemoryStore().captureEnv(projectRoot);
        // 专家救场成功补一条高亮日志
        if (this.modelId === "api-expert") {
          useLogStore().push("AGENT", "✅ 专家介入成功，编译通过！", "ok");
        }
        // 验证阶段钩子（见 proceedAfterBuild）：先跑 verify 类型插件，通过后再决定
        // 走 APK 免探针 / 桌面探针测试。验证失败在 runVerifyHooks 内喂回下一轮修复。
        void this.proceedAfterBuild(out);
        return;
      }
      if (stage === "failed" || stage === "canceled") {
        // 🔧 V8.5 trace：编译失败 → 面板显示红色叉
        traceEvent("build", false, `编译失败（${stage}）`);
        // 环境缺失（Qt / OpenCV / FFmpeg / 安卓壳模板 未配置）：不是代码问题，不回传 AI，直接暂停托管等用户配置
        const code = build.done?.code;
        if (code === "MISSING_QT_ENV" || code === "MISSING_EXT_ENV" || code === "MISSING_ANDROID_ENV") {
          const what =
            code === "MISSING_QT_ENV" ? "Qt" : code === "MISSING_EXT_ENV" ? "OpenCV / FFmpeg" : "安卓壳模板";
          // 需求理解卡同步标红：让用户一眼看到是哪项能力没配置、去哪里配
          useRequirementStore().markEnvMissing(code);
          useLogStore().push("SYS", `${what} 环境未配置：已暂停自动托管，请在弹窗中配置后重试`, "warn");
          this.pause();
          return;
        }
        void this.onBuildFailure(stage);
      }
    },

    /**
     * G21 验收清单（零 token、确定性）：
     * 按本轮需求生成 3~6 条可核对项，用最终源码 + 构建/探针结果逐条判定并落日志。
     * 只做证据展示：任何异常都不影响构建成功收尾，绝不因此二次打回 AI。
     */
    logAcceptance() {
      try {
        const req = useRequirementStore();
        const goal =
          (req.spec?.goal || "").trim() ||
          req.recentDialogue[req.recentDialogue.length - 1] ||
          "";
        if (!goal.trim()) return;
        const language = useSkillsStore().language;
        const items = buildAcceptance(goal, { language });
        const report = checkAcceptance(items, {
          code: usePreviewStore().code || "",
          language,
          buildOk: true,
          // APK 无法在 Windows 上运行探针 → 该项跳过；其余产物已在 proceedAfterBuild 探活通过
          probeOk: useBuildStore().currentType === "html_apk" ? undefined : true,
        });
        useLogStore().push("AGENT", `📋 ${report.summary}`, report.ok ? "ok" : "warn");
        for (const r of report.results) {
          if (r.status === "failed") {
            useLogStore().push("AGENT", `✗ 验收未通过 · ${r.item.label}：${r.evidence}`, "warn");
          }
        }
      } catch {
        /* 验收清单是附加证据，异常时静默跳过 */
      }
    },

    /** 编译通过后的继续流程：先跑验证阶段钩子，通过后按产物类型走免探针/探针测试。
     *  验证失败（runVerifyHooks 返回 false）时已喂回下一轮修复，直接返回。 */
    async proceedAfterBuild(out: string) {
      if (!(await this.runVerifyHooks(out))) return;
      // APK 产物无法在 Windows 上运行探针/逻辑测试：打包成功即判定成功，跳过运行探针。
      // 只有明确是 html_apk（安卓 APK）才跳过；桌面 Web 套壳（web_exe → .exe，如数据大屏）
      // 必须走探针正常拉起窗口（web_exe 构建在 Rust 端已置 gui=true，超时视为正常）。
      if (useBuildStore().currentType === "html_apk") {
        useLogStore().push(
          "BUILD",
          "APK 产物已就绪，跳过运行探针（安卓包无法在 Windows 上直接运行）",
          "ok",
        );
        this.finishSuccess(out, "APK 产物已就绪，可在产物中心一键安装到手机");
        return;
      }
      this.phase = "testing";
      const probeMs = useSkillsStore().language === "python" ? 12000 : PROBE_MS;
      this.status = `第 ${this.round} 轮：编译通过，正在运行测试…`;
      useLogStore().push("AGENT", `编译通过，开始运行测试（${Math.round(probeMs / 1000)} 秒超时）…`);
      void this.probeAndFinish(out, probeMs);
    },

    /** 验证阶段钩子（接线，不含具体验证逻辑）：构建成功后检查 verify 类型插件，
     *  经 call_plugin_method（pluginStore.callPlugin）传入产物路径调用其 verify 方法。
     *  - 无启用 verify 插件 → 放行（true）；
     *  - 全部通过 → 放行（true），并清零 verifyFailCount；
     *  - 任一失败 → 把插件返回的错误喂回下一轮修复 Prompt（onBuildFailure），返回 false；
     *  - 连续失败 ≥ MAX_VERIFY_RETRIES → 终止自动验证（停止烧 token），报「验证多次未通过」。
     *  具体判定与超时/预算由 runVerifyPlugins（verifyHooks.ts）实现，契约 §2.5。 */
    async runVerifyHooks(out: string): Promise<boolean> {
      const plugin = usePluginStore();
      const enabledCount = plugin.verifiers.filter((p) => p.enabled).length;
      if (enabledCount === 0) return true;
      // 熔断：连续 verify 失败已达上限 → 不再喂回修复烧 token，直接终止
      if (this.verifyFailCount >= MAX_VERIFY_RETRIES) {
        useLogStore().push(
          "AGENT",
          `验证插件连续 ${this.verifyFailCount} 次未通过（上限 ${MAX_VERIFY_RETRIES}），停止自动验证`,
          "err",
        );
        // 平台验证办不了 → 尝试自动接管到开发者模式（更强的工具链 / 桌面探针）。
        if (await this.autoTakeoverToDev(`产物验证连续 ${this.verifyFailCount} 次未通过，自动接管到开发者模式`)) {
          return false;
        }
        this.stop("failed", `产物验证多次未通过（${this.verifyFailCount} 次），请人工介入`);
        return false;
      }
      this.phase = "testing";
      this.status = `第 ${this.round} 轮：编译通过，正在执行验证插件…`;
      useLogStore().push(
        "AGENT",
        `检测到 ${enabledCount} 个验证插件，执行构建后验证（产物：${out}）…`,
      );
      const ok = await runVerifyPlugins(out, {
        verifiers: plugin.verifiers,
        callPlugin: (p) => plugin.callPlugin(p),
        currentType: useBuildStore().currentType,
        onFail: (msg) => {
          this.verifyFailCount += 1;
          void this.onBuildFailure("failed", msg);
          return false;
        },
        log: (msg, level) => useLogStore().push("AGENT", msg, level),
      });
      if (ok) this.verifyFailCount = 0;
      return ok;
    },

    /** 运行探针 → 通过后跑逻辑测试（探针 2.0）；任何一步不通过都回传网页 */
    async probeAndFinish(out: string, probeMs = PROBE_MS) {
      const round = this.round;
      // GUI 程序（cpp_gui 技能 / 儿童模式）本来就没有控制台输出，必须把 gui 标志传给探针，
      // 否则窗口程序会被误判为「死循环/卡死」陷入无限回传修复
      const report = await useRuntimeStore().probe(
        out,
        probeMs,
        undefined,
        useBuildStore().done?.gui === true,
        // H5 套壳 exe 是启动器：唤起浏览器后自身立刻退出，不能算「异常秒退」。
        // 直读快速通道（sourceHtmlPath）本轮技能语言仍是 cpp，光看 language 会漏判。
        useSkillsStore().language === "html" || !!useBuildStore().lastSourceHtml,
      );
      // 期间用户可能已接管或发送了新需求，旧结果不能覆盖新状态
      if (this.mode !== "auto" || this.phase !== "testing" || this.round !== round) return;

      if (!report.ok) {
        // 乱码兜底：探针连续 3 次判定乱码（已回传重试 2 轮）仍修不好 → 不再死循环，
        // 直接跳过乱码检测按通过处理，把责任交还用户看日志。
        if (report.reason.includes("PROBE_GARBLED")) {
          this.garbledRounds += 1;
          if (this.garbledRounds >= 3) {
            useLogStore().push(
              "SYS",
              "⚠️ 运行输出包含乱码，建议让 AI 全部改用英文输出。",
              "warn",
            );
            useLogStore().push(
              "BUILD",
              "⚠️ 乱码已连续出现 3 次，跳过乱码检测，按通过处理（请查看上方运行日志）",
              "warn",
            );
            this.finishSuccess(out, "运行输出包含乱码，已跳过乱码检测（请查看运行日志）");
            return;
          }
        } else {
          this.garbledRounds = 0;
        }
        void this.recordStat("probe_fail");
        this.taskHadFail = true;
        useLogStore().push("BUILD", `❌ 运行测试未通过：${report.reason}`, "err");
        if (await this.trySelfRepairOnAcceptance(report.reason)) return;
        await this.retryWith(report.reason);
        return;
      }
      this.garbledRounds = 0; // 探针通过，乱码计数清零

      // 探针 2.0：程序能跑还不够，再让它算对
      const logic = await this.runLogicTests(out);
      if (this.mode !== "auto" || this.phase !== "testing" || this.round !== round) return;

      if (logic === "pass" || logic === "skip") {
        // UI 自动点击验收：编译/探针只是「进程活着」，这里再确认「窗口出现 + 点主流程控件 + 界面变化」。
        // 仅 GUI / HTML 产物执行；非完全访问权限下只读跳过，避免每点一下弹确认框。
        const language = useSkillsStore().language;
        const titleHint =
          language === "html"
            ? /<title[^>]*>([^<]{1,60})<\/title>/i.exec(usePreviewStore().code || "")?.[1]?.trim() || ""
            : "";
        // HTML 优先走本地浏览器探针：需要产物 HTML 的磁盘路径（真实 DOM 点击）
        let htmlPath = "";
        if (language === "html") {
          const root = useProjectStore().root;
          if (root) {
            try {
              const bundle = await api.readProjectSources(root);
              const files = bundle.files.filter((f) => /\.html?$/i.test(f.path));
              const hit = files.find((f) => /index|main|game/i.test(f.path)) ?? files[0];
              if (hit) {
                htmlPath = /^(?:[A-Za-z]:[\\/]|\/)/.test(hit.path)
                  ? hit.path
                  : `${root.replace(/[\\/]+$/, "")}/${hit.path.replace(/^[\\/]+/, "")}`;
              }
            } catch {
              /* 读不到源码就退回桌面 UIA 路径 */
            }
          }
        }
        const ui = await runUiAcceptance({
          out,
          language,
          gui: useBuildStore().done?.gui === true,
          requirement: this.originalRequirement,
          titleHint,
          htmlPath,
        });
        if (this.mode !== "auto" || this.phase !== "testing" || this.round !== round) return;
        if (ui.ran && !ui.ok) {
          void this.recordStat("probe_fail");
          this.taskHadFail = true;
          useLogStore().push("BUILD", `❌ UI 验收未通过：${ui.reason}`, "err");
          useLogStore().push("AGENT", `UI 验收步骤：${ui.steps.join(" → ")}`, "warn");
          if (await this.trySelfRepairOnAcceptance(ui.reason)) return;
          await this.retryWith(ui.reason);
          return;
        }
        if (ui.ran) {
          useLogStore().push(
            "AGENT",
            `🖱 UI 验收：${ui.reason}${ui.steps.length ? `（${ui.steps.join(" → ")}）` : ""}`,
            "ok",
          );
        }
        void this.recordStat(this.taskHadFail ? "fixed" : "success");
        this.finishSuccess(out, logic === "pass" ? "运行正常，测试用例全部通过" : report.reason);
        return;
      }

      void this.recordStat("probe_fail");
      this.taskHadFail = true;
      useLogStore().push("BUILD", "❌ 逻辑测试未通过，已把输入/期望/实际回传网页", "err");
      if (await this.trySelfRepairOnAcceptance(logic)) return;
      await this.retryWith(logic);
    },

    /** 探针 2.0：副大脑生成测试用例 → 逐条喂 stdin 比对 stdout。
     *  返回 "pass"（全通过）/ "skip"（未启用或没有可用用例）/ 失败时直接返回回传 Prompt。 */
    async runLogicTests(out: string): Promise<"pass" | "skip" | string> {
      const project = useProjectStore();
      if (!project.root) return "skip";
      // GUI 窗口程序没有 stdin/stdout 交互，文本用例测试不适用（儿童模式全是 GUI 程序）
      if (useBuildStore().done?.gui) return "skip";
      const language = useSkillsStore().language;
      const gen = await api
        .generateTestCases(project.root, language)
        .catch(() => null);
      if (this.mode !== "auto" || this.phase !== "testing") return "skip";
      if (!gen || gen.cases.length === 0) {
        useLogStore().push("TEST", `跳过逻辑测试：${gen?.note || "未生成用例"}`, "warn");
        return "skip";
      }
      useLogStore().push("TEST", `副大脑生成 ${gen.cases.length} 条测试用例，正在逐条执行…`);
      const suite = await api.runTestCases(out, gen.cases, 8000).catch((e) => {
        useLogStore().push("TEST", `测试执行失败：${errMsg(e)}`, "warn");
        return null;
      });
      if (this.mode !== "auto" || this.phase !== "testing") return "skip";
      if (!suite || suite.total === 0) return "skip";
      useLogStore().push(
        "TEST",
        `测试结果：${suite.passed}/${suite.total} 通过${suite.failed ? `，${suite.failed} 条失败` : ""}`,
        suite.failed ? "err" : "ok",
      );
      if (suite.failed === 0) return "pass";

      const failed = suite.cases.filter((c) => !c.passed).slice(0, 3);
      const detail = failed
        .map((c) =>
          [
            `输入：\n${c.input.trim() || "(无输入)"}`,
            `期望输出：${c.expectedOutput}`,
            `实际输出：${c.actualOutput.trim() || "(无输出)"}${c.timedOut ? "\n（程序超时未退出）" : ""}`,
          ].join("\n"),
        )
        .join("\n\n");
      return `程序虽然能运行，但测试用例未通过。\n\n${detail}\n\n请排查逻辑错误。`;
    },

    finishSuccess(out: string, note = "") {
      useLogStore().push("BUILD", `✅ 构建成功${note ? "：" + note : ""} → ${out}`, "ok");
      // 计划收尾：编译 + 验收全部通过，任务计划整体标记完成
      useTaskPlannerStore().completeAll();
      // G21 验收清单：成功收尾时按本轮需求逐条核对，把「编译通过」翻译成可确认的验收结论
      this.logAcceptance();
      // 记忆管理 Agent（场景 C）+ Self-Improving 级别一 · 策略自进化：
      // 本任务曾失败、最终修复成功 → 沉淀「报错 → 解决方案」。
      // 若本次闭环经由工具循环修复（selfEvoCtx，即「编译失败 → 工具改码 → 编译成功」
      // 完整达成），用后台 API 总结三要素（用户需求 / 报错 / 最终改法）写入 FixMemory，
      // 静默 fire-and-forget，绝不占用前台；否则回退既有硬编码文案兜底。
      if (this.selfEvoCtx) {
        const ctx = this.selfEvoCtx;
        this.selfEvoCtx = null;
        this.lastFailDetail = ""; // 交给自进化总结，避免与硬编码兜底重复写库
        void this.selfReflect(ctx);
        // 自进化评估：应用自进化修复的任务最终成功 → 记一胜 + 当前累计成功率
        const evo = useEvoMetricsStore();
        evo.noteWin();
        useLogStore().push(
          "AGENT",
          `🧪 自进化评估：修复成功率 ${evo.repairSuccessRate}%（${evo.stats.wins}/${evo.repairTotal} 胜），FixMemory 累计沉淀 ${evo.stats.fixWrites} 条`,
          "info",
        );
      } else if (this.lastFailDetail) {
        const firstErr =
          this.lastFailDetail
            .split("\n")
            .map((l) => l.trim())
            .find((l) => /error|undefined reference|fatal|no such file/i.test(l)) ??
          this.lastFailDetail.split("\n")[0] ??
          this.lastFailDetail;
        void useMemoryStore().rememberFix(
          firstErr,
          `按平台回传的完整编译报错修复成功：要求 AI 先【错误分析】再【修复方案】后重写完整源码（第 ${this.round} 轮通过）。`,
        );
        this.lastFailDetail = "";
      }
      // Self-Improving 级别四 · 演进①：组合技能自动触发。
      // 开关开启（默认开）且本轮工具闭环成功产出步骤 → 静默把成功步骤自动打包成
      // 可复用组合技能插件（fire-and-forget，绝不阻塞成功收尾，绝不占用前台）。
      if (useDevmodeStore().autoComboSkill && this.lastComboSteps.length > 0) {
        void this.autoAssembleCombo();
      }
      this.stop("success", `✅ 完成：${out}`);
      // 工作区记忆：记录「构建成功」状态到最近项目
      const file = out.split(/[\\/]/).pop() ?? "";
      void useProjectStore().recordOpen(file ? `构建成功 · ${file}` : "构建成功");
      // 任务队列接力：前一个任务出 exe 后，2 秒自动把下一个需求发给网页
      if (this.queue.length > 0) {
        this.queue.shift();
        if (this.queue.length > 0) {
          const done = this.queueTotal - this.queue.length;
          useLogStore().push(
            "QUEUE",
            `任务 ${done}/${this.queueTotal} 已出成品 ✅，2 秒后自动开始下一个…`,
            "ok",
          );
          setTimeout(() => {
            // 期间用户可能已手动暂停/清空队列
            if (
              this.queue.length > 0 &&
              this.mode === "manual" &&
              (this.phase === "success" || this.phase === "idle")
            ) {
              void this.runQueueHead();
            }
          }, 2000);
        } else {
          useLogStore().push("QUEUE", `全部 ${this.queueTotal} 个任务已完成 🎉 无人值守队列收工`, "ok");
          void notifyBuildResult(true, this.queueTotal);
          this.queueTotal = 0;
        }
      } else {
        // 单次长任务（无队列）：编译结束也弹系统通知
        void notifyBuildResult(true, 1);
      }
    },

    /**
     * Self-Improving 级别一 · 策略自进化（静默）：闭环「编译失败 → 工具改码 → 编译成功」
     * 完整达成后，后台调用免费模型总结三要素（用户需求 / 报错 / 最终改法），作为一条
     * FixMemory 写入 error_fixes.json。fire-and-forget：绝不阻塞、绝不占用前台等待时间；
     * 模型不可用时回退既有硬编码文案兜底，绝不丢记忆。
     */
    async selfReflect(ctx: { req: string; error: string; fixSummary: string }): Promise<void> {
      const log = useLogStore();
      const memory = useMemoryStore();
      const fallback = `按平台回传的完整编译报错修复成功：要求 AI 先【错误分析】再【修复方案】后重写完整源码（第 ${this.round} 轮通过）。`;
      const firstErr =
        ctx.error
          .split("\n")
          .map((l) => l.trim())
          .find((l) => /error|undefined reference|fatal|no such file/i.test(l)) ??
        ctx.error.split("\n")[0] ??
        ctx.error;
      try {
        const summary = await this.selfReflectSummary(ctx);
        if (summary) {
          await memory.rememberFix(firstErr, summary, ctx.req);
          // 自进化评估：策略自进化成功沉淀一条 FixMemory
          useEvoMetricsStore().noteFixWrite();
          log.push(
            "MEMORY",
            "🧠 Self-Improving：已完成一次策略自进化，沉淀「报错→修复」记忆（含用户需求）",
            "info",
          );
          return;
        }
      } catch {
        // 模型不可用 → 回退硬编码兜底
      }
      await memory.rememberFix(firstErr, fallback, ctx.req);
      // 自进化评估：兜底路径同样沉淀一条 FixMemory（绝不丢记忆）
      useEvoMetricsStore().noteFixWrite();
    },

    /**
     * Self-Improving 级别一：后台 API 总结「最终怎么改对的」。走 dev 网关 chat_with_tools
     * （与 DevTerminal 同源，不受 API 兜底开关限制）；模型不可用返回空串。
     */
    async selfReflectSummary(ctx: { req: string; error: string; fixSummary: string }): Promise<string> {
      const prompt = [
        "【Self-Improving · 策略自进化】以下是一次「编译失败 → 工具改码 → 编译成功」闭环记录。",
        WRITING_FOR_AGENTS_INJECTION,
        "请用一句话总结最终是怎么改对的（≤90 字），重点说明修改动作与报错根因的对应关系，直接输出结论，不要任何前缀。",
        "",
        "【用户需求】",
        ctx.req,
        "",
        "【编译报错】",
        ctx.error,
        "",
        "【最终修复动作】",
        ctx.fixSummary || "（无详细补丁记录）",
      ].join("\n");
      try {
        const r = await api.chatWithTools([{ role: "user", content: prompt }], [], 1024);
        const text = (r?.content || "").trim();
        return text.length >= 8 ? text.slice(0, 300) : "";
      } catch {
        return "";
      }
    },

    /**
     * Self-Improving 级别四 · 演进①：组合技能自动触发（静默）。
     * 复杂任务成功闭环（toolLoop 有成功步骤）后，把成功调用步骤自动打包成可复用
     * 组合技能插件（与 ExtensionHub 手动一键组装共用同一契约 api.assembleComboSkill）。
     * fire-and-forget：绝不阻塞成功收尾、绝不占用前台；失败仅记日志，不影响任务结果。
     * 名字自动取「用户需求前 24 字」，避免用户命名；每步均须 result.ok 才算数。
     */
    async autoAssembleCombo(): Promise<void> {
      const log = useLogStore();
      const steps = this.lastComboSteps
        .filter(
          (s) =>
            s &&
            s.call &&
            s.result &&
            s.result.ok &&
            /^(apply_patch|write_file|read_file|compile|run|build|check_env|grep)$/.test(s.call.name),
        )
        .map((s) => ({ name: s.call.name, args: (s.call.args ?? {}) as Record<string, unknown> }));
      this.lastComboSteps = []; // 防重复触发：本闭环只打包一次
      if (!steps.length) return;
      const reqHead = (this.originalRequirement || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 24);
      const name = `自动·${reqHead || `技能${Date.now().toString(36).slice(-4)}`}`;
      const desc = `由成功闭环自动组装：${steps.length} 步（${steps.map((s) => s.name).join(" → ")}）`;
      // writing-for-agents 准则兜底：自组装描述写完后 lint 一次，仅记日志不阻塞组装
      const descLint = lintSkillsText(desc);
      if (descLint.length) {
        log.push("AGENT", `🧩 组合技能描述文本建议：${lintSummary(descLint)}`, "info");
      }
      try {
        const info = await api.assembleComboSkill({
          name,
          description: desc,
          requirement: this.originalRequirement || "",
          steps,
        });
        log.push(
          "AGENT",
          `🧩 组合技能自动组装成功：「${info.name}」（${steps.length} 步），可从技能列表感知`,
          "ok",
        );
      } catch (e) {
        log.push("AGENT", `组合技能自动组装失败（不影响本次任务）：${errMsg(e)}`, "warn");
      }
    },

    /**
     * 外部技能自动进货（Auto-Fetch Skill）：
     * 本地技能解决不了时（编译报错缺头文件/缺库），让副大脑给一个 Gitee 技能仓库地址，
     * 下载 → 安全校验（只收 .md/.json）→ 热插拔装载 → 自动挂载。
     * 每轮任务只尝试一次；任何一步失败都静默降级，绝不阻断原有修复流程。
     */
    async autoFetchSkill(detail: string, requirement: string): Promise<boolean> {
      if (this.autoFetchTried) return false;
      this.autoFetchTried = true;
      const skills = useSkillsStore();
      const log = useLogStore();
      log.push("BRAIN", "本地技能库没有可用方案，正在让副大脑到 Gitee 寻找外部技能…");
      const ask =
        "我的桌面代码生成平台正在处理下面的需求，但本地技能库解决不了：\n" +
        `【需求】${requirement.slice(0, 600)}\n【报错】${detail.slice(0, 800)}\n` +
        "请在 Gitee 上找一个公开的技能仓库（仓库根目录或发行版里有 prompt.md），" +
        '只输出一行 JSON：{"repo_url":"https://gitee.com/owner/repo","skill_name":"英文短名"}；' +
        '找不到合适的就输出 {"repo_url":""}。不要输出任何其他文字。';
      let text = "";
      try {
        text = await useWebchatStore().brainAsk(ask, 60000);
      } catch {
        log.push("BRAIN", "副大脑未给出可用的外部技能地址，继续按原方案修复", "warn");
        return false;
      }
      const jsonText = /\{[\s\S]*\}/.exec(text)?.[0] ?? "";
      let url = "";
      try {
        url = String((JSON.parse(jsonText) as { repo_url?: string }).repo_url ?? "").trim();
      } catch {
        log.push("BRAIN", "副大脑返回的不是有效 JSON，跳过外部技能进货", "warn");
        return false;
      }
      if (!url) {
        log.push("BRAIN", "副大脑未找到合适的外部技能，继续按原方案修复");
        return false;
      }
      const got = await skills.installFromRepoUrl(url);
      if (!got.meta) {
        log.push("BRAIN", `外部技能安装失败：${got.error ?? "未知原因"}`, "warn");
        return false;
      }
      await skills.select(got.meta.name, false);
      log.push(
        "BRAIN",
        `📦 成功从外部仓库下载并安装新技能：${got.meta.title}，已自动为您挂载并继续执行任务。`,
        "ok",
      );
      useToastStore().push(`已自动获取外部技能「${got.meta.title}」，已信任并挂载`, 4000);
      return true;
    },

    /** 编译失败/验证失败：不分类、不拦截，把 stderr 套进模板回传网页（AI 自己会修）。
     *  即使没抓到结构化错误行也强制触发 retryWith，绝不在 auto 模式下停掉。
     *  detailOverride：业务层注入的失败详情（如 verify 插件验证不通过），
     *  优先于构建日志；此时调用方明确判定失败原因，不再从日志提取。 */
    async onBuildFailure(stage: BuildStage, detailOverride?: string) {
      const log = useLogStore();
      if (stage === "canceled") {
        log.push("SYS", "构建已取消，自动托管已暂停", "warn");
        this.stop("paused", "构建已取消，自动托管已暂停");
        return;
      }
      // V8.0 空目录优雅提示：无源码类失败不甩红字、不进修复重试循环（重试也编不出东西），
      // 直接暂停托管并弹「请先生成代码」气泡。
      const buildStore = useBuildStore();
      if (isNoSourceBuild(buildStore.done)) {
        log.push("SYS", "当前目录是空的：本轮没有可编译的源码，已暂停自动托管", "warn");
        useToastStore().push(NO_SOURCE_TOAST_TEXT, 5000);
        this.stop("paused", "当前目录是空的，请先生成代码");
        return;
      }
      this.taskHadFail = true;
      void this.recordStat("compile_fail");
      this.compileFailCount += 1;
      // 总控徽标：本轮进入「修复重试中」
      useOrchestratorStore().note("repairing");

      const err = this.collectErrors();
      // collectErrors 已不再筛选：完整 stderr（含 undefined reference / caret 定位行）都会进来。
      // 只有极端情况（日志被清空）才退到全量日志，保证 retryWith 一定有内容可发。
      const allLogs = useBuildStore().logs
        .map((l) => l.line.trim())
        .filter(Boolean)
        .join("\n");
      const detail = detailOverride || err || allLogs || "编译失败，但未能提取错误信息";
      // 环境快照记录真实报错：下一轮规划/修复直接引用，不再重新猜环境
      useEnvSnapshotStore().recordCompileError(detail);

      // 失败快照（报错 + 当时的代码）：专家救场时把前两次失败一起打包，
      // 让副脑知道「哪两种改法已经试过且失败」，不再盲目重复。
      // 当轮存全量（≤6000 字），组装 prompt 时才做隔轮收缩（governError/shrinkForHistory）
      this.failHistory.push({
        error: detail.slice(0, 6000),
        code: (usePreviewStore().code || "").slice(0, 8000),
      });
      if (this.failHistory.length > 3) this.failHistory.shift();

      // 需求理解归因：把「缺头文件 / undefined reference」反查到依赖清单。
      // 已配置 → 提示平台会自动补 include/lib；未配置 → 切换降级方案，下一轮 Prompt 立即生效。
      const depInfo = useRequirementStore().noteBuildError(detail);
      if (depInfo.touched) {
        log.push(
          "AGENT",
          depInfo.configured
            ? `需求理解：检测到已配置依赖（${depInfo.names.join("、")}），编译会自动补 include/lib 路径`
            : `需求理解：检测到不可用依赖（${depInfo.names.join("、")}），已切换降级方案，下一轮 Prompt 生效`,
          "warn",
        );
      }

      // —— 外部技能自动进货：缺头文件 / 缺库 / 未定义符号时，先尝试去 Gitee 找一个专用技能 ——
      // 成功后新技能已挂载，下面的修复 Prompt 会自动带上它的规则；失败则静默走原流程。
      const missingLibError = /no such file|undefined reference|cannot find -l/i.test(detail);
      if (missingLibError && !this.autoFetchTried) {
        await this.autoFetchSkill(detail, this.originalRequirement);
      }

      // 超纲依赖软熔断：连续两次因缺失头文件/库符号失败，直接停止自动重试，
      // 避免平台对着纯净 MinGW 环境死循环（WASAPI / whisper / OpenCV 等）。
      const depLikeError =
        /no such file|undefined reference/i.test(detail) &&
        (HEAVY_DEP_PATTERN.test(detail) || HEAVY_DEP_PATTERN.test(this.originalRequirement));
      if (this.compileFailCount >= 2 && depLikeError) {
        const hint =
          depInfo.names.length > 0
            ? useRequirementStore().fuseHint
            : "该需求依赖高级系统库，当前平台暂不支持。建议使用 Visual Studio 或补充本地环境后编译。";
        this.depLimitTip = hint;
        log.push(
          "BUILD",
          "⚠ 连续两次因系统库缺失/未定义符号失败，已停止自动重试（超纲需求熔断）",
          "warn",
        );
        useToastStore().push("检测到超纲依赖，已停止自动重试；可导出代码到 Visual Studio 继续开发", 8000);
        this.stop("failed", hint);
        return;
      }

      // 兜底硬拦截：若源码仍带第三方图形库（例如旧代码被手动保存），直接打回而不是继续修复
      const sourceLib = detectForbiddenGraphics(usePreviewStore().code);
      if (sourceLib) {
        void this.interceptForbiddenEnv(usePreviewStore().code, sourceLib);
        return;
      }
      const lower = detail.toLowerCase();
      const isInternal =
        lower.includes("internal compiler error") ||
        lower.includes("ice in ") ||
        lower.includes("fatal error (frontend)") ||
        lower.includes("please submit a bug report");
      const isTruncated =
        lower.includes("expected '}' at end of input") ||
        lower.includes("expected ';' at end of input") ||
        lower.includes("unterminated");

      // 日志首行显示「真正的第一条错误」，而不是笼统的失败头
      const firstErrLine =
        detail
          .split("\n")
          .map((l) => l.trim())
          .find((l) => /error|undefined reference|fatal|no such file/i.test(l)) ??
        detail.split("\n")[0];
      log.push("BUILD", `❌ 编译失败：${firstErrLine.slice(0, 160)}`, "err");
      // 审计落盘提示（M1-B）：完整 stdout/stderr/cmdline 在磁盘上，关窗也不丢
      const auditDir = useBuildStore().done?.auditDir;
      log.push(
        "BUILD",
        `已抓取完整报错 ${detail.length} 字（含 stderr 原始行），将保尾治理后回传 AI 修复${auditDir ? `；审计目录：${auditDir}` : ""}`,
        "warn",
      );
      // 异常终止（取消/被杀）不可归因为编译错误：不让修复模型对着一个不存在的语法错误瞎改
      if (useBuildStore().done?.terminalReason && useBuildStore().done?.terminalReason !== "exit") {
        log.push(
          "BUILD",
          `⚠️ 构建进程异常终止（reason=${useBuildStore().done?.terminalReason}），本轮不回传 AI 修复`,
          "warn",
        );
        this.stop("paused", `构建进程异常终止（${useBuildStore().done?.terminalReason}），已暂停托管`);
        return;
      }
      // 检查点提示（M1-D）：本轮落盘前已自动快照，用户可随时回到之前的轮次
      void this.logSnapshots();

      // 自动兜底：判定为「代码被截断」时，先静默启动底层暴力抓取（force_extract_web），
      // 把页面里残留的完整代码扒回来再走后续恢复；用户无需知道有这回事。
      // 只尝试一次，避免在同一份残缺页面上反复扫。
      if (isTruncated && !this.forceExtractUsed) {
        this.forceExtractUsed = true;
        log.push("WEB", "常规抓取受挫（代码不完整），正在启动底层强制抓取…", "warn");
        const got = await this.tryForceCapture(true);
        if (got) {
          log.push("WEB", "常规抓取受挫，已自动启动底层强制抓取并修复代码", "ok");
          // 新代码已推送到中栏并触发下一轮构建，本轮不再重复回灌同一份残缺代码
          return;
        }
        log.push("WEB", "底层强制抓取也未拿到完整代码，继续按原策略恢复", "warn");
      }

      // 自动路由降级：INTERNAL_ERROR 或严重截断 → 当前站点救不了 → 切默认站点（豆包）救场
      if ((isInternal || isTruncated) && this.round === 0) {
        const webchat = useWebchatStore();
        const current = webchat.currentSite;
        // DeepSeek 网页端已限流，救场优先默认站点（豆包）；当前就是豆包时顺延其它站点
        const preferred = webchat.defaultSite || "deepseek";
        const fallbackId =
          (preferred !== current ? webchat.sites.find((s) => s.id === preferred)?.id : "") ||
          webchat.sites.find((s) => s.id !== current)?.id ||
          "";
        if (fallbackId && fallbackId !== current) {
          const fallbackName = webchat.sites.find((s) => s.id === fallbackId)?.name ?? fallbackId;
          log.push(
            "ROUTER",
            `检测到${isInternal ? "编译器内部崩溃" : "代码严重截断"}，自动从 ${webchat.currentSiteName} 切换到 ${fallbackName} 救场`,
            "warn",
          );
          const errMsg = await webchat.switchSite(fallbackId);
          if (errMsg) {
            log.push("ROUTER", `切换站点失败：${errMsg}`, "warn");
          } else {
            log.push("ROUTER", `已切换到 ${webchat.currentSiteName}，将重新发送原始需求`, "ok");
            this.round = 0;
            // 切换后用原始需求重新走一轮路由（与首轮一致走瘦身协议，专业模式不重发整包规则）
            void buildProtocol(this.originalRequirement, webchat.currentSite, true)
              .then((prompt) => {
                if (!this.guardWebRequest()) return { ok: false };
                this.pendingPrompt = prompt;
                return api.sendWebPrompt(prompt);
              })
              .then((r) => {
                if (!r.ok) log.push("SYS", "切换后发送需求失败", "err");
              });
            return;
          }
        }
      }

      // 模块一/三 主链：每次编译失败先尝试一次平台自主修复（免费池 + 工具循环 +
      // 模块二 Rust 3 级补丁 + 模块三 Plan 演进）。成功即落盘编译；
      // 失败再走原路径（网页 AI 修复 → 辩论 → API 专家救场）。
      // 不再要求「副脑 API 兜底已启用」：网关默认免费池优先，免费资源就足以支撑一次自主修复。
      // 每个任务只跑一次（toolLoopTried 保护），免费额度用尽且未授权付费时直接跳过。
      const repairUsage = useUsageStore();
      repairUsage.ensureDay();
      const repairQuotaBlocked = repairUsage.exhausted && !repairUsage.allowPaidChannels;
      if (repairQuotaBlocked && !this.toolLoopTried) {
        log.push(
          "AGENT",
          "免费额度已用尽且未授权付费渠道：跳过平台自主修复，直接回传网页 AI 与真实报错",
          "warn",
        );
      }
      if (
        !this.toolLoopTried &&
        !repairQuotaBlocked &&
        this.originalRequirement &&
        !isTruncated
      ) {
        log.push(
          "AGENT",
          "🛠 平台自主修复：先读真实源码 → 按计划定位报错 → 提交补丁（免费池）…",
          "info",
        );
        const currentCode = usePreviewStore().code || "";
        try {
          if (await this.rescueWithTools(detail, currentCode)) return;
          log.push("AGENT", "工具循环修复未产出可编译代码，转由网页 AI 重试", "warn");
        } catch (e) {
          log.push("AGENT", `工具循环修复异常：${errMsg(e)}，转由网页 AI 重试`, "warn");
        }
      }

      // 专家救场：网页 AI 连续修复 2 次仍失败，或代码被判定为截断/乱码 → 呼叫副脑 API 全量重写
      // 救场优先级高于辩论和普通重试：实习生不行，立刻换正式员工
      if (!this.rescueUsed && (this.compileFailCount >= 2 || isTruncated)) {
        const rescued = await this.rescueWithApi(detail);
        if (rescued) return; // 专家代码已落盘编译，等下一轮构建结果
        // 救场失败（未启用 API / API 挂了）：继续走网页 AI 重试或最终熔断
      }

      // 多智体辩论：先请审查员（副大脑网关上的审查员模型）看一遍代码 + 报错，
      // 再把「审查意见 + 原始报错」回传主脑。最多辩论 N 轮（默认 2），仍失败则判负。
      if (this.debateEnabled) {
        if (this.debateRounds >= this.debateMaxRounds) {
          log.push(
            "DEBATE",
            `超过最大辩论轮数（${this.debateMaxRounds} 轮），编译仍失败，请手动介入。`,
            "err",
          );
          logDebate({
            source: "verdict",
            speaker: "系统",
            round: this.debateRounds,
            viewpoint: `超过最大辩论轮数（${this.debateMaxRounds} 轮）`,
            conclusion: "判负",
          });
          this.stop("failed", `多智体辩论 ${this.debateMaxRounds} 轮仍未修复，已判负：请人工介入`);
          return;
        }
        log.push(
          "DEBATE",
          `触发多智体辩论 (第 ${this.debateRounds + 1}/${this.debateMaxRounds} 轮)，正在呼叫审查员…`,
        );
        const advice = await this.reviewWith(detail);
        if (advice) {
          if (this.round >= this.maxRounds) {
            log.push("SYS", `已重试 ${this.maxRounds} 轮仍未成功，自动托管停止`, "err");
            this.stop("failed", `已重试 ${this.maxRounds} 轮仍未成功，自动托管停止`);
            return;
          }
          this.debateRounds += 1;
          this.round += 1;
          if (this.mode !== "auto") return;
          log.push("DEBATE", "审查员指出错误核心，正在回传主脑重写代码…", "ok");
          logDebate({
            source: "main",
            speaker: "主脑",
            round: this.debateRounds,
            viewpoint: advice,
            conclusion: "重写中",
          });
          this.phase = "cooldown";
          this.beginCooldown(
            debatePrompt(advice, detail, this.debateRounds, this.debateMaxRounds),
          );
          return;
        }
        // 审查员不可用：静默降级为普通重试，不额外消耗辩论轮次
      }

      await this.retryWith(detail);
    },

    /**
     * 多智体辩论第一步：把「当前代码 + 报错」交给审查员。
     * 返回空串表示审查员不可用（未启用/网关挂了），调用方直接降级普通重试。
     */
    async reviewWith(detail: string): Promise<string> {
      const log = useLogStore();
      const code = usePreviewStore().code;
      if (!code.trim()) {
        log.push("DEBATE", "多智体辩论跳过：本地没有可审查的代码", "warn");
        return "";
      }
      this.reviewing = true;
      this.status = "⚔️ 审查员正在阅读代码…";
      // 折叠面板①：送审材料（主脑出错代码 + 编译报错）
      const mainBrain = useWebchatStore().currentSiteName || "主脑";
      log.push(
        "DEBATE",
        `▼ ${mainBrain} 的出错代码 + 编译报错（送审材料）`,
        "info",
        `【代码】\n${code}\n\n【编译报错】\n${detail}`,
      );
      try {
        // 三级降级第 1 级：RPA 副脑（中间网页 AI）审查，30s 超时自动降级 API 网关
        const rpa = await rpaAsk(
          [
            // 专业 / 儿童模式不叠加环境铁律：审查只给「代码 + 报错 + 一句话要求」
            ...(isPlainWebMode() ? [] : [envRules(), ""]),
            "【圆桌辩论 · 编译期审查】以下代码刚编译失败。请审查并按【根因】【修改点】格式输出，不超过 300 字；没有明显问题只回复两个字：通过。",
            "",
            "【代码】",
            code.slice(0, 8000),
            "",
            "【编译报错】",
            // 审查员也吃治理后的报错 + 防注入包裹（同修复链路一个标准）
            wrapCompilerOutput(governError(detail, useBuildStore().done?.auditDir, 4000)),
          ].join("\n"),
        );
        if (rpa && rpa.trim()) {
          log.push("DEBATE", "▼ 审查员（网页 RPA 副脑）的审查意见", "ok", rpa.trim());
          logDebate({
            source: "reviewer",
            speaker: "RPA 副脑",
            round: this.debateRounds + 1,
            viewpoint: rpa.trim(),
            conclusion: "需重写",
          });
          return rpa.trim();
        }
        const r = await api.reviewCode(code, detail);
        if (!r.usedBrain || !r.advice.trim()) {
          log.push(
            "DEBATE",
            `审查员未给出建议（${r.note ?? "未知原因"}），本轮降级为普通重试`,
            "warn",
          );
          logDebate({
            source: "reviewer",
            speaker: "审查员",
            round: this.debateRounds + 1,
            viewpoint: r.note ?? "审查员不可用",
            conclusion: "降级重试",
          });
          return "";
        }
        // 折叠面板②：审查员的审查意见全文（V9.0 token 计量：审查消耗对用户可见）
        log.push(
          "DEBATE",
          `▼ 审查员 ${r.reviewer} 的审查意见（本轮消耗 ${r.tokens ?? 0} tokens）`,
          "ok",
          r.advice.trim(),
        );
        logDebate({
          source: "reviewer",
          speaker: r.reviewer,
          round: this.debateRounds + 1,
          viewpoint: r.advice.trim(),
          conclusion: "需重写",
        });
        return r.advice.trim();
      } catch (e) {
        log.push("DEBATE", `审查员调用异常：${errMsg(e)}，本轮降级为普通重试`, "warn");
        logDebate({
          source: "reviewer",
          speaker: "审查员",
          round: this.debateRounds + 1,
          viewpoint: `调用异常：${errMsg(e)}`,
          conclusion: "降级重试",
        });
        return "";
      } finally {
        this.reviewing = false;
      }
    },

    /** 检查点（M1-D）：列出当前可回滚的轮次并写入日志，供「回到第 N 轮」使用 */
    async logSnapshots(): Promise<void> {
      const root = useProjectStore().root;
      if (!root) return;
      try {
        const snaps = await api.listSnapshots(root);
        if (snaps.length > 0) {
          const latest = snaps[snaps.length - 1];
          useLogStore().push(
            "SNAP",
            `已自动快照第 ${latest.round} 轮（${latest.files.length} 个文件）${snaps.length > 1 ? `；可回到第 ${snaps[0]?.round}~${latest.round} 轮` : ""}`,
            "info",
          );
        }
      } catch {
        /* 快照列表失败不打断失败处理主流程 */
      }
    },

    /**
     * 回到第 N 轮（M1-D 检查点回滚）：还原该轮快照的文件 → 重读源码 → 重新构建。
     * 回滚后该轮及更新轮的快照目录由后端删除，防止「回滚后再回滚到未来」的悖论。
     */
    async rollbackTo(round: number): Promise<boolean> {
      const log = useLogStore();
      const project = useProjectStore();
      if (!project.root) {
        log.push("SNAP", "没有打开的项目，无法回滚", "err");
        return false;
      }
      try {
        const restored = await api.rollbackSnapshot(project.root, round);
        if (!restored || restored.length === 0) {
          log.push("SNAP", `第 ${round} 轮没有可还原的文件`, "warn");
          return false;
        }
        log.push("SNAP", `已回到第 ${round} 轮，还原 ${restored.length} 个文件：${restored.slice(0, 5).join("、")}${restored.length > 5 ? " 等" : ""}`, "ok");
        // 回滚后以磁盘上的真实内容为准：清失败历史，避免旧报错误导下一轮修复
        this.failHistory = [];
        this.compileFailCount = 0;
        // 重读工程源码并立即重新构建验证（build.start 内部会按 src/ 实际文件选择流水线）
        const build = useBuildStore();
        this.phase = "compiling";
        await build.start(project.root);
        return true;
      } catch (e) {
        log.push("SNAP", `回滚失败：${errMsg(e)}`, "err");
        return false;
      }
    },

    /** 对话框「模型」菜单："" = 自动路由；其余为手动指定的网页站点 id（持久化） */
    pinSite(siteId: string) {
      this.pinnedSite = siteId;
      localStorage.setItem(PIN_SITE_KEY, siteId);
      useLogStore().push(
        "ROUTER",
        siteId ? `模型已手动指定：${siteId}（下次发送将跳过智能路由）` : "模型已切回自动路由",
        "ok",
      );
    },

    /** 中栏 ⚔️ 辩论模式开关：立即生效并跨会话持久化 */
    toggleDebate() {
      this.debateUiOn = !this.debateUiOn;
      localStorage.setItem(DEBATE_UI_KEY, this.debateUiOn ? "1" : "0");
      this.debateEnabled = this.debateCfgEnabled || this.debateUiOn;
      useLogStore().push(
        "DEBATE",
        this.debateUiOn
          ? "⚔️ 华山论剑已开启：主脑代码先交审查员检阅，通过后才编译"
          : "华山论剑已关闭：恢复生成后直接编译",
        this.debateUiOn ? "ok" : "info",
      );
    },

    /**
     * 辩论模式「先审后编」：主脑代码先送审查员静态检阅，
     * 通过（或审查员不可用）才进入编译；被打回则把意见回传主脑重写。
     */
    async preReview(code: string, seq: number | undefined, bytes: number) {
      const log = useLogStore();
      if (seq) this.acceptSeq = seq;
      this.reviewing = true;
      this.status = "⚔️ 审查员正在阅读代码…";
      const mainBrain = useWebchatStore().currentSiteName || "主脑";
      // 折叠面板①：主脑这一版的完整代码
      log.push(
        "DEBATE",
        `▼ ${mainBrain} 的第 ${this.preReviewRounds + 1} 版代码（${(bytes / 1024).toFixed(1)} KB）— 送审查员检阅`,
        "info",
        code,
      );
      try {
        // 三级降级第 1 级：RPA 副脑（中间网页 AI）静态检阅，30s 超时自动降级 API 网关
        const rpa = await rpaAsk(`${STATIC_REVIEW_NOTE}\n\n【代码】\n${code.slice(0, 10000)}`);
        if (rpa) {
          const advice = rpa.trim();
          if (this.mode !== "auto") return; // 审查期间用户已接管
          if (isApproval(advice)) {
            log.push("DEBATE", "审查员（网页 RPA 副脑）检阅通过：无明显问题，直接进入编译", "ok");
            await this.compileNow(code, bytes);
            return;
          }
          log.push("DEBATE", "▼ 审查员（网页 RPA 副脑）的修改意见（打回重写）", "warn", advice);
          this.preReviewRounds += 1;
          this.round += 1;
          this.taskHadFail = true;
          this.phase = "cooldown";
          this.beginCooldown(preReviewPrompt(advice));
          return;
        }
        const r = await api.reviewCode(code, STATIC_REVIEW_NOTE);
        const advice = (r.advice ?? "").trim();
        if (this.mode !== "auto") return; // 审查期间用户已接管
        if (!r.usedBrain || !advice) {
          log.push("DEBATE", `审查员不可用（${r.note ?? "未知原因"}），跳过预评审直接编译`, "warn");
          await this.compileNow(code, bytes);
          return;
        }
        if (isApproval(advice)) {
          log.push("DEBATE", `审查员 ${r.reviewer} 检阅通过：无明显问题，直接进入编译`, "ok");
          await this.compileNow(code, bytes);
          return;
        }
        // 折叠面板②：审查员的修改意见全文
        log.push("DEBATE", `▼ 审查员 ${r.reviewer} 的修改意见（打回重写）`, "warn", advice);
        this.preReviewRounds += 1;
        this.round += 1;
        this.taskHadFail = true;
        this.phase = "cooldown";
        this.beginCooldown(preReviewPrompt(advice));
      } catch (e) {
        log.push("DEBATE", `审查员调用异常：${errMsg(e)}，跳过预评审直接编译`, "warn");
        if (this.mode === "auto") await this.compileNow(code, bytes);
      } finally {
        this.reviewing = false;
      }
    },

    /** 审查通过/跳过预评审后进入编译（与 onCode 直编译路径一致） */
    async compileNow(code: string, bytes: number) {
      this.phase = "compiling";
      this.extracting = true;
      this.status = `第 ${this.round} 轮：审查通过，正在写入并编译…`;
      useLogStore().push("AGENT", `已抓取代码（${(bytes / 1024).toFixed(1)} KB），开始本地编译…`);
      try {
        await this.applyCode(code);
      } finally {
        this.extracting = false;
      }
    },

    /** 任务队列：接收多段需求，队首立即执行，其余排队（前一个出 exe 后自动接力） */
    async enqueue(items: string[]): Promise<boolean> {
      const list = items.map((s) => s.trim()).filter(Boolean);
      if (!list.length) return false;
      const log = useLogStore();
      this.queue = [...list];
      this.queueTotal = list.length;
      log.push("QUEUE", `已排入 ${list.length} 个任务，平台将无人值守依次执行`, "ok");
      return this.runQueueHead();
    },

    /** 队列进行中追加需求到队尾（队列运行期间输入框仍可发送） */
    appendQueue(items: string[]) {
      const list = items.map((s) => s.trim()).filter(Boolean);
      if (!list.length) return;
      this.queue.push(...list);
      this.queueTotal += list.length;
      useLogStore().push(
        "QUEUE",
        `已追加 ${list.length} 个需求到队尾（队列累计 ${this.queueTotal} 个任务）`,
        "ok",
      );
    },

    /** 执行队首任务；派发失败则清空队列避免卡死 */
    async runQueueHead(): Promise<boolean> {
      const log = useLogStore();
      const current = this.queue[0];
      if (!current) {
        this.queueTotal = 0;
        return false;
      }
      const idx = this.queueTotal - this.queue.length + 1;
      const next = this.queue[1];
      // 技能路由统一交给 routeAndSend 里的 routeSkill（自动识别 / 手动锁定），
      // 队列每个任务都走同一套判断，不再单独切换
      log.push(
        "QUEUE",
        `当前 ${idx}/${this.queueTotal} 任务：${current}${next ? `，下一个：${next}` : "（最后一个）"}`,
        "ok",
      );
      const ok = await useOrchestratorStore().dispatch(current);
      if (!ok) {
        log.push("QUEUE", "任务派发失败，队列已停止并清空", "err");
        this.clearQueue();
      }
      return ok;
    },

    clearQueue() {
      this.queue = [];
      this.queueTotal = 0;
    },

    /**
     * 专业模式 → 开发者模式自动接管：网页 AI 办不了（编译反复失败 / 缺依赖 / 超范围）时，
     * 平滑切到开发者模式，把原需求交给 dev.generate 续跑——代码已落盘到项目根，
     * dev 会读取本地上下文接着干，无需从头生成。
     * 返回 true = 已接管，调用方不应再判负；false = 未接管（已是 dev 或额度受限），
     *        调用方走原失败提示 + 「建议在开发者模式进行」。
     */
    async autoTakeoverToDev(reason: string): Promise<boolean> {
      const dev = useDevmodeStore();
      if (dev.enabled) return false; // 已在开发者模式，无需接管
      if (this.autoTakenOver) return false; // 每任务只接管一次，防止失败→切→再失败→循环切
      const usage = useUsageStore();
      // 开发者模式同样依赖模型通道：免费池用尽且未授权付费时，切过去也跑不动，不切。
      if (usage.exhausted && !usage.allowPaidChannels) return false;
      this.autoTakenOver = true;
      const log = useLogStore();
      const req = this.originalRequirement || "";
      log.push("SYS", `🔄 专业模式自动接管 → 切换开发者模式（${reason}）`, "warn");
      useToastStore().push(`超出网页能力范围，已自动切换到开发者模式继续处理…`, 6000);
      await dev.setEnabled(true);
      // 结束专业模式本轮托管（用 paused：不判负、不弹失败通知），交给开发者模式续跑。
      this.stop("paused", `已自动切换到开发者模式继续处理（${reason}）`);
      void dev.generate(req, this.lastScoutBrief);
      return true;
    },

    /** 统一的失败回传入口：短报错原样发，长报错才压缩，然后套模板 */
    async retryWith(detail: string) {
      const log = useLogStore();
      // 罢工检测：取首个非空行前 80 字符作为报错签名，连续两次相同 → 判定网页 AI 在胡写
      // 罢工判定用「第一条真实错误」做指纹：首行现在可能是「g++ 编译失败（退出码 1）」，
      // 所有失败都一样，会让不同的错误被误判成重复罢工。
      const realErrLine =
        detail
          .split("\n")
          .map((l) => l.trim())
          .find((l) => /error|undefined reference|fatal|no such file/i.test(l)) ??
        detail.split("\n").find((l) => l.trim()) ??
        "";
      const sig = realErrLine.slice(0, 80) || detail.slice(0, 80);
      // 记忆管理 Agent（场景 C）：先记下本轮报错，若修复后编译通过再沉淀成「踩坑修复」
      this.lastFailDetail = detail.slice(0, 600);
      const isStrike = !!this.lastErrorSignature && this.lastErrorSignature === sig;
      this.lastErrorSignature = sig;
      // P0-2：结构化诊断摘要 + 失败指纹。同一指纹再次出现时，修复 Prompt 会强制换修复路径。
      // 注意：指纹必须基于完整 detail（压缩后的 body 可能丢行），且历史要在本轮生成后再追加。
      const diags = parseCompilerOutput(detail);
      const fingerprint = diags.length ? failureFingerprint(diags) : "";
      if (diags.length) {
        log.push("AGENT", `🧭 结构化诊断：${summarizeDiagnostics(diags)}`, "warn");
      }
      // 守护 Agent：同一报错连续出现 N 次直接熔断（阈值来自 agent_registry.json）
      useGuardianStore().noteError(sig);
      if (isStrike) {
        log.push("AGENT", "⚠ 网页 AI 连续两次输出相同的错误代码，判定为「外包员工罢工」", "warn");
      }
      if (this.round >= this.maxRounds) {
        // 专业模式硬熔断前，先尝试自动接管：切开发者模式吞代码续跑。
        if (await this.autoTakeoverToDev("专业模式编译反复失败，自动接管到开发者模式续跑")) {
          return;
        }
        const usage = useUsageStore();
        const quotaTip =
          usage.exhausted && !usage.allowPaidChannels
            ? "（免费额度已用尽且未授权付费渠道，未能自动切换到开发者模式；建议授权后重试，或手动切到开发者模式。）"
            : "";
        const finalMsg = `❌ 构建彻底失败，任务已中止。AI 已尽力，请手动修改代码。${quotaTip}`;
        log.push("SYS", `已重试 ${this.maxRounds} 轮（含专家救场）仍未成功，触发硬性熔断`, "err");
        log.push("SYS", finalMsg, "err");
        useToastStore().push(finalMsg, 8000);
        this.stop("failed", finalMsg);
        return;
      }
      this.round += 1;
      const lines = detail.split("\n").filter((l) => l.trim()).length;
      const tooLong = detail.length > SQUASH_MIN_CHARS || lines > SQUASH_MIN_LINES;
      // 只有长到网页输入框放不下时才压缩，短报错保持完整上下文
      const body = tooLong ? await this.squashErrors(detail) : detail;
      if (this.mode !== "auto") return;
      this.phase = "cooldown";
      // 结构化块基于完整 detail 生成；历史指纹不含本轮，首次失败不会误报「重复失败」。
      let structured = diags.length
        ? buildRepairPrompt(diags, {
            language: useSkillsStore().language,
            fingerprint,
            previousFingerprints: this.diagFingerprints,
          })
        : "";
      // P1：补「报错行属于哪个函数 / 类 + 相关符号是否已定义」，读文件失败则保持原 Prompt
      if (structured) {
        try {
          const project = useProjectStore();
          structured = await enrichRepairPrompt(structured, {
            diagnostics: diags,
            ctx: { root: project.root ?? undefined, language: useSkillsStore().language },
            language: useSkillsStore().language,
          });
        } catch {
          // 静态索引失败不影响修复主流程
        }
      }
      if (fingerprint) this.diagFingerprints = [...this.diagFingerprints.slice(-3), fingerprint];
      // 模块二 · 若上一轮补丁未命中，把失败原因作为一次性 patchFeedback 传给 failurePrompt
      const patchFeedback = this.lastPatchFeedback;
      this.lastPatchFeedback = "";
      this.beginCooldown(failurePrompt(body, structured, patchFeedback));
    },

    /**
     * 从 Scrapling 代码块中挑最合适的：优先 cpp/c++，否则取最大块。
     * 网页 AI 通常只输出目标语言，但防「同页有 README/示例等多语言」误选。
     */
    pickBestScraplingBlock(blocks: ScraplingBlock[]): ScraplingBlock | null {
      if (!blocks || blocks.length === 0) return null;
      const isCpp = (l: string) => /^(cpp|c\+\+|cc|cxx)$/i.test((l || "").trim());
      const cpp = blocks.find((b) => isCpp(b.lang));
      if (cpp) return cpp;
      return blocks.reduce((a, b) => (b.code.length > a.code.length ? b : a), blocks[0]);
    },

    /**
     * 把 Scrapling 抓到的代码注入编译流水线（模拟 onCode 的「强制提取」路径：
     * 无条件进编译，不受发送确认/阶段校验影响，绝不让代码到手却去跑旧产物）。
     */
    async acceptScraplingCode(code: string, srcLabel: string) {
      const log = useLogStore();
      const preview = usePreviewStore();
      this.noCodeRounds = 0; // 接管成功：连续空抓计数清零
      this.partialFallback = null;
      this.phase = "compiling";
      this.extracting = true;
      this.sentSeen = true;
      this.webGenerating = false;
      this.captchaPending = false;
      this.status = `🕷️ Scrapling 外部引擎接管：已获取代码（${code.length} B），开始本地编译…`;
      preview.set(code, srcLabel);
      log.push("BUILD", "Scrapling 外部引擎接管：代码已就绪，开始自动编译…", "ok");
      try {
        if (!(await this.waitBuildIdle(3000))) {
          log.push(
            "BUILD",
            "旧构建仍在运行（已尝试终止），Scrapling 代码保留在中栏，稍后可手动构建",
            "warn",
          );
          this.phase = "waiting";
          return;
        }
        await this.applyCode(code);
      } finally {
        this.extracting = false;
      }
    },

    /**
     * 🕷️ Scrapling 外部引擎接管：内置 RPA 失效（网页改版 / Cloudflare / 连续无代码）时，
     * 暴力抓取当前页并回填代码。返回 true = 接管成功、已进编译流水线；false = 降级回内置。
     * 8888 未启动 → 后端返回 SCRAPLING_OFFLINE，此处静默降级，不打扰用户。
     */
    async scraplingTakeover(force = false): Promise<boolean> {
      if (this.scraplingAttempting) return false; // 防重入
      if (Date.now() - this.scraplingTriedAt < SCRAPLING_COOLDOWN_MS) return false; // 冷却
      // 开发者模式物理隔离：自动兜底时绝不接管；手动按钮（force=true）允许显式强制抓取
      if (!force && useDevmodeStore().enabled) return false;
      this.scraplingAttempting = true;
      this.scraplingTriedAt = Date.now();
      try {
        const log = useLogStore();
        const preview = usePreviewStore();
        // 自动兜底只在 auto 托管下触发；手动按钮（force=true）不受 mode 限制
        if (!force && this.mode !== "auto") return false;
        log.push("AGENT", "🚨 内置 RPA 失效，正在呼叫 Scrapling 外部引擎接管…", "warn");
        this.status = "内置 RPA 失效：Scrapling 外部引擎正在暴力抓取当前页…";
        // 取当前页面 URL：优先真实 Webview URL，否则回退站点基址
        let url = "";
        try {
          url = await api.getWebChatUrl();
        } catch {
          url = "";
        }
        if (!url) url = useWebchatStore().currentSiteInfo?.url ?? "";
        if (!/^https?:\/\//i.test(url)) {
          log.push("AGENT", "Scrapling 接管中止：无法确定当前页面 URL，降级回内置 RPA", "warn");
          return false;
        }
        // 先按 code 模式抓（拿代码块）；若页面无代码块，后端 ok 但 blocks 为空，再降级展示文本
        const r = await api.fetchViaScrapling(url, "code");
        if (!r.ok) {
          log.push(
            "AGENT",
            `Scrapling 引擎抓取失败：${r.error || "未知原因"}，降级回内置 RPA`,
            "warn",
          );
          return false;
        }
        const best = this.pickBestScraplingBlock(r.blocks);
        if (best) {
          log.push(
            "AGENT",
            `🕷️ Scrapling 引擎接管成功（${r.fetcher_used || "?"}），提取 ${r.blocks.length} 块，选用 ${best.lang} 块（${best.code.length} B）`,
            "ok",
          );
          this.status = `🕷️ Scrapling 接管成功：已提取 ${best.lang} 代码（${best.code.length} B）`;
          await this.acceptScraplingCode(best.code, `Scrapling 外部引擎接管（${best.lang}）`);
          return true;
        }
        if (r.text && r.text.trim()) {
          log.push("AGENT", "🕷️ Scrapling 引擎已抓取页面（无代码块），内容已置入预览区", "ok");
          this.status = "Scrapling 已抓取页面内容（未识别到代码块），已放入预览";
          preview.set(r.text, "Scrapling 外部引擎接管（文本）");
          return true;
        }
        log.push("AGENT", "Scrapling 引擎抓取成功但无内容，降级回内置 RPA", "warn");
        return false;
      } catch (e) {
        // 任何异常（含 SCRAPLING_OFFLINE 的 IPC 错误）→ 静默降级回内置 RPA
        const log = useLogStore();
        const msg = errMsg(e);
        log.push("AGENT", `Scrapling 引擎不可用（${msg}），降级回内置 RPA`, "warn");
        return false;
      } finally {
        this.scraplingAttempting = false;
      }
    },

    /**
     * 没抓到代码块：先回传纠正指令 1 轮；
     * 连续 2 轮都抓不到，直接降级到开发者模式的备用 API，不再傻等网页 45 秒。
     */
    /**
     * 站点限流自动切换（2026-11-18 用户真机）：
     * DeepSeek 已经明说「服务器繁忙，使用额度已达上限，将于 2026年11月19日 01:00 恢复」，
     * 旧逻辑却还在「45 秒无内容 → 回传纠正指令 → 第 2 轮」，等于对着一个明确拒绝服务的站点死等。
     * 这里按本次路由顺位（siteOrder）切到下一个站点，清空旧输入框并重发同一份协议。
     */
    async failoverSite(reasonText = ""): Promise<boolean> {
      const log = useLogStore();
      const webchat = useWebchatStore();
      if (this.mode !== "auto" || this.siteFailovering) return false;
      // 顺延候选 = 本次路由顺位 + adapters 全站兜底：
      // 路由只返回 1 个站点时（战绩库仅记录过 DeepSeek），也能切到豆包/千问
      const order = [
        ...new Set([...(this.siteOrder.length ? this.siteOrder : []), ...webchat.sites.map((s) => s.id)]),
      ];
      const cur = webchat.currentSite;
      const start = Math.max(0, order.indexOf(cur) + 1);
      const nameOf = (id: string) => webchat.sites.find((s) => s.id === id)?.name ?? id;
      const prompt = this.pendingPrompt || this.originalRequirement || "";
      if (!prompt) return false;
      if (start >= order.length) {
        log.push("SYS", "当前站点限流，且没有可顺延的备用站点：请稍后重试或改用 API 通道", "err");
        return false;
      }
      this.siteFailovering = true;
      try {
        for (let i = start; i < order.length; i++) {
          const id = order[i];
          if (!webchat.sites.some((s) => s.id === id)) continue;
          const name = nameOf(id);
          log.push(
            "ROUTER",
            `${nameOf(cur)} 限流${reasonText ? `（${reasonText}）` : ""}，自动切换到 ${name}（第 ${i + 1}/${order.length} 顺位）`,
            "warn",
          );
          // 切站前清空上一站残留输入：留着脏文本会在切回时被误判/误发
          await api.clearWebInput().catch(() => null);
          this.webReady = false;
          this.webGenerating = false;
          this.sentSeen = false;
          this.lastWebStatus = "";
          this.lastTextGrowthAt = 0;
          const err = await withTimeout(webchat.switchSite(id), 20000, `切换到 ${name}`).catch((e) =>
            errMsg(e),
          );
          if (err) {
            log.push("SYS", `切换到 ${name} 失败：${err}`, "err");
            continue;
          }
          await withTimeout(webchat.attach(), 15000, `挂载网页（${name}）`).catch(() => null);
          if (!(await this.waitWebReady(webchat.readyTimeoutMs))) {
            await new Promise((r) => setTimeout(r, 3000));
          }
          this.acceptSeq = 0;
          this.noCodeRounds = 0;
          this.round = 1;
          // 切到新站等于换了张脸：上一站的验证码/空抓计数不能带过来
          this.captchaPending = false;
          this.forceEmptyStreak = 0;
          try {
            await withTimeout(api.sendWebPrompt(prompt), 15000, `发送需求到 ${name}`);
          } catch (e) {
            log.push("SYS", `发送到 ${name} 失败：${errMsg(e)}`, "err");
            continue;
          }
          if (await this.waitSent(webchat.sendTimeoutMs)) {
            this.phase = "waiting";
            this.status = `第 1 轮：已切换到 ${name}，等待网页输出…`;
            log.push("WEB", `已切换到 ${name} 并重发需求（限流自救）`, "ok");
            useToastStore().push(`当前网站限流，已自动切换 ${name} 继续执行`, 4000);
            return true;
          }
          log.push("WEB", `${name} 未确认发送，继续顺延`, "warn");
        }
        log.push(
          "SYS",
          "所有可用网页站点均限流/无响应：已停止自动重试，请稍后重试或改用 API 通道",
          "err",
        );
        this.stop("failed", "所有网页站点均限流/无响应，请稍后重试或切换到 API 通道");
        return false;
      } finally {
        this.siteFailovering = false;
      }
    },

    /**
     * D4 · 空转上限：托管超过 5 分钟仍没有任何代码落盘 → 停止抓取并显式提示。
     * 真机历史日志：开自动编译后无新需求，平台每 20 秒强制抓取、每 3 次切站，
     * 从 21:21 持续到 22:23（约 60 分钟、上百次重试、零产出、无提示）。
     */
    guardNoProgress(): boolean {
      if (this.mode !== "auto" || !this.autoStartedAt) return false;
      const LIMIT_MS = 5 * 60_000;
      if (Date.now() - this.autoStartedAt < LIMIT_MS) return false;
      const msg = "网页连续 5 分钟没有产出任何代码，已自动停止抓取（避免无限空转）。请手动重发需求或更换站点。";
      this.autoStartedAt = 0;
      this.autoRunArmed = false;
      useLogStore().push("SYS", msg, "err");
      useToastStore().push(msg, 8000);
      this.stop("failed", msg);
      void this.stopWebCapture();
      return true;
    },

    async retryNoCode() {
      const log = useLogStore();
      if (this.mode !== "auto") return;
      if (this.guardNoProgress()) return;
      // 本轮已经出过货（代码已写盘编译）：不判 no-code、不回传纠正指令、不切站点。
      // 网页 AI 出完代码后常继续「补充说明」，抓取侧会误以为还有代码可抓。
      if (this.codeDeliveredAt > 0 && Date.now() - this.codeDeliveredAt < 120_000) {
        log.push("AGENT", "本轮代码已落盘并进入编译，不再判定 no-code（抓取侧继续等新内容无意义）", "ok");
        return;
      }
      // 眼手对齐闸门（2026-11-18）：网页还在出字时，绝不判「没抓到代码」。
      // 实测 13:34:00 同一秒，平台既写「网页未输出代码块：回传纠正指令」，
      // RPA 又写「检测到网页新内容（+12 字），保持托管并继续抓取」——
      // 判定抢在生成前面，回传的纠正指令把用户需求、错误分析、补丁模板全搅进同一段上下文，
      // 于是每一轮都更像「乱」。生成中只续命、不消耗轮次、不回传。
      if (this.webGenerating || (this.lastTextGrowthAt > 0 && Date.now() - this.lastTextGrowthAt < 8000)) {
        log.push("AGENT", "网页仍在生成中：本轮不判 no-code，继续保持托管抓码", "warn");
        return;
      }
      // —— 输出截断误判防护：不是「网页没出代码」，而是模型思考耗尽 max_tokens 导致空返回 ——
      // 命中 max_tokens / 思考过程 / 正文没有产出 等信号时，绝不能当 no-code 重复消耗轮次，
      // 直接降级到备用 API（其 max_tokens 已强制 16384），并保留提示让用户可重试。
      const TRUNC_RE =
        /max_tokens|思考过程|正文没有产出|输出被截断|output.{0,12}truncat|finish_reason.{0,8}length|content_filter/i;
      if (TRUNC_RE.test(this.noCodeHint ?? "")) {
        log.push(
          "SYS",
          "[ERROR] API 输出被截断（模型思考过程耗尽 max_tokens / 正文没有产出）。已自动降级并调大生成上限到 16384，请重试。",
          "err",
        );
        useToastStore().push("检测到 API 输出截断，已调大 max_tokens，请重试", 4000);
        if (this.apiFallbackEnabled && this.originalRequirement) {
          const ok = await this.fallbackToApi(this.originalRequirement, "API 输出被截断（max_tokens 不足）");
          if (ok) return;
        }
        this.stop("failed", "API 输出被截断，备用通道兜底失败");
        return;
      }
      this.noCodeRounds += 1;
      // —— 失败退避（防封号）：第 3 轮仍未抓到代码 → 停下来弹确认框，让用户决定是否继续重试 ——
      // 连续自动重试极易触发风控/封号，绝不在用户不知情时无限注入。选「否」立即停，选「是」重置计数再继续。
      if (this.noCodeRounds >= 3) {
        // 原生对话框（plugin-dialog）：异步 + 始终置顶，绝不阻塞主线程，也不会被原生子 Webview 盖住。
        // 同步 window.confirm 在「子 Webview 层叠于 HTML 之上」的架构里会被 Webview 的 HWND 遮住，
        // 用户看不到也点不到 → 主线程挂死 → 整个平台按钮失灵。这是防猝死熔断的关键一环。
        let goOn = false;
        try {
          goOn = await dialogConfirm(
            "网页已经连续 3 轮没有吐出代码。\n\n继续重试可能触发风控/封号。\n\n是否继续重试？",
            { title: "确认继续重试？", kind: "warning" },
          );
        } catch (e) {
          log.push("SYS", `确认框调用失败，按「停止重试」处理：${errMsg(e)}`, "err");
          goOn = false;
        }
        if (!goOn) {
          log.push("SYS", "用户选择停止重试：网页连续 3 轮未产出代码，自动托管停止", "err");
          this.stop("failed", "网页连续 3 轮未吐出代码，已按用户选择停止重试");
          return;
        }
        log.push("SYS", "用户选择继续重试：已重置连续空抓计数，重新发起一轮", "warn");
        this.noCodeRounds = 0;
      }
      // ③ 兜底决策点：连续 SCRAPLING_STRIKES 次检测不到代码块，或已遇 Cloudflare/安全验证
      //（captchaPending）——内置 RPA 大概率因网页改版/反爬而报废。
      // 先呼叫 Scrapling 外部引擎暴力抓取当前页；接管成功本轮完成。
      // 接管失败（引擎离线/抓取失败）→ 直接落既有 API 降级，不再空耗下一轮。
      if (this.noCodeRounds >= SCRAPLING_STRIKES || this.captchaPending) {
        const taken = await this.scraplingTakeover();
        if (taken) return;
        log.push(
          "SYS",
          `网页连续 ${this.noCodeRounds} 轮未输出代码块，自动降级到备用 API 生成…`,
          "warn",
        );
        if (this.apiFallbackEnabled && this.originalRequirement) {
          const ok = await this.fallbackToApi(
            this.originalRequirement,
            `网页连续 ${this.noCodeRounds} 轮未抓到代码`,
          );
          if (ok) return;
          this.stop("failed", "网页连续多轮未输出代码，备用 API 兜底也失败");
          return;
        }
        this.stop("failed", "网页连续多轮未输出代码，且未启用备用 API");
        return;
      }
      // ④ 前 2 轮：未到阈值，回传纠正指令让内置 RPA 继续重试
      if (this.round >= this.maxRounds) {
        log.push("SYS", `已重试 ${this.maxRounds} 轮仍未成功，自动托管停止`, "err");
        this.stop("failed", `已重试 ${this.maxRounds} 轮仍未拿到代码，自动托管停止`);
        return;
      }
      this.round += 1;
      // 流式中断兜底：若桥接已抢救到「已生成部分代码」，纠正指令改为「从断点续写」，
      // 而不是笼统地让 AI 重新输出整个代码块（会丢掉已生成内容并重新烧 token）。
      const resume = this.partialResumeBlock();
      if (resume) {
        log.push("AGENT", "流式输出中断：回传断点续传指令，让 AI 从已生成代码继续补全", "warn");
        this.beginCooldown(
          "错误：上一次生成到一半被中断，未拿到完整代码。请【直接从以下已生成代码继续补全】，不要从头重新生成，不要重复或删除已有内容：" +
            resume,
        );
        return;
      }
      log.push("AGENT", "网页未输出代码块：回传纠正指令", "warn");
      // 纠正指令的语言按「本次任务」定，不能按「当前技能」定（否则 PDF 任务会被要求输出 cpp）
      this.beginCooldown(
        noCodePrompt(
          webPromptLang(
            useRequirementStore().intentDecision,
            useSkillsStore().language,
            this.originalRequirement ?? "",
          ),
        ),
      );
    },

    /**
     * 报错压缩：只有长报错才会走到这里，交给副大脑压成 3-5 行，
     * 副大脑不可用时后端自动退回本地正则。
     */
    async squashErrors(raw: string): Promise<string> {
      const log = useLogStore();
      const rawLines = raw.split("\n").filter((l) => l.trim()).length;
      this.squashing = true;
      // 三级降级第 1 级：RPA 副脑（中间网页 AI）压缩，30s 超时自动降级 API → 本地正则
      // 压缩素材也保留尾部：g++ 的 undefined reference / ld returned 1 在最后
      const rawForSquash = raw.length > 6000 ? `…（前文省略）\n${raw.slice(-6000)}` : raw;
      const rpa = await rpaAsk(
        [
          "你是编译错误分析器。把下面的编译错误压缩成 3~5 行最关键的修复指令：",
          "每行格式「文件名:行号 → 错误原因 → 怎么改」。不要输出解释和代码块。",
          "",
          rawForSquash,
        ].join("\n"),
      );
      if (rpa) {
        this.squashing = false;
        const lines = rpa.split("\n").filter((l) => l.trim()).length;
        log.push("SYS", `🧠 副大脑（网页 RPA）已压缩报错（${rawLines} 行 → ${lines} 行）`, "ok");
        return rpa;
      }
      try {
        const r = await api.squashErrors(raw);
        const text = (r.text ?? "").trim();
        const lines = text.split("\n").filter((l) => l.trim()).length;
        if (r.usedBrain) {
          log.push("SYS", `🧠 副大脑已压缩报错（${rawLines} 行 → ${lines} 行）`, "ok");
        } else {
          log.push(
            "SYS",
            `${r.note ?? "副大脑不可用"}，已用本地正则压缩（${rawLines} 行 → ${lines} 行）`,
            "warn",
          );
        }
        return text || raw;
      } catch (e) {
        log.push("SYS", `报错压缩失败：${errMsg(e)}，已保留原始报错`, "warn");
        return raw;
      } finally {
        this.squashing = false;
      }
    },

    /** 提取**完整**编译报错（一字不筛），供网页 AI 与副脑 API 修复使用。
     *
     *  优先级：
     *  1. 后端透传的完整 stderr（build.done.error，g++ 原样输出）——不受前端日志 300 行裁剪影响；
     *  2. 构建日志里的全部 stderr 行（不再只挑 `error:`，否则 `undefined reference`、`note:`、
     *     以及 `|     ^~~` 这类定位行会被丢掉，AI 拿着残缺报错只能瞎改）；
     *  3. 兜底：全量日志。 */
    collectErrors(): string {
      const build = useBuildStore();
      const doneErr = (build.done?.error ?? "").trim();
      const stderr = build.logs
        .filter((l) => l.stream === "stderr")
        .map((l) => l.line.trim())
        .filter(Boolean)
        .join("\n");
      // 后端把完整 g++ 输出塞进 done.error，直接用它（最完整，含链接错误）
      if (doneErr.includes("g++ 编译失败")) return this.clipError(doneErr);
      if (stderr) {
        const head =
          doneErr && doneErr !== "编译失败，请查看错误日志" ? `${doneErr}\n` : "";
        return this.clipError(head + stderr);
      }
      if (doneErr) return this.clipError(doneErr);
      return this.clipError(
        build.logs
          .map((l) => l.line.trim())
          .filter(Boolean)
          .join("\n"),
      );
    },

    /** 报错裁剪：超长只丢**开头**，保留尾部——g++ 的结论（ld returned 1 / undefined reference）总在最后 */
    clipError(text: string, max = 12000): string {
      const t = text.trim();
      if (t.length <= max) return t;
      return `…（更早的报错已省略，以下为最后 ${max} 字）\n${t.slice(-max)}`;
    },

    beginCooldown(prompt: string) {
      const delay = COOLDOWN_MIN + Math.floor(Math.random() * (COOLDOWN_MAX - COOLDOWN_MIN));
      this.phase = "cooldown";
      this.countdown = Math.ceil(delay / 1000);
      this.updateCooldownStatus();
      useLogStore().push(
        "AGENT",
        `第 ${this.round} 轮：本轮未通过，${this.countdown} 秒后自动把问题回传网页…`,
        "warn",
      );
      this.ticker = setInterval(() => {
        if (this.countdown > 0) this.countdown -= 1;
        this.updateCooldownStatus();
      }, 1000);
      this.timer = setTimeout(() => {
        this.stopTimers();
        void this.sendRepair(prompt);
      }, delay);
    },

    updateCooldownStatus() {
      this.status = `第 ${this.round} 轮：本轮未通过，${this.countdown} 秒后自动回传网页…`;
    },

    async sendRepair(prompt: string) {
      if (this.mode !== "auto") return;
      if (!this.guardWebRequest()) return;
      this.phase = "waiting";
      this.status = `第 ${this.round} 轮：正在向网页发送修复指令…`;
      try {
        this.pendingPrompt = prompt; // 自愈成功后重发用
        useLogStore().push("WEB", `[RPA] 正在自动回传报错（第 ${this.round} 轮）…`, "ok");
        await api.sendWebPrompt(prompt);
        this.status = `第 ${this.round} 轮：已发送修复指令，等待网页输出…`;
        useLogStore().push("AGENT", `第 ${this.round} 轮：问题已回传网页，等待重写…`);
      } catch (e) {
        this.stop("failed", `发送修复指令失败：${errMsg(e)}`);
      }
    },

    /**
     * RPA 自愈：选择器失效 → 提取精简 DOM → 副脑 API 推导新选择器 → 落盘覆盖 → 重挂载 → 重发。
     * 防死循环：同一站点同一类型最多自愈 1 次（healTried）；成功返回 true（流程已续走）。
     */
    async tryHeal(kind: "input" | "reply"): Promise<boolean> {
      const log = useLogStore();
      // 生成中/刚有新增内容时绝不刷新 webview：自愈会重挂页面，直接把正在输出的回答毁掉。
      // 返回 true 表示「已处理（继续等）」，避免调用方误走 API 兜底。
      if (
        this.webGenerating ||
        (this.lastTextGrowthAt > 0 && Date.now() - this.lastTextGrowthAt < 8000)
      ) {
        log.push("WEB", "网页仍在生成/刚有新增内容，暂缓选择器自愈，继续等待回答", "warn");
        return true;
      }
      const webchat = useWebchatStore();
      const site = webchat.currentSite;
      const key = `${site}:${kind}`;
      if (this.healTried[key]) return false;
      this.healTried[key] = true;
      const label = kind === "input" ? "输入框" : "回复容器";
      log.push("WEB", `[RPA_FAILED] ${label}选择器失效，任务暂停，平台启动自愈…`, "err");
      const savedPhase = this.phase;
      this.phase = "paused";
      this.status = `🧠 自愈中：正在请求副脑修复${label}选择器…`;
      try {
        // 1. 提取精简 DOM（过滤脚本样式，≤5000 字符）
        const dom = await webchat.extractDom(10000);
        // 2. 副脑 API 推导新选择器并落盘覆盖（Rust heal_selector 一步到位）
        const r = await api.healSelector(site, kind, dom);
        log.push(
          "WEB",
          `[🧠 自愈] 网页发生改版，平台已自动修复选择器：${r.oldSelector || "(未知)"} → ${r.newSelector}`,
          "ok",
        );
        // 3. 关闭并重建子 Webview：新注入的桥接脚本带上修复后的选择器
        const err = await webchat.remount();
        if (err) throw new Error(err);
        this.webReady = false;
        if (!(await this.waitWebReady())) {
          throw new Error("重新挂载后桥接未就绪");
        }
        if (kind === "reply") {
          // 回复已生成在页面上：直接强制扫描抓取，不重复提问
          this.phase = "waiting";
          this.status = "自愈完成，正在从修复后的网页抓取回复…";
          await api.forceExtractWebCode();
          log.push("WEB", "自愈后已重新扫描页面，等待捕获回复", "ok");
        } else if (this.pendingPrompt) {
          // 输入框失效意味着原提示词未送达：自愈后重发同一条
          const prompt = this.pendingPrompt;
          this.pendingPrompt = "";
          if (!this.guardWebRequest()) return true;
          this.phase = "waiting";
          this.status = `第 ${this.round} 轮：自愈完成，已重新发送，等待网页输出…`;
          await api.sendWebPrompt(prompt);
          log.push("WEB", "自愈后已自动重发提示词，继续等待网页输出", "ok");
        } else {
          this.phase = savedPhase === "paused" ? "waiting" : savedPhase;
        }
        return true;
      } catch (e) {
        log.push(
          "WEB",
          `自愈失败：${errMsg(e)}。请手动检查网页是否改版，或在 adapters_override.json 中手动修正选择器`,
          "err",
        );
        this.phase = savedPhase;
        return false;
      }
    },

    /** 收起终态监控面板（success / failed / paused） */
    dismiss() {
      if (this.mode === "auto") return;
      this.phase = "idle";
      this.status = "待命：在中间网页提问即可开始";
      this.countdown = 0;
    },

    stopTimers() {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      if (this.ticker) {
        clearInterval(this.ticker);
        this.ticker = null;
      }
      if (this.transientTimer !== null) {
        clearTimeout(this.transientTimer);
        this.transientTimer = null;
      }
    },

    stop(phase: AgentPhase, status: string) {
      this.stopTimers();
      // 瞬态失败自愈：超时/断流/派发失败/格式误判绝不直接中止并退回手动，
      // 保留自动托管并自动重试（最多 2 次），把控制权强制拉回流水线。
      if (
        phase === "failed" &&
        this.originalRequirement &&
        this.transientRetries < 2 &&
        isTransientFailure(status)
      ) {
        this.transientRetries += 1;
        const n = this.transientRetries;
        this.phase = "waiting";
        this.countdown = 0;
        this.status = `⚠ ${status}；正在自动重试（${n}/2）…`;
        useLogStore().push("AGENT", `[WARN] ${status}，正在自动重试（${n}/2）…`, "warn");
        useOrchestratorStore().note("repairing");
        this.transientTimer = window.setTimeout(() => {
          this.transientTimer = null;
          // routeAndSend 的防重入看 mode：先复位再重发，重试期间会重新 arm 回 auto
          this.mode = "manual";
          void this.routeAndSend(this.originalRequirement);
        }, 2500);
        return;
      }
      this.mode = "manual";
      // 只有「任务成功」或「用户主动取消」才算本轮托管真正结束；
      // failed 只是当前轮失败，网页可能仍在生成代码，抓到后仍要恢复托管并编译。
      if (phase === "success" || phase === "paused") this.autoRunArmed = false;
      this.phase = phase;
      this.countdown = 0;
      this.status = status;
      // 自进化评估：任务失败且本轮用过自进化修复 → 记一败。失败即丢弃反思上下文，
      // 避免陈旧 selfEvoCtx 污染下一轮成功（顺带修掉潜在陈旧上下文误触发自进化）。
      if (phase === "failed" && this.selfEvoCtx) {
        this.selfEvoCtx = null;
        useEvoMetricsStore().noteLoss();
      }
      // 总控徽标同步：成功 / 中止 / 暂停 由执行智能体回报给 Orchestrator
      const orch = useOrchestratorStore();
      if (phase === "success") orch.note("done");
      else if (phase === "failed") orch.note("aborted");
      else if (phase === "paused") orch.note("idle");
      // 构建彻底失败（含队列熔断）：弹系统通知提醒用户回来看日志
      if (phase === "failed") {
        void notifyBuildResult(false, 0);
      }
      // 队列中某个任务彻底失败：停止并清空队列，避免错误连环扩散
      if (phase === "failed" && this.queue.length > 0) {
        useLogStore().push(
          "QUEUE",
          `当前任务失败，队列已停止（剩余 ${this.queue.length} 个任务已清空）`,
          "err",
        );
        this.clearQueue();
      }
    },
  },
});
