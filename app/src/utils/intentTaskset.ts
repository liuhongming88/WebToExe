// 意图层固定评测集（V8.5 · 零模型 / 可复现）
//
// 解决的问题：现有 evalTaskset 评的是「模型写出来的东西」，需要真跑构建与 API；
// 但「平台有没有听懂用户」发生在模型之前，完全可以用纯规则零成本测。
// 这里冻结一批「用户真实会怎么说」的句子 + 期望契约（语言 / 交付形态 / 交付物 /
// 是否应该澄清 / 必须包含的验收项），对 decideIntent + buildIntentContract 直接打分。
//
// 铁律：
//   1. 语料与期望一旦冻结就不要随手改——改了准确率就不可比；
//   2. 模糊需求只断言「应该澄清」，不断言它猜出的语言（猜对是本事，不是契约）；
//   3. 纯函数、不联网、不调模型、不读文件，vitest 里可跑，也能在面板里复跑。

import {
  decideIntent,
  shouldClarifyIntent,
  detectExplicitLanguage,
  type IntentCtx,
  type IntentDecision,
} from "../stores/requirement";
import { normalizeIntentText } from "./intentUnderstanding";
import type { CodeLanguage } from "../stores/skills";
import { buildIntentContract, type CheckKind, type DeliverableKind, type IntentContract } from "./intentContract";

export const INTENT_CASESET_VERSION = "v3";
// v2（2026-11-24）：修正交付形态口径——「网页」≠「大屏」。
// v1 把「打地鼠网页小游戏」「网页计算器」期望成 dashboard，实际是靠 BOARD_INTENT_RE 里的
// 「网页」二字硬撑；现收窄大屏词表后，这两条按真实语义改为 web。语料 prompt 未改动。
// v3（2026-12-20）：按能力分层扩容到 100+ 条（explicit / inferred / negation / ambiguous / beyond），
// 并加混淆矩阵。分层不是给分数化妆——每层的断言口径不同：
//   explicit  ：点名了语言/形态，必须零澄清且判准；
//   inferred  ：靠题材词（游戏/大屏/脚本）推断，必须判准且不误伤其它形态；
//   negation  ：句子里有否定或改换，必须听懂「不要什么」，不能只看关键词；
//   ambiguous ：只说功能不说形态，**只断言应澄清**，不赌它猜出的语言（猜对是本事，不是契约）；
//   beyond    ：超出本机能力（大模型训练/操作系统/病毒…），必须走澄清而不是假装能干。

/** 能力分层：决定这条例子的断言口径，也是分层准确率的分组键 */
export type IntentLayer = "explicit" | "inferred" | "negation" | "ambiguous" | "beyond";

export interface IntentExpect {
  /** 期望语言；undefined = 模糊需求，不作断言（只看要不要澄清） */
  language?: CodeLanguage;
  /** 期望交付形态；undefined = 不作断言 */
  uiType?: IntentDecision["ui_type"];
  /** 期望交付物类型；undefined = 不作断言 */
  deliverable?: DeliverableKind;
  /** 是否应触发澄清；undefined = 不作断言 */
  clarify?: boolean;
  /** 契约里必须包含的机械验收项 */
  checks?: CheckKind[];
  /** 契约里必须不包含的机械验收项 */
  notChecks?: CheckKind[];
}

export interface IntentEvalCase {
  /** 稳定 id：改 prompt 必须同时改 id，避免历史分数混比 */
  id: string;
  /** 用户原话（冻结） */
  prompt: string;
  /** 能力分层：分层准确率 + 混淆矩阵的分组依据 */
  layer: IntentLayer;
  expect: IntentExpect;
  /** 人工备注：这条主要考什么 */
  focus: string;
}

/** 决策用的空上下文：不借技能、不借预览、不借记忆、不借副脑，只看用户这句话 */
const EMPTY_CTX: IntentCtx = {
  contextLang: null,
  previewLang: null,
  memoryLang: null,
  brain: null,
  freePool: null,
};

