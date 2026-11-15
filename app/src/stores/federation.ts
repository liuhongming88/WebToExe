// 联邦自进化 · 前端采集入口（P1 采集 + P2 手动上行）。
//
// 设计：docs/联邦自进化-报告回传设计.md
//   - 采集只写本地 pending，**绝不发网络**（默认关闭，用户确认后才上行）；
//   - 报告在后端完成脱敏（路径 / 邮箱 / IP / 长串 / 账号全部替换）；
//   - 前端只负责在「真正失败」的落点调一次 capture，绝不影响主流程：
//     所有异常都被吞掉，采集失败当没发生。
import { defineStore } from "pinia";
import { api, type FederationReport, type FederationStatus } from "../api/invoke";

/** 设计文档 §3 的 8 类问题阶段，与后端 STAGES 严格一致 */
export type IssueStage =
  | "fetch"
  | "validate"
  | "compile"
  | "model"
  | "selector"
  | "plugin"
  | "toolchain"
  | "gateway";

export interface IssueInput {
  stage: IssueStage;
  /** 归一化错误类别（如 gcc-missing-header / dev_compile_failed） */
  errorClass: string;
  /** 错误首行（后端再归一化 + 截断 200 字符） */
  signature: string;
  detail?: string;
  repro?: unknown;
  fixAction?: { kind: string; applied: boolean; target?: string; description?: string };
}

export const useFederationStore = defineStore("federation", {
  state: () => ({
    status: { pending: 0, enabled: false, configured: false, repo: "" } as FederationStatus,
    /** 本会话已采集过的指纹（同一问题只打一次 IPC） */
    captured: {} as Record<string, number>,
  }),
  actions: {
    /** 刷新状态（失败静默：老版本后端没有这些命令也不该报错） */
    async refresh(): Promise<void> {
      try {
        const s = await api.federationStatus();
        // 老后端 / 测试桩可能返回 undefined：保持默认值，绝不让渲染层读到 undefined
        if (s && typeof s.pending === "number") this.status = s;
      } catch {
        // 忽略
      }
    },

    /**
     * 采集一份问题报告。返回 null 表示跳过（重复 / 空签名 / 后端不可用）。
     * 调用方无需 await，也不该因为它失败而改变主流程。
     */
    async capture(issue: IssueInput): Promise<FederationReport | null> {
      const signature = (issue.signature || "").trim();
      if (!signature) return null;
      const key = `${issue.stage}|${issue.errorClass}|${signature.slice(0, 80)}`;
      if (this.captured[key]) return null;
      this.captured[key] = Date.now();
      try {
        const r = await api.reportIssue({
          stage: issue.stage,
          errorClass: issue.errorClass,
          signature,
          detail: issue.detail ?? null,
          repro: issue.repro ?? null,
          fixAction: issue.fixAction ?? null,
        });
        void this.refresh();
        return r;
      } catch {
        return null;
      }
    },

    /** 清空本地待发送报告 */
    async clear(): Promise<number> {
      const n = await api.clearPendingReports();
      await this.refresh();
      return n;
    },

    /** 立即上报（配置不完整时后端返回 REPORT_DISABLED，由调用方提示） */
    async flush(): Promise<{ sent: number; failed: number; remaining: number }> {
      const r = await api.flushReportsNow();
      await this.refresh();
      return r;
    },
  },
});
