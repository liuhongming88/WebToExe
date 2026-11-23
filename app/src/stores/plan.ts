// Plan 全局状态：把 toolLoop 里的 Plan 存到 Pinia，供 UI（PlanPipeline）实时渲染流水线。
// 与 planEvolution.ts 的分工：那边是纯函数（schema/状态机），这边只管「当前计划 + 历史」。

import { defineStore } from "pinia";
import type { Plan } from "./planEvolution";

const MAX_HISTORY = 20;

export const usePlanStore = defineStore("plan", {
  state: () => ({
    current: null as Plan | null,
    history: [] as Plan[],
  }),
  getters: {
    /** 当前正在执行的步骤（status=doing） */
    activeStep: (s) => s.current?.steps.find((x) => x.status === "doing") ?? null,
    /** 全部步骤是否已结束（done/skipped/blocked/failed 都算结束） */
    settled: (s) =>
      !!s.current &&
      s.current.steps.every(
        (x) => x.status === "done" || x.status === "skipped" || x.status === "blocked" || x.status === "failed",
      ),
  },
  actions: {
    setPlan(plan: Plan | null) {
      if (!plan) {
        this.current = null;
        return;
      }
      const next = JSON.parse(JSON.stringify(plan)) as Plan;
      // 只在版本变化时记历史，避免 toolLoop 每轮回调把 history 刷满
      if (!this.current || next.version !== this.current.version) {
        this.history.push(next);
        if (this.history.length > MAX_HISTORY) this.history.splice(0, this.history.length - MAX_HISTORY);
      }
      this.current = next;
    },
    clear() {
      this.current = null;
      this.history = [];
    },
  },
});
