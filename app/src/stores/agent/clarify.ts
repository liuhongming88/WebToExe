// agent store 的「需求澄清面板（Grill-Me）响应」action 簇。
// 工厂返回方法对象，主 store actions 里 `...createClarifyActions()` 展开。
// 依赖：project/memory/requirement store、api/invoke、clarifyMemory 工具、log store。
import { api, errMsg } from "../../api/invoke";
import type { AskUserPayload } from "../../api/events";
import { clarifyContract } from "../../utils/clarifyMemory";
import { useProjectStore } from "../project";
import { useMemoryStore } from "../memory";
import { useRequirementStore } from "../requirement";
import { useLogStore } from "../log";

/** 本簇用到的 store 上下文（仅声明所需成员，避免依赖 agent.ts 类型造成循环） */
export interface ClarifyCtx {
  clarifyPending: boolean;
  clarifyResolve: ((choice: string | null) => void) | null;
  clarifyPayload: AskUserPayload | null;
  originalRequirement: string;
}

export function createClarifyActions() {
  return {
    /**
     * 需求澄清面板（Grill-Me）用户选定：把选择回写 originalRequirement 并放行流水线。
     * choice 形如 "用 C++ 写个控制台程序，需求：<原始需求>"，由 ClarifyModal 组装。
     * 直接调用 clarifyResolve 恢复被暂停的 onUserPrompt，继续 begin()。
     * 主脑中途提问（clarifyPayload 非空）时：改为回传 resolve_ask_user，不重跑意图路由。
     */
    resolveClarify(this: ClarifyCtx, choice: string) {
      const payload = this.clarifyPayload;
      const resolve = this.clarifyResolve;
      this.clarifyPending = false;
      this.clarifyResolve = null;
      this.clarifyPayload = null;
      // 后端推理中途提问：把选择回传主脑，恢复其循环（不重跑意图路由）
      if (payload?.id) {
        // 中途决策同样沉淀：既进记忆事件（下次同类任务可检索），也落成契约（验收共用）。
        const root = useProjectStore().root ?? undefined;
        const choiceText = String(choice ?? "").trim();
        if (choiceText) {
          useMemoryStore().appendEvent(
            "decision",
            `中途提问：${(payload.question || "请选择").slice(0, 60)} → ${choiceText.slice(0, 100)}`,
            { project: root, outcome: "succeeded" },
          );
          const reqStore = useRequirementStore();
          reqStore.setIntentContract(
            clarifyContract(choiceText, reqStore.spec?.goal || this.originalRequirement || choiceText),
          );
        } else {
          useMemoryStore().appendEvent("decision", "中途提问：用户跳过", {
            project: root,
            outcome: "failed",
          });
        }
        void api.resolveAskUser(payload.id, choice).catch((e) => {
          useLogStore().push("BRAIN", `回传提问失败：${errMsg(e)}`, "err");
        });
        return;
      }
      if (resolve) resolve(choice);
    },

    /**
     * 需求澄清面板用户取消（Esc / 遮罩）：放弃本轮，放行但传 null，
     * onUserPrompt 检测到 null 直接 return，不进入编译流水线。
     * 主脑中途提问取消：回传空串（= 用户跳过），由后端决定重问或继续。
     */
    cancelClarify(this: ClarifyCtx) {
      const payload = this.clarifyPayload;
      const resolve = this.clarifyResolve;
      this.clarifyPending = false;
      this.clarifyResolve = null;
      this.clarifyPayload = null;
      if (payload?.id) {
        useMemoryStore().appendEvent("decision", "中途提问：用户跳过", {
          project: useProjectStore().root ?? undefined,
          outcome: "failed",
        });
        void api.resolveAskUser(payload.id, "").catch(() => {});
        return;
      }
      if (resolve) resolve(null);
    },
  };
}
