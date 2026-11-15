// @vitest-environment jsdom
// 强制抓取（force_extract_web）链路回归：
//   1) skipValidate 必须透传到 Rust 命令（截断自动兜底靠它绕过桥接完整性校验）；
//   2) 只有真正收到 web-ai-code 才算抓到（命令返回 ok ≠ 成功）；
//   3) 无回传时 2.5s 超时返回 false，且不会卡死后续调用；
//   4) 并发调用只允许一次等待，第二次立即 false；
//   5) IPC 抛错按失败处理，不向上抛。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const calls = vi.hoisted(() => [] as boolean[]);

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
  emit: vi.fn(async () => {}),
}));

vi.mock("../src/api/invoke", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/invoke")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      forceExtractWebCode: vi.fn(async (skipValidate = false) => {
        calls.push(skipValidate);
        return { ok: true };
      }),
    },
  };
});

import { useAgentStore } from "../src/stores/agent";
import { useProjectStore } from "../src/stores/project";
import { api } from "../src/api/invoke";

function codeEvent(source = "forced") {
  return {
    code: "int main() { return 0; }",
    bytes: 25,
    source,
    afterPrompt: true,
    ts: Date.now(),
  };
}

describe("agent.tryForceCapture · 强制抓取", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    calls.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("缺省调用透传 skipValidate=false（保留桥接完整性校验）", async () => {
    const s = useAgentStore();
    const p = s.tryForceCapture();
    await vi.advanceTimersByTimeAsync(0); // 让 IPC 先发出、等待器就位
    expect(calls).toEqual([false]);
    await vi.advanceTimersByTimeAsync(2600);
    expect(await p).toBe(false);
  });

  it("截断兜底调用透传 skipValidate=true，且收到 web-ai-code 才返回 true", async () => {
    const s = useAgentStore();
    useProjectStore().root = "D:/proj"; // 避免 onCode 触发自动建项目
    const p = s.tryForceCapture(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([true]);

    s.onCode(codeEvent());
    expect(await p).toBe(true);
  });

  it("命令返回 ok 但没有 web-ai-code → 超时返回 false，且下一次可重试", async () => {
    const s = useAgentStore();
    const p = s.tryForceCapture(true);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2600);
    expect(await p).toBe(false);

    const again = s.tryForceCapture(true);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2600);
    expect(await again).toBe(false);
    expect(calls).toEqual([true, true]);
  });

  it("已有等待进行中时并发调用立即 false，且不重复下发命令", async () => {
    const s = useAgentStore();
    const first = s.tryForceCapture(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(await s.tryForceCapture(true)).toBe(false);
    expect(calls).toEqual([true]);

    await vi.advanceTimersByTimeAsync(2600);
    expect(await first).toBe(false);
  });

  it("IPC 抛错时返回 false，不向上抛出", async () => {
    vi.mocked(api.forceExtractWebCode).mockRejectedValueOnce(new Error("webview 未就绪"));
    const s = useAgentStore();
    expect(await s.tryForceCapture(true)).toBe(false);
  });
});
