/**
 * 需求可执行性判定 + 复杂任务拆解（requirement 子模块，P2-10 第二步）：
 * 纯函数、零 store 依赖、可独立单测。
 */
import type { BrainActionHint } from "../../utils/intentClassifier";
import { DELETE_FILE_ACTION_RE, MOVE_FILE_ACTION_RE } from "./constants";

/* ---------------- 复杂任务拆解 ---------------- */

/** 行首枚举：1. / 1、/ 1) / （1）/ ① / - / * / • */
const ENUM_LINE_RE = /^\s*(?:\d{1,2}[.、)）]|[(（]\d{1,2}[)）]|[①②③④⑤⑥⑦⑧⑨⑩]|[-*•·])\s*(.+)$/;

/** 自然语序子任务必须含动作动词，否则只是普通长句，不拆 */
const SEQ_ACTION_RE =
  /(修复|修改|优化|重构|调整|新增|添加|完善|更新|改造|改成|改为|删除|去掉|打包|编译|构建|部署|生成|创建|写|做|实现|开发|制作|测试|运行|安装|上传|下载|分析|检查|设计|接入|集成|迁移|发布|替换|升级)/;

/**
 * 把复杂需求拆成可逐步执行的子任务（不调模型，纯规则，稳定可测）。
 *
 * 只认**显式枚举**，不猜语义：
 *   ① 多行枚举列表（1. / 一、/ ① / - 开头）；
 *   ② 单行分号枚举（「支持 A；支持 B；支持 C」，至少 3 段且每段足够长）。
 * 拿不准时返回空数组 —— 宁可整段交给模型，也不要把一句话切碎成假的待办。
 */
export function decomposeRequirement(text: string, max = 6): string[] {
  const src = String(text || "");
  let items: string[] = [];

  for (const line of src.split(/\r?\n/)) {
    const m = line.match(ENUM_LINE_RE);
    if (m) items.push(m[1]);
  }

  if (items.length < 2) {
    const parts = src
      .split(/[；;]/)
      .map((s) => s.trim())
      .filter(Boolean);
    // 分号兜底要求 3 段以上：两段分号往往只是一句正常的话，不是任务清单
    if (parts.length >= 3) items = parts;
  }

  if (items.length < 2) {
    // 自然语序复合意图（I-L5）：「先修复编译错误，再把界面改成深色，最后打包成 exe」
    // 只在「标点 + 顺序词」处切，且每段都必须含动作动词——宁可不拆，也不把正常长句切碎。
    const parts = src
      .split(/[，,；;]\s*(?=(?:再|然后|随后|接着|接下来|最后|其次|之后|下一步|顺便|同时))/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length >= 2 && parts.length <= max && parts.every((p) => SEQ_ACTION_RE.test(p))) {
      items = parts;
    }
  }

  const cleaned = [
    ...new Set(
      items.map((s) =>
        s
          .replace(/^(?:先|首先|再|然后|随后|接着|接下来|最后|其次|之后|下一步|顺便|同时)[，,、\s]*/, "")
          .replace(/[。.；;，,\s]+$/, "")
          .trim(),
      ),
    ),
  ].filter((s) => s.length >= 4 && s.length <= 120);
  return cleaned.length >= 2 ? cleaned.slice(0, max) : [];
}

// ============================================================================
// P2 · 需求可执行性预检（Execution Preflight）：网页 AI 能做吗？
// ============================================================================
//
// 用户说「帮我操作电脑 / 打开记事本 / 点一下屏幕」→ 网页 AI 只在浏览器沙盒里，
// 碰不到操作系统，白跑一轮还以为系统坏了。这个函数**纯规则、零 token**，
// 在提交前就拦住，给用户明确引导：切开发者模式（本地 SendInput 全链路）。
//
// 三种结论：
//   "web"     — 纯生成代码 / 网页交互，网页 AI 能搞定（写代码、网页自动化、H5 页面……）
//   "desktop" — 必须在操作系统层执行（启动/关闭软件、文件管理、鼠标键盘、剪贴板）
//   "hybrid"  — 两者都要（打开软件 → 操作界面 → 存盘；或涉及 .exe 打包 + 配置注册表）
//
// 识别优先级：desktop > hybrid > web
//   只要有 OS 操作词就不可能是纯 web；代码生成词 + OS 操作词 → hybrid；
//   纯代码生成词 → web。
//
// 单测见底部 describe("classifyExecutionMode")。

