// 意图理解增强（P0）：归一化 / 否定对比 / 指代消解 / 槽位补全 / 理解回显 / 意图 Agent。
//
// 这层只做「把用户原话整理成平台能执行的结构」，不发请求、不写盘：
//   - 规则先跑（零 token、可解释）；
//   - 副脑/网页 AI 的 JSON 只作为补充（见 INTENT_AGENT_SYSTEM）；
//   - 所有结论都带来源，缺什么就只问什么。

export type SlotId =
  | "content"
  | "deliverable"
  | "target"
  | "features"
  | "acceptance"
  | "excluded"
  | "datasource";

export interface IntentTaskDraft {
  id?: string;
  title: string;
  goal: string;
  action?: string;
  dependsOn?: string[];
  acceptance?: string[];
  inputs?: string[];
  outputs?: string[];
}

/** 意图 Agent 的结构化输出（模型/规则共用同一形状） */
export interface IntentAgentIR {
  action?: "create" | "modify" | "build" | "analyze" | "chat" | "question" | "lookup";
  goal?: string;
  language?: "cpp" | "html" | "python" | "";
  ui_type?: "console" | "gui" | "web" | "mobile" | "dashboard" | "";
  domain?: "game" | "tool" | "data" | "network" | "vision" | "audio" | "";
  features?: string[];
  constraints?: string[];
  non_goals?: string[];
  missing_slots?: SlotId[];
  confidence?: number;
  tasks?: IntentTaskDraft[];
}

export interface IntentEcho {
  /** 一句话回显：让用户确认「平台到底理解成了什么」 */
  summary: string;
  goal: string;
  language: string;
  uiType: string;
  deliverable: string;
  features: string[];
  constraints: string[];
  assumptions: string[];
  missing: SlotId[];
}

const ZERO_WIDTH_RE = /[\u200b-\u200f\ufeff]/g;

