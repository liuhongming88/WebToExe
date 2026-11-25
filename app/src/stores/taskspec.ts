// P0-1 意图结构化（TaskSpec）：把「一句自然语言需求 + 三层意图决策」压成一份
// 机器可校验的任务规格。它不是新的意图路由，而是路由结果的**上层产物**：
//   requirement.decideIntent → 语言 / UI / 置信度
//   requirement.analyze     → 依赖 / 交付形态 / 能力清单
//   buildTaskSpec           → 目标 / 必须满足 / 禁止 / 验收标准 / 未确定项
// 发送前把 toPromptBlock() 注入系统协议，让模型拿到的是「验收合同」而不是散装需求。
// 本文件保持纯函数（无 Pinia / 无 IPC），可直接单测。

export type TaskLanguage = "cpp" | "html" | "python";
export type TaskUi = "console" | "gui" | "web" | "mobile" | "dashboard" | "";
export type TaskDomain = "game" | "tool" | "data" | "network" | "vision" | "audio" | "";
export type TaskSpecSource = "context" | "brain" | "brain-local" | "memory" | "local" | "user" | "free-pool" | "web-ai";

/** 构建 TaskSpec 的事实输入（来自意图路由 + 需求分析，全部可选以便单测） */
export interface TaskSpecFacts {
  language: TaskLanguage;
  ui?: TaskUi;
  /** WHAT 功能域（游戏 / 工具 / 数据 / 网络 / 视觉 / 音频），"" = 未判定 */
  domain?: TaskDomain;
  /** 交付形态描述（exe / apk / index.html …），缺省按语言推导 */
  deliverable?: string;
  deps?: string[];
  gui?: boolean;
  /** 意图置信度 0-100 */
  confidence?: number;
  source?: TaskSpecSource;
  /** 能力探测里不可用 / 待部署 / 已降级的依赖名 */
  unavailableDeps?: string[];
}

export interface TaskSpec {
  /** 稳定 ID（同一目标 + 语言 → 同一 ID，便于日志与失败指纹关联） */
  id: string;
  /** 归一化后的目标（去多余空白，限长 160） */
  goal: string;
  language: TaskLanguage;
  ui: TaskUi;
  domain: TaskDomain;
  deliverable: string;
  /** 必须满足（模型必须逐条落实） */
  must: string[];
  /** 禁止事项（模型绝不能做） */
  mustNot: string[];
  /** 平台可验证的验收标准 */
  acceptance: string[];
  /** 未确定项（不反问，按 assumptions 执行） */
  unknowns: string[];
  assumptions: string[];
  deps: string[];
  confidence: number;
  source: TaskSpecSource;
}

const MAX_GOAL = 160;

/** 归一化目标：折叠空白 + 截断（只用于展示与指纹，不丢原始需求） */
function normalizeGoal(text: string): string {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length > MAX_GOAL ? `${clean.slice(0, MAX_GOAL)}…` : clean;
}

