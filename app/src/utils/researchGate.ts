// 自主研究闸门（V8.3）：把「技术调研 / 接入评估」从「闲聊」里分出来。
//
// 为什么需要：
//   平台原有意图只有 code / analyze / chat 三类，凡是「某个项目/库能不能接进我的平台、
//   要改哪几行」这种**装配评估型**需求，全被判成 chat（= 纯闲聊，无需编译），
//   主脑于是只输出一段判断思路，最后一句常是「你把仓库地址贴过来我帮你判断」——
//   取证这件事被推回用户，平台大脑看着像不会自己解决问题。
//
// 本模块只做判定与文案（纯函数、零依赖、可直接单测）；真正动手取证在 researchLane store。
//
// 铁律（写进指令文案，便于主脑遵守）：
//   1. 先取证再结论：仓库 / README / package.json / 配置文件优先于「我觉得」。
//   2. 结论必须是可执行的：能不能接、要改哪几处（base_url / 鉴权 / model 名）、验证顺序。
//   3. 取证失败才报缺口，且缺口要具体到「缺什么、为什么拿不到」，不许一上来就要用户贴地址。

/** 构建动词开头（与 Rust brain::starts_with_build_verb 对齐）：命中即「要写程序」，不是调研 */
const BUILD_VERBS = ["写", "做", "实现", "开发", "制作", "构建", "生成", "创建", "搭", "搞", "编"];

/** 礼貌/时间前缀（剥掉后再看是否以构建动词开头） */
const PREFIXES = ["帮我", "请", "麻烦", "我想", "我要", "求", "现在", "马上", "立刻", "先", "能不能", "可以"];

/** 装配 / 配置语义：用户是在「判断能不能接、怎么接」，不是在「要一个程序」 */
const ASSEMBLY_WORDS = [
  "接入",
  "对接",
  "集成",
  "兼容",
  "适配",
  "迁移",
  "选型",
  "评估",
  "替换",
  "换成",
  "接进",
  "接进来",
  "接上",
  "能不能用",
  "是否支持",
  "支持吗",
  "怎么配",
  "如何配置",
  "怎么配置",
  "改哪里",
  "改哪几行",
  "改哪",
  "配置文件",
  "环境变量",
  "base_url",
  "baseurl",
  "endpoint",
  "api key",
  "apikey",
  "鉴权",
  "模型名",
  "免费池",
  "免费模型",
  "模型池",
  "限流",
  "超时",
  "readme",
  "仓库",
  "文档",
];

/** 判断性语义：用户在「要一个判断/评估」，而不是「下达执行命令」 */
const JUDGEMENT_WORDS = [
  "判断",
  "评估",
  "能不能",
  "是否支持",
  "可否",
  "适不适合",
  "值不值得",
  "该不该",
  "可行",
  "优缺点",
  "难度",
  "哪几行",
  "改哪里",
  "改哪几处",
  "选型",
  "三点",
  "三步",
  "关键看",
  "注意事项",
];
// 注意：曾经把「验证 / 对比 / 怎么 / 如何 / 风险 / 坑」也列进来，结果
// 「写个 Hello World 编译并运行一遍验证」被判成装配评估 → 走研究通道，代码根本不写。
// 这些词是通用词，不足以证明用户在「评估外部项目」，一律移出，改由装配词 + 实体线索把关。

/** 明确「要产物」的词：出现且无装配语义时判为 code（防止把「写个程序接进去」误判成调研） */
const PRODUCT_WORDS = ["exe", "安装包", "apk", "大屏", "看板", "程序", "脚本", "游戏", "网页", "h5"];