/** 文本归一化：全角空格、零宽字符、弯引号、多余空白；不改变语义。 */
export function normalizeIntentText(raw: string): string {
  return String(raw ?? "")
    .replace(ZERO_WIDTH_RE, "")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\u3000/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * 否定 / 对比归约：把「不是 A，要 B」「不要 A 要 B」「我说的是 B 不是 A」统一成 B。
 * 返回 excluded 供「禁止项」展示，绝不把被否定的 A 当成主角。
 */
export function resolveContrast(raw: string): { text: string; excluded: string[] } {
  const t = normalizeIntentText(raw);
  // 双重否定交给 resolveNegatedLanguage 处理（「不是不要网页」= 要网页），
  // 这里若当成「不是 A」会把真正的网页信号删掉。
  if (/不是不要|并非不要|不是不想要|不是不想|不是不能/.test(t)) {
    return { text: t, excluded: [] };
  }
  const excluded: string[] = [];

  // 不是 A，而是/是/要/改用 B
  const forward =
    /不是\s*([^，,。；;！？\n]{1,24}?)\s*[，,]\s*(?:而是|是|要的是|要|改用|换成|改成|改为)\s*([\s\S]+)$/.exec(t);
  if (forward) {
    excluded.push(forward[1].trim());
    return { text: forward[2].trim(), excluded };
  }

  // 不要 A，要/改用 B
  const negative =
    /(?:不要|别要|不用|不需要)\s*([^，,。；;！？\n]{1,24}?)\s*[，,]\s*(?:要|改用|换成|改成|改为|而是)\s*([\s\S]+)$/.exec(t);
  if (negative) {
    excluded.push(negative[1].trim());
    return { text: negative[2].trim(), excluded };
  }

  // 我说的是 B 不是 A（肯定在前）
  const trailing =
    /^(?:我说的是|我要的是|要的是)\s*([^，,。；;！？\n]{1,40}?)\s*[，,]?\s*不是\s*([^，,。；;！？\n]{1,24})/.exec(t);
  if (trailing) {
    excluded.push(trailing[2].trim());
    return { text: trailing[1].trim(), excluded };
  }

  // 双重否定 → 肯定
  const doubleNeg = t.replace(/不是不要|并非不要|不是不想要|不是不想|不是不能/g, "要");
  return { text: doubleNeg, excluded };
}

/**
 * 否定式交付物提及：「不是要网页 / 别做 H5 / 不要 exe」是在**排除**该形态，
 * 不能当成交付物信号。实测缺口：「不是要网页，我要能双击运行的 exe」
 * 语言判成 cpp/gui 了，但交付物仍被「网页」二字判成 web。
 * 做法：判定前把这些否定片段抹掉。纯正则、零依赖，供 intentContract 复用。
 */
const NEGATED_DELIVERABLE_RE =
  /(不(?:是|要|做|用|想|需要)|别|无需|不用|不需要)[^，,。；;！？\n]{0,6}(?:网页|网站|web\s*app|webapp|h5|html|前端|大屏|看板|仪表盘|驾驶舱|exe|可执行文件|控制台|console|pdf)/gi;

export function stripNegatedDeliverableHints(text: string): string {
  return String(text || "").replace(NEGATED_DELIVERABLE_RE, " ");
}

/**
 * 是否需要上一轮上下文：
 *   - 显式指代（刚才那个 / 上面说的 / 它 / 这个项目）；
 *   - 裸修改指令（「改成深色」「再大一点」）——没有对象，必须绑定上一轮产物。
 */
export function needsContext(raw: string): boolean {
  const t = normalizeIntentText(raw);
  if (!t) return false;
  const explicit =
    /(刚才那个|刚才的|刚刚那个|上面那个|上面说的|上面那|上一条|上次那个|它|它们|这个项目|那个项目|同样的改)/.test(t);
  if (explicit && t.length <= 48) return true;
  // 程度微调：「再大一点 / 小一点 / 深一点」——没有主语，必须绑定上一轮产物
  if (/^(再)?\s*(大|小|宽|高|长|短|多|少|深|浅|亮|暗)(一?点|一些|些)$/.test(t)) return true;
  // 外观微调：「换个颜色 / 改成深色主题」——同样只对上一轮产物有意义
  if (/^(换|改)(个|成|为|一下)?(颜色|配色|色调|主题|风格|字体|布局)/.test(t) && t.length <= 16) return true;
  return (
    /^(再|把|将)?\s*(改成|改为|换成|换为|调成|调大|调小|放大|缩小|加个|加一个|去掉|删除|修复|优化|重构)/.test(t) &&
    t.length <= 14
  );
}

/** 指代消解：把上一轮真实需求拼到本轮前面，让规则/副脑有「对象」可绑。 */
export function resolveAnaphora(raw: string, recent: string[] = []): string {
  const t = normalizeIntentText(raw);
  if (!needsContext(t)) return t;
  const last = [...recent].reverse().find((x) => x.trim() && x.trim() !== t);
  if (!last) return t;
  return `${last.trim()}；接着：${t}`;
}

/** 常见内容对象：命中即认为「做什么」已经说清，不再追问内容。 */
const CONTENT_OBJECT_RE =
  /(小游戏|游戏|贪吃蛇|打地鼠|俄罗斯方块|扫雷|2048|迷宫|计算器|编辑器|播放器|浏览器|管理器|查看器|爬虫|抓取|看板|大屏|仪表盘|可视化|网站|官网|页面|商城|博客|工具|程序|软件|应用|系统|脚本|插件|助手|机器人|转换器|生成器|识别|统计|记账|待办|聊天|地图|闹钟|倒计时|音乐|视频|图片|下载器|压缩|加密|二维码|密码|笔记|日历|邮件|签到|抽奖|投票|问卷|接口|api|后台|表单|登录|注册)/i;

/** 只说了交付形态 / 泛泛一句，没有任何内容对象。 */
const BARE_DELIVERY_RE =
  /^(帮我|请|麻烦|给我|我要|我想|需要你)?\s*(做|写|生成|创建|搭建|搞|整|来)(一个|个|一下|下)?\s*(网页|网站|web|h5|页面|游戏|工具|软件|程序|应用|app)?[。.!！]?$/i;

/** 明确点名功能词：有这些就不追问「要什么功能」。 */
const FEATURE_WORD_RE =
  /计分|得分|倒计时|计时|排行榜|排名|重开|重新开始|暂停|继续|存档|读档|撤销|导出|导入|搜索|筛选|排序|登录|注册|分页|上传|下载|分享|收藏|点赞|评论|提醒|通知|实时|自动保存/g;

export function isBareDeliveryRequest(raw: string): boolean {
  return BARE_DELIVERY_RE.test(normalizeIntentText(raw));
}

export function contentSlotFilled(raw: string): boolean {
  const t = normalizeIntentText(raw);
  if (!t) return false;
  return CONTENT_OBJECT_RE.test(t) || FEATURE_WORD_RE.test(t);
}

/** 功能点抽取：显式「功能/支持/要有」列表 + 常见功能词。 */
export function extractFeatures(raw: string): string[] {
  const t = normalizeIntentText(raw);
  const out: string[] = [];
  const m = /(?:功能|支持|要有|包括|包含|需要|要求)[:：]?\s*([^。；;\n]{2,80})/.exec(t);
  if (m) {
    for (const part of m[1].split(/[、,，和与]/)) {
      const v = part.trim();
      if (v.length >= 1 && v.length <= 24) out.push(v);
    }
  }
  for (const hit of t.match(FEATURE_WORD_RE) ?? []) {
    if (!out.some((x) => x.includes(hit))) out.push(hit);
  }
  return [...new Set(out)].slice(0, 6);
}

/** 约束抽取：离线 / 单文件 / 双击运行 / 深色… 只抽用户明说的。 */
export function extractConstraints(raw: string): string[] {
  const t = normalizeIntentText(raw);
  const words = [
    "离线",
    "不联网",
    "单文件",
    "免安装",
    "绿色版",
    "双击运行",
    "跨平台",
    "深色",
    "浅色",
    "暗色",
    "响应式",
    "无依赖",
  ];
  return words.filter((w) => t.includes(w));
}

/**
 * 缺口判定：只返回真正缺的槽位。
 * content（做什么）优先于 deliverable（做成什么形态）。
 */
export function missingSlots(input: {
  text: string;
  action?: string;
  language?: string;
  uiType?: string;
  features?: string[];
}): SlotId[] {
  const t = normalizeIntentText(input.text);
  const out: SlotId[] = [];
  if (isBareDeliveryRequest(t) || !contentSlotFilled(t)) out.push("content");
  if (!input.language && !input.uiType) out.push("deliverable");
  if (
    input.action === "create" &&
    contentSlotFilled(t) &&
    !(input.features?.length) &&
    /^(帮我|请|麻烦)?\s*(做|写|生成|创建|搭建|搞|整|来)(一个|个)?\s*(工具|程序|软件|应用|页面|网页|系统)[。.!！]?$/.test(t)
  ) {
    out.push("features");
  }
  // 批次 2 · 补三槽（返工真凶）：只在需求本身已模糊（content/deliverable 缺）时才连带标缺，
  // 明确需求不追问，避免问烦用户（符合「明确需求 0 弹窗」验收）。
  const fuzzy = out.includes("content") || out.includes("deliverable");
  // acceptance：模糊需求且完全没说验收标准（能跑/必须/至少/正确/一次通过/测试）。
  if (
    fuzzy &&
    !/(验收|标准|必须|至少|要能|能跑|正确|一次|通过|测试|达标|合格)/.test(t)
  ) {
    out.push("acceptance");
  }
  // excluded：模糊需求且完全没有否定/禁区表达（不要/别/不用/禁止）。
  if (fuzzy && !/(不要|别要|不用|不需要|禁止|不能|不允许|排除)/.test(t)) {
    out.push("excluded");
  }
  // datasource：提到数据但没说来源（文件/csv/json/数据库/api/http/表格/导入读取）。
  // 独立于 fuzzy：明确的数据类需求也可能缺数据源。
  if (
    /(数据|导入|读取|解析|爬取|抓取|报表|统计|图表)/.test(t) &&
    !/(文件|txt|csv|json|excel|数据库|api|http|url|表格|剪贴板|内存)/i.test(t)
  ) {
    out.push("datasource");
  }
  return out;
}

export function clarifyQuestion(slot: SlotId): string {
  switch (slot) {
    case "content":
      return "还差最关键的一项：具体做什么内容？给谁用？（例如：打地鼠小游戏 / 记账工具 / 数据看板）";
    case "deliverable":
      return "做成什么形态？双击运行的 exe，还是浏览器打开的网页？";
    case "target":
      return "改哪个项目或文件？可以说目录名，或用左侧「切换项目」选一个。";
    case "features":
      return "必须有哪 2–3 个功能？说清楚我才好验收。";
    case "acceptance":
      return "怎么算「做对了」？说一句验收标准（例如：能算四则运算、一次编译通过）。";
    case "excluded":
      return "有没有明确不要的？说一句「不要 X」即可，没有就跳过。";
    case "datasource":
      return "数据从哪来？给个文件 / 表格 / 接口地址，或说明是手动输入。";
  }
}

export interface SlotOption {
  label: string;
  value: string;
  desc: string;
}

/** 缺口对应的快捷选项；content 用内容示例，deliverable 用交付形态。 */
export function slotOptions(slot: SlotId): SlotOption[] {
  if (slot === "content") {
    return [
      { label: "小游戏", value: "一个能玩的小游戏，例如打地鼠或贪吃蛇", desc: "计分 / 倒计时 / 重开" },
      { label: "实用工具", value: "一个能直接用的实用工具", desc: "计算器 / 转换器 / 记账" },
      { label: "数据看板", value: "一个数据看板，含图表与统计", desc: "可视化 / 筛选 / 汇总" },
      { label: "网页页面", value: "一个网页页面", desc: "展示 / 表单 / 官网" },
    ];
  }
  if (slot === "deliverable") {
    return [
      { label: "控制台 C++", value: "用 C++ 写个控制台程序", desc: "黑框命令行 · 算法 / 工具" },
      { label: "桌面窗口 GUI", value: "用 C++ 写个桌面窗口程序", desc: "窗口 / 按钮 / 表单" },
      { label: "网页大屏", value: "用 HTML 写个网页大屏", desc: "H5 · 小游戏 · 看板" },
      { label: "安卓 APK", value: "用 HTML 写个安卓 App", desc: "移动端 · WebView" },
    ];
  }
  if (slot === "acceptance") {
    return [
      { label: "能跑就行", value: "能正常运行、无明显崩溃即可", desc: "最宽松验收" },
      { label: "一次编译通过", value: "必须一次编译通过、无报错", desc: "编译零错误" },
      { label: "核心功能正确", value: "核心功能结果正确（如计算结果无误）", desc: "功能级验收" },
      { label: "界面整齐可用", value: "界面布局整齐、交互可用", desc: "视觉 + 交互" },
    ];
  }
  if (slot === "excluded") {
    return [
      { label: "无禁区", value: "没有明确不要的", desc: "跳过此项" },
      { label: "不要联网", value: "不要联网、离线运行", desc: "离线约束" },
      { label: "不要第三方库", value: "不要第三方库 / 纯原生", desc: "零依赖" },
      { label: "不要复杂界面", value: "不要复杂界面，越简单越好", desc: "极简" },
    ];
  }
  if (slot === "datasource") {
    return [
      { label: "手动输入", value: "数据由用户手动输入", desc: "无外部数据" },
      { label: "本地文件", value: "从本地文件读取（csv / txt / json）", desc: "文件读取" },
      { label: "接口数据", value: "从 HTTP 接口获取", desc: "API 调用" },
      { label: "内置示例数据", value: "内置示例数据即可", desc: "演示用途" },
    ];
  }
  return [];
}

const DELIVERABLE_LABEL: Record<string, string> = {
  "cpp:console": "C++ 控制台程序",
  "cpp:gui": "C++ 桌面窗口程序",
  "cpp:": "C++ 原生程序",
  "html:web": "网页（H5）",
  "html:dashboard": "网页数据大屏",
  "html:mobile": "安卓 App",
  "html:": "网页（H5）",
  "python:": "Python 脚本",
  "python:console": "Python 控制台脚本",
};

/** 生成「我理解你要…」回显：这是平台对用户说的第一句人话。 */
export function buildIntentEcho(input: {
  text: string;
  originalText?: string;
  language?: string;
  uiType?: string;
  action?: string;
  agent?: IntentAgentIR | null;
  hasProject?: boolean;
}): IntentEcho {
  const t = normalizeIntentText(input.originalText ?? input.text);
  const effective = normalizeIntentText(input.text);
  const agent = input.agent ?? null;
  const language = agent?.language || input.language || "";
  const uiType = agent?.ui_type || input.uiType || "";
  const features = agent?.features?.length ? agent.features : extractFeatures(effective);
  const constraints = agent?.constraints?.length ? agent.constraints : extractConstraints(effective);
  const goal = (agent?.goal || t).slice(0, 80);
  const deliverable = DELIVERABLE_LABEL[`${language}:${uiType}`] || DELIVERABLE_LABEL[`${language}:`] || "";
  const assumptions: string[] = [];
  if (language === "cpp" && !/c\+\+|cpp|控制台|黑框|exe|桌面/i.test(t)) {
    assumptions.push("按 C++ 原生程序处理");
  }
  if (uiType === "web" && !/网页|h5|前端|看板|大屏|小游戏/i.test(t)) {
    assumptions.push("按网页 H5 交付");
  }
  const missing = missingSlots({
    text: effective,
    action: agent?.action || input.action,
    language,
    uiType,
    features,
  });
  const summary = [
    goal,
    deliverable ? `交付：${deliverable}` : "",
    features.length ? `功能：${features.slice(0, 4).join("、")}` : "",
  ]
    .filter(Boolean)
    .join("｜");
  return { summary, goal, language, uiType, deliverable, features, constraints, assumptions, missing };
}

// ============================================================================
// 多轮会话槽位表（P0-8）
// 「再大一点 / 换个颜色 / 加个计分」这类轮次自身不含主语，只靠「拼上一句话」
// 会越拼越长，语言 / 形态也容易被重新猜错。这里显式维护一份跨轮已确认的槽位：
// 每轮只更新被明确改变的槽位，其余保持不变，供副脑/规则绑定对象。
// ============================================================================

export interface IntentSlotState {
  /** 累积目标（上几轮的需求原话，限长） */
  goal: string;
  /** 已确认语言（"" = 未定） */
  language: string;
  /** 已确认交付形态（console / gui / web / mobile / dashboard / ""） */
  uiType: string;
  /** 已确认功能点（保序去重） */
  features: string[];
  /** 已确认约束（离线 / 深色 / 单文件…） */
  constraints: string[];
  /** 所属项目根：切项目自动重置，绝不把 A 项目的槽位带到 B 项目 */
  project: string;
  updatedAt: number;
}

export function emptyIntentSlots(project = ""): IntentSlotState {
  return { goal: "", language: "", uiType: "", features: [], constraints: [], project, updatedAt: 0 };
}

function uniqStrings(list: string[], max: number): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const v = String(raw ?? "").trim();
    if (!v) continue;
    if (out.some((x) => x === v)) continue;
    out.push(v);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * 合并一轮结果进槽位表（纯函数）：
 *   - 全新创建 / 切项目 / 不是指代或裸修改 → 从空表起步（不把旧任务当对象）；
 *   - 跟进轮（再大一点 / 换成深色）→ 沿用旧槽位，只覆盖本轮明确给出的字段；
 *   - features / constraints 走并集，后续轮次可以持续加功能而不丢前面的。
 */
export function mergeIntentSlots(
  prev: IntentSlotState | null | undefined,
  turn: {
    text: string;
    action?: string;
    language?: string;
    uiType?: string;
    features?: string[];
    constraints?: string[];
    project?: string;
    /** 是否跟进轮（「再大一点 / 换成深色」）；缺省按文本自动判断 */
    followUp?: boolean;
  },
): IntentSlotState {
  const project = String(turn.project ?? prev?.project ?? "");
  const text = normalizeIntentText(turn.text);
  const followUp = turn.followUp ?? needsContext(text);
  const fresh = !prev || prev.project !== project || turn.action === "create" || !followUp;
  const base: IntentSlotState = fresh || !prev ? emptyIntentSlots(project) : prev;
  const goal = fresh ? text.slice(0, 120) : `${base.goal}；接着：${text}`.slice(0, 200);
  return {
    goal,
    language: turn.language || base.language,
    uiType: turn.uiType || base.uiType,
    features: uniqStrings([...base.features, ...(turn.features ?? [])], 8),
    constraints: uniqStrings([...base.constraints, ...(turn.constraints ?? [])], 8),
    project,
    updatedAt: Date.now(),
  };
}

/** 槽位表 → 注入副脑的上下文片段；无有效槽位返回空串（不占 token）。 */
export function slotsToContext(s: IntentSlotState | null | undefined): string {
  if (!s || (!s.goal && !s.language && !s.uiType)) return "";
  const parts = [
    s.language ? `语言=${s.language}` : "",
    s.uiType ? `形态=${s.uiType}` : "",
    s.features.length ? `功能=${s.features.join("、")}` : "",
    s.constraints.length ? `约束=${s.constraints.join("、")}` : "",
    s.goal ? `目标=${s.goal.slice(0, 120)}` : "",
  ].filter(Boolean);
  return `【多轮槽位表（已确认，除非本轮明确改口否则保持不变）】${parts.join("；")}`;
}

/**
 * 槽位表 → 增量修改指令块（P1-3）：
 * 「再大一点 / 换个颜色 / 加个计分」这类跟进轮，已经在改上一版产物，
 * 必须走 apply_patch 定点改，而不是 write_file 重写整份（重写会丢用户改过的代码）。
 * 无有效槽位（首轮 / 新项目）返回空串，保证老流程 prompt 不变。
 */
export function buildIncrementalEditBlock(s: IntentSlotState | null | undefined): string {
  if (!s || (!s.goal && !s.language && !s.uiType && !s.features.length && !s.constraints.length)) {
    return "";
  }
  const parts = [
    s.language ? `语言=${s.language}` : "",
    s.uiType ? `形态=${s.uiType}` : "",
    s.features.length ? `既有功能=${s.features.join("、")}` : "",
    s.constraints.length ? `既有约束=${s.constraints.join("、")}` : "",
  ].filter(Boolean);
  return [
    "【增量修改（本轮铁律）】这是对上一版产物的微调，不是新项目：",
    "① 先用 list_dir / read_file 读现状，再用 apply_patch 定点修改；禁止用 write_file 重写整份文件；",
    "② 只改与本次要求相关的片段，其余代码 / 样式 / 交互原样保留（用户可能已手改过）；",
    `③ 已确认上下文：${parts.join("；") || "沿用上一版"}；`,
    "④ 缺少必要信息（改哪个控件 / 改成什么值）时，先用 ask_user 问一句，不要猜。",
  ].join("\n");
}

// ============================================================================
// 平台意图 Agent（把「理解人话」这套能力固化成可复用的 Agent 提示词）
// ============================================================================

export const INTENT_AGENT_SYSTEM = [
  "你是 WebToExeLhm 平台的意图理解 Agent，把用户口语整理成可执行结构。",
  "只输出一行 JSON，不要解释，不要 markdown 代码围栏。",
  '字段：{"action":"create|modify|build|analyze|chat","goal":"一句话说清做什么","deliverable":"exe|console|web|dashboard|game|script|doc","language":"cpp|html|python|","ui_type":"console|gui|web|mobile|dashboard|","domain":"game|tool|data|network|vision|audio|","features":[],"constraints":[],"non_goals":[],"missing_slots":["content|deliverable|target|features|acceptance|excluded|datasource"],"confidence":0-100,"tasks":[{"id":"T1","title":"独立任务名","goal":"可验收目标","action":"动作","dependsOn":[],"acceptance":[],"inputs":[],"outputs":[]}]}',
  "规则：用户点名语言优先；否定/对比句以肯定子句为准（不是网页，要 exe → exe）；只给名词按创建处理；缺内容就写进 missing_slots，绝不编造功能。",
  "tasks 只用于真实多步骤任务：最多 8 个相互独立、各自可验收的任务，dependsOn 只填直接前置任务 id；普通单步任务必须输出空数组，禁止为凑步骤拆分。",
].join("\n");

export function buildIntentAgentPrompt(text: string, context?: string): string {
  const ctx = normalizeIntentText(context ?? "");
  return [
    INTENT_AGENT_SYSTEM,
    ctx ? `上文（只用于消解指代，不要把上文当成本次目标）：${ctx.slice(-300)}` : "",
    `用户需求：${normalizeIntentText(text)}`,
  ]
    .filter(Boolean)
    .join("\n");
}

const LANG_SET = new Set(["cpp", "html", "python", ""]);
const UI_SET = new Set(["console", "gui", "web", "mobile", "dashboard", ""]);
const DOMAIN_SET = new Set(["game", "tool", "data", "network", "vision", "audio", ""]);
const SLOT_SET = new Set<SlotId>([
  "content",
  "deliverable",
  "target",
  "features",
  "acceptance",
  "excluded",
  "datasource",
]);

function strArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => String(x ?? "").trim())
    .filter((x) => x.length > 0 && x.length <= 40)
    .slice(0, 8);
}

