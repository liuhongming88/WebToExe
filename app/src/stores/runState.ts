// L7 P3 · 长任务检查点（前端镜像 + IPC 持久化）
//
// 职责边界：
//   - 后端 `kernel::run_state` 是**磁盘权威**：原子写、索引、digest、锚点清理、损坏降级；
//   - 本 store 是 RunState 的唯一生产者：总控与工具循环都经这里创建/变更并提交完整快照；
//   - 本 store 只在内存维护「当前任务镜像」，每个关键节点调用 save 落盘；brain 不另建快照；
//   - 预算只是只读镜像，真正的账本仍是 kernel::budget / quota_core，绝不在这里二次记账。
//
// 测试 / 浏览器环境（无 Tauri）下：create/revise/step 仍可用，save 静默跳过。

import { defineStore } from "pinia";
import { api } from "../api/invoke";
// 直接从 base 拿 isTauriReady：orchestrator 单测会整体 mock api/invoke，
// 若从这里取会在无 Tauri 的测试里变成 undefined 调用。
import { isTauriReady } from "../api/base";
import type {
  CheckpointSummaryDTO,
  ConfidenceDTO,
  EnvDriftDTO,
  GoalDiffDTO,
  LoadedCheckpointDTO,
  RunStateDTO,
  SaveOutcomeDTO,
} from "../api/modules/runState";
import {
  appendStep,
  createRunState,
  currentGoal,
  reviseGoal as reviseGoalState,
} from "../utils/goalSpec";
import { detectDomain } from "../utils/domainProfile";

/**
 * 写盘串行链：noteCheckpoint 是 fire-and-forget，多个阶段可能同时触发 save。
 * 后端按 index.latest_seq 分配新序号，并发写会抢同一个文件名 —— 这里串起来。
 */
let saveChain: Promise<unknown> = Promise.resolve();

/** 启动自动归档天数：超过该天数仍未完成的检查点直接清理，避免任务池无限膨胀 */
const STALE_CHECKPOINT_DAYS = 3;

interface SaveState {
  current: RunStateDTO | null;
  summaries: CheckpointSummaryDTO[];
  lastSave: SaveOutcomeDTO | null;
  warnings: string[];
  drift: EnvDriftDTO[];
  restoredFromSeq: number;
  degraded: boolean;
}