/** 外部实体线索：URL / owner-repo / 包安装命令 / 英文标识符 */
const URL_RE = /\bhttps?:\/\/[^\s<>"'）)，。]+/gi;
const REPO_RE = /\b([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})\b/g;
const PKG_CMD_RE = /\b(npx|npm i|npm install|pip install|uv tool install|cargo install|go install)\b/i;
/** 英文标识符（≥2 字符，用于识别 oc ferry / AnythingLLM / codegraph 这类专名） */
const LATIN_TOKEN_RE = /\b[A-Za-z][A-Za-z0-9._-]{1,}\b/g;

/** 剥掉开头的 @员工 前缀（@Coder 写个 XXX 里的 @Coder 不该参与语义判定） */
export function stripMentions(raw: string): string {
  let t = (raw || "").trim();
  // 最多剥两个（@部门 @员工）
  for (let i = 0; i < 2; i++) {
    const m = /^@[^\s@,，。:：]+/.exec(t);
    if (!m) break;
    t = t.slice(m[0].length).trimStart();
  }
  return t;
}

/** 剥掉礼貌前缀 */
function stripPrefixes(raw: string): string {
  let t = stripMentions(raw);
  for (let i = 0; i < 3; i++) {
    const hit = PREFIXES.find((p) => t.startsWith(p));
    if (!hit) break;
    t = t.slice(hit.length).trimStart();
  }
  return t;
}

export function startsWithBuildVerb(text: string): boolean {
  const t = stripPrefixes(text);
  return BUILD_VERBS.some((v) => t.startsWith(v));
}

/** 抽 URL（去重、最多 5 条） */
export function extractUrls(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(URL_RE)) {
    const u = m[0].replace(/[.,;:]+$/, "");
    if (!out.includes(u)) out.push(u);
    if (out.length >= 5) break;
  }
  return out;
}

/** owner/repo 形态（排除 URL 里已包含的、排除文件路径 a/b 误解） */
export function extractRepos(text: string): Array<{ owner: string; repo: string }> {
  const urls = extractUrls(text);
  const cleaned = urls.reduce((acc, u) => acc.split(u).join(" "), text);
  const out: Array<{ owner: string; repo: string }> = [];
  for (const m of cleaned.matchAll(REPO_RE)) {
    const owner = m[1];
    const repo = m[2];
    // 过滤误命中：盘符路径、纯数字、常见英文词组合（且必须 owner 有明显仓库特征）
    if (/^\d+$/.test(owner) || /^[a-z]$/i.test(owner)) continue;
    if (repo.includes(".") && !repo.startsWith(".")) {
      // owner/repo.md 这类也算：去掉扩展名
    }
    const key = `${owner}/${repo}`.toLowerCase();
    if (!out.some((r) => `${r.owner}/${r.repo}`.toLowerCase() === key)) {
      out.push({ owner, repo });
    }
    if (out.length >= 3) break;
  }
  return out;
}

/** 是否值得走自主研究（先取证、再结论），而不是直接进入写码流水线 / 闲聊 */
export function isResearchAsk(text: string): boolean {
  const raw = (text || "").trim();
  if (!raw) return false;
  if (raw.length > 1200) return false; // 超长需求按正式需求处理，不做研究分流
  // 判定时先剥掉 @员工 与礼貌前缀：@Coder 不该参与语义，剥完才知道用户是不是在「写」
  const body = stripPrefixes(raw);
  if (!body) return false;
  const lower = body.toLowerCase();
  // 要写程序（构建动词开头）→ 交给正常流水线
  if (startsWithBuildVerb(body)) return false;
  // 必须是「判断/评估」型提问：纯执行祈使（帮我装 / 接进来 / 直接部署）不进研究通道
  const hasJudge = JUDGEMENT_WORDS.some((w) => lower.includes(w.toLowerCase()));
  if (!hasJudge) return false;
  const hasAssembly = ASSEMBLY_WORDS.some((w) => lower.includes(w.toLowerCase()));
  // 强实体：URL / owner-repo / 包安装命令。裸英文标识符（C++ / Hello / exe）不算强证据——
  // 它到处都是，拿它当「外部项目」证据会把普通写码需求推进研究通道。
  const hasStrongEntity =
    extractUrls(raw).length > 0 || extractRepos(raw).length > 0 || PKG_CMD_RE.test(raw);
  if (!hasAssembly && !hasStrongEntity) return false;
  const hasProduct = PRODUCT_WORDS.some((w) => lower.includes(w));
  // 有产物词 + 没有强实体 → 用户要的是东西，不是评估
  if (hasProduct && !hasStrongEntity) return false;
  // 有产物词 + 有装配语义（"把 pdf 库接进来做个导出"）→ 有强实体才按研究走，否则归写码
  if (hasProduct && !hasAssembly) return false;
  return true;
}

/** 抓 README / 配置文件时的候选地址（HEAD 是 GitHub 支持的默认分支别名） */
export function readmeCandidates(owner: string, repo: string): string[] {
  const base = `https://raw.githubusercontent.com/${owner}/${repo}/HEAD`;
  return [`${base}/README.md`, `${base}/readme.md`, `${base}/package.json`, `${base}/pyproject.toml`];
}