function taskStrings(v: unknown, maxLength: number): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => String(x ?? "").trim())
    .filter(Boolean)
    .map((x) => x.slice(0, maxLength))
    .slice(0, 8);
}

function taskDrafts(v: unknown): IntentTaskDraft[] {
  if (!Array.isArray(v)) return [];
  const out: IntentTaskDraft[] = [];
  const seen = new Set<string>();
  for (const value of v.slice(0, 8)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const raw = value as Record<string, unknown>;
    const title = String(raw.title ?? "").trim().slice(0, 80);
    const goal = String(raw.goal ?? "").trim().slice(0, 240);
    if (!title || !goal) continue;
    const fingerprint = `${title}\n${goal}`;
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    const id = String(raw.id ?? "").trim().slice(0, 64);
    const action = String(raw.action ?? "").trim().slice(0, 40);
    out.push({
      id: id || undefined,
      title,
      goal,
      action: action || undefined,
      dependsOn: taskStrings(raw.dependsOn ?? raw.depends_on, 64),
      acceptance: taskStrings(raw.acceptance, 240),
      inputs: taskStrings(raw.inputs, 120),
      outputs: taskStrings(raw.outputs, 120),
    });
  }
  // 多任务协议不接受退化的单任务列表；普通单步请求仍走原有 goal/action。
  return out.length >= 2 ? out : [];
}

