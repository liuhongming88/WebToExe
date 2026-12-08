// LSP 语义智能 IPC（由 invoke.ts 聚合为统一的 api 对象）。
// 前端 LSP Client 侧只做参数归一化 + 调用桥接；后端会话 / JSON-RPC / Server 由 Rust 负责。
import { invoke } from "@tauri-apps/api/core";

/** LSP 位置：0-based 行号 + UTF-16 character 偏移。 */
export interface LspPosition {
  line: number;
  character: number;
}

export interface LspStartOutcome {
  ok: boolean;
  capabilities?: unknown;
  error?: string;
}

export interface LspProbeOutcome {
  language: string;
  available: boolean;
  binary: string;
}

/** 语言 → LSP languageId（优先级口径：TS/JS → Rust → Vue → Python → Go → C/Cpp）。 */
export function toLspLanguageId(language: string): string {
  const t = (language || "").trim().toLowerCase();
  if (["rust", "rs"].includes(t)) return "rust";
  if (["ts", "tsx", "js", "jsx", "typescript", "javascript"].includes(t)) return "typescript";
  if (["vue", "vuescript"].includes(t)) return "vue";
  if (["py", "python"].includes(t)) return "python";
  if (["go", "golang"].includes(t)) return "go";
  if (["c", "cpp", "cc", "cxx", "h", "hpp", "clangd"].includes(t)) return "cpp";
  // 默认走 Rust 内建 Server，保证「可定位」而非直接报错。
  return "rust";
}

export function toLspPosition(line: number, character: number): LspPosition {
  return { line: Math.max(0, Math.floor(line || 0)), character: Math.max(0, Math.floor(character || 0)) };
}

export const lspApi = {
  start: (root: string, language: string, binary?: string) =>
    invoke<LspStartOutcome>("lsp_start", { root, language, ...(binary ? { binary } : {}) }),
  stop: (root: string) => invoke<boolean>("lsp_stop", { root }),
  probe: (language: string, binary?: string) =>
    invoke<LspProbeOutcome>("lsp_probe", { language, ...(binary ? { binary } : {}) }),
  didOpen: (root: string, uri: string, text: string) =>
    invoke<boolean>("lsp_did_open", { root, uri, text }),
  didChange: (root: string, uri: string, text: string) =>
    invoke<boolean>("lsp_did_change", { root, uri, text }),
  definition: (root: string, uri: string, line: number, character: number) =>
    invoke<unknown>("lsp_definition", { root, uri, line, character }),
  references: (root: string, uri: string, line: number, character: number) =>
    invoke<unknown>("lsp_references", { root, uri, line, character }),
  hover: (root: string, uri: string, line: number, character: number) =>
    invoke<unknown>("lsp_hover", { root, uri, line, character }),
  completion: (root: string, uri: string, line: number, character: number) =>
    invoke<unknown>("lsp_completion", { root, uri, line, character }),
  documentSymbol: (root: string, uri: string) =>
    invoke<unknown>("lsp_document_symbol", { root, uri }),
  workspaceSymbols: (root: string, query: string) =>
    invoke<unknown>("lsp_workspace_symbols", { root, query }),
  diagnostics: (root: string, uri: string) => invoke<unknown>("lsp_diagnostics", { root, uri }),
};
