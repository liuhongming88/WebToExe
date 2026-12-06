// 开机模式（V9.6 用户定调）：首次安装默认专业模式；之后用户选过哪个，下次启动就按哪个。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const KEY = "webtoexe.sessionMode";
let store: Map<string, string>;

beforeEach(() => {
  store = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  });
  setActivePinia(createPinia());
});

async function freshSessionMode() {
  // 每个用例都要重新求值 readMode()：清掉模块缓存后重新 import，等价于一次「开机」
  vi.resetModules();
  const mod = await import("../src/stores/sessionMode");
  return mod.useSessionModeStore();
}

describe("开机姿态", () => {
  it("从未选过（首次安装）→ 专业模式 chat", async () => {
    const s = await freshSessionMode();
    expect(s.mode).toBe("chat");
    expect(s.isChat).toBe(true);
  });

  it("上次停在编程 → 下次启动恢复 build", async () => {
    store.set(KEY, "build");
    const s = await freshSessionMode();
    expect(s.mode).toBe("build");
  });

  it("上次停在专业 → 下次启动仍是 chat", async () => {
    store.set(KEY, "chat");
    const s = await freshSessionMode();
    expect(s.mode).toBe("chat");
  });

  it("存了脏值（旧版本/手改）→ 回落 chat，不崩", async () => {
    store.set(KEY, "dev-terminal");
    const s = await freshSessionMode();
    expect(s.mode).toBe("chat");
  });

  it("用户手动切换会落盘（记住这次选择）", async () => {
    const s = await freshSessionMode();
    s.setMode("build");
    expect(store.get(KEY)).toBe("build");
    s.toggle();
    expect(store.get(KEY)).toBe("chat");
  });

  it("平台自动切通道（persist:false）不覆盖用户的选择", async () => {
    store.set(KEY, "chat");
    const s = await freshSessionMode();
    s.setMode("build", { persist: false });
    expect(s.mode).toBe("build"); // 本次会话生效
    expect(store.get(KEY)).toBe("chat"); // 但不写盘，下次开机还是专业模式
  });
});
