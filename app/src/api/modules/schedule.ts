// schedule 桥：用户级主动执行（对照 OpenClaw cron/hooks/webhook）。
// 定时任务 + webhook 本地触发 + 主动推送；**显式授权门**（enabledGlobal 默认 false，
// 前端开启前须经 security.request 确认——计划任务/服务持久化是安全红线）。
import { invoke } from "@tauri-apps/api/core";

/** 单条用户级主动任务 */
export interface ScheduleTask {
  id: string;
  name: string;
  /** 简化 cron：every:30s / every:5m / every:1h / daily:HH:MM（UTC） */
  schedule: string;
  /** 到点要执行的指令（交给总控派发） */
  prompt: string;
  /** 可选目标 agent/技能（空 = 默认总控） */
  target: string;
  enabled: boolean;
  lastRunAt: number;
  lastStatus: string;
  runCount: number;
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
};
