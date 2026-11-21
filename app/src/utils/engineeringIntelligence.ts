// 工程智能层（平台内置）
//
// 把开源社区高下载量的 Agent Skill 蒸馏成平台可执行的硬规范，避免照搬全文拖慢起笔：
//   ① Karpathy Guidelines —— 先澄清需求与验收标准，让改动有边界；
//   ② Ponytail            —— 复用现有代码，用更少改动完成需求；
//   ③ Graphify            —— 项目结构/依赖关系必须走真实代码图谱，不凭文件名臆测；
//   ④ Archify             —— 把想法/代码库转成可交互图解页面（仅 HTML 解释类任务）。
//
// 与 UI 设计智能层（designIntelligence.ts）分工：
//   - 本层管「工程纪律」：做什么、改哪里、怎么验收；
//   - 设计层管「界面质量」：好不好看、可不可用。
//
// 注入原则：代码生成主流程常驻（短小、非冗余）；Archify / Graphify 按需求特征按需追加。

export type EngineeringLanguage = "html" | "cpp" | "python";

export interface EngineeringIntelOptions {
  language?: EngineeringLanguage;
  /** 当前技能名（用于判断是否解释类/图表类技能） */
  skill?: string;
  /** 用户原始需求 */
  requirement?: string;
  /**
   * 是否交互通道（用户能在同一对话里继续回答）。
   * true：关键信息缺失时应先反问；false（开发者流水线一次性出码）：反问会卡死流水线，只能写明假设。
   */
  interactive?: boolean;
}

/** 图解/架构解释意图：命中且是 HTML 产物时追加 Archify 规范 */
const ARCHIFY_RE =
  /架构图|流程图|时序图|关系图|依赖图|调用图|原理图|图解|可视化解释|交互式图|解释.*(架构|结构|原理|流程)|讲清.*(架构|流程)|diagram|architecture\s*(map|diagram)|flow\s*chart|explain.*(architecture|flow)/i;

/** 项目图谱意图：命中时要求走 CodeGraph / Graphify MCP，而不是猜 */
const GRAPHIFY_RE =
  /codegraph|graphify|代码图谱|知识图谱|调用关系|依赖关系|关系网|核心依赖|项目结构|项目里.*(依赖|箭|关系)|分析.*(依赖|结构)/i;

/** Karpathy Guidelines：需求澄清与边界（蒸馏版）
 *  第 1 条按通道分裂：交互通道允许也要求反问；一次性出码通道禁止反问（反问=流水线空转）。 */
function karpathyRules(interactive: boolean): string {
  const first = interactive
    ? "1. 开工前用一句话复述需求，并列出「本次要做什么 / 明确不做什么」；需求缺关键信息（交付形态 / 技术栈 / 数据来源 / 验收标准）且写错代价高时，先反问（见下方 Grill 铁律），问清再动手。"
    : "1. 开工前用一句话复述需求，并列出「本次要做什么 / 明确不做什么」；需求含糊时先按最合理假设推进，但必须在开头一行写明假设（本通道一次性出码，禁止反问）。";
  return [
    "【一、Karpathy Guidelines：先想清楚，再动手】",
    first,
    "2. 先定验收标准：主流程 1 条、边界情况 2–3 条（空输入 / 异常 / 重复操作）。写代码时始终对照验收标准。",
    "3. 用最小实现满足验收标准：禁止为「以后可能要」提前抽象、加配置项或引入新依赖。",
    "4. 不确定的 API / 库行为不要编造；改用标准库或明确降级方案，并在交付说明里标注。",
    "5. 交付前自查：逐条对照验收标准，确认没有遗漏、没有顺手改动无关代码。",
  ].join("\n");
}

/** Grill-Me 澄清铁律（仅交互通道注入）：把「问清楚」变成可执行的硬约束，避免问成审问，
 *  也避免像以前那样不问就瞎写然后编译报错来回打转。 */
const GRILL_RULES = [
  "【一·五、Grill-Me 澄清铁律（交互通道）】",
  "1. 只问「不问就会写错」的四件事：交付形态（控制台 / 桌面 UI / 网页）、技术栈与版本、数据从哪来、验收怎么算过。其余细节一律按最合理默认处理，不要问。",
  "2. 一次最多 2 问，每问给 2–3 个候选并标出你的推荐；禁止开放式「你想要什么」，禁止把 10 个问题一次甩给用户。",
  "3. 能从需求原文、项目记忆、上一次对话推断出来的，不许再问；能默认的写「按 X 默认，需要改就说」。",
  "4. 问完必须停住等回答，不要边问边先写半成品代码（半成品会让用户以为已经开工）。",
  "5. 用户说「别问了直接做」→ 立即开工，把假设写在第一句，别再追问。",
].join("\n");

/** Ponytail：复用优先、最小改动（蒸馏版） */
const PONYTAIL_RULES = [
  "【二、Ponytail：能复用就不新写，能改一行就不重写】",
  "1. 修改既有项目时，先找现有函数 / 组件 / 样式变量；能扩展就扩展，禁止平行造一套。",
  "2. 遵循项目现有目录、命名、错误处理与日志风格；新代码看起来要像原项目的一部分。",
  "3. 保持现有公开接口与行为不变；确需变更时，先说明影响面与迁移方式。",
  "4. 不把重命名、格式化、无关重构混进本次需求；diff 只包含达成目标所需的改动。",
  "5. 确实需要重写时，先说明现有实现为什么无法复用，再给出替换范围。",
].join("\n");

