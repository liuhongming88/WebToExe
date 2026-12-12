// 员工注册表 + @员工 路由（第三战役 · P1 @解析器 / P2 路由执行器）。
//
// 对齐 P0 协议 §7（docs/multimodal-protocol-v1.md）：
//   - 员工 id 基准 = app/public/agent_registry.json 的 agents.<id> 键（实测 6 个 Agent）
//   - 中文名别名 = agents.<id>.name（精确匹配 + 去「 Agent/专家」后缀的别名匹配 + 模糊候选）
//   - parseEmployeeMention(text) → { employeeId, rest } | { employeeId: null, rest: null }（未命中 → @not_found）
//   - 路由规则：Expert → 专家会话；Agent → 对应 agent 流水线（走总控 orchestrator.dispatch）；
//     Plugin → 插件方法（pluginStore.runPlugin）；路由失败 → 降级总控调度，明确提示不静默。
//   - 防死循环：@ 嵌套 @ 上限 1 层（runEmployeeCommand 是唯一重入点，仅由发送入口调用一次）。
import { defineStore } from "pinia";
import { errMsg } from "../api/invoke";
import { useChatStore } from "./chat";
import { useLogStore } from "./log";
import { usePluginStore } from "./pluginStore";
import { useExpertsStore } from "./experts";
import { resolvePersona } from "../utils/personaFile";
import { ROLE_LABELS, ROLE_TAGS } from "../utils/skillMount";
import type { IntentTaskDraft } from "../utils/intentUnderstanding";
import type { TaskStepAssignment } from "./taskGraph";

/** 员工类型：内置 Agent（agent_registry.json）/ 专家（Expert 中心）/ 插件（PluginAgent） */
export type EmployeeKind = "agent" | "expert" | "plugin";

/** 员工元数据（@ 菜单候选与路由用） */
export interface EmployeeMeta {
  /** 员工 id（与 agent_registry.json agents.<id> 键 / 插件 id 对齐） */
  id: string;
  /** 展示名（中文名或插件名） */
  name: string;
  kind: EmployeeKind;
  /** 角色/职责说明（@ 菜单副标题） */
  role?: string;
  /** 子标签（插件类型 / 内置标记 / 部门名） */
  sub?: string;
  /** 组织层级：L0 总控 / L1 职能部门 / L2 专家 / L3 执行工人 / L4 插件员工（团队页展示用） */
  layer?: string;
  /** 所属部门（团队页分组展示用） */
  dept?: string;
  /** 额外可 @ 匹配的别名（来自 agent_registry.json aliases） */
  aliases?: string[];
  /** 岗位人设：协作室独立调用时注入，不再只用于 @ 路由 */
  persona?: string;
  /** 岗位声明的输入 / 输出契约（agent_registry.json / experts.json） */
  inputs?: string[];
  outputs?: string[];
  /** 专家绑定的技能集；Agent 对应 registry builtins */
  skills?: string[];
  /** 注册表声明的执行边界；结构化分派据此禁止越权写盘 */
  permissions?: {
    writeFiles?: boolean;
    execute?: boolean;
    dispatch?: boolean;
    kill?: boolean;
  };
}

/** @ 解析结果（P0 §7.2） */
export interface MentionParse {
  /** 命中的员工规范 id；未命中为 null */
  employeeId: string | null;
  /** 去掉 @<员工> 前缀后的剩余指令（trim 后可为空串）；未命中为 null */
  rest: string | null;
}

/** @ 高亮分段（渲染用） */
export interface MentionSegment {
  text: string;
  mention: boolean;
}

/** 员工清单（getter 聚合结果类型） */
export interface EmployeeList {
  agents: EmployeeMeta[];
  experts: EmployeeMeta[];
  plugins: EmployeeMeta[];
}

/** agent_registry.json 结构（只取本模块关心的字段） */
interface RegistryDoc {
  version?: string;
  agents?: Record<
    string,
    {
      id?: string;
      name?: string;
      role?: string;
      layer?: string;
      dept?: string;
      aliases?: string[];
      persona?: string;
      inputs?: string[];
      outputs?: string[];
      builtins?: string[];
      permissions?: Record<string, boolean>;
    }
  >;
}

/** 单条专家声明（内置 experts.json / 导入 experts.ext.json 共用） */
export interface ExpertDocEntry {
  id?: string;
  name?: string;
  role?: string;
  prompt?: string;
  skills?: string[];
  tags?: string[];
  /** 额外 @ 别名（导入专家用于抹掉空格/·/括号，让 @ 能打出来） */
  aliases?: string[];
  inputs?: string[];
  outputs?: string[];
}

/** experts.json 结构：专家中心（内置专家人设，可被 @ 召唤） */
export interface ExpertsDoc {
  version?: string;
  experts?: Record<string, ExpertDocEntry>;
}

/**
 * 合并多份专家清单：内置 experts.json 在前、导入 experts.ext.json 在后。
 * 同 id 或同名时保留先出现的（内置优先）；prompt 一并合并去重。
 * 纯函数，供 loadEmployees 与单测复用。
 */
export function mergeExpertDocs(docs: Array<ExpertsDoc | null | undefined>): {
  experts: EmployeeMeta[];
  prompts: Record<string, string>;
} {
  const seenId = new Set<string>();
  const seenName = new Set<string>();
  const experts: EmployeeMeta[] = [];
  const prompts: Record<string, string> = {};
  for (const doc of docs) {
    for (const [key, e] of Object.entries(doc?.experts ?? {})) {
      const id = (e?.id ?? key).trim();
      const name = (e?.name ?? id).trim();
      if (!id || !name || seenId.has(id) || seenName.has(name)) continue;
      seenId.add(id);
      seenName.add(name);
      if (e?.prompt) prompts[id] = e.prompt;
      experts.push({
        id,
        name,
        kind: "expert",
        role: e?.role ?? "专家",
        sub: e?.tags?.length ? e.tags.join(" · ") : "专家",
        layer: "L2",
        // 导入专家按垂类分池（专家池 · 编程开发），内置专家保持「专家池」
        dept: e?.tags?.[0] ? `专家池 · ${e.tags[0]}` : "专家池",
        aliases: (e?.aliases ?? []).filter(Boolean),
        persona: e?.prompt ?? "",
        inputs: e?.inputs ?? ["task", "shared_context"],
        outputs: e?.outputs ?? ["deliverable", "evidence", "risks", "recommendation", "confidence"],
        skills: (e?.skills ?? []).filter(Boolean),
      });
    }
  }
  return { experts, prompts };
}

/** 中文名别名：去掉「 Agent / 专家 / Agent」等后缀，得到 `@技能调度` 这类可打简称 */
export function nameAlias(name: string): string {
  return (name || "").replace(/\s*(Agent|代理|专家|Assistant|助手)$/i, "").trim() || name;
}