/** FNV-1a 32 位：无依赖、跨端稳定，用于生成任务 ID */
function hash32(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** 语言 → 默认交付形态 */
export function defaultDeliverable(language: TaskLanguage, ui: TaskUi): string {
  if (language === "html") {
    if (ui === "mobile") return "单文件 index.html → Android APK";
    if (ui === "dashboard") return "单文件 index.html → 桌面数据大屏 exe";
    return "单文件 index.html → 桌面 Web 应用 exe";
  }
  if (language === "python") return "src/main.py → PyInstaller 打包 exe";
  return ui === "gui" ? "src/main.cpp → Win32 桌面窗口 exe" : "src/main.cpp → Windows 控制台 exe";
}

const VAGUE_RE = /(随便|都行|你看着办|来个|搞个|弄个|做个东西|写个程序)/;

/**
 * 构建任务规格（纯函数）：
 * 目标 + 语言 + UI → 必须满足 / 禁止 / 验收标准 / 未确定项 + 默认假设。
 * 规则只描述「平台真正会检查 / 环境真正会拦截」的内容，不写无法验证的口号。
 */
export function buildTaskSpec(goal: string, facts: TaskSpecFacts): TaskSpec {
  const language = facts.language;
  const ui: TaskUi = facts.ui ?? "";
  const gui = facts.gui ?? (language === "cpp" && ui === "gui");
  const deps = [...new Set(facts.deps ?? [])];
  const confidence = Math.max(0, Math.min(100, Math.round(facts.confidence ?? 70)));
  const unavailable = [...new Set(facts.unavailableDeps ?? [])];
  const must: string[] = [];
  const mustNot: string[] = [];
  const acceptance: string[] = [];
  const unknowns: string[] = [];
  const assumptions: string[] = [];

  if (language === "cpp") {
    must.push(
      "使用 C++17 标准库；需要系统能力时只用 Win32 API",
      "显式 #include 所有用到的头文件（<string> / <vector> / <limits> / <windows.h> 等）",
      "输出完整可编译的单一代码块，包含 int main() 且大括号闭合",
      gui ? "创建可见窗口并运行消息循环（GetMessage / DispatchMessage）" : "使用 std::cout 打印提示后再读取输入，程序可正常退出",
    );
    mustNot.push(
      "禁止 Linux / POSIX 专有头文件（unistd.h、pthread.h、sys/*）",
      '禁止 L"宽字符"字面量（纯净 MinGW 默认不开 UNICODE 宏）',
      "禁止 OpenGL / SDL / SFML / GLFW 等第三方图形库",
      "禁止只输出片段或省略号（// ...）",
    );
    acceptance.push(
      "g++ -std=c++17 编译 0 error",
      "生成可执行文件（dist/*.exe）",
      gui ? "启动后创建可见窗口，3 秒内不崩溃" : "启动后 3 秒内不崩溃、不秒退，控制台有输出",
    );
  } else if (language === "html") {
    must.push(
      "单文件 HTML：CSS 写在 <style>，JS 写在 <script>，以 <!DOCTYPE html> 开头",
      "响应式适配（含 viewport meta），核心交互触屏可用",
      "所有中文文本使用 UTF-8",
    );
    mustNot.push(
      "禁止任何 http(s) 外链（CDN / 字体 / 图片 / 音频），断网必须可运行",
      "禁止 C++ 语法（#include、int main()、std::）",
      "禁止把 HTML 塞进 C++ 字符串",
      "禁止只输出片段或未闭合标签",
    );
    acceptance.push(
      "包含 <!DOCTYPE html>、<html>、</html> 完整结构",
      "无 http(s):// 外链资源",
      "内联 <script> 通过语法检查",
      "浏览器打开无脚本语法错误，核心交互可用",
      // MWG（现代 Web 规范）门禁：违反任一条，产物被平台打回 REJECTED_BY_MODERN_WEB_RULES
      "可点击元素是 <button> / <a href>，无 <div onclick>、无内联 on* 属性，键盘可操作",
      "弹窗/遮罩使用原生 <dialog>（showModal），Esc 可关闭且焦点回到触发元素",
      "动画/过渡尊重 prefers-reduced-motion，无限循环动画可关闭",
      "布局只用 flex/grid，无 float 或 table 布局；过渡只作用于 transform/opacity",
    );
  } else {
    must.push(
      "只使用 Python 3 标准库",
      "入口包含 if __name__ == \"__main__\": 并可完整运行",
      "使用 input() / print() 完成交互并正常退出",
    );
    mustNot.push(
      "禁止 requests / numpy / pandas 等第三方依赖",
      "禁止 tkinter 之外的 GUI 框架",
      "禁止死循环或未调用的空函数",
    );
    acceptance.push("python -m py_compile 通过", "运行后 stdout 有明确输出", "交互结束后可正常退出");
  }

  // 依赖能力：不可用依赖必须给出降级说明，否则模型会继续引用缺失库
  if (deps.length) {
    must.push(`依赖已声明：${deps.join("、")}（仅使用环境已配置的部分）`);
  }
  if (unavailable.length) {
    unknowns.push(`依赖当前不可用：${unavailable.join("、")}`);
    assumptions.push(`不依赖 ${unavailable.join("、")}，改用标准库 / Win32 / 纯 CSS 实现同等交互`);
  }
  if (confidence < 70) unknowns.push(`交付形态未经用户确认（意图置信度 ${confidence}）`);
  if (!ui) unknowns.push("UI 形态未明确（按语言默认形态处理）");
  if (VAGUE_RE.test(goal) && normalizeGoal(goal).length < 40) {
    unknowns.push("具体功能细节未说明");
    assumptions.push("实现该形态下最常见的最小可用版本，保留清晰的扩展入口");
  }
  if (language === "cpp" && gui) assumptions.push("未指定窗口尺寸时使用 900x600 居中窗口");
  if (language === "html") assumptions.push("未指定配色时沿用平台当前设计基调（专业 / 儿童模式自动切换）");
  if (!assumptions.length) assumptions.push("未指定细节一律取最小可用实现，不擅自扩展需求范围");

  return {
    // ID 忽略空白差异：同一需求换行 / 多打空格仍指向同一任务
    id: `ts_${hash32(`${language}|${ui}|${normalizeGoal(goal).replace(/\s+/g, "")}`)}`,
    goal: normalizeGoal(goal),
    language,
    ui,
    domain: facts.domain ?? "",
    deliverable: facts.deliverable || defaultDeliverable(language, ui),
    must,
    mustNot,
    acceptance,
    unknowns,
    assumptions,
    deps,
    confidence,
    source: facts.source ?? "local",
  };
}

/** 任务规格 → 注入 Prompt 的固定块（放在【用户需求】之前，作为验收合同） */
export function toPromptBlock(spec: TaskSpec): string {
  const langLabel = spec.language === "cpp" ? "C++17" : spec.language === "html" ? "单文件 H5" : "Python 3";
  const uiLabel: Record<TaskUi, string> = {
    console: "控制台",
    gui: "桌面窗口",
    web: "网页",
    mobile: "移动端",
    dashboard: "数据大屏",
    "": "未指定",
  };
  const domainLabel: Record<TaskDomain, string> = {
    game: "游戏",
    tool: "工具",
    data: "数据可视化",
    network: "网络",
    vision: "视觉识别",
    audio: "音频",
    "": "未判定",
  };
  const lines = [
    `【任务规格 TaskSpec ${spec.id}（平台已结构化，优先级高于你的自由发挥）】`,
    `目标：${spec.goal}`,
    `交付：${spec.deliverable}`,
    `语言：${langLabel} / UI：${uiLabel[spec.ui]} / 功能域：${domainLabel[spec.domain]}${spec.deps.length ? ` / 依赖：${spec.deps.join("、")}` : ""}`,
    "必须满足：",
    ...spec.must.map((m) => `- ${m}`),
    "禁止：",
    ...spec.mustNot.map((m) => `- ${m}`),
    "验收标准（平台会逐条检查）：",
    ...spec.acceptance.map((m) => `- ${m}`),
  ];
  if (spec.unknowns.length) {
    lines.push("未确定项（不要反问，按以下假设执行）：");
    lines.push(...spec.unknowns.map((m) => `- ${m}`));
    lines.push(...spec.assumptions.map((m) => `- 假设：${m}`));
  }
  return lines.join("\n");
}