/**
 * 修复被截断的意图 JSON（免费模型流式输出常见 `EOF parsing string`）。
 * 策略：截取第一个 `{` 之后的内容，逐字符扫描括号/引号状态，
 * 补齐未闭合的字符串与数组/对象，返回可解析的最小完整前缀。
 * 残缺尾部的字段直接丢弃，绝不猜测内容——宁可少一个字段，不可编造。
 */
export function repairTruncatedJson(raw: string): string | null {
  const text = String(raw ?? "");
  const start = text.indexOf("{");
  if (start < 0) return null;
  const body = text.slice(start);

  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  let stringStart = -1;
  let stringContext: "object-value" | "array-item" | "unknown" = "unknown";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
        stringStart = -1;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      stringStart = i;
      // 用字符串前的上下文判定它是对象值还是数组元素：
      // 前面紧邻 `:` → 对象字段值；前面紧邻 `[` 或 `,` 且栈顶是 `]` → 数组元素。
      const before = body.slice(0, i);
      stringContext =
        /:\s*$/.test(before)
          ? "object-value"
          : stack.length && stack[stack.length - 1] === "]" && /[\[,]\s*$/.test(before)
            ? "array-item"
            : "unknown";
    } else if (ch === "{" || ch === "[") {
      stack.push(ch === "{" ? "}" : "]");
    } else if (ch === "}" || ch === "]") {
      if (stack.length && stack[stack.length - 1] === ch) stack.pop();
      // 遇到多余的闭合括号就到此为止（后面是解释文字）
      else break;
    }
  }

  let candidate = body;
  if (inString && stringStart >= 0) {
    // 字符串在 EOF 处被截断。区分两种情况：
    // - 数组元素残片（如「重」本应是「重开」）：补引号会编造内容 → 丢弃该元素；
    // - 对象字段值（如 goal）：残缺文本本身是可保留的部分事实 → 补引号保留。
    if (stringContext === "array-item") {
      const before = body.slice(0, stringStart);
      const commaMatch = /,\s*$/.exec(before);
      candidate = commaMatch ? before.slice(0, commaMatch.index) : before;
    } else {
      candidate += '"';
    }
  }
  // 回退掉未闭合数组/对象末尾可能残留的逗号，避免 `,}` 非法 JSON
  while (/,\s*$/.test(candidate)) candidate = candidate.replace(/,\s*$/, "");
  for (let i = stack.length - 1; i >= 0; i--) candidate += stack[i];

  try {
    JSON.parse(candidate);
    return candidate;
  } catch {
    return null;
  }
}

