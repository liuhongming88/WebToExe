// @vitest-environment jsdom
// 自举闭环编排测试：验证「无报错→自动探针」的三条决策分支。
// 探针成功→不呼叫 AI；探针失败→捕获 stderr 继续修复；已有报错→跳过探针。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

// vi.mock 工厂会被提升到 import 之前，用 vi.hoisted 提前创建 mock 避免 TDZ
const mocks = vi.hoisted(() => ({
  packageSelf: vi.fn(),
  bootstrapAskAi: vi.fn(),
  bootstrapApplyPatches: vi.fn(),
  bootstrapReadFiles: vi.fn(),
  bootstrapRollback: vi.fn(),
  appendHistoryLog: vi.fn(),
  // 订阅 package 日志时是否立即模拟一行 stderr（探针失败制造报错用）
  emitStderr: { value: false },
}));

vi.mock("../src/api/invoke", () => ({
  errMsg: (e: unknown) => String((e as { message?: string })?.message ?? e),
  api: {
    appendHistoryLog: (...a: unknown[]) => mocks.appendHistoryLog(...a),
    packageSelf: (...a: unknown[]) => mocks.packageSelf(...a),
    bootstrapAskAi: (...a: unknown[]) => mocks.bootstrapAskAi(...a),
    bootstrapApplyPatches: (...a: unknown[]) => mocks.bootstrapApplyPatches(...a),
    bootstrapReadFiles: (...a: unknown[]) => mocks.bootstrapReadFiles(...a),
    bootstrapRollback: (...a: unknown[]) => mocks.bootstrapRollback(...a),
  },
}));

vi.mock("../src/api/events", () => ({
  onPackageLog: vi.fn(async (cb: (p: { stream: string; line: string; ts: number }) => void) => {
    if (mocks.emitStderr.value) {
      cb({ stream: "stderr", line: "error: expected `;` --> src/commands/project.rs:12:5", ts: 0 });
    }
    return () => {};
  }),
}));

import { useBootstrapStore } from "../src/stores/bootstrap";
import { useLogStore } from "../src/stores/log";
import { useToastStore } from "../src/stores/toast";

const FIX_REPLY =
  "根因：缺分号。\n```rust\n// filename=src-tauri/src/commands/project.rs\nfn main() { let x = 1; }\n```";

function setup() {
  setActivePinia(createPinia());
  const bootstrap = useBootstrapStore();
  bootstrap.config = { enabled: true, sourceRoot: "D:/app" };
  return { bootstrap, log: useLogStore(), toast: useToastStore() };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.emitStderr.value = false;
  mocks.bootstrapReadFiles.mockResolvedValue([]);
  mocks.bootstrapRollback.mockResolvedValue([]);
});

describe("🐛 无报错时自动探针", () => {
  it("探针打包成功 → 弹「自检通过」，不呼叫 AI", async () => {
    const { bootstrap, toast } = setup();
    mocks.packageSelf.mockResolvedValue({ ok: true, root: "D:/app", installer: "x.exe", tail: "" });
    await bootstrap.captureAndFix();
    expect(mocks.packageSelf).toHaveBeenCalledTimes(1);
    expect(mocks.bootstrapAskAi).not.toHaveBeenCalled();
    expect(mocks.bootstrapApplyPatches).not.toHaveBeenCalled();
    expect(toast.items.some((t) => t.text.includes("自检通过"))).toBe(true);
    expect(bootstrap.running).toBe(false);
  });

  it("探针失败 → 捕获 stderr、读源码、呼叫 AI、打补丁、重编成功", async () => {
    const { bootstrap, toast } = setup();
    mocks.emitStderr.value = true;
    mocks.packageSelf
      .mockResolvedValueOnce({ ok: false, root: "D:/app", installer: null, tail: "error: expected `;`" })
      .mockResolvedValueOnce({ ok: true, root: "D:/app", installer: "x.exe", tail: "" });
    mocks.bootstrapReadFiles.mockResolvedValue([
      { path: "src-tauri/src/commands/project.rs", content: "fn main() { let x = 1 }" },
    ]);
    mocks.bootstrapAskAi.mockResolvedValue(FIX_REPLY);
    mocks.bootstrapApplyPatches.mockResolvedValue({
      applied: ["src-tauri/src/commands/project.rs"],
      backups: ["src-tauri/src/commands/project.rs"],
    });
    await bootstrap.captureAndFix();
    // 探针 + 修复后重编 = 两次打包
    expect(mocks.packageSelf).toHaveBeenCalledTimes(2);
    // 裸 src/*.rs 报错路径被映射到 src-tauri 后读取
    expect(mocks.bootstrapReadFiles).toHaveBeenCalledWith("D:/app", [
      "src-tauri/src/commands/project.rs",
    ]);
    expect(mocks.bootstrapAskAi).toHaveBeenCalledTimes(1);
    expect(mocks.bootstrapApplyPatches).toHaveBeenCalledTimes(1);
    expect(toast.items.some((t) => t.text.includes("自举修复成功"))).toBe(true);
  });

  it("探针失败但 AI 无可应用补丁 → 不打补丁、不重编", async () => {
    const { bootstrap } = setup();
    mocks.emitStderr.value = true;
    mocks.packageSelf.mockResolvedValueOnce({ ok: false, root: "D:/app", installer: null, tail: "error" });
    mocks.bootstrapAskAi.mockResolvedValue("我无法修复，没有代码块。");
    await bootstrap.captureAndFix();
    expect(mocks.bootstrapAskAi).toHaveBeenCalledTimes(1);
    expect(mocks.bootstrapApplyPatches).not.toHaveBeenCalled();
    // 只有探针那一次打包，没有修复后重编
    expect(mocks.packageSelf).toHaveBeenCalledTimes(1);
  });
});

describe("🐛 已有报错时跳过探针", () => {
  it("日志已有 err → 直接呼叫 AI，仅修复后重编一次", async () => {
    const { bootstrap, log } = setup();
    log.push("BUILD", "error: --> src-tauri/src/commands/project.rs:12:5", "err");
    mocks.packageSelf.mockResolvedValue({ ok: true, root: "D:/app", installer: "x.exe", tail: "" });
    mocks.bootstrapAskAi.mockResolvedValue(FIX_REPLY);
    mocks.bootstrapApplyPatches.mockResolvedValue({
      applied: ["src-tauri/src/commands/project.rs"],
      backups: ["src-tauri/src/commands/project.rs"],
    });
    await bootstrap.captureAndFix();
    expect(mocks.bootstrapAskAi).toHaveBeenCalledTimes(1);
    // 无探针，只有修复后那一次重编
    expect(mocks.packageSelf).toHaveBeenCalledTimes(1);
  });
});