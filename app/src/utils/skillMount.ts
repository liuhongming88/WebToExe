// 多文件技能包挂载（以 dev-expert-pro「编程专家 Pro」为首个宿主目标）。
//
// 问题：这类包的入口 SKILL.md 只是路由表，真正知识在 references/ 的几十份文件里。
// 平台原来的 read_skill 只读入口、读不到子文件，注入进去等于只给了一张目录。
//
// 本模块的边界（刻意做窄）：
//   `@PM` / `@Architect` / `@Coder` / `@QA` / `@Healer`（含中文别名）→ 挂角色资料；
//   `@专题`（harmonyos / miniprogram / java / review …）→ 挂对应 reference；
//   没有任何标签 → 返回空块，行为与接入前完全一致（零回归风险）。
//
// 真正落进 prompt 的是「执行原则节选 + 命中的资料正文节选」，不是整包 1.2MB；
// 模型拿不到、也不需要安装路径，避免它自己拼磁盘路径去读。
import { api } from "../api/invoke";
import { matchSkillRoute } from "./skillRoute";

/** 首个接管的技能包 id（本地 skills/<id>/ 或外部 ext__<id>） */
export const EXPERT_SKILL = "dev-expert-pro";
export const EXPERT_SKILL_EXT = "ext__dev-expert-pro";

// 与 roundtable.rs 共用同一组工程角色 slug；领域专家 slug 是另一套独立命名空间。
export type EngineerRole = "pm" | "architect" | "coder" | "qa" | "healer";

/** 角色 → 优先资料（都在包里真实存在；读不到就跳过，不阻断任务） */
export const ROLE_ASSETS: Record<EngineerRole, string[]> = {
  pm: [],
  architect: ["references/karpathy-coding-guidelines.md", "references/architecture-decision.md"],
  coder: ["references/code-generation.md", "references/execution-safety.md"],
  qa: ["references/code-review.md", "references/test-generation.md"],
  healer: ["references/bug-diagnosis.md", "references/root-cause-debugging.md"],
};

export const ROLE_LABELS: Record<EngineerRole, string> = {
  pm: "产品经理",
  architect: "架构师",
  coder: "码农",
  qa: "质检员",
  healer: "自愈修复师",
};

/** @标签 → 工程角色（大小写不敏感；product/fixer 是旧入口的兼容别名） */
export const ROLE_TAGS: Record<string, EngineerRole> = {
  pm: "pm",
  product: "pm",
  "产品": "pm",
  "产品经理": "pm",
  architect: "architect",
  "架构师": "architect",
  "架构": "architect",
  coder: "coder",
  "码农": "coder",
  "编码": "coder",
  qa: "qa",
  "质检": "qa",
  "质检员": "qa",
  healer: "healer",
  heal: "healer",
  fixer: "healer",
  "自愈": "healer",
  "修复师": "healer",
};

/** @专题 → 包内资料路径（只登记包里确认存在的文件，未知专题一律不认） */
export const TOPIC_ASSETS: Record<string, string[]> = {
  harmonyos: ["references/harmonyos.md"],
  "鸿蒙": ["references/harmonyos.md"],
  arkui: ["references/harmonyos/arkui/index.md", "references/harmonyos/arkui/quick-rules/_index.md"],
  miniprogram: ["references/miniprogram.md"],
  "小程序": ["references/miniprogram.md"],
  "wechat-devtools": ["references/wechat-devtools/index.md"],
  java: ["references/java-development.md"],
  javascript: ["references/javascript-development.md"],
  laravel: ["references/laravel-development.md"],
  mysql: ["references/mysql-database.md"],
  review: ["references/code-review.md"],
  bug: ["references/bug-diagnosis.md"],
  debug: ["references/root-cause-debugging.md"],
  refactor: ["references/refactoring.md"],
  test: ["references/test-generation.md"],
  spec: ["references/spec-driven-development.md"],
  api: ["references/api-design.md"],
  ddd: ["references/domain-driven-design.md"],
  design: ["references/frontend-design.md"],
  safety: ["references/execution-safety.md"],
  deps: ["references/dependency-downloads.md"],
};

const DEFAULT_BUDGET = 2600;
const PRINCIPLE_MAX = 700;
const ASSET_MAX = 900;
const MAX_TOPICS = 2;

/** 取输入开头连续的 @标签（最多 max 个）：与平台 @员工 前缀共用同一段文本。 */
export function parseLeadingTags(raw: string, max = 3): string[] {
  const tags: string[] = [];
  const rest = raw.trimStart();
  const re = /^@([^\s@]{1,24})(?:\s+|$)/;
  let cur = rest;
  while (tags.length < max) {
    const m = re.exec(cur);
    if (!m) break;
    tags.push(m[1]);
    cur = cur.slice(m[0].length);
  }
  return tags;
}

