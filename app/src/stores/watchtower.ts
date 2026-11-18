// 值班员（Watchtower）：盯平台体征，归纳成建议工单，投办公室；不监控网页。
//
// 用户裁定（2026-11-18）：协作主体是平台内的 AI 员工，不是外部网页 AI 互桥；
// 值班员只读平台自身信号（执行日志 / 资源占用 / 失败计数），产出「该干什么」的建议，
// 建议权与建单权有、执行权没有——动手仍由总控派单、部门员工执行。
//
// 设计取舍：
// 1) 信号源只用一个：log store 的条目（execution log 已是全平台唯一事实流水）。
//    不新开事件通道，避免同一现象被记两遍。
// 2) 归纳按「同类合并 + 时间窗去重」：同一 kind 在 10 分钟窗口内只出一条建议，
//    只累计次数，不刷屏。窗口用 Math.floor(now/600000) 作 slot，跨窗口自然换新。
// 3) 权限闸门：建议只是建议，不自动建单（用户拍板前不落纸）。
//    一键投递由用户在办公室页点，值班员不代替用户决策。
// 4) 成本闸门：一轮最多 3 条建议在前台显示，其余折叠；不弹窗打扰（弹泡留给真正的 P0）。
import { defineStore } from "pinia";
import { useLogStore, type LogEntry, type LogTag } from "./log";

export type SuggestionKind =
  | "compile"
  | "guard"
  | "heal"
  | "mcp"
  | "env"
  | "skill"
  | "memory"
  | "publish"
  | "web"
  | "agent";

export interface Suggestion {
  id: number;
  kind: SuggestionKind;
  priority: "P0" | "P1" | "P2" | "P3";
  title: string;
  /** 建议派给谁（名册 @ 别名口径） */
  to: string;
  /** 建议占用的并行资源 */
  resource?: "webchat" | "gxx" | "fs" | "extproc" | "quota";
  /** 证据：最近若干条原始日志文本 */
  evidence: string[];
  /** 累计信号次数 */
  count: number;
  firstAt: number;
  lastAt: number;
  /** 是否已投递办公室（投递后不再提示，但保留记录） */
  filed: boolean;
}

interface Rule {
  kind: SuggestionKind;
  priority: Suggestion["priority"];
  title: string;
  to: string;
  resource?: Suggestion["resource"];
  tags: LogTag[];
  /** 只有该级别才触发；默认 err */
  levels?: ("warn" | "err")[];
  /** 额外条件（用于细分，如 GUARDIAN 只认熔断） */
  match?: (e: LogEntry) => boolean;
}

const RULES: Rule[] = [
  {
    kind: "guard",
    priority: "P0",
    title: "熔断 / 安全事件待裁决",
    to: "@风控",
    tags: ["GUARDIAN"],
    levels: ["warn", "err"],
  },
  {
    kind: "compile",
    priority: "P1",
    title: "编译失败待归因",
    to: "@编译",
    resource: "gxx",
    tags: ["BUILD"],
  },
  {
    kind: "heal",
    priority: "P1",
    title: "自举修复失败",
    to: "@运维",
    tags: ["HEALER"],
  },
  {
    kind: "publish",
    priority: "P1",
    title: "发布 / 打包失败",
    to: "@生产",
    tags: ["PUBLISH"],
  },
  {
    kind: "mcp",
    priority: "P2",
    title: "MCP 通道异常",
    to: "@技术栈",
    resource: "extproc",
    tags: ["MCP"],
  },
  {
    kind: "env",
    priority: "P2",
    title: "环境 / 工具链缺失",
    to: "@环境",
    tags: ["ENV"],
    levels: ["warn", "err"],
  },
  {
    kind: "skill",
    priority: "P2",
    title: "技能 / 插件加载失败",
    to: "@技能",
    tags: ["SKILL"],
  },
  {
    kind: "web",
    priority: "P2",
    title: "网页通道异常（截断 / 渲染失败）",
    to: "@监工",
    resource: "webchat",
    tags: ["WEB"],
  },
  {
    kind: "memory",
    priority: "P3",
    title: "记忆写入 / 唤醒异常",
    to: "@记忆",
    tags: ["MEMORY"],
  },
  {
    kind: "agent",
    priority: "P2",
    title: "执行链路报错",
    to: "@生产",
    tags: ["AGENT", "ORCHESTRATOR", "QUEUE", "TEST", "RAG", "SNAP", "ROUTER", "BRAIN", "ADB"],
  },
];

/** 去重窗口：同一 kind 10 分钟内合并成一条 */
const WINDOW_MS = 10 * 60 * 1000;
/** 前台建议上限 */
const MAX_SUGGESTIONS = 8;
/** 证据条数上限 */
const MAX_EVIDENCE = 3;
/** 一轮前台显示上限（超出折叠） */
const TOP_N = 3;
/** 首轮回扫的历史条数（重启后不丢刚发生的失败） */
const BACKFILL = 200;

let timer: ReturnType<typeof setInterval> | null = null;

function hitRule(e: LogEntry, r: Rule): boolean {
  if (!r.tags.includes(e.tag)) return false;
  const levels = r.levels ?? ["err"];
  if (!levels.includes(e.level as "warn" | "err")) return false;
  return r.match ? r.match(e) : true;
}

