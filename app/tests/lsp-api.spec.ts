// LSP 语义智能 · IPC 前端封装单测（任务交接 #6）：验证 lspApi 各命令的参数桥接与位置/语言归一化。
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(null) }));

import { invoke } from "@tauri-apps/api/core";
import { lspApi, toLspLanguageId, toLspPosition } from "../src/api/modules/lsp";

const mockedInvoke = vi.mocked(invoke);

describe("LSP 语义智能 IPC · 前端封装", () => {
  beforeEach(() => {
    mockedInvoke.mockClear();
    mockedInvoke.mockResolvedValue(null);
  });

  it("start: 按项目根 + 语言发起 lsp_start", async () => {
    mockedInvoke.mockResolvedValue({ ok: true, capabilities: { textDocumentSync: 1 } });
    const r = await lspApi.start("/p/.wte-projects/demo", "cpp");
    expect(mockedInvoke).toHaveBeenCalledWith("lsp_start", { root: "/p/.wte-projects/demo", language: "cpp" });
    expect(r.ok).toBe(true);
  });

  it("start: 携带自定义二进制覆盖时透传 binary", async () => {
    mockedInvoke.mockResolvedValue({ ok: true, capabilities: { textDocumentSync: 1 } });
    const r = await lspApi.start("/p/.wte-projects/demo", "rust", "/opt/custom/rust-analyzer");
    expect(mockedInvoke).toHaveBeenCalledWith("lsp_start", { root: "/p/.wte-projects/demo", language: "rust", binary: "/opt/custom/rust-analyzer" });
    expect(r.ok).toBe(true);
  });

  it("probe: 语言探针 + 自定义二进制覆盖", async () => {
    mockedInvoke.mockResolvedValue({ language: "rust", available: true, binary: "/opt/custom/rust-analyzer" });
    const r = await lspApi.probe("rust", "/opt/custom/rust-analyzer");
    expect(mockedInvoke).toHaveBeenCalledWith("lsp_probe", { language: "rust", binary: "/opt/custom/rust-analyzer" });
    expect(r.available).toBe(true);

    mockedInvoke.mockResolvedValue({ language: "python", available: false, binary: "pyright" });
    const r2 = await lspApi.probe("python");
    expect(mockedInvoke).toHaveBeenCalledWith("lsp_probe", { language: "python" });
    expect(r2.available).toBe(false);
  });

  it("didOpen / didChange: 带 uri + 全量文本", async () => {
    mockedInvoke.mockResolvedValue(true);
    await lspApi.didOpen("/p", "file:///p/src/main.cpp", "int main() {}");
    expect(mockedInvoke).toHaveBeenCalledWith("lsp_did_open", { root: "/p", uri: "file:///p/src/main.cpp", text: "int main() {}" });
    await lspApi.didChange("/p", "file:///p/src/main.cpp", "int main() { return 0; }");
    expect(mockedInvoke).toHaveBeenCalledWith("lsp_did_change", { root: "/p", uri: "file:///p/src/main.cpp", text: "int main() { return 0; }" });
  });

  it("definition / references / hover / completion: 统一传 lsp 位置", async () => {
    mockedInvoke.mockResolvedValue([]);
    await lspApi.definition("/p", "file:///p/src/main.rs", 3, 5);
    expect(mockedInvoke).toHaveBeenCalledWith("lsp_definition", { root: "/p", uri: "file:///p/src/main.rs", line: 3, character: 5 });
    await lspApi.references("/p", "file:///p/src/main.rs", 3, 5);
    expect(mockedInvoke).toHaveBeenCalledWith("lsp_references", { root: "/p", uri: "file:///p/src/main.rs", line: 3, character: 5 });
    await lspApi.hover("/p", "file:///p/src/main.rs", 3, 5);
    expect(mockedInvoke).toHaveBeenCalledWith("lsp_hover", { root: "/p", uri: "file:///p/src/main.rs", line: 3, character: 5 });
    await lspApi.completion("/p", "file:///p/src/main.rs", 3, 5);
    expect(mockedInvoke).toHaveBeenCalledWith("lsp_completion", { root: "/p", uri: "file:///p/src/main.rs", line: 3, character: 5 });
  });

  it("diagnostics: 按 root + uri 拉取诊断快照", async () => {
    mockedInvoke.mockResolvedValue([]);
    await lspApi.diagnostics("/p", "file:///p/src/main.rs");
    expect(mockedInvoke).toHaveBeenCalledWith("lsp_diagnostics", { root: "/p", uri: "file:///p/src/main.rs" });
  });

  it("toLspLanguageId: TS/JS → typescript，Rust → rust，Python → python", () => {
    expect(toLspLanguageId("ts")).toBe("typescript");
    expect(toLspLanguageId("javascript")).toBe("typescript");
    expect(toLspLanguageId("rust")).toBe("rust");
    expect(toLspLanguageId("python")).toBe("python");
  });

  it("toLspPosition: 负值钳制到 0", () => {
    expect(toLspPosition(-1, -2)).toEqual({ line: 0, character: 0 });
    expect(toLspPosition(3, 5)).toEqual({ line: 3, character: 5 });
  });
});
