// P0 意图分类器（纯函数，可单测，零模型调用）：
// 跟 routeSkill / analyzeIntent 互补——analyzeIntent 判「交付形态 + 技术栈」，
// 本模块判「动作类型 + 置信度 + 是否需要澄清」，是 Grill-Me 的前置信号源。
//
// 7 类动作：
//   create   —— 做新东西（写个/做个/生成/实现/开发/搭建/搭个）
//   modify   —— 改现有（修复/修改/优化/重构/调整/新增/完善/改一下/加个/去掉）
//   build    —— 构建/打包（编译/构建/打包/发布/部署/上线）
//   analyze  —— 看/分析（分析/检查/评估/审查/评审/看看/了解一下/这个XX怎么样）
//   chat     —— 纯对话/讨论/寒暄/写作类
//   question —— 咨询（是什么/怎么做/能不能/为什么/是不是/如何/哪个/有没有）
//   lookup   —— 查找确认（有没/是不是/能不能/有没有/还在不在）
//
// 排除词（出现即压低置信度，绝不判成 create/modify）：
//   纯写作类（自我介绍/文案/简历/诗/故事/周报/总结）、
//   长文讨论（>400 字且开头 400 字无执行信号）、
//   代码块（``` → 讨论/引用，非新任务）。
//
// 与 classifyUserIntent / isAnalyzeIntent 的关系：
//   本模块是 P0 轻量版（纯规则、O(1)、不发请求），
//   上游 routeSkill 拿它的「needsClarify + 建议问句」提前决定要不要弹 Grill-Me；
//   下游 classifyUserIntent 仍是完整规则版（覆盖更多长文/路径场景），两者不互斥。

export type IntentAction =
  | "create"
  | "modify"
  | "build"
  | "analyze"
  | "chat"
  | "question"
  | "lookup";

export interface IntentClassifyResult {
  /** 动作类型（7 类之一，兜底 chat） */
  action: IntentAction;
  /** 0-100 置信度（<70 视为「瞎猜」需澄清） */
  confidence: number;
  /** 命中的信号词（日志里给用户看「因为你说要 XX」） */
  signals: string[];
  /** 是否需要澄清（confidence < 70 → true） */
  needsClarify: boolean;
  /** 需要澄清时给 UI 的建议问句（≤50 字，直接展示） */
  clarifyHint?: string;
  /** 命中的排除信号（长文/代码块/写作类） */
  exclusions: string[];
}

// ---------- 动作词库（按命中优先级：build > modify > create > analyze > question > lookup > chat） ----------

// 只保留稳定的动词形态：单字「建/搞/整/搭」会把「建议 / 搞清 / 整理 / 搭建指南」误判成创建，
// 必须带「一个/个」这类量词才算创建动作。
// 注意：「搞/整/搭」必须成对量词（搞个/整一个/搭个），不能写成「搞一?个?」（? 让 搞 单独命中「搞清」）。
const CREATE_VERBS =
  /(写|做|生成|实现|开发|制作|搭建|建一?个|搞[个一]|整[个一]|搭[个一]|做一?个|写一?个|给我一?个|来一?个)/;
const CREATE_OBJECTS =
  /(程序|软件|工具|游戏|脚本|页面|网站|应用|项目|exe|代码|功能|模块|界面|窗口|接口|api|大屏|看板|组件|插件|系统|计算器|编辑器|播放器|浏览器|管理器|查看器|贪吃蛇|俄罗斯方块|扫雷|2048|迷宫|播放器|计算器|闹钟|倒计时)/i;

const MODIFY_VERBS =
  /(修复|修改|优化|重构|调整|新增|添加|完善|更新|改造|改成|改为|换成|去掉|移除|删掉|放大|缩小|加大|减小|加个|加一?个?|换一?个?|改一下|改下|调大|调小|调成)/;
const MODIFY_OBJECTS =
  /(按钮|标题|字号|字体|颜色|配色|主题|背景|圆角|边框|阴影|间距|边距|宽度|高度|图标|文案|首页|页面|界面|窗口|项目|程序|表单|导航|菜单|列表|卡片|布局|对齐|居中|透明|深色|浅色|暗色)/i;

