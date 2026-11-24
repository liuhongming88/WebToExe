// L7 P3 · 长任务检查点 IPC（与 Rust kernel::run_state 的 camelCase DTO 一一对应）
import { invoke } from "@tauri-apps/api/core";
import { invokeSafe } from "../base";

export interface ConfidenceDTO {
  value: number;
  basis: string;
  ceiling: number;
  unknown: boolean;
}

export interface TaskStepDTO {
  stepId: string;
  seq: number;
  agentRole: string;
  action: string;
  payload: string;
  confidence: ConfidenceDTO;
  timestamp: number;
  isStale: boolean;
}

export interface GoalVersionDTO {
  versionId: string;
  parentId: string | null;
  rawGoal: string;
  parsedSubgoals: string[];
  quantAcceptance: string[];
  ambiguityMarks: string[];
  changeNote: string;
  timestamp: number;
}

export interface GoalSpecDTO {
  rawGoal: string;
  parsedSubgoals: string[];
  quantAcceptance: string[];
  ambiguityMarks: string[];
}

export interface GoalDiffDTO {
  fromVersion: string | null;
  toVersion: string;
  changed: boolean;
  rawChanged: boolean;
  addedSubgoals: string[];
  removedSubgoals: string[];
  addedAcceptance: string[];
  removedAcceptance: string[];
  ambiguityAdded: string[];
  ambiguityResolved: string[];
  note: string;
}

export interface BudgetMirrorDTO {
  tokenUsed: number;
  tokenQuota: number;
  costMicros: number;
  wallMsUsed: number;
  stepCount: number;
}

export interface RunStateDTO {
  schemaVersion: number;
  taskId: string;
  requirement: string;
  currentGoalVersion: string;
  goalHistory: GoalVersionDTO[];
  steps: TaskStepDTO[];
  blackboard: Record<string, string>;
  budget: BudgetMirrorDTO;
  domainTag: string;
  checkpointSeq: number;
  isPaused: boolean;
  pendingApproval: boolean;
  envChecksums: Record<string, string>;
  resumeNote: string;
  updatedAt: number;
}

export interface SaveOutcomeDTO {
  taskId: string;
  seq: number;
  digest: string;
  anchor: boolean;
  path: string;
  warnings: string[];
}

export interface LoadedCheckpointDTO {
  state: RunStateDTO;
  seq: number;
  degraded: boolean;
  indexRecovered: boolean;
  skippedCorrupt: number[];
  warnings: string[];
}

export interface CheckpointSummaryDTO {
  taskId: string;
  latestSeq: number;
  updatedAt: number;
  requirement: string;
  domainTag: string;
  goalVersions: number;
  steps: number;
  isPaused: boolean;
  resumeNote: string;
  lastChangeNote: string;
}

export interface EnvDriftDTO {
  path: string;
  expected: string;
  actual: string | null;
}

export interface DomainInfoDTO {
  tag: string;
  displayName: string;
  subgoalTemplates: string[];
  acceptanceHints: string[];
  requiresObjectiveEvidence: boolean;
  confidenceCeiling: number;
}

export const runStateApi = {
  /** 写入一份全状态快照（后端原子落盘 + 索引 + 锚点清理） */
  runStateSave: (state: RunStateDTO) => invoke<SaveOutcomeDTO>("run_state_save", { state }),
  /** 读取最近有效检查点；损坏时自动降级（degraded=true） */
  runStateLoad: (taskId: string) => invoke<LoadedCheckpointDTO>("run_state_load", { taskId }),
  /** 列出所有任务的检查点摘要（按更新时间倒序） */
  runStateList: () => invokeSafe<CheckpointSummaryDTO[]>("run_state_list", {}),
  /** 删除任务检查点 */
  runStateDelete: (taskId: string) => invoke<void>("run_state_delete", { taskId }),
  /** 纯规则目标派生：子目标 / 量化验收 / 歧义标记 */
  runStateDeriveGoal: (raw: string) => invokeSafe<GoalSpecDTO>("run_state_derive_goal", { raw }),
  /** 领域识别：code / novel / video / doc */
  runStateDetectDomain: (text: string) =>
    invokeSafe<string>("run_state_detect_domain", { text }),
  /** 领域适配器清单（子目标模板 + 验收提示） */
  runStateDomainProfiles: () => invokeSafe<DomainInfoDTO[]>("run_state_domain_profiles", {}),
  /** 采集文件 sha256（保存检查点前记录环境基线） */
  runStateChecksums: (root: string, files: string[]) =>
    invokeSafe<Record<string, string>>("run_state_checksums", { root, files }),
  /** 恢复前环境漂移检测 */
  runStateEnvDrift: (taskId: string, root: string) =>
    invokeSafe<EnvDriftDTO[]>("run_state_env_drift", { taskId, root }),
};