/** 解析意图 Agent 的 JSON：容忍围栏/前后解释；非法语言或结构直接返回 null。 */
export function parseIntentAgentReply(raw: string): IntentAgentIR | null {
  const m = /\{[\s\S]*\}/.exec(String(raw ?? ""));
  // 完整 JSON 优先；被截断时尝试修复补齐，避免整条语义链因流式截断降级到关键词。
  const jsonText = m ? m[0] : repairTruncatedJson(raw);
  if (!jsonText) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(jsonText) as Record<string, unknown>;
  } catch {
    return null;
  }
  const language = String(obj.language ?? "").trim();
  if (!LANG_SET.has(language)) return null;
  const ui = String(obj.ui_type ?? "").trim();
  const domain = String(obj.domain ?? "").trim();
  const actionRaw = String(obj.action ?? "").trim();
  const action = ["create", "modify", "build", "analyze", "chat", "question", "lookup"].includes(actionRaw)
    ? (actionRaw as IntentAgentIR["action"])
    : undefined;
  const confidence =
    typeof obj.confidence === "number" && Number.isFinite(obj.confidence)
      ? Math.max(0, Math.min(100, Math.round(obj.confidence)))
      : 76;
  return {
    action,
    goal: String(obj.goal ?? "").trim().slice(0, 120) || undefined,
    language: language as IntentAgentIR["language"],
    ui_type: (UI_SET.has(ui) ? ui : "") as IntentAgentIR["ui_type"],
    domain: (DOMAIN_SET.has(domain) ? domain : "") as IntentAgentIR["domain"],
    features: strArray(obj.features),
    constraints: strArray(obj.constraints),
    non_goals: strArray(obj.non_goals),
    missing_slots: Array.isArray(obj.missing_slots)
      ? (obj.missing_slots.map((x) => String(x)).filter((x) => SLOT_SET.has(x as SlotId)) as SlotId[])
      : [],
    confidence,
    tasks: taskDrafts(obj.tasks),
  };
}