/** 需求可执行性：网页 AI / 本地开发者模式 / 混合 */
export type ExecutionMode = "web" | "desktop" | "hybrid";

/**
 * OS 操作关键词 —— 覆盖最常见的「操作系统级操作」，命中即认定 desktop-only / hybrid。
 * 故意宽松：宁可把"启动 Chrome 打开网页"判 hybrid，也不要把真 OS 操作漏判成 web 白跑。
 */
const DESKTOP_KEYWORDS: RegExp[] = [
  // A1. 启动 / 关闭（动词 + 名词，顺序灵活）
  /(打开|启动|运行|关掉|关闭|退出|停止|结束)\s*(记事本|命令提示符|cmd|powershell|终端|黑框|Chrome?|Edge?|Firefox|QQ|微信|钉钉|飞书|WPS|Office|Word|Excel|PPT|Outlook|Notepad\+\+|VS\s*Code|VSCode|Steam|Photoshop|After\s*Effects|Adobe|AutoCAD|Docker|\.exe|软件|程序|应用|工具|浏览器)/i,
  /(记事本|命令提示符|cmd|powershell|Chrome?|Edge?|QQ|微信|钉钉)\s*(打开|启动|运行|关掉|关闭|退出|停止)/i,
  // A2. 窗口操作（窗口词 + 操作词；或应用名 + 窗口操作词）
  /(窗口|把.+窗口.+)(最小化|最大化|还原|置顶|前置|切到|切回|隐藏|显示|关闭|拖动|移动|调整大小)/i,
  /(切到|切回|切换到).+(窗口|程序|软件|记事本|浏览器|Chrome|QQ|微信|钉钉|飞书)/i,
  /(把|将|给).*?(记事本|浏览器|Chrome|QQ|微信|钉钉|飞书|WPS|Office|Word|Excel|Photoshop|Docker|Steam).*?(最小化|最大化|置顶|前置|隐藏|显示|关闭)/i,
  // A3. 键盘 / 快捷键
  /\b(按|按下|敲|点击)\s*(键|按键|组合键|快捷键|按钮)/i,
  /(ctrl|alt|shift|win)\s*\+\s*(c|v|x|z|s|a|t|w|d|f|r|esc|enter|tab)\b/i,
  /(剪贴板|复制粘贴|复制到剪贴板|粘贴到|复制一下|粘贴一下)/i,
  // A4. 鼠标 / 光标
  /(鼠标|光标|滚轮|拖拽|拖放|拖动|左键|右键|双击|单击)(移动|移到|拖到|点击|操作|控制)?/i,
  /(屏幕|桌面).+(点击|操作|控制)/i,
  // A4b. 桌面/电脑上已打开的软件 + 做设计/排版
  /(桌面|电脑上|屏幕上)(已|已经|正在)?(打开|运行|开着)?的?.{0,24}(软件|程序|应用|工具|窗口).{0,40}(进行|做|排版|设计|编辑|处理|制作|弄)/i,
  // A4c. 点名「用 X 桌面软件做 Y」
  /用\s*(cdr|coreldraw|photoshop|ps|illustrator|premiere|indesign|wps|office|word|excel|ppt|powerpoint)\b\s*(软件|程序|工具|设计软件)?\s*(排|做|设计|编辑|处理|制作|弄|搞)/i,
  // 反向语序：「点击屏幕上的登录按钮」
  /(点击|按下|点开|操作|控制).*(屏幕|桌面)/i,
  // A5. 文件系统操作
  /(文件|文件夹|目录).+(重命名|移动|删除|复制|剪切|解压|压缩)/i,
  /(重命名|移动|删除|复制|剪切|解压|压缩).+(文件|文件夹|目录|垃圾)/i,
  // A6. 桌面快捷方式 / 图标
  /(桌面|开始菜单).{0,24}(快捷方式|图标|\.lnk)/i,
  /(快捷方式|图标).{0,24}(桌面|开始菜单|双击)/i,
  /\.lnk\b/i,
  // A6b. 「搜索/查找/列出 桌面（电脑/本机）上的软件」
  /(搜索|搜寻|查找|找|列出|列一下|看看|查看|看下).{0,8}(桌面|电脑|本机|机器|系统).{0,6}(软件|程序|应用)/i,
  /(桌面|电脑|本机|机器).{0,6}(上|里|中)?的?.{0,6}(软件|程序|应用)(有|装了|安装)/i,
  /(装了|安装了|装了哪些|安装了哪些|有哪些).{0,10}(软件|程序|应用)/i,
  // B. 系统程序 / 工具
  /\b(tasklist|taskkill|sc\s+stop|sc\s+start|net\s+stop|net\s+start|msiexec|regedit|gpedit|hosts\s*文件|控制面板|设备管理器|任务管理器|服务管理器|磁盘管理|资源管理器|网络连接)/i,
  // G. 路径 / 盘符（去掉末尾 \b —— 中文边界和 \b 不兼容）
  /\b(c:\\|d:\\|e:\\|program\s*files|appdata|users|public|documents|downloads|桌面|文档|下载)/i,
  // D. 系统状态操作
  /(休眠|睡眠|锁屏|关机|重启|注销|登出|待机)/i,
  /(屏幕截图|截一下屏|截屏|录屏|录一下屏|拍屏)/i,
  /(安装驱动|驱动更新|驱动安装)/i,
  /(网络设置|ip\s*地址|防火墙|ping|tracert|netstat)/i,
  /(声音设置|音量|静音|麦克风|音频设备)/i,
  // E. 明确提"操作系统/电脑/桌面" + "操作"（两种顺序都算）
  /(操作系统|电脑|桌面).*(操作|控制|管理|设置)/i,
  /(操作|控制|管理).*(操作系统|电脑|桌面)/i,
  /\bos\s*操作|system\s*操作|desktop\s*操作/i,
  // F. 直接点名 OS 动作 + 代词（"运行它" / "打开一下"）—— hybrid 兜底
  /(运行|执行|打开|启动)(它|这个|那个|一下)/i,
  /(帮我|请|麻烦).*(操作|控制|点开|打开|关掉|关闭)/i,
  // 🔧 V8.5 运维/部署类
  /(部署|搭建|安装|配置|配置).*(网关|服务|服务器|8787|8788|端口|daemon|后台|守护进程)/i,
  /(网关|服务|守护进程).*(部署|搭建|安装|启动|运行)/i,
  /\b(8787|8788|8789|8790)\b/i,
  // 🔧 V8.5 PowerShell / cmd 执行
  /(执行|跑|运行).*(powershell|cmd|命令|脚本|bat|ps1)/i,
];