/** 从抓到的正文里挑「和接入判断相关」的行（配置 / 鉴权 / 模型 / 安装 / 限流） */
const EVIDENCE_LINE_RE =
  /(base[_ ]?url|baseurl|endpoint|api[_ ]?key|apikey|token|model|models|auth|bearer|header|env|\.env|config|配置|模型|鉴权|密钥|install|安装|npm|pip|uv |npx|usage|quick ?start|流式|stream|限流|rate ?limit|timeout|超时|兼容|openai)/i;

/** 摘证据：最多 maxLines 行，每行截断 maxLen（保留配置项本身就够判断） */
export function pickEvidenceLines(body: string, maxLines = 24, maxLen = 160): string[] {
  const lines = (body || "").split(/\r?\n/);
  const hits: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.length < 4) continue;
    if (!EVIDENCE_LINE_RE.test(t)) continue;
    hits.push(t.length > maxLen ? t.slice(0, maxLen) + "…" : t);
    if (hits.length >= maxLines) break;
  }
  return hits;
}

/** 给主脑的自主研究指令（系统级约束：先取证、再结论、不许把取证推回用户） */
export function researchDirective(subject: string): string {
  const who = subject || "该外部项目";
  return [
    "【自主研究通道 · V8.3】本条需求属于「装配评估」，不是写码任务，也不许当成闲聊只给思路。",
    `主题：${who}`,
    "执行纪律：",
    "1) 结论必须建立在已抓取的证据（仓库 README / package.json / pyproject / 官方文档 / 配置示例）之上，禁止只给经验判断。",
    "2) 三条硬判据逐条回答，答不出就明说「未取证到」：",
    "   a. 是否支持自定义 base_url / endpoint（OpenAI 兼容接口最常见）；",
    "   b. 鉴权能否换成自己的 key，或允许本地无 key 网关；",
    "   c. 模型名是否可配置（很多项目把 model 写死在代码/配置里，需要能覆盖）。",
    "3) 结论要可执行：能不能接、要改哪几处（文件/配置项/环境变量）、验证顺序（先普通对话→再流式→再工具调用/多轮）。",
    "4) 取证失败（无网/被墙/404/找不到仓库）时：说明失败原因 + 还需要用户补的最小信息，禁止一上来就要求用户贴地址。",
    "5) 只读调研：不许改用户仓库、不许擅自安装或执行外部脚本。",
  ].join("\n");
}

/** 三条判据骨架（无 LLM 可用时的兜底结论结构，保证「不空手」） */
export function researchConclusionSkeleton(subject: string): string {
  const who = subject || "目标项目";
  return [
    `【${who} · 接入评估】`,
    "1) 自定义 base_url / endpoint：待从证据确认",
    "2) 更换自有 key / 本地无 key 网关：待从证据确认",
    "3) 模型名可配置：待从证据确认",
    "验证顺序：普通对话请求 → 流式 → 工具调用/多轮上下文（后两层对响应格式要求更严）",
    "",
    "说明：本条结论由平台本地取证得出；未取证到的项明确标红，不做猜测。",
  ].join("\n");
}

/** 取证渠口全部失败时的诚实说明（不撒谎、不甩锅、给出最小补充项） */
export function researchGapText(subject: string, tried: string[], reasons: string[]): string {
  const who = subject || "该主题";
  const lines = [
    `【${who} · 自主取证未果】`,
    `平台已尝试 ${tried.length} 个取证入口（${tried.join(" / ")}），均未拿到可用内容。`,
  ];
  if (reasons.length) {
    lines.push(`失败原因：${reasons.slice(0, 3).join("；")}`);
  }
  lines.push(
    "请补一条最小信息即可继续：仓库完整 URL，或该项目的官方文档地址（有其一即可，无需贴全文）。",
  );
  return lines.join("\n");
}

/** 主题短语：用于文案标题（优先取英文专名/仓库名） */
export function researchSubject(text: string): string {
  const repos = extractRepos(text);
  if (repos.length) return `${repos[0].owner}/${repos[0].repo}`;
  const urls = extractUrls(text);
  if (urls.length) {
    try {
      const u = new URL(urls[0]);
      return u.pathname.replace(/\/+$/, "").split("/").slice(-2).join("/") || u.hostname;
    } catch {
      return urls[0];
    }
  }
  const latin = (text.match(LATIN_TOKEN_RE) || []).filter((w) => w.length >= 3);
  if (latin.length) return latin.slice(0, 2).join(" ");
  return text.trim().slice(0, 24);
}