export const useWatchtowerStore = defineStore("watchtower", {
  state: () => ({
    running: false,
    lastSeenId: 0,
    /** 今日信号总条数（不随建议去重而减少） */
    totalSignals: 0,
    /** 今日各 kind 次数 */
    signalByKind: {} as Record<string, number>,
    suggestions: [] as Suggestion[],
    seq: 0,
    /** 最近一次归纳快照（给办公室顶部卡片用） */
    lastSweepAt: 0,
  }),
  getters: {
    /** 前台可读的建议：未投递、按优先级 + 新鲜度排序 */
    open: (s): Suggestion[] =>
      s.suggestions
        .filter((x) => !x.filed)
        .sort((a, b) => {
          const pa = ["P0", "P1", "P2", "P3"].indexOf(a.priority);
          const pb = ["P0", "P1", "P2", "P3"].indexOf(b.priority);
          return pa === pb ? b.lastAt - a.lastAt : pa - pb;
        }),
    top: (s): Suggestion[] =>
      s.suggestions
        .filter((x) => !x.filed)
        .sort((a, b) => {
          const pa = ["P0", "P1", "P2", "P3"].indexOf(a.priority);
          const pb = ["P0", "P1", "P2", "P3"].indexOf(b.priority);
          return pa === pb ? b.lastAt - a.lastAt : pa - pb;
        })
        .slice(0, TOP_N),
    /** 有一条 P0 未处理（True 时 UI 可以给红点，但不弹窗） */
    hasBlocking: (s): boolean => s.suggestions.some((x) => !x.filed && x.priority === "P0"),
  },
  actions: {
    /** 启动巡检：每 2s 扫一次日志增量（幂等，重复 start 不会起多个定时器） */
    start() {
      if (this.running) return;
      this.running = true;
      const log = useLogStore();
      const recent = log.entries.slice(-BACKFILL);
      if (recent.length) {
        this.lastSeenId = recent[0].id - 1;
      }
      this.sweep();
      timer = setInterval(() => this.sweep(), 2000);
    },

    stop() {
      this.running = false;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },

    /** 扫一遍增量日志 → 归纳建议 */
    sweep() {
      const log = useLogStore();
      const fresh = log.entries.filter((e) => e.id > this.lastSeenId);
      this.lastSweepAt = Date.now();
      if (!fresh.length) return;
      this.lastSeenId = fresh[fresh.length - 1].id;
      for (const e of fresh) this.absorb(e);
    },

    absorb(e: LogEntry) {
      const rule = RULES.find((r) => hitRule(e, r));
      if (!rule) return;
      this.totalSignals += 1;
      this.signalByKind[rule.kind] = (this.signalByKind[rule.kind] ?? 0) + 1;

      const at = Date.now();
      const slot = Math.floor(at / WINDOW_MS);
      const exist = this.suggestions.find((x) => x.kind === rule.kind && Math.floor(x.lastAt / WINDOW_MS) === slot && !x.filed);
      const evidence = `[${e.tag}] ${e.text}`.slice(0, 300);

      if (exist) {
        exist.count += 1;
        exist.lastAt = at;
        exist.evidence.unshift(evidence);
        exist.evidence = exist.evidence.slice(0, MAX_EVIDENCE);
        return;
      }

      const s: Suggestion = {
        id: ++this.seq,
        kind: rule.kind,
        priority: rule.priority,
        title: rule.title,
        to: rule.to,
        resource: rule.resource,
        evidence: [evidence],
        count: 1,
        firstAt: at,
        lastAt: at,
        filed: false,
      };
      this.suggestions.unshift(s);
      if (this.suggestions.length > MAX_SUGGESTIONS) {
        // 淘汰最老且未投递的；已投递的保留（作为建单台账）
        const idx = this.suggestions.map((x) => x.filed).lastIndexOf(false);
        this.suggestions.splice(Math.max(idx, 0) === 0 ? this.suggestions.length - 1 : idx, 1);
      }
    },

    /** 标记已投递（由办公室页调用，避免重复建单） */
    markFiled(id: number) {
      const s = this.suggestions.find((x) => x.id === id);
      if (s) s.filed = true;
    },

    /** 忽略建议（用户判断不值得建单） */
    dismiss(id: number) {
      this.suggestions = this.suggestions.filter((x) => x.id !== id);
    },

    /** 归纳文本：办公室顶部「本轮归纳」卡片直接渲染 */
    summarize(open = 0, blocked = 0): string {
      const parts: string[] = [];
      parts.push(`在办 ${open} 件${blocked ? `（受阻 ${blocked}）` : ""}`);
      const kinds = Object.entries(this.signalByKind)
        .filter(([, n]) => n > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([k, n]) => `${kindLabel(k)} ${n}`);
      parts.push(kinds.length ? `今日信号 ${this.totalSignals} 条：${kinds.join("、")}` : "今日无异常信号");
      const top = this.top[0];
      if (top) parts.push(`首要建议：${top.title}（→ ${top.to}）`);
      return parts.join("；");
    },

    reset() {
      this.suggestions = [];
      this.totalSignals = 0;
      this.signalByKind = {};
      this.seq = 0;
    },
  },
});

function kindLabel(k: string): string {
  const map: Record<string, string> = {
    compile: "编译",
    guard: "熔断",
    heal: "自举",
    mcp: "MCP",
    env: "环境",
    skill: "技能",
    memory: "记忆",
    publish: "发布",
    web: "网页",
    agent: "执行链路",
  };
  return map[k] ?? k;
}