const BUILD_VERBS =
  /(编译|构建|打包|发布|部署|上线|重新打|再打|构建一?下|打包一?下|编译一?下|构建一?下)/;

const ANALYZE_VERBS =
  /(分析|检查|评估|审查|评审|走查|体检|看下|看看|看一下|了解|熟悉|review|code\s*review)/i;
const ANALYZE_OBJECTS =
  /(项目|代码|源码|工程|仓库|repo|架构|结构|依赖|健康|质量|状态|情况|bug|缺陷|异常|错误|问题|bug|报错|崩溃|卡顿)/i;

const QUESTION_MARKERS =
  /(是什么|怎么做|为什么|是不是|如何|哪个|哪一|哪种|是否|可不可以|怎么实现|怎么搭|怎么配|怎么用|怎么搞|有啥|有没得|怎么|为何|啥意思|啥用|啥情况|啥回事|什么意思|能不能|可不可以)/;

const LOOKUP_MARKERS =
  /(有没有|有没|还在不在|是否已|是否已经)/;

// ---------- 排除信号（命中即压低置信度） ----------

const WRITING_ONLY =
  /(自我介绍|个人简介|简历|求职信|作文|诗歌|故事|文案|朋友圈|邮件|周报|工作总结|起名|名字|祝福|标语|口号|广告词|发言稿|演讲稿)/;
const GREETING =
  /^(你好|您好|hi|hello|在吗|在不在|谢谢|多谢|辛苦了|早上好|晚上好|你是谁|你能做什么)[!！?？。.~\s]*$/i;
