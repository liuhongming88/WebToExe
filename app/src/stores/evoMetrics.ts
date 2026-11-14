// Self-Improving 级别四 · 演进④：自进化评估。
// 量化「主脑自进化」的收益：跟踪自进化修复（工具循环改码闭环）被应用后任务的成败，
// 以及 FixMemory（策略自进化沉淀）的写入数。数据 localStorage 持久化，跨会话累计。

import { defineStore } from "pinia";

/** 持久化 key */
const KEY = "__wte_evo_metrics";

interface EvoStats {
  /** 自进化修复被应用次数（编译失败→工具改码→编译成功 闭环达成） */
  applied: number;
  /** 应用自进化修复后，任务最终成功次数 */
  wins: number;
  /** 应用自进化修复后，任务最终失败次数 */
  losses: number;
  /** FixMemory 写入次数（策略自进化沉淀的「报错→修法」记忆） */
  fixWrites: number;
}

function readPersisted(): EvoStats {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { applied: 0, wins: 0, losses: 0, fixWrites: 0 };
    const p = JSON.parse(raw) as Partial<EvoStats>;
    return {
      applied: Number(p.applied) || 0,
      wins: Number(p.wins) || 0,
      losses: Number(p.losses) || 0,
      fixWrites: Number(p.fixWrites) || 0,
    };
  } catch {
    return { applied: 0, wins: 0, losses: 0, fixWrites: 0 };
  }
}

export const useEvoMetricsStore = defineStore("evoMetrics", {
  state: () => ({ stats: readPersisted() }),
  getters: {
    /** 有成败记录的自进化修复次数 */
    repairTotal: (s) => s.stats.wins + s.stats.losses,
    /** 自进化修复后任务成功率（0-100，无样本返回 0） */
    repairSuccessRate: (s) => {
      const total = s.stats.wins + s.stats.losses;
      return total > 0 ? Math.round((s.stats.wins / total) * 100) : 0;
    },
  },
  actions: {
    persist() {
      try {
        localStorage.setItem(KEY, JSON.stringify(this.stats));
      } catch {
        /* 持久化失败不影响会话 */
      }
    },
    /** 自进化修复被应用（selfEvoCtx 建立） */
    noteApply() {
      this.stats.applied += 1;
      this.persist();
    },
    /** 应用自进化修复的任务最终成功 */
    noteWin() {
      this.stats.wins += 1;
      this.persist();
    },
    /** 应用自进化修复的任务最终失败 */
    noteLoss() {
      this.stats.losses += 1;
      this.persist();
    },
    /** FixMemory 沉淀一条 */
    noteFixWrite() {
      this.stats.fixWrites += 1;
      this.persist();
    },
    reset() {
      this.stats = { applied: 0, wins: 0, losses: 0, fixWrites: 0 };
      this.persist();
    },
  },
});