/** 取输入里所有 @标签（不再限制「开头连续」）：用户在句中打 @ 也能认。 */
export function parseAllTags(raw: string, max = 8): string[] {
  const out: string[] = [];
  const re = /@([^\s@，。！？；：、,.!?;:()（）[\]【】"“”'‘’]{1,24})/g;
  let m: RegExpExecArray | null;
  const text = raw ?? "";
  while ((m = re.exec(text)) && out.length < max) {
    const t = m[1].replace(/[^\p{L}\p{N}_.\-/#]/gu, "");
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/** 从标签里判定角色与专题：角色取第一个命中的，专题取所有命中的（最多 2 个）。
 *  V8.5.1：改为**全文本**扫描（句中 @ 也认），仍只认白名单标签——平台有员工命名空间，
 *  乱认会把 @张三 当成专题。 */
export function planMount(raw: string): { role: EngineerRole | null; topics: string[] } {
  const tags = parseAllTags(raw);
  let role: EngineerRole | null = null;
  const topics: string[] = [];
  for (const tag of tags) {
    const lower = tag.toLowerCase();
    if (!role && ROLE_TAGS[lower]) {
      role = ROLE_TAGS[lower];
      continue;
    }
    if (TOPIC_ASSETS[lower] && topics.length < MAX_TOPICS) {
      topics.push(lower);
    }
  }
  return { role, topics };
}

/** 按字符数截断并标明节选，避免把 35KB 的 execution-safety 整段塞进 prompt。 */
export function clipText(text: string, max: number): string {
  const s = (text ?? "").replace(/\r\n/g, "\n").trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max).trimEnd()}…（后文已省略）`;
}

/** 抽 SKILL.md 的「执行原则」小节：命中 `## …原则…` 到下一个 `## ` 之间。 */
export function extractPrincipleSection(md: string, max = PRINCIPLE_MAX): string {
  const lines = (md ?? "").replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => /^##\s/.test(l) && /原则|规则|Rule|Principle/i.test(l));
  if (start < 0) return "";
  const body: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) break;
    body.push(lines[i]);
  }
  const text = body.join("\n").trim();
  if (!text) return "";
  return clipText(text, max);
}

/** 一份待注入资料。`kind` 决定裁剪优先级（专题 > 角色），缺省按角色处理。 */
export type MountAsset = { path: string; bytes: number; body: string; kind?: "role" | "topic" };

/** 路径是否属于专题资料（未显式标注 kind 时按它判断，避免把鸿蒙专题当通用规范砍掉）。 */
export function isTopicPath(path: string): boolean {
  if (Object.values(ROLE_ASSETS).some((paths) => paths.includes(path))) return false;
  return Object.values(TOPIC_ASSETS).some((paths) => paths.includes(path));
}

/** 组装注入块（纯函数，单测直接喂正文）。
 *  预算裁剪铁律：**专题优先**——角色资料（通用编码规范）超预算先整份牺牲；
 *  专题资料（鸿蒙 / ArkUI 等）是本次任务的事实来源，绝不整份丢弃，只等比缩短正文。
 *  顺序：砍角色资料 → 砍原则 → 缩专题正文 → 最后才丢原则。 */
export function composeMountBlock(input: {
  role: EngineerRole | null;
  topics: string[];
  principle: string;
  assets: MountAsset[];
  budget?: number;
}): { block: string; log: string[] } {
  const budget = input.budget ?? DEFAULT_BUDGET;
  if (!input.role && input.topics.length === 0) return { block: "", log: [] };

  const head = "【专业资料挂载 · 编程专家 Pro】";
  const judge = [
    input.role ? `角色=${ROLE_LABELS[input.role]}` : "",
    input.topics.length ? `专题=${input.topics.join("、")}` : "",
  ]
    .filter(Boolean)
    .join("；");

  const log: string[] = [`检测到 ${judge}，开始挂载资料`];
  const principle0 = input.principle;
  let principle = input.principle;
  let assets: MountAsset[] = input.assets.map((a) => ({
    ...a,
    kind: a.kind ?? (isTopicPath(a.path) ? "topic" : "role"),
  }));
  const dropped: string[] = [];

  const render = (): string => {
    const parts = [head, `判定：${judge}`];
    if (principle) parts.push(`执行原则（SKILL.md 节选）：\n${principle}`);
    for (const a of assets) {
      const tag = a.kind === "topic" ? "专题资料" : "角色资料";
      parts.push(`${tag} ${a.path}（原文 ${a.bytes}B，节选）：\n${a.body}`);
    }
    parts.push(
      "【资料使用铁律】以上资料是本次任务的事实来源：API 名、组件名、版本号必须来自资料原文；" +
        "资料没覆盖的部分明确写「未在资料中确认」，禁止凭记忆编造。",
    );
    return parts.join("\n\n");
  };

  // 第 1 刀：角色资料从末尾整份砍（通用规范可牺牲）
  while (render().length > budget) {
    const idx = [...assets].map((a, i) => ({ a, i })).filter((x) => x.a.kind !== "topic").pop()?.i;
    if (idx === undefined) break;
    dropped.push(assets[idx].path);
    assets.splice(idx, 1);
  }
  // 第 2 刀：原则折半，仍超就整份丢
  if (render().length > budget && principle) {
    principle = clipText(principle, Math.floor(PRINCIPLE_MAX / 2));
  }
  if (render().length > budget && principle) {
    dropped.push("执行原则节选");
    principle = "";
  }
  // 第 3 刀：只缩专题正文（专题不整份丢），每次把最长的那份砍半，直到进预算
  let guard = 0;
  while (render().length > budget && guard < 12) {
    guard += 1;
    let longest = -1;
    for (let i = 0; i < assets.length; i++) {
      if (assets[i].kind !== "topic") continue;
      if (assets[i].body.length < 200) continue;
      if (longest < 0 || assets[i].body.length > assets[longest].body.length) longest = i;
    }
    if (longest < 0) break;
    assets[longest] = {
      ...assets[longest],
      body: clipText(assets[longest].body, Math.floor(assets[longest].body.length / 2)),
    };
  }

  if (dropped.length) log.push(`预算 ${budget} 字，已牺牲：${dropped.join("、")}`);
  if (principle0 && !principle) log.push("执行原则因预算不足整份省略（专题资料优先保留）");
  for (const a of assets) log.push(`已挂载 ${a.path}（${a.bytes}B → 注入 ${a.body.length} 字）`);
  return { block: render(), log };
}

/** 读盘的唯一出口：标签没命中直接返回空块，零行为变化。 */export async function loadSkillMount(
  raw: string,
  opts?: { budget?: number },
): Promise<{ block: string; log: string[] }> {
  const plan = planMount(raw);
  if (!plan.role && plan.topics.length === 0) return { block: "", log: [] };

  // 本地包优先（安装即生效），外部只读目录兜底
  for (const skill of [EXPERT_SKILL, EXPERT_SKILL_EXT]) {
    let entry = "";
    try {
      entry = await api.readSkill(skill);
    } catch {
      continue;
    }
    const principle = extractPrincipleSection(entry);
    // 读盘顺序固定为「专题优先」：哪怕角色资料读了一堆，预算裁剪也先牺牲角色、专题必留。
    // （历史上这里用 wanted.slice(0,3) 硬截断，@Architect+@harmonyos 恰好把专题挤掉。）
    const wanted: { path: string; kind: "role" | "topic" }[] = [];
    for (const topic of plan.topics) {
      for (const path of TOPIC_ASSETS[topic]) wanted.push({ path, kind: "topic" });
    }
    if (plan.role) {
      for (const path of ROLE_ASSETS[plan.role].slice(0, 2)) wanted.push({ path, kind: "role" });
    }

    const assets: MountAsset[] = [];
    for (const { path, kind } of wanted.slice(0, 6)) {
      try {
        const body = await api.readSkillAsset(skill, path);
        assets.push({ path, bytes: body.length, body: clipText(body, ASSET_MAX), kind });
      } catch {
        // 单份资料读不到就跳过：挂载是增强，不是硬依赖
      }
    }
    const out = composeMountBlock({ ...plan, principle, assets, budget: opts?.budget });
    out.log.unshift(`技能包 ${skill} 已就位（入口 ${entry.length} 字）`);
    return out;
  }
  return { block: "", log: [`技能包 ${EXPERT_SKILL} 未安装，@专题 已忽略（不阻断任务）`] };
}

// ---------- UI 审阅技能包（uizze-ui）：默认自动挂载 ----------
//
// 目标：根治「AI 生成的 UI 一股塑料味」。uizze-ui（github.com/uizze/uizze，MIT）的
// references/workflow.md 给的是「先审阅 → 定方向 → 先出 UI 图 → 1:1 实现 → 渲染比对」的硬流程。
// 平台按同样思路把它压成中文铁律，在 UI 类任务里**默认挂载**（不需要用户记得打标签）。
//
// 触发条件（任一命中）：
//   ① 显式 @uizze / @uizze-ui / @UI 标签；
//   ② 语言判定为网页类（html / h5）或桌面界面类（含 gui / qt）；
//   ③ 需求文本命中大屏 / 看板 / 网页 / 落地页 / 界面 / 组件 等 UI 词。
// 技能没装时返回空块 + 一条日志，行为与接入前完全一致。

export const UI_SKILL = "uizze-ui";
export const UI_SKILL_EXT = "ext__uizze-ui";

/** 显式标签（小写比较） */
export const UI_TAGS: Record<string, true> = {
  uizze: true,
  "uizze-ui": true,
  uizzeui: true,
  ui: true,
  "设计": true,
  "审美": true,
};

/** UI 任务关键词：只认强信号，避免「写个排序算法」被误挂。
 *  V8.5.1 扩词：小程序 / App / 后台 / 报表图表 / 海报 / 美化排版 这些高频说法此前全漏，
 *  导致 uizze-ui 在真实需求上的自动命中率只有 20%（实测 4/20）。 */
const UI_INTENT_RE =
  /(大屏|看板|仪表盘|驾驶舱|数据可视化|信息图|落地页|着陆页|官网|门户|首页|主页|网页|页面|h5|前端|界面|组件|交互|设计稿|原型|小程序|app|移动端|后台|管理后台|管理系统|报表|图表|海报|banner|封面|宣传图|美化|配色|排版|质感|审美|dashboard|landing\s*page|web\s*ui|ui\/ux)/i;

/** 语言 → 是否天然产出界面 */
function isUiLanguage(language?: string): boolean {
  const l = (language ?? "").toLowerCase();
  if (!l) return false;
  return l.startsWith("html") || l.startsWith("h5") || l.includes("gui") || l.includes("qt");
}

/** 是否该自动挂 uizze-ui（纯函数，单测直接喂参数） */
export function shouldMountUiSkill(ctx: { language?: string; requirement?: string }): boolean {
  const text = (ctx.requirement ?? "").trim();
  // Logo / 标志任务由 logo_design 接管：不再叠加「先出 UI 图再 1:1 实现」的界面流程
  if (isLogoIntent(text)) return false;
  const tags = parseLeadingTags(text).map((t) => t.toLowerCase());
  if (tags.some((t) => UI_TAGS[t])) return true;
  if (isUiLanguage(ctx.language)) return true;
  return !!text && UI_INTENT_RE.test(text);
}

const UI_BUDGET = 1100;

/** 组装 UI 审阅铁律（中文蒸馏，保留 workflow.md 的判定顺序与红线）。 */
export function composeUiMountBlock(input: {
  skill: string;
  version?: string;
  budget?: number;
}): { block: string; log: string[] } {
  const budget = input.budget ?? UI_BUDGET;
  const head = `【UI 审阅铁律 · Uizze（技能包 ${input.skill}${input.version ? ` v${input.version}` : ""}）】`;
  const body = [
    "先审阅、再出图、再 1:1 实现、最后渲染比对。顺序不许倒过来（先写代码再想视觉＝塑料感来源）。",
    "1. 审阅：先读需求、现有组件与设计令牌、真实数据结构，明确这块屏的用户、主任务、内容、目标视口；只改被要求改的部分，保留既有可用行为。",
    "2. 定方向：给出一个具体、连贯的视觉方向（构图重心、信息层级、字阶、间距节奏），必须是这个产品专属的。禁止通用仪表盘套路，禁止「紫蓝渐变 + 圆角卡片 + 发光边框」这类模板拼盘。",
    "3. 先出图（有图像生成能力时）：按目标视口生成一张正视 UI 图当视觉规格——文字可读、控件真实，不是海报、不是手机壳展示图、不是斜视角；图定稿后再写代码，中途不许私自换设计。",
    "4. 1:1 实现：按图还原布局、比例、字阶、文字、颜色、间距、描边、图标；用真实文本与可交互控件，禁止把整张图铺成背景；缺字体/素材要如实说明，不许拿相近的糊弄。",
    "5. 渲染比对：跑起来按目标尺寸截图，与原图并排或叠加比对；先修布局比例，再修字阶/间距/颜色，修完再渲染一次。渲染不了就写「1:1 未验证」，不许声称已对齐。",
    "6. 状态与可达性：loading / empty / error / success 四态必须真实存在（不许只做成功态）；键盘可聚焦且 focus 可见；无溢出裁切；窄屏与桌面宽都要检查。",
    "（可选）已接入 Uizze MCP 时，可用 find_ui_references / find_ui_materials 取真实参考，每次 1–3 条；未授权就不要假装取到，参考只作证据，不复制他人品牌与截图。",
  ].join("\n");
  let block = `${head}\n${body}`;
  const log = [`UI 任务：已自动挂载 ${input.skill} 审阅铁律（${block.length} 字）`];
  if (block.length > budget) {
    // 超预算只砍「可选 MCP」提示，核心五步与状态红线不砍
    block = `${head}\n${body.split("\n").filter((l) => !l.startsWith("（可选）")).join("\n")}`;
    log.push(`超出预算 ${budget} 字，已省略 MCP 取参考提示（核心五步保留）`);
  }
  return { block, log };
}

/** 读盘出口：技能没装 / 非 UI 任务 → 空块，零行为变化。
 *  第三个参数是测试缝：默认走 api，单测可注入假读盘器验证「未安装」路径。 */
export async function loadUiMount(
  raw: string,
  opts?: { language?: string; budget?: number },
  deps: {
    readSkill: (id: string) => Promise<string>;
    readSkillAsset: (id: string, path: string) => Promise<string>;
  } = {
    readSkill: (id) => api.readSkill(id),
    readSkillAsset: (id, path) => api.readSkillAsset(id, path),
  },
): Promise<{ block: string; log: string[] }> {
  if (!shouldMountUiSkill({ language: opts?.language, requirement: raw })) return { block: "", log: [] };
  for (const skill of [UI_SKILL, UI_SKILL_EXT]) {
    let entry = "";
    let version = "";
    try {
      entry = await deps.readSkill(skill);
    } catch {
      continue;
    }
    const meta = /version:\s*"?([0-9][0-9.]*)"?/i.exec(entry);
    version = meta?.[1] ?? "";
    // 入口必须真的指向 references/workflow.md（否则只是空壳，挂进去等于骗模型）
    let workflowBytes = 0;
    try {
      const wf = await deps.readSkillAsset(skill, "references/workflow.md");
      workflowBytes = wf.length;
    } catch {
      // 读不到就当托底：仍挂中文蒸馏铁律，但日志里说明缺资料
    }
    const out = composeUiMountBlock({ skill, version, budget: opts?.budget });
    out.log.unshift(
      `技能包 ${skill} 已就位（入口 ${entry.length} 字${
        workflowBytes ? `，workflow ${workflowBytes} 字` : "，references/workflow.md 缺失"
      }）`,
    );
    return out;
  }
  return { block: "", log: [`UI 技能包 ${UI_SKILL} 未安装，跳过自动挂载（不阻断任务）`] };
}

// ---------- 界面材质设计（html_material_design）：UI 任务自动挂载 ----------
//
// 来源：平台内置技能 html_material_design（八种浏览器可真实渲染的主材质 + CSS 参数）。
// 目的：模型默认只会给「白底 + 圆角 + 浅灰边框」；在写界面前先把材质选对、参数写全，
// 一条 prompt 就能把玻璃 / 液态玻璃 / 新拟态 / 黏土 / 镭射 / 颗粒 / 哑光 / 粗野区分开。
// 这里用内置蒸馏（约 1.3k 字），完整知识仍在技能库文件里，用户可 @html_material_design 取全文。

export const MATERIAL_SKILL = "html_material_design";

const MATERIAL_INTENT_RE =
  /(材质|玻璃拟态|液态玻璃|新拟态|黏土|镭射|颗粒噪点|哑光|粗野主义|glassmorphism|liquid\s*glass|neumorphism|claymorphism|iridescent|grain|brutalism|matte|质感|审美|配色|排版|ui\s*设计|界面美化)/i;

/** 是否该自动挂材质技能（纯函数）：显式 @材质 命中，或本来就是 UI 产出任务。 */
export function shouldMountMaterial(ctx: { language?: string; requirement?: string }): boolean {
  const text = (ctx.requirement ?? "").trim();
  const tags = parseLeadingTags(text).map((t) => t.toLowerCase());
  if (tags.some((t) => t === "材质" || t === "material" || t === MATERIAL_SKILL)) return true;
  // Logo 任务不挂界面材质（材质只服务于界面层级，与标志无关），由 logo_design 接管
  if (isLogoIntent(text)) return false;
  if (text && MATERIAL_INTENT_RE.test(text)) return true;
  return shouldMountUiSkill(ctx);
}

const MATERIAL_BUDGET = 1700;

/** 内置蒸馏铁律：八种材质只留「适用场景 + 关键 CSS 参数」，不塞整篇长文。 */
export function composeMaterialBlock(input?: { budget?: number }): { block: string; log: string[] } {
  const head = "【界面材质设计 · 先定材质再写界面（强制）】";
  const body = [
    "决定界面贵的是材质，不是布局。动手前先选一种主材质，并写出可复现的 CSS 参数；只写“高级感/科技感”不算。",
    "1. 玻璃拟态（弹窗/卡片/侧栏）：backdrop-filter: blur(16px) saturate(180%); background: rgba(255,255,255,.16); 1px 内侧白高光 + 柔和投影。背后必须有彩色斑块，否则退化成灰片。",
    "2. 液态玻璃（主视觉大卡片/按钮，一处即可）：顶边镜面高光弧 + 1px 彩色色散边；backdrop blur 10px saturate(210%)，30px 圆角；inset 0 1px 1px rgba(255,255,255,.95) + 深柔影。",
    "3. 新拟态（设置页/开关/控制器）：面板与背景同色、无边框；box-shadow: 14px 14px 28px #AEB7C8, -14px -14px 26px #FFF；按压改内阴影，26px 圆角。对比度天生低，别用于需要快速扫读的页面。",
    "4. 黏土（消费级/教育/活动页）：38px 圆角 + 饱和填充；inset 0 8px 14px rgba(255,255,255,.45) + inset 0 -10px 18px rgba(190,72,42,.35) + 大号彩色投影。顶部内高光 + 底部内阴影是关键。",
    "5. 镭射幻彩（一张主图或一个按钮）：conic-gradient pink→cyan→mint→amber + 斜向白色镜面高光（mix-blend-mode: screen）；近黑底、26px 圆角。没有斜向高光，彩虹只是彩虹。",
    "6. 颗粒噪点（深色主题救渐变）：纯色上叠 fractal noise，opacity .3，看不见图案只换触感；深色底 #26262F + 1px #3B3B48。浅色底要减量。",
    "7. 哑光扁平（工具型/文档/长时间注视的默认起点）：零阴影、零高光、零渐变；层级只靠色块明度 + 1px 细线 #D2CDC2，14px 圆角。",
    "8. 粗野主义（创意工作室/作品集/活动页，产品界面慎用）：3px 实黑边框 + box-shadow: 10px 10px 0 #000（零模糊）+ 零圆角 + 黑白大字。影子一模糊就成普通投影。",
    "铁律：① 一个界面只用一种主材质，变化靠层级不靠换材质；② 材质跟着背景走（玻璃要彩色内容、新拟态要同色底、颗粒要深色底）；③ 描述必须带参数（blur 像素/透明度/圆角/投影偏移），参数比形容词有用；④ 禁止玻璃+黏土+镭射同屏拼盘。",
  ].join("\n");
  const budget = input?.budget ?? MATERIAL_BUDGET;
  let block = `${head}\n${body}`;
  const log = [`材质设计：已自动挂载 ${MATERIAL_SKILL} 铁律（${block.length} 字）`];
  if (block.length > budget) {
    block = block.slice(0, budget) + "\n…（完整材质库见技能 html_material_design）";
    log.push(`材质铁律超出预算 ${budget} 字，已截断保留前八种材质`);
  }
  return { block, log };
}

/** 读盘出口：UI 任务才挂；不依赖技能是否安装（内置蒸馏始终可用），非 UI 任务零注入。 */
export async function loadMaterialMount(
  raw: string,
  opts?: { language?: string; budget?: number },
): Promise<{ block: string; log: string[] }> {
  if (!shouldMountMaterial({ language: opts?.language, requirement: raw })) {
    return { block: "", log: [] };
  }
  return composeMaterialBlock({ budget: opts?.budget });
}

// ---------- Logo 设计（logo_design）：标志类任务自动挂载 ----------
//
// 来源：平台内置技能 logo_design——由公开发布的 logo-design 智能体技能改写成中文本平台版，
// 融合「设计流程」（提炼属性 → 排俗套 → 出方向 → 纯黑验证 → 压力测试）与
// 「SVG 交付规范」（四套变体、纯矢量、无滤镜、viewBox 自适应）两家的长处。纯方法论，无脚本无依赖。
// 目的：模型默认会把 logo 做成「渐变 + 发光 + 字母缩写」；这里先逼它定方向、过纯黑与小尺寸，
// 再交纯矢量 SVG 的四套变体。完整知识在技能库文件里，用户可 @logo_design 取全文。
// Logo 任务同时接管 UI 审阅 / 界面材质的自动挂载（那两套是给软件界面用的，对标志是干扰）。

export const LOGO_SKILL = "logo_design";

/** 显式标签：@logo / @logo_design / @logo-design / @标志 */
const LOGO_TAGS: Record<string, true> = {
  logo: true,
  logo_design: true,
  "logo-design": true,
  标志: true,
};

/** Logo 任务关键词：只认强信号。「标识符」是编程词，显式排除。 */
const LOGO_INTENT_RE =
  /(logo(?![a-z])|标志|标识(?!符)|徽标|商标|字标|品牌标记|wordmark|lettermark|monogram|logomark|brand\s*mark|favicon|站点图标|网站图标|图标设计|icon\s*design)/i;

/** 是否 Logo / 标志任务（不看语言）：显式标签命中，或需求文本命中关键词。 */
export function isLogoIntent(requirement?: string): boolean {
  const text = (requirement ?? "").trim();
  if (!text) return false;
  if (parseLeadingTags(text).some((t) => LOGO_TAGS[t.toLowerCase()])) return true;
  return LOGO_INTENT_RE.test(text);
}

/** 是否该自动挂 Logo 技能（纯函数，单测直接喂参数） */
export function shouldMountLogo(ctx: { requirement?: string }): boolean {
  return isLogoIntent(ctx.requirement);
}

const LOGO_BUDGET = 1500;

/** 内置蒸馏铁律：工作流 + SVG 硬规范 + 四套变体，约 900 字，不塞整篇长文。 */
export function composeLogoBlock(input?: { budget?: number }): { block: string; log: string[] } {
  const head = "【Logo 设计 · 先定方向再画图，纯黑也要认得出（强制）】";
  const body = [
    "Logo 的成败不在特效：一句话说得清、纯黑也认得出、16px 也不糊，三条缺一不可。",
    "1. 先把需求压成 3–5 个身份属性 + 1 个识别目标（行业 / 人群 / 气质 / 必用文字 / 使用场景 / 禁忌）；信息缺失按最合理假设直接做，并在页面顶部写明假设。",
    "2. 排俗套：先列出这个行业人人都用的图形和用户给的参考，新方案必须避开；禁止描摹现成标志或交近似稿。",
    "3. 出 2–3 个想法明显不同的方向（换想法，不是换配色），每个一句话讲清「想法 + 图形逻辑 + 字体气质」。结构从字标 / 字母标 / 图形标 / 组合标（横竖两种锁定）/ 徽章里选。",
    "4. 纯黑验证：先用单色平涂画出来，认不出就重画；不许靠渐变、纹理、样机图补救。",
    "5. 压力测试：16px / 32px、单色、反白（深底）、中英文组合逐项过；过了才定留白、最小尺寸、标准色与误用示例。",
    '6. 交付纯矢量 SVG：只用 path / circle / rect / polygon；不内嵌位图，不用 filter 模糊与投影；根节点只写 viewBox="0 0 512 512"，不写 width/height；颜色不超过 3 个；每个变体用不同的 id 前缀。',
    "7. 四套变体缺一不可：全彩 / 单色（黑）/ 反白（白，配深底）/ 图标（favicon 与 APP 图标）。文字只用系统字体，页面注明「商用前请把文字转成曲线」。",
    "8. 页面：每个方向一屏（512 大图 → 256/64/32/16 四档缩略 → 四套变体 → 设计说明），每个 SVG 带「下载 SVG」「下载 PNG」按钮；写明「商标是否可用需另行检索，本页不做商标判断」。",
  ].join("\n");
  const budget = input?.budget ?? LOGO_BUDGET;
  let block = `${head}\n${body}`;
  const log = [`Logo 设计：已自动挂载 ${LOGO_SKILL} 铁律（${block.length} 字）`];
  if (block.length > budget) {
    block = block.slice(0, budget) + `\n…（完整方法论见技能 ${LOGO_SKILL}）`;
    log.push(`Logo 铁律超出预算 ${budget} 字，已截断`);
  }
  return { block, log };
}

/** 读盘出口：只有 Logo / 标志任务才挂；不依赖技能是否安装（内置蒸馏始终可用），其余任务零注入。 */
export async function loadLogoMount(
  raw: string,
  opts?: { budget?: number },
): Promise<{ block: string; log: string[] }> {
  if (!shouldMountLogo({ requirement: raw })) {
    return { block: "", log: [] };
  }
  return composeLogoBlock({ budget: opts?.budget });
}

// ---------- 现代 Web 规范（MWG）：网页类任务默认自动挂载 ----------
//
// 目的：把 MWG（Modern Web Guidance）变成 @Coder 的强制前端心智——
// 无障碍焦点管理、原生 <dialog>、prefers-reduced-motion、flex/grid 布局、
// 可点元素必须是 button/a、零外链单文件。
// 技能文件：skills/modern-web-expert.md（存在则挂全文节选；不存在则用内置蒸馏，行为不降级）。

export const MODERN_WEB_SKILL = "modern-web-expert";

const MODERN_WEB_RE =
  /(大屏|看板|仪表盘|驾驶舱|数据可视化|信息图|落地页|着陆页|官网|门户|首页|网页|页面|h5|html|前端|界面|表单|弹窗|模态|交互|dashboard|landing\s*page|web\s*ui)/i;

/** 是否该自动挂 MWG（纯函数，单测直接喂参数） */
export function shouldMountModernWeb(ctx: { language?: string; requirement?: string }): boolean {
  const text = (ctx.requirement ?? "").trim();
  const tags = parseLeadingTags(text).map((t) => t.toLowerCase());
  if (tags.some((t) => t === "mwg" || t === MODERN_WEB_SKILL)) return true;
  if (isUiLanguage(ctx.language)) return true;
  return !!text && MODERN_WEB_RE.test(text);
}

const MWG_BUDGET = 1400;

/** 内置蒸馏（技能文件缺失时的托底，与 skills/modern-web-expert.md 同口径） */
export function composeModernWebBlock(input: { skill?: string; budget?: number }): {
  block: string;
  log: string[];
} {
  const head = "【现代 Web 规范 · MWG（强制）】以下不是建议，是交付门禁；违反任一条会被平台打回。";
  const body = [
    "1. 可点击只用 <button> / <a href>；禁止 <div onclick> / <span onclick> / 内联 on* 属性，事件统一 addEventListener（可用委托 + closest()）。键盘 Tab 能到、Enter/Space 能触发、focus-visible 可见。",
    "2. 弹窗/抽屉/遮罩一律用原生 <dialog> + showModal()：自带焦点陷阱、Esc 关闭、背景隔离；关闭后焦点必须回到触发元素；遮罩用 ::backdrop。禁止手写 class=modal 遮罩。",
    "3. 所有 animation / transition 必须尊重 prefers-reduced-motion：放进 @media (prefers-reduced-motion: no-preference)，或在 reduce 分支里置 0；无限循环动画必须可关；数字滚动给静止终值。",
    "4. 布局只用 flex / grid + gap / minmax；禁止 float、table 布局、绝对定位拼版；过渡只动 transform / opacity，不动 width/height/top/left。",
    "5. 间距字阶用 rem / clamp()；颜色用 oklch()/light-dark()/color-scheme 并保证对比度 ≥ 4.5:1；圆角阴影描边走 CSS 变量令牌。",
    "6. 结构：<!DOCTYPE html>、lang、viewport meta、<title> 齐全；一个 h1 且层级不跳；语义标签优先；装饰图形 aria-hidden。",
    "7. 表单：每个输入配 label（或包裹式），给 type 与 autocomplete，错误用 aria-live=\"polite\" 播报。",
    "8. 产物必须单文件离线：零外链（CDN/字体/图床全禁）；图片给 loading=\"lazy\" + aspect-ratio；列表超 200 行要分页或虚拟化。",
    "9. 四态齐全（loading / empty / error / success），每态真实文案；不许只做成功态。",
  ].join("\n");
  let block = `${head}\n${body}`;
  const log = [`MWG（${input.skill ?? MODERN_WEB_SKILL}）已挂载为 @Coder 前端心智（${block.length} 字）`];
  const budget = input.budget ?? MWG_BUDGET;
  if (block.length > budget) {
    block = block.slice(0, budget) + "\n…（完整规范见 skills/modern-web-expert.md）";
    log.push(`MWG 超出预算 ${budget} 字，已截断保留核心规则`);
  }
  return { block, log };
}

/** 读盘出口：网页任务 → 优先挂 skills/modern-web-expert.md 正文，读不到用内置蒸馏。 */
export async function loadModernWebMount(
  raw: string,
  opts?: { language?: string; budget?: number },
  deps: {
    readSkill: (id: string) => Promise<string>;
  } = { readSkill: (id) => api.readSkill(id) },
): Promise<{ block: string; log: string[] }> {
  if (!shouldMountModernWeb({ language: opts?.language, requirement: raw })) return { block: "", log: [] };
  try {
    const entry = await deps.readSkill(MODERN_WEB_SKILL);
    if (entry.trim()) {
      const budget = opts?.budget ?? MWG_BUDGET;
      const clipped = entry.length > budget ? `${entry.slice(0, budget)}\n…（已截断）` : entry;
      return {
        block: `【现代 Web 规范 · MWG（强制门禁，来源 skills/${MODERN_WEB_SKILL}.md）】\n${clipped}`,
        log: [`已挂载 ${MODERN_WEB_SKILL}.md 作为 @Coder 前端心智（${entry.length} 字）`],
      };
    }
  } catch {
    // 技能文件没装：用内置蒸馏托底，不阻断
  }
  const fallback = composeModernWebBlock({ budget: opts?.budget });
  fallback.log.push(`skills/${MODERN_WEB_SKILL}.md 未安装，已使用内置 MWG 铁律托底`);
  return fallback;
}

// ---------- 点名已安装技能（@任意已装技能）：全文本标签识别 ----------
//
// V8.5.1：用户不需要把 @ 写在开头。凡是输入里出现 @<已安装技能名>（含句中、多个），
// 就把该技能的入口正文节选挂进 prompt。只认已安装的技能（白名单来自 skills store），
// 未知 @ 一律忽略（平台有员工命名空间，不能把 @张三 当成技能）。
//
// 注意：dev-expert-pro / uizze-ui 有专属挂载逻辑，这里跳过，避免两份内容互相打脸。

const TAGGED_BUDGET = 900;

export async function loadTaggedSkillBlock(
  raw: string,
  knownSkills: string[],
  deps: {
    readSkill: (id: string) => Promise<string>;
  } = { readSkill: (id) => api.readSkill(id) },
): Promise<{ block: string; log: string[] }> {
  const skip = new Set([EXPERT_SKILL, EXPERT_SKILL_EXT, UI_SKILL, UI_SKILL_EXT]);
  const tags = parseAllTags(raw);
  const hit = tags
    .map((t) => knownSkills.find((n) => n.toLowerCase() === t.toLowerCase() || n.toLowerCase() === `ext__${t.toLowerCase()}`))
    .filter((n): n is string => !!n && !skip.has(n));
  if (!hit.length) return { block: "", log: [] };
  const parts: string[] = [];
  const log: string[] = [];
  for (const name of hit.slice(0, 2)) {
    try {
      const body = await deps.readSkill(name);
      if (!body.trim()) continue;
      parts.push(`【点名技能 · ${name}】\n${clipText(body, TAGGED_BUDGET)}`);
      log.push(`已按 @${name} 挂载技能入口（${body.length} 字，节选 ${Math.min(body.length, TAGGED_BUDGET)} 字）`);
    } catch {
      log.push(`@${name} 读取失败，已跳过（不阻断任务）`);
    }
  }
  if (!parts.length) return { block: "", log };
  const block = `【用户点名技能】以下内容由用户 @ 指定，与本轮任务直接相关，优先按其规范执行：\n${parts.join("\n\n")}`;
  return { block, log };
}

/**
 * skillRoute.json 自动命中（用户没打 @）：只处理 mode=prompt-mount 且不是
 * dev-expert-pro / uizze-ui（这两个有专属挂载逻辑，避免重复注入两份内容）。
 */
export async function loadRoutedSkillBlock(
  raw: string,
  knownSkills: string[],
  deps: {
    readSkill: (id: string) => Promise<string>;
  } = { readSkill: (id) => api.readSkill(id) },
): Promise<{ block: string; log: string[]; id: string }> {
  const routed = matchSkillRoute(raw, knownSkills);
  if (!routed || routed.mode !== "prompt-mount") return { block: "", log: [], id: "" };
  if (routed.id === EXPERT_SKILL || routed.id === UI_SKILL) return { block: "", log: [], id: "" };
  for (const id of [routed.id, `ext__${routed.id}`]) {
    try {
      const body = await deps.readSkill(id);
      if (!body.trim()) continue;
      // 路由类技能（如 gamedev_router 的引擎指纹表 + 79 条索引）需要比 900 字更长的入口，
      // 由 skillRoute.json 的 budget 字段单独放宽；其余技能维持原护栏。
      const budget =
        typeof routed.budget === "number" && routed.budget > 0 ? routed.budget : TAGGED_BUDGET;
      const block = `【技能自动命中 · ${routed.title}（${id}，触发词：${[...routed.strong, ...routed.weak].slice(0, 3).join("/")}）】\n${clipText(body, budget)}`;
      return {
        block,
        log: [`需求命中第三方技能 ${id}（得分 ${routed.score}），已自动挂载入口节选`],
        id,
      };
    } catch {
      continue;
    }
  }
  return { block: "", log: [`命中第三方技能 ${routed.id} 但读取失败，已跳过`], id: "" };
}