/** 纯代码 / 网页生成意图词（命中 + 未命中 DESKTOP_KEYWORDS → 纯 web） */
const CODE_ONLY_KEYWORDS: RegExp[] = [
  /\b(c\+\+|\.cpp|\.h\b|\.hpp\b|cpp17|cpp20|visual\s*studio|vc\+\+)\b/i,
  /\b(python|\.py\b|pytest|pip\s+install|flask|django|fastapi|pyinstaller|tkinter|pyqt)\b/i,
  /\b(html|\.html\b|javascript|\.js\b|\.ts\b|vue|react|svelte|angular|tailwind|css|\.css\b)\b/i,
  /(写|做|制作|生成|开发|构建|编译|打包|弄|实现|搭|造).+(游戏|应用|程序|组件|网页|页面|插件|工具|脚本|小程序|网站|系统|软件|app|api|dashboard|看板|数据大屏)/i,
  /(贪吃蛇|俄罗斯方块|扫雷|2048|计算器|浏览器扩展|chrome\s*extension|vs\s*code\s*插件|vscode\s*extension)/i,
  // V8.6：服务端/守护进程是代码任务
  /(守护进程|后台服务|daemon|服务端|微服务|中间件|反向代理)/i,
];

/** 快速命中：只扫文本前 300 字（够识别意图，整段扫反而会被代码片段里的关键词误伤） */
function head(text: string, n = 300): string {
  return text.slice(0, n);
}

