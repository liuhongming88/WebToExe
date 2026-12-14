// schedule 桥：用户级主动执行（对照 OpenClaw cron/hooks/webhook）。
// 定时任务 + webhook 本地触发 + 主动推送；**显式授权门**（enabledGlobal 默认 false，
// 前端开启前须经 security.request 确认——计划任务/服务持久化是安全红线）。
import { invoke } from "@tauri-apps/api/core";

/** 单条用户级主动任务 */
export interface ScheduleTask {
  id: string;
  name: string;
  /** 调度表达式：every:30s / every:5m / every:1h / daily:HH:MM（本地时区）
   *  / weekly:<day>,<HH:MM>（day 0-6，0=周日）/ cron:<分 时 日 月 周>（5 字段，支持通配星号、步长除号n、范围 a-b、列举 a,b） */
  schedule: string;
  /** 执行指令（prompt 类型：交给总控派发；tool 类型：直调工具） */
  prompt: string;
  /** 可选目标 agent/技能（空 = 默认总控） */
  target: string;
  /** 执行方式：prompt（模型回合，默认）/ tool（直调工具，不走模型） */
  runType: string;
  /** tool 直调的工具名（runType=tool 时使用） */
  toolName: string;
  /** tool 直调入参（JSON 对象字符串） */
  toolInput: string;
  enabled: boolean;
  lastRunAt: number;
  lastStatus: string;
  runCount: number;
}

/** 单条执行历史 */
export interface ScheduleHistoryEntry {
  id: string;
  at: number;
  ok: boolean;
  summary: string;
  ms: number;
}

/** 持久化容器：授权门状态 + 任务表 */
export interface ScheduleState {
  enabledGlobal: boolean;
  tasks: ScheduleTask[];
}

export const scheduleApi = {
  /** 读授权门状态 + 任务表 */
  scheduleState: () => invoke<ScheduleState>("schedule_state"),
  /** 新建/覆盖任务 */
  scheduleSaveTask: (task: ScheduleTask) => invoke<ScheduleState>("schedule_save_task", { task }),
  /** 删除任务 */
  scheduleDeleteTask: (id: string) => invoke<ScheduleState>("schedule_delete_task", { id }),
  /** 显式授权门：置全局开关（前端须先过 security.request） */
  scheduleSetGlobal: (enabled: boolean) => invoke<boolean>("schedule_set_global", { enabled }),
  /** 立即触发一条任务（手动/调试） */
  scheduleTrigger: (id: string) => invoke<void>("schedule_trigger", { id }),
  /** 前端执行完回写状态（主动推送闭环） */
  scheduleNote: (id: string, ok: boolean, summary: string) =>
    invoke<void>("schedule_note", { id, ok, summary }),
  /** 读某任务执行历史（最多 n 条，每任务 50 条） */
  scheduleHistory: (id: string, n: number) =>
    invoke<ScheduleHistoryEntry[]>("schedule_history", { id, n }),
};
