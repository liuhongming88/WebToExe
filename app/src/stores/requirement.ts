// 需求理解（像人一样先听懂再动手）：
//   自然语言需求 → 结构化（目标 / 交付形态 / 语言 / GUI / 依赖 / 网络）
//   → 能力探测（Qt / OpenCV / FFmpeg / 重型系统依赖）
//   → 三态决策（可用 / 可降级 / 阻断）
//   → 注入 Prompt 环境契约，并把编译报错归因回依赖清单。
//
// 这里只做「理解与决策」，不阻断发送：卡片是提示，Prompt 才是实际约束。
import { defineStore } from "pinia";
import { api, type ExtEnvInfo } from "../api/invoke";
import { useSkillsStore, type CodeLanguage } from "./skills";

/** 能力三态：available = 直接可用；pending = 等待用户决定部署还是降级；degradable = 已同意降级；blocked = 环境阻断 */
export type CapState = "available" | "pending" | "degradable" | "blocked";

export interface CapCheck {
  id: string;
  name: string;
  state: CapState;
  /** 探测结果（为什么可用 / 为什么不可用） */
  detail: string;
  /** 平台将采用的做法（可用路径 / 降级方案 / 阻断提示） */
  plan: string;
  /** 降级时是否硬性禁止引用该依赖（默认 true；可先尝试、失败再降级的设 false） */
  forbid?: boolean;
}

export interface RequirementSpec {
  goal: string;
  language: CodeLanguage;
  deliverable: string;
  gui: boolean;
  deps: string[];
  checks: CapCheck[];
  /** 编译期归因出来的补充说明（缺头文件 / 已配置但仍失败等） */
  notes: string[];
  feasibility: CapState;
}

export interface BuildDepNote {
  /** 是否有新信息（新依赖 / 新备注 / 状态变化），有则下一轮 Prompt 需要更新 */
  touched: boolean;
  /** 命中的依赖里是否包含已配置环境 */
  configured: boolean;
  /** 是否触发了降级 */
  degraded: boolean;
  names: string[];
}

interface EnvState {
  qt: boolean;
  opencv: boolean;
  ffmpeg: boolean;
  whisper: boolean;
  qtRoot: string;
  opencvRoot: string;
  ffmpegRoot: string;
}

/** 需要用户决定「部署 or 降级」的重型依赖（前端弹窗用） */
export interface DeployAsk {
  /** 依赖 id（opencv / ffmpeg / whisper） */
  id: string;
  /** 展示名（OpenCV 图像处理库 …） */
  name: string;
  /** install_missing_env 的 libName（opencv / ffmpeg / whisper.cpp） */
  libName: string;
  /** 预估大小（MB），未知省略 */
  sizeMB?: number;
}

/** 降级 Prompt 话术：只有用户明确拒绝部署时才允许出现 */
export const DEGRADE_RULE =
  "用户当前环境缺少该库且拒绝部署。请写出 UI 完整、但用占位逻辑模拟该库功能的代码，并在界面标明[演示模式]。";

const DEP_META: Record<string, { name: string; kind: "env" | "heavy" }> = {
  qt: { name: "Qt6 桌面框架", kind: "env" },
  opencv: { name: "OpenCV 图像处理库", kind: "env" },
  ffmpeg: { name: "FFmpeg 音视频库", kind: "env" },
  wasapi: { name: "WASAPI 系统音频捕获（COM 接口）", kind: "heavy" },
  whisper: { name: "Whisper 语音识别模型", kind: "heavy" },
};

const HTML_RE =
  /\b(html|css|javascript?|typescript)\b|\b(h5|前端|网页|web\s*app|webapp|web\s*game|小游戏|手机游戏|安卓|apk|webview|canvas|画布|3d|特效|打地鼠)\b/i;
const PY_RE = /\bpython\b|\.py\b|爬虫|pyinstaller/i;
const GUI_RE = /(窗口|界面|按钮|gui|可视化|窗体|对话框|桌面程序|桌面应用)/i;
const NET_RE = /(联网|网络请求|http|https|下载|爬虫|socket|websocket|请求接口|接口调用|api\s*调用)/i;