// ---------------------------------------------------------------------------
// 取证结果组装（纯函数：store 只负责 IO，组装逻辑可单测）
// ---------------------------------------------------------------------------

export interface EvidenceItem {
  /** 取证地址 */
  url: string;
  /** 来源标签：README / package.json / 搜索命中 / 用户给的链接 */
  label: string;
  /** 与接入判断相关的关键行 */
  lines: string[];
}

/** 解析 GitHub 仓库搜索 JSON（拿不到结构化数据时返回空数组，绝不抛错） */
export function parseGithubSearch(
  json: string,
  max = 3,
): Array<{ owner: string; repo: string; stars: number; desc: string }> {
  try {
    const data = JSON.parse(json) as {
      items?: Array<{
        full_name?: string;
        stargazers_count?: number;
        description?: string | null;
      }>;
    };
    const items = Array.isArray(data.items) ? data.items : [];
    const out: Array<{ owner: string; repo: string; stars: number; desc: string }> = [];
    for (const it of items) {
      const full = String(it.full_name ?? "");
      const idx = full.indexOf("/");
      if (idx <= 0) continue;
      out.push({
        owner: full.slice(0, idx),
        repo: full.slice(idx + 1),
        stars: Number(it.stargazers_count ?? 0),
        desc: String(it.description ?? ""),
      });
      if (out.length >= max) break;
    }
    return out;
  } catch {
    return [];
  }
}

/** 证据摘要（给用户看的清单，短、可核对） */
export function composeEvidenceSummary(items: EvidenceItem[], maxLinesPerItem = 5): string {
  if (!items.length) return "";
  const lines = [`已取证 ${items.length} 处（平台自动抓取，可点开核对）：`];
  items.forEach((it, i) => {
    lines.push(`${i + 1}. [${it.label}] ${it.url}`);
    it.lines.slice(0, maxLinesPerItem).forEach((l) => lines.push(`   · ${l}`));
    if (it.lines.length > maxLinesPerItem) lines.push(`   · …（另 ${it.lines.length - maxLinesPerItem} 行）`);
  });
  return lines.join("\n");
}

