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

/** 开机自启默认态（不支持 / 未登记） */
function AUTOSTART_OFF(): import("../api/modules/schedule").AutostartState {
  return { supported: false, enabled: false, command: "", exePath: "", stale: false };
}

// ---------------------------------------------------------------------------
// 串行执行队列
//
// 为什么必须串行：总控只允许一条流水线（orchestrator.dispatch 的 dispatching/running
// 闸门），多个 fire 并发进来时后面的会直接「忙」掉；而 Rust 侧的 lastRunAt/runCount
// 在 emit 之前就已推进 —— 等于「没执行却记成执行过」。这里改成排队：
// 忙就等一会儿重试，既不丢任务，也不把「忙」写成失败。
// ---------------------------------------------------------------------------

/** 待执行（模块级：store 实例是单例，放 state 反而会被 devtools 序列化干扰） */
const fireQueue: AgentScheduleFire[] = [];
/** 已受理的 runId：事件与待执行队列是双通道，同一个 runId 只能执行一次 */
const seenRunIds = new Set<string>();
/** 是否正在消费队列 */
let draining = false;
/** 队首任务因总控忙已重试次数 */
let busyRetries = 0;
/** 总控忙时的最大重试次数（每次间隔 BUSY_RETRY_MS） */
const BUSY_RETRY_MAX = 12;
const BUSY_RETRY_MS = 5000;

/** 工具入参解析结果（纯函数，可单测）：绝不把非法 JSON 静默降级成 `{}` 继续执行 */
export function parseToolArgs(
  raw: string | undefined,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const text = (raw ?? "").trim();
  if (!text) return { ok: true, args: {} };
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    return { ok: false, error: "必须是 JSON 对象（不能是数组/null/字面量）" };
  }
  return { ok: true, args: v as Record<string, unknown> };
}

/** 补跑提示文案：心跳最多比真实退出晚 60s，所以措辞用「距上次调度心跳」而不是精确离线时长 */
export function missedNoteOf(missed: boolean | undefined, gapSecs: number | undefined): string {
  if (!missed) return "";
  const minutes = Math.max(1, Math.round((gapSecs ?? 0) / 60));
  return `（距上次调度心跳约 ${minutes} 分钟，补跑一次）`;
}

/**
 * 待执行队列拉回的条目统一标成「重放补发」（纯函数，可单测）。
 *
 * 队列语义是 at-least-once：上次可能**已经执行完**、只是回执没落盘（崩溃/被强杀），
 * 不标记的话前端会把同一条指令当成全新触发再跑一遍，副作用（写文件/提交/发消息）翻倍。
 */
export function markReplay<T extends { replay?: boolean }>(list: T[]): T[] {
  return list.map((p) => ({ ...p, replay: true }));
}

/**
 * 重放守卫前缀（纯函数，可单测）：只有 prompt 任务需要，tool 任务只放行只读工具（天然幂等）。
 */