/** 依赖探测规则（顺序稳定，便于卡片展示） */
const DEP_RULES: Array<{ id: string; re: RegExp }> = [
  { id: "qt", re: /(qt6?|qt\s*quick|qwidget|qapplication|qml)/i },
  { id: "opencv", re: /(opencv|cv::|图像识别|人脸识别|视觉识别|车牌识别)/i },
  {
    id: "ffmpeg",
    re: /(ffmpeg|libavcodec|libavformat|libavutil|libswscale|视频转码|音视频转码|视频抽帧|录像转码)/i,
  },
  {
    id: "wasapi",
    re: /(wasapi|mmdeviceapi|audioclient|音频捕获|音频采集|采集系统声音|系统音频|声卡|录音|麦克风|loopback)/i,
  },
  { id: "whisper", re: /(whisper|语音识别|语音转文字|语音转写|转写文字)/i },
];

/** 当前语言：手动锁定技能时尊重用户选择；自动模式按需求嗅探 */
export function detectRequirementLanguage(text: string, locked?: CodeLanguage): CodeLanguage {
  if (locked) return locked;
  if (HTML_RE.test(text)) return "html";
  if (PY_RE.test(text)) return "python";
  return "cpp";
}

// ---------- 意图自动路由（Intent Routing）：小白说大白话，平台自己挑引擎 ----------
/** 路由结论：h5 = 视觉/网页优先；cpp = 原生代码；conflict = 两类词同时命中（视觉优先） */
export type TechIntent = "h5" | "cpp" | "conflict";

export interface TechIntentResult {
  /** null = 两类倾向词都没命中，交回原来的加权技能匹配 */
  intent: TechIntent | null;
  /** 命中的倾向词（日志里告诉用户「因为你说要 XX」） */
  words: string[];
}

interface IntentWordRule {
  word: string;
  re: RegExp;
}

/** H5 / 美化倾向词：命中即认为用户更在意「好看」，应当走网页渲染而不是原生重绘 */
const H5_INTENT_RULES: IntentWordRule[] = [
  { word: "好看", re: /好看/ },
  { word: "漂亮", re: /漂亮/ },
  { word: "炫酷", re: /炫酷/ },
  { word: "3D", re: /3\s*d/i },
  { word: "大屏", re: /大屏/ },
  { word: "动画", re: /动画/ },
  { word: "小游戏", re: /小游戏/ },
  { word: "网页", re: /网页/ },
  { word: "App", re: /(?<![a-z])app(?![a-z])/i },
  { word: "渐变", re: /渐变/ },
  { word: "霓虹", re: /霓虹/ },
];

/** C++ / 原生倾向词：命中即认为用户明确要原生实现 */
const CPP_INTENT_RULES: IntentWordRule[] = [
  { word: "C++", re: /c\+\+/i },
  { word: "cpp", re: /(?<![a-z])cpp(?![a-z])/i },
  { word: "原生", re: /原生/ },
  { word: "控制台", re: /控制台/ },
  { word: "黑框", re: /黑框/ },
  { word: "算法", re: /算法/ },
  { word: "底层", re: /底层/ },
  { word: "Win32", re: /win\s*32/i },
];

/**
 * 技术栈意图识别：只做关键词判定，不调用大模型（发送前必须零延迟）。
 * 两类词同时命中返回 conflict，由调用方执行「视觉优先」降维。
 */
export function detectTechIntent(text: string): TechIntentResult {
  const t = text.trim();
  if (!t) return { intent: null, words: [] };
  const hit = (rules: IntentWordRule[]) =>
    rules.filter((r) => r.re.test(t)).map((r) => r.word);
  const h5 = hit(H5_INTENT_RULES);
  const cpp = hit(CPP_INTENT_RULES);
  if (h5.length && cpp.length) return { intent: "conflict", words: [...h5, ...cpp] };
  if (h5.length) return { intent: "h5", words: h5 };
  if (cpp.length) return { intent: "cpp", words: cpp };
  return { intent: null, words: [] };
}

// ---------- 前置意图路由 v2：明确区分「桌面大屏」与「移动端 H5」----------
// 需求必须在「落盘前」定好技能与产物目标，绝不能等抓取到代码后才事后切换
// （事后 content 嗅探会把大屏 HTML 误判成 mobile_web → 错误打包成安卓 APK）。

/** 桌面网页大屏 / 看板 / Dashboard / 可视化 / H5 意图词：命中即强制走桌面 Web 套壳（web_exe → .exe） */
export const BOARD_INTENT_RE =
  /(数据大屏|可视化大屏|监控大屏|大屏|数据可视化|可视化看板|数据看板|看板|驾驶舱|指挥中心|报表看板|dashboard|bi\s*看板|网页|h5|可视化)/i;

/** 明确移动端意图词：只有命中才允许 html_apk 打包成安卓 APK */
export const MOBILE_INTENT_RE =
  /(手机|安卓|android|apk|手机端|移动端|(?<![a-z])app(?![a-z]))/i;

