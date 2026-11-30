// 记忆管理 Agent（Memory Manager）：第三个守护 Agent，负责长期记忆的沉淀 / 唤醒 / 修剪。
//
//   环境经验 env_memory.json  —— 哪个库部署在哪个目录（dep_fetch / 环境部署产物）
//   用户偏好 user_prefs.json  —— UI 风格、语言、常用参数
//   踩坑修复 error_fixes.json —— 「报错 → 解决方案」映射
//
// 落盘与去重都在 Rust 端（memory.rs）完成；这里只维护前端快照，
// 并在组装 System Prompt 时把相关记忆拼到最顶部（避免 AI 失忆重复踩坑）。
import { defineStore } from "pinia";
import {
  api,
  type EnvMemory,
  type FixMemory,
  type MemoryBundle,
  type PrefMemory,
} from "../api/invoke";
import {
  appendMemoryEvent,
  buildGateResult,
  checkMemoryGate,
  persistMemoryEvents,
  readMemoryEvents,
  type MemoryEvent,
  type MemoryEventKind,
  type MemoryEventOutcome,
  type MemoryGateResult,
  type RankedEvent,
  type RankOptions,
} from "../utils/memoryGate";
import { rerankByLLM } from "../utils/semanticRerank";
import { useLogStore } from "./log";
import { FACT_TS_SUFFIX, governProjectFacts } from "../utils/projectFacts";
import { sameTopic } from "../utils/sessionDigest";

/** Prompt 里最多携带的环境经验 / 踩坑条数（防止记忆库变大后撑爆 Token） */
const PROMPT_ENV_LIMIT = 12;
const PROMPT_FIX_LIMIT = 5;
const PROMPT_PREF_LIMIT = 20;
/** Prompt 里最多携带的项目事实条数 */
const PROMPT_PROJECT_LIMIT = 8;

/** 项目记忆的 key 前缀：proj.<项目 hash>.<字段>，与全局偏好同库存放，注入时按前缀隔离 */
const PROJECT_PREFIX = "proj.";

/** 项目字段的展示名与固定顺序（未知字段排在后面） */
const PROJECT_FIELD_LABEL: Record<string, string> = {
  stack: "技术栈",
  ui: "交付形态",
  entry: "入口文件",
  artifact: "上次产物",
  last: "上次完成",
  clarify: "上次澄清需求",
  note: "项目约定",
};
const PROJECT_FIELD_ORDER = ["stack", "ui", "entry", "artifact", "last", "clarify", "note"];

// 语义重排（gateSemantic）：BM25 粗筛的候选池上限 / 最低分 / LLM 输出上限
const RERANK_POOL = 15;
const RERANK_MIN_SCORE = 0.3;
const RERANK_MAX_TOKENS = 256;
// 兜底语义召回：BM25 零命中时把最近 N 条交给 LLM 判断（控制 Token 成本）
const FALLBACK_POOL = 20;
// 向量召回（gateSemantic 第 0 步，优先）：候选池上限 / 余弦相似度阈值 / 返回条数
const VECTOR_POOL = 100;
const VECTOR_MIN_SIM = 0.5;
const VECTOR_TOP_K = 3;

/**
 * 项目路径 → 短稳定 hash（djb2 / base36）。
 * 用 hash 而不是整条路径，是为了让偏好面板里的 key 不至于长到无法阅读。
 */
