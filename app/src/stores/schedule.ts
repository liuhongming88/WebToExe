// 用户级主动执行 store（对照 OpenClaw cron/hooks/webhook）。
// 能力闭环：定时任务/webhook 到点（Rust emit agent-schedule:fire）→ 这里调总控派发执行
// → 结果回写（schedule_note）+ 日志/toast 主动推送。
// **显式授权门**：setGlobal(true) 必须先过 security.request 确认（计划任务/服务持久化是
// 安全红线），绝不让「提示词自觉」成为唯一防线。
import { defineStore } from "pinia";
import { api, errMsg } from "../api/invoke";
import { onAgentScheduleFire, type AgentScheduleFire } from "../api/events";
import type { ScheduleTask } from "../api/modules/schedule";
import { useLogStore } from "./log";
import { useToastStore } from "./toast";
import { useSecurityStore } from "./security";

/** 执行日志单项（内存态，仅本次运行；Rust 侧 lastStatus 已持久化） */
export interface ScheduleLogItem {
  at: number;
  id: string;
  name: string;
  ok: boolean;
  summary: string;
}

const MAX_LOG = 50;

export const useScheduleStore = defineStore("schedule", {
  state: () => ({
    /** 显式授权门状态（false = 调度器/webhook 都不触发） */
    enabledGlobal: false,
    /** 任务表 */
    tasks: [] as ScheduleTask[],
    /** 触发日志（内存态，仅本次运行；Rust 侧 lastStatus 已持久化） */
    fireLog: [] as ScheduleLogItem[],
    /** 各任务执行历史（懒加载：SchedulePanel 打开时按 id 拉取） */
    historyByTask: {} as Record<string, import("../api/modules/schedule").ScheduleHistoryEntry[]>,
    /** 防重复注册 */
    listenerReady: false,
    /** 操作中标记 */
    busy: "",
  }),
  actions: {
    async load() {
      try {
        const s = await api.scheduleState();
        this.enabledGlobal = s.enabledGlobal;
        this.tasks = s.tasks ?? [];
      } catch (e) {
        useToastStore().push(`主动执行状态读取失败：${errMsg(e)}`);
      }
    },

    /** 注册 fire 监听 + 加载状态（主界面挂载时调用一次；幂等防重复） */
    async initListeners() {
      if (this.listenerReady) return;
      this.listenerReady = true;
      try {
        // 防御：老版本后端/测试环境未提供该监听时跳过，绝不让主动执行阻断启动
        if (typeof onAgentScheduleFire === "function") {
          await onAgentScheduleFire((p) => this.handleFire(p));
        }
      } catch {
        /* 监听失败不阻断：主动执行是增强 */
      }
      await this.load();
    },

    /** fire 处理：主动推送 + 派发执行（prompt=模型回合 / tool=直调工具）+ 结果回写 */
    async handleFire(p: AgentScheduleFire) {
      const log = useLogStore();
      const toast = useToastStore();
      const label = p.runType === "tool" ? `工具·${p.toolName || "?"}` : p.prompt;
      log.push("SCHEDULE", `[定时任务 · ${p.name}] ${label}`, "info");
      toast.push(`主动任务「${p.name}」已触发执行`, 4000);
      try {
        let ok: boolean;
        let summary: string;
        if (p.runType === "tool") {
          // 确定性轻量任务：直接调工具，不走模型（executeTool 统一入口）
          let args: Record<string, unknown> = {};
          if (p.toolInput) {
            try {
              args = JSON.parse(p.toolInput) || {};
            } catch {
              args = {};
            }
          }
          const { executeTool } = await import("./toolRegistry");
          const r = await executeTool({ name: p.toolName, args }, {});
          ok = r.ok === true;
          summary = ok
            ? `工具「${p.toolName}」完成（${r.elapsedMs}ms）`
            : `工具失败：${r.error?.message ?? "未知"}`;
        } else {
          const { useOrchestratorStore } = await import("./orchestrator");
          const ok2 = await useOrchestratorStore().dispatch(p.prompt);
          ok = ok2;
          summary = ok2 ? "已接管执行" : "总控忙/未接管（可能已有任务在跑）";
        }
        await api.scheduleNote(p.id, ok, summary);
        log.push("SCHEDULE", `[定时任务 · ${p.name}] ${summary}`, ok ? "ok" : "warn");
        this.pushLog(p, ok, summary);
      } catch (e) {
        const msg = errMsg(e);
        await api.scheduleNote(p.id, false, msg);
        log.push("SCHEDULE", `[定时任务 · ${p.name}] 执行异常：${msg}`, "err");
        this.pushLog(p, false, msg);
      }
    },

    /** 新增执行日志（截断到 MAX_LOG） */
    pushLog(p: AgentScheduleFire, ok: boolean, summary: string) {
      this.fireLog.unshift({ at: Date.now(), id: p.id, name: p.name, ok, summary });
      if (this.fireLog.length > MAX_LOG) this.fireLog.length = MAX_LOG;
    },

    /** 显式授权门：开启前必须 security.request 确认 */
    async setGlobal(enabled: boolean): Promise<boolean> {
      if (enabled) {
        const ok = await useSecurityStore().request({
          title: "开启用户级主动执行",
          subtitle: "定时任务 / Webhook 本地触发",
          items: [
            "计划任务 / 服务持久化属于安全红线：开启后智能体无需你开口即可定时执行指令。",
            "已启用的定时任务按 cron 到点自动触发；Webhook（127.0.0.1:8797）可本地 HTTP 触发任务。",
            "任务只执行你配置的指令。建议限定为只读/分析类，勿配置高危写盘/执行指令。",
          ],
          level: "warn",
          confirmText: "我已评估风险，开启",
          requireCheck: true,
        });
        if (!ok) return false;
      }
      const v = await api.scheduleSetGlobal(enabled);
      this.enabledGlobal = v;
      useToastStore().push(v ? "用户级主动执行已开启（授权门通过）" : "已关闭主动执行");
      return v;
    },

    async saveTask(task: ScheduleTask): Promise<boolean> {
      this.busy = "save";
      try {
        const s = await api.scheduleSaveTask(task);
        this.tasks = s.tasks ?? [];
        useToastStore().push(`任务「${task.name}」已保存`);
        return true;
      } catch (e) {
        useToastStore().push(`保存失败：${errMsg(e)}`);
        return false;
      } finally {
        this.busy = "";
      }
    },

    async deleteTask(id: string): Promise<boolean> {
      this.busy = `del:${id}`;
      try {
        const s = await api.scheduleDeleteTask(id);
        this.tasks = s.tasks ?? [];
        useToastStore().push("任务已删除");
        return true;
      } catch (e) {
        useToastStore().push(`删除失败：${errMsg(e)}`);
        return false;
      } finally {
        this.busy = "";
      }
    },

    /** 立即触发（手动/调试） */
    async trigger(id: string): Promise<void> {
      this.busy = `trig:${id}`;
      try {
        await api.scheduleTrigger(id);
        useToastStore().push("已触发（若总控空闲将执行）");
      } catch (e) {
        useToastStore().push(`触发失败：${errMsg(e)}`);
      } finally {
        this.busy = "";
      }
    },

    /** 切换任务启用状态 */
    async toggle(task: ScheduleTask): Promise<void> {
      await this.saveTask({ ...task, enabled: !task.enabled });
    },

    /** 懒加载某任务执行历史（最多 20 条；失败静默，不阻断面板） */
    async loadHistory(id: string): Promise<void> {
      try {
        const rows = await api.scheduleHistory(id, 20);
        this.historyByTask = { ...this.historyByTask, [id]: rows };
      } catch {
        /* 历史读取失败不影响主流程 */
      }
    },
  },
});
