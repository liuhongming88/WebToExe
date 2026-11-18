// A/B 评测执行器（V8.3 · ① 的 P0）
//
// 职责：把「固定考卷」跑两遍（baseline 关掉进化项 / evolved 打开），用确定性 scorer 打分，
// 再按同一份考卷指纹比对；变差只发告警，**不自动回滚**（回滚开关留给人）。
//
// 三条硬约束（都来自实际翻车）：
//   1. 串行跑：一次只跑一条任务，绝不并发打爆网关（对齐 Cumora 的 per-computer 并发上限思路）；
//   2. 只比同一份考卷：hash 不同的记录不混比，防止「换了卷子却说分数掉了」；
//   3. 无证据不判变差：任一侧没有可评证据 → incomparable，不触发告警。
//
// 执行细节由外部注入（runTask），本 store 不直接依赖 devmode，便于单测与非 GUI 环境复用。

import { defineStore } from "pinia";
import type { IntentContract } from "../utils/intentContract";
import { buildIntentContract } from "../utils/intentContract";
import {
  compareSets,
  scoreRun,
  type ABCompare,
  type RunEvidence,
  type ScoreDim,
} from "../utils/evalScorer";
import { EVAL_TASKS, taskSetHash, type EvalTask } from "../utils/evalTaskset";

const KEY = "__wte_eval_ab";

export type Variant = "baseline" | "evolved";

export interface TaskRunRecord {
  taskId: string;
  variant: Variant;
  /** 0-100；null = 无可评证据 */
  score: number | null;
  verdict: string;
  /** 考卷指纹：不同 hash 不混比 */
  hash: string;
  at: number;
  summary: string;
}

export type RunTaskFn = (task: EvalTask, variant: Variant) => Promise<RunEvidence>;

export interface SuiteResult {
  ran: number;
  skipped: number;
  records: TaskRunRecord[];
  compare: (ABCompare & { paired?: number; dropped?: number }) | null;
}

function readPersisted(): TaskRunRecord[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as TaskRunRecord[];
    if (!Array.isArray(arr)) return [];
    return arr.filter((r) => r && typeof r.taskId === "string" && typeof r.at === "number");
  } catch {
    return [];
  }
}

/** 每个 variant 下，按 taskId 取「最新一轮」的记录（同一 hash 内） */
function latestByTask(records: TaskRunRecord[], variant: Variant, hash: string): TaskRunRecord[] {
  const map = new Map<string, TaskRunRecord>();
  for (const r of records) {
    if (r.variant !== variant || r.hash !== hash) continue;
    const prev = map.get(r.taskId);
    if (!prev || r.at >= prev.at) map.set(r.taskId, r);
  }
  return [...map.values()].sort((a, b) => a.taskId.localeCompare(b.taskId));
}

export const useEvalRunnerStore = defineStore("evalRunner", {
  state: () => ({
    records: readPersisted() as TaskRunRecord[],
    running: false,
    lastRunAt: 0,
  }),
  getters: {
    /** 当前考卷指纹 */
    hash: () => taskSetHash(),
    /** 当前考卷下已完成的 baseline / evolved 条数 */
    covered(): { baseline: number; evolved: number } {
      const h = taskSetHash();
      return {
        baseline: latestByTask(this.records, "baseline", h).length,
        evolved: latestByTask(this.records, "evolved", h).length,
      };
    },
  },
  actions: {
    persist() {
      try {
        localStorage.setItem(KEY, JSON.stringify(this.records.slice(-200)));
      } catch {
        /* 持久化失败不影响会话 */
      }
    },

    /**
     * 跑一轮考卷。variants 默认先 baseline 再 evolved；runTask 注入真实执行。
     * 串行 + 单条失败不中断整卷（记 null 分，交由 compare 判为不可比）。
     */
    async runSuite(opts: {
      tasks?: readonly EvalTask[];
      variants?: Variant[];
      runTask: RunTaskFn;
      onProgress?: (line: string) => void;
      /** 每条任务的契约生成器（默认按 prompt + kind 推） */
      contractFor?: (task: EvalTask) => IntentContract;
    }): Promise<SuiteResult> {
      if (this.running) {
        return { ran: 0, skipped: 0, records: [], compare: null };
      }
      this.running = true;
      const tasks = opts.tasks ?? EVAL_TASKS;
      const variants = opts.variants ?? (["baseline", "evolved"] as Variant[]);
      const hash = taskSetHash();
      const out: TaskRunRecord[] = [];
      let skipped = 0;
      try {
        for (const variant of variants) {
          for (const task of tasks) {
            if (!task?.prompt) {
              skipped++;
              continue;
            }
            const at = Date.now();
            let report;
            try {
              const evidence = await opts.runTask(task, variant);
              // 契约缺省按 prompt 推；调用方给了就用调用方的（同一卷必须同一口径）
              const contract = opts.contractFor ? opts.contractFor(task) : buildIntentContract(task.prompt, {
                language: task.kind === "console" ? "cpp" : task.kind === "web" ? "html" : "",
                uiType: task.kind === "console" ? "console" : task.kind === "web" ? "web" : "",
              });
              report = scoreRun({ ...evidence, contract: evidence.contract ?? contract });
            } catch (e) {
              report = {
                score: null,
                dims: [] as ScoreDim[],
                skipped: [] as ScoreDim[],
                verdict: "empty" as const,
                summary: `执行异常，无可评证据：${e instanceof Error ? e.message : String(e)}`,
              };
            }
            const rec: TaskRunRecord = {
              taskId: task.id,
              variant,
              score: report.score,
              verdict: report.verdict,
              hash,
              at,
              summary: report.summary,
            };
            out.push(rec);
            this.records.push(rec);
            opts.onProgress?.(`[${variant}] ${task.id} → ${report.summary}`);
          }
        }
        this.lastRunAt = Date.now();
        this.persist();
        return {
          ran: out.length,
          skipped,
          records: out,
          compare: this.compare(hash),
        };
      } finally {
        this.running = false;
      }
    },

    /** 按当前考卷比对最新一轮 baseline / evolved；只告警，不回滚 */
    compare(hash?: string): (ABCompare & { paired?: number; dropped?: number }) | null {
      const h = hash ?? taskSetHash();
      const baselines = latestByTask(this.records, "baseline", h);
      const evolveds = latestByTask(this.records, "evolved", h);
      if (!baselines.length || !evolveds.length) return null;
      // 按 taskId 对齐（只比两边都跑过的任务）
      const byId = new Map(evolveds.map((r) => [r.taskId, r]));
      const bReports = baselines
        .filter((b) => byId.has(b.taskId))
        .map((b) => ({ score: b.score, dims: [], skipped: [], verdict: "empty" as const, summary: "" }));
      const eReports = baselines
        .filter((b) => byId.has(b.taskId))
        .map((b) => {
          const e = byId.get(b.taskId)!;
          return { score: e.score, dims: [], skipped: [], verdict: "empty" as const, summary: "" };
        });
      return compareSets(bReports, eReports);
    },

    reset() {
      this.records = [];
      this.persist();
    },
  },
});
