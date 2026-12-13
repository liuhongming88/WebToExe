// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

// jsdom 没有 Tauri IPC：mock 掉 event/core。lastVisible 是 webchat 模块级状态且不可重置，
// 所以本文件只用一个综合测试按顺序验证 F6（失败不污染 → 成功后去抖），避免测试间互相污染。
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(null) }));

import { invoke } from "@tauri-apps/api/core";
import { useWebchatStore } from "../src/stores/webchat";
import { useDevmodeStore } from "../src/stores/devmode";

function store() {
  setActivePinia(createPinia());
  const w = useWebchatStore();
  w.splashReady = true;
  useDevmodeStore().enabled = false; // 确保 visible=true
  return w;
}

describe("applyVisibility 成功后才写缓存（F6 回归）", () => {
  it("失败不污染缓存（重试）→ 成功后去抖（同值只调一次）", async () => {
    const invokeMock = vi.mocked(invoke);
    invokeMock.mockReset();
    // 第 1 次 set_web_chat_visible 失败（桥接未就绪），之后成功。
    invokeMock
      .mockRejectedValueOnce(new Error("bridge not ready"))
      .mockResolvedValue({ ok: true, mounted: true });
    const w = store();
    Object.assign(w, { onWorkbench: true, mounted: true });
    // ① 失败：lastVisible 不得被提前写成 visible，否则 ② 会提前 return 永不重试。
    await w.applyVisibility();
    expect(w.error).toContain("bridge not ready");
    // ② 同值重试应真正走到 invoke（说明 lastVisible 未被失败污染）。
    await w.applyVisibility();
    // ③ 成功后再同值 → 去抖提前 return（lastVisible 已更新，不重复调用）。
    await w.applyVisibility();
    const calls = invokeMock.mock.calls.filter((c) => c[0] === "set_web_chat_visible");
    expect(calls.length).toBe(2); // ①失败 + ②成功；③去抖不再调
  });
});
