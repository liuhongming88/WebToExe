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
import { api, errMsg, type RouteResult } from "../api/invoke";
import {
  onWebAiCode,
  onWebAiStatus,
  onWebAiUserPrompt,
  type WebAiCode,
  type WebAiStatus,
  type WebAiUserPrompt,
} from "../api/events";
import { useBuildStore, type BuildStage } from "./build";
import { useIngestStore } from "./ingest";
import { useLogStore } from "./log";
import { useProjectStore } from "./project";
import { usePreviewStore, diffSummary } from "./preview";
import { useRuntimeStore } from "./runtime";
import { useSkillsStore } from "./skills";
import { useToastStore } from "./toast";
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

/** 最高重试轮次：5 轮后网页版仍搞不定就退出 */
const MAX_ROUNDS = 5;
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
      title: ok ? "WebToExe 构建完成" : "WebToExe 构建失败",
      body: ok
        ? `✅ WebToExe 构建完成：共 ${successCount} 个任务成功。`
        : "❌ WebToExe 构建失败：请返回查看日志。",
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

/**
 * 三级降级第 1 级：网页 RPA 副脑问答。
 * 返回 null 表示该通道不可用或超时（已打黄字警告），调用方继续走 API → 本地正则降级链。
 */
async function rpaAsk(instruction: string): Promise<string | null> {
  let cfg;
  try {
    cfg = await api.getBrainConfig();
  } catch {
    return null;
  }
  if (!cfg.enabled || cfg.engine === "api") return null;
  const webchat = useWebchatStore();
  if (!webchat.mounted) return null;
  try {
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
 * 命中顺序：H5 → Qt → Win32 GUI → Python；全部未命中兜底 C++ 控制台。
 *
 * HTML/CSS/网页相关需求一律优先走 mobile_web：这是最容易被误判成 C++ 的品类，
 * 所以规则放在最前面，并覆盖尽可能多的关键词变体。
 */
export function inferSkill(requirement: string, available: string[]): string | null {
  const has = (name: string) => available.includes(name);
  const rules: Array<[string, RegExp]> = [
    // HTML/CSS/JS 网页 → 单文件 H5（最高优先级，避免被其它关键词误判）
    ["mobile_web", /\b(html|css|javascript?|typescript)\b|\b(h5|前端|网页|web\s*app|webapp|web\s*game)\b|手机端|移动端|安卓|apk|webview|canvas|画布|3d|特效|打地鼠|小游戏|手机游戏|html5/i],
    // Qt 是明确的框架，优先于「界面 / 窗口」这类泛化词
    ["cpp_qt", /(qt6?|qt\s*quick|桌面应用)/i],
    // 窗口 / 界面 / 按钮 → Win32 原生 GUI
    ["cpp_gui", /(窗口|界面|按钮|gui|win32|带界面)/i],
    // Python / 爬虫 / 数据 / 脚本
    ["python", /(python|爬虫|数据|脚本|\.py\b)/i],
  ];
  for (const [name, re] of rules) {
    if (has(name) && re.test(requirement)) return name;
  }
  // 兜底：C++ 纯控制台（内置技能，必定存在）
  return has("cpp_console") ? "cpp_console" : null;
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
/** 增量修改协议：让 AI 只输出 SEARCH/REPLACE 补丁，避免大项目全量重写 */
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
].join("\n");

/** Windows 运行环境铁律：平台只产出 Windows 程序，任何 Linux/macOS 写法都会在 MinGW 下失败 */
const ENV_LOCK = [
  "【极其重要：运行环境铁律】你当前正在为 Windows 10/11 系统编写代码（编译环境 MinGW-w64 / g++ 13.2.0）。必须严格遵守：",
  "1. 绝对禁止使用任何 Linux 或 macOS 特有的 API 与头文件（如 <unistd.h>、<sys/select.h>、<sys/types.h>、<pthread.h>、<arpa/inet.h>、<dlfcn.h>、<termios.h>）。",
  "2. 绝对禁止使用 ANSI 转义符（\\033[、\\x1b[）来清屏或变色 —— Windows 控制台不解析，只会打印成「←[2J」乱码。需要清屏请使用 system(\"cls\")。",
  "3. 只要涉及控制台中文输出，必须在 int main() 第一行手写 SetConsoleOutputCP(65001); 并在文件顶部 #include <windows.h>。",
  "4. 只使用标准 C++ 与 Windows 原生 API，确保代码能在 Windows 的 MinGW 环境下直接编译运行；禁止依赖跨平台宏（#ifdef __linux__、#ifdef __APPLE__ 等）。",
  "5. 违反以上任意一条，平台会直接拒绝落盘并打回重写，请一次写对。",
].join("\n");

function systemProtocol(requirement: string, siteId?: string, contextBlock = ""): string {
  const skillStore = useSkillsStore();
  const skill = skillStore.promptPrefix;
  // H5 移动端技能：系统身份卡整体切换为单文件 index.html（套壳成安卓 APK），不能再要求 C++/Python
  if (skillStore.language === "html") {
    return [
      skill ? `【当前技能约束 · 最高优先级】\n${skill}\n` : "",
      "【系统身份】你现在是一个为手机/桌面编写纯单文件 H5 网页应用的专家。",
      "平台会把 index.html 套进 WebView 壳打包成 app.apk（手机）或 Windows 桌面 Web 应用（电脑）。",
      "",
      "【铁律 · 最高优先级】",
      "✅ 只输出纯 HTML + CSS + JavaScript，代码里必须出现 <!DOCTYPE html> 和 <html> 标签。",
      "✅ 严禁输出任何 C++ 语法：#include、int main()、std::、using namespace、stringstream、ostringstream、R\"html\"、char*、vector、cout、cin。",
      "✅ 严禁把 HTML 塞进 C++ 字符串（R\"HTML(... )\"）——那样会被 C++ 编译器报错无法运行，平台也会直接拒绝。",
      "✅ 产物必须是独立的 index.html，浏览器直接双击打开就能运行。",
      "✅ 用 ```html 代码块包裹，不要加任何解释、注释、前后缀文字。",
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
      contextBlock,
      "",
      "【用户需求】" + requirement,
    ]
      .filter(Boolean)
      .join("\n");
  }
  // Python 技能：系统身份卡整体切换为 Python + PyInstaller，不能再要求 C++ 语法
  if (skillStore.language === "python") {
    return [
      skill ? `【当前技能约束 · 最高优先级】\n${skill}\n` : "",
      "【系统身份】你现在是一个为 Windows 打包环境编写 Python 3 脚本的专家，平台会用 PyInstaller 打包成 exe。",
      "",
      "【绝对规则】",
      "1. 只使用 Python 标准库，禁止任何第三方依赖（requests、numpy、pandas 等无法打包或需联网安装）。",
      "2. 禁止 GUI 框架（tkinter 之外都禁止）；需要界面时用文字菜单 / ASCII 字符画模拟。",
      "3. 程序入口必须是 `if __name__ == \"__main__\":`，必须包含完整可运行逻辑，严禁只写函数不调用。",
      "4. 输入用 input()，输出用 print()；提示语必须明确，如 print(\"请输入第一个数字：\")。",
      "5. 严禁死循环；交互结束后能正常退出，或提示「按回车键退出」并 input()。",
      "6. 代码必须完整放在 ```python 代码块中，严禁截断；平台会自动写入 src/main.py。",
      "7. 所有中文文本使用 UTF-8，禁止输出乱码。",
      DIFF_RULE,
      contextBlock,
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
    // 技能内容优先拼到最前方（技能系统的核心约定）
    skill ? `【当前技能约束 · 最高优先级】\n${skill}\n` : "",
    // 环境铁律紧随其后：Windows-only，禁止 Linux/macOS API 与 ANSI 转义符
    ENV_LOCK,
    "",
    "【系统身份】你现在是一个为 Windows MinGW-w64 (g++ 13.2.0) 编译环境编写 C++17 代码的专家。",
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
    DIFF_RULE,
    doubaoBonus,
    contextBlock,
    "",
    "【用户需求】" + requirement,
  ]
    .filter(Boolean)
    .join("\n");
}

/** 全量注入阈值：项目源码总量在此之下时不做选择，直接全量发给主脑 */
const RAG_FULL_BYTES = 48 * 1024;
/** 定向注入预算：选中文件合计不超过该值，避免 Prompt 无限膨胀 */
const RAG_BUDGET_BYTES = 96 * 1024;

/**
 * 组装最终发送的协议：技能约束 + 系统身份卡 + Project RAG 现有代码 + 用户需求。
 * RAG 失败（目录不可读等）不阻断发送，只记日志降级为纯需求。
 */
async function buildProtocol(requirement: string, siteId?: string): Promise<string> {
  const project = useProjectStore();
  if (!project.root) return systemProtocol(requirement, siteId);
  const context = await ragContextBlock(project.root, requirement);
  return systemProtocol(requirement, siteId, context);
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
  if (analysis.files.length === 0) return "";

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

/** 没抓到代码块时的纠正指令（原样发给网页，不改写、不解释） */
const NO_CODE_PROMPT = "错误：你没有输出代码块。请严格按照要求，只输出 ```cpp 代码块！";

/** 多智体辩论回传模板：审查员意见 + 原始报错，要求主脑参考后重写 */
function debatePrompt(advice: string, error: string, round: number, max: number): string {
  return [
    `【第 ${round}/${max} 轮圆桌辩论】审查员检查了你的代码和报错，认为问题在这里：`,
    advice,
    "",
    "【原始报错】",
    error,
    "",
    "请参考审查员的意见修正（不要推倒重来、不要忽略审查意见），修正后重新输出完整的 ```cpp 代码块。",
  ].join("\n");
}

/** 编译失败回传模板：自动区分 INTERNAL_ERROR 与普通错误 */
function failurePrompt(detail: string): string {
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
    ? "请简化系统 API 调用方式（减少一次调用的系统库数量、避免复杂宏拼接），修复后重新输出完整的 ```cpp 代码块。"
    : "请仔细分析原因，修复代码后重新输出完整的 ```cpp 代码块。注意必须遵守工程铁律。";
  return [prefix, detail, tail].join("\n");
}

let unlisteners: Array<() => void> = [];
let stopWatch: (() => void) | null = null;

export const useAgentStore = defineStore("agent", {
  state: () => ({
    mode: "manual" as AgentMode,
    phase: "idle" as AgentPhase,
    /** 当前轮次（首次生成记为第 1 轮） */
    round: 1,
    maxRounds: MAX_ROUNDS,
    status: "待命：在右侧网页提问即可开始",
    /** 防封延时倒计时（秒） */
    countdown: 0,
    /** 网页注入脚本是否已就绪 */
    webReady: false,
    /** 网页桥接最近一条状态消息 */
    webMessage: "",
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
    /** 本轮任务是否已经出现过失败（决定记 success 还是 fixed） */
    taskHadFail: false,
    /** 平台提示词是否已被网页确认接收（用于 10 秒无响应降级判定） */
    sentSeen: false,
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
    /** 用户原始需求：只由用户输入写入，用于协议包装与 API 兜底 */
    originalRequirement: "",
    /** 多智体辩论开关（副大脑配置 ∨ 中栏 ⚔️ 按钮）：编译失败先请审查员给建议 */
    debateEnabled: false,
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
    /** 任务队列：待发需求（队首为下一个要执行的），非空表示队列模式进行中 */
    queue: [] as string[],
    /** 队列任务总数（queue 清空后归零） */
    queueTotal: 0,
    timer: null as ReturnType<typeof setTimeout> | null,
    ticker: null as ReturnType<typeof setInterval> | null,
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
    async bind(): Promise<void> {
      if (unlisteners.length > 0) return; // 幂等
      const build = useBuildStore();
      stopWatch = watch(
        () => build.stage,
        (stage) => this.onBuildStage(stage),
      );
      unlisteners = await Promise.all([
        onWebAiCode((p) => this.onCode(p)),
        onWebAiStatus((p) => this.onStatus(p)),
        onWebAiUserPrompt((p) => this.onUserPrompt(p)),
      ]);
    },
    unbind() {
      unlisteners.forEach((f) => f());
      unlisteners = [];
      stopWatch?.();
      stopWatch = null;
    },

    /** 用户在网页里手动发送了需求：直接开始托管，不替用户再发一遍 */
    async onUserPrompt(p: WebAiUserPrompt) {
      const text = (p.text ?? "").trim();
      if (!text) return;
      const log = useLogStore();
      // 队列执行中：网页侧手动提问会打乱接力节奏，引导用户走平台输入框追加
      if (this.queue.length > 0 && this.mode === "auto") {
        log.push("QUEUE", "任务队列执行中：网页侧新需求已忽略（可在左侧输入框追加，会自动排到队尾）", "warn");
        return;
      }
      log.push("USER", `需求：${text}`);
      if (p.seq) this.acceptSeq = p.seq;
      this.originalRequirement = text;
      this.modelId = useWebchatStore().currentSite || "";

      if (this.mode === "auto" && useBuildStore().busy) {
        log.push("SYS", "构建进行中：请等本轮结束后再发送新需求", "warn");
        return;
      }
      await this.begin();
    },

    /** 项目目录校验与定时器清理（开始托管 / 路由派发共用） */
    async prepare(): Promise<boolean> {
      const project = useProjectStore();
      const log = useLogStore();
      this.stopTimers();

      if (!project.root) {
        // 强制弹原生目录选择对话框：没地方存代码就绝对不能走路由/托管
        log.push("SYS", "未选择项目目录，正在弹出选择对话框…", "warn");
        await project.pick();
        if (!project.root) {
          const msg = "已取消选择项目目录，本次需求已中止。请先选目录再发送";
          log.push("SYS", msg, "err");
          this.status = msg;
          return false;
        }
        log.push("SYS", `已选择项目目录：${project.root}`, "ok");
      }
      if ((await project.validate()) === "unusable") {
        const msg = `项目目录不可用：${project.errors[0] ?? "请重新选择项目目录"}`;
        log.push("SYS", msg, "err");
        this.status = msg;
        return false;
      }
      return true;
    },

    /** 进入托管等待：需求已经由用户在网页里发出，平台只负责收码与后续闭环 */
    async begin() {
      if (!(await this.prepare())) return;
      await this.arm(
        "已捕获网页需求，等待生成代码…",
        "需求已发送至网页，平台开始接管（收码 → 编译 → 运行测试 → 报错回传）",
      );
    },

    /** 切到托管状态（需求已确认发出，等待网页输出），并幂等贴靠网页 */
    async arm(status: string, note: string) {
      this.mode = "auto";
      this.phase = "waiting";
      this.round = 1;
      this.countdown = 0;
      this.partTotal = 0;
      this.sentSeen = false;
      this.sentAt = 0;
      this.taskHadFail = false;
      this.apiFallbackBusy = false;
      this.debateRounds = 0;
      this.preReviewRounds = 0;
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
     * 发送前的技能路由（需求拦截点）：
     * - 手动模式：绝对尊重用户选择，不做任何识别与切换；
     * - 自动模式：按关键词识别，命中不同技能则自动挂载并高亮日志。
     */
    async routeSkill(requirement: string): Promise<void> {
      const skills = useSkillsStore();
      const log = useLogStore();
      await skills.ensure();
      // 判断 A（用户手动指定）：直接锁定该技能，忽略自动识别
      if (!skills.isAuto) return;
      // 判断 B（默认自动）：调用 inferSkill 做关键词匹配，未命中兜底 C++ 控制台
      const target = inferSkill(requirement, skills.list.map((s) => s.name));
      if (!target) return;
      if (target === skills.current) {
        skills.detected = target; // 顶栏「自动 -> X」标签与实际一致
        return;
      }
      const err = await skills.applyAuto(target);
      if (err) {
        log.push("SKILL", `检测到需求特征，但自动切换技能失败：${err}`, "err");
        return;
      }
      log.push("SKILL", `检测到需求特征，已自动为您切换技能：${skillDisplay(target)}。`, "ok");
    },

    /**
     * 平台输入框下发需求：战绩库自动选模型 → 切换站点 → 注入「系统协议 + 需求」。
     * 首选发送失败或 10 秒内未确认接收时，按得分顺延到下一个模型。
     */
    async routeAndSend(requirement: string): Promise<boolean> {
      const text = requirement.trim();
      if (!text) return false;
      const log = useLogStore();
      if (this.mode === "auto" || useBuildStore().busy) {
        log.push("SYS", "当前有任务进行中：请等本轮结束后再下发新需求", "warn");
        return false;
      }
      if (!(await this.prepare())) return false;
      // 发送前先按技能模式路由（自动识别 / 手动锁定），必须在拼 Prompt 之前完成
      await this.routeSkill(text);

      const webchat = useWebchatStore();
      await webchat.attach();

      this.originalRequirement = text;
      this.routing = true;
      log.push("USER", `需求：${text}`);
      log.push("BRAIN", "正在分析需求并路由…");
      try {
        let routed: RouteResult;
        try {
          routed = await api.routePrompt(text);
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
        const nameOf = (id: string) => webchat.sites.find((s) => s.id === id)?.name ?? id;

        const winPct = Math.round((routed.winRate ?? 0.5) * 100);
        const latency =
          routed.avgLatencyMs > 0 ? `${(routed.avgLatencyMs / 1000).toFixed(1)}s` : "暂无";
        log.push(
          "ROUTER",
          `评估完成，自动选择 ${nameOf(primary)} 执行 (胜率 ${winPct}%，延迟 ${latency})`,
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

          if (webchat.currentSite !== id) {
            this.webReady = false; // 导航后旧页面的 ready 不能沿用
            log.push("WEB", `切换网页到 ${name}…`);
            const err = await webchat.switchSite(id);
            if (err) {
              lastErr = `切换到 ${name} 失败：${err}`;
              log.push("SYS", lastErr, "err");
              await this.recordStat("timeout");
              continue;
            }
          }
          await webchat.attach();
          if (!(await this.waitWebReady())) {
            log.push("WEB", `${name} 加载较慢，继续发送（桥接会自动等待输入框）`, "warn");
          }

          await this.arm(
            `第 1 轮：正在向 ${name} 发送需求…`,
            `已路由至 ${name}，平台开始接管（收码 → 编译 → 运行测试 → 报错回传）`,
          );
          this.acceptSeq = 0; // 新一轮需求：序号由桥接的 sent 事件同步
          try {
            // 平台不再是“传话筒”：所有需求统一包装成系统协议（含技能约束 + RAG 现有代码）后再发给网页
            const protocol = await buildProtocol(text, webchat.currentSite);
            this.pendingPrompt = protocol; // 自愈成功后重发用
            await api.sendWebPrompt(protocol);
          } catch (e) {
            lastErr = `发送到 ${name} 失败：${errMsg(e)}`;
            log.push("SYS", lastErr, "err");
            await this.recordStat("timeout");
            continue;
          }

          if (!(await this.waitSent(10000))) {
            lastErr = `${name} 10 秒内未确认接收`;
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
    async fallbackToApi(requirement: string, reason: string): Promise<boolean> {
      const log = useLogStore();
      const webchat = useWebchatStore();
      const req = requirement.trim();
      if (!this.apiFallbackEnabled || !req || this.apiFallbackBusy) return false;
      this.apiFallbackBusy = true;
      log.push("SYS", `${reason}，启用 API 兜底生成…`, "warn");
      this.status = "网页不可用：正在用 API 兜底生成代码…";
      try {
        const r = await api.generateViaApi(await buildProtocol(req, webchat.currentSite));
        const code = (r.code ?? "").trim();
        if (!r.ok || !code) {
          log.push("SYS", `API 兜底失败：${r.note ?? "未返回代码"}`, "err");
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
        log.push("SYS", `API 兜底异常：${errMsg(e)}`, "err");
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

    /** 等待网页桥接确认接收（sent 事件）；10 秒未确认视为无响应，触发降级 */
    async waitSent(timeoutMs = 10000): Promise<boolean> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (this.sentSeen) return true;
        if (this.phase !== "waiting") return false;
        await new Promise((r) => setTimeout(r, 300));
      }
      return false;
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

    /** 暂停并接管：切断延时/发送任务，恢复人工操作 */
    pause() {
      this.stopTimers();
      const build = useBuildStore();
      if (build.busy) void build.cancel();
      this.mode = "manual";
      this.phase = "paused";
      this.countdown = 0;
      this.status = "已暂停并接管：自动循环已停止";
      useLogStore().push("SYS", "已暂停并接管：自动循环已停止", "warn");
      if (this.queue.length > 0) {
        useLogStore().push("QUEUE", "已暂停接管：任务队列已清空", "warn");
        this.clearQueue();
      }
    },

    /** 网页注入脚本回传代码 */
    onCode(p: WebAiCode) {
      const log = useLogStore();
      if (this.mode !== "auto") {
        // 托管未运行：代码不自动写盘，但放进中栏预览，用户可人工查看/手动构建
        usePreviewStore().set(p.code, "网页抓取（未托管）");
        log.push("WEB", `收到网页代码（${(p.bytes / 1024).toFixed(1)} KB）已放入预览；未在托管中，未自动编译`, "warn");
        const project = useProjectStore();
        if (!project.root) {
          // 抓到代码却没有项目目录：不能静默，直接把用户引导到系统目录选择框
          log.push("SYS", "收到代码，请先选择要保存和编译的项目目录", "warn");
          this.status = "已收到网页代码：请先选择项目目录";
          void project.pick().then(() => {
            if (project.root) {
              log.push("SYS", `已选择项目目录：${project.root}，可点「开始构建」或重新发送需求`, "ok");
              this.status = "待命：选择目录完成，可开始构建";
            } else {
              log.push("SYS", "已取消选择目录：代码仍保留在中栏预览中", "warn");
            }
          });
        } else {
          this.status = `已收到网页代码（${p.bytes} B）：已放入预览，未自动编译`;
        }
        return;
      }
      // 手动「强制扫描网页」是人工兜底：跳过静默判定与轮次限制，直接进入编译
      if (p.source === "forced") {
        if (useBuildStore().busy) {
          usePreviewStore().set(p.code, "网页强制提取");
          log.push("WEB", "已强制提取代码，但当前构建仍在进行，已放入预览", "warn");
          return;
        }
        this.phase = "compiling";
        this.extracting = true;
        if (p.seq) this.acceptSeq = p.seq;
        this.status = `已强制提取代码（${p.bytes} B），开始本地编译…`;
        log.push("AGENT", `强制提取代码（${(p.bytes / 1024).toFixed(1)} KB），跳过等待直接编译`, "ok");
        void this.applyCode(p.code).finally(() => {
          this.extracting = false;
        });
        return;
      }
      if (!p.afterPrompt) return; // 页面历史代码，忽略
      if (this.acceptSeq > 0 && p.seq !== undefined && p.seq !== this.acceptSeq) {
        log.push("WEB", `代码属于第 ${p.seq} 次提问（当前接受第 ${this.acceptSeq} 次），已忽略`, "warn");
        return; // 串轮代码：用户在流程中重新提问后，上一轮的结果
      }
      if (this.phase !== "waiting") return; // 编译/测试/延时期间的旧代码，忽略
      if (useBuildStore().busy) return;
      if (this.reviewing) return; // 审查员阅读中，忽略重复抓取

      // 辩论模式「先审后编」：预评审未达上限时，主脑代码先交审查员静态检阅
      if (this.debateEnabled && this.preReviewRounds < PRE_REVIEW_MAX) {
        void this.preReview(p.code, p.seq, p.bytes);
        return;
      }

      this.phase = "compiling";
      this.extracting = true;
      this.status = `第 ${this.round} 轮：收到代码（${p.bytes} B），正在写入并编译…`;
      log.push("AGENT", `已抓取代码（${(p.bytes / 1024).toFixed(1)} KB），开始本地编译…`);
      void this.applyCode(p.code).finally(() => {
        this.extracting = false;
      });
    },

    /** 网页桥接状态（ready / sent / captured / capture-aborted 等） */
    onStatus(p: WebAiStatus) {
      const log = useLogStore();
      if (p.stage === "boot") {
        // 新页面注入：旧页面的 ready 作废，等基线建立后重新置位
        this.webReady = false;
        this.webMessage = p.message ?? "";
        return;
      }
      if (p.stage === "ready") {
        this.webReady = true;
        this.webMessage = p.message ?? "";
        return;
      }
      this.webMessage = p.message ?? "";
      if (p.stage === "login-required") {
        log.push("WEB", p.message || "请先登录网页", "warn");
        // 实时 Toast：未登录不报错，顶部浮层引导用户去右侧登录
        useToastStore().push("⚠️ 网页尚未登录，请在右侧窗口中登录后重试。");
        this.status = "等待登录：请在右侧网页登录";
        return;
      }
      if (p.stage === "login-ok") {
        log.push("WEB", "登录状态正常", "ok");
        if (this.status.startsWith("等待登录")) this.status = "待命：在右侧网页提问即可开始";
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
        log.push("WEB", p.message || "网页文本持续增长");
        return;
      }
      if (p.stage === "rpa-quiet") {
        log.push("WEB", p.message || "[RPA] 网页静默 3 秒，判定输出结束。");
        return;
      }
      if (p.stage === "code-incomplete") {
        log.push("WEB", p.message || "[RPA] 检测到代码不完整，继续等待网页输出…", "warn");
        this.status = "等待网页补全代码（大括号未配平）";
        return;
      }
      if (p.stage === "captured") {
        log.push("WEB", p.message || "已捕获网页代码", "ok");
        return;
      }
      if (p.stage === "capture-empty") {
        // 桥接还在内部重试：这里只提示，不做判定
        log.push("WEB", p.message || "未提取到代码块，继续等待", "warn");
        return;
      }
      if (p.stage === "capture-aborted") {
        // 网页连续多次没吐出代码块：不再本地判定，直接把纠正指令回传网页
        log.push("WEB", p.message || "多次未抓到代码块，回传纠正指令", "err");
        if (this.mode === "auto" && this.phase === "waiting") void this.retryNoCode();
        return;
      }
      if (p.stage === "capture-error") {
        log.push("WEB", p.message || "提取代码异常", "err");
        return;
      }
      if (p.stage === "first-token") {
        if (this.sentAt > 0) {
          const ms = Date.now() - this.sentAt;
          log.push("WEB", `网页开始输出，首字延迟 ${ms}ms`);
          this.sentAt = 0;
          void this.recordStat("latency", ms);
        }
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
        // 分段发送期间由 sending-part 统一反馈，避免每段重复刷「已发送」
        if (this.partTotal === 0) log.push("WEB", "已发送提示词，网页正在生成…");
      } else if (p.stage === "input-missing" || p.stage === "send-failed") {
        log.push("WEB", p.message || "网页输入框不可用", "err");
        if (this.mode === "auto") {
          // 仍在自动路由顺延中：不中断，让下一个站点继续尝试
          if (this.routing && this.apiFallbackEnabled) {
            log.push("WEB", "当前站点不可用，继续顺延下一个模型", "warn");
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

    async applyCode(code: string) {
      const log = useLogStore();
      const skills = useSkillsStore();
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
          // 降维后强制走 H5 套壳：自动切换技能到 mobile_web
          if (skills.current !== "mobile_web") {
            const err = await skills.select("mobile_web");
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
        return;
      }
      // Diff 补丁未命中：自动降级为「重新输出完整代码」，不让流程卡死
      if (msg.startsWith("补丁未能应用")) {
        useLogStore().push("AGENT", `⚠ ${msg} → 自动降级为全量重写`, "warn");
        this.taskHadFail = true;
        this.status = "补丁未命中，正在要求网页改为输出完整代码…";
        await this.retryWith(
          "上次的 Diff 补丁未能在本地文件中找到对应的 SEARCH 片段。请不要再输出 Diff，改为直接输出完整源码（完整文件），并放在一个代码块中。",
        );
        return;
      }
      // Rust 侧大括号配平校验判定为流式截断：不终止托管，回到等待态让网页继续输出
      if (msg.includes("截断")) {
        useLogStore().push("AGENT", msg, "warn");
        this.status = "检测到代码截断（大括号未配平），等待网页继续输出…";
        this.phase = "waiting";
        return;
      }
      useLogStore().push("SYS", `写入失败：${msg}`, "err");
      this.stop("failed", `自动托管已停止：${msg}`);
    },

    onBuildStage(stage: BuildStage) {
      if (this.mode !== "auto" || this.phase !== "compiling") return;
      const build = useBuildStore();
      if (build.startError) return; // 受理失败由 applyCode 统一处理
      if (stage === "done") {
        const out = build.done?.outputPath;
        if (!out) {
          this.stop("failed", "编译成功但未找到产物");
          return;
        }
        // H5→APK 产物无法在 Windows 上运行探针/逻辑测试，打包成功即判定成功
        if (useSkillsStore().language === "html") {
          this.finishSuccess(out, "APK 打包完成，可在产物中心一键安装到手机");
          return;
        }
        this.phase = "testing";
        const probeMs = useSkillsStore().language === "python" ? 12000 : PROBE_MS;
        this.status = `第 ${this.round} 轮：编译通过，正在运行测试…`;
        useLogStore().push("AGENT", `编译通过，开始运行测试（${Math.round(probeMs / 1000)} 秒超时）…`);
        void this.probeAndFinish(out, probeMs);
        return;
      }
      if (stage === "failed" || stage === "canceled") {
        // 环境缺失（Qt / OpenCV / FFmpeg / 安卓壳模板 未配置）：不是代码问题，不回传 AI，直接暂停托管等用户配置
        const code = build.done?.code;
        if (code === "MISSING_QT_ENV" || code === "MISSING_EXT_ENV" || code === "MISSING_ANDROID_ENV") {
          const what =
            code === "MISSING_QT_ENV" ? "Qt" : code === "MISSING_EXT_ENV" ? "OpenCV / FFmpeg" : "安卓壳模板";
          useLogStore().push("SYS", `${what} 环境未配置：已暂停自动托管，请在弹窗中配置后重试`, "warn");
          this.pause();
          return;
        }
        void this.onBuildFailure(stage);
      }
    },

    /** 运行探针 → 通过后跑逻辑测试（探针 2.0）；任何一步不通过都回传网页 */
    async probeAndFinish(out: string, probeMs = PROBE_MS) {
      const round = this.round;
      // GUI 程序（cpp_gui 技能 / 儿童模式）本来就没有控制台输出，必须把 gui 标志传给探针，
      // 否则窗口程序会被误判为「死循环/卡死」陷入无限回传修复
      const report = await useRuntimeStore().probe(out, probeMs, undefined, useBuildStore().done?.gui === true);
      // 期间用户可能已接管或发送了新需求，旧结果不能覆盖新状态
      if (this.mode !== "auto" || this.phase !== "testing" || this.round !== round) return;

      if (!report.ok) {
        void this.recordStat("probe_fail");
        this.taskHadFail = true;
        useLogStore().push("BUILD", `❌ 运行测试未通过：${report.reason}`, "err");
        await this.retryWith(report.reason);
        return;
      }

      // 探针 2.0：程序能跑还不够，再让它算对
      const logic = await this.runLogicTests(out);
      if (this.mode !== "auto" || this.phase !== "testing" || this.round !== round) return;

      if (logic === "pass" || logic === "skip") {
        void this.recordStat(this.taskHadFail ? "fixed" : "success");
        this.finishSuccess(out, logic === "pass" ? "运行正常，测试用例全部通过" : report.reason);
        return;
      }

      void this.recordStat("probe_fail");
      this.taskHadFail = true;
      useLogStore().push("BUILD", "❌ 逻辑测试未通过，已把输入/期望/实际回传网页", "err");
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

    /** 编译失败：不分类、不拦截，把 stderr 套进模板回传网页（AI 自己会修）。
     *  即使没抓到结构化错误行也强制触发 retryWith，绝不在 auto 模式下停掉。 */
    async onBuildFailure(stage: BuildStage) {
      const log = useLogStore();
      if (stage === "canceled") {
        log.push("SYS", "构建已取消，自动托管已暂停", "warn");
        this.stop("paused", "构建已取消，自动托管已暂停");
        return;
      }
      this.taskHadFail = true;
      void this.recordStat("compile_fail");

      const err = this.collectErrors();
      // collectErrors 对极短错误（或 build.done.error 只有码）可能返回空，
      // 用完整 stderr 日志兜底：把所有非空行拼起来，保证 retryWith 一定有内容可发
      const allLogs = useBuildStore().logs
        .map((l) => l.line.trim())
        .filter(Boolean)
        .join("\n");
      const detail = err || allLogs || "编译失败，但未能提取错误信息";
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

      log.push("BUILD", `❌ 编译失败：${detail.split("\n")[0].slice(0, 160)}`, "err");

      // 自动路由降级：INTERNAL_ERROR 或严重截断 → 当前站点救不了 → 切 DeepSeek
      if ((isInternal || isTruncated) && this.round === 0) {
        const webchat = useWebchatStore();
        const current = webchat.currentSite;
        const fallbackId =
          webchat.sites.find((s) => s.id === "deepseek")?.id ??
          webchat.sites[0]?.id ??
          "";
        if (fallbackId && fallbackId !== current) {
          log.push(
            "ROUTER",
            `检测到${isInternal ? "编译器内部崩溃" : "代码严重截断"}，自动从 ${webchat.currentSiteName} 切换到 DeepSeek 救场`,
            "warn",
          );
          const errMsg = await webchat.switchSite(fallbackId);
          if (errMsg) {
            log.push("ROUTER", `切换站点失败：${errMsg}`, "warn");
          } else {
            log.push("ROUTER", `已切换到 ${webchat.currentSiteName}，将重新发送原始需求`, "ok");
            this.round = 0;
            // 切换后用原始需求重新走一轮路由
            void buildProtocol(this.originalRequirement, webchat.currentSite)
              .then((prompt) => {
                this.pendingPrompt = prompt;
                return api.sendWebPrompt(prompt);
              })
              .then((ok) => {
                if (!ok) log.push("SYS", "切换后发送需求失败", "err");
              });
            return;
          }
        }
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
        // 三级降级第 1 级：RPA 副脑（右侧网页 AI）审查，30s 超时自动降级 API 网关
        const rpa = await rpaAsk(
          [
            "【圆桌辩论 · 编译期审查】以下代码刚编译失败。请审查并按【根因】【修改点】格式输出，不超过 300 字；没有明显问题只回复两个字：通过。",
            "",
            "【代码】",
            code.slice(0, 8000),
            "",
            "【编译报错】",
            detail.slice(0, 4000),
          ].join("\n"),
        );
        if (rpa && rpa.trim()) {
          log.push("DEBATE", "▼ 审查员（网页 RPA 副脑）的审查意见", "ok", rpa.trim());
          return rpa.trim();
        }
        const r = await api.reviewCode(code, detail);
        if (!r.usedBrain || !r.advice.trim()) {
          log.push(
            "DEBATE",
            `审查员未给出建议（${r.note ?? "未知原因"}），本轮降级为普通重试`,
            "warn",
          );
          return "";
        }
        // 折叠面板②：审查员的审查意见全文
        log.push("DEBATE", `▼ 审查员 ${r.reviewer} 的审查意见`, "ok", r.advice.trim());
        return r.advice.trim();
      } catch (e) {
        log.push("DEBATE", `审查员调用异常：${errMsg(e)}，本轮降级为普通重试`, "warn");
        return "";
      } finally {
        this.reviewing = false;
      }
    },

    /** 中栏 ⚔️ 辩论模式开关：立即生效并跨会话持久化 */
    toggleDebate() {
      this.debateUiOn = !this.debateUiOn;
      localStorage.setItem(DEBATE_UI_KEY, this.debateUiOn ? "1" : "0");
      this.debateEnabled = this.debateCfgEnabled || this.debateUiOn;
      useLogStore().push(
        "DEBATE",
        this.debateUiOn
          ? "⚔️ 辩论模式已开启：主脑代码先交审查员检阅，通过后才编译"
          : "辩论模式已关闭：恢复生成后直接编译",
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
        // 三级降级第 1 级：RPA 副脑（右侧网页 AI）静态检阅，30s 超时自动降级 API 网关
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
      const ok = await this.routeAndSend(current);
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

    /** 统一的失败回传入口：短报错原样发，长报错才压缩，然后套模板 */
    async retryWith(detail: string) {
      const log = useLogStore();
      if (this.round >= this.maxRounds) {
        log.push("SYS", `已重试 ${this.maxRounds} 轮仍未成功，自动托管停止`, "err");
        this.stop("failed", `已重试 ${this.maxRounds} 轮仍未成功，自动托管停止`);
        return;
      }
      this.round += 1;
      const lines = detail.split("\n").filter((l) => l.trim()).length;
      const tooLong = detail.length > SQUASH_MIN_CHARS || lines > SQUASH_MIN_LINES;
      // 只有长到网页输入框放不下时才压缩，短报错保持完整上下文
      const body = tooLong ? await this.squashErrors(detail) : detail;
      if (this.mode !== "auto") return;
      this.phase = "cooldown";
      this.beginCooldown(failurePrompt(body));
    },

    /** 没抓到代码块：把固定纠正指令发回网页（不动用副大脑、不做本地判断） */
    async retryNoCode() {
      const log = useLogStore();
      if (this.mode !== "auto") return;
      if (this.round >= this.maxRounds) {
        log.push("SYS", `已重试 ${this.maxRounds} 轮仍未成功，自动托管停止`, "err");
        this.stop("failed", `已重试 ${this.maxRounds} 轮仍未拿到代码，自动托管停止`);
        return;
      }
      this.round += 1;
      log.push("AGENT", "网页未输出代码块：回传纠正指令", "warn");
      this.beginCooldown(NO_CODE_PROMPT);
    },

    /**
     * 报错压缩：只有长报错才会走到这里，交给副大脑压成 3-5 行，
     * 副大脑不可用时后端自动退回本地正则。
     */
    async squashErrors(raw: string): Promise<string> {
      const log = useLogStore();
      const rawLines = raw.split("\n").filter((l) => l.trim()).length;
      this.squashing = true;
      // 三级降级第 1 级：RPA 副脑（右侧网页 AI）压缩，30s 超时自动降级 API → 本地正则
      const rpa = await rpaAsk(
        [
          "你是编译错误分析器。把下面的编译错误压缩成 3~5 行最关键的修复指令：",
          "每行格式「文件名:行号 → 错误原因 → 怎么改」。不要输出解释和代码块。",
          "",
          raw.slice(0, 6000),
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

    /** 从构建日志提取 error: 行（兜底用 stderr 尾部 / 构建错误码） */
    collectErrors(): string {
      const build = useBuildStore();
      const errors = build.logs
        .filter((l) => l.stream === "stderr" && /error:|fatal error/i.test(l.line))
        .map((l) => l.line.trim());
      if (errors.length > 0) return errors.slice(0, 20).join("\n");
      const stderr = build.logs
        .filter((l) => l.stream === "stderr")
        .map((l) => l.line.trim())
        .filter(Boolean);
      if (stderr.length > 0) return stderr.slice(-10).join("\n");
      return build.done?.error ?? "";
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
      this.phase = "waiting";
      this.status = `第 ${this.round} 轮：正在向网页发送修复指令…`;
      try {
        this.pendingPrompt = prompt; // 自愈成功后重发用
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
      this.status = "待命：在右侧网页提问即可开始";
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
    },

    stop(phase: AgentPhase, status: string) {
      this.stopTimers();
      this.mode = "manual";
      this.phase = phase;
      this.countdown = 0;
      this.status = status;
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