/** 分析/检查现有项目代码的意图词（命中后：自动注入本地项目源码 + 纯文本回复不判闲聊、不编译） */
export const ANALYZE_INTENT_RE =
  /((项目|代码|源码|工程|仓库|repo)(怎么样|如何|情况|状态|结构|概览|介绍|好不好|健康)|code\s*review|代码(评审|审查|走查|体检))|(分析|检查|评估|审阅|看下|看看|看一下|了解|熟悉)(一下|下|看)?(当前|这个|我的)?(项目|代码|源码|工程|仓库|repo)?/i;

/**
 * 是否「分析/检查现有代码」意图。
 * 关键：与「写/做 XX」构建意图区分——「帮我分析下这个项目」是分析；
 * 「写个代码分析工具」是构建（以写/做/实现等构建动词开头的请求绝不判为分析）。
 */
export function isAnalyzeIntent(text: string): boolean {
  const t = String(text || "").trim();
  if (!t) return false;
  // 明确以构建动词开头的请求（写/做/实现/开发/制作/构建/生成/创建/搭/搞）→ 构建意图，排除
  if (/^(帮我|请|麻烦|我想|我要|求|现在|马上|立刻|先)?\s*(写|做|实现|开发|制作|构建|生成|创建|搭|搞)/i.test(t))
    return false;
  return ANALYZE_INTENT_RE.test(t);
}

export interface WebTargetPick {
  target: string;
  /** 给用户看的 [Router] 提示文案 */
  msg: string;
  /** 命中的意图词 */
  words: string[];
}

/**
 * 网页类需求的产物目标解析（发送前，零延迟）：
 * - 明确移动端（手机/安卓/App/apk）→ mobile_web（html_apk → 安卓 APK）；
 * - 桌面大屏/看板/可视化/H5 → bigdata_dashboard（web_exe → Windows 桌面 .exe），
 *   大屏需求绝不静默落回移动端技能，防止「抓到大屏却打包成 APK」；
 * - 未命中（通用视觉需求）→ 由调用方按「桌面优先」兜底。
 */
export function resolveWebTarget(requirement: string, available: string[]): WebTargetPick | null {
  const has = (n: string) => available.includes(n);
  const mobile = requirement.match(MOBILE_INTENT_RE);
  const board = requirement.match(BOARD_INTENT_RE);
  if (mobile && has("mobile_web")) {
    return {
      target: "mobile_web",
      msg: "[Router] 检测到移动端需求，已为您切换至 H5 移动端打包引擎（安卓 APK）。",
      words: [mobile[0]],
    };
  }
  if (board && has("bigdata_dashboard")) {
    return {
      target: "bigdata_dashboard",
      msg: "[Router] 检测到网页大屏需求，已自动为您切换至桌面端 Web 套壳编译引擎。",
      words: [board[0]],
    };
  }
  if (board && has("mobile_web")) {
    return {
      target: "mobile_web",
      msg: "[Router] 检测到网页大屏需求，但本机未安装「大数据大屏」桌面技能，暂用移动端 H5 技能（产物为 APK，建议安装大屏技能）。",
      words: [board[0]],
    };
  }
  return null;
}

/** 从需求文本探测依赖 id（去重） */
export function detectRequirementDeps(text: string): string[] {
  const out: string[] = [];
  for (const rule of DEP_RULES) {
    if (rule.re.test(text) && !out.includes(rule.id)) out.push(rule.id);
  }
  return out;
}

/** 交付形态（给用户看的通俗说法）；skill 用于区分「桌面大屏」与「通用 H5」 */
export function deliverableOf(language: CodeLanguage, gui: boolean, skill = ""): string {
  if (language === "html") {
    // 桌面大屏 / 看板技能 → 明确是 Windows 桌面 Web 应用（.exe），不再含含糊糊说成「手机 APK / 桌面 Web」
    if (/bigdata|dashboard/i.test(skill)) return "Windows 桌面 Web 大屏应用（.exe）";
    return "单文件 H5（手机 APK / Windows 桌面 Web 应用）";
  }
  if (language === "python") return "Windows 可执行程序（PyInstaller 打包 .exe）";
  return gui ? "Windows 桌面程序（原生 GUI，.exe）" : "Windows 控制台程序（.exe）";
}

/** 能力探测 → 三态决策：按语言给出每条依赖的实际做法
 *  degradeMissing=true 表示用户已同意（或设置里强制）降级，缺库直接判 degradable；
 *  否则缺库判 pending —— 先问用户要不要部署，绝不默认阉割功能。 */
