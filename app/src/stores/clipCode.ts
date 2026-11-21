// 剪贴板代码桥：把「用户复制的一段代码」接成平台可执行的代码来源。
//
// 设计取舍（为什么不再抓网页 DOM）：
// - DOM 抓取依赖选择器、必须窗口可见、单线程、一次 30s，实测挂载失败率 59%；
// - 剪贴板是用户主动动作，内容 100% 正确，零解析风险，顺带解决了「站点改版就废」。
//
// 职责边界：
// - 本 store 只负责「待确认的代码 + 注入 / 编译动作」，UI 在 ClipboardCodePrompt.vue；
// - 监听与取全文由 main.ts 做（那是 IPC 入口，不放业务）。
import { defineStore } from "pinia";
import { api } from "../api/invoke";
import { usePreviewStore } from "./preview";
import { useProjectStore } from "./project";
import { useSkillsStore } from "./skills";
import { useBuildStore } from "./build";
import { useLogStore } from "./log";
import { useToastStore } from "./toast";

/** 「本会话总是编译」的记忆键 */
const ALWAYS_KEY = "webtoexe.clipAlwaysCompile";

export interface PendingClipCode {
  code: string;
  lines: number;
  chars: number;
  /** cpp / python / html / other —— 仅用于提示文案与落盘扩展名 */
  lang: string;
  ts: number;
}

/** 轻量语言嗅探：只区分需要不同编译流水线的几类，判错就落到 cpp。 */
export function sniffLang(code: string): string {
  if (/^\s*<(!DOCTYPE|html|div|head|body)/im.test(code) || /<script[\s>]/i.test(code)) return "html";
  if (/^\s*(def|import|from)\s+\w+/m.test(code) && !/#include/.test(code)) return "python";
  if (/#include|int main\s*\(|std::|using namespace/.test(code)) return "cpp";
  if (/^\s*(function|const|let|var|export)\s/m.test(code)) return "js";
  return "cpp";
}

function defaultPathFor(lang: string): string {
  if (lang === "python") return "src/main.py";
  if (lang === "html") return "src/index.html";
  return "src/main.cpp";
}

export const useClipCodeStore = defineStore("clipCode", {
  state: () => ({
    pending: null as PendingClipCode | null,
    /** 用户上次选了「本会话总是编译」 */
    alwaysCompile: (() => {
      try {
        return localStorage.getItem(ALWAYS_KEY) === "1";
      } catch {
        return false;
      }
    })(),
  }),
  actions: {
    /** main.ts 收到 clipboard-watch(kind=code) 后调用；纯中文长文不会进来 */
    offer(code: string) {
      const trimmed = code.trim();
      if (!trimmed) return;
      // 太短的不打扰（一行 demo 没有编译价值）
      if (trimmed.split("\n").length < 3) return;
      this.pending = {
        code,
        lines: trimmed.split("\n").length,
        chars: trimmed.length,
        lang: sniffLang(trimmed),
        ts: Date.now(),
      };
    },
    dismiss() {
      this.pending = null;
    },
    setAlways(on: boolean) {
      this.alwaysCompile = on;
      try {
        localStorage.setItem(ALWAYS_KEY, on ? "1" : "0");
      } catch {
        /* 忽略 */
      }
    },

    /** 注入预览窗口（不写盘、不编译） */
    async injectOnly(): Promise<void> {
      const p = this.pending;
      this.pending = null;
      if (!p) return;
      usePreviewStore().set(p.code, "剪贴板");
      useToastStore().push(`已注入代码预览（${p.lines} 行，来自剪贴板）`, 3000);
    },

    /**
     * 注入 → 写盘 → 编译。
     * 写盘路径按语言固定（src/main.cpp / main.py / index.html），
     * 明确覆盖同名文件：用户点「编译」即表示「这段就是当前源码」。
     */
    async injectAndCompile(): Promise<void> {
      const p = this.pending;
      this.pending = null;
      if (!p) return;
      const log = useLogStore();
      const toast = useToastStore();
      const preview = usePreviewStore();
      preview.set(p.code, "剪贴板");

      const root = useProjectStore().root;
      if (!root) {
        log.push("SYS", "剪贴板代码已进预览；当前没有项目目录，无法编译（请先「新建项目」或「切换项目」）", "warn");
        toast.push("已注入预览，但没有项目目录：先新建项目再编译", 5000);
        return;
      }

      // 用户显式选了技能时尊重技能，否则按代码嗅探
      const skills = useSkillsStore();
      const lang = sniffLang(p.code);
      const path = defaultPathFor(lang);
      try {
        await api.writeTextFile(root, path, p.code);
        log.push("SYS", `剪贴板代码已写入 ${path}（${p.lines} 行，覆盖同名文件）`);
      } catch (e) {
        log.push("SYS", `剪贴板代码写盘失败：${String(e)}`, "err");
        toast.push("剪贴板代码写盘失败，已保留在预览窗口", 5000);
        return;
      }
      void skills; // 语言由嗅探决定，技能只影响提示词，不影响本次落盘
      try {
        await useBuildStore().start(root, undefined, undefined, lang === "html" ? path : undefined);
      } catch (e) {
        log.push("BUILD", `编译启动失败：${String(e)}`, "err");
      }
    },
  },
});
