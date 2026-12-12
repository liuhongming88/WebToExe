/**
 * 统一意图分类（requirement 子模块，P2-10 第五步）：
 * 分析/聊天/创建/修改/构建 五态判定 + 纯聊天/纯闲聊拦截。
 * 纯函数 + 同步 + 确定性 + 可单测，零 store 依赖。
 *
 * 依赖：constants.ts（ANALYZE_INTENT_RE/CHAT_ONLY_MIN_CHARS/DELETE/MOVE_FILE_ACTION_RE）
 * + utils（stripTargetBlock / classifyIntent / BrainActionHint）。
 */
import {
  ANALYZE_INTENT_RE,
  CHAT_ONLY_MIN_CHARS,
  DELETE_FILE_ACTION_RE,
  MOVE_FILE_ACTION_RE,
} from "./constants";
import { stripTargetBlock } from "../../utils/targetBlock";
import { classifyIntent, type BrainActionHint } from "../../utils/intentClassifier";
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

// ---------- 纯聊天（CHAT_ONLY）判定：大段纯文本绝不触发工具链 ----------

/**
 * 命令式执行短语：「请/帮我 + 动词」。
 * 只收录明确的命令式搭配，避免技术文章里顺带出现的「生成」「执行」被误判成任务。
 */
const EXEC_PHRASE_RE =
  /(帮我|请|麻烦|给我|替我|我要|我想|需要你|现在|立刻|马上|直接)\s*(写|做|实现|开发|制作|构建|生成|创建|搭建|搭|搞|运行|执行|编译|打包|修复|修改|优化|重构|部署|安装|跑)/;

/** 「动词 + 交付物」：如「生成一个贪吃蛇游戏」「写个工具」 */
const EXEC_OBJECT_RE =
  /(写|做|实现|开发|制作|构建|生成|创建|搭建|运行|编译|打包|修复|修改|优化|重构|部署|安装)(一个|个|一下|下|一份|一套|整套|完整|新的)?\s*[A-Za-z0-9_\u4e00-\u9fa5]{0,12}(程序|软件|工具|游戏|脚本|页面|网站|应用|项目|exe|代码|功能|模块|界面|窗口|接口|api)/i;

/** 长文只在「开头窗口」里找执行信号（刘总实测：粘贴的技术讨论末尾出现「实现 XX 工具」被当成任务） */
const CHAT_ONLY_HEAD_CHARS = 400;

/** 「需要/想要 + 交付物」：用户写「我需要一个库存管理系统」这类需求不能当讨论放走 */
const NEED_DELIVERABLE_RE =
  /(需要|想要|希望|要求)[^。；\n]{0,24}(系统|软件|工具|游戏|脚本|页面|网站|应用|项目|exe|程序|模块|界面|接口|api)/i;

/**
 * 自指 / 元问题：「你能自己进化吗」「你有意识吗」「平台 Agent 是否真的理解我」。
 * 这类问题问的是平台自身的能力边界，没有任何代码交付物，绝不能送进工具流水线——
 * 实测「能否自己进化」被判成执行任务后，模型反复调工具思考了 18 轮、烧掉 15 万 token
 * （toolLoop 的 budget / no_progress 熔断是最后一道保险，这里做第一道）。
 */
const META_SELF_RE = new RegExp(
  [
    // ① 能力/可能性 + 自我相关名词：你能自己进化吗 / 平台是否具备自我意识 / AI 会不会取代人类
    "(你|您|平台|智能体|助手|agent|ai)[^。！？\\n]{0,10}(能否|能不能|会不会|是否可以|可否|是否|有没有可能)[^。！？\\n]{0,14}(进化|自我进化|自主进化|意识|人格|情感|情绪|生命|活着|觉醒|独立思考|像人|取代|替代|恐惧|感受|变聪明|自我学习)",
    // ② 直接断言式自指：你有意识吗 / 你有自己的情感吗 / 你有自由意志吗
    "(你|您)(真的|是不是|到底|究竟)?(有|拥有|具备)(自我)?(意识|情感|情绪|人格|生命|自由意志)",
    // ③ 简称式自指：你能自己进化吗 / 你会自我学习吗（限定「自己/自我/自主」紧贴动作，避开「能自动进化的游戏」）
    "(你|您|平台|智能体|助手|agent|ai)[^。！？\\n]{0,6}(自己|自我|自主)(进化|学习|思考|觉醒)",
  ].join("|"),
  "i",
);

