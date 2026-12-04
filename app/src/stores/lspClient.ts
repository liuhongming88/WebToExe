// LSP 语义智能 · 前端 LSP Client（任务交接 #6）：会话生命周期 + 文档同步 + 语义查询 + 诊断快照。
//
// 职责分层（与 Rust 侧对齐）：
//   - 前端 LSP Client（本 store）：状态机（idle/starting/ready/error）+ 文档/查询编排；
//   - Tauri IPC Bridge（api/modules/lsp.ts）：命令参数归一化 + invoke 调用；
//   - LSP Server（Rust lsp 模块）：JSON-RPC over stdio 真实实现。
//
// 设计约束：任何一步失败都只落到本 store 的 error/status，调用方（DevTerminal / 诊断流）
// 据此降级回编译器诊断管线（parseCompilerOutput），不让 LSP 层拖垮主流程。

import { defineStore } from "pinia";
import { errMsg } from "../api/base";
import { lspApi, toLspLanguageId, toLspPosition, type LspPosition, type LspProbeOutcome } from "../api/modules/lsp";

export type LspClientStatus = "idle" | "starting" | "ready" | "error";

export interface LspDiagnosticSnapshot {
  uri: string;
  diags: Array<Record<string, unknown>>;
}

export const useLspClientStore = defineStore("lspClient", {
  state: () => ({
    status: "idle" as LspClientStatus,
    error: "" as string,
    diagnostics: [] as LspDiagnosticSnapshot[],
  }),

  actions: {
    async start(root: string, language: string, binary?: string): Promise<boolean> {
      this.status = "starting";
      this.error = "";
      try {
        const r = await lspApi.start(root, language, binary);
        if (!r?.ok) throw new Error(r?.error || "LSP 启动失败");
        this.status = "ready";
        return true;
      } catch (e) {
        this.status = "error";
        this.error = errMsg(e);
        return false;
      }
    },

    async stop(root: string): Promise<void> {
      try {
        await lspApi.stop(root);
      } catch {
        /* 关闭失败不影响前端状态重置 */
      }
      this.status = "idle";
      this.diagnostics = [];
    },

    /** 语言级二进制探针：LSP Server 是否可用（不建会话，不留进程；支持自定义二进制覆盖）；不可用则前端据此降级。 */
    async probeLanguage(language: string, binary?: string): Promise<boolean> {
      try {
        const r = (await lspApi.probe(language, binary)) as LspProbeOutcome | null;
        return !!r?.available;
      } catch {
        return false;
      }
    },

    async openDocument(root: string, uri: string, text: string): Promise<boolean> {
      const ok = await lspApi.didOpen(root, uri, text);
      if (!ok) throw new Error("LSP didOpen 被拒");
      return true;
    },

    async changeDocument(root: string, uri: string, text: string): Promise<boolean> {
      const ok = await lspApi.didChange(root, uri, text);
      if (!ok) throw new Error("LSP didChange 被拒");
      return true;
    },

    async queryDefinition(root: string, uri: string, line: number, character: number) {
      return lspApi.definition(root, uri, line, character);
    },

    async queryReferences(root: string, uri: string, line: number, character: number) {
      return lspApi.references(root, uri, line, character);
    },

    async queryHover(root: string, uri: string, line: number, character: number) {
      return lspApi.hover(root, uri, line, character);
    },

    async queryCompletion(root: string, uri: string, line: number, character: number) {
      return lspApi.completion(root, uri, line, character);
    },

    async fetchDiagnostics(root: string, uri: string): Promise<Array<Record<string, unknown>>> {
      const diags = (await lspApi.diagnostics(root, uri)) as Array<Record<string, unknown>>;
      this.diagnostics = [{ uri, diags }];
      return diags;
    },

    /**
     * 文档级诊断入口：didOpen（全量文本）→ fetchDiagnostics，返回该文档的 LSP 语义诊断。
     * status 未 ready 或 didOpen 被拒时返回 null，由调用方降级用编译器诊断管线。
     */
    async diagnoseFile(root: string, file: string, text: string): Promise<Array<Record<string, unknown>> | null> {
      if (this.status !== "ready") return null;
      const norm = String(file || "").replace(/\\/g, "/");
      const uri = `file:///${norm.replace(/^\/+/, "")}`;
      const ok = await this.openDocument(root, uri, text);
      if (!ok) return null;
      const diags = await this.fetchDiagnostics(root, uri);
      return diags;
    },
  },
});

export { toLspLanguageId, toLspPosition };
export type { LspPosition, LspProbeOutcome };