export const useRunStateStore = defineStore("runState", {
  state: (): SaveState => ({
    current: null,
    summaries: [],
    lastSave: null,
    warnings: [],
    drift: [],
    restoredFromSeq: 0,
    degraded: false,
  }),
  getters: {
    /** 当前任务是否可恢复（存在检查点且尚未完成） */
    resumable: (s): boolean => !!s.current && s.current.isPaused,
    /** 是否有更早的未完成任务（启动时提示用） */
    unfinished: (s): CheckpointSummaryDTO[] =>
      s.summaries
        .filter(
          (x) => x.isPaused || (x.resumeNote.length > 0 && !x.resumeNote.includes("done")),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt),
    /** 目标清晰度：[量化验收数, 歧义数] */
    goalClarity: (s): [number, number] => {
      const g = s.current ? currentGoal(s.current) : null;
      return [g?.quantAcceptance.length ?? 0, g?.ambiguityMarks.length ?? 0];
    },
    goalDiff: (s): GoalDiffDTO | null => {
      const raw = s.current?.blackboard.__goalDiff;
      if (!raw) return null;
      try {
        return JSON.parse(raw) as GoalDiffDTO;
      } catch {
        return null;
      }
    },
  },
  actions: {
    /** 新建/替换当前任务状态（不落盘，由调用方决定何时 save） */
    create(requirement: string, domainTag?: string): RunStateDTO {
      const tag = domainTag ?? detectDomain(requirement);
      this.current = createRunState(requirement, tag);
      this.lastSave = null;
      this.warnings = [];
      this.drift = [];
      this.restoredFromSeq = 0;
      this.degraded = false;
      return this.current;
    },

    /** 写盘；无 Tauri / 无当前任务时静默返回 null（不影响主流程） */
    async save(): Promise<SaveOutcomeDTO | null> {
      if (!this.current || !isTauriReady()) return null;
      if (typeof api.runStateSave !== "function") return null;
      // 串行化：同一时刻只允许一个 save 在途，避免并发抢序号/覆盖索引
      const run = saveChain.then(async () => {
        if (!this.current) return null;
        try {
          const outcome = await api.runStateSave({
            ...this.current,
            checkpointSeq: this.current.checkpointSeq,
          });
          if (outcome) {
            this.lastSave = outcome;
            this.current.checkpointSeq = outcome.seq;
            this.warnings = outcome.warnings ?? [];
          }
          return outcome;
        } catch (e) {
          this.warnings = [`检查点保存失败：${e instanceof Error ? e.message : String(e)}`];
          return null;
        }
      });
      saveChain = run.catch(() => undefined);
      return run;
    },

    /** 读取检查点；返回 null 表示无 Tauri / 无检查点。 */
    async load(taskId: string): Promise<LoadedCheckpointDTO | null> {
      if (!isTauriReady() || typeof api.runStateLoad !== "function") return null;
      try {
        const loaded = await api.runStateLoad(taskId);
        if (!loaded) return null;
        this.current = loaded.state;
        this.warnings = [...(loaded.warnings ?? [])];
        this.restoredFromSeq = loaded.seq;
        this.degraded = loaded.degraded;
        return loaded;
      } catch (e) {
        this.warnings = [`检查点恢复失败：${e instanceof Error ? e.message : String(e)}`];
        return null;
      }
    },

    /** 刷新检查点列表（启动检测 / 设置页展示） */
    async refresh(): Promise<CheckpointSummaryDTO[]> {
      // 单测会 mock api/invoke，可能没有这个命令：缺函数时按「无检查点」处理
      if (typeof api.runStateList !== "function") {
        this.summaries = [];
        return this.summaries;
      }
      const list = await api.runStateList().catch(() => null);
      this.summaries = list ?? [];
      return this.summaries;
    },

    async remove(taskId: string): Promise<boolean> {
      if (!isTauriReady() || typeof api.runStateDelete !== "function") return false;
      try {
        await api.runStateDelete(taskId);
        if (this.current?.taskId === taskId) this.current = null;
        await this.refresh();
        return true;
      } catch {
        return false;
      }
    },

    /**
     * 自动归档：清理超过 N 天未更新、且仍未完成的检查点（当前任务除外）。
     * 只处理未完成的，已完成的历史不在这里动。返回清理条数。
     */
    async pruneStale(days = STALE_CHECKPOINT_DAYS): Promise<number> {
      if (typeof api.runStateList !== "function" || typeof api.runStateDelete !== "function") return 0;
      const list = await api.runStateList().catch(() => null);
      if (!list?.length) return 0;
      const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
      let removed = 0;
      for (const cp of list) {
        if (cp.taskId === this.current?.taskId) continue;
        const unfinished = cp.isPaused || (cp.resumeNote.length > 0 && !cp.resumeNote.includes("done"));
        if (!unfinished || cp.updatedAt >= cutoff) continue;
        const ok = await api
          .runStateDelete(cp.taskId)
          .then(() => true)
          .catch(() => false);
        if (ok) removed += 1;
      }
      if (removed) await this.refresh();
      return removed;
    },

    /** 目标变更：旧步骤置 stale，追加新版本，并把 diff 写进黑板供 UI/日志读取 */
    revise(requirement: string, note: string): GoalDiffDTO | null {
      if (!this.current) return null;
      const { state, diff } = reviseGoalState(this.current, requirement, note);
      this.current = {
        ...state,
        blackboard: { ...state.blackboard, __goalDiff: JSON.stringify(diff) },
      };
      return diff;
    },

    /** 追加一步（工具 / 诊断 / 补丁 / 构建），并更新预算镜像的步数 */
    step(
      agentRole: string,
      action: string,
      payload: string,
      confidence: ConfidenceDTO,
    ): number {
      if (!this.current) return 0;
      const { state, seq } = appendStep(this.current, {
        agentRole,
        action,
        payload,
        confidence,
      });
      this.current = state;
      return seq;
    },

    /** 记录阶段（断点说明），便于恢复时告诉用户停在哪 */
    notePhase(phase: string, paused = false): void {
      if (!this.current) return;
      this.current = {
        ...this.current,
        resumeNote: `阶段：${phase}`,
        isPaused: paused,
        updatedAt: Date.now(),
      };
    },

    setPaused(paused: boolean): void {
      if (!this.current) return;
      this.current = { ...this.current, isPaused: paused, updatedAt: Date.now() };
    },

    /** 采集项目文件基线（保存前调用；失败静默） */
    async recordEnv(root: string, files: string[]): Promise<void> {
      if (!this.current || !root || !files.length) return;
      if (typeof api.runStateChecksums !== "function") return;
      const sums = await api.runStateChecksums(root, files).catch(() => null);
      if (sums && Object.keys(sums).length) {
        this.current = { ...this.current, envChecksums: sums, updatedAt: Date.now() };
      }
    },

    /** 恢复前环境漂移检测（返回变更/缺失文件） */
    async checkEnvDrift(root: string): Promise<EnvDriftDTO[]> {
      if (!this.current || !root || !isTauriReady()) return [];
      if (typeof api.runStateEnvDrift !== "function") return [];
      const drift = await api
        .runStateEnvDrift(this.current.taskId, root)
        .catch(() => null);
      this.drift = drift ?? [];
      return this.drift;
    },

    reset(): void {
      this.current = null;
      this.lastSave = null;
      this.warnings = [];
      this.drift = [];
      this.restoredFromSeq = 0;
      this.degraded = false;
    },
  },
});
