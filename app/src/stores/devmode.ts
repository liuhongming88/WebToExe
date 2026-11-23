// 🚀 开发者模式：纯 API 驱动，彻底不碰网页 RPA（web_ai_bridge.js）。
//
// 用户点发送 → 直接请求「外脑网关」（OpenAI 兼容 /chat/completions，如 DSH 本地网关）
// → 代码落盘 → 本地编译 → 编译失败把报错原样发回网关重写（最多 2 次）→ 仍失败则中止。
import { defineStore } from "pinia";
import { api, errMsg, type BookExtractResult, type BrainConfig } from "../api/invoke";
import type { BuildDone } from "../api/events";
import { onDevFallback, onDevStream, onDevWarn } from "../api/events";
import { useBuildStore, NO_SOURCE_TOAST_TEXT } from "./build";
import { usePreviewStore } from "./preview";
import { useProjectStore } from "./project";
import { classifyExecutionMode, classifyUserIntent, decomposeRequirement, isAnalyzeIntent, isPureChatTurn, MODEL_FALLBACK_RULE, useRequirementStore } from "./requirement";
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
import {
  designIntelligenceBlock,
  shouldApplyDesignIntelligence,
} from "../utils/designIntelligence";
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
const MAX_LINES = 260;

/**
 * 命门守卫用的「用户明令禁止读取」识别。
 * 命中含义：用户不想让模型先读现状就直接覆盖 —— 此时覆盖命门文件必须硬拒绝（⛔），
 * 不能为了走 B 级备份就偷偷读一次，否则「不要读取任何文件」这句需求形同虚设。
 */
const FORBID_READ_RE =
  /(不要|别|禁止|不许|无需|不准)(先)?(读取|读|查看|打开)(任何|所有|工程|项目)?(文件|源码|目录)/;

/**
 * 用户明确在问「上次为什么失败 / 接着修」时才注入最近失败上下文。
 * 无关的新任务不注入，避免把上一个项目的报错带进新需求。
 */
const WANTS_LAST_FAILURE_RE =
  /(上次|上一次|刚才|之前).{0,12}(失败|报错|错误|没成功|未完成|中断|问题)|为什么.{0,10}(失败|没成功|不行)|失败原因|自行修复|接着修|继续修|续跑/;