const CHAT_LONG_THRESHOLD = 400; // 去空白后 > 400 字 → 长文讨论
const HAS_CODE_BLOCK = /```/;

function hitAll(re: RegExp, text: string): string[] {
  const m = re.exec(text);
  return m ? [m[0]] : [];
}

/**
 * P0 意图分类（纯函数、O(1)、零模型调用）。
 * 输入：用户原始需求文本。
 * 输出：动作类型 + 置信度 + 信号词 + needsClarify 标志 + 建议澄清问句。
 *
 * 规则（按优先级从高到低）：
 *   ① 寒暄/致谢/身份问 → chat（90）
 *   ② 纯写作类且无代码交付物 → chat（85）
 *   ③ 长文（>400 字）且无执行信号 → chat（70，needsClarify）
 *   ④ 代码块 → 降权（按讨论对待，confidence -20）
 *   ⑤ build 动词 → build（90）
 *   ⑥ modify 动词 + 对象 → modify（85）；只有动词 → modify（70，needsClarify）
 *   ⑦ create 动词 + 对象 → create（90）；只有动词 → create（60，needsClarify）
 *   ⑧ analyze 动词 + 对象 → analyze（85）；只有动词 → analyze（65，needsClarify）
 *   ⑨ question 标记 → question（70）
 *   ⑩ lookup 标记 → lookup（65，needsClarify）
 *   ⑪ 兜底 → chat（55，needsClarify）
 */
export function classifyIntent(text: string): IntentClassifyResult {
  const raw = String(text || "");
  const t = raw.trim();
  const exclusions: string[] = [];
  const signals: string[] = [];

  if (!t) {
    return {
      action: "chat",
      confidence: 55,
      signals: [],
      needsClarify: true,
      clarifyHint: "想让我做什么？写个功能、改点东西、还是分析下项目？",
      exclusions: ["空输入"],
    };
  }

  // ① 寒暄
  if (GREETING.test(t)) {
    signals.push("寒暄");
    return {
      action: "chat",
      confidence: 90,
      signals,
      needsClarify: false,
      exclusions,
    };
  }

  // ② 纯写作类
  if (WRITING_ONLY.test(t)) {
    exclusions.push("写作类");
    const codeDeliverable = /程序|代码|脚本|网页|页面|网站|工具|系统|应用|插件|游戏|api|html|css|javascript|python|c\+\+|生成器|组件|界面|窗口|app/i;
    if (!codeDeliverable.test(t)) {
      signals.push("写作类（非代码）");
      return {
        action: "chat",
        confidence: 85,
        signals,
        needsClarify: false,
        exclusions,
      };
    }
  }

  // ②.5 疑问句排除（"有什么建议吗/怎么办/呢"）：
  // 带「吗/呢/啊/吧/么」疑问语气 + 无构建对象 + 句首不是构建动词 + 不含疑问词（什么/怎么/为何/哪个/啥/如何/为什么/有没有）
  // → 一律 chat，绝不进 create。
  // 注意：「C++ 是什么」「有没有免费的模型」含疑问词，仍走 question/lookup，不被 ②.5 抢走。
  const QUEST_TONE_RE = /[吗呢吧么]\s*$/;
  const QUESTION_WORD_RE = /(什么|怎么|为何|哪个|啥|如何|为什么|有没有)/;
  const hasCreateObject =
    /(程序|软件|工具|游戏|脚本|页面|网站|应用|项目|exe|代码|功能|模块|界面|窗口|接口|api|大屏|看板|组件|插件|系统|计算器|编辑器|播放器|浏览器|管理器|查看器|贪吃蛇|俄罗斯方块|扫雷|2048|迷宫|闹钟|倒计时)/i.test(t);
  const STARTS_WITH_CREATE = /^(帮我|请|麻烦|给我|替我|我要|我想|需要你|现在|立刻|马上|直接|先)?\s*(写|做|生成|实现|开发|制作|搭建|建|搞|整)/.test(t);
  if (QUEST_TONE_RE.test(t) && !hasCreateObject && !STARTS_WITH_CREATE && !QUESTION_WORD_RE.test(t)) {
    signals.push("疑问语气（无构建对象）");
    return {
      action: "chat",
      confidence: 80,
      signals,
      needsClarify: false,
      exclusions: [...exclusions, "疑问句排除"],
    };
  }

  // ③ 长文讨论
  const compact = t.replace(/\s+/g, "");
  if (compact.length > CHAT_LONG_THRESHOLD) {
    exclusions.push(`长文（${compact.length} 字）`);
  }

  // ④ 代码块降权
  let codeBlockPenalty = 0;
  if (HAS_CODE_BLOCK.test(t)) {
    exclusions.push("含代码块");
    codeBlockPenalty = 20;
  }

  // ⑤ build
  const buildHit = hitAll(BUILD_VERBS, t);
  if (buildHit.length) {
    signals.push("构建", ...buildHit);
    const conf = Math.max(55, 90 - codeBlockPenalty);
    return {
      action: "build",
      confidence: conf,
      signals,
      needsClarify: conf < 70,
      exclusions,
    };
  }

  // ⑥ modify
  const modVerbs = hitAll(MODIFY_VERBS, t);
  const modObj = hitAll(MODIFY_OBJECTS, t);
  if (modVerbs.length && modObj.length) {
    signals.push("修改", ...modVerbs.slice(0, 2), ...modObj.slice(0, 2));
    const conf = Math.max(55, 85 - codeBlockPenalty);
    return {
      action: "modify",
      confidence: conf,
      signals,
      needsClarify: conf < 70,
      exclusions,
    };
  }
  if (modVerbs.length) {
    signals.push("修改（仅动词）", ...modVerbs.slice(0, 2));
    const conf = Math.max(40, 70 - codeBlockPenalty);
    return {
      action: "modify",
      confidence: conf,
      signals,
      needsClarify: conf < 70,
      clarifyHint:
        conf < 70 ? "要改哪里？给个具体位置（按钮/标题/某文件）我更好动手" : undefined,
      exclusions,
    };
  }

  // ⑦ create
  const createVerbs = hitAll(CREATE_VERBS, t);
  const createObj = hitAll(CREATE_OBJECTS, t);
  if (createVerbs.length && createObj.length) {
    signals.push("创建", ...createVerbs.slice(0, 2), ...createObj.slice(0, 2));
    const conf = Math.max(55, 90 - codeBlockPenalty);
    return {
      action: "create",
      confidence: conf,
      signals,
      needsClarify: conf < 70,
      exclusions,
    };
  }
  if (createVerbs.length) {
    signals.push("创建（仅动词）", ...createVerbs.slice(0, 2));
    const conf = Math.max(40, 60 - codeBlockPenalty);
    return {
      action: "create",
      confidence: conf,
      signals,
      needsClarify: conf < 70,
      clarifyHint: conf < 70 ? "要做个什么？（程序/页面/工具/游戏/脚本…）" : undefined,
      exclusions,
    };
  }

  // ⑧ analyze
  const anaVerbs = hitAll(ANALYZE_VERBS, t);
  const anaObj = hitAll(ANALYZE_OBJECTS, t);
  if (anaVerbs.length && anaObj.length) {
    // 疑问前缀 + 分析动词 + 对象（如「能不能帮我看下这个 bug」）→ 实为 question
    if (QUESTION_MARKERS.test(t) && t.startsWith("能不能")) {
      signals.push("提问（疑问+分析）", ...anaVerbs.slice(0, 1), ...anaObj.slice(0, 1));
      return {
        action: "question",
        confidence: 70,
        signals,
        needsClarify: false,
        exclusions,
      };
    }
    signals.push("分析", ...anaVerbs.slice(0, 2), ...anaObj.slice(0, 2));
    const conf = Math.max(55, 85 - codeBlockPenalty);
    return {
      action: "analyze",
      confidence: conf,
      signals,
      needsClarify: conf < 70,
      exclusions,
    };
  }
  if (anaVerbs.length) {
    signals.push("分析（仅动词）", ...anaVerbs.slice(0, 2));
    const conf = Math.max(40, 65 - codeBlockPenalty);
    return {
      action: "analyze",
      confidence: conf,
      signals,
      needsClarify: conf < 70,
      clarifyHint: conf < 70 ? "分析哪个？项目/代码/架构/依赖？" : undefined,
      exclusions,
    };
  }

  // ⑨ question
  const qHit = hitAll(QUESTION_MARKERS, t);
  if (qHit.length) {
    signals.push("提问", ...qHit.slice(0, 2));
    const conf = 70;
    return {
      action: "question",
      confidence: conf,
      signals,
      needsClarify: false,
      exclusions,
    };
  }

  // ⑩ lookup
  const lHit = hitAll(LOOKUP_MARKERS, t);
  if (lHit.length) {
    signals.push("确认", ...lHit.slice(0, 2));
    const conf = 65;
    return {
      action: "lookup",
      confidence: conf,
      signals,
      needsClarify: true,
      clarifyHint: "确认什么？说全一点我好判断",
      exclusions,
    };
  }

  // ⑪ 兜底
  signals.push("无明显动作词");
  return {
    action: "chat",
    confidence: 55,
    signals,
    needsClarify: true,
    clarifyHint: "没看懂要做哪种事——写新东西 / 改现有的 / 构建 / 分析？",
    exclusions,
  };
}

/**
 * 给 routeSkill 前置用：判断「要不要在弹 Grill-Me 前先走一遍 P0」。
 * 返回 true = 该走 P0（非寒暄、非明确 build）；false = 直接进 analyzeIntent。
 */
export function shouldRunIntentClassifier(text: string): boolean {
  const t = String(text || "").trim();
  if (!t) return false;
  if (GREETING.test(t)) return false;
  if (BUILD_VERBS.test(t)) return false;
  return true;
}

/**
 * 把 P0 结果拼进日志行（供 UI 展示）。
 * 格式：`[P0] create(90) 创建 写+个+程序 | 信号：写,个,程序`
 */
export function intentLogLine(r: IntentClassifyResult): string {
  // 去重 + 丢掉空信号：同一句话多种规则会命中同一个词，重复显示没意义
  const seen = new Set<string>();
  const sig = r.signals
    .filter((s) => {
      const k = String(s || "").trim();
      if (!k || seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, 4)
    .join(",");
  return `[P0] ${r.action}(${r.confidence}) ${sig}${r.needsClarify ? " ⚠️需澄清" : ""}`;
}
