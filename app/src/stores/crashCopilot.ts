// 崩溃诊断副驾：抄自 Omarchy 的 "Make sense of a crash" —— 崩溃通知可点，点了就派 agent 诊断。
//
// 链路（只读，不碰写盘 / 编译流水线）：
//   后端 emit `crash://detected`（结构化报告）或插件 `plugin://status_changed`(crashed)
//     → 这里捕获、去重、弹一条系统通知 + 写 AGENT 日志
//     → 用户主动点击通知 / 调用 diagnose() 时，才把诊断指令发给外脑（chatWithTools，空工具=纯分析）
//     → 结果写回日志，是否修复由用户在对话里决定（安全网关继续生效）。
//
// 设计红线：默认只观测 + 提示，绝不自动改代码 / 配置、绝不自动联网上报。

import { defineStore } from "pinia";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { api, errMsg, type CrashReport } from "../api/invoke";
import { useLogStore } from "./log";

interface ObservedCrash {
  key: string;
  report: CrashReport;
  at: number;
}

/** 同一主体 30s 内重复崩溃只提示一次，避免刷屏 */
const DEDUP_MS = 30_000;
const MAX_HISTORY = 50;

export const useCrashCopilotStore = defineStore("crashCopilot", {
  state: () => ({
    bound: false,
    history: [] as ObservedCrash[],
    lastResult: "",
    diagnosing: false,
    unlisteners: [] as UnlistenFn[],
  }),
  actions: {
    async bind(): Promise<void> {
      if (this.bound) return;
      this.bound = true;
      try {
        this.unlisteners.push(
          await listen<CrashReport>("crash://detected", (e) => {
            this.observe(e.payload);
          }),
        );
      } catch { /* 事件不存在时静默 */ }
      // 插件进程崩溃：plugin_runtime 发的是 status_changed + "crashed"
      try {
        this.unlisteners.push(
          await listen<{ pluginId?: string; pluginId_: string; status: string; detail?: string }>(
            "plugin://status_changed",
            (e) => {
              const p = e.payload as any;
              if (p?.status !== "crashed") return;
              this.observe({
                source: "plugin",
                subject: String(p.pluginId ?? p.pluginId_ ?? "未知插件"),
                exitCode: null,
                stderrTail: String(p.detail ?? ""),
                context: "插件进程状态变为 crashed",
                ts: Date.now(),
              });
            },
          ),
        );
      } catch { /* 事件不存在时静默 */ }
    },

    unbind(): void {
      for (const u of this.unlisteners) { try { u(); } catch { /* ignore */ } }
      this.unlisteners = [];
      this.bound = false;
    },

    /** 记录一次崩溃 + 弹可点击提示（Windows 通知，失败静默降级） */
    observe(report: CrashReport): void {
      const subject = String(report?.subject ?? "未知");
      const source = String(report?.source ?? "target");
      const key = `${source}:${subject}`;
      const now = Date.now();
      const prev = this.history.find((h) => h.key === key);
      if (prev && now - prev.at < DEDUP_MS) return;
      this.history.unshift({ key, report, at: now });
      if (this.history.length > MAX_HISTORY) this.history.length = MAX_HISTORY;

      const log = useLogStore();
      const detail = String(report?.stderrTail ?? "").trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? "";
      log.push("AGENT", `⚠️ 捕获崩溃（${source}）：${subject}${detail ? ` — ${detail.slice(0, 120)}` : ""}。可在日志区点「诊断」派 agent 分析。`);
      void this.notify(subject, detail);
    },

    async notify(subject: string, detail: string): Promise<void> {
      try {
        let granted = await isPermissionGranted();
        if (!granted) granted = (await requestPermission()) === "granted";
        if (!granted) return;
        sendNotification({
          title: "WebToExe 捕获一次崩溃",
          body: `${subject}${detail ? `：${detail.slice(0, 80)}` : ""}。返回平台可派 agent 诊断。`,
        });
      } catch { /* 极简 Windows 环境无通知：静默降级 */ }
    },

    /** 派 agent 只读诊断：把最新一次（或指定）崩溃报告转成诊断指令，走外脑纯对话 */
    async diagnose(report?: CrashReport): Promise<string> {
      const target = report ?? this.history[0]?.report;
      if (!target) return "暂无可诊断的崩溃记录。";
      if (this.diagnosing) return "已有诊断在进行中，请稍候。";
      this.diagnosing = true;
      const log = useLogStore();
      log.push("AGENT", `🩺 正在诊断崩溃（${target.source}）：${target.subject}…`);
      try {
        // 先把结构化报告交给后端生成统一诊断指令（纯函数，规则与 Rust 侧一致）
        let prompt: string;
        try {
          prompt = await api.reportCrash(target);
        } catch {
          // 后端不可用时前端兜底，保证诊断链路不断
          prompt = [
            "【崩溃诊断 · 只读分析】",
            `来源：${target.source}；主体：${target.subject}；退出码：${target.exitCode ?? "未知"}`,
            `输出尾部：${target.stderrTail || "（无）"}`,
            `上下文：${target.context || "（无）"}`,
            "请给最可能根因 + 证据，再给最小修复建议；不要直接改代码，等我确认。",
          ].join("\n");
        }
        const res = await api.chatWithTools(
          [{ role: "user", content: prompt }],
          [], // 空工具 = 纯分析，不触发 write_file / compile
          600,
        );
        const text = res?.content?.trim() || (res?.ok ? "（agent 未返回文本）" : "诊断失败");
        this.lastResult = text;
        log.push("AGENT", `🩺 诊断结论（${target.subject}）：\n${text}`);
        return text;
      } catch (e) {
        const msg = `诊断失败：${errMsg(e)}`;
        log.push("AGENT", msg, "err");
        return msg;
      } finally {
        this.diagnosing = false;
      }
    },

    clear(): void {
      this.history = [];
      this.lastResult = "";
    },
  },
});