export function replayGuardOf(replay: boolean | undefined, runType: string | undefined): string {
  if (!replay) return "";
  if ((runType ?? "prompt") === "tool") return "";
  return "【重放保护】这是上次未回执执行的补发，可能已经执行过。请先核对目标是否已完成；已完成的不要重复执行写文件/提交/发送等副作用，只回报当前状态。\n";
}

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
    /** 开机自启（系统级守护）状态 */
    autostart: AUTOSTART_OFF(),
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
      await this.loadAutostart();
    },

    /** 读开机自启状态（非 Windows / 老后端静默降级为不支持） */
    async loadAutostart() {
      try {
        // 老后端/测试桩可能没有该命令：返回空值时回落默认「不支持」，绝不让面板读到 undefined
        this.autostart = (await api.scheduleAutostartGet()) ?? AUTOSTART_OFF();
      } catch {
        this.autostart = AUTOSTART_OFF();
      }
    },

    /** 开机自启开关：开启前必须过 security.request（服务持久化是安全红线） */
    async setAutostart(enabled: boolean): Promise<boolean> {
      // 防连点：手快时会同时弹两个确认框，且后到的响应可能先写回（状态与注册表不一致）
      if (this.busy === "autostart") return this.autostart.enabled;
      if (enabled) {
        const ok = await useSecurityStore().request({
          title: "登记开机自启（系统级守护）",
          subtitle: "让定时任务在重启后仍能到点唤醒",
          items: [
            "会在当前用户的启动项（HKCU\\...\\Run）写入一条启动命令，不开服务、不写计划任务。",
            "用户登录后在**托盘静默启动**（不弹主窗口），离线期间错过的定时任务会在启动后补跑一次。",
            "随时可在本页一键撤销；撤销不会删除任何任务配置。",
          ],
          level: "warn",
          confirmText: "我已了解，登记自启",
          requireCheck: true,
        });
        if (!ok) return false;
      }
      this.busy = "autostart";
      try {
        this.autostart = (await api.scheduleAutostartSet(enabled)) ?? AUTOSTART_OFF();
        useToastStore().push(
          this.autostart.enabled
            ? this.autostart.stale
              ? "已登记开机自启，但指向的不是当前程序（程序被移动过），建议重新登记"
              : "已登记开机自启（登录后静默驻留托盘）"
            : "已取消开机自启",
        );
        return this.autostart.enabled;
      } catch (e) {
        useToastStore().push(`开机自启设置失败：${errMsg(e)}`);
        return false;
      } finally {
        this.busy = "";
      }
    },

    /** 注册 fire 监听 + 加载状态（主界面挂载时调用一次；幂等防重复） */
    async initListeners() {
      if (this.listenerReady) return;
      this.listenerReady = true;
      let listening = false;
      try {
        // 防御：老版本后端/测试环境未提供该监听时跳过，绝不让主动执行阻断启动
        if (typeof onAgentScheduleFire === "function") {
          await onAgentScheduleFire((p) => void this.handleFire(p));
          listening = true;
        }
      } catch {
        /* 监听失败不阻断：主动执行是增强 */
      }
      await this.load();
      if (!listening) return;
      // ① 通知后端「监听已就绪」：补跑会等这个标记，避免启动瞬间 fire 打空（最多等 30s）
      try {
        await api.scheduleFrontendReady();
      } catch {
        /* 老后端没有该命令：待执行队列兜底仍然生效 */
      }
      // ② 兜底拉取未确认的待执行队列（emit 丢失 / WebView 重载时靠它补上）
      // 队列里的一切都是「可能已执行过」的重放，必须打标记，否则副作用会翻倍。
      try {
        const pending = await api.schedulePendingTake();
        for (const p of markReplay(Array.isArray(pending) ? pending : [])) {
          void this.handleFire(p);
        }
      } catch {
        /* 兜底失败不阻断 */
      }
    },

    /** fire 入口：按 runId 去重 + 入队串行执行（事件与待执行队列是双通道，必须去重） */
    async handleFire(p: AgentScheduleFire) {
      if (p.runId) {
        if (seenRunIds.has(p.runId)) return;
        seenRunIds.add(p.runId);
        // 防无限增长：只留最近 500 个（远超一次启动可能重放的数量）
        if (seenRunIds.size > 500) {
          const oldest = seenRunIds.values().next().value;
          if (oldest) seenRunIds.delete(oldest);
        }
      }
      fireQueue.push(p);
      await this.drainQueue();
    },

    /** 消费队列：同一时刻只跑一条（总控本身也是单流水线） */
    async drainQueue(): Promise<void> {
      if (draining) return;
      draining = true;
      try {
        while (fireQueue.length) {
          const p = fireQueue[0];
          let retry = false;
          try {
            retry = await this.runFire(p);
          } catch (e) {
            useLogStore().push("SCHEDULE", `[定时任务 · ${p.name}] 队列异常：${errMsg(e)}`, "err");
          }
          if (retry) {
            if (++busyRetries > BUSY_RETRY_MAX) {
              const msg = `总控持续繁忙（已等待 ${(BUSY_RETRY_MAX * BUSY_RETRY_MS) / 1000}s），本次未执行`;
              await this.noteRun(p, false, msg, "error");
              busyRetries = 0;
              fireQueue.shift();
              continue;
            }
            await new Promise((r) => setTimeout(r, BUSY_RETRY_MS));
            continue;
          }
          busyRetries = 0;
          fireQueue.shift();
        }
      } finally {
        draining = false;
      }
    },

    /** 回写执行结果（统一出口：保证 runId 一定被确认，不会因漏传而重复重放） */
    async noteRun(p: AgentScheduleFire, ok: boolean, summary: string, status?: string) {
      try {
        await api.scheduleNote(p.id, ok, summary, p.runId, status);
      } catch (e) {
        useLogStore().push("SCHEDULE", `[定时任务 · ${p.name}] 回写失败：${errMsg(e)}`, "err");
      }
      this.pushLog(p, ok, summary);
    },

    /** 执行一次触发；返回 true = 总控忙，需要排队重试（不算失败） */
    async runFire(p: AgentScheduleFire): Promise<boolean> {
      const log = useLogStore();
      const toast = useToastStore();
      const isTool = p.runType === "tool";
      const label = isTool ? `工具·${p.toolName || "?"}` : p.prompt;
      // 补跑（离线期间错过）：如实标注，不伪装成准点触发
      const missedNote = missedNoteOf(p.missed, p.gapSecs);
      // 重放（待执行队列补发）：同样如实标注，并给 prompt 任务加防重复副作用守卫
      const replayNote = p.replay ? "（重放补发：上次可能已执行，已加防重复守卫）" : "";
      log.push(
        "SCHEDULE",
        `[定时任务 · ${p.name}] ${label}${missedNote}${replayNote}`,
        p.missed || p.replay ? "warn" : "info",
      );
      toast.push(
        p.replay
          ? `「${p.name}」上次未回执，正在重放补发（已加防重复守卫）`
          : p.missed
            ? `「${p.name}」离线期间已错过，正在补跑`
            : `主动任务「${p.name}」已触发执行`,
        4000,
      );

      if (isTool) {
        // 无人值守时没人能点黄卡：只放行**只读**工具（low），中/高危一律 fail-closed。
        // 否则 checkPermissionGate 在默认 auto 权限下会给高危工具开绿灯（等于绕过黄卡）。
        const { riskOfTool, executeTool } = await import("./toolRegistry");
        const risk = riskOfTool(p.toolName);
        if (risk !== "low") {
          const msg = `定时任务禁止调用${risk === "high" ? "高危" : "中危"}工具「${p.toolName}」：无人值守无法人工确认，请改用只读工具`;
          log.push("SCHEDULE", `[定时任务 · ${p.name}] ${msg}`, "err");
          await this.noteRun(p, false, msg, "error");
          return false;
        }
        // 入参非法绝不静默降级成 {} 继续执行（某些工具会因此作用到默认目录/默认项目）
        const parsed = parseToolArgs(p.toolInput);
        if (!parsed.ok) {
          const msg = `工具入参不是合法 JSON 对象，已拒绝执行：${parsed.error}`;
          log.push("SCHEDULE", `[定时任务 · ${p.name}] ${msg}`, "err");
          await this.noteRun(p, false, msg, "error");
          return false;
        }
        const r = await executeTool({ name: p.toolName, args: parsed.args }, {});
        const ok = r.ok === true;
        const summary = ok
          ? `工具「${p.toolName}」完成（${r.elapsedMs}ms）`
          : `工具失败：${r.error?.message ?? "未知"}`;
        log.push("SCHEDULE", `[定时任务 · ${p.name}] ${summary}`, ok ? "ok" : "warn");
        await this.noteRun(p, ok, summary, ok ? "ok" : "error");
        return false;
      }

      // prompt 任务：target 是「@专家 / 技能名」点名，按平台既有语义前置到指令开头
      // （旧实现直接丢弃 target，用户以为点名了专家，实际仍走默认总控）
      // 重放补发再加一道守卫前缀：让模型先核对完成度，避免把写文件/提交/发送等副作用做第二遍。
      const text = replayGuardOf(p.replay, p.runType) + (p.target ? `${p.target} ${p.prompt}` : p.prompt);
      const { useOrchestratorStore } = await import("./orchestrator");
      const orch = useOrchestratorStore();
      const dispatched = await orch.dispatch(text);
      if (!dispatched) {
        if (orch.dispatchReject === "busy") {
          // 总控被别的流程占着：排队等它空出来，不记失败、不丢弃
          log.push("SCHEDULE", `[定时任务 · ${p.name}] 总控忙，排队等待重试`, "warn");
          return true;
        }
        const summary = `未派发：${orch.dispatchReject || "被拒绝"}`;
        log.push("SCHEDULE", `[定时任务 · ${p.name}] ${summary}`, "warn");
        await this.noteRun(p, false, summary, "error");
        return false;
      }
      // 「已接管」≠「已成功」：dispatch 返回 true 只代表总控接手了流水线，
      // 真实结果要看总控执行记录，因此这里写 dispatched，绝不冒充「上次成功」。
      const summary = "已派发（总控已接管，完成结果见总控执行记录）";
      log.push("SCHEDULE", `[定时任务 · ${p.name}] ${summary}`, "info");
      await this.noteRun(p, true, summary, "dispatched");
      return false;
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

    /** 切换任务启用状态（只碰 enabled：整对象保存会把运行统计覆盖回旧值） */
    async toggle(task: ScheduleTask): Promise<void> {
      this.busy = `toggle:${task.id}`;
      try {
        const s = await api.scheduleSetEnabled(task.id, !task.enabled);
        this.tasks = s.tasks ?? [];
        useToastStore().push(task.enabled ? `任务「${task.name}」已停用` : `任务「${task.name}」已启用`);
      } catch (e) {
        useToastStore().push(`切换失败：${errMsg(e)}`);
      } finally {
        this.busy = "";
      }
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