/** 按语言推算本轮会写入的入口文件（与后端 write_code 的落盘约定一致），用于写盘前的命门预判 */
function guardEntryFor(language: string | undefined): string {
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
 * 强制状态注入（第 1 条）：每次模型请求前必须带 [Environment: Files=..., Tools=..., OS=...]。
 * 确保环境快照（TTL 5min 缓存），快照失败返回占位不阻断主任务。
 */
async function envBlockFor(root: string | null | undefined, language: string): Promise<string> {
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
const MAX_FIX_ROUNDS = 2;
/** 安检机判定「代码被截断」后，自动补要完整代码的次数 */
const MAX_TRUNC_RETRY = 2;
/** 写盘被拒的错误文案：命中即为输出截断，可自动补要，不必直接判失败。
 * C++ 由大括号配平判定（"右大括号不配平"）；HTML/H5 由 `html_fatal_problem` 判定
 * （"缺少 </html> 结束标签（输出被截断）"）。两类都必须走补要，否则 HTML 截断只能人工重试。 */
const TRUNC_WRITE_RE = /不配平|疑似被截断|输出被截断|HTML 不完整|缺少 <\/html>/i;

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
const CONTINUE_TAIL_CHARS = 1200;
/** 拼接去重的最短重叠长度：低于它的重复多为标点/短标签，强行去重会吃掉真实代码 */
const STITCH_MIN_OVERLAP = 24;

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
const BUILD_TIMEOUT_MS = 240_000;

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
function dirOfPath(p: string): string {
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
const CONSTRAINT = [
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
const FORCE_DEGRADE_RULE = [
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
  CONSTRAINT,
].join("\n");

/**
 * 纯桌面操作系统提示（开发者模式 OS 通道）。
 * 只做真实键鼠/窗口/应用操作，不写代码、不编译；避免「打开记事本」被当成生成代码。
 */
const DESKTOP_OPERATE_SYSTEM = [
  "你是本机桌面操作专家，负责把用户的「操作系统级需求」真实执行完成。",
  "只允许通过工具操作，严禁只回复文字步骤；每一步都要落地。",
  "0. 用户这一句如果是在补全上一轮的问题（例如只说「桌面上的 X 快捷方式图标」），直接按它执行：不要复述、不要反问、不要再确认；缺信息先自己查（desktop_find / open_app）；",
  "1. 先 desktop_pointer 拿屏幕尺寸与鼠标位置；需要目标窗口时 desktop_input action=focus 前置；",
  "2. 普通应用（有 UIA 树）优先 desktop_snapshot / desktop_find 拿 ref → desktop_act（不抢焦点）；",
  "3. 无 UIA 树的自绘窗口 / 游戏 / 画布：先 desktop_look 看图拿文字与控件坐标 → desktop_pointer 定位 → desktop_input（click/type/key/hotkey/scroll/drag）；",
  "4. 打开应用用 open_app；文件移动/删除用 move_file / delete_entry；",
  "5. 用户拒绝授权时不要绕过或重复重试，改为说明原因并停止；",
  "6. 操作后用 desktop_snapshot 或再次定位核验结果，最后用 finish 收尾，用一两句话说明实际做了什么。",
  "铁律：本通道不写代码、不编译；用户要写程序请走代码任务。",
].join("\n");

/** 混合任务（代码 + OS 操作）时追加到代码闭环系统提示的能力说明 */
const DESKTOP_OPERATE_PROMPT = [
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
const BOOK_KNOWLEDGE_RULES = [
  "【book-to-skill 执行约束】",
  "1. 本通道只产出 Markdown 知识文件（SKILL.md / chapters / glossary / patterns / cheatsheet），不写可执行代码、不调用 compile；",
  "2. 本轮已由平台完成正文抽取，用户消息里会给出章节清单与相对路径；不要再调用 book_extract 重复抽取；",
  "3. 一次只 read_file 读一章，写完这一章再读下一章，禁止把全文灌进上下文；",
  "4. 输出目录：用户明确指定就用用户的；否则写到 <项目根>/skills/<slug>/；",
  "5. 每章写完立即用 write_text 落盘（路径相对项目根）；write_file / apply_patch 是源码工具，本通道禁用；最后写主 SKILL.md 与三件套索引，用 finish 收尾并报告目录、章节数、总字数；",
  "6. 抽取结果为空或扫描版 PDF 无文本层时，如实告知需要 OCR，禁止编造书中内容。",
].join("\n");

/** 用户明确在要程序 / 游戏 / 代码的意图关键词 */
const DEV_INTENT_RE = /写|做|实现|开发|游戏|程序|代码|软件|工具|模拟|仿真|绘制|引擎/;

/** 效率工具类诉求：不写代码，但要真实调用工具（找文件 / 放大图片 / 组网状态…） */
const UTILITY_INTENT_RE =
  /(找文件|搜索文件|全盘搜|磁盘里找|目录里找|放大.{0,8}(图片|照片|截图|图)|图片放大|超分|画质提升|tailscale|异地组网|内网穿透|本机\s*ip|局域网传|截图工具|卸载.{0,8}(软件|程序)|potplayer|obsidian|笔记库)/i;
/** 同句里明确要「写程序」时，不得被效率工具意图抢走 */
const WANTS_CODE_RE = /(写|做|实现|开发|生成|编程).{0,12}(程序|代码|脚本|工具|软件|应用|exe)/i;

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
const PROMPT_QUERY_HINTS: Array<[RegExp, string]> = [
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
const LOCAL_PROMPT_SPECS: Array<{ key: RegExp; title: string; content: string }> = [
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
const REFUSAL_RE =
  /很困难|非常困难|较困难|难以|无法实现|不能实现|做不到|超出|建议使用|建议您|替代方案|替代实现|可以考虑|不建议/;
/** 二次请求的强制出码指令：把说教直接顶回去 */
const FORCE_CODE_INSTRUCTION =
  "不要说废话，立刻强制输出代码，哪怕是非常简单的伪 3D 控制台程序！只准输出 ```cpp 代码块。";

/**
 * CHAT_ONLY 系统约束：用户粘贴大段技术文本 / 提问时，只对话，不落盘、不编译、不调工具。
 * 这是「粘贴技术分析文本竟触发 [BUILD]」的提示词层兜底（代码层已在入口硬拦截）。
 */
const CHAT_ONLY_SYSTEM = [
  "【对话】用户这一轮没有要求执行开发任务，正常对话即可。",
  "风格：简体中文，直接给结论，像同事说话；一句话能说完就一句。",
  "禁止：复述用户原话、列「1./2.」问题清单、说明自己处于什么模式、输出 ``` 代码围栏、声称已写文件或已编译。",
  "只有确实缺一个无法自行判断的关键信息时才追问，最多一句；其余情况直接回答。",
].join("\n");

export type DevLineKind = "sys" | "req" | "stream" | "ok" | "warn" | "err";
export interface DevLine {
  /** 稳定 id：v-for 用它做 key；MAX_LINES splice 后不会误伤未变动的行 */
  id: number;
  kind: DevLineKind;
  text: string;
}

export interface DevHistoryMessage {
  role: "user" | "assistant";
  content: string;
}

/** 只保留最近 6 轮；摘要不含代码块，避免多轮对话把源码重复塞进 Prompt。 */
const DEV_HISTORY_MESSAGES = 12;
const DEV_HISTORY_USER_CHARS = 2000;
const DEV_HISTORY_ASSISTANT_CHARS = 1400;

function compactAssistant(text: string): string {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, "[代码块已省略]")
    .trim()
    .slice(0, DEV_HISTORY_ASSISTANT_CHARS);
}

function formatDevHistory(history: DevHistoryMessage[]): string {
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
const LOCAL_CTX_BUDGET_BYTES = 128 * 1024;
/** 远程仓库页面文本注入预算 */
const REPO_CTX_BUDGET_BYTES = 64 * 1024;

/** http/https 链接（GitHub / Gitee 等远程仓库页面） */
const REPO_URL_RE = /https?:\/\/[^\s"'<>()\u4e00-\u9fa5]+/i;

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
function jobModel(job: DevJob, dispatch?: Record<string, string>): string | undefined {
  const m = (job.model || "").trim();
  return m || dispatch?.[job.id] || undefined;
}

/**
 * 构建【当前项目本地上下文】块：文件列表 + 核心源码。
 * 平台自动读取 projectStore.root 下的源码（用户无需提供 URL/路径）。
 * 项目不可读或为空时仍返回可读占位，绝不抛错；返回空串表示「无项目可注入」。
 */
async function buildLocalProjectContext(root: string): Promise<string> {
  if (!root) return "";
  let bundle;
  try {
    // 全量扫描（扫整个项目根、认全量语言）：分析任意项目时能把前端/脚本项目
    // 的真实源码注入上下文，而不是得到「暂无源码文件」让模型反过来瞎问。
    bundle = await api.readProjectSourcesAll(root);
  } catch {
    return "\n【本地项目分析上下文】\n项目目录：" + root + "\n文件列表：（项目源码读取失败）\n";
  }
  const header = [
    "",
    "【本地项目分析上下文】",
    `项目目录：${root}`,
  ];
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
async function buildLocalFileContext(path: string): Promise<string> {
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
const MAX_STREAM_CHARS = 20000;
/** 开发者网关在 providers.json 中的固定 id（保存配置时覆盖，不影响其他供应商） */
const GATEWAY_PROVIDER_ID = "dev-gateway";
/** 内置免费池网关（Rust 内嵌，免 Key；端口被占时由 Rust 上浮后重写回 8787） */
const FREE_POOL_BASE = "http://127.0.0.1:8787/v1";
/** 用户自己那套「我的 API」记在这里：切回免费池再切回来时不用重填 */
const LS_CUSTOM_GATEWAY = "webtoexe.devgateway.custom";

/** 是不是指向本机免费池网关（空值也算：默认就是免费池） */
function isFreePoolBase(base: string): boolean {
  const b = base.trim().toLowerCase();
  if (!b) return true;
  return /^https?:\/\/(127\.0\.0\.1|localhost):87\d\d/.test(b);
}

/** dev-stream / dev-fallback 事件只绑定一次，避免多轮请求重复注册 */
let devUnlisten: Array<() => void> = [];

/**
 * 流式渲染批次缓冲区：SSE 每 token 直接改响应式 lines[streamIndex].text 会让 v-for
 * 每 token 重渲染（2 万字符 / ~2000 token 累计 O(n²)），并且 renderMarkdown 缓存
 * 按全文取键必然 miss。这里把增量堆到 pendingBuf，用 STREAM_FLUSH_MS 定时的
 * 单一定时器一次性合并进 lines，把响应式写入频率压到 10 次/秒。
 * 非响应式，模块级；clear 与 streamCode 都要显式清空。
 */
const STREAM_FLUSH_MS = 100;
let pendingBuf = "";
let flushTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * 一轮模型输出的原始全文（未过滤）+ 已提交可见长度。
 * 工具闭环的模型每轮会先吐 ```plan 围栏（协议元数据，终端已有计划面板显示），
 * 原样滚进终端就是一堆 JSON 噪音；这里按「重算可见文本快照」的方式把它剔掉，
 * 保证终端里滚的是真正的正文/代码。
 */
let streamRaw = "";
let streamVisibleLen = 0;
/** 本轮已经打印过的步骤状态（title → 上次打印的状态），同一轮状态没变就不重复打 */
let planStatePrinted = new Map<string, string>();
/** 第几轮模型输出（用于终端里的轮次分隔线，不再每轮把 6 条计划全量重打） */
let streamTurnSeq = 0;
/** 这一轮是否已经吐出过内容（正文 / 代码 / 计划任意一种），决定下一轮开头要不要打分隔线 */
let turnHadOutput = false;

const PLAN_STATUS_CN: Record<string, string> = {
  done: "已完成",
  doing: "进行中",
  pending: "待开始",
  todo: "待开始",
  blocked: "受阻",
  skipped: "跳过",
  fail: "失败",
  failed: "失败",
};

/** 从（可能还没闭合的）plan 围栏里抽出 { title, status }（字段顺序任意，解转义后） */
export function planStepStates(raw: string): Array<{ title: string; status: string }> {
  const out: Array<{ title: string; status: string }> = [];
  let i = 0;
  while (i < raw.length) {
    const start = raw.indexOf("```plan", i);
    if (start < 0) break;
    const end = raw.indexOf("```", start + 7);
    const body = raw.slice(start, end < 0 ? raw.length : end);
    // 按 title 出现顺序扫；status 取同一对象内（到下一个 title 之前）最近的那个。
    // 围栏未闭合、对象还缺右引号时也要能先冒出标题（终端不能干等）。
    const titleRe = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
    const titleHits: Array<{ index: number; title: string }> = [];
    let tm: RegExpExecArray | null;
    while ((tm = titleRe.exec(body))) {
      titleHits.push({
        index: tm.index,
        title: tm[1].replace(/\\(["\\/])/g, "$1").replace(/\\n/g, " ").trim(),
      });
    }
    titleHits.forEach((hit, k) => {
      if (!hit.title) return;
      const nextIdx = k + 1 < titleHits.length ? titleHits[k + 1].index : body.length;
      const seg = body.slice(hit.index, nextIdx);
      const s = /"status"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(seg);
      out.push({ title: hit.title, status: (s?.[1] ?? "pending").trim().toLowerCase() });
    });
    if (end < 0) break; // 围栏还没闭合：先按已到达的内容算，闭合后继续
    i = end + 3;
  }
  return out;
}

/** 去掉 ```plan … ``` 围栏（含未闭合到文末的情况）：协议块不进终端，正文照常流 */
function stripPlanFences(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const start = raw.indexOf("```plan", i);
    if (start < 0) {
      out += raw.slice(i);
      break;
    }
    out += raw.slice(i, start);
    const end = raw.indexOf("```", start + 7);
    if (end < 0) break; // 围栏还没闭合：后面全部丢弃（闭合后再来接上）
    i = end + 3;
  }
  return out;
}

/**
 * 把 pendingBuf 一次性合并进当前 stream 行；调用方必须已经拿到 store 实例。
 * 走单次响应式写入，避免 v-for 每 token 重渲染。
 */
function flushStreamPending(store: {
  lines: DevLine[];
  streamIndex: number;
  streamCount: number;
  lineSeq: number;
}): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!pendingBuf) return;
  const chunk = pendingBuf;
  pendingBuf = "";
  if (store.streamIndex < 0 || store.streamIndex >= store.lines.length) {
    // 没有活跃 stream 行（首轮或 splice 后 index 漂出）：新建一行
    store.lines.push({ id: ++store.lineSeq, kind: "stream", text: "" });
    store.streamIndex = store.lines.length - 1;
  }
  if (store.streamCount >= MAX_STREAM_CHARS) return;
  const remain = MAX_STREAM_CHARS - store.streamCount;
  if (chunk.length > remain) {
    store.lines[store.streamIndex].text += chunk.slice(0, remain);
    store.streamCount = MAX_STREAM_CHARS;
    store.lines[store.streamIndex].text += "\n…（输出过长，终端只显示前 20000 字符）";
    return;
  }
  store.lines[store.streamIndex].text += chunk;
  store.streamCount += chunk.length;
}

/** 等本轮构建结束：build.start 受理后 stage 立刻离开 idle，结束时会回到 done/failed */
function waitBuildDone(timeoutMs = BUILD_TIMEOUT_MS): Promise<BuildDone | null> {
  return new Promise((resolve) => {
    const build = useBuildStore();
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (!build.busy) {
        clearInterval(timer);
        resolve(build.done);
      } else if (Date.now() - t0 > timeoutMs) {
        clearInterval(timer);
        resolve(null);
      }
    }, 400);
  });
}

/** Self-Improving 级别三 · 源码自举危险开关持久化 key */
const SELFEDIT_KEY = "__wte_brain_selfedit";
/** Self-Improving 级别四 · 组合技能自动触发开关持久化 key */
const AUTOCOMBO_KEY = "__wte_brain_autocombo";
/** 开发者模式「权限审批级别」持久化 key：manual/auto/full/custom */
const RUNPERM_KEY = "__wte_dev_runperm";
/** 读取源码自举危险开关（默认关：危险操作必须显式开启，绝不默认放行） */
function readSelfEditPersisted(): boolean {
  try {
    return localStorage.getItem(SELFEDIT_KEY) === "1";
  } catch {
    return false;
  }
}
/** 读取组合技能自动触发开关（默认开：用户决策——复杂任务成功闭环后自动打包技能；
 * "0" 显式关闭，"1" 或从未设置均视为开，保证升级用户拿到的是开）。 */
function readAutoComboPersisted(): boolean {
  try {
    const v = localStorage.getItem(AUTOCOMBO_KEY);
    return v === null ? true : v === "1";
  } catch {
    return true;
  }
}
/** 读取「权限审批级别」（默认 auto=自动审批：AI 自己审常规操作，危险指令才弹黄卡；
 *  尊重用户显式选择） */
function readRunPermissionPersisted(): "manual" | "auto" | "full" {
  try {
    const v = localStorage.getItem(RUNPERM_KEY);
    if (v === "manual" || v === "auto" || v === "full") return v;
    return "auto";
  } catch {
    return "auto";
  }
}

export const useDevmodeStore = defineStore("devmode", {
  state: () => ({
    // V8.0 启动姿态：开发者模式是会话内功能，开机一律回专业模式，不恢复上次选择。
    // （保留持久化会让用户「上次测完终端、下次打开直接落进终端」，被当成软件故障。）
    enabled: false,
    /**
     * Self-Improving 级别三 · 源码自举危险开关【允许主脑修改自身源码】。
     * 默认关：开启后主脑 System Prompt 注入「你的工作区是 WebToExeLhm 源码，
     * 你可以修改自己」，并暴露 read_self_source / apply_self_patch 工具。
     * 危险：主脑可自改 WebToExeLhm 源码（前端改动热重载，Rust 改动需重启）。
     */
    allowBrainSelfEdit: readSelfEditPersisted(),
    /**
     * Self-Improving 级别四 · 组合技能自动触发开关。
     * 默认开（用户决策）：复杂任务成功闭环（toolLoop 有成功步骤）后，静默把步骤
     * 自动打包成可复用组合技能插件；关闭则回到 ExtensionHub 手动一键组装。
     */
    autoComboSkill: readAutoComboPersisted(),
    /**
     * Agent 权限审批级别（3 选 1，默认 auto）：
     *   manual = 黄卡确认（所有危险 tool 执行前弹黄卡等你点允许）
     *   auto   = 自动审批（AI 自己审常规操作，高风险指令才弹黄卡）——默认
     *   full   = 完全访问（不经审批直接运行，最激进）
     */
    runPermission: readRunPermissionPersisted() as "manual" | "auto" | "full",
    /** 强制降级：选中后把「无大模型也能编译通过 + UI 完整」的硬约束注入给 AI */
    forceDegrade: false,
    busy: false,
    /**
     * 最近一次「编译打包」由托盘队列自己弹完成通知的时间戳。
     * TitleBar 在 busy 结束时据此跳过重复通知（非编译任务才补通知）。
     */
    lastTrayNotifyAt: 0,
    /**
     * V8.6 岗位分派消费健康度：jobId → 模型（仅本次运行，不持久化）。
     * 用户手动填的 job.model 永远优先；这里只填补空缺，把「采集了但没用」接上。
     */
    dispatchModels: {} as Record<string, string>,
    /** 本轮分派理由（人类可读，进日志） */
    dispatchNote: "",
    lines: [] as DevLine[],
    /** 最近 6 轮用户输入 + 模型/执行摘要（仅当前会话，不持久化） */
    history: [] as DevHistoryMessage[],
    /** 主脑调用 ask_user：是否正在等待用户作答 */
    askUserPending: false,
    /** 当前澄清问题 */
    askUserQuestion: "",
    /** 预设选项（空数组 = 仅自由输入） */
    askUserOptions: [] as string[],
    /** 作答回调：DevTerminal 面板提交/取消时 resolve */
    askUserResolve: null as ((answer: string | null) => void) | null,
    /** 队列排空中（防重入：任务结束会触发 drainQueue） */
    draining: false,
    /** DevLine 稳定自增 id；配合 v-for :key="l.id" 避免 splice 后整列表 patch */
    lineSeq: 0,
    /** 本轮流式输出所在行（-1 = 还没收到增量） */
    streamIndex: -1,
    /** 本轮已接收的流式字符数 */
    streamCount: 0,
    /**
     * 本轮是否已经吐出「看得见的东西」（正文或代码）。
     * 忙碌提示语靠它分档：已经在往外冒字 →「正在极速生成中」；
     * 一个字都还没来（模型在读上下文 / 出计划 / 等首 token）→「WebToExeLhm 正在深度思考，请稍后」。
     * 不清 Zero 就会有「明明没动静还喊极速」的假进度。
     */
    streamSeenText: false,
    /** 本轮是否已触发自动降级（主通道失败 → 备用通道） */
    fallbackUsed: false,
    /** 外脑网关配置（本地面板可直接改，保存后写入 brain 配置） */
    gateway: {
      baseUrl: "",
      model: "",
      apiKey: "",
    },
    /**
     * 悬浮岛发起、终端消费一次的指令信号（工具已收进底部悬浮岛，跨组件只能走 store）：
     * 每次 +1 表示「请打开一次 ＋ 菜单（本次操作目标 / 清空终端…）」。
     */
    terminalMenuTick: 0,
    /**
     * 物理急刹车令牌：每次开跑 +1；用户点「停止」时再 +1。
     * 流水线在每个 await 边界比对自己开跑时拿到的令牌，不一致就丢弃迟到结果——
     * 停了之后模型还会把结果吐回来，绝不能让它继续落盘/编译/烧 Token。
     */
    runSeq: 0,
    /** 停止看门狗句柄（150 秒兜底复位，防界面卡死在「停止中」） */
    stopWatchdog: 0 as unknown as ReturnType<typeof setTimeout>,
  }),
  getters: {
    /** 当前线路是不是内置免费池（终端工具栏那枚 chip 用它显示 🐑 / 💰） */
    onFreePool: (s): boolean => isFreePoolBase(s.gateway.baseUrl),
  },
  actions: {
    /** 悬浮岛「本次操作目标」入口：发一次信号，终端收到就把 ＋ 菜单弹开 */
    requestTerminalMenu() {
      this.terminalMenuTick += 1;
    },
    setEnabled(on: boolean) {
      const wasOn = this.enabled;
      this.enabled = on;
      // V8.0 状态互斥：进入开发者模式（DevTerminal 终端）时强制关闭所有引导遮罩，
      // 避免新手引导卡片与终端同时渲染导致界面状态重叠错乱。
      if (on) {
        // 开发者模式硬隔离：原生 WebView2 永远盖在 HTML 之上，必须立即隐藏中间网页子窗口，
        // 否则 DeepSeek 网页会直接压住 DevTerminal 终端 UI（且前端 v-show 挡不住原生层）。
        import("./webchat")
          .then(({ useWebchatStore }) => {
            try {
              const wc = useWebchatStore();
              wc.modeHidden = true;
              void wc.hardHideWebview();
              void wc.applyVisibility();
            } catch {
              /* webchat store 未就绪：MainLayout 的 dev.enabled watcher 兜底 */
            }
          })
          .catch(() => {
            /* 动态导入失败：MainLayout 的 dev.enabled watcher 兜底 */
          });
        import("./layout")
          .then(({ useLayoutStore }) => {
            try {
              useLayoutStore().forceHideOnboard();
            } catch {
              /* 布局 store 未就绪时由 OnboardingOverlay 的 !dev.enabled 互斥兜底 */
            }
          })
          .catch(() => {
            /* 动态导入失败：OnboardingOverlay 的 !dev.enabled 互斥兜底 */
          });
      } else if (wasOn) {
        // 🔧 V8.5 修复：从开发者模式切回专业模式时，必须把 WebView 从隔离状态恢复！
        // 之前只做了 setEnabled(true) 的单向隔离，setEnabled(false) 后 modeHidden 保持 true、
        // hardHideWebview 把 WebView 移到屏幕外（x=-10000）也没移回来 → WebView 永久黑障。
        Promise.all([
          import("./webchat").then(({ useWebchatStore }) => {
            const wc = useWebchatStore();
            wc.modeHidden = false; // 解除隔离标记
            // 如果是 agent.ts 的预检 dialog 自动切过来的，mounted 可能还是 false，需要重新 attach
            if (!wc.mounted || wc.error) {
              void wc.attach();
            } else {
              // 已经 mounted 只是被 hardHideWebview 移出去了 → 重新 show + 定位
              void wc.applyVisibility();
              void wc.updateBounds(true);
            }
          }),
          import("./log").then(({ useLogStore }) => {
            useLogStore().push("WEB", "🔄 已恢复中间网页（从开发者模式切回）", "info");
          }).catch(() => {}),
        ]).catch(() => {
          /* 动态导入失败：MainLayout watcher 兜底 */
        });
      }
      if (on) void this.loadGateway();
    },
    setForceDegrade(on: boolean) {
      this.forceDegrade = on;
    },
    /** Self-Improving 级别三：切换源码自举危险开关（持久化 + 仅影响工具可用性与 Prompt 注入） */
    setAllowBrainSelfEdit(on: boolean) {
      this.allowBrainSelfEdit = on;
      try {
        localStorage.setItem(SELFEDIT_KEY, on ? "1" : "0");
      } catch {
        /* 持久化失败不影响本次会话 */
      }
    },
    /** Self-Improving 级别四：切换组合技能自动触发开关（持久化） */
    setAutoComboSkill(on: boolean) {
      this.autoComboSkill = on;
      try {
        localStorage.setItem(AUTOCOMBO_KEY, on ? "1" : "0");
      } catch {
        /* 持久化失败不影响本次会话 */
      }
    },
    /** 把当前权限级别同步给 Rust 安全网关（启动时 / 设置变更后调用） */
    async syncRunPermission(): Promise<void> {
      await api.securitySetPermission(this.runPermission);
    },
    /** 切换 Agent 权限审批级别（3 选 1，持久化 + 同步给 Rust 安全网关） */
    setRunPermission(level: "manual" | "auto" | "full") {
      this.runPermission = level;
      try {
        localStorage.setItem(RUNPERM_KEY, level);
      } catch {
        /* 持久化失败不影响本次会话 */
      }
      void api.securitySetPermission(level).catch(() => {
        /* 老版本后端没有该命令时忽略：前端黄卡仍按 runPermission 生效 */
      });
    },
    toggle() {
      this.setEnabled(!this.enabled);
    },
    log(kind: DevLineKind, text: string) {
      // 每次 log 都要新建一行：先把 pendingBuf 提交，避免"上一秒的流式尾巴"落到新行之后
      flushStreamPending(this);
      this.lines.push({ id: ++this.lineSeq, kind, text });
      if (this.lines.length > MAX_LINES) {
        const removed = this.lines.length - MAX_LINES;
        this.lines.splice(0, removed);
        if (this.streamIndex >= 0) this.streamIndex -= removed;
      }
    },
    clear() {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      pendingBuf = "";
      streamRaw = "";
      streamVisibleLen = 0;
      planStatePrinted = new Map<string, string>();
      streamTurnSeq = 0;
      this.lines = [];
      this.lineSeq = 0;
      this.streamIndex = -1;
      this.streamCount = 0;
      this.streamSeenText = false;
      this.history = [];
      // 清空终端同时丢弃排队任务与中断标记，避免旧任务在用户无感知时继续跑
      try {
        useTaskQueueStore().clear();
      } catch {
        /* 单测 / 非 Pinia 环境忽略 */
      }
      // 清空终端时若有待回答的提问，resolve 为空串（= 跳过），避免工具循环永久挂起
      if (this.askUserResolve) {
        const resolve = this.askUserResolve;
        this.askUserPending = false;
        this.askUserQuestion = "";
        this.askUserOptions = [];
        this.askUserResolve = null;
        resolve(null);
      }
    },
    rememberTurn(user: string, assistant: string) {
      const u = user.trim().slice(0, DEV_HISTORY_USER_CHARS);
      const a = compactAssistant(assistant);
      if (!u) return;
      this.history.push({ role: "user", content: u });
      this.history.push({ role: "assistant", content: a || "（本轮无文字摘要）" });
      if (this.history.length > DEV_HISTORY_MESSAGES) {
        this.history.splice(0, this.history.length - DEV_HISTORY_MESSAGES);
      }
    },
    /**
     * 主脑调用 ask_user：把问题 + 选项挂到 state，返回一个 Promise，
     * 由 DevTerminal 的澄清面板在用户作答 / 跳过时 resolve。
     * 期间 busy 保持 true（工具循环仍在运行），但面板自带输入框，不依赖主 Composer。
     */
    askUser(question: string, options?: string[]): Promise<string | null> {
      this.askUserQuestion = question;
      this.askUserOptions = options ?? [];
      this.askUserPending = true;
      this.log("sys", `[ASK] 主脑向你提问：${question}`);
      return new Promise<string | null>((resolve) => {
        this.askUserResolve = resolve;
      });
    },
    /** DevTerminal 提交作答 / 跳过时调用，resolve 提问 Promise 并清空状态。 */
    resolveAskUser(answer: string | null) {
      const resolve = this.askUserResolve;
      this.askUserPending = false;
      this.askUserQuestion = "";
      this.askUserOptions = [];
      this.askUserResolve = null;
      if (answer !== null) {
        this.log("sys", `[ASK] 你的回答：${answer}`);
      } else {
        this.log("sys", "[ASK] 已跳过本轮提问");
      }
      if (resolve) resolve(answer);
    },
    /** 绑定网关 SSE 增量 + 降级事件（幂等） */
    async bindStream() {
      if (devUnlisten.length) return;
      devUnlisten = [
        await onDevStream((p) => this.appendStream(p.text, p.code === true)),
        await onDevFallback((p) => this.onFallback(p.label)),
        await onDevWarn((p) => this.onWarn(p.text)),
      ];
    },
    /** 流式容错提示：断流提取 / 自动重试（重试时另起流式行，避免与半截内容拼接） */
    onWarn(text: string) {
      if (!text) return;
      this.log("warn", text);
      if (text.includes("正在自动重试")) this.streamIndex = -1;
    },
    /** 主通道失败：按真实原因提示（402=渠道额度不足，不是「本地网关连不上」） */
    onFallback(label?: string) {
      if (this.fallbackUsed) return;
      this.fallbackUsed = true;
      const reason = (label || "").trim();
      const quota = /402|余额|额度|欠费|quota|insufficient/i.test(reason);
      this.log(
        "warn",
        quota
          ? `[WARN] 主通道额度不足${reason ? `（${reason}）` : ""}，正在切换下一条通道…（本地网关本身在线，请检查该上游渠道余额）`
          : `[WARN] 主通道不可用${reason ? `（${reason}）` : ""}，正在自动切换备用通道…`,
      );
    },
    /** 把网关增量堆到 pendingBuf；100ms 定时器批量合并进响应式 lines，避免逐 token O(n²) 重渲染 */
    appendStream(text: string, isCode = false) {
      if (!text) return;
      if (this.streamCount >= MAX_STREAM_CHARS) return;
      turnHadOutput = true; // 本轮有过输出：下一轮 beginStreamTurn 才会打轮次分隔线
      if (isCode) {
        // 写文件工具的参数正文：这就是要落盘的代码，直接铺进终端（不过滤、不占 plan 缓冲），
        // 让它像 `cat file` 一样一行行往上滚。
        this.streamSeenText = true; // 代码流也算「看得见的输出」，不是空转
        pendingBuf += text;
        if (flushTimer === null) {
          flushTimer = setTimeout(() => {
            flushTimer = null;
            flushStreamPending(this);
          }, STREAM_FLUSH_MS);
        }
        return;
      }
      // 先落到「本轮原始全文」，再按可见快照算增量：```plan 围栏会被剔掉，
      // 围栏内这段时间终端不动（不是卡死，是正在思考），闭合后正文立刻接上继续滚。
      streamRaw += text;
      // 但「正在思考」也不能一声不响：计划步骤一到就逐条打印，终端始终在往外冒字。
      // 去重口径（P1 计划重复输出修复）：同一轮里
      //   ① 新标题 → 打一行 `⇒ 计划 N：title`；
      //   ② 已打印过的标题只在**状态变化**时打一行 `⇒ 步骤 N：已完成/受阻/…`；
      //   ③ 状态没变一律不出声——不再每轮把整份计划重打一遍。
      const states = planStepStates(streamRaw);
      // 同一标题可能在本轮出现多次（模型整份重吐）：以最后一次出现的 status 为准
      const order: string[] = [];
      const latest = new Map<string, string>();
      for (const st of states) {
        if (!latest.has(st.title)) order.push(st.title);
        latest.set(st.title, st.status);
      }
      order.forEach((title, idx) => {
        const status = latest.get(title) ?? "pending";
        const prev = planStatePrinted.get(title);
        if (prev === undefined) {
          pendingBuf += `\n⇒ 计划 ${idx + 1}：${title}`;
          planStatePrinted.set(title, status);
          return;
        }
        if (prev !== status) {
          const cn = PLAN_STATUS_CN[status] ?? status;
          pendingBuf += `\n⇒ 步骤 ${idx + 1}：${cn}`;
          planStatePrinted.set(title, status);
        }
      });
      const visible = stripPlanFences(streamRaw);
      if (visible.length <= streamVisibleLen) {
        // 计划阶段只有步骤在长：仍要把增量冲出去，否则要等到正文才刷屏
        if (pendingBuf && flushTimer === null) {
          flushTimer = setTimeout(() => {
            flushTimer = null;
            flushStreamPending(this);
          }, STREAM_FLUSH_MS);
        }
        return;
      }
      pendingBuf += visible.slice(streamVisibleLen);
      streamVisibleLen = visible.length;
      this.streamSeenText = true; // 正文开始滚了 → 提示语切到「极速生成中」
      if (flushTimer !== null) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        flushStreamPending(this);
      }, STREAM_FLUSH_MS);
    },
    /** 新一轮模型输出开始：丢掉上一轮的原始缓冲，流式行从新的一行重新滚（工具循环每轮都调） */
    beginStreamTurn() {
      flushStreamPending(this);
      // 终端已清空 = 新任务开局：轮次从 1 数起，绝不继承上个任务的计数
      const freshSession = this.lines.length === 0;
      // 上一轮真的吐出过东西（正文/代码/计划）才加轮次分隔线，避免空轮也打一条
      const prevHadOutput = turnHadOutput;
      streamRaw = "";
      streamVisibleLen = 0;
      planStatePrinted = new Map<string, string>();
      turnHadOutput = false;
      if (freshSession) {
        streamTurnSeq = 0;
      } else if (prevHadOutput) {
        streamTurnSeq += 1;
        // 轮次分隔线：同一轮只输出变化的步骤状态，多轮之间靠这一行分界
        this.log("sys", `── 第 ${streamTurnSeq + 1} 轮 ──`);
      }
      this.streamIndex = -1;
      this.streamCount = 0;
      // 新一轮从「深度思考」起步：首 token 到达前不能谎报极速生成
      this.streamSeenText = false;
    },
    /** 读取已保存的网关配置（与设置页共用同一份 brain 配置） */
    async loadGateway() {
      try {
        const c = await api.getBrainConfig();
        this.gateway = { baseUrl: c.baseUrl ?? "", model: c.model ?? "", apiKey: c.apiKey ?? "" };
      } catch (e) {
        this.log("err", `读取网关配置失败：${errMsg(e)}`);
      }
    },
    /** 保存网关配置：强制 engine=api（开发者模式永远走 API，不走网页副脑） */
    async saveGateway(): Promise<boolean> {
      const baseUrl = this.gateway.baseUrl.trim().replace(/\/+$/, "");
      if (!/^https?:\/\//i.test(baseUrl)) {
        this.log("err", "Base URL 必须以 http:// 或 https:// 开头，例如 http://127.0.0.1:8787/v1");
        return false;
      }
      try {
        const c = await api.getBrainConfig();
        // 顶层字段会被 apply_active_provider 用激活 Provider 覆盖，
        // 因此必须把开发者网关同时写成一条独立 Provider 并设为激活项；
        // 这样也顺带避免上一个「免费池」标记劫持请求。
        const model = this.gateway.model.trim() || c.model.trim() || "deepseek-chat";
        const apiKey = this.gateway.apiKey.trim();
        const providers = (c.providers ?? []).filter((p) => p.id !== GATEWAY_PROVIDER_ID);
        providers.push({
          id: GATEWAY_PROVIDER_ID,
          name: "开发者网关",
          baseUrl,
          apiKey,
          model,
        });
        const next: BrainConfig = {
          ...c,
          enabled: true,
          engine: "api",
          baseUrl,
          model,
          apiKey,
          providers,
          activeProviderId: GATEWAY_PROVIDER_ID,
        };
        await api.saveBrainConfig(next);
        this.gateway = { baseUrl, model, apiKey };
        // 记住「我的 API」这一套：切回免费池再切回来时不用重填
        if (!isFreePoolBase(baseUrl)) {
          try {
            localStorage.setItem(LS_CUSTOM_GATEWAY, JSON.stringify({ baseUrl, model, apiKey }));
          } catch {
            /* 隐私模式 / 存储禁用：只在本次会话内有效 */
          }
        }
        this.log("ok", `网关已保存：${baseUrl} · ${model}${apiKey ? " · 已带密钥" : ""}`);
        return true;
      } catch (e) {
        this.log("err", `保存网关失败：${errMsg(e)}`);
        return false;
      }
    },
    /**
     * 一枚 chip 切线路：🐑 内置免费池 ⇄ 💰 我的 API。
     * 切到「我的 API」但从来没配过 → 返回 false，由界面提示去「设置 → 极客保险箱」填 Base/Key。
     */
    async setRoute(free: boolean): Promise<boolean> {
      if (free) {
        this.gateway = { baseUrl: FREE_POOL_BASE, model: "auto", apiKey: "" };
        const ok = await this.saveGateway();
        if (ok) this.log("ok", "已切到内置免费池（免 Key）");
        return ok;
      }
      let saved: { baseUrl?: string; model?: string; apiKey?: string } | null = null;
      try {
        const raw = localStorage.getItem(LS_CUSTOM_GATEWAY);
        if (raw) saved = JSON.parse(raw);
      } catch {
        saved = null;
      }
      if (!saved?.baseUrl) return false;
      this.gateway = {
        baseUrl: String(saved.baseUrl),
        model: String(saved.model ?? ""),
        apiKey: String(saved.apiKey ?? ""),
      };
      const ok = await this.saveGateway();
      if (ok) this.log("ok", "已切到我的 API");
      return ok;
    },
    /**
     * 一次性把返回代码写进终端：网关本身已经一次性返回完整结果，之前 240 字/10ms
     * 的假打字动画只是纯人为延迟（2 万字符 ≈ 830ms，修复轮 3 次 ≈ 2.5s 白等）。
     * 走 log("stream", ...) 自动分配 lineId，v-for 稳定 key 生效。
     */
    async streamCode(code: string) {
      const total = Math.min(code.length, 20000);
      const shown = code.length > total ? `${code.slice(0, total)}\n…（输出过长，终端只显示前 20000 字符）` : code;
      this.log("stream", shown);
    },

    /**
     * CHAT_ONLY · 大段纯文本只对话：
     * 用户粘贴技术分析 / 架构说明 / 长段提问时，只把文字交给网关回复，
     * 绝不启动 toolLoop、绝不 write_file、绝不调用编译器。
     */
    async chatOnly(requirement: string, extraContext?: string) {
      const req = requirement.trim();
      if (!req || this.busy) return;
      const skills = useSkillsStore();
      const usage = useUsageStore();
      this.busy = true;
      this.streamSeenText = false; // 开跑即「深度思考」，首 token 到达后才改口
      this.lines = [];
      this.streamIndex = -1;
      this.streamCount = 0;
      await this.bindStream();
      this.log("req", `> ${req.length > 500 ? `${req.slice(0, 500)}…` : req}`);
      try {
        this.log(
          "sys",
          "[CHAT] 意图判定：CHAT（无明确执行指令）→ 仅对话，不写文件、不编译",
        );
        const prompt = [
          CHAT_ONLY_SYSTEM,
          formatDevHistory(this.history),
          "",
          "【用户输入】",
          req,
          extraContext ? `\n${extraContext}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        this.log(
          "sys",
          `[TEAM] 岗位=${DEV_JOBS.chat.name} · 模型=${jobModel(DEV_JOBS.chat, this.dispatchModels) || "auto"} · 仅对话不落盘`,
        );
        const r = await api.generateDevCode(
          prompt,
          skills.language,
          "chat",
          jobModel(DEV_JOBS.chat, this.dispatchModels),
          DEV_JOBS.chat.persona,
        );
        usage.recordCall(prompt.length, (r.code?.length ?? 0) + (r.text?.length ?? 0));
        if (!r.ok) {
          this.log("err", r.note || "网关请求失败：请检查 Base URL / API Key / 模型名");
          notifyLocalGatewayOffline(r.note || "网关请求失败");
          return;
        }
        const reply =
          (r.text ?? "").trim() || (r.code ?? "").trim() || "（模型没有返回内容，请换个说法再试）";
        if (this.streamCount === 0) await this.streamCode(reply);
        this.rememberTurn(req, reply);
        this.log("ok", "[CHAT] 已回复，本轮未生成代码，也未触发编译");
      } catch (e) {
        const m = errMsg(e);
        this.log("err", `纯聊天请求异常：${m}`);
        notifyLocalGatewayOffline(m);
      } finally {
        this.busy = false;
      }
    },

    /**
     * OS 操作闭环（纯桌面任务）：不开项目、不写代码、不编译。
     * 走 runModelToolLoop + computer_use 工具，每个写动作在 Rust 侧挂起并发
     * security://approval，用户点【允许】后才真正执行 SendInput。
     */
    async operate(requirement: string): Promise<boolean> {
      const req = requirement.trim();
      if (!req) return false;
      if (this.busy) {
        const q = useTaskQueueStore();
        q.enqueue(req);
        this.log("sys", `[QUEUE] 当前任务执行中，已排队（前面还有 ${q.pending.length - 1} 个）：${req.slice(0, 60)}`);
        return true;
      }
      const skills = useSkillsStore();
      const project = useProjectStore();
      this.busy = true;
      this.streamSeenText = false; // 开跑即「深度思考」，首 token 到达后才改口
      this.lines = [];
      this.streamIndex = -1;
      this.streamCount = 0;
      await this.bindStream();
      this.log("req", `> ${req}`);
      try {
        this.log("sys", "[OS] 意图判定：桌面操作（computer_use 审批闭环）→ 不写代码、不编译");
        // 权限级别如实告知模型：完全访问下不要再让人“点允许”，手动/自动则如实说明
        const permLine =
          this.runPermission === "full"
            ? "当前权限：完全访问 —— 常规操作不会弹确认框，直接执行；删除与系统目录由底层硬拦截。"
            : this.runPermission === "manual"
              ? "当前权限：手动审批 —— 每个写操作都会弹确认框，等用户点允许。"
              : "当前权限：自动审批 —— 常规操作直接执行，高风险动作会弹确认框。";
        const envBlock = await envBlockFor(project.root || "", skills.language);
        const loop = await runModelToolLoop({
          system: `${DESKTOP_OPERATE_SYSTEM}\n\n${permLine}\n\n${DESKTOP_LOOP_PROMPT}`,
          user: `${req}\n\n${envBlock}`,
          history: this.history.map((m) => ({ ...m })),
          root: project.root || undefined,
          language: skills.language,
          expectBuild: false,
          maxTurns: await l6FrontMaxTurns(10),
          maxTokens: 4096,
          // 桌面闭环需要模型一上来就能直接调用，不必先 load_tool 多花一轮
          initialDisclosed: [
            "desktop_pointer",
            "desktop_snapshot",
            "desktop_find",
            "desktop_act",
            "desktop_input",
            "open_app",
            "move_file",
            "delete_entry",
          ],
          chat: (messages, tools, maxTokens) => api.devChatWithTools(messages, tools, maxTokens),
          askUser: (q, opts) => this.askUser(q, opts),
          shouldStop: () => useTaskQueueStore().shouldStop(),
          onProgress: (m) => this.log("sys", m),
        });

        if (loop.stopReason === "canceled") {
          this.log("warn", "[QUEUE] 桌面任务已按你的要求取消");
          this.rememberTurn(req, `${loop.content}\n（用户取消）`);
          return false;
        }
        if (!loop.ok) {
          const hint =
            loop.stopReason === "no_tool_calling"
              ? "当前模型/网关不支持 Function Calling，无法执行桌面操作；请换一个支持 tool_calls 的模型。"
              : `桌面操作未完成（${loop.stopReason}）：${loop.content.slice(0, 160)}`;
          this.log("err", hint);
          this.rememberTurn(req, hint);
          return false;
        }
        const text = (loop.content ?? "").trim();
        if (text && this.streamCount === 0) await this.streamCode(text);
        this.rememberTurn(req, text || "已完成桌面操作");
        const doneSteps = loop.steps.filter((s) => s.result.ok).length;
        this.log("ok", `[OS] 已完成 ${doneSteps} 步桌面操作`);
        return true;
      } catch (e) {
        const m = errMsg(e);
        this.log("err", `桌面操作异常：${m}`);
        notifyLocalGatewayOffline(m);
        return false;
      } finally {
        this.busy = false;
        void this.drainQueue();
      }
    },

    /**
     * 知识通道（book-to-skill）：书籍/文档 → 结构化 Agent Skill。
     * 只写 Markdown、不编译；用 book_extract 抽章节，按章读、按章写，控制 token。
     */
    async knowledge(requirement: string): Promise<boolean> {
      const req = requirement.trim();
      if (!req) return false;
      if (this.busy) {
        const q = useTaskQueueStore();
        q.enqueue(req);
        this.log("sys", `[QUEUE] 当前任务执行中，已排队（前面还有 ${q.pending.length - 1} 个）：${req.slice(0, 60)}`);
        return true;
      }
      const skills = useSkillsStore();
      const project = useProjectStore();
      this.busy = true;
      this.streamSeenText = false; // 开跑即「深度思考」，首 token 到达后才改口
      this.lines = [];
      this.streamIndex = -1;
      this.streamCount = 0;
      await this.bindStream();
      this.log("req", `> ${req}`);
      try {
        await skills.ensure();
        await skills.preload("book_to_skill");
        const skillMd = (skills.contents["book_to_skill"] ?? "").trim();
        let root = project.root;
        if (!root) {
          const ok = await project.ensureAuto("");
          if (!ok) {
            this.log("err", "没有可用项目目录：请先在左侧选择/创建一个目录，再转换书籍。");
            return false;
          }
          root = project.root;
        }
        // 范围检查：没给文档路径就不要浪费一轮 tool loop
        const found = req.match(
          /[A-Za-z]:[\\/][^\r\n"'`<>|]*?\.(pdf|epub|docx|html?|txt|md|markdown|rst|adoc)\b/i,
        );
        if (!found) {
          this.log("err", "请给出书籍/文档的绝对路径（支持 pdf / epub / docx / html / txt / md），例如：把 D:\\books\\xxx.pdf 转成技能");
          return false;
        }
        const bookPath = found[0];
        const stem = (bookPath.split(/[\\/]/).pop() ?? "book").replace(/\.[^.]+$/, "");
        const slug =
          stem
            .replace(/[^\w\u4e00-\u9fa5-]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 40) || "book-skill";
        const outDir = `${root}\\skills\\_sources\\${slug}`;
        this.log("sys", "[KNOWLEDGE] 书籍/文档 → Agent Skill（只写知识文件，不编译）");
        this.log("sys", `[KNOWLEDGE] 抽取中：${bookPath}`);
        let ex: BookExtractResult;
        try {
          ex = await api.bookExtract(bookPath, outDir);
        } catch (e) {
          this.log("err", `抽取失败：${errMsg(e)}`);
          return false;
        }
        const relOf = (p: string) => p.replace(root!, "").replace(/^[\\/]+/, "");
        const chapterList = ex.chapters
          .map((c) => `- 第 ${c.index} 章《${c.title}》 → ${relOf(c.file)}（${c.chars} 字）`)
          .join("\n");
        const brief = [
          req,
          "",
          "【平台已完成抽取】",
          `源文件：${ex.source}（${ex.format}）`,
          `章节工作目录（相对项目根）：skills/_sources/${slug}`,
          `共 ${ex.chapters.length} 章 / ${ex.totalChars} 字${ex.truncated ? "（已截断）" : ""}`,
          "章节清单：",
          chapterList,
          ex.notes.length ? `抽取提示：${ex.notes.join("；")}` : "",
          "",
          "【输出要求】",
          `- 技能目录：skills/${slug}/`,
          "- 用 write_text 写文件（路径相对项目根），逐章 read_file → 生成摘要 → write_text；",
          "- 最后写 SKILL.md / glossary.md / patterns.md / cheatsheet.md，并 finish 报告。",
        ]
          .filter(Boolean)
          .join("\n");
        this.log("sys", `[KNOWLEDGE] 抽取完成：${ex.chapters.length} 章，开始逐章生成…`);
        const envBlock = await envBlockFor(root, skills.language);
        const loop = await runModelToolLoop({
          system: [
            skillMd,
            BOOK_KNOWLEDGE_RULES,
            `[项目根] ${root}（所有路径均相对它）`,
          ]
            .filter(Boolean)
            .join("\n\n"),
          user: `${brief}\n\n${envBlock}`,
          history: this.history.map((m) => ({ ...m })),
          root: root ?? undefined,
          language: skills.language,
          expectBuild: false,
          maxTurns: await l6FrontMaxTurns(12),
          maxTokens: 8192,
          // 知识工具开局即展开，避免模型先 load_tool
          initialDisclosed: ["book_extract", "write_text"],
          chat: (messages, tools, maxTokens) => api.devChatWithTools(messages, tools, maxTokens),
          askUser: (q, opts) => this.askUser(q, opts),
          shouldStop: () => useTaskQueueStore().shouldStop(),
          onProgress: (m) => this.log("sys", m),
        });
        if (loop.stopReason === "canceled") {
          this.log("warn", "[QUEUE] 知识转换已按你的要求取消");
          return false;
        }
        if (!loop.ok) {
          const hint =
            loop.stopReason === "no_tool_calling"
              ? "当前模型/网关不支持 Function Calling，无法执行书籍转换；请换一个支持 tool_calls 的模型。"
              : `知识转换未完成（${loop.stopReason}）：${loop.content.slice(0, 160)}`;
          this.log("err", hint);
          this.rememberTurn(req, hint);
          return false;
        }
        const text = (loop.content ?? "").trim();
        if (text && this.streamCount === 0) await this.streamCode(text);
        this.rememberTurn(req, text || "已完成书籍 → 技能转换");
        const wrote = loop.steps.filter(
          (s) => s.result.ok && (s.call.name === "write_file" || s.call.name === "apply_patch"),
        ).length;
        this.log("ok", `[KNOWLEDGE] 已完成，写入 ${wrote} 个知识文件（未触发编译）`);
        return true;
      } catch (e) {
        const m = errMsg(e);
        this.log("err", `知识转换异常：${m}`);
        notifyLocalGatewayOffline(m);
        return false;
      } finally {
        this.busy = false;
        void this.drainQueue();
      }
    },

    /** 通过 build store 启动一次受跟踪构建，并等待真实 BuildDone。 */
    async runTrackedBuild(
      root: string,
      outputDir?: string,
      sourceHtmlPath?: string,
    ): Promise<BuildDone | null> {
      const build = useBuildStore();
      // V9.0 托盘挂机队列：入队 → 开跑 → 收尾，后端状态机负责排队/运行/通知。
      // 全链路失败都静默，挂机指示绝不阻塞或影响编译主流程。
      const tray = useTrayQueueStore();
      const trayId = await tray.push("编译打包中");
      await tray.begin(trayId, "编译打包中");
      let done: BuildDone | null = null;
      try {
        await build.start(root, outputDir, undefined, sourceHtmlPath);
        if (build.startError) {
          return {
            buildId: build.buildId ?? "",
            ok: false,
            code: "BUILD_START_FAILED",
            error: build.startError,
            durationMs: 0,
          };
        }
        done = await waitBuildDone();
        return done;
      } finally {
        // 出队 + 完成通知（无论成功/失败/超时；done=null 表示超时无结果，只出队不通知）。
        // 「仅窗口隐藏时通知、前台不打扰」属 P1 打磨（优雅通知形态）。
        const title = done ? (done.ok ? "🎉 构建完成" : "❌ 构建失败") : undefined;
        const body = done
          ? done.ok
            ? `产物已生成：${done.outputPath || `${root}\\dist`}`
            : (done.error || done.code || "编译失败").slice(0, 200)
          : undefined;
        await tray.finish(trayId, done?.ok ?? false, title, body, !!done);
        // 记下「本次编译已弹过通知」，TitleBar 不再补发非编译任务的完成通知
        if (done) this.lastTrayNotifyAt = Date.now();
      }
    },

    /** 已有项目的显式构建：直接走磁盘前置校验，不要求本轮必须先 write_file。 */
    async buildExisting(requirement: string): Promise<boolean> {
      const req = requirement.trim();
      if (!req || this.busy) return false;
      const project = useProjectStore();
      const skills = useSkillsStore();
      const toast = useToastStore();
      this.busy = true;
      this.streamSeenText = false; // 开跑即「深度思考」，首 token 到达后才改口
      this.lines = [];
      this.streamIndex = -1;
      this.streamCount = 0;
      await this.bindStream();
      this.log("req", `> ${req}`);
      try {
        this.log("sys", "[ROUTER] 意图判定：BUILD → 已有项目直接构建（无需本轮 write_file）");
        // 直读快速通道：需求里带本地 HTML 绝对路径 → 不依赖左侧当前构建项目，
        // 直接以该文件所在目录为根，把文件路径交给后端套壳打包。
        // 铁律：有 htmlPath 时**必须以该 HTML 所在目录为根**。否则会把别人项目
        // 根目录拿来用，产物名跟着旧项目标题走，直接把上一个项目的 exe 覆盖掉。
        const htmlPath = extractLocalHtmlPath(req);
        const root = htmlPath ? dirOfPath(htmlPath) : project.root;
        if (!root) {
          this.log("err", "请先选择已有项目目录（或直接给出 .html 文件的绝对路径），再执行编译或打包");
          this.rememberTurn(req, "构建未执行：尚未选择项目目录");
          return false;
        }
        // 产物名跟随需求：需求点名「用 g++ 编译出 snake.exe」→ 写 meta.product，
        // 物理产物就叫 snake.exe；列表展示仍走中文 title（贪吃蛇），两者解耦。
        if (!htmlPath) {
          const wanted = extractWantedProduct(req);
          if (wanted) {
            try {
              await api.setProjectProduct(root, wanted, extractWantedCnTitle(req));
              this.log("sys", `[FS] 产物名跟随需求：${wanted}.exe`);
            } catch (e) {
              this.log("sys", `[FS] 产物名写入失败（不影响构建）：${errMsg(e)}`);
            }
          }
        }
        if (htmlPath) {
          this.log("sys", `[BUILD] 直读快速通道：${htmlPath}（跳过代码生成，直接套壳打包）`);          const done = await this.runTrackedBuild(root, undefined, htmlPath);
          if (!done) {
            this.log("err", "构建等待超时，请查看执行日志后重试");
            this.rememberTurn(req, "直读打包等待超时");
            return false;
          }
          if (!done.ok) {
            this.log("err", `❌ 编译失败：\n${(done.error || done.code || "构建失败").slice(0, 3000)}`);
            toast.push("编译失败，详见开发者终端", 5000);
            this.rememberTurn(req, `直读打包失败：${done.error || done.code}`);
            return false;
          }
          const output = done.outputPath || `${root}\\dist`;
          this.log("ok", `✅ 编译成功，产物在 ${output}`);
          toast.push("🎉 编译成功！", 3000);
          this.rememberTurn(req, `直读本地 HTML 打包成功。源文件：${htmlPath}\n产物：${output}`);
          return true;
        }
        const result = await executeTool(
          { name: "compile", args: {} },
          {
            root,
            language: skills.language,
            waitForBuild: (buildRoot, _type, outputDir) => this.runTrackedBuild(buildRoot, outputDir),
          },
        );
        if (result.ok) {
          const done = result.data as BuildDone;
          const output = done.outputPath || `${root}\\dist`;
          // 已有项目同样验收：避免「退出码 0 但 dist 空 / 产物 0 字节」被当成成功。
          // V8.3：再叠一层意图契约验收，防止「产物能起但不是用户要的东西」蒙混过关。
          const acceptance = await acceptBuildWithIntent({
            root,
            outputPath: done.outputPath,
            language: skills.language,
            userNeed: req,
            contract: useRequirementStore().intentContract ?? undefined,
          });
          if (!acceptance.ok) {
            this.log("err", `❌ 构建成功但产物验收未通过：${acceptance.summary}`);
            this.rememberTurn(req, `已有项目构建成功但验收未通过：${acceptance.summary}`);
            toast.push("产物验收未通过，详见开发者终端", 5000);
            return false;
          }
          this.log("ok", `🧪 产物验收通过：${acceptance.summary}`);
          this.log("ok", `✅ 编译成功，产物在 ${output}`);
          toast.push("🎉 编译成功！", 3000);
          this.rememberTurn(req, `已有项目构建成功。产物：${output}\n验收：${acceptance.summary}`);
          return true;
        }
        const message = result.error?.message || "构建失败";
        if (result.error?.code === "NO_SOURCE_CODE") {
          this.log("warn", message);
          toast.push(NO_SOURCE_TOAST_TEXT, 5000);
        } else {
          this.log("err", `❌ 编译失败：\n${message.slice(0, 3000)}`);
          toast.push("编译失败，详见开发者终端", 5000);
        }
        this.rememberTurn(req, `已有项目构建失败：${message}`);
        return false;
      } catch (e) {
        const message = errMsg(e);
        this.log("err", `已有项目构建异常：${message}`);
        this.rememberTurn(req, `已有项目构建异常：${message}`);
        return false;
      } finally {
        this.busy = false;
      }
    },

    /**
     * 【自主提示词优化】宽泛需求 → 专业设计规范。
     * 先按英文检索词查 prompts.chat（中文原词在英文社区几乎 0 命中），
     * 远程不可达 / 无命中时立即回落到内置高分模板——保证增强链路永不空转。
     */
    async fetchPromptSpec(
      req: string,
    ): Promise<{
      title: string;
      votes: number;
      content: string;
      link?: string;
      source: "prompts.chat" | "local";
    } | null> {
      const queries = toPromptSearchQueries(req);
      const local = localPromptSpec(req);
      // 已命中具体类型（游戏 / 网页 / 看板 / 工具）：内置规范已足够专业，直接返回，零等待。
      if (local.title !== "通用工程规范（内置）") return local;
      // 未知类型才去 prompts.chat 碰运气：远程总预算 2.5s，绝不为了增强把主流程卡住。
      const deadline = Date.now() + 2500;
      for (const q of queries.slice(0, 2)) {
        const left = deadline - Date.now();
        if (left <= 300) break;
        try {
          const r = await Promise.race([
            api.promptSearch({ query: q, limit: 5 }),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.min(left, 2500))),
          ]);
          if (!r || !r.ok || !r.prompts.length) continue;
          const best = [...r.prompts].sort((a, b) => (b.votes ?? 0) - (a.votes ?? 0))[0];
          const content = (best.contentPreview || best.description || "").trim();
          if (content.length < 20) continue;
          return {
            title: best.title,
            votes: best.votes ?? 0,
            content: content.slice(0, 1200),
            link: best.link ?? undefined,
            source: "prompts.chat",
          };
        } catch {
          // 单个检索词失败不阻断，继续下一个 / 回落内置规范
        }
      }
      return local;
    },

    /**
     * 开发者工具闭环（问题② · DevTerminal 接入 toolRegistry）：
     * 用户输入「生成需求」时像专业模式一样走 runModelToolLoop——模型经 toolRegistry
     * 调 write_file / apply_patch 落盘、compile 本地构建验证、finish 收尾，而不是
     * 只做纯文本聊天。通道打到开发者网关（devChatWithTools），不受 API 兜底开关限制。
     *
     * 回退策略：分析类意图 / 网关不支持 function calling / 循环失败 → 回退 generate
     * （纯 API 流水线）。成功则复用 waitBuildDone 等跟踪构建结果。
     */
    async generateWithTools(requirement: string): Promise<boolean> {
      const req = requirement.trim();
      if (!req) return false;
      // 忙时不再静默丢弃：收进队列，等当前任务结束后串行执行
      if (this.busy) {
        const q = useTaskQueueStore();
        q.enqueue(req);
        this.log("sys", `[QUEUE] 当前任务执行中，已排队（前面还有 ${q.pending.length - 1} 个）：${req.slice(0, 60)}`);
        return true;
      }
      // 纯 OS 操作（打开/关闭软件、点击屏幕、按键、剪贴板…）：不写代码、不编译，
      // 直接走桌面操作审批闭环。必须放在 classifyUserIntent 之前 —— 这类话没有代码交付物，
      // 会被判成 CHAT 而只回话，导致「打开记事本」永远不执行。
      // 知识技能（book_to_skill）：只写 Markdown，不编译。必须放在代码闭环之前，
      // 否则写出的 SKILL.md / chapters 会被当成源码项目去编译。
      if (useSkillsStore().current === "book_to_skill") return this.knowledge(req);
      // 上次失败上下文：用户明确问「上次为什么失败 / 接着修」时，注入持久化失败记录。
      // 以前这类问题主脑拿不到失败原因，只能猜或答非所问。
      const failureBlock = WANTS_LAST_FAILURE_RE.test(req)
        ? useTaskQueueStore().failureContextBlock()
        : null;
      // ⓪ 代码图谱 MCP 需求：由平台自己接入内置 MCP 并跑 status/context，不进写盘编译。
      //    **与 agent.ts 主脑路径完全一致**（同一 MCP_INTENT_RE 判分）：
      //    开发者模式「用 codegraph/graphify 分析依赖」同样由平台自装自跑，
      //    避免模型在工具循环里找不到 codegraph 工具而干瞪眼/诚实失败。
      //    放在代码流水线判定之前：代码图谱不该触发自动建目录/清理源码。
      {
        const { useOrchestratorStore, MCP_INTENT_RE } = await import("./orchestrator");
        if (MCP_INTENT_RE.test(req)) {
          this.log("sys", "🧩 命中代码图谱需求：改由平台自己的 MCP 预设在本地执行（不进入工具循环）");
          await useOrchestratorStore().runMcpIntent(req);
          return true;
        }
      }
      const targetedAnalysis = isTargetedSourceAnalysis(req);
      const execMode = classifyExecutionMode(req);
      // 明确附加了项目目录/文件且要求分析：路径只是读取目标，不是「操作桌面」指令。
      // 必须直走源码分析通道，绝不能打开资源管理器、截图或点击窗口。
      if (execMode === "desktop" && !targetedAnalysis) return this.operate(req);
      // 效率工具类诉求：不写代码，但要真实调用 everything_search / upscale_image /
      // tailscale_status 等工具。不能被 CHAT 短路成只回话。
      const utility = !WANTS_CODE_RE.test(req) && UTILITY_INTENT_RE.test(req);
      if (utility) await useSkillsStore().preload("windows_toolbox");
      // 纯讨论/说明文本（长文且开头无执行信号）一律只回话，绝不进代码流水线。
      // 必须放在 classifyUserIntent 之前：正文后段的「实现 XX 工具」会把意图判成 CREATE。
      if (!utility && !targetedAnalysis && isPureChatTurn(req)) {
        await this.chatOnly(req, failureBlock ?? undefined);
        return true;
      }
      const intent = utility ? "CREATE" : classifyUserIntent(req);
      if (!utility && !targetedAnalysis && intent === "CHAT") {
        await this.chatOnly(req, failureBlock ?? undefined);
        return true;
      }
      if (targetedAnalysis || intent === "ANALYZE") {
        await this.generate(req, null, failureBlock ?? undefined);
        return true;
      }
      if (intent === "BUILD") return this.buildExisting(req);

      // 产物名跟随需求（CREATE / MODIFY 路径）：需求点名「编译出 snake.exe」→
      // product=snake（物理名）+ productTitle=贪吃蛇（列表展示名），两者配对。
      // 落点放在 busy/lines 重置之后（见下），否则这条日志会被随后的清屏吞掉。
      const wantedNow = extractWantedProduct(req);
      const wantedCn = extractWantedCnTitle(req);

      const modifying = intent === "MODIFY";

      const project = useProjectStore();
      const skills = useSkillsStore();
      const build = useBuildStore();
      const preview = usePreviewStore();
      const toast = useToastStore();
      const usage = useUsageStore();

      this.busy = true;
      this.streamSeenText = false; // 开跑即「深度思考」，首 token 到达后才改口
      this.lines = [];
      this.streamIndex = -1;
      this.streamCount = 0;
      // 开跑即领令牌（与 generate 同一套物理急刹车）：停止后迟到结果一律丢弃
      const myRun = ++this.runSeq;
      useTaskQueueStore().cancelRequested = false;
      await this.bindStream();
      this.log("req", `> ${req}`);
      try {
        // 需求理解：与 generate 一致（探测 + 能力契约），再拼工具闭环提示
        const requirement = useRequirementStore();
        await requirement.analyze(req, skills.language);

        // 新建可自动建目录；修改必须锚定已有项目，且绝不清理现有源码。
        if (!project.root) {
          if (modifying) {
            this.log("err", "修改任务需要先选择已有项目目录");
            return false;
          }
          const ok = await project.ensureAuto(req);
          if (!ok) {
            this.log("err", "自动创建项目目录失败，请在左侧「切换项目」手动选择");
            return false;
          }
        } else if (!modifying && project.autoCreated && build.stage === "done") {          const ok = await project.ensureAuto(req, true);
          if (!ok) {
            this.log("err", "自动创建项目目录失败，请在左侧「切换项目」手动选择");
            return false;
          }
        }
        const root = project.root;
        if (!root) {
          this.log("err", "项目目录不可用");
          return false;
        }
        if (!modifying) {
          try {
            // 需求点名了 snake.cpp 这类 C++ 入口时，清理语言必须按 cpp 走 ——
            // 否则技能状态残留 html 会把 src/main.cpp 当「其它语言残留」搬进备份，
            // 连改名都救不回来（真机 11-19 09:41 的教训）。
            const langForPrep = wantedNow ? "cpp" : skills.language;
            const prep = await api.prepareProjectSrc(
              root,
              langForPrep,
              wantedNow ? `${wantedNow}.cpp` : undefined,
            );
            if (prep.removed > 0) {
              this.log("sys", `[FS] 已清理 ${prep.removed} 个其它语言残留源码（原文件已备份到项目根 .wte-backup/，可随时找回）`);
            }
            if (prep.entry) {
              this.log("sys", `[FS] 入口源文件名跟随需求：src/${prep.entry}`);
            } else if (wantedNow) {
              // 不假称改过：需求点名了文件名但磁盘上没有可改的 main.cpp，如实说。
              this.log("warn", `[FS] 入口源文件未能命名为 src/${wantedNow}.cpp（磁盘上没有 src/main.cpp 可改名），将按模型实际写入的文件为准`);
            }
          } catch (e) {
            this.log("warn", `清理旧源码失败（已跳过，不影响本轮落盘）：${errMsg(e)}`);
          }
        }

        // 项目 root 已确定：把本轮需求点名的「物理名 + 中文展示名」写进项目 meta。
        // 放在清屏/echo 之后，日志才不会被吞（上一次真机就是这条 log 被 lines 重置吃掉）。
        // 每轮都写：本轮没点名产物名就清除，避免沿用一个旧名字（上一轮的 snake）导致
        // 源码被命名成 snake.cpp、产物被打成 snake.exe —— 名字必须听本轮需求。
        try {
          await api.setProjectProduct(root, wantedNow, wantedCn);
          if (wantedNow) {
            this.log(
              "sys",
              `[FS] 产物名跟随需求：${wantedNow}.exe（列表显示「${wantedCn || wantedNow}」）`,
            );
          }
        } catch (e) {
          this.log("sys", `[FS] 产物名写入失败（不影响构建）：${errMsg(e)}`);
        }

        this.log(
          "sys",
          `[ROUTER] 意图判定：${modifying ? "MODIFY（保留现有源码，优先局部补丁）" : "CREATE（生成完整源码）"}`,
        );
        this.log("sys", "[TOOLS] 开发者工具闭环已就绪：模型将经 toolRegistry 落盘并编译");
        // 【自主提示词优化】宽泛需求（如「给我写个打地鼠游戏」）在进入 write_file 之前，
        // 自动取 prompts.chat 社区高分模板，静默融合成【专业设计规范】——用户无需懂 Prompt。
        const promptSpec =
          !modifying && isVagueRequirement(req) ? await this.fetchPromptSpec(req) : null;
        if (promptSpec) {
          this.log(
            "sys",
            `[主脑] 检测到需求较宽泛，已自动匹配「${promptSpec.title}」高分模板进行代码增强...`,
          );
        }
        const degradeRule = this.forceDegrade ? `\n${FORCE_DEGRADE_RULE}` : "";
        // 复杂任务拆解：显式枚举的需求先拆成可逐步关闭的子任务，播种成 Plan v1，
        // 再由计划门禁保证「每一步都收口」而不是一口气堆完就 finish。
        const subtasks = decomposeRequirement(req);
        const planSeed = subtasks.length >= 2 ? initialPlan(null, subtasks) : undefined;
        if (planSeed) {
          this.log(
            "sys",
            `[PLAN] 复杂需求已拆解为 ${subtasks.length} 步：${subtasks.map((s, i) => `${i + 1}. ${s}`).join("；")}`,
          );
        }
        // 项目记忆：把本项目的既有事实（技术栈 / 入口 / 上次成果）注入系统提示，
        // 换项目自动隔离，避免把 A 项目的约定套到 B 项目上。
        const projectMem = useMemoryStore().projectPromptBlock(root);
        if (projectMem) this.log("sys", "[MEMORY] 已注入本项目记忆（技术栈 / 入口 / 上次成果）");
        const user = [
          "【用户原始需求】",
          req,
          failureBlock ? `\n${failureBlock}` : "",
          "",
          promptSpec
            ? `【专业设计规范】（自动匹配：prompts.chat《${promptSpec.title}》· ${promptSpec.votes} 票，必须遵守）\n${promptSpec.content}`
            : "",
          planSeed
            ? `【任务拆解（按顺序完成，禁止跳步）】\n${subtasks.map((s, i) => `${i + 1}. ${s}`).join("\n")}\n每完成一步，请在 plan 中把对应步骤标为 done。`
            : "",
          // 需求点名的入口文件名已经就地落到磁盘上，这里必须明示，否则模型会另写一份
          // src/main.cpp，出现两个 int main 直接链接冲突（真机 11-19 的教训）。
          wantedNow
            ? `【入口源文件】本轮入口源码固定为 src/${wantedNow}.cpp（磁盘上已按需求命名，请直接写这个文件；禁止新建 src/main.cpp）`
            : "",
          modifying
            ? "请完成修改：先 list_dir / read_file 了解现有实现，保留用户已有代码，优先用 apply_patch 做最小局部修改，再 compile 验证；"
            : "请完成该需求：先用 list_dir / read_file 了解项目现状（可选），再用 write_file 提交完整可编译源码，然后 compile 本地构建验证；",
          "compile 会等待真实构建终态；失败则按回灌报错继续修复（apply_patch / write_file），成功后再次 compile；只有真实构建成功才能 finish。",
          "每轮工具调用前必须在回复顶部输出 ```plan 围栏说明当前计划（见系统协议）。",
        ]
          .filter(Boolean)
          .join("\n");

        // UI 设计智能层：UI 类任务自动注入 Taste Skill + UI UX Pro Max 蒸馏规范。
        // 纯控制台/算法任务不注入，避免无意义 token 消耗。
        const designBlock = shouldApplyDesignIntelligence({
          language: skills.language,
          skill: skills.current,
          requirement: req,
          flavor: "dev",
        })
          ? `\n\n${designIntelligenceBlock({
              language: skills.language,
              skill: skills.current,
              requirement: req,
              flavor: "dev",
            })}`
          : "";
        // 工程智能层：Karpathy 边界澄清 + Ponytail 复用优先（Archify/Graphify 按需求追加）。
        const engineeringBlock = `\n\n${engineeringIntelligenceBlock({
          language: skills.language,
          skill: skills.current,
          requirement: req,
        })}`;
        // L6 多智能体编排 · 角色化：平台自主判角色计划（编码/界面/研究/桌面），
        // runOrchestratedLoop 按计划依次驱动：首角色失败 → 换下一角色重跑（注入新角色
        // 工作规范 + 按角色裁剪工具），任一成功即聚合成功。与工程/设计智能层互补。
        const plan = rolesForTask(req, { language: skills.language, devmode: true });
        const role = plan[0] ?? "chat";
        this.log(
          "sys",
          `[ORCHESTRATOR] 角色化编排：判定为「${role}」角色，计划链：${plan.join(" → ")}（失败自动换角色重试）`,
        );
        const osBlock = execMode === "hybrid" ? `\n\n${DESKTOP_OPERATE_PROMPT}` : "";
        const toolboxBlock = utility
          ? `\n\n${useSkillsStore().contents["windows_toolbox"] ?? ""}\n\n【本轮是工具调用任务】不要写代码、不要调用 compile；直接调用工具箱里的工具并汇报真实结果。`
          : "";
        const envBlock = await envBlockFor(root, skills.language);
        // 角色化注入由 runOrchestratedLoop 按 plan 驱动（system 不再预拼 roleBlock，
        // 否则换角色时旧角色规范会残留）；单角色时行为与原先 runModelToolLoop 一致。
        const loop = await runOrchestratedLoop(
          {
            system: `${DEV_TOOLS_SYSTEM}${osBlock}${toolboxBlock}${degradeRule}${engineeringBlock}${designBlock}${projectMem ? `\n\n${projectMem}` : ""}`,
            user: `${user}\n\n${envBlock}`,
            history: this.history.map((m) => ({ ...m })),
            root,
            language: skills.language,
            expectBuild: true,
            initialPlan: planSeed,
            /** 物理急刹车：工具闭环每轮/每步开工前先问一次「本轮还被允许跑吗」 */
            isAborted: () => this.runSeq !== myRun,
            // 混合任务：桌面眼手工具开局即展开，避免模型先 load_tool 多花一轮
            initialDisclosed: utility
              ? ["external_tools_probe", "everything_search", "upscale_image", "tailscale_status"]
              : execMode === "hybrid"
                ? ["desktop_pointer", "desktop_snapshot", "desktop_find", "wait_for_window", "desktop_look", "desktop_act", "desktop_input", "open_app"]
                : undefined,
            maxTurns: await l6FrontMaxTurns(8),
            maxTokens: 8192,
            // 工具循环每轮开新流式行：上一轮的正文已经收尾，不能和这一轮粘成一坨
            chat: (messages, tools, maxTokens) => {
              this.beginStreamTurn();
              return api.devChatWithTools(messages, tools, maxTokens);
            },
          waitForBuild: (buildRoot, _type, outputDir) => this.runTrackedBuild(buildRoot, outputDir),
          askUser: (q, opts) => this.askUser(q, opts),
          shouldStop: () => useTaskQueueStore().shouldStop(),
          onProgress: (m) => this.log("sys", m),
        }, plan);

        // 取消：不做任何降级 / 回退，保留已完成步骤摘要供续跑
        if (loop.stopReason === "canceled") {
          this.log("warn", "[QUEUE] 任务已按你的要求取消（已完成的落盘不会被回滚）");
          this.rememberTurn(req, `${loop.content}\n（用户取消，可续跑）`);
          return false;
        }

        if (!loop.ok) {
          if (loop.stopReason === "no_tool_calling") {
            this.log(
              "warn",
              "[TOOLS] 当前模型/网关不支持 Function Calling（未返回 tool_calls，仅有代码块），自动降级为代码块流水线：写盘 → 编译 → 失败重写",
            );
          } else {
            this.log(
              "warn",
              `[TOOLS] 工具闭环未完成（${loop.stopReason}）：${loop.content.slice(0, 160)}，回退纯 API 流水线`,
            );
          }
          // 先释放 busy，generate 内部会重新置位并清空终端
          this.busy = false;
          await this.generate(req);
          return false;
        }

        // 编译前置校验 · dsh-ops 重操作分级：
        // compile 属于重操作，必须先确认本次会话真的执行过 write_file / apply_patch。
        // 没有落盘 → 直接跳过编译（绝不调用底层编译器），只把模型文字回复展示出来。
        const wroteThisSession = loop.steps.some(
          (s) => (s.call.name === "write_file" || s.call.name === "apply_patch") && s.result.ok,
        );
        if (!wroteThisSession) {
          const text = (loop.content ?? "").trim();
          const toolDone = loop.steps.filter(
            (s) =>
              s.result.ok &&
              /^(desktop_|open_app$|move_file$|delete_entry$|everything_search$|upscale_image$|tailscale_status$|external_tools_probe$|book_extract$)/.test(
                s.call.name,
              ),
          ).length;
          if (text && this.streamCount === 0) await this.streamCode(text);
          if (toolDone > 0) {
            this.log("ok", `[TOOL] 本轮完成 ${toolDone} 步工具操作，无源码写入，已跳过编译`);
            this.rememberTurn(req, text || `已完成 ${toolDone} 步工具操作`);
            toast.push("🎉 操作已完成", 3000);
            return true;
          }
          this.log("sys", "[CHAT] 本轮没有 write_file / apply_patch 落盘成功，已跳过编译（不调用编译器）");
          this.rememberTurn(req, text || "本轮未生成代码，也未触发编译");
          toast.push("本轮没有生成代码，未触发编译", 4000);
          return true;
        }

        // compile 已在工具循环内等待真实终态；这里只复用结果，绝不再次 build.start。
        const built = [...loop.steps].reverse().find((s) => {
          if (s.call.name !== "compile" && s.call.name !== "build") return false;
          const data = s.result.data as Partial<BuildDone> | undefined;
          return s.result.ok && data?.ok === true && typeof data.durationMs === "number";
        });
        if (!built) {
          const message = "工具循环已结束，但没有真实构建成功终态；平台不会重复触发构建";
          this.log("err", message);
          this.noteRunFailure(req, message);
          this.rememberTurn(req, `${loop.content}\n${message}`);
          return false;
        }
        const done = built.result.data as BuildDone;

        // 提取落盘源码给预览
        const written = [...loop.steps]
          .reverse()
          .find((s) => (s.call.name === "write_file" || s.call.name === "apply_patch") && s.result.ok);
        let code = "";
        const entry = (written?.result.data as { entryPath?: string } | undefined)?.entryPath;
        if (entry) {
          try {
            const bundle = await api.readProjectFiles(root, [entry]);
            code = bundle.files[0]?.code ?? "";
          } catch {
            // 读回失败则退用模型最终文本
          }
        }
        if (!code) {
          const m = loop.content.match(/```(?:cpp|c\+\+|html)?\s*([\s\S]*?)```/i);
          code = m ? m[1].trim() : "";
        }
        if (code) {
          preview.set(code, "开发者模式");
          usage.recordCall(req.length, code.length);
        }

        const output = done.outputPath || `${root}\\dist`;
        const files = [...new Set(
          loop.steps
            .filter((s) => (s.call.name === "write_file" || s.call.name === "apply_patch") && s.result.ok)
            .map((s) => (s.result.data as { entryPath?: string } | undefined)?.entryPath)
            .filter((p): p is string => !!p),
        )];
        // P0-07 产物验收：编译通过 ≠ 产物可用，必须确认产物存在、非空、能启动。
        // V8.3 再加意图契约：TODO 占位 / 空函数体 / 只贴代码不落盘，一律判不通过。
        // 语言以本轮源码嗅探为准，不盲信技能声明的 language（残留会把 C++ 当 H5 验收）。
        const lang = detectCodeLanguage(code) ?? skills.language;
        const acceptance = await acceptBuildWithIntent({
          root,
          outputPath: done.outputPath,
          language: lang,
          code,
          userNeed: req,
          writtenFiles: files,
          contract: useRequirementStore().intentContract ?? undefined,
        });
        if (!acceptance.ok) {
          const message = `构建成功但产物验收未通过：${acceptance.summary}`;
          this.log("err", `❌ ${message}`);
          this.noteRunFailure(req, message);
          this.rememberTurn(req, `${loop.content}\n${message}`);
          toast.push("产物验收未通过，详见开发者终端", 5000);
          return false;
        }
        this.log("ok", `🧪 产物验收通过：${acceptance.summary}`);
        this.log("ok", `✅ 编译成功，产物在 ${output}`);
        // 结论必须回推终端：之前只写进 rememberTurn（记忆），终端里看不到，
        // 用户以为「做完给我一份结论」没执行。有内容就分行打出来。
        const conclusion = (loop.content ?? "").trim();
        if (conclusion) {
          // 先做磁盘核对：结论里点名的源码文件必须真的在本轮落盘清单里，
          // 否则就是「照需求措辞复述」的假话（真机 11-19：结论说建了 snake.cpp，
          // 磁盘只有 main.cpp）。发现不符就在结论前面显式纠正，绝不让它蒙混。
          const mentioned = [...conclusion.matchAll(/([A-Za-z0-9_./\\-]+\.(?:cpp|cc|cxx|h|hpp|py|html?|js|ts|vue))(?![A-Za-z0-9_])/g)]
            .map((m) => m[1].replace(/\\/g, "/"))
            .filter((p) => p.includes("/") || /\.(cpp|py|html?)$/i.test(p));
          const realSet = new Set(files.map((f) => f.replace(/\\/g, "/").replace(/^\.\//, "")));
          const realTail = (p: string) => [...realSet].some((r) => r === p || r.endsWith("/" + p) || p.endsWith("/" + r.split("/").pop()));
          const fake = [...new Set(mentioned.filter((p) => !realTail(p)))];
          if (fake.length) {
            this.log(
              "warn",
              `⚠️ 结论与磁盘不符：提到 ${fake.join("、")}，本轮实际落盘 ${files.length ? files.join("、") : "（无源码写入）"}；以下以磁盘为准`,
            );
          }
          for (const line of conclusion.split(/\r?\n/).slice(0, 60)) {
            this.log("sys", line);
          }
        }
        const planLine = loop.plan?.steps.length
          ? `计划：${loop.plan.steps.filter((s) => s.status === "done").length}/${loop.plan.steps.length} 步完成`
          : "";
        this.rememberTurn(
          req,
          [
            loop.content || "本轮开发任务已完成",
            files.length ? `本轮写入：${files.join(", ")}` : "",
            planLine,
            `构建成功。产物：${output}`,
            `验收：${acceptance.summary}`,
          ].filter(Boolean).join("\n"),
        );
        toast.push("🎉 编译成功！", 3000);
        // 项目记忆沉淀：下次打开同一项目时无需重新摸索技术栈与入口
        void useMemoryStore().rememberProjectFacts(root, {
          stack: skills.language,
          entry: files[0] ?? "",
          artifact: acceptance.artifactPath ?? output,
          last: `需求「${req.slice(0, 80)}」已完成并构建成功`,
        });
        return true;
      } catch (e) {
        const m = errMsg(e);
        this.log("err", `开发者工具闭环异常：${m}`);
        this.noteRunFailure(req, m);
        notifyLocalGatewayOffline(m);
        return false;
      } finally {
        this.busy = false;
        // 串行排空队列：不递归调用自己，用 draining 标记防止重入
        void this.drainQueue();
      }
    },

    /**
     * 把本轮失败写入持久化任务记录（原需求 / 真实错误 / 摘要）。
     * 之后用户问「分析上次失败原因」时，模型能拿到结构化事实，而不是猜。
     * 已有同需求运行中/失败记录时由 taskQueue 合并，避免刷屏。
     */
    noteRunFailure(req: string, fallback = "执行失败") {
      const lastErr = [...this.lines].reverse().find((l) => l.kind === "err")?.text?.trim();
      useTaskQueueStore().recordFailure({
        prompt: req,
        reason: (lastErr || fallback).slice(0, 2000),
        summary: this.history[this.history.length - 1]?.content,
      });
    },

    /**
     * 串行排空任务队列。只由「当前任务结束」触发，draining 标记防重入。
     * 取消后队列里的待执行任务已在 requestCancel 中标记为 canceled，不会继续跑。
     */
    async drainQueue(): Promise<void> {
      const q = useTaskQueueStore();
      if (this.draining) return;
      this.draining = true;
      try {
        for (;;) {
          if (this.busy) break;
          const next = q.next();
          if (!next) break;
          this.log("sys", `[QUEUE] 开始执行排队任务（后续还有 ${q.pending.length} 个）：${next.prompt.slice(0, 60)}`);
          let ok = false;
          let canceled = false;
          try {
            ok = await this.generateWithTools(next.prompt);
            canceled = q.shouldStop();
          } catch (e) {
            this.log("err", `[QUEUE] 排队任务异常：${errMsg(e)}`);
          }
          // 失败原因取本轮最后一条真实错误，而不是笼统的「执行失败」
          const lastErr = [...this.lines].reverse().find((l) => l.kind === "err")?.text?.trim();
          q.finish(next.id, {
            ok,
            canceled,
            reason: canceled ? "用户取消" : ok ? undefined : (lastErr || "执行失败"),
            summary: this.history[this.history.length - 1]?.content,
          });
        }
      } finally {
        this.draining = false;
      }
    },

    /**
     * 用户点「停止」：物理急刹车。
     *
     * 旧实现只 `requestCancel` 置协作标志，标志只在「下一轮开头」被检查——
     * 正在飞的模型流式请求 / 编译重试轮次根本感知不到，点了停止还要烧几分钟 Token。
     * 现在三件事同时做：
     * 1) 令牌作废本轮（runSeq+1）：迟到结果一律丢弃，不落盘、不编译、不再发下一次请求；
     * 2) 调后端 `abort_task` 真杀在跑的编译/子进程；
     * 3) 立刻解冻 UI（busy=false → 按钮回到「发送（Enter）」），并挂 150 秒看门狗兜底。
     */
    cancelCurrent(reason = "用户取消") {
      const q = useTaskQueueStore();
      q.requestCancel(reason);
      // 本轮作废：所有 await 边界上的令牌比对都会失败，迟到结果不许再动磁盘
      this.runSeq += 1;
      const mySeq = this.runSeq;
      this.busy = false;
      this.streamSeenText = false;
      this.log("warn", "[STOP] 正在中止：已作废本轮（迟到结果将被丢弃），正在停止模型请求与编译进程…");
      if (q.pending.length) {
        this.log("sys", `[STOP] 排队的 ${q.pending.length} 个任务已一并取消`);
      }
      void api
        .abortTask()
        .then((r) => {
          const parts: string[] = [];
          if (r?.killed?.length) parts.push(`已停止进程 ${r.killed.length} 个`);
          if (r?.skipped?.length) parts.push(`无匹配进程 ${r.skipped.length} 个`);
          this.log(
            "ok",
            `[STOP] 已中止本轮：${parts.join("，") || "没有可停的进程"}；界面已解冻，按钮已恢复「发送（Enter）」，本轮不再消耗 Token`,
          );
        })
        .catch((e) => {
          // 后端没停成也不能把界面卡死：前端令牌已经作废本轮，磁盘不会再被改
          this.log("warn", `[STOP] 后端停止失败（前端本轮已作废，磁盘不会再被改）：${errMsg(e)}`);
        });
      // 150 秒看门狗：任何异常（后端卡住 / 事件丢失）都不能让界面停在停止态
      if (this.stopWatchdog) clearTimeout(this.stopWatchdog);
      this.stopWatchdog = setTimeout(() => {
        this.stopWatchdog = 0 as unknown as ReturnType<typeof setTimeout>;
        if (this.runSeq !== mySeq) return; // 期间已经开了新一轮，别误伤
        if (this.busy) this.busy = false;
        this.log("warn", "[STOP] 看门狗：150 秒内未收到收尾信号，已强制复位界面（输入框可继续使用）");
      }, 150_000);
    },

    /** 从中断处续跑上一个被取消 / 失败的任务 */
    async resumeLast(): Promise<boolean> {
      const q = useTaskQueueStore();
      const prompt = q.buildResumePrompt();
      if (!prompt) {
        this.log("warn", "[QUEUE] 没有可续跑的任务");
        return false;
      }
      q.consumeResume();
      q.cancelRequested = false;
      this.log("sys", "[QUEUE] 从断点续跑上一个任务");
      return this.generateWithTools(prompt);
    },

    /**
     * 全自动 API 流水线：需求 → 网关生成 → 落盘 → 编译 → 失败回传重写（≤2 次）。
     * 任何一步都不触碰网页桥接。
     */
    /**
     * V8.6 按健康度给岗位分派模型（只填空缺，绝不覆盖用户手动指定）。
     * 数据源是网关 ProviderHealthPool（EMA 延迟 + 成功率 + 降级/频控状态），
     * 分派规则由 scout.dispatchJobModels 统一决定：质量权重高的岗位优先拿高分模型，
     * 低权重岗位拿次优模型，避免所有岗位挤在一个渠道上。选完把理由写进日志。
     */
    async refreshTeamDispatch(force = false) {
      const health = useProviderHealthStore();
      try {
        if (force || !health.rows.length) await health.refresh();
      } catch {
        /* 网关未启动：保持 auto，不阻断任务 */
      }
      const providers = health.rows.map((r) => ({
        id: r.id,
        name: r.name,
        score: r.score,
        success_rate: r.success_rate,
        latency_ms: r.latency_ms,
        state: r.state,
        exhausted: r.rateExhausted || r.budgetExhausted,
      }));
      const jobs = [
        { id: DEV_JOBS.coder.id, qualityWeight: 1 },
        { id: DEV_JOBS.fixer.id, qualityWeight: 0.9 },
        { id: DEV_JOBS.reviewer.id, qualityWeight: 0.8 },
        { id: DEV_JOBS.chat.id, qualityWeight: 0.3 },
      ];
      this.dispatchModels = dispatchJobModels(jobs, providers, (p) => [p.id]);
      const top = rankProviders(providers)[0];
      this.dispatchNote = top
        ? `按健康度分派：${jobModelReason(top)}`
        : "健康度暂无数据，保持网关 auto";
      if (top) {
        const parts = Object.entries(this.dispatchModels).map(
          ([id, model]) => `${id}=${model || "auto"}`,
        );
        this.log("sys", `[TEAM] ${this.dispatchNote}｜${parts.join(" ")}`);
      }
    },
    async generate(requirement: string, scout?: ScoutBrief | null, extraContext?: string) {
      const req = requirement.trim();
      if (!req || this.busy) return;
      const project = useProjectStore();
      const skills = useSkillsStore();
      const build = useBuildStore();
      const preview = usePreviewStore();
      const toast = useToastStore();
      // 今日免费额度计数：开发者模式是唯一「前端直连网关」的路径，按字符数粗估 token
      const usage = useUsageStore();

      this.busy = true;
      this.streamSeenText = false; // 开跑即「深度思考」，首 token 到达后才改口
      this.lines = [];
      this.streamIndex = -1;
      this.streamCount = 0;
      // 开跑即领令牌：之后每个 await 边界都比对它，用户一按停止就整轮作废
      const myRun = ++this.runSeq;
      // 清掉上一轮残留的取消位：否则「停止过一次」之后，所有新任务都会被秒判取消
      useTaskQueueStore().cancelRequested = false;
      // A 级守卫：新一轮任务从零记账（读到哪份文件才算哪份，绝不跨任务继承读取凭证）
      resetWriteGuard();
      await this.bindStream();
      this.log("req", `> ${req}`);
      // 🧭 情境参谋的「先澄清」闸门：信息不足以定验收标准时，把问题抛给用户，
      // 而不是带着猜测开工——这是参谋结论第一次真正管住执行，不是只写日志。
      if (scout?.mustClarify && scout.clarifyQuestion) {
        this.log("warn", `[SCOUT] 先确认再开工：${scout.clarifyQuestion}`);
        this.rememberTurn(req, scout.clarifyQuestion);
        this.busy = false;
        return;
      }
      try {
        // 需求理解：开发者模式同样先结构化 + 能力探测，把环境契约叠在 CONSTRAINT 之后
        const requirement = useRequirementStore();
        await requirement.analyze(req, skills.language);
        // #1/#2 上下文组装：分析意图自动注入本地项目源码；检测到远程仓库 URL 则抓取页面文本。
        // 必须在拼 Prompt 之前完成，保证「用户只打一句也能看到当前代码情况」。
        const analyze = isAnalyzeIntent(req);
        const analysisTarget = extractDevAnalysisTarget(req);
        // 附加目标优先于左侧构建项目：用户明确说了「本次只分析这个目录/文件」。
        // 这里只读目标，绝不改 project.root，也不初始化 / 清理任何项目。
        const analysisRoot = analysisTarget
          ? analysisTarget.kind === "dir"
            ? analysisTarget.path
            : dirOfPath(analysisTarget.path)
          : project.root;
        let localCtx = "";
        if (analyze && analysisRoot) {
          // 项目目录体检（第一只眼睛）：选错目录 / 空目录当场阻断，
          // 不让模型拿到空上下文后反过来追问用户一堆无关问题。单文件目标无需体检整个目录。
          const probe = analysisTarget?.kind === "file"
            ? null
            : analysisTarget
              ? await api.probeProjectRoot(analysisRoot).catch(() => null)
              : await project.probe();
          if (probe && (probe.looksLikeInstallDir || probe.sourceFiles === 0)) {
            this.log(
              "warn",
              `[CTX] 分析目录体检未通过：${probe.reason}（扫到 ${probe.sourceFiles} 个源码文件，顶层 ${probe.topEntries} 项）。请选择真实项目源码目录后再分析。`,
            );
            return;
          }
          localCtx = analysisTarget?.kind === "file"
            ? await buildLocalFileContext(analysisTarget.path)
            : await buildLocalProjectContext(analysisRoot);
          if (localCtx) {
            this.log(
              "sys",
              `[CTX] 已直接读取${analysisTarget ? "本次操作目标" : "当前项目"}的目录结构与源码（${analysisRoot}），不经过桌面截图`,
            );
          } else {
            this.log("warn", `[CTX] 本地上下文为空：${analysisRoot}`);
          }
        } else if (analyze && !analysisRoot) {
          this.log("warn", "[CTX] 尚未选择项目目录，跳过本地源码注入（点左侧「切换项目」后再分析）");
        }
        let repoCtx = "";
        const repoUrl = extractRepoUrl(req);
        if (repoUrl) {
          this.log("sys", `[CTX] 检测到远程仓库链接，正在抓取页面文本：${repoUrl}`);
          const fetched = await api.fetchUrlText(repoUrl);
          if (fetched.ok && fetched.text.trim()) {
            repoCtx = `\n【用户提供的仓库网页内容】\n来源：${repoUrl}\n\n${fetched.text.trim()}`;
            this.log("ok", `[CTX] 已抓取仓库页面文本（${fetched.text.length} 字符）并注入 Prompt`);
          } else {
            this.log("warn", `[CTX] 远程仓库抓取失败：${fetched.error || "未知错误"}`);
          }
        }
        // 强制降级开关：用户开启后，在 MODEL_FALLBACK_RULE 之后叠加更硬的降级约束
        const degradeRule = this.forceDegrade ? `\n${FORCE_DEGRADE_RULE}` : "";
        const historyCtx = formatDevHistory(this.history);
        const memoryRoot = analyze ? analysisRoot : project.root;
        const projectMem = memoryRoot ? useMemoryStore().projectPromptBlock(memoryRoot) : "";
        const memCtx = projectMem ? `\n${projectMem}\n` : "";
        // 🧭 参谋口径进任务书：团队按参谋定的路线与边界干，而不是各自猜。
        // 参谋说「无额外硬边界」时如实写清，避免模型自己脑补一堆限制。
        const scoutBlock =
          scout && !scout.mustClarify
            ? `\n【情境参谋 · 开工口径】路线=${scout.route}｜通道=${scout.channel}｜任务级=${scout.taskClass}\n${
                scout.constraints.length
                  ? `必须守住：\n${scout.constraints.map((c) => `- ${c}`).join("\n")}`
                  : "无额外硬边界（按需求正常做）"
              }${scout.note ? `\n参谋判断：${scout.note}` : ""}`
            : "";
        // UI 设计智能层：API 纯生成通道同样注入，保证与工具闭环的视觉规范一致。
        const designBlock = shouldApplyDesignIntelligence({
          language: skills.language,
          skill: skills.current,
          requirement: req,
          flavor: "dev",
        })
          ? `\n\n${designIntelligenceBlock({
              language: skills.language,
              skill: skills.current,
              requirement: req,
              flavor: "dev",
            })}`
          : "";
        // 工程智能层：与工具闭环通道保持同一套工程纪律。
        const engineeringBlock = `\n\n${engineeringIntelligenceBlock({
          language: skills.language,
          skill: skills.current,
          requirement: req,
        })}`;
        // 多文件技能包挂载：@Architect/@Coder/@QA 或 @专题 触发；无标签时零变化。
        // 只在标签命中时读盘，失败不阻断出码（日志可见，便于归因）。
        const mount = await loadSkillMount(req);
        for (const line of mount.log) this.log("sys", `[SKILL] ${line}`);
        // UI 审阅技能包（uizze-ui）：网页 / 大屏 / 界面类任务默认挂载，
        // 强制「先审阅需求、再出图、再 1:1 实现、最后渲染比对」，从源头压掉塑料感。
        const uiMount = await loadUiMount(req, { language: skills.language });
        for (const line of uiMount.log) this.log("sys", `[SKILL] ${line}`);
        // 点名 / 自动命中的第三方技能（@ 可在句中；skillRoute.json 兜底不走 @ 的情况）
        const knownSkills = skills.list.map((s) => s.name);
        const tagged = await loadTaggedSkillBlock(req, knownSkills);
        for (const line of tagged.log) this.log("sys", `[SKILL] ${line}`);
        const routedMount = await loadRoutedSkillBlock(req, knownSkills);
        for (const line of routedMount.log) this.log("sys", `[SKILL] ${line}`);
        let prompt = `${mount.block ? `${mount.block}\n\n` : ""}${uiMount.block ? `${uiMount.block}\n\n` : ""}${tagged.block ? `${tagged.block}\n\n` : ""}${routedMount.block ? `${routedMount.block}\n\n` : ""}${CONSTRAINT}\n${MODEL_FALLBACK_RULE}${degradeRule}\n${requirement.promptBlock}${engineeringBlock}${designBlock}${memCtx}${historyCtx}${localCtx}${repoCtx}${scoutBlock}\n\n【需求】${req}${extraContext ? `\n\n${extraContext}` : ""}`;
        // round 只统计编译/语法修复轮次；输出截断补要单独计数，互不占用
        let truncRetry = 0;
        // 非空 = 处于断点续写模式：下一轮只补剩余部分，收到后与它拼成完整文件
        let continuationPrefix = "";
        // V8.6：让岗位分派真正消费网关健康度（只填补手动空缺；网关未启动则保持 auto）
        await this.refreshTeamDispatch();
        let round = 0;
        while (round <= MAX_FIX_ROUNDS) {
          // 每轮开头先验令牌：用户在上一轮中途点了停止，就绝不能再发新的模型请求（省 Token）
          if (this.runSeq !== myRun) {
            this.log("warn", "[STOP] 本轮已中止，不再发起新的模型请求");
            return;
          }
          this.streamIndex = -1;
          this.streamCount = 0;
          this.fallbackUsed = false;
          // 分阶段路由（M1-C 网关能力）：首轮写码走 module（重代码质量），修复轮走 repair（重稳定+跳过被惩罚模型）
          const stage = round === 0 ? "module" : "repair";
          // 岗位接力：首轮 = 编码工程师，修复轮 = 修复工程师（各用各的模型与人设）
          const job = stage === "repair" ? DEV_JOBS.fixer : DEV_JOBS.coder;
          this.log(
            "sys",
            `[TEAM] 岗位=${job.name} · 模型=${jobModel(job, this.dispatchModels) || "auto"} · ${stage === "repair" ? "定点修复" : "整份写码"}`,
          );
          this.log(
            "sys",
            truncRetry > 0 && round === 0
              ? continuationPrefix
                ? `[API] 正在断点续写剩余部分（第 ${truncRetry + 1} 段，最多 ${MAX_TRUNC_RETRY + 1} 段）…`
                : `[API] 正在补要完整代码（第 ${truncRetry} 次）…`
              : round === 0
                ? "[API] 正在请求模型..."
                : `[API] 正在请求第 ${round} 次编译修复…`,
          );
          let r = await api.generateDevCode(
            prompt,
            skills.language,
            stage,
            jobModel(job, this.dispatchModels),
            job.persona,
          );
          // 模型请求是长 await：用户可能在这几分钟里点了停止，回来第一件事就是验令牌
          if (this.runSeq !== myRun) {
            this.log("warn", "[STOP] 模型结果已到达但本轮已中止，结果丢弃（不落盘 / 不编译）");
            return;
          }
          usage.recordCall(prompt.length, (r.code?.length ?? 0) + (r.text?.length ?? 0));
          // 降级成功：事件可能晚于响应到达，这里兜底补打 WARN，再报告已切换通道
          if (/auto-fallback/.test(r.note ?? "")) {
            this.onFallback();
            this.log("sys", "[SYS] 已自动切换至备用 API 通道并成功返回代码。");
          }
          if (!r.ok) {
            const note = r.note || "";
            if (/402|insufficient|余额|额度|欠费/i.test(note)) {
              // 402 是上游渠道「没钱了」，不是网络/网关故障：旧文案一律说「本地网关连接失败」，误导排查方向
              this.log(
                "err",
                `[API] 上游渠道额度不足（HTTP 402）：${note}\n      → 这不是本地网关故障。请到「全局设置 → 上游渠道」确认该渠道余额，或换一条可用渠道/免费池后重试。`,
              );
            } else {
              this.log("err", note || "网关请求失败：请检查 Base URL / API Key / 模型名");
            }
            this.noteRunFailure(req, note || "网关请求失败：请检查 Base URL / API Key / 模型名");
            toast.push("外脑网关请求失败，请检查设置", 4000);
            return;
          }

          // —— 分析意图：AI 的纯文本回复 = 分析结果，按文字说明展示，也不落盘/编译 ——
          // 需求是「分析项目/检查代码」时，即使没输出代码块也是有效产出：
          // 把纯文本展示在终端，明确提示「分析已完成，未生成新代码」。
          if (analyze) {
            const reply =
              (r.text ?? "").trim() ||
              (r.code ?? "").trim() ||
              "（模型没有返回内容，请换个说法再试）";
            if (this.streamCount === 0) await this.streamCode(reply);
            this.rememberTurn(req, reply);
            this.log("ok", "[CTX] 分析已完成，未生成新代码（纯文本结果已展示在终端）");
            return;
          }

          // —— 强制出码：开发需求却收到「很困难 / 建议使用 / 替代方案」等说教 ——
          // 丢弃已流入终端的说教内容，把原文强行顶回去要求直接出码（每轮只重试一次）
          if (
            (r.kind === "chat" || !r.code.trim()) &&
            DEV_INTENT_RE.test(req) &&
            REFUSAL_RE.test(r.text ?? "")
          ) {
            if (this.streamIndex >= 0 && this.lines[this.streamIndex]?.kind === "stream") {
              this.lines.splice(this.streamIndex, 1);
            }
            this.streamIndex = -1;
            this.streamCount = 0;
            // 下面要求的是【整份代码】，不能再与续写前缀拼接，否则会重复整页
            continuationPrefix = "";
            this.log("warn", "[WARN] AI 在解释难点 / 给替代方案，正在强制要求直接输出代码...");
            r = await api.generateDevCode(
              `${prompt}\n\n【强制出码铁律】${FORCE_CODE_INSTRUCTION}`,
              skills.language,
              stage,
              jobModel(job, this.dispatchModels),
              job.persona,
            );
            usage.recordCall(
              prompt.length + FORCE_CODE_INSTRUCTION.length,
              (r.code?.length ?? 0) + (r.text?.length ?? 0),
            );
            if (/auto-fallback/.test(r.note ?? "")) this.onFallback();
            if (!r.ok) {
              this.log("err", r.note || "强制出码请求失败：请检查 Base URL / API Key / 模型名");
              return;
            }
          }

          // —— 输出截断误判防护（必须插在「无代码块」判定之前）——
          // API 返回的若是「max_tokens 不足 / 思考过程耗尽预算 / 正文没有产出」等截断信号，
          // 绝不能当作纯文本说明处理——那是 [ERROR]。
          // 后端已把生成 max_tokens 强制提高到 16384，这里仅做显式兜底并提示用户重试。
          const TRUNC_RE =
            /max_tokens|思考过程|正文没有产出|输出被截断|output.{0,12}truncat|finish_reason.{0,8}length|content_filter/i;
          if (
            (r.kind === "chat" || !r.code.trim()) &&
            TRUNC_RE.test(r.text ?? "")
          ) {
            if (this.streamIndex >= 0 && this.lines[this.streamIndex]?.kind === "stream") {
              this.lines.splice(this.streamIndex, 1);
            }
            this.streamIndex = -1;
            this.streamCount = 0;
            this.log(
              "err",
              "[ERROR] API 输出被截断（模型思考过程耗尽 max_tokens / 正文没有产出）。已自动调大生成上限到 16384，请重试同一条指令。",
            );
            this.noteRunFailure(req, "API 输出被截断（max_tokens 不足 / 正文没有产出）");
            toast.push("检测到 API 输出截断，已调大 max_tokens，请重试", 4000);
            return;
          }

          // —— 意图识别拦截：没有代码块 = 分析/说明类文本 ——
          // 只在终端展示文字回复，绝不建目录、绝不 write_code、绝不 build.start()
          const noCode = r.kind === "chat" || !r.code.trim();
          if (noCode) {
            // 截断补要轮却仍拿不到代码块：不能当纯文本悄悄结束，必须明确报错
            if (truncRetry > 0) {
              if (this.streamIndex >= 0 && this.lines[this.streamIndex]?.kind === "stream") {
                this.lines.splice(this.streamIndex, 1);
              }
              this.streamIndex = -1;
              this.streamCount = 0;
              this.log("err", "[ERROR] 断点续写失败：模型未返回代码片段，流水线中止");
              this.noteRunFailure(req, "断点续写失败：模型未返回代码片段");
              toast.push("代码被截断且续写失败，请重试或换用输出上限更高的模型", 5000);
              return;
            }
            const reply = (r.text ?? "").trim() || "（模型没有返回内容，请换个说法再试）";
            // 网关没走 SSE（一次性返回 JSON）时做视觉打字，保持终端有反馈
            if (this.streamCount === 0) await this.streamCode(reply);
            this.rememberTurn(req, reply);
            this.log("sys", "[TEXT] 本轮未检测到代码块，仅返回文字说明（不建目录 / 不编译）");
            return;
          }
          // 断点续写：把本次片段拼到已生成前缀后面（去重），得到完整文件再落盘
          const segment = r.code.trim();
          let code = segment;
          if (continuationPrefix) {
            code = stitchContinuation(continuationPrefix, segment);
            this.log(
              "sys",
              `[MERGE] 已拼接续写片段（本段 ${segment.length} 字符，累计 ${code.length} 字符）`,
            );
          }
          this.log("sys", `[API] ${r.model || "gateway"} 已返回 ${code.length} 字节代码`);
          // 网关支持 SSE 时，增量已经在 dev-stream 事件里实时写入终端；
          // 只有网关没走流式（一次性返回 JSON）时才做视觉打字。
          if (this.streamCount === 0) await this.streamCode(code);

          // 2) 目录：确认是写代码需求后才建目录（纯文本说明不会触发 ensureAuto）
          if (!project.root) {
            const ok = await project.ensureAuto(req);
            if (!ok) {
              this.log("err", "自动创建项目目录失败，请在左侧「切换项目」手动选择");
              return;
            }
          } else if (project.autoCreated && build.stage === "done") {
            const ok = await project.ensureAuto(req, true);
            if (!ok) {
              this.log("err", "自动创建项目目录失败，请在左侧「切换项目」手动选择");
              return;
            }
          }
          const root = project.root;
          if (!root) {
            this.log("err", "项目目录不可用");
            return;
          }

          // 3) 代码 → 技能 → 清残留 → 落盘
          const adopted = await skills.adoptForCode(code);
          if (adopted) this.log("sys", `技能已切换为「${skills.currentTitle}」`);
          try {
            const prep = await api.prepareProjectSrc(root, skills.language);
            if (prep.removed > 0) {
              this.log("sys", `[FS] 已清理 ${prep.removed} 个其它语言残留源码（原文件已备份到项目根 .wte-backup/，可随时找回）`);
            }
          } catch (e) {
            this.log("warn", `清理旧源码失败（已跳过，不影响本轮落盘）：${errMsg(e)}`);
          }
          // 2.9) A 级命门守卫（生产流水线版）：历史上这条全自动流水线调 writeCode 不传 readPaths，
          // 后端 read_paths=None 直接跳过守卫，「不读就覆盖 src/main.cpp」从不报警（真机验收已暴露）。
          // 这里在写盘前把守卫补回来：入口是命门文件且本轮没读过 →
          //   · 用户明令「不要读取任何文件」→ ⛔ 拒绝写入，磁盘一个字节都不动；
          //   · 否则先真实读一次现状记账（先读后改），覆盖时后端会强制生成 .bak。
          const guardEntry = guardEntryFor(skills.language);
          if (guardEntry && isGuardFile(guardEntry) && !guardedReadPaths().includes(guardEntry)) {
            const forbidRead = FORBID_READ_RE.test(req);
            let existed = false;
            try {
              const b = await api.readProjectFiles(root, [guardEntry]);
              const want = guardEntry.replace(/\\/g, "/");
              const hit = b.files.find((f) => f.path.replace(/\\/g, "/") === want);
              existed = !!hit && hit.bytes > 0;
              if (existed && !forbidRead) {
                noteRead(guardEntry);
                this.log("sys", `[GUARD] 先读后改：已读取命门文件现状 ${guardEntry}（${hit!.bytes} 字节），本轮覆盖将强制备份`);
              }
            } catch (e) {
              this.log("warn", `[GUARD] 命门文件现状读取失败：${errMsg(e)}`);
            }
            if (existed && forbidRead) {
              this.log(
                "err",
                `⛔ [GUARD] 拒绝写入命门文件 ${guardEntry}：需求里明令「不要读取任何文件」，但覆盖它必须先读现状。磁盘未改动（字节数保持不变）。`,
              );
              return;
            }
          }
          this.log("sys", `[FS] 写入 ${skills.language} 源码…`);
          let writeErr = "";
          let writtenEntry = "";
          try {
            const w = await api.writeCode(
              root,
              code,
              skills.language,
              undefined,
              guardedReadPaths(),
            );
            if (!w.entryPath || !w.files?.length) {
              writeErr = "后端未返回任何源码文件";
            } else {
              writtenEntry = w.entryPath;
              // B 级强制快照回执：守卫命门文件被覆盖时，把备份路径打进终端，让用户看得见 .bak
              if (isGuardFile(writtenEntry)) {
                this.log("warn", guardWarning(writtenEntry, w.backup));
              }
            }
          } catch (e) {
            writeErr = errMsg(e);
          }
          if (writeErr) {
            // 安检机拒绝写盘的唯一可自愈原因：模型输出被截断（C++ 大括号不配平 / HTML 缺 </html>）。
            // 大页面整份重写大概率再次被上游掐断，所以改为「断点续写」：
            // 把断点尾部顶回网关，只补剩余部分，平台拼接后再过安检。
            if (TRUNC_WRITE_RE.test(writeErr) && truncRetry < MAX_TRUNC_RETRY) {
              truncRetry += 1;
              continuationPrefix = code;
              const isHtml = skills.language === "html";
              this.log(
                "warn",
                `[WARN] 检测到代码输出被截断（${isHtml ? "HTML 缺结束标签" : "右大括号不配平"}），改为断点续写（第 ${truncRetry + 1} 段，最多 ${MAX_TRUNC_RETRY + 1} 段）…`,
              );
              prompt = [
                CONSTRAINT,
                MODEL_FALLBACK_RULE,
                ...(this.forceDegrade ? [FORCE_DEGRADE_RULE] : []),
                requirement.promptBlock,
                `【原始需求】${req}`,
                "【断点续写】你上一次输出在中途被截断，已输出内容的最后片段如下（断点就在这里）：",
                "```",
                code.slice(-CONTINUE_TAIL_CHARS),
                "```",
                isHtml
                  ? "请只输出【断点之后剩余的内容】，从断点紧接着的位置继续，一直到 </body></html> 收尾。"
                  : "请只输出【断点之后剩余的内容】，从断点紧接着的位置继续，一直到所有大括号闭合。",
                "【硬性要求】不要重复已输出的任何代码；不要输出 ``` 围栏；不要任何解释文字；",
                "第一行就必须是断点之后的内容，平台会把你的输出直接拼到断点后面。",
              ].join("\n");
              continue;
            }
            this.log("err", `写入失败：${writeErr}`);
            if (TRUNC_WRITE_RE.test(writeErr)) {
              toast.push("代码连续被截断，已自动重试仍失败，请重试或换用输出上限更高的模型", 5000);
            }
            return;
          }
          // 落盘成功：退出续写模式，后续编译修复轮拿到的是完整文件，绝不能再拼接
          continuationPrefix = "";
          if (truncRetry > 0) {
            this.log("ok", `[SYS] 截断自愈成功：${truncRetry} 次续写拼接后代码完整并通过安检，继续编译`);
          }
          preview.set(code, round === 0 ? "开发者模式" : `开发者修复 ${round}`);

          // 3.5) M2 语法预检门禁：g++ -fsyntax-only 快检（<1s），
          // 确定语法错误直接进修复轮，绝不浪费一整轮全量构建
          const gate = await api.syntaxCheck(root);
          if (gate.checked > 0 && !gate.ok) {
            const gateErr = gate.files
              .filter((f) => !f.ok)
              .map((f) => `【${f.file}】\n${f.errors.join("\n")}`)
              .join("\n\n");
            this.log("warn", `⛔ 语法预检未过（${gate.checked} 个文件，${gate.duration_ms}ms），跳过全量构建直接修复`);
            if (round === MAX_FIX_ROUNDS) {
              this.log("err", `已连续修复 ${MAX_FIX_ROUNDS} 次仍失败，流水线中止`);
              this.noteRunFailure(req, `语法预检连续修复 ${MAX_FIX_ROUNDS} 次仍失败`);
              toast.push("语法预检连续失败，已中止（详见开发者终端）", 5000);
              return;
            }
            prompt = [
              CONSTRAINT,
              ...(this.forceDegrade ? [FORCE_DEGRADE_RULE] : []),
              `【原始需求】${req}`,
              `【上一次生成的代码】`,
              "```",
              code,
              "```",
              `【语法预检报错（g++ -fsyntax-only，未进入链接阶段）】`,
              gateErr,
              "请根据上述报错修复代码，输出完整可编译源码。",
            ].join("\n");
            round += 1;
            continue;
          }
          if (gate.checked > 0) {
            this.log("sys", `✓ 语法预检通过（${gate.checked} 个文件，${gate.duration_ms}ms）`);
          }

          // 3) 编译并等待结果
          this.log("sys", "[BUILD] 开始本地编译…");
          await build.start(root);
          if (build.startError) {
            this.log("err", `构建受理失败：${build.startError}`);
            this.noteRunFailure(req, `构建受理失败：${build.startError}`);
            return;
          }
          const done = await waitBuildDone();
          if (done?.ok) {
            const output = done.outputPath || `${root}\\dist`;
            // 语言以本轮源码嗅探为准，不盲信技能声明的 language（残留会把 C++ 当 H5 验收）。
            const lang = detectCodeLanguage(code) ?? skills.language;
            const acceptance = await acceptBuildWithIntent({
              root,
              outputPath: done.outputPath,
              language: lang,
              code,
              userNeed: req,
              writtenFiles: writtenEntry ? [writtenEntry] : undefined,
              contract: useRequirementStore().intentContract ?? undefined,
            });
            if (!acceptance.ok) {
              this.log("err", `❌ 构建成功但产物验收未通过：${acceptance.summary}`);
              this.noteRunFailure(req, `构建成功但产物验收未通过：${acceptance.summary}`);
              this.rememberTurn(
                req,
                `${writtenEntry ? `已写入：${writtenEntry}\n` : ""}构建成功但验收未通过：${acceptance.summary}`,
              );
              toast.push("产物验收未通过，详见开发者终端", 5000);
              return;
            }
            this.log("ok", `🧪 产物验收通过：${acceptance.summary}`);
            this.log("ok", `✅ 编译成功，产物在 ${output}`);
            this.rememberTurn(
              req,
              `${writtenEntry ? `已写入：${writtenEntry}\n` : ""}构建成功。产物：${output}\n验收：${acceptance.summary}`,
            );
            toast.push("🎉 编译成功！", 3000);
            // 项目记忆沉淀（旧 API 流水线同样落一份）
            void useMemoryStore().rememberProjectFacts(project.root, {
              stack: skills.language,
              entry: writtenEntry ?? "",
              artifact: output,
              last: `需求「${req.slice(0, 80)}」已完成并构建成功`,
            });
            return;
          }
          const err =
            done?.error?.trim() ||
            (done ? `构建失败（${done.code ?? "未知"}）` : "编译超时：请查看右侧执行日志");
          this.log("err", `❌ 编译失败：\n${err.slice(0, 3000)}`);
          if (round === MAX_FIX_ROUNDS) {
            this.log("err", `已连续修复 ${MAX_FIX_ROUNDS} 次仍失败，流水线中止`);
            this.noteRunFailure(req, `编译连续修复 ${MAX_FIX_ROUNDS} 次仍失败：${err.slice(0, 600)}`);
            // 联邦自进化 P1：连续修复失败才采集（首轮失败属于正常自修，不入库）
            void useFederationStore().capture({
              stage: "compile",
              errorClass: done?.code || "dev_compile_failed",
              signature: err.split("\n")[0] ?? err,
              detail: err.slice(0, 2000),
              repro: { mode: "dev", model: done?.code ?? "", target: useSkillsStore().language },
            });
            this.rememberTurn(
              req,
              `${writtenEntry ? `已写入：${writtenEntry}\n` : ""}构建失败：${err.slice(0, 1000)}`,
            );
            toast.push("编译连续失败，已中止（详见开发者终端）", 5000);
            return;
          }
          // 4) 报错 + 上一版代码原样回传网关，要求输出完整修复版
          //    先分诊：把 3KB 日志判成「哪一类错 + 只准改什么」，避免模型顺手大改把结构写坏。
          const triage = triageBuildError(err, skills.language);
          this.log("sys", `[TRIAGE] ${triage.logLine}`);
          const gap = detectCapabilityGap(err);
          if (gap.kind !== "none") this.log("sys", `[GAP] ${gapLogLine(gap)}`);
          prompt = [
            CONSTRAINT,
            ...(this.forceDegrade ? [FORCE_DEGRADE_RULE] : []),
            `【原始需求】${req}`,
            `【上一次生成的代码】`,
            "```",
            code,
            "```",
            `【编译报错】`,
            err,
            triageRepairInstruction(triage),
            "请根据上述报错修复代码，输出完整可编译源码。",
          ].join("\n");
          round += 1;
        }
      } catch (e) {
        const m = errMsg(e);
        this.log("err", `开发者流水线异常：${m}`);
        this.noteRunFailure(req, m);
        notifyLocalGatewayOffline(m);
      } finally {
        this.busy = false;
      }
    },
  },
});