export function buildCapChecks(
  language: CodeLanguage,
  deps: string[],
  env: EnvState,
  network: boolean,
  degradeMissing = false,
): CapCheck[] {
  const checks: CapCheck[] = [];
  const push = (c: CapCheck) => checks.push(c);

  for (const id of deps) {
    const meta = DEP_META[id];
    if (!meta) continue;
    if (language === "html") {
      if (id === "qt") continue; // H5 不涉及 Qt
      const how =
        id === "opencv"
          ? "改用 Canvas / 纯 JavaScript 实现同等效果，禁止引用任何外部库"
          : id === "ffmpeg"
            ? "改用浏览器内置视频/音频能力与纯 JS 处理，禁止外部转码库"
            : "用浏览器内置 Web Audio / 文本模拟，禁止加载模型文件或调用本地 COM";
      push({
        id,
        name: meta.name,
        state: "degradable",
        detail: "H5 产物必须离线可用，不能引用本地库或模型",
        plan: how,
      });
      continue;
    }
    if (language === "python") {
      if (id === "qt") {
        push({
          id,
          name: meta.name,
          state: "degradable",
          detail: "Python 端只允许标准库与 tkinter 文字/简单界面",
          plan: "改用 tkinter 或文字菜单实现，禁止 PySide/PyQt",
        });
        continue;
      }
      push({
        id,
        name: meta.name,
        state: "degradable",
        detail: "Python 打包只使用标准库，第三方库无法随 exe 稳定携带",
        plan: "改用标准库模拟同等逻辑，禁止 import 该第三方库",
      });
      continue;
    }
    // C++ 语言
    if (id === "qt") {
      push({
        id,
        name: meta.name,
        state: env.qt ? "available" : "blocked",
        detail: env.qt ? `已配置：${env.qtRoot}` : "当前未配置 Qt 环境",
        plan: env.qt
          ? "使用已配置的 Qt6 环境，编译自动注入 include/lib 路径"
          : "自动模式会改用 Win32 原生 GUI；也可到「设置 → 环境向导」配置 Qt 后重发",
      });
      continue;
    }
    if (id === "opencv") {
      push({
        id,
        name: meta.name,
        state: env.opencv ? "available" : degradeMissing ? "degradable" : "pending",
        detail: env.opencv ? `已配置：${env.opencvRoot}` : "本地 toolchains/ 未部署 OpenCV",
        plan: env.opencv
          ? "使用已配置的 OpenCV，编译自动注入 -I/-L 与导入库"
          : degradeMissing
            ? DEGRADE_RULE
            : "等待用户决定：一键部署 OpenCV（约 95MB）后使用真实图像处理能力",
      });
      continue;
    }
    if (id === "ffmpeg") {
      push({
        id,
        name: meta.name,
        state: env.ffmpeg ? "available" : degradeMissing ? "degradable" : "pending",
        detail: env.ffmpeg ? `已配置：${env.ffmpegRoot}` : "本地 toolchains/ 未部署 FFmpeg",
        plan: env.ffmpeg
          ? "使用已配置的 FFmpeg，编译自动注入 -I/-L 与导入库"
          : degradeMissing
            ? DEGRADE_RULE
            : "等待用户决定：一键部署 FFmpeg（约 80MB）后使用真实音视频能力",
      });
      continue;
    }
    if (id === "wasapi") {
      push({
        id,
        name: meta.name,
        state: "available",
        detail: "Windows 自带 WASAPI；平台会自动补 ole32 / uuid / mmdevapi / ksuser / avrt，并在需要时启用 INITGUID",
        plan: "按标准 COM 方式实现即可；链接库与 IID 符号由平台自动补齐，无需手写 -l 参数",
        forbid: false,
      });
      continue;
    }
    if (id === "whisper") {
      push({
        id,
        name: meta.name,
        state: env.whisper ? "available" : degradeMissing ? "degradable" : "pending",
        detail: env.whisper
          ? "头文件/库已部署到 toolchains/"
          : "本地 toolchains/ 未部署 whisper.cpp；模型文件仍需另行导入",
        plan: env.whisper
          ? "使用已部署的 whisper.cpp，编译自动注入 -I/-L；模型缺失时保留演示模式兜底"
          : degradeMissing
            ? DEGRADE_RULE
            : "等待用户决定：一键部署 whisper.cpp 头文件与库，模型文件可之后再导入",
        forbid: false,
      });
    }
  }

  if (network) {
    if (language === "html") {
      push({
        id: "network",
        name: "网络请求",
        state: "degradable",
        detail: "H5 产物要求完全离线，不能依赖任何网络接口",
        plan: "全部逻辑本地实现，禁止 fetch/XHR 请求外部服务",
      });
    } else if (language === "cpp") {
      push({
        id: "network",
        name: "网络请求",
        state: "available",
        detail: "平台已自动链接 WinSock（-lws2_32）",
        plan: "可使用 <winsock2.h> / <ws2tcpip.h>，无需手写链接参数",
      });
    } else {
      push({
        id: "network",
        name: "网络请求",
        state: "available",
        detail: "Python 标准库自带 urllib / socket",
        plan: "只使用标准库 urllib / socket，禁止 requests 等第三方库",
      });
    }
  }
  return checks;
}