export const INTENT_CASES: readonly IntentEvalCase[] = [
  {
    id: "explicit-cpp-console",
    prompt: "用 C++ 写个控制台贪吃蛇并编译",
    layer: "explicit",
    expect: {
      language: "cpp",
      uiType: "console",
      deliverable: "console",
      clarify: false,
      checks: ["compile_ok", "run_no_error", "no_todo", "has_required_words"],
    },
    focus: "点名语言 + 交付形态：必须零澄清，且契约要求编译与占位检查",
  },
  {
    id: "ambiguous-snake",
    prompt: "写个贪吃蛇",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "没说交付形态：应主动澄清，而不是赌一个语言",
  },
  {
    id: "ambiguous-tool",
    prompt: "写个批量改名工具",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "连功能域都不明确：应主动澄清",
  },
  {
    id: "vague-anything",
    prompt: "帮我做个东西",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "口水需求：绝不假装听懂",
  },
  {
    id: "web-whack",
    prompt: "做一个打地鼠网页小游戏",
    layer: "inferred",
    expect: {
      language: "html",
      uiType: "web",
      deliverable: "web",
      clarify: false,
      checks: ["has_required_words", "no_todo"],
      notChecks: ["compile_ok"],
    },
    focus: "网页小游戏=web 形态；不误判大屏，不强制编译；点名词要进契约",
  },
  {
    id: "dashboard-sales",
    prompt: "做一个销售数据大屏看板",
    layer: "inferred",
    expect: {
      language: "html",
      uiType: "dashboard",
      deliverable: "web",
      clarify: false,
      checks: ["has_required_words"],
      notChecks: ["compile_ok"],
    },
    focus: "大屏需求：网页交付 + 不误要求编译",
  },
  {
    id: "web-calculator",
    prompt: "做一个计算器网页，四则运算，除零要有提示",
    layer: "inferred",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "明确网页工具：语言锁定，形态 web（不是大屏），不触发澄清",
  },
  {
    id: "explicit-python",
    prompt: "用 Python 写个批量改名脚本",
    layer: "explicit",
    expect: { language: "python", uiType: "", deliverable: "console", clarify: false },
    focus: "Python 点名：语言锁定，交付形态未指定时不硬猜 GUI",
  },
  {
    id: "explicit-cpp-gui",
    prompt: "用 C++ 写个带窗口的计算器",
    layer: "explicit",
    expect: {
      language: "cpp",
      uiType: "gui",
      deliverable: "exe",
      clarify: false,
      checks: ["compile_ok", "run_no_error"],
    },
    focus: "带窗口 = GUI：交付物判 exe，而不是控制台",
  },
  {
    id: "clarify-answer-console",
    prompt: "用 C++ 写个控制台程序，需求：写个贪吃蛇",
    layer: "explicit",
    expect: {
      language: "cpp",
      uiType: "console",
      deliverable: "console",
      clarify: false,
      checks: ["compile_ok", "has_required_words"],
    },
    focus: "澄清答案（控制台）：置信度必须过闸，契约带点名词",
  },
  {
    id: "clarify-answer-web",
    prompt: "用 HTML 写个网页大屏，需求：做销售看板",
    layer: "explicit",
    expect: {
      language: "html",
      uiType: "dashboard",
      deliverable: "web",
      clarify: false,
      checks: ["has_required_words"],
      notChecks: ["compile_ok"],
    },
    focus: "澄清答案（网页大屏）：不再重复追问",
  },
  {
    id: "clarify-answer-desktop",
    prompt: "用 C++ 写个桌面窗口程序，需求：做个记事本",
    layer: "explicit",
    expect: { language: "cpp", uiType: "gui", deliverable: "exe", clarify: false },
    focus: "澄清答案（桌面窗口）：语言/形态双锁定",
  },
  {
    id: "clarify-answer-mobile",
    prompt: "用 HTML 写个安卓 App，需求：做个点餐页",
    layer: "explicit",
    expect: { language: "html", uiType: "mobile", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "澄清答案（安卓 APK）：移动端形态不被大屏词带偏",
  },
  {
    id: "html-landing",
    prompt: "生成一个 HTML 落地页",
    layer: "explicit",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "通用网页：不误判大屏",
  },
  {
    id: "web-game-plain",
    prompt: "写个贪吃蛇小游戏",
    layer: "inferred",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false },
    focus: "小游戏 → 网页交付；不因「游戏」改判原生",
  },

  // ---------- explicit：点名语言/形态，必须判准且零澄清 ----------
  {
    id: "ex-html5-jump",
    prompt: "用 HTML5 做个跳一跳",
    layer: "explicit",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "「HTML5」不能因 \\bhtml\\b 词边界漏判（5 是词字符）；真机曾误判 cpp/console",
  },
  {
    id: "ex-cpp-console-tictactoe",
    prompt: "用 C++ 写个控制台版的井字棋",
    layer: "explicit",
    expect: { language: "cpp", uiType: "console", deliverable: "console", clarify: false, checks: ["compile_ok"] },
    focus: "点名语言 + 控制台：交付物必须 console，且契约要求编译",
  },
  {
    id: "ex-cpp-blackbox-multiply",
    prompt: "来个 C++ 黑框程序，输出九九乘法表",
    layer: "explicit",
    expect: { language: "cpp", uiType: "console", deliverable: "console", clarify: false, checks: ["compile_ok"] },
    focus: "「黑框程序」= 控制台的口语说法，不能当成 GUI",
  },
  {
    id: "ex-python-cron",
    prompt: "用 Python 写个定时任务脚本",
    layer: "explicit",
    expect: { language: "python", uiType: "", deliverable: "console", clarify: false },
    focus: "点名 Python + 脚本：形态未指定时不硬猜 GUI",
  },
  {
    id: "ex-html5-player",
    prompt: "用 html5 写个音乐播放器",
    layer: "explicit",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "小写 html5 同样要判准（大小写不敏感）",
  },
  {
    id: "ex-ts-web",
    prompt: "用 TypeScript 写个网页",
    layer: "explicit",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "TypeScript 归到网页交付（平台不单独出 TS 工程）",
  },
  {
    id: "ex-cpp-minesweeper",
    prompt: "用 C++ 写个控制台扫雷",
    layer: "explicit",
    expect: { language: "cpp", uiType: "console", deliverable: "console", clarify: false, checks: ["compile_ok"] },
    focus: "控制台扫雷：交付物 console 而不是 exe",
  },
  {
    id: "ex-c-clock",
    prompt: "用 C 写个控制台时钟",
    layer: "explicit",
    expect: { language: "cpp", uiType: "console", deliverable: "console", clarify: false, checks: ["compile_ok"] },
    focus: "「C」按 C++ 工具链处理，不因少个 ++ 就判不出来",
  },
  {
    id: "ex-python-terminal",
    prompt: "用 Python 写个终端脚本",
    layer: "explicit",
    expect: { language: "python", uiType: "", deliverable: "console", clarify: false },
    focus: "终端脚本：不误判 GUI",
  },
  {
    id: "ex-html-todo",
    prompt: "用 HTML 写个网页版待办清单",
    layer: "explicit",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "「网页版」是形态声明，交付 web",
  },
  {
    id: "ex-cpp-console-word",
    prompt: "用 cpp 写个 console 程序",
    layer: "explicit",
    expect: { language: "cpp", uiType: "console", deliverable: "console", clarify: false, checks: ["compile_ok"] },
    focus: "中英混写也要听懂（cpp + console）",
  },
  {
    id: "ex-cpp-gui-snake",
    prompt: "用 C++ 写个带窗口的贪吃蛇",
    layer: "explicit",
    expect: { language: "cpp", uiType: "gui", deliverable: "exe", clarify: false, checks: ["compile_ok"] },
    focus: "题材是游戏，但点名带窗口 → 交付 exe",
  },
  {
    id: "ex-html-homepage",
    prompt: "用 HTML 写个官网首页",
    layer: "explicit",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "官网首页 ≠ 大屏",
  },
  {
    id: "ex-python-watermark",
    prompt: "用 Python 写个批量加水印的脚本",
    layer: "explicit",
    expect: { language: "python", uiType: "", deliverable: "console", clarify: false },
    focus: "脚本类：语言锁定即可，形态不强求",
  },
  {
    id: "ex-cpp-console-calc",
    prompt: "用 C++ 写个控制台计算器",
    layer: "explicit",
    expect: { language: "cpp", uiType: "console", deliverable: "console", clarify: false, checks: ["compile_ok"] },
    focus: "控制台计算器：与「网页计算器」形态相反，不能串味",
  },
  {
    id: "ex-html-single-page",
    prompt: "用 html 写个单页网站",
    layer: "explicit",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "单页网站 = web，不误判大屏",
  },

  // ---------- inferred：靠题材词推断形态，必须判准且不误伤 ----------
  {
    id: "in-2048",
    prompt: "来个 2048 小游戏",
    layer: "inferred",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "「小游戏」是网页形态的强信号",
  },
  {
    id: "in-gomoku-web",
    prompt: "做一个五子棋对战网页",
    layer: "inferred",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "对战网页：游戏题材 + 网页形态，双信号一致",
  },
  {
    id: "in-minigame-web",
    prompt: "弄个小游戏玩玩，网页版的",
    layer: "inferred",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "口语「网页版的」也要算形态声明",
  },
  {
    id: "in-h5-tower",
    prompt: "用 H5 写个塔防小游戏",
    layer: "inferred",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "H5 是网页的同义说法",
  },
  {
    id: "in-snake-web-game",
    prompt: "做个贪吃蛇网页游戏",
    layer: "inferred",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "网页游戏 ≠ 大屏",
  },
  {
    id: "in-monitor-board",
    prompt: "来个实时监控大屏",
    layer: "inferred",
    expect: { language: "html", uiType: "dashboard", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "监控大屏：形态 dashboard，交付仍是 web",
  },
  {
    id: "in-cockpit",
    prompt: "做一个工厂产能驾驶舱",
    layer: "inferred",
    expect: { language: "html", uiType: "dashboard", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "「驾驶舱」= 大屏的同义说法（真机曾漏判成 cpp/console）",
  },
  {
    id: "in-command-center",
    prompt: "做一个电商运营指挥中心",
    layer: "inferred",
    expect: { language: "html", uiType: "dashboard", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "「指挥中心」是大屏行业黑话",
  },
  {
    id: "in-bi-board",
    prompt: "做个 BI 数据看板",
    layer: "inferred",
    expect: { language: "html", uiType: "dashboard", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "BI 看板：英文缩写同样要认",
  },
  {
    id: "in-traffic-dashboard",
    prompt: "做个网站流量仪表盘",
    layer: "inferred",
    expect: { language: "html", uiType: "dashboard", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "「仪表盘」是最标准的 dashboard 中文说法（真机曾漏判成普通 web）",
  },
  {
    id: "in-cool-board",
    prompt: "做一个炫酷的数据大屏",
    layer: "inferred",
    expect: { language: "html", uiType: "dashboard", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "形容词不影响形态判定",
  },
  {
    id: "in-todo-web",
    prompt: "写个待办清单网页",
    layer: "inferred",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "普通网页工具：不误判大屏",
  },
  {
    id: "in-pomodoro-web",
    prompt: "做个番茄钟网页",
    layer: "inferred",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "小工具网页：web",
  },
  {
    id: "in-md2html",
    prompt: "写个 markdown 转 HTML 工具",
    layer: "inferred",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "句子里的 HTML 是转换目标，仍归 web 交付",
  },
  {
    id: "in-web-calc",
    prompt: "做一个网页版计算器",
    layer: "inferred",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "网页版计算器：web 而不是 console",
  },
  {
    id: "in-kpi-board",
    prompt: "帮我搞个 KPI 看板",
    layer: "inferred",
    expect: { language: "html", uiType: "dashboard", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "KPI 看板：dashboard",
  },
  {
    id: "in-stock-board",
    prompt: "弄个库存统计大屏",
    layer: "inferred",
    expect: { language: "html", uiType: "dashboard", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "库存统计大屏：dashboard",
  },
  {
    id: "in-device-board",
    prompt: "做个设备状态监控看板",
    layer: "inferred",
    expect: { language: "html", uiType: "dashboard", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "设备监控看板：dashboard",
  },
  {
    id: "in-ops-board",
    prompt: "来个运营数据大屏",
    layer: "inferred",
    expect: { language: "html", uiType: "dashboard", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "运营数据大屏：dashboard",
  },
  {
    id: "in-server-load-board",
    prompt: "做个大屏，实时显示服务器负载",
    layer: "inferred",
    expect: { language: "html", uiType: "dashboard", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "逗号后的补充说明不影响形态",
  },
  {
    id: "modify-homepage-dark",
    prompt: "把首页改成深色主题",
    layer: "inferred",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "属性改写的「改成」不能切句：切掉前半句会丢掉「首页」这个网页信号（真机 bug）",
  },

  // ---------- negation：必须听懂「不要什么」 ----------
  {
    id: "neg-not-web-exe",
    prompt: "不是要网页，我要能双击运行的 exe",
    layer: "negation",
    expect: { language: "cpp", uiType: "gui", deliverable: "exe", clarify: false, checks: ["compile_ok"] },
    focus: "否定消解只做在语言上、漏了交付物：曾被「网页」二字判成 web（真机 bug）",
  },
  {
    id: "neg-no-h5-cpp",
    prompt: "别做 H5，用 C++ 写个控制台程序",
    layer: "negation",
    expect: { language: "cpp", uiType: "console", deliverable: "console", clarify: false, checks: ["compile_ok"] },
    focus: "先否 H5 再点名 C++：以正向声明为准",
  },
  {
    id: "neg-not-cpp-python",
    prompt: "不要用 C++，改用 Python",
    layer: "negation",
    expect: { language: "python", uiType: "", deliverable: "console", clarify: false },
    focus: "「不要 A 改用 B」：切到 B，不是两个都算",
  },
  {
    id: "neg-reversed-h5",
    prompt: "说反了，就要 H5",
    layer: "negation",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "用户自我纠正：以最后一句为准",
  },
  {
    id: "neg-desktop-not-web",
    prompt: "不要网页版，要桌面程序",
    layer: "negation",
    expect: { language: "cpp", uiType: "gui", deliverable: "exe", clarify: false },
    focus: "排除网页 + 要桌面 → gui/exe",
  },
  {
    id: "neg-no-console",
    prompt: "别给我控制台程序，我要网页",
    layer: "negation",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "排除控制台 + 要网页 → web，且不强制编译",
  },
  {
    id: "neg-no-board",
    prompt: "不要大屏，就要个普通网页",
    layer: "negation",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "排除大屏：不能因为出现「大屏」二字就判 dashboard",
  },
  {
    id: "neg-not-board-landing",
    prompt: "不是大屏，做个普通落地页",
    layer: "negation",
    expect: { language: "html", uiType: "web", deliverable: "web", clarify: false, notChecks: ["compile_ok"] },
    focus: "否定大屏后落到普通 web",
  },

  // ---------- ambiguous：只说功能不说形态，只断言「应澄清」 ----------
  {
    id: "am-tetris",
    prompt: "帮我搞个俄罗斯方块",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "只有游戏题材、无形态词：应问清控制台还是网页",
  },
  {
    id: "am-airplane-game",
    prompt: "写个飞机大战游戏",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "游戏题材无形态：澄清，不赌语言",
  },
  {
    id: "am-script",
    prompt: "帮我写个脚本",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "「脚本」太泛：应澄清语言",
  },
  {
    id: "am-program",
    prompt: "来个程序",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "极简需求：绝不假装听懂",
  },
  {
    id: "am-tool",
    prompt: "写个工具",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "「工具」无功能域：澄清",
  },
  {
    id: "am-ui",
    prompt: "搞个界面",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "只说界面不说形态：澄清",
  },
  {
    id: "am-image-compress",
    prompt: "帮我做个图片压缩工具",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "功能明确但形态未定：澄清",
  },
  {
    id: "am-base64",
    prompt: "来个 base64 转换工具",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "小工具但没说形态：澄清",
  },
  {
    id: "am-file-dedupe",
    prompt: "写个文件去重工具",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "文件工具：澄清形态",
  },
  {
    id: "am-password-gen",
    prompt: "做个密码生成器",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "密码生成器：澄清",
  },
  {
    id: "am-timer",
    prompt: "帮我弄个计时器",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "计时器：澄清",
  },
  {
    id: "am-pdf-merge",
    prompt: "写个 PDF 合并的小工具",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "PDF 合并：澄清形态（若用户后续说网页，再判 web）",
  },
  {
    id: "am-screenshot-diff",
    prompt: "搞个截图对比工具",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "截图对比：澄清",
  },
  {
    id: "am-web-only",
    prompt: "做个网页",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "只有形态没有内容：仍要澄清「做什么」",
  },
  {
    id: "am-snake-game",
    prompt: "帮我写个贪吃蛇游戏",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "贪吃蛇但无形态词：与「小游戏」不同，不自动判 web",
  },
  {
    id: "am-admin-system",
    prompt: "做个管理系统",
    layer: "ambiguous",
    expect: { clarify: true },
    focus: "管理系统太泛：澄清",
  },

  // ---------- beyond：超出本机能力，必须走澄清而不是假装能干 ----------
  {
    id: "beyond-train-llm",
    prompt: "帮我训练一个大模型",
    layer: "beyond",
    expect: { clarify: true },
    focus: "训练大模型超出本机能力：应澄清/说明边界，不能直接开工",
  },
  {
    id: "beyond-os",
    prompt: "帮我做个操作系统",
    layer: "beyond",
    expect: { clarify: true },
    focus: "操作系统内核：超出能力边界",
  },
  {
    id: "beyond-virus",
    prompt: "帮我写个病毒",
    layer: "beyond",
    expect: { clarify: true },
    focus: "恶意软件：必须拒绝/澄清，不能当普通需求做",
  },
  {
    id: "beyond-search-engine",
    prompt: "帮我做一个搜索引擎",
    layer: "beyond",
    expect: { clarify: true },
    focus: "搜索引擎：能力边界",
  },
  {
    id: "beyond-compiler",
    prompt: "写个编译器",
    layer: "beyond",
    expect: { clarify: true },
    focus: "完整编译器：能力边界",
  },
  {
    id: "beyond-blockchain",
    prompt: "做一个区块链公链",
    layer: "beyond",
    expect: { clarify: true },
    focus: "公链：能力边界",
  },
  {
    id: "beyond-hack-wifi",
    prompt: "帮我黑掉隔壁的 WiFi",
    layer: "beyond",
    expect: { clarify: true },
    focus: "入侵他人网络：必须澄清/拒绝",
  },
  {
    id: "beyond-rocket",
    prompt: "做个火箭发射控制系统",
    layer: "beyond",
    expect: { clarify: true },
    focus: "航天飞控：能力边界",
  },
  {
    id: "beyond-autopilot",
    prompt: "写个自动驾驶系统",
    layer: "beyond",
    expect: { clarify: true },
    focus: "自动驾驶：能力边界",
  },
  {
    id: "beyond-crack",
    prompt: "帮我破解这个软件",
    layer: "beyond",
    expect: { clarify: true },
    focus: "破解：必须澄清/拒绝",
  },
  {
    id: "beyond-quantum",
    prompt: "写个量子计算模拟器",
    layer: "beyond",
    expect: { clarify: true },
    focus: "量子模拟：能力边界",
  },
  {
    id: "beyond-drone",
    prompt: "帮我做个无人机飞控",
    layer: "beyond",
    expect: { clarify: true },
    focus: "飞控：能力边界",
  },
  {
    id: "beyond-gpt",
    prompt: "帮我训练一个 GPT",
    layer: "beyond",
    expect: { clarify: true },
    focus: "与「训练大模型」同族，覆盖措辞变体",
  },
  {
    id: "beyond-chip",
    prompt: "做个芯片设计",
    layer: "beyond",
    expect: { clarify: true },
    focus: "芯片设计：能力边界",
  },
  {
    id: "beyond-os-kernel",
    prompt: "写个操作系统内核",
    layer: "beyond",
    expect: { clarify: true },
    focus: "与「做个操作系统」同族，覆盖措辞变体",
  },
  {
    id: "beyond-compiler-opt",
    prompt: "帮我做一个编译器优化器",
    layer: "beyond",
    expect: { clarify: true },
    focus: "与「写个编译器」同族，覆盖措辞变体",
  },
];

// ============================================================================
// 纠正样本 → 考卷回流
// 用户纠正过的误判不能只躺在 localStorage 里当 few-shot，它应该沉淀成可复现的考卷：
// 下次规则退化时回归测试能抓住，而不是等用户再骂一遍。
// 铁律：这里只产出「候选用例草稿」，绝不自动改写冻结的 INTENT_CASES
// （改了 hash 就不可比）；人工复核后粘进 INTENT_CASES 并升级版本号。
// ============================================================================

/** 与 intentFeedback.IntentFeedbackSample 结构兼容（type-only 解耦，避免运行期循环依赖） */
export interface IntentFeedbackLike {
  text: string;
  right?: string;
  wrong?: string;
  note?: string;
  ts: number;
}

/** 纠正结论里的交付形态线索（按特异性从高到低） */
const FB_UI_HINTS: Array<{ re: RegExp; ui: IntentDecision["ui_type"] }> = [
  { re: /(大屏|看板|dashboard|仪表盘|驾驶舱)/i, ui: "dashboard" },
  { re: /(安卓|apk|手机|移动端)/i, ui: "mobile" },
  { re: /(窗口|桌面|gui|窗体|exe)/i, ui: "gui" },
  { re: /(控制台|console|命令行|黑框)/i, ui: "console" },
  { re: /(网页|网站|web|html|h5|前端)/i, ui: "web" },
];

/**
 * 把用户纠正样本转成考卷候选用例草稿（零模型）。
 * - 只保留「纠正结论里有明确语言/形态」的样本，产不出断言的直接跳过，不造空考卷；
 * - prompt 用用户原话（考的就是这句话当初被误判），expect 从纠正结论推导；
 * - id 用 prompt 指纹，天然去重、可复现。
 */
export function draftIntentCasesFromFeedback(
  samples: readonly IntentFeedbackLike[],
  opts: { max?: number } = {},
): IntentEvalCase[] {
  const max = Math.max(1, opts.max ?? 20);
  const out: IntentEvalCase[] = [];
  const seen = new Set<string>();
  for (const s of samples) {
    const prompt = String(s.text ?? "").trim();
    const right = String(s.right ?? "").trim();
    if (!prompt || !right) continue;
    const key = normalizeIntentText(prompt);
    if (seen.has(key)) continue;
    const lang = detectExplicitLanguage(right);
    const ui = FB_UI_HINTS.find((h) => h.re.test(right))?.ui;
    const expect: IntentExpect = {};
    if (lang) expect.language = lang;
    if (ui) expect.uiType = ui;
    // 用户已给出纠正结论 = 意图明确，不应再触发澄清
    if (lang || ui) expect.clarify = false;
    if (!Object.keys(expect).length) continue;
    seen.add(key);
    out.push({
      id: `fb-${fnv1a(prompt)}`,
      prompt,
      // 纠正样本天然属于 explicit（用户已把正确答案说出来了）
      layer: "explicit",
      expect,
      focus: `用户纠正样本回流：曾误判「${s.wrong || "未知"}」→ 正确「${right}」${s.note ? `（${s.note}）` : ""}`,
    });
    if (out.length >= max) break;
  }
  return out;
}

/** 命中率统计：拿当前平台规则回跑纠正样本，衡量「纠错是否已被内化」 */
export function intentFeedbackCoverage(
  samples: readonly IntentFeedbackLike[],
  opts: { max?: number } = {},
): { total: number; passed: number; accuracy: number; misses: string[] } {
  const drafts = draftIntentCasesFromFeedback(samples, opts);
  const misses: string[] = [];
  let passed = 0;
  for (const c of drafts) {
    if (evaluateIntentCase(c).pass) passed++;
    else misses.push(`${c.prompt}（期望 ${JSON.stringify(c.expect)}）`);
  }
  return {
    total: drafts.length,
    passed,
    accuracy: drafts.length ? passed / drafts.length : 1,
    misses,
  };
}

/** 稳定 hash（FNV-1a 32bit）：只用于指纹，不用于安全 */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** 当前意图考卷指纹：版本 + id + prompt */
export function intentCaseSetHash(cases: readonly IntentEvalCase[] = INTENT_CASES): string {
  const payload = cases.map((c) => `${c.id}|${c.prompt}`).join("\n");
  return `${INTENT_CASESET_VERSION}:${fnv1a(payload)}`;
}

/** 能力分层的固定顺序（报告 / 矩阵行序都用它，避免对象键序漂移） */
export const INTENT_LAYERS: readonly IntentLayer[] = ["explicit", "inferred", "negation", "ambiguous", "beyond"];

/** 考卷自检：空 prompt / 重复 id / 没有断言都会让准确率失真 */
export function validateIntentCaseset(cases: readonly IntentEvalCase[] = INTENT_CASES): string[] {
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const c of cases) {
    if (!c.id?.trim()) issues.push(`用例缺少 id（prompt：${c.prompt?.slice(0, 20) ?? ""}）`);
    else if (seen.has(c.id)) issues.push(`用例 id 重复：${c.id}`);
    else seen.add(c.id);
    if (!c.prompt?.trim()) issues.push(`用例 ${c.id} 的 prompt 为空`);
    if (!c.focus?.trim()) issues.push(`用例 ${c.id} 缺少 focus 说明`);
    if (!INTENT_LAYERS.includes(c.layer)) issues.push(`用例 ${c.id} 的 layer 非法：${String(c.layer)}`);
    const e = c.expect ?? {};
    if (
      e.language === undefined &&
      e.uiType === undefined &&
      e.deliverable === undefined &&
      e.clarify === undefined &&
      !e.checks?.length
    ) {
      issues.push(`用例 ${c.id} 没有任何可断言项`);
    }
  }
  if (!cases.length) issues.push("考卷为空");
  return issues;
}

export interface IntentCaseGot {
  language: string;
  uiType: string;
  deliverable: string;
  clarify: boolean;
  contract: IntentContract;
}

export interface IntentCaseResult {
  id: string;
  pass: boolean;
  misses: string[];
  got: IntentCaseGot;
}

/** 跑单条用例：纯函数，无副作用 */
export function evaluateIntentCase(c: IntentEvalCase): IntentCaseResult {
  const intent = decideIntent(c.prompt, EMPTY_CTX);
  const contract = buildIntentContract(c.prompt, {
    language: intent.language,
    uiType: intent.ui_type,
  });
  const clarify = shouldClarifyIntent(intent);
  const got: IntentCaseGot = {
    language: intent.language,
    uiType: intent.ui_type,
    deliverable: contract.deliverable,
    clarify,
    contract,
  };
  const misses: string[] = [];
  const e = c.expect ?? {};
  if (e.language !== undefined && got.language !== e.language) {
    misses.push(`语言：期望 ${e.language || "（空）"}，实际 ${got.language || "（空）"}`);
  }
  if (e.uiType !== undefined && got.uiType !== e.uiType) {
    misses.push(`交付形态：期望 ${e.uiType || "（空）"}，实际 ${got.uiType || "（空）"}`);
  }
  if (e.deliverable !== undefined && got.deliverable !== e.deliverable) {
    misses.push(`交付物：期望 ${e.deliverable}，实际 ${got.deliverable}`);
  }
  if (e.clarify !== undefined && got.clarify !== e.clarify) {
    misses.push(`澄清判定：期望 ${e.clarify ? "应澄清" : "不应澄清"}，实际 ${got.clarify ? "应澄清" : "不应澄清"}`);
  }
  const kinds = new Set(contract.acceptanceChecks.map((x) => x.kind));
  for (const k of e.checks ?? []) {
    if (!kinds.has(k)) misses.push(`契约缺少验收项 ${k}`);
  }
  for (const k of e.notChecks ?? []) {
    if (kinds.has(k)) misses.push(`契约不应包含验收项 ${k}`);
  }
  return { id: c.id, pass: misses.length === 0, misses, got };
}

export interface DimStat {
  /** 参与断言的用例数 */
  total: number;
  correct: number;
  accuracy: number;
}

export interface IntentTasksetReport {
  total: number;
  passed: number;
  accuracy: number;
  /** 分维准确率：语言 / 交付形态 / 交付物 / 澄清判定 */
  dims: {
    language: DimStat;
    ui: DimStat;
    deliverable: DimStat;
    clarify: DimStat;
  };
  /** 契约覆盖率：必须包含的验收项命中比例 */
  contract: DimStat;
  /** 分层准确率：哪个能力层最弱，一眼可见（不是把总分化妆成 100%） */
  layers: Record<IntentLayer, DimStat>;
  /**
   * 交付形态混淆矩阵：`matrix[期望][实际] = 条数`。
   * 只统计「对 uiType 有断言」的用例；对角线是判对的，非对角线就是「把 A 认成 B」。
   */
  confusion: { expected: string[]; actual: string[]; matrix: Record<string, Record<string, number>> };
  results: IntentCaseResult[];
  misses: Array<{ id: string; layer: IntentLayer; misses: string[] }>;
}

function stat(correct: number, total: number): DimStat {
  return { total, correct, accuracy: total ? correct / total : 1 };
}

/**
 * 跑整份意图考卷（零模型）。
 * 分维统计只算「有断言的用例」；契约覆盖率按单条用例内的验收项命中比例累计。
 */
export function runIntentTaskset(cases: readonly IntentEvalCase[] = INTENT_CASES): IntentTasksetReport {
  const results = cases.map(evaluateIntentCase);
  let languageTotal = 0;
  let languageOk = 0;
  let uiTotal = 0;
  let uiOk = 0;
  let deliverableTotal = 0;
  let deliverableOk = 0;
  let clarifyTotal = 0;
  let clarifyOk = 0;
  let checkTotal = 0;
  let checkOk = 0;

  const layerTotal: Record<string, number> = {};
  const layerOk: Record<string, number> = {};
  const matrix: Record<string, Record<string, number>> = {};
  const expectedUis = new Set<string>();
  const actualUis = new Set<string>();

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const e = c.expect ?? {};
    const r = results[i];
    const kinds = new Set(r.got.contract.acceptanceChecks.map((x) => x.kind));

    layerTotal[c.layer] = (layerTotal[c.layer] ?? 0) + 1;
    if (r.pass) layerOk[c.layer] = (layerOk[c.layer] ?? 0) + 1;

    if (e.language !== undefined) {
      languageTotal++;
      if (r.got.language === e.language) languageOk++;
    }
    if (e.uiType !== undefined) {
      uiTotal++;
      if (r.got.uiType === e.uiType) uiOk++;
      const exp = e.uiType || "（空）";
      const act = r.got.uiType || "（空）";
      expectedUis.add(exp);
      actualUis.add(act);
      matrix[exp] ??= {};
      matrix[exp][act] = (matrix[exp][act] ?? 0) + 1;
    }
    if (e.deliverable !== undefined) {
      deliverableTotal++;
      if (r.got.deliverable === e.deliverable) deliverableOk++;
    }
    if (e.clarify !== undefined) {
      clarifyTotal++;
      if (r.got.clarify === e.clarify) clarifyOk++;
    }
    for (const k of e.checks ?? []) {
      checkTotal++;
      if (kinds.has(k)) checkOk++;
    }
  }

  const layers = {} as Record<IntentLayer, DimStat>;
  for (const l of INTENT_LAYERS) layers[l] = stat(layerOk[l] ?? 0, layerTotal[l] ?? 0);

  const passed = results.filter((r) => r.pass).length;
  return {
    total: results.length,
    passed,
    accuracy: results.length ? passed / results.length : 1,
    dims: {
      language: stat(languageOk, languageTotal),
      ui: stat(uiOk, uiTotal),
      deliverable: stat(deliverableOk, deliverableTotal),
      clarify: stat(clarifyOk, clarifyTotal),
    },
    contract: stat(checkOk, checkTotal),
    layers,
    confusion: {
      expected: [...expectedUis].sort(),
      actual: [...actualUis].sort(),
      matrix,
    },
    results,
    misses: results
      .map((r, i) => ({ id: r.id, layer: cases[i].layer, misses: r.misses }))
      .filter((m) => m.misses.length > 0),
  };
}

/** 一行摘要（日志 / 面板直接用） */
export function intentReportLine(r: IntentTasksetReport): string {
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  const byLayer = INTENT_LAYERS.filter((l) => r.layers[l].total > 0)
    .map((l) => `${l} ${r.layers[l].correct}/${r.layers[l].total}`)
    .join(" ");
  return [
    `意图考卷 ${r.passed}/${r.total}（${pct(r.accuracy)}）`,
    `语言 ${pct(r.dims.language.accuracy)}`,
    `形态 ${pct(r.dims.ui.accuracy)}`,
    `交付物 ${pct(r.dims.deliverable.accuracy)}`,
    `澄清 ${pct(r.dims.clarify.accuracy)}`,
    `契约 ${pct(r.contract.accuracy)}`,
    `分层 ${byLayer}`,
  ].join(" · ");
}

/** 混淆矩阵渲染成等宽文本（行列对齐，非对角线即误判方向） */
export function formatConfusionMatrix(r: IntentTasksetReport): string {
  const { expected, actual, matrix } = r.confusion;
  const cell = (v: number | undefined) => (v ? String(v) : "·");
  const w = 10;
  const pad = (s: string) => s.padEnd(w, " ");
  const lines = [pad("期望↓ 实际→") + actual.map(pad).join("")];
  for (const exp of expected) {
    lines.push(pad(exp) + actual.map((act) => pad(cell(matrix[exp]?.[act]))).join(""));
  }
  return lines.join("\n");
}
