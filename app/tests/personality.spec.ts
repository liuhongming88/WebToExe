// 人格文件化注入入口测试：resolvePersona 的「文件优先、配置兜底」语义。
//   - IPC 返回文件内容（非空）→ 用文件内容，覆盖配置
//   - IPC 返回空串（文件为空/未覆盖）→ 回退配置
//   - IPC 抛错（文件缺失/损坏/通道异常）→ 回退配置，绝不阻断注入
import { describe, expect, it, vi } from "vitest";

const resolveMock = vi.hoisted(() => vi.fn());
vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  api: { resolvePersonality: resolveMock },
}));

import { resolvePersona } from "../src/utils/personaFile";

describe("resolvePersona（人格文件化：文件优先、配置兜底）", () => {
  it("IPC 返回文件内容 → 用文件内容，覆盖配置", async () => {
    resolveMock.mockReset();
    resolveMock.mockImplementation(async () => "文件人格：我是质检员，只认证据。");
    const out = await resolvePersona("reviewer", "配置人格：你是质检员。");
    expect(out).toBe("文件人格：我是质检员，只认证据。");
    expect(resolveMock).toHaveBeenCalledWith("reviewer", "配置人格：你是质检员。");
  });

  it("IPC 返回空串（文件为空/未覆盖）→ 回退配置", async () => {
    resolveMock.mockReset();
    resolveMock.mockImplementation(async () => "");
    const out = await resolvePersona("coder", "配置人格：你是编码工程师。");
    expect(out).toBe("配置人格：你是编码工程师。");
  });

  it("IPC 抛错（文件缺失/损坏/通道异常）→ 回退配置，绝不抛错", async () => {
    resolveMock.mockReset();
    resolveMock.mockImplementation(async () => {
      throw new Error("ipc down");
    });
    const out = await resolvePersona("req_advisor", "配置人格：你是助理。");
    expect(out).toBe("配置人格：你是助理。");
  });

  it("配置为空且无文件 → 空串（不注入），不抛错", async () => {
    resolveMock.mockReset();
    resolveMock.mockImplementation(async () => "");
    const out = await resolvePersona("some_expert", "");
    expect(out).toBe("");
  });
});
