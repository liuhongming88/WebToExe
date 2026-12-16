// schedule 桥：用户级主动执行（对照 OpenClaw cron/hooks/webhook）。
// 定时任务 + webhook 本地触发 + 主动推送；**显式授权门**（enabledGlobal 默认 false，
// 前端开启前须经 security.request 确认——计划任务/服务持久化是安全红线）。
import { invoke } from "@tauri-apps/api/core";
import type { AgentScheduleFire } from "../events";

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
  /** 补跑次数：应用关闭/关机期间错过、重启后补跑过的累计次数 */
  missedCount: number;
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

/** 开机自启（系统级守护）状态 */
export interface AutostartState {
  /** 当前平台是否支持（非 Windows 为 false） */
  supported: boolean;
  enabled: boolean;
  /** 已登记的启动命令（未开启时为空） */
  command: string;
  /** 当前可执行文件路径 */
  exePath: string;
  /** 已登记但指向的不是当前 exe（程序被移动/换安装目录）——UI 必须提示，不能谎报已生效 */
  stale: boolean;
}

export const scheduleApi = {
  /** 读授权门状态 + 任务表 */
  scheduleState: () => invoke<ScheduleState>("schedule_state"),
  /** 新建/覆盖任务（后端只覆盖配置字段，运行统计由调度器维护） */
  scheduleSaveTask: (task: ScheduleTask) => invoke<ScheduleState>("schedule_save_task", { task }),
  /** 删除任务 */
  scheduleDeleteTask: (id: string) => invoke<ScheduleState>("schedule_delete_task", { id }),
  /** 单独改启用状态（避免整对象保存把运行统计覆盖回旧值） */
  scheduleSetEnabled: (id: string, enabled: boolean) =>
    invoke<ScheduleState>("schedule_set_enabled", { id, enabled }),
  /** 显式授权门：置全局开关（前端须先过 security.request） */
  scheduleSetGlobal: (enabled: boolean) => invoke<boolean>("schedule_set_global", { enabled }),
  /** 立即触发一条任务（手动/调试） */
  scheduleTrigger: (id: string) => invoke<void>("schedule_trigger", { id }),
  /** 前端执行完回写状态（主动推送闭环）；runId 用于从待执行队列确认移除，
   *  status 为执行语义（ok / error / dispatched），不传则按 ok 推导 */
  scheduleNote: (id: string, ok: boolean, summary: string, runId?: string, status?: string) =>
    invoke<void>("schedule_note", { id, ok, summary, runId, status }),
  /** 读某任务执行历史（最多 n 条，每任务 50 条） */
  scheduleHistory: (id: string, n: number) =>
    invoke<ScheduleHistoryEntry[]>("schedule_history", { id, n }),
  /** 前端 fire 监听已就绪：补跑会等这个标记，避免启动瞬间事件打空 */
  scheduleFrontendReady: () => invoke<void>("schedule_frontend_ready"),
  /** 兜底拉取未确认的待执行队列（emit 丢失时靠它补上） */
  schedulePendingTake: () => invoke<AgentScheduleFire[]>("schedule_pending_take"),
  /** 读开机自启（系统级守护）状态 */
  scheduleAutostartGet: () => invoke<AutostartState>("schedule_autostart_get"),
  /** 登记/取消开机自启（前端须先过 security.request） */
  scheduleAutostartSet: (enabled: boolean) =>
    invoke<AutostartState>("schedule_autostart_set", { enabled }),
};
