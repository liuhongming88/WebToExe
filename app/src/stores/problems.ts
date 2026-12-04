// P0-2 诊断面板：把构建 stderr 里的编译器诊断收敛成可在 UI 展示、可点击跳转的问题列表。
// 复用 diagnostics.ts 的解析能力（纯函数），本 store 只做「路径归一化 + 去重 + 排序」。
import { defineStore } from "pinia";
import { parseCompilerOutput, lspDiagnosticsToStructured, type DiagSeverity, type StructuredDiagnostic } from "./diagnostics";

export interface ProblemItem {
  /** 项目相对路径（正斜杠）；空串 = 链接/工具链错误，无文件可跳转 */
  file: string;
  line: number;
  column: number;
  severity: DiagSeverity;
  message: string;
  code: string;
  category: string;
}

const MAX_PROBLEMS = 200;

/** 路径归一化：统一正斜杠、去掉项目根前缀、纯文件名归入 src/ */
export function toProjectRel(file: string, root: string): string {
  let f = String(file || "").replace(/\\/g, "/").trim();
  const r = String(root || "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (r && f.toLowerCase().startsWith(`${r.toLowerCase()}/`)) {
    f = f.slice(r.length + 1);
  }
  f = f.replace(/^\.?\//, "").replace(/\/+/g, "/");
  // g++ 有时只回传 main.cpp：按平台约定归到 src/
  if (f && !f.includes("/")) f = `src/${f}`;
  return f;
}

function keyOf(p: ProblemItem): string {
  return `${p.severity}|${p.file}|${p.line}|${p.column}|${p.message}`;
}

function toItem(d: StructuredDiagnostic, root: string): ProblemItem {
  return {
    file: toProjectRel(d.file, root),
    line: d.line,
    column: d.column,
    severity: d.severity,
    message: d.message,
    code: d.code,
    category: d.category,
  };
}

/** 严重级别排序：error/fatal 在前，再按文件与行号 */
function rank(s: DiagSeverity): number {
  if (s === "fatal") return 0;
  if (s === "error") return 1;
  if (s === "warning") return 2;
  return 3;
}

export const useProblemsStore = defineStore("problems", {
  state: () => ({
    items: [] as ProblemItem[],
    /** 解析时对应的项目根（成功构建清理时用于防止误清别的项目） */
    root: "",
    /** 每次写入递增：驱动面板自动切到「问题」页与编辑器重新上标记 */
    updatedAt: 0,
  }),
  getters: {
    errorCount: (s) => s.items.filter((p) => p.severity === "error" || p.severity === "fatal").length,
    warningCount: (s) => s.items.filter((p) => p.severity === "warning").length,
  },
  actions: {
    /** 用一段构建输出刷新问题列表；解析不到结构化诊断时保留一条原文兜底 */
    setFromText(root: string, text: string) {
      const diags = parseCompilerOutput(text);
      const items: ProblemItem[] = [];
      const seen = new Set<string>();
      for (const d of diags) {
        const item = toItem(d, root);
        const k = keyOf(item);
        if (seen.has(k)) continue;
        seen.add(k);
        items.push(item);
        if (items.length >= MAX_PROBLEMS) break;
      }
      // Python / HTML 等非 GCC 构建：解析不到行列号时，至少把首行错误展示出来
      if (!items.length && String(text || "").trim()) {
        const first = String(text)
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean);
        if (first) {
          items.push({
            file: "",
            line: 0,
            column: 0,
            severity: "error",
            message: first.slice(0, 300),
            code: "build-failed",
            category: "unknown",
          });
        }
      }
      items.sort(
        (a, b) =>
          rank(a.severity) - rank(b.severity) ||
          a.file.localeCompare(b.file) ||
          a.line - b.line ||
          a.column - b.column,
      );
      this.items = items;
      this.root = String(root || "");
      this.updatedAt = Date.now();
    },
    /** LSP 语义诊断 → 问题面板：LSP Diagnostic[] 转 StructuredDiagnostic 后并入本项目问题（与编译器 stderr 管线共用去重/排序） */
    setFromLsp(root: string, uri: string, lspDiags: Array<Record<string, unknown>>) {
      const structured = lspDiagnosticsToStructured(lspDiags, root);
      const items: ProblemItem[] = [];
      const seen = new Set<string>();
      const push = (d: StructuredDiagnostic) => {
        const item = toItem(d, root);
        const k = keyOf(item);
        if (seen.has(k)) return;
        seen.add(k);
        items.push(item);
        if (items.length >= MAX_PROBLEMS) return;
      };
      for (const d of structured) push(d);
      items.sort(
        (a, b) =>
          rank(a.severity) - rank(b.severity) ||
          a.file.localeCompare(b.file) ||
          a.line - b.line ||
          a.column - b.column,
      );
      this.items = items;
      this.root = String(root || "");
      this.updatedAt = Date.now();
    },
    /** 构建成功 / 取消 / 无源码：清空本项目的问题（传入 root 时避免误清其它 Tab） */
    clear(root?: string) {
      if (root && this.root && String(root).toLowerCase() !== this.root.toLowerCase()) return;
      this.items = [];
      this.root = String(root || "");
      this.updatedAt = Date.now();
    },
  },
});