/** 交给主脑的证据包 + 原始问题（单轮结论生成的输入） */
export function composeEvidencePrompt(subject: string, items: EvidenceItem[], question: string): string {
  const body = items
    .map(
      (it, i) =>
        `—— 证据 ${i + 1} [${it.label}] ${it.url} ——\n${it.lines.join("\n") || "(无匹配到配置相关行)"}`,
    )
    .join("\n\n");
  return [
    `主题：${subject}`,
    `用户原始问题：${question}`,
    "",
    "以下是平台刚刚自动抓取到的证据（可能不完整，但都是真实抓到的原文行）：",
    body,
    "",
    "请严格依据上述证据回答：能否接入、要改哪几处（文件/配置项/环境变量）、验证顺序；",
    "证据里没有的项必须写「未取证到」，禁止编造字段名或行号。",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// V9.0 主动嗅觉 · 市场侦察（商业嗅觉）：战略型需求 → 竞品/需求取证 → MVP 方案
// ---------------------------------------------------------------------------
// 与「装配评估」（isResearchAsk，评估已有外部项目）互补：
//   - isResearchAsk：用户有明确对象（某项目/库能不能接），要的是技术结论；
//   - isStrategicAsk：用户没有明确对象，问的是方向/市场/机会（做什么好、有没有搞头），
//     要的是市场简报 + MVP 方案，让用户拍板后再进写码流水线。
// 铁律（与自主研究一致）：先取证再结论、结论可执行、取证失败如实报缺口、只读。

/** 战略/市场型信号：单命中即判「问方向」，不是「要程序」、也不是「评估某项目」。
 *  刻意保守（宁可漏判走正常流水线，也不误判吞掉写码需求）。 */
const STRATEGIC_WORDS = [
  "做什么好",
  "做什么项目",
  "做什么有前景",
  "做什么能赚",
  "搞什么好",
  "搞什么有前景",
  "有没有市场",
  "有没有前景",
  "有没有搞头",
  "有没有需求",
  "有没有空间",
  "前景怎么样",
  "前景如何",
  "市场大不大",
  "需求大不大",
  "值不值得做",
  "该不该做",
  "要不要做",
  "能不能做起来",
  "适不适合做",
  "可不可行",
  "竞品",
  "竞品是谁",
  "风口",
  "蓝海",
  "红海",
  "冷启动",
  "从零做",
  "商业机会",
  "变现路径",
  "赚钱路子",
  "副业",
];

/** 是否值得走「市场侦察」（战略型需求），而不是写码流水线 / 装配评估 / 闲聊。
 *  判定：命中市场信号 + 无外部强实体 + 无装配语义 + 长度适中。
 *  注意：战略型需求常是「我想做个X，有没有市场」——构建动词开头不代表要直接写码，
 *  只要命中市场信号（问方向/前景/值不值得）就按战略型处理，让用户先拍板方向。 */
export function isStrategicAsk(text: string): boolean {
  const raw = (text || "").trim();
  if (!raw) return false;
  if (raw.length > 200) return false; // 超长按正式需求处理，不做战略分流
  const body = stripPrefixes(raw);
  if (!body) return false;
  const lower = body.toLowerCase();
  // 有明确对象（URL / owner-repo / 包命令）→ 不是「问方向」，可能是装配评估或正常需求
  const hasStrongEntity =
    extractUrls(raw).length > 0 || extractRepos(raw).length > 0 || PKG_CMD_RE.test(raw);
  if (hasStrongEntity) return false;
  // 装配语义（接入/评估/选型某项目）→ 归 isResearchAsk，不归市场侦察
  if (ASSEMBLY_WORDS.some((w) => lower.includes(w.toLowerCase()))) return false;
  // 命中市场信号 → 战略型
  return STRATEGIC_WORDS.some((w) => lower.includes(w.toLowerCase()));
}

/** 市场侦察单条竞品 */
export interface MarketCompetitor {
  name: string;
  highlight: string;
  url?: string;
}

/** 市场侦察简报（商业嗅觉产出） */
export interface MarketBrief {
  /** 主题短语 */
  subject: string;
  /** 竞品 3-5 个（来自真实取证，无则空数组） */
  competitors: MarketCompetitor[];
  /** 差异化机会（一句话） */
  opportunity: string;
  /** 建议 MVP 范围（可执行、可验收） */
  mvpScope: string;
  /** 风险与坑 */
  risks: string;
  /** 已取证的来源 URL（诚实可核对） */
  verified: string[];
}

/** 给主脑的市场侦察指令（系统级约束：基于证据、可执行、只读） */
export function marketDirective(subject: string): string {
  const who = subject || "该方向";
  return [
    "【主动嗅觉 · V9.0 市场侦察】本条需求是「战略型/模糊」——用户问的是方向/市场/值不值得做，不是要一个具体程序。",
    `侦察主题：${who}`,
    "执行纪律：",
    "1) 结论必须建立在已取证的证据（竞品项目 / 需求信号 / 行业线索）之上，禁止只给「我觉得」。",
    "2) 产出 4 项（缺一不可，缺了就明说「未取证到」）：",
    "   a. 竞品 3-5 个（名称 + 各自亮点/差异化 + 有 URL 就附）；",
    "   b. 差异化机会：这个方向还没被满足的、值得切入的点；",
    "   c. 建议 MVP 范围：最小可验证的版本（能跑、能验收，不要大而全）；",
    "   d. 风险与坑：需求是否真实、变现路径、技术/合规/竞争风险。",
    "3) MVP 范围必须可执行、可验收（列出 2-4 条验收标准），禁止只给愿景。",
    "4) 取证失败（无网/被墙/搜索无命中）时：说明失败原因 + 还需要用户补的最小信息，禁止一上来就要求用户提供素材。",
    "5) 只读调研：不改任何东西、不安装、不执行外部脚本。",
  ].join("\n");
}

/** 市场侦察骨架（无 LLM 可用时的兜底结构，保证「不空手」） */
export function marketSkeleton(subject: string): string {
  const who = subject || "该方向";
  return [
    `【${who} · 市场侦察（平台本地取证）】`,
    "竞品：待从证据确认（平台尝试抓取相关项目）",
    "差异化机会：待从证据确认",
    "建议 MVP：待从证据确认",
    "风险：待从证据确认",
    "",
    "说明：本条由平台本地取证得出；未取证到的项明确标注，不做猜测。",
  ].join("\n");
}

/** 交给主脑的市场证据包 + 原始问题 */
export function composeMarketEvidencePrompt(
  subject: string,
  items: EvidenceItem[],
  question: string,
): string {
  const body = items
    .map(
      (it, i) =>
        `—— 证据 ${i + 1} [${it.label}] ${it.url} ——\n${it.lines.join("\n") || "(无匹配到可用行)"}`,
    )
    .join("\n\n");
  return [
    `侦察主题：${subject}`,
    `用户原始问题：${question}`,
    "",
    "以下是平台刚刚自动抓取到的市场/项目证据（可能不完整，但都是真实抓到的）：",
    body || "（本次未抓到可用证据）",
    "",
    "请严格依据上述证据给出竞品、差异化机会、建议 MVP 范围、风险；",
    "证据里没有的项必须写「未取证到」，禁止编造项目名或数据。",
  ].join("\n");
}

/** 从模型输出里抠出第一个完整 JSON 对象（容忍 ```json 包裹与前后废话）。
 *  researchGate 是纯函数零依赖，不能引用 scout.ts 的同名工具，故本地实现。 */
function extractJsonObject(text: string): Record<string, unknown> | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 防御式解析模型输出为 MarketBrief（容忍 ```json 包裹与前后废话），失败返回 null */
export function parseMarketBrief(text: string): MarketBrief | null {
  const candidate = extractJsonObject(text);
  if (!candidate) return null;
  const subject = String(candidate.subject ?? "").trim();
  if (!subject) return null; // 主题缺失视为脏数据
  const compRaw = Array.isArray(candidate.competitors) ? candidate.competitors : [];
  const competitors: MarketCompetitor[] = compRaw
    .slice(0, 5)
    .map((c) => {
      const o = c as Record<string, unknown>;
      return {
        name: String(o.name ?? "").trim(),
        highlight: String(o.highlight ?? "").trim(),
        url: o.url ? String(o.url).trim() : undefined,
      };
    })
    .filter((c) => c.name.length > 0);
  return {
    subject,
    competitors,
    opportunity: String(candidate.opportunity ?? "").trim(),
    mvpScope: String(candidate.mvp_scope ?? candidate.mvpScope ?? "").trim(),
    risks: String(candidate.risks ?? "").trim(),
    verified: Array.isArray(candidate.verified)
      ? candidate.verified.map((v) => String(v)).filter((v) => v.length > 0)
      : [],
  };
}

/** 市场侦察取证失败时的诚实说明 */
export function marketGapText(subject: string, tried: string[], reasons: string[]): string {
  const who = subject || "该方向";
  const lines = [
    `【${who} · 市场侦察未果】`,
    `平台已尝试 ${tried.length} 个取证入口（${tried.join(" / ")}），均未拿到可用内容。`,
  ];
  if (reasons.length) {
    lines.push(`失败原因：${reasons.slice(0, 3).join("；")}`);
  }
  lines.push(
    "请补一条最小信息即可继续：这个方向的 1-2 个代表产品/网站名称或链接（有其一即可，无需贴全文）。",
  );
  return lines.join("\n");
}

/** 用户可见的市场简报（短、可核对） */
export function marketSummary(brief: MarketBrief): string {
  const lines = [
    `🧭【${brief.subject} · 市场侦察】`,
    brief.competitors.length
      ? `竞品（${brief.competitors.length} 个）：` +
        brief.competitors.map((c) => `\n   · ${c.name}${c.highlight ? ` — ${c.highlight}` : ""}${c.url ? `（${c.url}）` : ""}`).join("")
      : "竞品：未取证到",
    `差异化机会：${brief.opportunity || "未取证到"}`,
    `建议 MVP：${brief.mvpScope || "未取证到"}`,
    `风险：${brief.risks || "未取证到"}`,
  ];
  if (brief.verified.length) {
    lines.push(`\n已取证 ${brief.verified.length} 处（平台自动抓取，可核对）：\n${brief.verified.map((u) => `   · ${u}`).join("\n")}`);
  }
  lines.push("\n（以上由平台自动侦察得出；你可回复「就按这个做」进入开发，或补充调整。）");
  return lines.join("\n");
}