/** 三态汇总：阻断 > 待部署 > 可降级 > 可用 */
export function feasibilityOf(checks: CapCheck[]): CapState {
  if (checks.some((c) => c.state === "blocked")) return "blocked";
  if (checks.some((c) => c.state === "pending")) return "pending";
  if (checks.some((c) => c.state === "degradable")) return "degradable";
  return "available";
}

function goalSummary(goal: string): string {
  const t = goal.replace(/\s+/g, " ").trim();
  return t.length > 200 ? `${t.slice(0, 200)}…` : t;
}

/** 外部模型缺失时的降维编译约束：保证没有模型也能编译、启动并显示 UI */
export const MODEL_FALLBACK_RULE = [
  "【外部模型降维 · 编译期硬约束】",
  "如果代码依赖外部模型/权重文件（ggml-*.bin、*.gguf、*.onnx、*.pt、*.tflite、*.safetensors 等）：",
  "① 启动时先检测模型是否存在；缺失就进入内置演示模式（示例文本 / 演示数据 / 进度条），UI 与按钮必须完整可用；",
  "② 绝不能因缺模型而编译失败、启动崩溃或直接退出；真实模型代码路径保留并隔离；",
  "③ 界面明确提示「演示模式（未检测到模型文件）」；",
  "④ 禁止把模型二进制写死进源码，也禁止依赖平台自动下载超大模型。",
].join("\n");

/** 生成给 AI 的环境契约：替代过去「一刀切」的重型依赖拦截 */
export function buildPromptBlock(spec: RequirementSpec): string {
  const lines = [
    "【需求理解 · 环境契约（平台已完成能力探测，必须严格遵守）】",
    `目标：${goalSummary(spec.goal)}`,
    `交付形态：${spec.deliverable}`,
  ];
  const avail = spec.checks.filter((c) => c.state === "available");
  const degraded = spec.checks.filter((c) => c.state === "degradable");
  const blocked = spec.checks.filter((c) => c.state === "blocked");
  if (avail.length) {
    lines.push(`已确认可用：${avail.map((c) => c.name).join("、")}（按现有约束正常使用）`);
  }
  // 降级只可能来自「用户点了强制降级」或「设置里强制降级」，话术必须如实说明，避免模型自行阉割
  for (const c of degraded) {
    lines.push(
      c.forbid === false
        ? `降级 · ${c.name}：${DEGRADE_RULE}`
        : `降级 · ${c.name}：${DEGRADE_RULE}；禁止 #include 其头文件、禁止调用其 API/COM 接口。`,
    );
  }
  for (const c of blocked) {
    lines.push(`环境阻断 · ${c.name}：${c.plan}；禁止依赖该能力，输出不依赖它的替代实现。`);
  }
  if (spec.notes.length) {
    lines.push(`平台备注：${spec.notes.join("；")}`);
  }
  return lines.join("\n");
}

const LS_DEPLOYED = "webtoexe.dep.deployed";
const LS_FORCE_DEGRADE = "webtoexe.dep.forceDegrade";

/** 部署弹窗的决策回调：analyze 会挂起等待用户点「部署」或「强制降级」 */
let deployResolver: ((choice: "deploy" | "degrade") => void) | null = null;

/** 依赖 id → install_missing_env 入参（与 Rust header_for_lib 的 libName 对齐） */
const DEPLOY_META: Record<string, { libName: string; sizeMB?: number }> = {
  opencv: { libName: "opencv", sizeMB: 95 },
  ffmpeg: { libName: "ffmpeg", sizeMB: 80 },
  whisper: { libName: "whisper.cpp" },
};

