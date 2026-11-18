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
      permissions?: Record<string, boolean>;
    }
  >;
}

/** experts.json 结构：专家中心（内置专家人设，可被 @ 召唤） */
interface ExpertsDoc {
  version?: string;
  experts?: Record<
    string,
    { id?: string; name?: string; role?: string; prompt?: string; skills?: string[]; tags?: string[] }
  >;
}

/** 中文名别名：去掉「 Agent / 专家 / Agent」等后缀，得到 `@技能调度` 这类可打简称 */
export function nameAlias(name: string): string {
  return (name || "").replace(/\s*(Agent|代理|专家|Assistant|助手)$/i, "").trim() || name;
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
export function resolveMention(token: string, employees: EmployeeMeta[]): EmployeeMeta | null {
  if (!token) return null;
  const t = token.trim().toLowerCase();
  return (
    employees.find((e) => e.id.toLowerCase() === t) ??
    employees.find((e) => e.name.trim().toLowerCase() === t) ??
    employees.find((e) => nameAlias(e.name).toLowerCase() === t) ??
    employees.find((e) =>
      (e.aliases ?? []).some((a) => (a || "").trim().toLowerCase() === t),
    ) ??
    null
  );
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

export const useEmployeeStore = defineStore("employee", {
  state: () => ({
    agents: [] as EmployeeMeta[],
    experts: [] as EmployeeMeta[],
    plugins: [] as EmployeeMeta[],
    /** 专家人设提示词（id → prompt），@ 召唤时注入派发文本 */
    expertPrompts: {} as Record<string, string>,
    loaded: false,
    /** agent_registry.json 版本号（日志/排查用） */
    registryVersion: "",
  }),
  getters: {
    /** 全量员工清单（agents ∪ experts ∪ plugins） */
    all(state): EmployeeMeta[] {
      return [...state.agents, ...state.experts, ...state.plugins];
    },
  },
  actions: {
    /** 拉取员工清单：agent_registry.json + 已装插件（enabled）合并；幂等 */
    async loadEmployees(): Promise<void> {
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
      // 专家中心：读内置 experts.json（人设 + 职责 + 偏好技能），供 @ 召唤与专家中心面板使用
      try {
        const res = await fetch(`${import.meta.env.BASE_URL}experts.json`);
        if (res.ok) {
          const data = (await res.json()) as ExpertsDoc;
          const prompts: Record<string, string> = {};
          this.experts = Object.entries(data.experts ?? {}).map(([id, e]) => {
            const eid = e?.id ?? id;
            if (e?.prompt) prompts[eid] = e.prompt;
            return {
              id: eid,
              name: e?.name ?? eid,
              kind: "expert" as const,
              role: e?.role ?? "内置专家",
              sub: e?.tags?.length ? e.tags.join(" · ") : "专家",
              layer: "L2",
              dept: "专家中心",
              // 注意：tags 是分类标签（需求/拆解/验收），不是 @ 别名——
              // 当别名用会和部门员工（@需求 / @依赖 / @风控）撞车，故此处不赋值，
              // 专家仍可被 @编译 / @界面 / @环境 等 nameAlias 命中。
              aliases: [],
            };
          });
          this.expertPrompts = prompts;
        }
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
      // 回灌气泡用 @中文别名 标注员工身份（对齐 P0 §7 示例 @技能调度）
      const alias = nameAlias(emp.name) || emp.id;
      try {
        // Agent → 对应 agent 流水线（走总控 orchestrator.dispatch，内部含技能调度）
        if (emp.kind === "agent") {
          if (!target) {
            return `已路由到「@${alias}」。请输入具体指令，例如：@${alias} 帮我做一个深色大屏`;
          }
          const { useOrchestratorStore } = await import("./orchestrator");
          const ok = await useOrchestratorStore().dispatch(target);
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
          const persona = this.expertPrompts[emp.id] ?? "";
          const text = persona
            ? `【专家模式 · ${emp.name}】${persona}\n\n【任务】${target}`
            : target;
          log.push("SYS", `🧑‍💼 专家「${emp.name}」接管：${target}`, "info");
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
      if (!emp) {
        // @not_found：友好错误（建议候选清单），不静默吞掉，回退原样发给总控调度
        const candidates = this.all
          .slice(0, 8)
          .map((e) => `@${nameAlias(e.name) || e.id}`)
          .join(" ");
        const tip = candidates
          ? `未找到员工「${m.token}」。可用：${candidates}（已回退总控调度处理）`
          : `未找到员工「${m.token}」，且当前无可路由员工（已回退总控调度处理）`;
        chat.push("status", tip);
        log.push("SYS", `@员工未命中「${m.token}」，回退总控调度：${trimmed}`, "warn");
        const { useOrchestratorStore } = await import("./orchestrator");
        await useOrchestratorStore().dispatch(trimmed);
        return true;
      }

      // 命中：用户气泡 + 路由 + 员工身份回灌
      chat.push("user", trimmed);
      log.push("SYS", `@员工路由：${emp.name}（${emp.kind}）← ${m.rest || "（无附加指令）"}`, "info");
      const result = await this.routeEmployee(emp, m.rest);
      chat.push("ai", result);
      return true;
    },
  },
});
