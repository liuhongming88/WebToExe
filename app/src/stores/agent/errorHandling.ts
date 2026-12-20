// agent store 的「编译报错处理」action 簇：压缩 / 收集 / 裁剪。
// 工厂返回方法对象，主 store actions 里 `...createErrorHandlingActions()` 展开。
// 口径一致：报错素材一律保留**尾部**（g++ 的结论总在最后），收集时不按关键字筛行。
import { api, errMsg } from "../../api/invoke";
import { rpaAsk } from "../agentPrompts";
import { useBuildStore } from "../build";
import { useLogStore } from "../log";

/** 本簇用到的 store 上下文（仅声明所需成员，避免依赖 agent.ts 类型造成循环） */
export interface ErrorHandlingCtx {
  squashing: boolean;
  clipError(text: string, max?: number): string;
}

export function createErrorHandlingActions() {
  return {
    /**
     * 报错压缩：只有长报错才会走到这里，交给副大脑压成 3-5 行，
     * 副大脑不可用时后端自动退回本地正则。
     */
    async squashErrors(this: ErrorHandlingCtx, raw: string): Promise<string> {
      const log = useLogStore();
      const rawLines = raw.split("\n").filter((l) => l.trim()).length;
      this.squashing = true;
      // 三级降级第 1 级：RPA 副脑（中间网页 AI）压缩，30s 超时自动降级 API → 本地正则
      // 压缩素材也保留尾部：g++ 的 undefined reference / ld returned 1 在最后
      const rawForSquash = raw.length > 6000 ? `…（前文省略）\n${raw.slice(-6000)}` : raw;
      const rpa = await rpaAsk(
        [
          "你是编译错误分析器。把下面的编译错误压缩成 3~5 行最关键的修复指令：",
          "每行格式「文件名:行号 → 错误原因 → 怎么改」。不要输出解释和代码块。",
          "",
          rawForSquash,
        ].join("\n"),
      );
      if (rpa) {
        this.squashing = false;
        const lines = rpa.split("\n").filter((l) => l.trim()).length;
        log.push("SYS", `🧠 副大脑（网页 RPA）已压缩报错（${rawLines} 行 → ${lines} 行）`, "ok");
        return rpa;
      }
      try {
        const r = await api.squashErrors(raw);
        const text = (r.text ?? "").trim();
        const lines = text.split("\n").filter((l) => l.trim()).length;
        if (r.usedBrain) {
          log.push("SYS", `🧠 副大脑已压缩报错（${rawLines} 行 → ${lines} 行）`, "ok");
        } else {
          log.push(
            "SYS",
            `${r.note ?? "副大脑不可用"}，已用本地正则压缩（${rawLines} 行 → ${lines} 行）`,
            "warn",
          );
        }
        return text || raw;
      } catch (e) {
        log.push("SYS", `报错压缩失败：${errMsg(e)}，已保留原始报错`, "warn");
        return raw;
      } finally {
        this.squashing = false;
      }
    },

    /** 提取**完整**编译报错（一字不筛），供网页 AI 与副脑 API 修复使用。
     *
     *  优先级：
     *  1. 后端透传的完整 stderr（build.done.error，g++ 原样输出）——不受前端日志 300 行裁剪影响；
     *  2. 构建日志里的全部 stderr 行（不再只挑 `error:`，否则 `undefined reference`、`note:`、
     *     以及 `|     ^~~` 这类定位行会被丢掉，AI 拿着残缺报错只能瞎改）；
     *  3. 兜底：全量日志。 */
    collectErrors(this: ErrorHandlingCtx): string {
      const build = useBuildStore();
      const doneErr = (build.done?.error ?? "").trim();
      const stderr = build.logs
        .filter((l) => l.stream === "stderr")
        .map((l) => l.line.trim())
        .filter(Boolean)
        .join("\n");
      // 后端把完整 g++ 输出塞进 done.error，直接用它（最完整，含链接错误）
      if (doneErr.includes("g++ 编译失败")) return this.clipError(doneErr);
      if (stderr) {
        const head =
          doneErr && doneErr !== "编译失败，请查看错误日志" ? `${doneErr}\n` : "";
        return this.clipError(head + stderr);
      }
      if (doneErr) return this.clipError(doneErr);
      return this.clipError(
        build.logs
          .map((l) => l.line.trim())
          .filter(Boolean)
          .join("\n"),
      );
    },

    /** 报错裁剪：超长只丢**开头**，保留尾部——g++ 的结论（ld returned 1 / undefined reference）总在最后 */
    clipError(this: ErrorHandlingCtx, text: string, max = 12000): string {
      const t = text.trim();
      if (t.length <= max) return t;
      return `…（更早的报错已省略，以下为最后 ${max} 字）\n${t.slice(-max)}`;
    },
  };
}
