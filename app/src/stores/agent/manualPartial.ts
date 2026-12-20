// agent store 的「手动代码捕获 + 流式断点续传」action 簇：
// onManualCode / onPartial / partialResumeBlock / waitBuildIdle。
// 这组只做「拿到代码片段后的登记/预览」，不启动编译（编译由用户确认后走 applyCode）。
import { useDevmodeStore } from "../devmode";
import { useLogStore } from "../log";
import { usePreviewStore } from "../preview";
import { useBuildStore } from "../build";
import { useToastStore } from "../toast";
import { detectForbiddenGraphics } from "../agentPrompts";
import type { WebAiManualCode, WebAiPartial } from "../../api/events";

/** 本簇用到的 store 上下文（仅声明所需成员，避免依赖 agent.ts 类型造成循环） */
export interface ManualPartialCtx {
  pause(): void;
  interceptForbiddenEnv(code: string, forbidden: string): Promise<boolean>;
  status: string;
  acceptSeq: number;
  partialFallback: {
    code: string;
    lang: string;
    seq: number;
    ts: number;
  } | null;
}

export function createManualPartialActions() {
  return {
    onManualCode(this: ManualPartialCtx, p: WebAiManualCode) {
      // 🚀 开发者模式物理隔离：手动复制事件同样绝不进入 RPA 流水线
      if (useDevmodeStore().enabled) return;
      const log = useLogStore();
      const preview = usePreviewStore();
      const code = String(p.code ?? "").replace(/\r\n/g, "\n");
      if (!code.trim()) return;

      this.pause();
      // 手动复制的代码同样先做环境扫描：违规图形库不落盘、不编译，直接打回网页
      const forbidden = detectForbiddenGraphics(code);
      if (forbidden) {
        void this.interceptForbiddenEnv(code, forbidden);
        return;
      }
      preview.set(code, "手动复制的代码片段");
      this.status = "已捕获手动复制的代码片段：确认后点「💾 保存并编译」";
      log.push("WEB", "[RPA] 检测到用户点击了网页【复制】，已自动同步该代码块至右侧。", "ok");
      log.push("SYS", "已暂停自动循环：请确认代码后手动点击「💾 保存并编译」", "warn");
    },

    /**
     * 流式中断抢救（web-ai-partial）：桥接把「已生成到一半被中断」的部分代码回传。
     * 只保存为断点续传锚点，绝不编译半截代码；成功抓到完整代码 / 新需求时清空。
     */
    onPartial(this: ManualPartialCtx, p: WebAiPartial) {
      // 🚀 开发者模式物理隔离：断点续传只服务于网页 RPA 流水线
      if (useDevmodeStore().enabled) return;
      const code = String(p.code ?? "").trim();
      if (!code || code.length < 30) return;
      this.partialFallback = {
        code,
        lang: p.lang || "html",
        seq: p.seq ?? this.acceptSeq,
        ts: p.ts || Date.now(),
      };
      useLogStore().push(
        "WEB",
        `[RPA] 流式输出中断（${p.reason || "未知原因"}）：已保存已生成的部分代码（${(code.length / 1024).toFixed(1)} KB）作为断点续传锚点，下次生成将从此继续`,
        "warn",
      );
      useToastStore().push("检测到流式中断，已保存已生成代码，重试时将断点续传", 4000);
    },

    /** 构造【断点续传】锚点块：把流式中断前已生成的部分代码交给 AI，让其从断点续写 */
    partialResumeBlock(this: ManualPartialCtx): string {
      const p = this.partialFallback;
      if (!p) return "";
      // 超过 90 秒视为陈旧：可能是很久之前的失败残留，不再续传
      if (Date.now() - p.ts > 90_000) return "";
      if (p.code.length < 30) return "";
      const lang = /^(html|htm|cpp|c\+\+|py|python)$/.test(p.lang) ? p.lang.replace(/^(c\+\+|py)$/, (m) => (m === "c++" ? "cpp" : "python")) : "html";
      const capped =
        p.code.length > 24000 ? `${p.code.slice(0, 24000)}\n/* …(已生成部分过长，已截断，请从断点继续)… */` : p.code;
      return [
        "",
        "【断点续传】检测到上一次生成到一半被中断（网络/后端异常）。以下是已生成的部分代码：",
        "请【直接从这里继续补全】，不要从头重新生成，不要重复或删除已有内容：",
        "```" + lang,
        capped,
        "```",
      ].join("\n");
    },

    /** 等旧构建退出流水线：有旧任务先终止，最多等 ms 毫秒，避免「旧产物占线挡住新代码」 */
    async waitBuildIdle(this: ManualPartialCtx, ms = 3000): Promise<boolean> {
      const build = useBuildStore();
      if (!build.busy) return true;
      useLogStore().push("BUILD", "检测到进行中的旧构建，先终止它再编译本轮代码…", "warn");
      void build.cancel();
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (!build.busy) return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      return !build.busy;
    },
  };
}