/**
 * 需求可执行性判定（纯函数，零副作用，便于单测）。
 *
 * 判定规则（优先级从高到低）：
 *   ① 命中 DESKTOP_KEYWORDS 且未命中任何 CODE_ONLY_KEYWORDS → "desktop"
 *   ② 同时命中 DESKTOP_KEYWORDS 和 CODE_ONLY_KEYWORDS → "hybrid"（两边都要）
 *   ③ 命中 CODE_ONLY_KEYWORDS 但未命中 DESKTOP_KEYWORDS → "web"
 *   ④ 两者都未命中 → "web"（保守：不阻断，让网页 AI 先试）
 */
export function classifyExecutionMode(
  text: string,
  /** 副脑结果（可选）：副脑判 desktop 且高置信（≥70）时，即使正则漏判也按桌面操作接管 */
  brain?: BrainActionHint | null,
): ExecutionMode {
  const h = head(String(text || ""));
  if (!h.trim()) return "web";

  if (brain?.intent_type === "desktop" && (brain.confidence ?? 0) >= 70) {
    return "desktop";
  }

  // 删除具体文件应走 delete_entry 工具闭环，而不是被 A5 判成 OS 桌面操作
  if (DELETE_FILE_ACTION_RE.test(h)) return "web";
  // 移动/改名具体文件应走 move_file / rename_file 工具闭环
  if (MOVE_FILE_ACTION_RE.test(h)) return "web";

  const hasDesktop = DESKTOP_KEYWORDS.some((re) => re.test(h));
  const hasCode = CODE_ONLY_KEYWORDS.some((re) => re.test(h));

  if (hasDesktop && !hasCode) return "desktop";
  if (hasDesktop && hasCode) return "hybrid";
  return "web";
}

/**
 * 解释器：为什么判了这个 mode？返回给前端作为引导条的原因说明。
 * 纯函数 + 可测；未命中关键词时返回通用说明。
 */
export function explainExecutionMode(mode: ExecutionMode, text: string): string {
  const h = head(String(text || ""));
  const reasons: string[] = [];
  for (const re of DESKTOP_KEYWORDS) {
    const m = h.match(re);
    if (m && m[0] && !reasons.includes(m[0])) reasons.push(m[0]);
    if (reasons.length >= 3) break;
  }
  switch (mode) {
    case "desktop":
      return reasons.length
        ? `检测到操作系统级操作关键词：${reasons.join(" / ")} —— 网页 AI 只在浏览器沙盒里，碰不到真实电脑。`
        : "检测到操作系统级操作需求 —— 网页 AI 只能在浏览器沙盒里运行，无法启动软件、操作鼠标键盘或管理文件。";
    case "hybrid":
      return reasons.length
        ? `既有代码生成又有 OS 操作（${reasons.join(" / ")}） —— 需要先走开发者模式拿到 SendInput 能力。`
        : "既有代码生成又有操作系统操作 —— 建议用开发者模式，SendInput 全链路能同时满足。";
    case "web":
      return "这是纯代码 / 网页交互任务 —— 网页 AI 能搞定。";
  }
}