/** 是否为「问平台自身」的元问题（纯对话，不进工具链） */
export function isMetaSelfQuestion(text: string): boolean {
  return META_SELF_RE.test(String(text || "").trim());
}

/**
 * 是否「纯聊天」意图（CHAT_ONLY）。
 *
 * 判定规则（刘总反馈：粘贴技术分析文本竟触发 [BUILD]）：
 * - 只拦大段纯文本（去空白后 > 100 字），短指令不受影响；
 * - 出现代码块 → 仍是执行任务；
 * - 执行信号只看**开头 400 字**：真正的需求/指令都写在开头，长文后半段出现的
 *   「实现 XX 工具」「改造校验逻辑」属于讨论正文，不能据此判成生成任务；
 * - 其余（技术说明、架构讨论、长段提问）判定为纯聊天：只回复对话，
 *   严禁进入 toolLoop、严禁写盘、严禁调用编译器。
 */
export function isChatOnlyIntent(text: string): boolean {
  const t = String(text || "").trim();
  if (!t) return false;
  // 铁律：输入包含本地代码/页面文件绝对路径 → 绝对不是纯聊天，直接放行
  if (LOCAL_SOURCE_FILE_RE.test(t)) return false;
  const chars = t.replace(/\s+/g, "").length;
  if (chars <= CHAT_ONLY_MIN_CHARS) return false;
  if (/```/.test(t)) return false;
  const head = t.slice(0, CHAT_ONLY_HEAD_CHARS);
  // 强代码信号（动词 + 交付物）一旦命中，绝不当成聊天放走：
  // 「用 HTML 写一个…大屏，直接给完整代码」这类长需求也必须在开头被认出来。
  if (CODE_REQUEST_RE.test(head)) return false;
  if (EXEC_PHRASE_RE.test(head) || EXEC_OBJECT_RE.test(head) || NEED_DELIVERABLE_RE.test(head))
    return false;
  return true;
}

/** 开发者终端统一意图：默认 CHAT，只有明确执行信号才允许进入写盘或构建链路。 */
export type UserIntent = "CHAT" | "ANALYZE" | "CREATE" | "MODIFY" | "BUILD";

const CREATE_PREFIX_RE =
  /^(帮我|请|麻烦|给我|替我|我要|我想|需要你|现在|立刻|马上|直接|先)?\s*(写|做|实现|开发|制作|生成|创建|搭建|搭|搞)(一个|个|一下|下|一份|一套|整套|完整|新的)?/i;
const CREATE_BUILD_OBJECT_RE =
  /^(帮我|请|麻烦|给我|替我|我要|我想|需要你)?\s*构建(一个|个|一份|一套|整套|完整|新的)/i;
/**
 * 写盘动作词：只要明确要求把内容落到文件，就是执行任务（CREATE），严禁判成 CHAT。
 * 覆盖「保存到 / 写到 / 生成文件 / 输出到 / 导出为 …」这类口语，后跟文件名或文件后缀都算。
 * 真机对抗测试曾暴露：危险写盘指令被 P0 判 chat 直接不执行，写盘意图必须优先于 chat 兜底。
 */
const WRITE_FILE_ACTION_RE =
  /(保存到|保存为|写到|写入|写盘|落盘|生成文件|输出到|存为|导出为|导出到|写出)[^\n]{0,80}(文件|文档|代码|脚本|页面|报告|\.html?|\.md|\.txt|\.json|\.csv|\.docx?|\.pdf|\.cpp|\.py|\.dat|\.bin|\.tmp|\.exe|\.lnk)/i;
const MODIFY_PREFIX_RE =
  /^(帮我|请|麻烦|给我|替我|我要|我想|需要你|现在|立刻|马上|直接|先)?\s*(再|继续|接着)?\s*(修复|修改|优化|重构|调整|新增|添加|完善|更新|改造|改一下|改下)/i;
const MODIFY_OBJECT_RE = /^(把|将).{0,40}(修复|修改|优化|重构|调整|新增|添加|完善|更新|改造|改成|改为)/i;
/**
 * 样式微调（用户口语最常见的改 UI 方式）：
 *   「给这个按钮加个圆角」「把标题字号调大一点」「配色换成深色」
 * 这类句子没有「修复/优化」这种大词，旧规则会整句判成 CHAT 而不干活
 * （intent-matrix 基线实测：expected MODIFY, got CHAT）。
 * 约束：必须同时出现「改动动词 + 样式属性」，单纯评论颜色好不好看不算。
 */
const UI_STYLE_TWEAK_RE =
  /((加|改成|改为|换成|换为|调成|调整|修改|去掉|去除|移除|删掉|放大|缩小|变)[^。！？\n]{0,10}(圆角|边框|阴影|配色|颜色|字号|字体|间距|边距|宽度|高度|图标|文案|标题|主题|深色|浅色|暗色|背景|布局|对齐|居中|透明))|((圆角|边框|阴影|配色|颜色|字号|字体|间距|边距|图标|文案|标题|主题|背景|布局|对齐|透明)[^。！？\n]{0,10}(调大|调小|改大|改小|加大|减小|换掉|去掉|换成|改成))/i;
const BUILD_PREFIX_RE =
  /^(帮我|请|麻烦|给我|替我|我要|我想|需要你|现在|立刻|马上|直接|先)?\s*(重新|再次|再|继续)?\s*(编译|构建|打包)(一下|下)?/i;
const BUILD_OBJECT_RE =
  /^(把|将)(当前|这个|已有|现有)?(项目|工程|代码|源码|程序|应用)?(重新|再次|再)?(编译|构建|打包)(一下|下)?/i;

/**
 * 本地文件绝对路径硬信号（Windows 风格）：
 * 匹配 D:\...\*.html / C:\path\to\main.cpp / E:/project/test.py 等。
 * 后缀覆盖所有常见代码/页面文件：html/htm/css/js/jsx/ts/tsx/vue/svelte/c/cpp/h/hpp/py/java/rs/go/json/yaml/yml/xml/txt
 * 路径允许含空格、中文（用 [^\/\\:\*\?\"<>\|\r\n]+ 匹配任意合法路径段）。
 * 命中此正则 = 100% 执行任务，绝对禁止判为 CHAT。
 */
export const LOCAL_SOURCE_FILE_RE =
  /[A-Za-z]:[\\\/](?:[^\/\\:\*\?"<>\|\r\n]+[\\\/])*[^\/\\:\*\?"<>\|\r\n]+\.(html?|css|jsx?|tsx?|vue|svelte|c|cpp|h|hpp|py|java|rs|go|json|ya?ml|xml|txt)/i;

/**
 * 强代码需求信号（修复「用 HTML 写一个…大屏」被判成纯聊天）。
 *
 * 中文需求常把技术名词放在动词前（「用 HTML 写一个…大屏，直接给完整代码」），
 * 句首前缀正则匹配不到任何构建动词，于是整条需求掉进 CHAT 只回话。
 * 这里改为「构建动词 + 20 字内出现交付物/技术名词」：既能抓住这类句式，
 * 又不会把技术讨论里孤立的「代码」「生成」当成任务（长文讨论另有 isChatOnlyIntent 拦截）。
 */
const CODE_REQUEST_RE =
  /(写|做|实现|开发|制作|生成|创建|搭建|输出|给我|提供|来|整|搞)[^。；\n]{0,20}(代码|源码|html|css|javascript|js|页面|网页|网站|官网|落地页|大屏|看板|图表|折线图|柱状图|可视化|组件|程序|脚本|工具|游戏|贪吃蛇|俄罗斯方块|扫雷|2048|迷宫|播放器|编辑器|浏览器|管理器|查看器|计算器|应用|app|api|界面|窗口|模块|控制台|hello\s*world)/i;

/** 写作类需求：是「写字」不是「写代码」，避免自我介绍 / 文案被送进构建流水线 */
const WRITING_ONLY_RE =
  /(自我介绍|个人简介|简历|求职信|作文|诗歌|故事|文案|朋友圈|邮件|周报|工作总结|起名|名字|祝福|标语|口号|广告词|发言稿|演讲稿)/i;
const CODE_DELIVERABLE_RE =
  /(程序|代码|脚本|网页|页面|网站|工具|系统|应用|插件|游戏|api|html|css|javascript|python|c\+\+|生成器|组件|界面|窗口|app)/i;

/** UI 增量修改：「给首页加一个搜索框」这类没有大词、但确实是改界面的需求 */
const UI_ADD_RE =
  /(给|在|往)[^。；\n]{0,12}(首页|页面|界面|窗口|项目|程序|表单|导航|菜单|列表|卡片)[^。；\n]{0,12}(加|添加|增加|新增|去掉|移除|删掉|改|换)|((加|添加|新增)(一个|个)?[^。；\n]{0,10}(框|按钮|菜单|页面|模块|功能|入口|图标|卡片|列表))/i;

/**
 * 统一意图分类（同步、确定性、可单测）：
 * 1. 创建 / 修改优先于构建，避免「写代码并编译」被截成只编译旧项目；
 * 2. 显式构建指令优先于长文本聊天判定；
 * 3. 分析优先于强代码信号：确保「分析一下这段代码」不会变成生成任务；
 * 4. 强代码信号（动词 + 交付物）一律 CREATE，绝不掉进纯聊天分支；
 * 5. 没有明确执行信号时一律 CHAT，绝不靠猜测触发工具链。
 *
 * #22 统一优先级表：真正的动作裁决交给 P0 `classifyIntent`（唯一事实源），
 * 本函数不再维护第二套优先级。只有两种情况下才回退下面的本地铁律：
 *   ① P0 不确定（confidence < 70）——「只打名词」「技术名词前置」等 P0 认不出的表述；
 *   ② P0 判 question / lookup——这类句子是否真的要干活，仍由强代码信号决定
 *      （例如「能不能做个计算器」是请求，不能只回话）。
 */
export function classifyUserIntent(
  text: string,
  /** 副脑结果（可选）：置信度 ≥70 时并入动作裁决，补规则拿不准的句子 */
  brain?: BrainActionHint | null,
): UserIntent {
  // 平台附加的「本次操作目标」只描述作用对象，不参与意图判定。
  // 否则其护栏文案「不要改动…当前构建项目」会被 BUILD 动词命中，误编译旧产物。
  const t = stripTargetBlock(String(text || "")).trim();
  if (!t) return "CHAT";
  // 铁律：本地代码/页面绝对路径仍是执行任务，绝不判 CHAT；
  // 但「把 D:\main.cpp 的循环改成 while」是修改，不能一刀切判成 BUILD。
  if (LOCAL_SOURCE_FILE_RE.test(t)) {
    if (
      MODIFY_PREFIX_RE.test(t) ||
      MODIFY_OBJECT_RE.test(t) ||
      UI_STYLE_TWEAK_RE.test(t) ||
      /(修复|修改|优化|重构|调整|新增|添加|完善|更新|改造|改成|改为)/.test(t)
    ) {
      return "MODIFY";
    }
    return "BUILD";
  }
  // 写盘动作词：明确要求落盘就是执行任务，优先于 P0 的 chat 兜底，严禁判 CHAT。
  if (WRITE_FILE_ACTION_RE.test(t)) return "CREATE";
  // 删除具体文件：执行任务（走 delete_entry → 隔离区），严禁判 CHAT。
  if (DELETE_FILE_ACTION_RE.test(t)) return "CREATE";
  // 移动/改名具体文件：执行任务（走 move_file / rename_file），严禁判 CHAT。
  if (MOVE_FILE_ACTION_RE.test(t)) return "CREATE";
  // 统一优先级表：P0 有把握时直接采用它的结论（两套规则从此同一口径）。
  // 副脑结果（若有）已在 classifyIntent 内并入动作裁决。
  const p0 = classifyIntent(t, brain);
  if (p0.confidence >= 70 && p0.action !== "question" && p0.action !== "lookup") {
    if (p0.action === "create") return "CREATE";
    if (p0.action === "modify") return "MODIFY";
    if (p0.action === "build") return "BUILD";
    if (p0.action === "analyze") return "ANALYZE";
    return "CHAT";
  }
  // 写作类需求（自我介绍/文案/简历）不是写代码；只有同时出现代码交付物才按 CREATE 处理。
  if (WRITING_ONLY_RE.test(t) && !CODE_DELIVERABLE_RE.test(t)) return "CHAT";
  if (CREATE_PREFIX_RE.test(t) || CREATE_BUILD_OBJECT_RE.test(t)) return "CREATE";
  if (
    MODIFY_PREFIX_RE.test(t) ||
    MODIFY_OBJECT_RE.test(t) ||
    UI_STYLE_TWEAK_RE.test(t) ||
    UI_ADD_RE.test(t)
  )
    return "MODIFY";
  if (BUILD_PREFIX_RE.test(t) || BUILD_OBJECT_RE.test(t)) return "BUILD";
  if (isAnalyzeIntent(t)) return "ANALYZE";
  if (CODE_REQUEST_RE.test(t)) return "CREATE";
  return "CHAT";
}

/**
 * 纯寒暄 / 致谢 / 身份询问：短句也应当只回话，不进开发流水线。
 * 放宽：只要句子**开头**是问候/身份问，后面可以跟逗号/顿号/空格 + 续句。
 * 排除：问候后面直接跟创建动词（「你好 世界」这种 Hello World 是真需求，不是闲聊）。
 */
const GREETING_RE =
  /^(你好|您好|hi|hello|在吗|在不在|谢谢|多谢|辛苦了|早上好|晚上好|你是谁|你能做什么|请问)/i;

/** 识别纯闲聊回合，三模式共用（总控 / agent 的唯一闲聊闸门）。
 *
 * 为什么不直接用 classifyUserIntent(text) === "CHAT"：
 *   专业 / 儿童模式的用户习惯只打一个名词（如「贪吃蛇」「数据大屏」）就要求出码，
 *   这类极短输入虽然被 P0 判成 chat(55)，但其实是「省略了动词」的创建请求，
 *   必须交给既有网页流水线，不能误伤成纯对话。
 *
 * 真正该拦截成对话的，只有这三类：
 *   ① 长段纯文本且「开头 400 字」没有任何执行信号（粘贴技术分析文本的典型场景）；
 *   ② 明确的寒暄 / 致谢 / 身份询问（允许后面跟逗号续句）；
 *   ③ P0 classifyIntent 判 action=chat 且 confidence ≥ 70（有明确闲聊信号，不会只是缺动词）。
 */
export function isPureChatTurn(
  text: string,
  /** 副脑结果（可选）：副脑判 chat 且置信度 ≥70 时，连"只打名词"也可以判闲聊 */
  brain?: BrainActionHint | null,
): boolean {
  const t = String(text || "").trim();
  if (!t) return false;
  // ① 问平台自身（能否进化 / 有没有意识）→ 纯对话，先于任何执行信号判定
  if (isMetaSelfQuestion(t)) return true;
  // ② 长文无执行信号 → 讨论/说明文本
  if (isChatOnlyIntent(t)) return true;
  // ② 先看 classifyUserIntent：不是 CHAT 就继续往下走（明确 CREATE/MODIFY/BUILD/ANALYZE 一律放行）
  const intent = classifyUserIntent(t, brain);
  if (intent !== "CHAT") return false;
  // ③ 问 P0：它的 greetings/chat 分支已经带了「问候后是否跟代码请求」的判断，
  //    所以直接信 P0 的结论——chat(confidence ≥ 70) 就是真闲聊。
  const p0 = classifyIntent(t, brain);
  if (p0.action === "chat" && p0.confidence >= 70) return true;
  // 兜底：classifyUserIntent = CHAT 但 P0 也拿不准（confidence < 70）→ 大概率是「只打名词」，放行流水线
  return false;
}
