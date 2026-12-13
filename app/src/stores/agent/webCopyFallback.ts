// agent store 的「网页复制兜底抓码」action 簇。
// 工厂返回方法对象，主 store actions 里 `...createCopyFallbackActions()` 展开。
// 依赖：api/events 类型、agentPromptBuild 工具、log/preview store；跨簇调 onCode 走 this（运行时绑定）。
import { api, errMsg } from "../../api/invoke";
import type { WebAiCode } from "../../api/events";
import { sameCodeish } from "../../utils/agentPromptBuild";
import { useLogStore } from "../log";
import { usePreviewStore } from "../preview";

/** 本簇用到的 store 上下文（仅声明所需成员，避免依赖 agent.ts 类型造成循环） */
export interface CopyFallbackCtx {
  copyFallbackBusy: boolean;
  copyFallbackUsed: boolean;
  copyFallbackParts: string[];
  copyFallbackTotal: number;
  copyFallbackSeen: number;
  mode: string;
  acceptSeq: number;
  finishCopyFallback(reason: string): void;
  onCode(p: WebAiCode): void;
}

export function createCopyFallbackActions() {
  return {
    /**
     * 网页抓码失败时的复制兜底：
     * 平台逐块读剪贴板拿站点原文，最后按顺序拼装后直接走既有编译流水线。
     * 每轮只尝试一次；任何一步失败都只记日志，不影响手动路径。
     */
    async tryCopyFallback(this: CopyFallbackCtx): Promise<void> {
      if (this.copyFallbackBusy || this.copyFallbackUsed) return;
      this.copyFallbackUsed = true;
      this.copyFallbackBusy = true;
      this.copyFallbackParts = [];
      this.copyFallbackTotal = 0;
      this.copyFallbackSeen = 0;
      const log = useLogStore();
      log.push("WEB", "[RPA] DOM 抓码失败：按 DOM 顺序拼装各代码块（不点网页复制、不碰剪贴板权限）…", "info");
      try {
        await api.execWebviewScript(
          "window.__WTE_BRIDGE__ && window.__WTE_BRIDGE__._capture && window.__WTE_BRIDGE__._capture.copyAllBlocks && window.__WTE_BRIDGE__._capture.copyAllBlocks();",
        );
        // 看门狗：桥接一个事件都没回就收场，避免兜底把主流程拖死
        window.setTimeout(() => {
          if (this.copyFallbackBusy) this.finishCopyFallback("15 秒内未收到网页代码块");
        }, 15_000);
      } catch (e) {
        this.copyFallbackBusy = false;
        log.push("WEB", `复制兜底不可用：${errMsg(e)}`, "warn");
      }
    },

    /** 复制兜底：处理单个代码块（有按钮优先读剪贴板，读不到用 DOM 文本） */
    async collectCopyBlock(
      this: CopyFallbackCtx,
      ev: { index: number; total: number; code: string; hasBtn: boolean },
    ): Promise<void> {
      // 桥接自行发起的兜底可能没经过 tryCopyFallback（例如抓取判"源头残缺"）：
      // 这里就地接手，绝不静默丢事件（旧实现 return 之后整轮再无下文）。
      if (!this.copyFallbackBusy) {
        this.copyFallbackBusy = true;
        this.copyFallbackUsed = true;
        this.copyFallbackParts = [];
        this.copyFallbackSeen = 0;
        window.setTimeout(() => {
          if (this.copyFallbackBusy) this.finishCopyFallback("15 秒内未收到完整代码块");
        }, 15_000);
      }
      this.copyFallbackTotal = Math.max(this.copyFallbackTotal, ev.total);
      // 旧实现会先等站点写剪贴板：现在兜底改为纯 DOM 取码，不需要这个等待
      const domCode = ev.code.trim();
      let code = "";
      if (ev.hasBtn) {
        try {
          const r = await api.readClipboardCode();
          const clip = String(r.code || "").trim();
          // 剪贴板是全局资源：只接受与当前代码块吻合的内容，避免把用户自己复制的东西当代码
          if (clip && sameCodeish(clip, domCode)) code = clip;
        } catch {
          code = "";
        }
      }
      if (!code) code = domCode;
      if (code) this.copyFallbackParts.push(code);
      this.copyFallbackSeen = Math.max(this.copyFallbackSeen, ev.index + 1);
      if (this.copyFallbackTotal > 0 && this.copyFallbackSeen >= this.copyFallbackTotal) {
        this.finishCopyFallback("");
      }
    },

    /** 复制兜底：拼装并送入既有编译流水线 */
    finishCopyFallback(this: CopyFallbackCtx, reason: string): void {
      if (!this.copyFallbackBusy) return;
      this.copyFallbackBusy = false;
      const log = useLogStore();
      const parts = this.copyFallbackParts;
      this.copyFallbackParts = [];
      const code = parts.join("\n\n").trim();
      if (!code) {
        log.push("WEB", `复制兜底失败：${reason || "网页里没有可读的代码块"}，请手动复制或重试`, "warn");
        return;
      }
      if (this.mode !== "auto") {
        usePreviewStore().set(code, "网页兜底（DOM 拼装）");
        log.push("WEB", `复制兜底拿到 ${(code.length / 1024).toFixed(1)} KB，未在自动模式，已放入预览`, "warn");
        return;
      }
      log.push(
        "WEB",
        `[RPA] 复制兜底成功：拼装 ${parts.length} 个代码块（${(code.length / 1024).toFixed(1)} KB），进入编译`,
        "ok",
      );
      this.onCode({
        code,
        bytes: code.length,
        source: "copy-fallback",
        afterPrompt: true,
        seq: this.acceptSeq,
        ts: Date.now(),
        raw: code,
      } as WebAiCode);
    },
  };
}