/**
 * @ 菜单展示与插入使用的 token。
 *
 * 导入专家的名称可能含空格 / `·` / 括号，`@` 语法读不出来；
 * 这类专家在导入时生成了可解析别名，这里**优先用显式别名**，
 * 否则回落到 nameAlias（如 @编程），最后才是 id。
 * 菜单显示与 insertMention 必须共用本函数，避免「看到的是 A、插进去的是 B」。
 */
export function mentionToken(e: { id?: string; name: string; aliases?: string[] }): string {
  const explicit = (e.aliases ?? [])
    .map((a) => (a || "").trim())
    .find((a) => a && /^[\w\u4e00-\u9fa5-]+$/.test(a));
  return explicit || nameAlias(e.name) || e.id || "";
}

/** 单个员工的可匹配键集合（id + name + 别名 + registry aliases），供解析/候选复用 */
function matchKeys(e: EmployeeMeta): string[] {
  return [
    ...new Set(
      [e.id, e.name, nameAlias(e.name), ...(e.aliases ?? [])]
        .map((s) => (s || "").trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * 语法解析：从文本开头提取 `@<token> <rest>`。
 * 纯语法层——不感知员工清单，token 可能是 id、中文名或未知串。
 * 未命中（不以 @ 开头 / token 为空）→ { token: null, rest: "" }。
 */
export function matchMention(text: string): { token: string | null; rest: string } {
  const t = (text || "").trim();
  const m = /^@([\w\u4e00-\u9fa5-]+)\s*(.*)$/.exec(t);
  if (!m) return { token: null, rest: "" };
  return { token: m[1], rest: m[2].trim() };
}

/**
 * 解析员工：token → 规范员工 id。
 * 匹配优先级：id 精确（大小写不敏感）→ name 精确 → 中文名别名精确。
 * 未命中 → null（调用方走 @not_found 友好提示 + 回退总控）。
 */
/**
 * 岗位同义词：用户习惯用 @Coder / @Dev / @QA / @UI 这类西式叫法，
 * 名册里只有中文别名，直接精确匹配必然「未命中 → 回退总控」，指令就像没听懂。
 * 这里把常见叫法映射到已有岗位 id；映射不到再退回名字包含匹配。
 */
const ROLE_SYNONYMS: Record<string, string> = {
  // @Architect 不是「写码岗」，落到拆需求/出方案岗（只读、不写盘、不编译）
  architect: "requirement_analyst",
  architecture: "requirement_analyst",
  "架构师": "requirement_analyst",
  "架构": "requirement_analyst",
  "方案": "requirement_analyst",
  plan: "requirement_analyst",
  planner: "requirement_analyst",
  coder: "executor_agent",
  dev: "executor_agent",
  developer: "executor_agent",
  engineer: "executor_agent",
  程序员: "executor_agent",
  码农: "executor_agent",
  写码: "executor_agent",
  开发: "executor_agent",
  编程: "executor_agent",
  qa: "reviewer_agent",
  test: "reviewer_agent",
  tester: "reviewer_agent",
  验收: "reviewer_agent",
  测试: "reviewer_agent",
  ui: "skill_agent",
  design: "skill_agent",
  designer: "skill_agent",
  界面: "skill_agent",
  视觉: "skill_agent",
  doc: "skill_agent",
  docs: "skill_agent",
  pdf: "skill_agent",
  文档: "skill_agent",
  data: "skill_agent",
  dashboard: "skill_agent",
  大屏: "skill_agent",
  看板: "skill_agent",
  plugin: "skill_agent",
  skill: "skill_agent",
  插件: "skill_agent",
  技能: "skill_agent",
  boss: "orchestrator_agent",
  ceo: "orchestrator_agent",
  pm: "executor_agent",
  env: "dep_fetch",
  环境: "dep_fetch",
  bug: "healer_agent",
  healer: "healer_agent",
  heal: "healer_agent",
  fixer: "healer_agent",
  修复: "healer_agent",
  值班: "watch_agent",
  记忆: "memory_agent",
};

export function resolveMention(token: string, employees: readonly EmployeeMeta[]): EmployeeMeta | null {
  if (!token) return null;
  const t = token.trim().toLowerCase();
  const exact =
    employees.find((e) => e.id.toLowerCase() === t) ??
    employees.find((e) => e.name.trim().toLowerCase() === t) ??
    employees.find((e) => nameAlias(e.name).toLowerCase() === t) ??
    employees.find((e) => (e.aliases ?? []).some((a) => (a || "").trim().toLowerCase() === t)) ??
    null;
  if (exact) return exact;

  // 岗位同义词 → 岗位 id（@Coder 落到执行/开发岗，而不是「未命中回退总控」）
  const mapped = ROLE_SYNONYMS[t];
  if (mapped) {
    const byId = employees.find((e) => e.id.toLowerCase() === mapped);
    if (byId) return byId;
    const byAlias = employees.find((e) => (e.aliases ?? []).some((a) => (a || "").trim().toLowerCase() === t));
    if (byAlias) return byAlias;
  }

  // 名字包含匹配（@质检 → 质检部长；token 至少 2 字符，避免 @a 这种误命中）
  if (t.length >= 2) {
    const inc = employees.find((e) => matchKeys(e).some((k) => k.toLowerCase().includes(t)));
    if (inc) return inc;
  }
  return null;
}

/**
 * 完整解析（P0 §7.2 契约）：text → { employeeId, rest }。
 * 需传入员工清单；未命中 → { employeeId: null, rest: null }。
 */
export function parseEmployeeMention(text: string, employees: EmployeeMeta[]): MentionParse {
  const m = matchMention(text);
  if (!m.token) return { employeeId: null, rest: null };
  const emp = resolveMention(m.token, employees);
  if (!emp) return { employeeId: null, rest: null };
  return { employeeId: emp.id, rest: m.rest };
}

export const STRUCTURED_ANALYSIS_TOOLS = ["list_dir", "read_file", "grep", "probe_command", "finish"] as const;
export const STRUCTURED_OUTPUT_TOOLS = ["list_dir", "read_file", "grep", "write_text", "finish"] as const;

function isAnalysisDraft(draft: IntentTaskDraft): boolean {
  if (/^(analyze|analysis|research|investigate)$/i.test(draft.action?.trim() ?? "")) return true;
  return !(draft.outputs?.length) && /分析|调研|研究|审查/.test(`${draft.title}\n${draft.goal}`);
}

function preferredAnalysisOwner(draft: IntentTaskDraft): string {
  const text = `${draft.action ?? ""}\n${draft.title}\n${draft.goal}`;
  if (/需求|澄清|requirement/i.test(text)) return "requirement_analyst";
  if (/意图|语义|intent/i.test(text)) return "intent_understanding_agent";
  return "reviewer_agent";
}

/** 能力 + 输出契约 + 工具权限三重校验；显式负责人不满足时绝不改派。 */
function supportsStructuredDraft(emp: EmployeeMeta, draft: IntentTaskDraft, analysis: boolean): boolean {
  if (emp.kind !== "agent") return false;
  // 执行岗（writeFiles=true：executor_agent / game_executor / dashboard_executor 等）可承接
  // 任何产物步；显式 @执行 分派时连分析步也放行（用户锁定执行岗，不允许静默改派）。
  if (!analysis || emp.permissions?.writeFiles === true) {
    return emp.permissions?.writeFiles === true;
  }
  if (emp.id !== preferredAnalysisOwner(draft)) return false;
  const requiredOutputs: Record<string, string[]> = {
    reviewer_agent: ["review_verdict", "root_cause"],
    requirement_analyst: ["requirement_spec"],
    intent_understanding_agent: ["intent_ir"],
  };
  return (requiredOutputs[emp.id] ?? []).some((output) => emp.outputs?.includes(output));
}

/**
 * 把真实意图草稿分派给员工。自动分派可在同能力候选人中选择；显式 @员工 锁定全部步骤，
 * 任一步越权都会在执行前阻塞整张运行，避免先做一半再换人。
 *
 * 【意图洞察员进链 · 2026-11-30】`domain`（副脑理解的功能域）用于产物步选执行员工：
 * game→game_executor（游戏岗）、data→dashboard_executor（大屏岗）、tool→executor_agent（默认）。
 * 意图理解（主脑 100%）现在真正决定「派给谁干」，不再是所有产物步一律 execuitor_agent。
 */
export function planStructuredTaskAssignments(
  tasks: readonly IntentTaskDraft[],
  sourceText: string,
  employees: readonly EmployeeMeta[],
  domain?: string,
): Record<string, TaskStepAssignment> {
  const mention = matchMention(sourceText);
  const explicit = mention.token ? resolveMention(mention.token, employees) : null;
  const assignments: Record<string, TaskStepAssignment> = {};

  // 领域执行岗映射：副脑 domain → 优先执行员工 id（不存在则回退 executor_agent）
  const DOMAIN_EXECUTOR: Record<string, string> = {
    game: "game_executor",
    data: "dashboard_executor",
    tool: "executor_agent",
    network: "executor_agent",
    vision: "executor_agent",
    audio: "executor_agent",
  };
  const execForDomain = (d?: string): string => {
    const want = (d ?? "").trim().toLowerCase();
    const id = DOMAIN_EXECUTOR[want] ?? "executor_agent";
    return id;
  };

  if (mention.token) {
    const unsupported = tasks.find((draft) => {
      const analysis = isAnalysisDraft(draft);
      return !explicit || !supportsStructuredDraft(explicit, draft, analysis);
    });
    const error = !explicit
      ? `显式指定员工 @${mention.token} 不存在或当前不可用，已停止且不改派`
      : unsupported
        ? `员工「${explicit.name}」不具备步骤 ${unsupported.id || unsupported.title} 所需的能力、I/O 契约或工具权限，已停止且不改派`
        : undefined;
    for (const [index, draft] of tasks.entries()) {
      const analysis = isAnalysisDraft(draft);
      assignments[draft.id?.trim() || `step-${index + 1}`] = {
        owner: explicit?.id ?? mention.token,
        ownerLocked: true,
        allowedTools: error ? [] : [...(analysis ? STRUCTURED_ANALYSIS_TOOLS : STRUCTURED_OUTPUT_TOOLS)],
        blockedReason: error,
      };
    }
    return assignments;
  }

  for (const [index, draft] of tasks.entries()) {
    const analysis = isAnalysisDraft(draft);
    // 【意图洞察员进链】产物步按副脑 domain 选执行员工（game→游戏岗、data→大屏岗）；
    // 领域岗不存在/不满足校验则回退 executor_agent（supportsStructuredDraft 会兜住）。
    const preferred = analysis
      ? preferredAnalysisOwner(draft)
      : execForDomain(domain ?? "");
    const candidates = analysis
      ? [preferred, "executor_agent"]
      : [preferred, "executor_agent"];
    const owner = candidates
      .map((id) => employees.find((emp) => emp.id === id))
      .find((emp): emp is EmployeeMeta => Boolean(emp && supportsStructuredDraft(emp, draft, analysis)));
    const id = draft.id?.trim() || `step-${index + 1}`;
    assignments[id] = {
      owner: owner?.id ?? preferred,
      ownerLocked: false,
      allowedTools: owner ? [...(analysis ? STRUCTURED_ANALYSIS_TOOLS : STRUCTURED_OUTPUT_TOOLS)] : [],
      blockedReason: owner ? undefined : `步骤 ${id} 没有满足能力、I/O 与工具权限的可用员工`,
    };
  }
  return assignments;
}

/** 当前正在输入的 @ 前缀（@ 后的子串）；非 @ 输入 / 前缀含空格 → null */
export function activeMentionToken(input: string): string | null {
  const t = input || "";
  const at = t.lastIndexOf("@");
  if (at < 0) return null;
  // @ 必须位于词首（行首或前一个字符是空白），否则是邮箱等普通文本里的 @
  if (at > 0 && !/\s/.test(t[at - 1])) return null;
  const prefix = t.slice(at + 1);
  if (prefix.includes(" ")) return null; // 已输入完整 token + 空格，关闭候选
  return prefix;
}

/** 层级排序权重：L0 总控 → L1 部门/直属 → L2 专家 → L3 工人 → L4 插件 */
const LAYER_ORDER: Record<string, number> = { L0: 0, L1: 1, L2: 2, L3: 3, L4: 4 };

/** 员工层级序（无 layer 字段的旧数据按 L1 处理） */
export function layerRank(e: EmployeeMeta): number {
  return LAYER_ORDER[e.layer ?? "L1"] ?? 5;
}

/**
 * @ 菜单候选：按当前输入的前缀过滤（id / name / 中文别名 模糊匹配）。
 * 纯函数，供组件与单测复用；最多返回 limit 条。
 *
 * 排序口径（2026-11-18 用户反馈「打 @ 看不到专家」后修正）：
 * - 打空 @ 时按层级给名单（总控 → 部门 → 专家 → 插件），而不是按注册顺序截前 8 条
 *   —— 原来专家排在 11 个 Agent 之后，永远挤不进首屏，用户以为没有专家可选。
 * - 有前缀时「前缀命中 > 包含命中」，同分再按层级，保证 @需 先出需求分析师而不是插件。
 */
export function mentionCandidates(input: string, employees: EmployeeMeta[], limit = 16): EmployeeMeta[] {
  const prefix = activeMentionToken(input);
  if (prefix === null) return [];
  const q = prefix.trim().toLowerCase();
  const byLayer = [...employees].sort((a, b) => layerRank(a) - layerRank(b));
  if (!q) return byLayer.slice(0, limit);
  const scored = byLayer
    .map((e) => {
      const keys = matchKeys(e);
      // 前缀命中 > 包含命中
      const score = keys.some((k) => k.toLowerCase().startsWith(q)) ? 2 : keys.some((k) => k.toLowerCase().includes(q)) ? 1 : 0;
      return { e, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || layerRank(a.e) - layerRank(b.e));
  return scored.slice(0, limit).map((x) => x.e);
}

/** 正则转义（员工 id / 名可能含 - 等特殊字符） */
function escRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * @ 高亮分段：把文本按已知员工提及（@id / @中文名 / @别名）切成高亮/普通段。
 * 纯函数；token 按长度降序，避免短 token 先匹配吃掉长 token 的前缀。
 */
export function highlightMentions(text: string, employees: EmployeeMeta[]): MentionSegment[] {
  if (!text) return [];
  const tokens = [...new Set(employees.flatMap(matchKeys))].sort((a, b) => b.length - a.length);
  if (!tokens.length) return [{ text, mention: false }];
  const re = new RegExp(`@(${tokens.map(escRe).join("|")})(?![\\w\\u4e00-\\u9fa5-])`, "g");
  const segments: MentionSegment[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) segments.push({ text: text.slice(last, m.index), mention: false });
    segments.push({ text: m[0], mention: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) segments.push({ text: text.slice(last), mention: false });
  return segments;
}

/**
 * ── 岗位动作表（如臂指使的核心） ──
 *
 * 痛点：改造前 `routeEmployee` 把所有 agent 型员工一律汇入 `orchestrator.dispatch`，
 * 于是 @需求 / @质检 / @风控 / @后勤 除了气泡上换个称呼，行为完全一样 —— 「指谁谁来干」
 * 在这里断了。下表给每个部门一个**确定性的自己那一摊**（默认只读：查状态 / 出结论，
 * 不写盘、不编译、不烧 token）；只有 @总控 和 @执行 才把活交回完整流水线。
 */
export const STATION_DUTY: Record<string, string> = {
  orchestrator_agent: "总控：分类 + 派发整条流水线",
  requirement_analyst: "拆需求：子任务 / 任务级 / 验收清单（不写码）",
  intent_understanding_agent: "懂人话：把口语整理成意图 IR 与缺口清单（不写码）",
  skill_agent: "配技能：列已装技能并挑最合适的那把",
  dep_fetch: "查环境：工具链与依赖现状（缺什么一目了然）",
  executor_agent: "开工：走完整写作 / 编译流水线",
  game_executor: "开工（游戏域）：按副脑 domain=game 分派到岗，走完整写作 / 编译流水线",
  dashboard_executor: "开工（大屏域）：按副脑 domain=data 分派到岗，走完整写作 / 编译流水线",
  reviewer_agent: "审代码：对给定代码或报错做静态审查",
  guardian_agent: "报风控：熔断 / 卡死 / 重复报错现状",
  healer_agent: "查自举：环境体检 + 可修项清单（不自动改盘）",
  memory_agent: "翻档案：偏好 / 经验 / 环境三本记忆库",
  watch_agent: "出值班摘要：办公室在办 + 今日信号 + 首要建议",
  web_ai_manager_agent: "查对话链路：网页通道状态与最近异常",
  mode_scout_agent: "看情境：当前模式 / 通道口径 / 这份需求该走哪条路",
};

/** 该员工是否自己办岗位动作（false = 交回总控流水线，只有总控/执行岗交回） */
export function stationHandlesOwn(id: string): boolean {
  if (!STATION_DUTY[id]) return false;
  // 执行岗（项目经理 + 领域执行岗）与总控交回完整流水线，其余部门自办
  return id !== "orchestrator_agent" && id !== "executor_agent" && id !== "game_executor" && id !== "dashboard_executor";
}

/**
 * 岗位动作执行器：命中返回给用户的文本，未命中（该交给流水线）返回 null。
 * 所有分支都是只读探查，失败也返回一句人话，绝不静默。
 */
async function runStation(emp: EmployeeMeta, target: string): Promise<string | null> {
  const t = (target || "").trim();
  const alias = nameAlias(emp.name) || emp.id;
  try {
    // ⓪ 情境参谋：先报「现在什么模式 / 该走哪条通道」，只读不派单
    if (emp.id === "mode_scout_agent") {
      const { scoutBriefFor } = await import("./scout");
      const kid = await import("./kidmode");
      const dev = await import("./devmode");
      // #21：与主流程共用同一份模式判定 + 网页健康度，不再各拼一套口径
      const { useAgentStore } = await import("./agent");
      const brief = scoutBriefFor({
        text: t,
        devEnabled: dev.useDevmodeStore().enabled,
        kidEnabled: kid.useKidmodeStore().enabled,
        webHealthy: !useAgentStore().captchaPending,
      });
      return [
        `【情境参谋 · ${brief.mode} 模式】${brief.note}`,
        `通道=${brief.channel} · 路线=${brief.route} · 任务级=${brief.taskClass}${
          brief.mustClarify ? " · 需先澄清" : ""
        }`,
        `硬约束：\n${brief.constraints.map((c) => `  · ${c}`).join("\n")}`,
        t ? "" : "用法：@情境 <你的需求>，我给你这份需求的模式口径与该走的通道。",
      ]
        .filter(Boolean)
        .join("\n");
    }

    // ① 意图理解专家：只把口语翻译成 Intent IR，不写码、不派单
    if (emp.id === "intent_understanding_agent") {
      if (!t) {
        return "意图理解在线。把用户原话发我，我输出：动作 / 目标 / 交付物 / 功能 / 约束 / 缺口 / 假设。";
      }
      const req = await import("./requirement");
      const { classifyIntent } = await import("../utils/intentClassifier");
      const { buildIntentEcho, resolveContrast } = await import("../utils/intentUnderstanding");
      const contrast = resolveContrast(t);
      const tech = req.detectTechIntent(contrast.text);
      const language =
        req.detectExplicitLanguage(contrast.text) ??
        (tech.intent === "h5" ? "html" : tech.intent === "cpp" ? "cpp" : "");
      const action = classifyIntent(contrast.text).action;
      const echo = buildIntentEcho({
        text: contrast.text,
        originalText: t,
        language,
        uiType: "",
        action,
      });
      return [
        `【意图 IR】动作=${action}｜目标=${echo.goal}`,
        `交付=${echo.deliverable || "未定"}｜功能=${echo.features.join("、") || "未说"}｜约束=${echo.constraints.join("、") || "无"}`,
        `缺口=${echo.missing.length ? echo.missing.join("、") : "无"}${
          echo.assumptions.length ? `｜假设=${echo.assumptions.join("；")}` : ""
        }`,
        contrast.excluded.length ? `已排除=${contrast.excluded.join("、")}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    }

    // ① 需求部：把一句话拆成能验收的活（不动代码）
    if (emp.id === "requirement_analyst") {
      const req = await import("./requirement");
      const orch = await import("./orchestrator");
      if (!t) {
        return "需求部在线。把要做的活按原话发我，我拆子任务、定任务级、出验收清单；写码交给 @执行。";
      }
      const subs = req.decomposeRequirement(t);
      const intent = req.classifyUserIntent(t);
      const task = orch.classifyTask(t);
      const accept =
        task === "ui"
          ? "窗口 1024×768 起无白屏、无控制台报错，关键交互（点击 / 输入 / 切换）都能走通"
          : task === "heavy"
            ? "先跑通最小链路（能出一次结果），再谈并发与性能"
            : "产出可运行文件并跑通至少 1 个用例，标准输出无乱码";
      const lines = [
        `【需求部 · 拆单】原话：${t}`,
        `判定：意图 ${intent} · 任务级 ${task}`,
        subs.length
          ? `拆成 ${subs.length} 个子任务：\n${subs.map((s, i) => `  ${i + 1}. ${s}`).join("\n")}`
          : "未识别出显式枚举 → 按单任务处理（要我拆细，请用 1. 2. 3. 列点）",
        `验收标准：${accept}`,
        "下一步：确认后 @执行 开工；要配技能喊 @技能；要体检环境喊 @后勤。",
      ];
      return lines.join("\n");
    }

    // ② 技术栈：把活和已装技能对上，避免「有刀不用」
    if (emp.id === "skill_agent") {
      const { api } = await import("../api/invoke");
      const skills = await api.getSkills().catch(() => []);
      if (!skills.length) {
        return "技能库为空：去「扩展中心 → 发现新技能」装（Gitee / GitHub 双源都能搜）。";
      }
      const names = skills.map((s) => s.name);
      if (!t) {
        return `技能库 ${skills.length} 把：${names.join("、")}。\n说一句要干的活，我挑最合适的那把并给调用姿势。`;
      }
      const hit = skills.filter((s) => {
        if (t.includes(s.name)) return true;
        const words = String(s.description || "")
          .split(/[，,。；;、/|（）()]/)
          .map((w) => w.trim())
          .filter((w) => w.length >= 2);
        return words.some((w) => t.includes(w));
      });
      return hit.length
        ? `【技能调度 · 匹配】任务「${t}」命中 ${hit.length} 把：\n${hit
            .map((s) => `  · ${s.name}（${s.language || "通用"}）${s.description ? `：${s.description.slice(0, 40)}` : ""}`)
            .join("\n")}\n用法：@执行 时在需求里点一下技能名即可锁定。`
        : `【技能调度 · 匹配】任务「${t}」暂无对口技能（库里 ${skills.length} 把：${names.slice(0, 8).join("、")}${skills.length > 8 ? "…" : ""}）。\n建议：直接 @执行 跑默认链路，或去「发现新技能」搜关键词装一把。`;
    }

    // ③ 后勤部：环境体检（缺什么、能不能直接编译）
    if (emp.id === "dep_fetch") {
      const { api } = await import("../api/invoke");
      const items = await api.envScan().catch(() => []);
      if (!items.length) return "环境体检无返回（后端未就绪，先看网关 127.0.0.1:8787 是否起）。";
      const miss = items.filter((i) => !i.present);
      return [
        `【后勤部 · 环境体检】${items.length} 项：就绪 ${items.length - miss.length}，缺失 ${miss.length}。`,
        miss.length
          ? `缺失：${miss.map((m) => `${m.id}（${m.kind === "toolchain" ? "工具链" : "库"}）`).join("、")}\n要装直接说「装 X」，或到扩展中心一键装。`
          : "全部就绪，可直接编译。",
      ].join("\n");
    }

    // ④ 质检部：只读审查（不动用户文件）
    if (emp.id === "reviewer_agent") {
      const { api } = await import("../api/invoke");
      if (!t) return "质检部在线。把代码或报错原文贴给我，我做静态审查（只读，不动你的文件）。";
      if (t.length < 20)
        return `样本太短（${t.length} 字），审查价值有限。贴完整报错或关键代码段（≥20 字）。`;
      const r = await api.reviewCode(t, t);
      return `【质检部 · 审查】${(r.advice || "无明确结论").trim()}\n（审核模型：${r.reviewer || "默认"}${r.usedBrain ? "，主脑已参与" : ""}）`;
    }

    // ⑤ 风控部：熔断 / 卡死 / 重复报错的真实计数
    if (emp.id === "guardian_agent") {
      const { useGuardianStore } = await import("./guardian");
      const g = useGuardianStore();
      return [
        "【风控部 · 现状】",
        `- 状态：${g.tripped ? `已熔断（${g.tripReason}）` : "未熔断"}`,
        `- 连续同错：${g.errorRepeat} 次（阈值 ${g.repeatTimes}）`,
        `- 长任务监控：${g.watching ? `${g.watching.label} 已 ${Math.round((Date.now() - g.watching.since) / 1000)}s` : "空闲"}`,
        `- 超时阈值：${Math.round(g.timeoutMs / 1000)}s`,
      ].join("\n");
    }

    // ⑥ 运维部：自举体检（只诊断，不擅自改盘）
    if (emp.id === "healer_agent") {
      const { api } = await import("../api/invoke");
      const { useGuardianStore } = await import("./guardian");
      const items = await api.envScan().catch(() => []);
      const miss = items.filter((i) => !i.present).map((i) => i.id);
      const g = useGuardianStore();
      return [
        "【运维部 · 自举体检】",
        `- 环境：${items.length ? `${items.length} 项中缺 ${miss.length} 项${miss.length ? `（${miss.join("、")}）` : ""}` : "体检无返回"}`,
        `- 风控：${g.tripped ? `已熔断（${g.tripReason}）` : "未熔断"}`,
        "- 我只会体检不会擅自动盘：" + (miss.length ? `要真修，说「@执行 修掉 ${miss[0]} 的安装问题」。` : "缺什么就补什么，其余无可修项。"),
      ].join("\n");
    }

    // ⑦ 档案部：三本记忆库（可按关键词检索）
    if (emp.id === "memory_agent") {
      const { api } = await import("../api/invoke");
      const m = await api.memoryLoad();
      const kw = t.replace(/^@\S+\s*/, "").trim();
      const fEnv = kw ? m.env.filter((e) => `${e.lib}${e.path}${e.project}`.includes(kw)) : m.env;
      const fFix = kw ? m.fixes.filter((f) => `${f.error}${f.fix}`.includes(kw)) : m.fixes;
      const fPref = kw ? m.prefs.filter((p) => `${p.key}${p.value}`.includes(kw)) : m.prefs;
      const lines = [
        `【档案部 · 记忆】偏好 ${m.prefs.length} / 踩坑修复 ${m.fixes.length} / 环境 ${m.env.length} 条`,
      ];
      if (kw)
        lines.push(
          `检索「${kw}」→ 偏好 ${fPref.length} / 修复 ${fFix.length} / 环境 ${fEnv.length} 条`,
        );
      const show = (label: string, rows: string[]) =>
        rows.length ? `\n${label}（最近 3 条）：\n${rows.join("\n")}` : "";
      lines.push(show("偏好", fPref.slice(-3).map((p) => `  · ${p.key} = ${p.value}`)));
      lines.push(show("踩坑", fFix.slice(-3).map((f) => `  · ${f.error.slice(0, 40)} → ${f.fix.slice(0, 40)}`)));
      lines.push(show("环境", fEnv.slice(-3).map((e) => `  · ${e.lib} → ${e.path}`)));
      if (!kw) lines.push("\n带关键词可精确检索，例：@记忆 编译。");
      return lines.join("\n");
    }

    // ⑧ 值班主任：办公室台账 + 今日信号 + 首要建议
    if (emp.id === "watch_agent") {
      const { useOfficeStore } = await import("./office");
      const { useWatchtowerStore } = await import("./watchtower");
      const o = useOfficeStore();
      const w = useWatchtowerStore();
      const line = w.summarize(o.openCount, o.blocked.length);
      const top3 = o.tickets.filter((x) => x.stage !== "done").slice(0, 3);
      return [
        "【值班员 · 摘要】" + line,
        top3.length
          ? `\n待办前 ${top3.length}：\n${top3.map((x) => `  · [${x.priority}] ${x.title}（${x.to || "未指派"}）`).join("\n")}`
          : "\n办公室暂无未结工单。",
        "\n我只提建议不派单：认领请到「🏛 团队专家 → 办公室」点【认领】。",
      ].join("\n");
    }

    // ⑨ 网页监工：对话链路状态（不实时抓网页，只看通道与最近异常）
    if (emp.id === "web_ai_manager_agent") {
      const { useAgentStore } = await import("./agent");
      const a = useAgentStore() as unknown as {
        reviewing?: boolean;
        apiFallbackBusy?: boolean;
      };
      const logs = useLogStore()
        .entries.slice(-80)
        .filter((l) => /网页|通道|iframe|站点|web/i.test(String(l.text || "")));
      const last3 = logs.slice(-3).map((l) => `  · [${l.tag}] ${String(l.text).slice(0, 60)}`);
      return [
        "【网页监工 · 链路状态】",
        `- 请求中：${a.reviewing ? "是（等网页回话）" : "否"}`,
        `- 备用通道忙碌：${a.apiFallbackBusy ? "是" : "否"}`,
        `- 近期通道日志 ${logs.length} 条${last3.length ? `：\n${last3.join("\n")}` : "（无异常）"}`,
        "- 按平台约定我不实时监控网页，只报通道体征；要深挖请把具体报错贴给 @质检。",
      ].join("\n");
    }
  } catch (e) {
    return `【@${alias}】岗位动作失败：${errMsg(e)}（已保留你的输入，可换 @执行 走流水线）`;
  }
  return null;
}

/** 名册加载在途 Promise：多个面板同时 onMounted 拉取时共用一次请求，不重复打 IPC/fetch */
let loadEmployeesInflight: Promise<void> | null = null;

export const useEmployeeStore = defineStore("employee", {

  state: () => ({
    agents: [] as EmployeeMeta[],
    experts: [] as EmployeeMeta[],
    plugins: [] as EmployeeMeta[],
    /** 专家人设提示词（id → prompt），@ 召唤时注入派发文本 */
    expertPrompts: {} as Record<string, string>,
    loaded: false,
    /** 名册加载中（面板据此弹「正在载入专家，请稍后！」，不再静默卡住） */
    loading: false,
    /** agent_registry.json 版本号（日志/排查用） */
    registryVersion: "",
    /** 上一次 @ 路由的完整回执文本（开发者模式终端等非对话流界面读它来显示结果） */
    lastResult: "",
  }),
  getters: {
    /** 全量员工清单（agents ∪ experts ∪ plugins） */
    all(state): EmployeeMeta[] {
      return [...state.agents, ...state.experts, ...state.plugins];
    },
  },
  actions: {
    /** 拉取员工清单（带 loading 态 + 在途去重）：面板切专家页时据此显示载入提示 */
    async loadEmployees(): Promise<void> {
      if (loadEmployeesInflight) return loadEmployeesInflight;
      this.loading = true;
      const store = this;
      loadEmployeesInflight = this.fetchEmployees().finally(() => {
        store.loading = false;
        loadEmployeesInflight = null;
      });
      return loadEmployeesInflight;
    },

    /** 实际拉取：agent_registry.json + 已装插件（enabled）+ 专家清单合并；幂等 */
    async fetchEmployees(): Promise<void> {
      // agent_registry.json：员工 id 基准（guardian.ts 同源加载模式）
      try {
        const res = await fetch(`${import.meta.env.BASE_URL}agent_registry.json`);
        if (res.ok) {
          const data = (await res.json()) as RegistryDoc;
          this.registryVersion = data.version ?? "";
          this.agents = Object.entries(data.agents ?? {}).map(([id, a]) => ({
            id: a?.id ?? id,
            name: a?.name ?? id,
            kind: "agent" as const,
            role: a?.role ?? "内置数字员工",
            sub: a?.layer === "L0" ? "总控" : a?.dept || "内置 Agent",
            layer: a?.layer ?? "L1",
            dept: a?.dept ?? "",
            aliases: a?.aliases ?? [],
            persona: a?.persona ?? "",
            inputs: a?.inputs ?? [],
            outputs: a?.outputs ?? [],
            skills: a?.builtins ?? [],
            permissions: { ...(a?.permissions ?? {}) },
          }));
        }
      } catch {
        // 读不到注册表：保留空 agents，插件/专家仍可参与路由
      }
      // 已装插件（PluginAgent）：仅启用项可被 @ 路由
      const pluginStore = usePluginStore();
      if (pluginStore.plugins.length === 0) {
        await pluginStore.fetchPlugins().catch(() => {});
      }
      this.plugins = pluginStore.plugins
        .filter((p) => p.enabled)
        .map((p) => ({
          id: p.id,
          name: p.name || p.id,
          kind: "plugin" as const,
          role: p.description || `插件（${p.type}）`,
          sub: p.type,
          layer: "L4",
          dept: "插件池",
        }));
      // 专家中心：内置 experts.json + 导入 experts.ext.json 合并（内置优先、同 id/同名去重）。
      // 导入文件由 scripts/import-desktop-experts.mjs 从桌面 SKILL/<专家>/SKILL.md 生成。
      try {
        const loadDoc = async (file: string): Promise<ExpertsDoc | null> => {
          try {
            const res = await fetch(`${import.meta.env.BASE_URL}${file}`);
            return res.ok ? ((await res.json()) as ExpertsDoc) : null;
          } catch {
            return null;
          }
        };
        const [baseDoc, extDoc] = await Promise.all([
          loadDoc("experts.json"),
          loadDoc("experts.ext.json"),
        ]);
        const merged = mergeExpertDocs([baseDoc, extDoc]);
        this.experts = merged.experts;
        this.expertPrompts = merged.prompts;
      } catch {
        // 读不到专家清单：不影响 Agent / 插件路由
      }
      this.loaded = true;
    },

    /** 按 token 解析员工（未命中 → null） */
    resolve(token: string): EmployeeMeta | null {
      return resolveMention(token, this.all);
    },

    /**
     * 员工路由执行器（P2）：按类型路由到 Expert / Agent / Plugin。
     * 返回给对话流回灌的文本；路由失败 → 降级总控调度并明确提示（不静默）。
     */
    async routeEmployee(emp: EmployeeMeta, rest: string): Promise<string> {
      const log = useLogStore();
      const target = rest.trim();
      // 回灌气泡用可 @ 的 token 标注员工身份（导入专家优先用显式别名）
      const alias = mentionToken(emp);
      try {
        // Agent → 先干自己那一摊（岗位化），只有总控/执行才交回完整流水线
        if (emp.kind === "agent") {
          if (!target && stationHandlesOwn(emp.id)) {
            // 空指令也要能出东西：值班员/风控/记忆等只读岗位，空指令 = 看现状
            const idle = await runStation(emp, "");
            if (idle) return idle;
          }
          if (!target) {
            return `已路由到「@${alias}」。请输入具体指令，例如：@${alias} 帮我做一个深色大屏`;
          }
          if (stationHandlesOwn(emp.id)) {
            const out = await runStation(emp, target);
            if (out) {
              log.push(
                "SYS",
                `🧩 岗位动作：${emp.name} → ${STATION_DUTY[emp.id]}`,
                "info",
              );
              return out;
            }
          }
          const { useOrchestratorStore } = await import("./orchestrator");
          // 保留显式负责人；结构化 TaskRun 据此 ownerLocked，不能剥掉 @ 后静默改派。
          const ok = await useOrchestratorStore().dispatch(`@${alias} ${target}`);
          return ok
            ? `【@${alias}】已派发执行：${target}`
            : `【@${alias}】派发未成功，已降级总控调度`;
        }
        // Plugin → 插件方法（runPlugin 聚合流式增量）
        if (emp.kind === "plugin") {
          const pluginStore = usePluginStore();
          const plugin = pluginStore.plugins.find((p) => p.id === emp.id);
          const method = plugin?.methods?.[0] ?? "run";
          const r = await pluginStore.runPlugin({
            pluginId: emp.id,
            method,
            params: target ? { prompt: target } : {},
          });
          if (r.error) {
            const { useOrchestratorStore } = await import("./orchestrator");
            await useOrchestratorStore().dispatch(target || `@${alias}`);
            return `插件「@${alias}」执行失败：${r.error}（已降级总控调度）`;
          }
          const text = r.stream?.trim() || String(r.result?.result ?? "");
          return `【@${alias} 插件执行】${text.trim() ? `\n${text.trim()}` : "（已完成，无文本输出）"}`;
        }
        // Expert → 专家会话：把人设提示词注入派发文本，走同一总控流水线（专家中心已接入）
        if (emp.kind === "expert") {
          if (!target) {
            return `已召唤「@${alias}」。请描述你的问题，例如：@${alias} 帮我定位这个编译报错`;
          }
          // 🎯 专家技能落地闭环（V9.0.2）：专家声明的主技能（cpp_qt / python / mobile_web…）
          //    派发前挂载为当前技能 → skillBlock()（systemProtocol）把该技能知识库全文注入 Prompt，
          //    而不是只换一句人设开场白。此前这里只注入 persona、忽略 emp.skills（声明技能≠挂载技能）。
          //    挂载走标准 skills.select（manual 锁定）→ orchestrator.dispatch → routeAndSend → routeSkill
          //    非 auto 直接尊重，skillBlock 生效；remember=false 不污染用户偏好库。
          const mounted = await this.mountExpertSkill(emp);
          const persona = await resolvePersona(emp.id, this.expertPrompts[emp.id] ?? "");
          const text = persona
            ? `【专家模式 · ${emp.name}】${persona}\n\n【任务】${target}`
            : target;
          log.push(
            "SYS",
            `🧑‍💼 专家「${emp.name}」接管：${target}${mounted ? `（已挂载技能「${mounted}」知识库）` : ""}`,
            "info",
          );
          const { useOrchestratorStore } = await import("./orchestrator");
          const ok = await useOrchestratorStore().dispatch(text);
          return ok
            ? `【@${alias}】已接管：${target}`
            : `【@${alias}】派发未成功，已降级总控调度`;
        }
        // 兜底：未知员工类型（理论不可达）→ 降级总控，绝不静默
        const { useOrchestratorStore } = await import("./orchestrator");
        await useOrchestratorStore().dispatch(target || `@${alias}`);
        return `【@${alias}】已降级总控调度`;
      } catch (e) {
        const msg = errMsg(e);
        log.push("SYS", `@${emp.name} 路由异常（${msg}），已降级总控调度`, "warn");
        const { useOrchestratorStore } = await import("./orchestrator");
        await useOrchestratorStore().dispatch(target || `@${alias}`);
        return `⚠️ @${alias} 不可用（${msg}），已降级总控调度`;
      }
    },

    /** 专家中心面板：按 id 召唤专家并派发任务，返回给 UI 的提示文本 */
    async dispatchExpert(expertId: string, task: string): Promise<string> {
      if (!this.loaded) await this.loadEmployees();
      const emp = this.experts.find((e) => e.id === expertId);
      if (!emp) return "专家不存在或清单未加载";
      return this.routeEmployee(emp, task);
    },

    /**
     * 🎯 专家技能落地闭环（V9.0.2）：把专家声明的主技能挂载为当前技能，
     * 让 skillBlock()（systemProtocol）把该技能知识库全文注入 Prompt——
     * 而不是只换一句人设开场白、专家专业技能与编译约束根本进不了模型。
     * 挂载失败/技能库无此项一律静默返回空串：挂载是增强，绝不阻断专家派发。
     * @returns 实际挂载的技能名；未挂载返回 ""。
     */
    async mountExpertSkill(emp: EmployeeMeta): Promise<string> {
      const primary = emp.skills?.map((s) => (s || "").trim()).find((s) => s);
      if (!primary) return "";
      try {
        const { useSkillsStore } = await import("./skills");
        const skills = useSkillsStore();
        // 技能库未加载/无此项：不挂载，交给原技能（避免把专家派发绑到不存在的技能上）
        if (!skills.list.some((s) => s.name === primary)) return "";
        if (skills.current === primary) return primary; // 已是目标技能，无需切换
        const err = await skills.select(primary, false); // remember=false：不沉淀成用户偏好
        if (err) return "";
        useLogStore().push("SKILL", `🧑‍💼 专家技能落地：已挂载「${primary}」知识库进派发 Prompt`, "ok");
        return primary;
      } catch {
        return "";
      }
    },

    /**
     * 📱 远程协同保留员工/专家身份（断点4 修复）：手机/远程下发的 @员工 任务此前被
     * `remote://task` 剥掉身份、退化为普通派发。这里按专家身份注入 persona + 挂载技能，
     * 让远程专家任务与本地召唤行为一致。id 先按规范 id 匹配，再按别名/名称兜底；
     * 非专家或未知一律返回原文本（降级普通派发），绝不阻断远程执行。
     */
    async prepareRemoteDispatch(empId: string, task: string): Promise<string> {
      const id = String(empId || "").trim();
      if (!id) return task;
      try {
        if (!this.loaded) await this.loadEmployees();
        const norm = (v: string) => String(v || "").trim().toLowerCase();
        const emp =
          this.experts.find((e) => norm(e.id) === norm(id) || norm(e.name) === norm(id)) ??
          this.experts.find((e) => (e.aliases ?? []).some((a) => norm(a) === norm(id)));
        if (!emp || emp.kind !== "expert") return task; // 仅专家注入身份；其他降级原派发
        await this.mountExpertSkill(emp);
        const persona = await resolvePersona(emp.id, this.expertPrompts[emp.id] ?? "");
        return persona ? `【专家模式 · ${emp.name}】${persona}\n\n【任务】${task}` : task;
      } catch {
        return task;
      }
    },

    /**
     * 员工指令总入口（P1 + P2）：text → 解析 → 路由 → 结果回灌对话流。
     * 返回 true = 本指令已被员工体系接管（调用方不再走常规派发）。
     * @not_found：友好提示 + 候选清单 + 回退原样发给总控（P0 §7.2，不静默）。
     * 防死循环：本函数是 @ 路由的唯一重入点，只由发送入口调用一次；rest 内再出现的
     * @ 视为普通文本（交给总控 dispatch 处理，不再二次路由）→ 嵌套上限 1 层。
     */
    async runEmployeeCommand(text: string): Promise<boolean> {
      const trimmed = (text || "").trim();
      if (!trimmed.startsWith("@")) return false;
      if (!this.loaded) await this.loadEmployees();

      const chat = useChatStore();
      const log = useLogStore();
      const m = matchMention(trimmed);
      if (!m.token) return false;

      const emp = this.resolve(m.token);
      // 【工程角色标签优先】@PM / @Architect / @Coder / @QA / @Healer 与圆桌共用角色命名空间，不是领域专家或岗位接管：
      // 保留整段原文（含标签）直交总控，否则标签被剥掉 → skillMount 挂不到专题资料、
      // managerAgent 也判不出 architect 角色（历史 Bug：@Architect + @harmonyos 丢 harmonyos.md）。
      const roleTag = ROLE_TAGS[m.token.trim().toLowerCase()];
      if (roleTag) {
        chat.push("user", trimmed);
        log.push("SYS", `@角色标签「${m.token}」→ 工程角色 ${roleTag}（总控编排，标签保留）`, "info");
        const { useOrchestratorStore } = await import("./orchestrator");
        const ok = await useOrchestratorStore().dispatch(trimmed);
        const tip = ok
          ? `【@${m.token} · ${ROLE_LABELS[roleTag]}】已交总控按角色编排（技能标签保留）`
          : `【@${m.token} · ${ROLE_LABELS[roleTag]}】派发未成功，已降级总控调度`;
        chat.push("ai", tip);
        this.lastResult = tip;
        return true;
      }
      if (!emp) {
        // 领域专家点名：@slug 命中 experts.rs 领域专家池（法务/金融/网文…），
        // 原样交总控，主脑按「@专家点名铁律」summon_expert 对应专家，不再提示「未找到员工」。
        const expertsStore = useExpertsStore();
        if (!expertsStore.loaded) await expertsStore.load();
        const expert = expertsStore.experts.find((e) => e.slug.toLowerCase() === m.token!.trim().toLowerCase());
        if (expert) {
          chat.push("user", trimmed);
          log.push("SYS", `@领域专家「${expert.name}」→ 交总控召唤（summon_expert ${expert.slug}）`, "info");
          const { useOrchestratorStore } = await import("./orchestrator");
          await useOrchestratorStore().dispatch(trimmed);
          this.lastResult = `【@${expert.slug} · ${expert.name}】已点名，总控将召唤该专家视角处理`;
          return true;
        }
        // @not_found：友好错误（建议候选清单），不静默吞掉，回退原样发给总控调度
        const candidates = this.all
          .slice(0, 8)
          .map((e) => `@${mentionToken(e)}`)
          .join(" ");
        const tip = candidates
          ? `未找到员工「${m.token}」。可用：${candidates}（已回退总控调度处理）`
          : `未找到员工「${m.token}」，且当前无可路由员工（已回退总控调度处理）`;
        chat.push("status", tip);
        log.push("SYS", `@员工未命中「${m.token}」，回退总控调度：${trimmed}`, "warn");
        this.lastResult = tip;
        const { useOrchestratorStore } = await import("./orchestrator");
        await useOrchestratorStore().dispatch(trimmed);
        return true;
      }

      // 命中：用户气泡 + 路由 + 员工身份回灌
      chat.push("user", trimmed);
      log.push("SYS", `@员工路由：${emp.name}（${emp.kind}）← ${m.rest || "（无附加指令）"}`, "info");
      const result = await this.routeEmployee(emp, m.rest);
      chat.push("ai", result);
      this.lastResult = result;
      // 专业模式中栏是内嵌网页、看不到对话流回执 → 同步写一条日志，执行日志面板/右下角可读
      const brief = result.replace(/\s+/g, " ").trim();
      log.push(
        "SYS",
        `↳ ${emp.name} 回执：${brief.length > 160 ? brief.slice(0, 160) + "…" : brief}`,
        "ok",
      );
      return true;
    },
  },
});