export function projectKeyOf(root: string): string {
  const p = String(root || "").trim().toLowerCase();
  let h = 5381;
  for (let i = 0; i < p.length; i++) h = ((h << 5) + h + p.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/** 范围内候选：排除被取代的，按项目隔离（与 memoryGate 的 inScope 同口径）。向量召回 / 兜底召回共用。 */
function scopeEvents(events: readonly MemoryEvent[], project?: string): MemoryEvent[] {
  const superseded = new Set(
    events.map((e) => e.supersedes).filter((id): id is string => typeof id === "string" && !!id),
  );
  const norm = (p?: string) => String(p ?? "").trim().replace(/\\/g, "/").toLowerCase();
  const p = norm(project);
  return events
    .filter((e) => !superseded.has(e.id))
    .filter((e) => {
      const ep = norm(e.project);
      return !p ? !ep : !ep || ep === p;
    });
}

/** 兜底召回候选：最近 N 条（BM25 零命中时交给 LLM 判语义） */
function fallbackPool(events: readonly MemoryEvent[], project?: string): MemoryEvent[] {
  return scopeEvents(events, project).slice(0, FALLBACK_POOL);
}

/** 余弦相似度；空向量 / 零模长返回 0（绝不 NaN） */
function cosine(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (!n) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  const den = Math.sqrt(na) * Math.sqrt(nb);
  return den > 0 ? dot / den : 0;
}

/**
 * 向量召回：query 与候选事件的余弦相似度 top-k。
 * 返回 null = 不可用（未配置嵌入模型 / 网络失败 / 响应异常），调用方降级回 BM25 链路。
 */
async function vectorRecall(
  events: readonly MemoryEvent[],
  query: string,
  project?: string,
): Promise<RankedEvent[] | null> {
  const scope = scopeEvents(events, project);
  if (!scope.length) return [];
  const pool = scope.slice(0, VECTOR_POOL);
  const texts = [query, ...pool.map((e) => e.text)];
  let vecs: number[][];
  try {
    vecs = await api.embedTexts(texts);
  } catch {
    return null; // 未配置 / 失败 → 降级，绝不阻断
  }
  if (!Array.isArray(vecs) || vecs.length !== texts.length) return null; // 响应异常
  const q = vecs[0]!;
  const scored: RankedEvent[] = [];
  for (let i = 0; i < pool.length; i++) {
    const sim = cosine(q, vecs[i + 1] ?? []);
    if (sim < VECTOR_MIN_SIM) continue;
    scored.push({ event: pool[i]!, score: sim, overlap: 0 });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, VECTOR_TOP_K);
}

export const useMemoryStore = defineStore("memory", {
  state: () => ({
    env: [] as EnvMemory[],
    prefs: [] as PrefMemory[],
    fixes: [] as FixMemory[],
    /**
     * 结构化事件日志（append-only）：
     * 与三本记忆库互补，记录 issue / attempt / fix / decision / note，
     * 供工具循环执行前的记忆门禁检索同类失败。旧版本无此字段 → 空数组。
     */
    events: readMemoryEvents() as MemoryEvent[],
    /** 是否已从磁盘加载过（重复调用 load 不重复打日志） */
    loaded: false,
    loading: false,
  }),
  getters: {
    /** 用户偏好快查：key → value */
    prefMap: (s): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const p of s.prefs) out[p.key] = p.value;
      return out;
    },
    /**
     * 注入 System Prompt 顶部的长期记忆块。
     * 只挑「当前还用得上」的：环境经验（库→路径）、UI 偏好、最近踩过的坑。
     * 项目记忆（proj. 前缀）单独走 projectPromptBlock，避免挤占全局偏好的预算。
     */
    promptBlock: (s): string => {
      if (!s.env.length && !s.prefs.length && !s.fixes.length) return "";
      const globalPrefs = s.prefs.filter((p) => !p.key.startsWith(PROJECT_PREFIX));
      const lines = ["【长期记忆 · 平台已沉淀的经验（优先复用，禁止重复踩坑）】"];
      if (s.env.length) {
        lines.push("已部署可用库（编译时可直接引用，无需重新下载）：");
        for (const e of s.env.slice(0, PROMPT_ENV_LIMIT)) {
          lines.push(`- ${e.lib}：${e.path}`);
        }
      }
      if (globalPrefs.length) {
        lines.push("用户偏好（除非本次需求明确要求改变，否则默认沿用）：");
        for (const p of globalPrefs.slice(0, PROMPT_PREF_LIMIT)) {
          lines.push(`- ${p.key}：${p.value}`);
        }
      }
      if (s.fixes.length) {
        lines.push("历史踩坑与修复（遇到相同报错直接照此修复）：");
        for (const f of s.fixes.slice(0, PROMPT_FIX_LIMIT)) {
          lines.push(`- 报错「${f.error}」→ 修复：${f.fix}`);
        }
      }
      return lines.join("\n");
    },

    /**
     * 当前项目的记忆块（按项目根隔离）。
     * 换项目时自动只带该项目的事实，不会把 A 项目的技术栈套到 B 项目上。
     */
    projectPromptBlock: (s) => (root: string | null | undefined): string => {
      const key = projectKeyOf(root ?? "");
      if (!root || !key) return "";
      const prefix = `${PROJECT_PREFIX}${key}.`;
      const facts = s.prefs
        .filter((p) => p.key.startsWith(prefix))
        .map((p) => ({ field: p.key.slice(prefix.length), value: p.value }))
        .filter((f) => f.field && f.value && !f.field.endsWith(FACT_TS_SUFFIX));
      if (!facts.length) return "";
      // TTL / 冲突治理：过期或自相矛盾的事实不注入（旧数据无时间戳 → 视为新鲜）
      const raw: Record<string, string> = {};
      for (const f of facts) raw[f.field] = f.value;
      const governed = governProjectFacts(raw);
      const usable = Object.entries(governed).map(([field, value]) => ({ field, value }));
      if (!usable.length) return "";
      const rank = (field: string) => {
        const i = PROJECT_FIELD_ORDER.indexOf(field);
        return i === -1 ? PROJECT_FIELD_ORDER.length : i;
      };
      usable.sort((a, b) => rank(a.field) - rank(b.field));
      const lines = [
        "【项目记忆 · 本项目的既有事实（沿用，不要在无明确要求时推翻）】",
        `项目目录：${root}`,
      ];
      for (const f of usable.slice(0, PROMPT_PROJECT_LIMIT)) {
        lines.push(`- ${PROJECT_FIELD_LABEL[f.field] ?? f.field}：${f.value}`);
      }
      return lines.join("\n");
    },
  },
  actions: {
    /** 应用启动时唤醒长期记忆：磁盘 → 内存快照（失败按空库，绝不阻断启动） */
    async load() {
      if (this.loading) return;
      this.loading = true;
      const log = useLogStore();
      try {
        const bundle: MemoryBundle = await api.memoryLoad();
        this.env = bundle.env ?? [];
        this.prefs = bundle.prefs ?? [];
        this.fixes = bundle.fixes ?? [];
        if (!this.loaded) {
          const prefCount = this.prefs.filter((p) => p.key.startsWith("ui.")).length;
          log.push(
            "MEMORY",
            `🧠 已唤醒长期记忆：发现 ${this.env.length} 条环境经验，${prefCount} 条 UI 偏好。`,
            "ok",
          );
        }
        this.loaded = true;
      } catch (e) {
        if (!this.loaded) {
          log.push("MEMORY", `长期记忆加载失败，本次按空记忆运行：${String(e)}`, "warn");
        }
      } finally {
        this.loading = false;
      }
    },

    // ---------- 记忆门禁：结构化事件日志（append-only）+ 执行前检索 ----------

    /**
     * 追加一条结构化事件。只追加、不改写历史；超过上限淘汰最旧。
     * 落盘失败（配额满/隐私模式）不影响主流程。
     */
    appendEvent(
      kind: MemoryEventKind,
      text: string,
      opts: { project?: string; outcome?: MemoryEventOutcome; ref?: string } = {},
    ): void {
      if (!String(text ?? "").trim()) return;
      this.events = appendMemoryEvent(this.events, {
        kind,
        text,
        project: opts.project,
        outcome: opts.outcome,
        ref: opts.ref,
      });
      persistMemoryEvents(this.events);
    },

    /**
     * 沉淀一条「结论」：跨会话直接沿用的已确认判断（Honcho conclusions 的本地化实现）。
     * 三种结果：added 新增 / dup 同一件事已记过 / superseded 口径变更（新结论取代旧结论）。
     * 只写本地事件日志，不调后端 —— 失败绝不阻断主流程。
     */
    appendConclusion(item: {
      text: string;
      key: string;
      project?: string;
    }): "added" | "dup" | "superseded" {
      const text = String(item.text ?? "").trim();
      const key = String(item.key ?? "").trim();
      if (!text || !key) return "dup";
      const norm = (p?: string) => String(p ?? "").trim().replace(/\\/g, "/").toLowerCase();
      const scope = this.events.filter(
        (e) => e.kind === "conclusion" && norm(e.project) === norm(item.project),
      );
      // 同一件事的等价表述不再重复沉淀（否则每次开会话都多一条同义结论）
      if (scope.some((e) => sameTopic(e.text, text))) return "dup";
      // 同一主语、不同内容 → 口径变更：新结论取代旧结论，召回时旧的自动失效
      const old = scope.find((e) => e.key && e.key === key);
      this.events = appendMemoryEvent(this.events, {
        kind: "conclusion",
        text,
        project: item.project,
        outcome: "unknown",
        key,
        supersedes: old?.id,
      });
      persistMemoryEvents(this.events);
      return old ? "superseded" : "added";
    },

    /**
     * 执行前门禁：按任务描述检索同类历史失败 / 修复 / 决策。
     * 只返回警告，不阻断执行；调用方负责把 warning 拼进 System Prompt。
     */
    gate(taskText: string, opts: RankOptions = {}): MemoryGateResult {
      return checkMemoryGate(this.events, taskText, opts);
    },

    /**
     * 语义增强版门禁：向量召回（优先）→ BM25 粗筛 + 免费模型池语义重排 → 兜底语义召回。
     * 三级降级：向量嵌入未配置 / 失败时自动回落 BM25 链路，任何异常都吞掉，绝不拖慢任务开始。
     */
    async gateSemantic(taskText: string, opts: RankOptions = {}): Promise<MemoryGateResult> {
      // 0. 向量召回（优先）：有嵌入模型配置时，query 与候选事件算余弦相似度取 top-k。
      //    命中直接返回；零命中 / 不可用继续走 BM25 链路（宁可多查不误杀）。
      const vectorHits = await vectorRecall(this.events, taskText, opts.project);
      if (vectorHits && vectorHits.length) return buildGateResult(vectorHits);

      // 1. BM25 粗筛：放宽候选池，捞出「可能相关」的候选
      const base = checkMemoryGate(this.events, taskText, {
        ...opts,
        limit: RERANK_POOL,
        minScore: RERANK_MIN_SCORE,
      });

      // 2. BM25 命中：候选 ≤3 直接返回（够准，省一次 LLM 调用）；>3 语义重排
      if (base.matched) {
        if (base.hits.length <= 3) return base;
        const indices = await rerankByLLM(
          taskText,
          base.hits.map((h) => ({ id: h.event.id, kind: h.event.kind, text: h.event.text })),
          (m, t, mt) => api.chatWithTools(m, t, mt),
          RERANK_MAX_TOKENS,
        );
        if (indices === null) return base; // LLM 不可用 → 降级回 BM25
        if (!indices.length) {
          // LLM 判断候选全不相关：宁可少报，也不拿关键词巧合误导模型
          return { matched: false, hits: [], warning: "", fragileFiles: [] };
        }
        return buildGateResult(indices.slice(0, 3).map((i) => base.hits[i]!));
      }

      // 3. BM25 零命中：兜底语义召回——把最近 N 条交给 LLM，捞回「完全换说法」的记忆
      const recent = fallbackPool(this.events, opts.project);
      if (!recent.length) return base;
      const indices = await rerankByLLM(
        taskText,
        recent.map((e) => ({ id: e.id, kind: e.kind, text: e.text })),
        (m, t, mt) => api.chatWithTools(m, t, mt),
        RERANK_MAX_TOKENS,
      );
      if (indices === null || !indices.length) return base; // LLM 不可用 / 判空 → 不命中
      const reranked: RankedEvent[] = indices
        .slice(0, 3)
        .map((i) => ({ event: recent[i]!, score: 0, overlap: 0 }));
      return buildGateResult(reranked);
    },

    /**
     * 场景 A（环境）：编译成功后扫描项目内已部署的库目录，沉淀「库 → 路径」。
     * 返回新增条数；没有新增不打日志。
     */
    async captureEnv(root: string | null | undefined) {
      if (!root) return 0;
      try {
        const added = await api.memoryCaptureEnv(root);
        if (added > 0) {
          useLogStore().push(
            "MEMORY",
            `💾 已沉淀 ${added} 条环境经验（已部署库路径），重启后仍可复用。`,
            "info",
          );
          await this.load();
        }
        return added;
      } catch {
        return 0;
      }
    },
    /**
     * 读取当前项目的全部事实（字段名 → 值）。
     * 供意图澄清复用：同类任务已澄清过交付形态时，不再重复弹窗。
     */
    projectFacts(root: string | null | undefined): Record<string, string> {
      const key = projectKeyOf(root ?? "");
      if (!root || !key) return {};
      const prefix = `${PROJECT_PREFIX}${key}.`;
      const out: Record<string, string> = {};
      for (const p of this.prefs) {
        if (!p.key.startsWith(prefix)) continue;
        const field = p.key.slice(prefix.length);
        if (field && p.value) out[field] = p.value;
      }
      // 过期 / 冲突的事实不参与复用（与 Prompt 注入同一套治理口径）
      return governProjectFacts(out);
    },

    /**
     * 沉淀一组项目事实（stack / ui / entry / artifact / last / note）。
     * 与全局偏好同库（proj.<hash>.<字段>），只是 key 带项目前缀；
     * 值没变化就跳过，最后统一 reload 一次，避免 N 次 IPC。
     */
    async rememberProjectFacts(root: string | null | undefined, facts: Record<string, string>) {
      const key = projectKeyOf(root ?? "");
      if (!root || !key) return;
      const entries = Object.entries(facts)
        .map(([f, v]) => [f.trim(), String(v ?? "").trim()] as const)
        .filter(([f, v]) => f && v);
      if (!entries.length) return;
      const now = Date.now();
      let changed = false;
      try {
        for (const [field, value] of entries) {
          const k = `${PROJECT_PREFIX}${key}.${field}`;
          const old = this.prefs.find((p) => p.key === k);
          if (old && old.value === value) continue; // 无变化不重复落盘（时间戳也不刷）
          await api.memoryRememberPref(k, value);
          // 为每个事实写一份时间戳，供 TTL 治理；旧数据没有该字段 → 视为新鲜。
          await api.memoryRememberPref(`${k}${FACT_TS_SUFFIX}`, String(now));
          changed = true;
        }
        if (changed) await this.load();
      } catch {
        // 项目记忆落盘失败不影响主流程
      }
    },

    /**
     * 撤销项目事实（用户说「忘掉这个项目的交付形态」时用）。
     * fields 缺省 = 删除该项目的全部事实；返回错误信息（成功为 null）。
     */
    async forgetProjectFacts(
      root: string | null | undefined,
      fields?: string[],
    ): Promise<string | null> {
      const key = projectKeyOf(root ?? "");
      if (!root || !key) return "项目目录为空";
      const prefix = `${PROJECT_PREFIX}${key}.`;
      const targets = this.prefs.filter((p) => {
        if (!p.key.startsWith(prefix)) return false;
        const field = p.key.slice(prefix.length);
        return fields?.length ? fields.includes(field) || fields.some((f) => field === `${f}${FACT_TS_SUFFIX}`) : true;
      });
      if (!targets.length) return null;
      try {
        for (const p of targets) await api.memoryRemovePref(p.key);
        await this.load();
        return null;
      } catch (e) {
        return String(e);
      }
    },

    /** 场景 B（偏好）：记录一条用户偏好（如 ui.theme = dark） */
    async rememberPref(key: string, value: string) {
      const k = key.trim();
      const v = value.trim();
      if (!k || !v) return;
      const old = this.prefs.find((p) => p.key === k);
      if (old && old.value === v) return; // 无变化不重复落盘
      try {
        await api.memoryRememberPref(k, v);
        await this.load();
      } catch {
        // 偏好落盘失败不影响主流程
      }
    },
    /** 场景 C（踩坑）：编译报错被某次修复解决后，记录「报错 → 解决方案」。
     *  req 为 Self-Improving 级别一补充的触发需求（可选，旧路径不传）。 */
    async rememberFix(error: string, fix: string, req?: string) {
      const e = error.trim();
      const f = fix.trim();
      if (!e || !f) return;
      try {
        await api.memoryRememberFix(e, f, req);
        // 同时写入事件日志：门禁检索时可直接把「当时有效修复」附在同类失败后面
        this.appendEvent("fix", `${e} → ${f}`, { outcome: "succeeded" });
        await this.load();
      } catch {
        // 踩坑记录失败不影响主流程
      }
    },

    // ---------- 记忆管理面板（删除 / 编辑 / 清空） ----------

    /** 删除一条用户偏好；返回错误信息（成功为 null） */
    async removePref(key: string): Promise<string | null> {
      try {
        await api.memoryRemovePref(key);
        await this.load();
        return null;
      } catch (e) {
        return String(e);
      }
    },

    /** 编辑一条用户偏好（同 key 更新 value）；返回错误信息（成功为 null） */
    async updatePref(key: string, value: string): Promise<string | null> {
      const v = value.trim();
      if (!v) return "偏好值不能为空";
      try {
        await api.memoryRememberPref(key, v);
        await this.load();
        return null;
      } catch (e) {
        return String(e);
      }
    },

    /** 删除一条踩坑修复；返回错误信息（成功为 null） */
    async removeFix(error: string): Promise<string | null> {
      try {
        await api.memoryRemoveFix(error);
        await this.load();
        return null;
      } catch (e) {
        return String(e);
      }
    },

    /** 删除一条环境经验（按库名）；返回错误信息（成功为 null） */
    async removeEnv(lib: string): Promise<string | null> {
      try {
        await api.memoryRemoveEnv(lib);
        await this.load();
        return null;
      } catch (e) {
        return String(e);
      }
    },

    /** 一键清空记忆库（kind = env | prefs | fixes | all）；返回错误信息（成功为 null） */
    async clearAll(kind: "env" | "prefs" | "fixes" | "all"): Promise<string | null> {
      try {
        await api.memoryClear(kind);
        await this.load();
        return null;
      } catch (e) {
        return String(e);
      }
    },
  },
});