/** 读取已一键部署成功的依赖 id（跨会话记忆，避免重复询问） */
function readDeployed(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_DEPLOYED) ?? "[]");
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export const useRequirementStore = defineStore("requirement", {
  state: () => ({
    spec: null as RequirementSpec | null,
    /** 卡片展开/收起（新需求自动展开） */
    visible: true,
    qtReady: false,
    opencvReady: false,
    ffmpegReady: false,
    qtRoot: "",
    opencvRoot: "",
    ffmpegRoot: "",
    /** 最近一次编译失败命中的依赖 id（熔断提示只说这些，避免张冠李戴） */
    lastFailIds: [] as string[],
    /** 设置里的「强制降级」总开关：默认关 —— 第一反应永远是帮用户装环境 */
    forceDegrade: localStorage.getItem(LS_FORCE_DEGRADE) === "1",
    /** 本轮任务用户在弹窗里选择了「强制降级」（只影响当前任务） */
    degradeOnce: false,
    /** 已通过一键部署装好的依赖 id */
    deployed: readDeployed(),
    /** 正在等待用户决策的部署请求（null = 无） */
    deployAsk: null as DeployAsk | null,
  }),
  getters: {
    promptBlock: (s): string => (s.spec ? buildPromptBlock(s.spec) : ""),
    /** 是否允许向 Prompt 注入降级约束：设置总开关 或 本轮明确选择降级 */
    shouldDegrade: (s): boolean => s.forceDegrade || s.degradeOnce,
    /** Qt 被阻断：发送前可据此把 cpp_qt 技能降级为 Win32 GUI */
    qtUnavailable: (s): boolean => {
      const qt = s.spec?.checks.find((c) => c.id === "qt");
      return !!qt && qt.state === "blocked";
    },
    /** 熔断时的友好提示：区分「环境已配置但不通」与「环境缺失」 */
    fuseHint: (s): string => {
      const failed = (s.spec?.checks ?? []).filter((c) => s.lastFailIds.includes(c.id));
      const blocked = failed.find((c) => c.state === "blocked");
      if (blocked) return `${blocked.name} 当前不可用（${blocked.detail}），建议先配置环境或改用替代方案。`;
      const env = failed.find((c) => DEP_META[c.id]?.kind === "env" && c.state === "available");
      if (env) {
        return `${env.name} 环境已配置但仍无法编译，请检查环境路径，或导出代码到 Visual Studio 继续开发。`;
      }
      if (failed.length) {
        return `${failed.map((c) => c.name).join("、")} 无法在当前环境编译，建议配置环境或导出到 Visual Studio 继续开发。`;
      }
      return "该需求依赖高级系统库，当前平台暂不支持。建议使用 Visual Studio 或补充本地环境后编译。";
    },
  },
  actions: {
    envState(): EnvState {
      const has = (id: string) => this.deployed.includes(id);
      return {
        qt: this.qtReady,
        opencv: this.opencvReady || has("opencv"),
        ffmpeg: this.ffmpegReady || has("ffmpeg"),
        whisper: has("whisper"),
        qtRoot: this.qtRoot,
        opencvRoot: this.opencvRoot || (has("opencv") ? "toolchains/（一键部署）" : ""),
        ffmpegRoot: this.ffmpegRoot || (has("ffmpeg") ? "toolchains/（一键部署）" : ""),
      };
    },

    /** 按当前环境 + 降级决策重建能力清单（部署 / 降级 / 切语言后立即生效） */
    rebuildChecks(): void {
      const spec = this.spec;
      if (!spec) return;
      const checks = buildCapChecks(
        spec.language,
        spec.deps,
        this.envState(),
        NET_RE.test(spec.goal),
        this.shouldDegrade,
      );
      this.spec = { ...spec, checks, feasibility: feasibilityOf(checks) };
    },

    /**
     * 前置环境嗅探：缺库时挂起当前任务，等用户在部署弹窗里做选择。
     * 返回 "deploy" = 用户要装环境（调用方随后按真实环境重建清单）；
     * 返回 "degrade" = 用户拒绝部署（调用方标记本轮降级）。
     */
    askDeploy(check: CapCheck): Promise<"deploy" | "degrade"> {
      const meta = DEPLOY_META[check.id] ?? { libName: check.id };
      this.deployAsk = {
        id: check.id,
        name: check.name,
        libName: meta.libName,
        sizeMB: meta.sizeMB,
      };
      return new Promise((resolve) => {
        deployResolver = resolve;
      });
    },

    /** 部署弹窗回传用户选择（只负责唤醒挂起的 analyze，不直接改环境） */
    answerDeploy(choice: "deploy" | "degrade"): void {
      this.deployAsk = null;
      const fn = deployResolver;
      deployResolver = null;
      fn?.(choice);
    },

    /** 一键部署成功：记住该库已就位，按新环境重建清单（此后按真实完整代码编译，绝不降级） */
    markDeployed(id: string): void {
      if (!this.deployed.includes(id)) {
        this.deployed = [...this.deployed, id];
        localStorage.setItem(LS_DEPLOYED, JSON.stringify(this.deployed));
      }
      this.rebuildChecks();
    },

    /** 用户拒绝部署：本轮改为降级，重建清单让下一轮 Prompt 带上降级约束 */
    markDegraded(): void {
      this.degradeOnce = true;
      this.rebuildChecks();
    },

    /** 设置页「强制降级」开关（默认关：优先引导部署环境） */
    setForceDegrade(on: boolean): void {
      this.forceDegrade = on;
      localStorage.setItem(LS_FORCE_DEGRADE, on ? "1" : "0");
      this.rebuildChecks();
    },

    /**
     * 分析需求：结构化 + 能力探测 + 三态决策。
     * langOverride 用于开发者模式（语言由终端选择，而不是从文本推断）。
     */
    async analyze(text: string, langOverride?: CodeLanguage): Promise<void> {
      const clean = text.trim();
      if (!clean) {
        this.spec = null;
        return;
      }
      // 新需求 = 新决策：上一轮弹窗里的「强制降级」不延续（设置总开关除外）
      this.degradeOnce = false;
      let ext: ExtEnvInfo[] = [];
      let qt: { qtRoot: string } | null = null;
      try {
        ext = await api.getExtEnvs();
      } catch {
        ext = [];
      }
      try {
        qt = await api.getQtEnv();
      } catch {
        qt = null;
      }
      const ocv = ext.find((e) => e.id === "opencv");
      const ff = ext.find((e) => e.id === "ffmpeg");
      this.qtReady = !!qt?.qtRoot;
      this.qtRoot = qt?.qtRoot ?? "";
      this.opencvReady = ocv?.configured === true;
      this.opencvRoot = ocv?.root ?? "";
      this.ffmpegReady = ff?.configured === true;
      this.ffmpegRoot = ff?.root ?? "";

      const skills = useSkillsStore();
      const language =
        langOverride ?? (skills.mode === "manual" ? skills.language : detectRequirementLanguage(clean));
      const deps = detectRequirementDeps(clean);
      const gui = language === "cpp" && GUI_RE.test(clean);
      const network = NET_RE.test(clean);
      const checks = buildCapChecks(language, deps, this.envState(), network, this.shouldDegrade);
      this.spec = {
        goal: clean,
        language,
        deliverable: deliverableOf(language, gui),
        gui,
        deps,
        checks,
        notes: [],
        feasibility: feasibilityOf(checks),
      };
      this.lastFailIds = [];
      // 正常分析完成后默认收起：只在右侧保留一条窄条，绝不挤压代码预览区
      this.visible = false;
      // 前置环境嗅探（核心顺序）：缺库先挂起任务问用户「部署 or 降级」，
      // 绝不默认注入降级约束；只有用户拒绝部署（或设置里强制降级）才允许阉割代码。
      const pending = checks.find((c) => c.state === "pending");
      if (pending && !this.shouldDegrade) {
        const choice = await this.askDeploy(pending);
        if (choice === "deploy") this.markDeployed(pending.id);
        else this.markDegraded();
      }
    },

    /** 技能路由完成后校正语言（自动模式可能把需求判成 H5 / Python） */
    applyLanguage(language: CodeLanguage): void {
      const spec = this.spec;
      if (!spec || spec.language === language) return;
      const skillName = useSkillsStore().current;
      const checks = buildCapChecks(
        language,
        spec.deps,
        this.envState(),
        NET_RE.test(spec.goal),
        this.shouldDegrade,
      );
      this.spec = {
        ...spec,
        language,
        gui: language === "cpp" && GUI_RE.test(spec.goal),
        deliverable: deliverableOf(language, language === "cpp" && GUI_RE.test(spec.goal), skillName),
        checks,
        feasibility: feasibilityOf(checks),
      };
    },

    /** 构建时直接报「环境未配置」：把对应依赖标为阻断，并给出配置指引 */
    markEnvMissing(code: string): void {
      const spec = this.spec;
      if (!spec) return;
      const ids = code === "MISSING_QT_ENV" ? ["qt"] : ["opencv", "ffmpeg"];
      let changed = false;
      const checks = spec.checks.map((c) => {
        if (!ids.includes(c.id)) return c;
        changed = true;
        return {
          ...c,
          state: "blocked" as CapState,
          detail: "构建阶段检测到该环境未配置",
          plan: `请到「设置 → 环境向导」配置 ${DEP_META[c.id]?.name ?? c.id} 后重新发送需求`,
        };
      });
      if (!changed) return;
      const note = `构建时检测到环境未配置（${code}），已暂停自动重试`;
      const notes = spec.notes.includes(note) ? spec.notes : [...spec.notes, note];
      this.spec = { ...spec, checks, notes, feasibility: feasibilityOf(checks) };
      this.visible = true;
    },

    /**
     * 编译报错归因：缺头文件 / undefined reference → 反查依赖清单。
     * 已配置 → 说明平台会自动补 -I/-L；未配置 → 切换降级方案，下一轮 Prompt 生效。
     */
    noteBuildError(detail: string): BuildDepNote {
      const spec = this.spec;
      const empty: BuildDepNote = { touched: false, configured: false, degraded: false, names: [] };
      if (!spec || !detail.trim()) return empty;

      const found = new Set<string>();
      if (/opencv2\//i.test(detail) || /undefined reference to `[^\n]*cv::/i.test(detail)) {
        found.add("opencv");
      }
      if (/libav(codec|format|util|swscale)|undefined reference to `[^\n]*av(codec|format|util)_/i.test(detail)) {
        found.add("ffmpeg");
      }
      if (/mmdeviceapi|audioclient|IAudioClient|IMMDevice/i.test(detail)) found.add("wasapi");
      if (/whisper\.h|whisper_|undefined reference to `[^\n]*whisper/i.test(detail)) found.add("whisper");
      if (/QtCore|QtWidgets|QtGui|QApplication|QWidget|undefined reference to `[^\n]*Q[A-Z]/i.test(detail)) {
        found.add("qt");
      }

      // 未命中的缺失头文件：交给平台依赖自寻址，卡片只做备注
      if (found.size === 0) {
        const missing = [...detail.matchAll(/fatal error:\s*([^\s:]+):\s*No such file or directory/gi)].map(
          (m) => m[1],
        );
        const header = missing.find((h) => !/opencv2|libav|whisper|mmdeviceapi|audioclient/i.test(h));
        if (!header) return empty;
        const note = `缺失头文件 ${header}：平台会先自动寻址下载 MinGW 兼容包，失败后再降级`;
        if (spec.notes.includes(note)) return empty;
        this.spec = { ...spec, notes: [...spec.notes, note] };
        this.visible = true;
        return { touched: true, configured: false, degraded: false, names: [header] };
      }

      const names: string[] = [];
      let configured = false;
      let degraded = false;
      let touched = false;
      this.lastFailIds = [...found];
      const notes = [...spec.notes];
      const pushNote = (note: string) => {
        if (notes.includes(note)) return;
        notes.push(note);
        touched = true;
      };

      for (const id of found) {
        const meta = DEP_META[id];
        if (!meta) continue;
        names.push(meta.name);
        const isConfigured =
          (id === "qt" && this.envState().qt) ||
          (id === "opencv" && this.envState().opencv) ||
          (id === "ffmpeg" && this.envState().ffmpeg) ||
          (id === "whisper" && this.envState().whisper);
        if (isConfigured) {
          configured = true;
          pushNote(`${meta.name} 环境已配置：编译会自动追加 include/lib，若仍缺头文件请检查环境路径`);
        } else {
          degraded = true;
          // 后置兜底顺序：编译器报缺库 → 先暂停降级，等部署弹窗（missing_env_detected）问用户；
          // 用户点「强制降级」后 markDegraded() 会把这里改成真正的降级约束。
          pushNote(`${meta.name} 不可用：已暂停降级，先询问是否一键部署环境`);
        }
      }

      const deps = [...new Set([...spec.deps, ...found])];
      const checks = buildCapChecks(
        spec.language,
        deps,
        this.envState(),
        NET_RE.test(spec.goal),
        this.shouldDegrade,
      );
      const feasibility = feasibilityOf(checks);
      if (
        notes.length !== spec.notes.length ||
        deps.length !== spec.deps.length ||
        feasibility !== spec.feasibility
      ) {
        this.spec = { ...spec, deps, checks, notes, feasibility };
        this.visible = true;
        touched = true;
      }
      return { touched, configured, degraded, names };
    },

    clear(): void {
      this.spec = null;
      this.visible = false;
      this.lastFailIds = [];
    },
  },
});