/** Graphify：真实代码图谱优先（蒸馏版） */
const GRAPHIFY_RULES = [
  "【三、Graphify：关系要查真图，不要靠猜】",
  "- 涉及项目结构 / 调用关系 / 依赖分析时，优先调用平台已接入的 CodeGraph / Graphify MCP 获取真实节点与边。",
  "- MCP 不可用时才退化为「读关键文件 + 显式标注推断」，并在结论里区分「已验证」与「推测」。",
  "- 输出关系时给出文件路径 / 函数名作为证据，禁止只给一张没有出处的概念图。",
].join("\n");

/** Archify：交互图解页面（蒸馏版） */
const ARCHIFY_RULES = [
  "【四、Archify：把想法/代码库变成可交互图解】",
  "1. 产物是单文件 index.html：左侧画布用 SVG/Canvas 画节点与连线，右侧详情面板展示选中节点的说明。",
  "2. 节点必须有清晰标题 + 一行职责；连线标注关系（调用 / 依赖 / 数据流）；方向用箭头表达。",
  "3. 交互齐备：点击节点高亮并联动详情、支持拖拽画布/缩放、支持图例、支持键盘 Tab 切换节点。",
  "4. 完全离线：不引 CDN、不引图表库；布局用简单分层/网格算法即可，禁止为了炫技引入复杂依赖。",
  "5. 信息真实：节点来自需求/代码中的真实模块，不编造不存在的服务；推测的关系用虚线并标注「推测」。",
].join("\n");

/** 是否需要追加 Archify 规范 */
export function shouldApplyArchify(opts: EngineeringIntelOptions = {}): boolean {
  if (opts.language !== "html") return false;
  const text = (opts.requirement ?? "").trim();
  if (!text) return false;
  return ARCHIFY_RE.test(text);
}

/** 是否需要追加 Graphify 规范 */
export function shouldApplyGraphify(opts: EngineeringIntelOptions = {}): boolean {
  const text = (opts.requirement ?? "").trim();
  return !!text && GRAPHIFY_RE.test(text);
}

/**
 * 生成注入 System Prompt 的工程智能块。
 * 常驻 Karpathy + Ponytail；Graphify / Archify 仅在需求命中时追加，避免浪费 token。
 */
export function engineeringIntelligenceBlock(opts: EngineeringIntelOptions = {}): string {
  const interactive = opts.interactive === true;
  return [
    "【工程智能层 · Karpathy Guidelines + Ponytail（平台内置）】",
    karpathyRules(interactive),
    interactive ? GRILL_RULES : "",
    "",
    PONYTAIL_RULES,
    shouldApplyGraphify(opts) ? `\n${GRAPHIFY_RULES}` : "",
    shouldApplyArchify(opts) ? `\n${ARCHIFY_RULES}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

// ---------- 第 4 条 · 意图 → MCP 动态挂载 ----------
//
// 与 capabilityGap（撞墙后被动找工具）互补：这里是**开局主动**识别需求，把对应的
// on-demand 工具自动 load_tool 展开（并入 disclosed），并提示用户授权流。
// 覆盖「代码图谱 / PDF 处理」等高级需求——命中即模型开局就能直接调 dsh_market_search /
// invoke_plugin，不必先多花一轮 load_tool，也不用等工具失败后才靠 gap 兜底。
// 注意：代码图谱本身由 orchestrator 的 runMcpIntent 车道（平台自装自跑内置 MCP 预设）接管，
// 本映射只负责「社区 MCP 技能」路径（PDF / 表格 / 浏览器自动化 / 抓取等）。

/** 社区 MCP 技能意图表：命中即自动展开对应 on-demand 工具（label 用于授权提示文案） */
export interface McpMountIntent {
  re: RegExp;
  tools: string[];
  label: string;
}

export const MCP_MOUNT_INTENTS: McpMountIntent[] = [
  {
    re: /pdf|\.pdf\b|解析\s*pdf|提取\s*pdf|pdf\s*(处理|阅读|转换|合并|拆分|加水印|去水印|编辑)|阅读\s*pdf|pdf\s*内容/i,
    tools: ["dsh_market_search", "invoke_plugin"],
    label: "PDF 处理",
  },
  {
    re: /xlsx|xls\b|电子表格|读\s*excel|excel\s*(处理|读|数据)|数据透视|csv\s*(处理|读|转)/i,
    tools: ["dsh_market_search", "invoke_plugin"],
    label: "表格处理",
  },
  {
    re: /网页抓取|抓取.*页面|批量抓|爬取|爬虫|浏览器自动化|自动化.*浏览器|html.*抓|无头浏览/i,
    tools: ["force_extract_web", "dsh_market_search", "invoke_plugin"],
    label: "浏览器自动化 / 抓取",
  },
];

/**
 * 意图 → 自动挂载的 on-demand 工具。
 * 返回命中的第一组（工具名 + 标签）；未命中返回空数组，不展开任何额外工具。
 */
export function mcpMountForIntent(requirement?: string): { tools: string[]; label: string } {
  const text = (requirement ?? "").trim();
  if (!text) return { tools: [], label: "" };
  for (const it of MCP_MOUNT_INTENTS) {
    if (it.re.test(text)) return { tools: it.tools, label: it.label };
  }
  return { tools: [], label: "" };
}
