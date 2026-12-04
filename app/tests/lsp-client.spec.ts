// LSP 语义智能 · 前端 LSP Client store 单测（任务交接 #6）：start/stop/诊断快照委托 + 状态机。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

vi.mock("../src/api/modules/lsp", () => ({
  lspApi: {
    start: vi.fn(),
    stop: vi.fn(),
    probe: vi.fn(),
    didOpen: vi.fn(),
    didChange: vi.fn(),
    definition: vi.fn(),
    references: vi.fn(),
    hover: vi.fn(),
    completion: vi.fn(),
    diagnostics: vi.fn(),
  },
  toLspLanguageId: vi.fn((l: string) => l),
  toLspPosition: vi.fn((l: number, c: number) => ({ line: l, character: c })),
}));

import { lspApi } from "../src/api/modules/lsp";
import { useLspClientStore } from "../src/stores/lspClient";

const mockedStart = vi.mocked(lspApi.start);
const mockedStop = vi.mocked(lspApi.stop);
const mockedDidOpen = vi.mocked(lspApi.didOpen);
const mockedDiagnostics = vi.mocked(lspApi.diagnostics);
const mockedProbe = vi.mocked(lspApi.probe);

describe("LSP 前端 Client store", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    const s = useLspClientStore();
    s.$reset();
    mockedStart.mockReset();
    mockedStop.mockReset();
    mockedDidOpen.mockReset();
    mockedDiagnostics.mockReset();
    mockedProbe.mockReset();
  });

  it("start: 成功 → ready；失败 → error", async () => {
    const s = useLspClientStore();
    mockedStart.mockResolvedValue({ ok: true, capabilities: { textDocumentSync: 1 } });
    expect(await s.start("/p/.wte-projects/demo", "cpp")).toBe(true);
    expect(s.status).toBe("ready");
    expect(mockedStart).toHaveBeenCalledWith("/p/.wte-projects/demo", "cpp", undefined);

    const s2 = useLspClientStore();
    mockedStart.mockResolvedValue({ ok: false, error: "spawn failed" });
    expect(await s2.start("/p", "rust")).toBe(false);
    expect(s2.status).toBe("error");
    expect(s2.error).toContain("spawn failed");
  });

  it("stop: 收尾 → idle + 清诊断", async () => {
    const s = useLspClientStore();
    s.status = "ready";
    s.diagnostics = [{ uri: "file:///p/a.rs", diags: [{ line: 1 }] }];
    mockedStop.mockResolvedValue(true);
    await s.stop("/p");
    expect(mockedStop).toHaveBeenCalledWith("/p");
    expect(s.status).toBe("idle");
    expect(s.diagnostics).toEqual([]);
  });

  it("fetchDiagnostics: 快照写入 state.diagnostics", async () => {
    const s = useLspClientStore();
    mockedDiagnostics.mockResolvedValue([{ line: 3, message: "expected ';'" }]);
    const diags = await s.fetchDiagnostics("/p", "file:///p/src/main.rs");
    expect(diags).toHaveLength(1);
    expect(s.diagnostics).toEqual([{ uri: "file:///p/src/main.rs", diags: [{ line: 3, message: "expected ';'" }] }]);
  });

  it("diagnoseFile: 未 ready 时直接返回 null（降级路径）", async () => {
    const s = useLspClientStore();
    expect(s.status).toBe("idle");
    await expect(s.diagnoseFile("/p", "/p/src/main.rs", "fn main() {}")).resolves.toBeNull();
    expect(mockedStart).not.toHaveBeenCalled();
  });

  it("diagnoseFile: ready 后 open + 拉取诊断并返回 LSP 诊断数组", async () => {
    const s = useLspClientStore();
    s.status = "ready";
    mockedDidOpen.mockResolvedValue(true);
    mockedDiagnostics.mockResolvedValue([{ range: { start: { line: 4, character: 2 } }, severity: 1, message: "cannot find type `Foo`" }]);
    const diags = await s.diagnoseFile("/p", "/p/src/main.rs", "fn main() {}");
    expect(mockedDidOpen).toHaveBeenCalledWith("/p", "file:///p/src/main.rs", "fn main() {}");
    expect(mockedDiagnostics).toHaveBeenCalledWith("/p", "file:///p/src/main.rs");
    expect(diags).toHaveLength(1);
  });

  it("probeLanguage: 后端返回 available=false → 前端降级为不可用", async () => {
    const s = useLspClientStore();
    mockedProbe.mockResolvedValue({ available: false, binary: "rust-analyzer" });
    await expect(s.probeLanguage("rust")).resolves.toBe(false);
    expect(mockedProbe).toHaveBeenCalledWith("rust", undefined);
  });
});
