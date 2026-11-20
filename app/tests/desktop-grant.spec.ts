// @vitest-environment jsdom
// V8.6 任务级授权：一次确认放行有限步数，换任务重置，不覆盖非桌面工具。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import {
  consumeDesktopGrant,
  desktopGrantStatus,
  grantDesktopTask,
  resetDesktopGrant,
} from "../src/utils/desktopGrant";
import { checkPermissionGate } from "../src/stores/toolRegistry";
import { useDevmodeStore } from "../src/stores/devmode";

beforeEach(() => {
  setActivePinia(createPinia());
  useDevmodeStore().runPermission = "manual";
  resetDesktopGrant();
});

describe("desktopGrant（限时限量）", () => {
  it("发放后按步数消耗，用尽即失效", () => {
    grantDesktopTask(3, 60_000, 1000);
    expect(consumeDesktopGrant(1001).remaining).toBe(2);
    expect(consumeDesktopGrant(1002).remaining).toBe(1);
    expect(consumeDesktopGrant(1003).ok).toBe(true);
    expect(consumeDesktopGrant(1004).ok).toBe(false);
  });

  it("过期即失效（不会无限放行）", () => {
    grantDesktopTask(20, 5000, 1000);
    expect(consumeDesktopGrant(6001).ok).toBe(false);
    expect(desktopGrantStatus(6001)).toBeNull();
  });

  it("reset 后不跨任务继承", () => {
    grantDesktopTask(20, 60_000, 1000);
    resetDesktopGrant();
    expect(consumeDesktopGrant(1001).ok).toBe(false);
  });
});

describe("权限 gate 消费任务级授权", () => {
  it("首次确认一次，之后 20 步桌面动作不再弹卡；用尽后重新确认", async () => {
    const confirm = vi.fn(async () => true);
    const ctx = { confirmToolRun: confirm };

    // 第 1 次：弹卡 → 同意 → 发放授权
    expect((await checkPermissionGate("desktop_input", {}, ctx)).allowed).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);

    // 后续 20 次直接放行
    for (let i = 0; i < 20; i++) {
      expect((await checkPermissionGate("desktop_act", {}, ctx)).allowed).toBe(true);
    }
    expect(confirm).toHaveBeenCalledTimes(1);

    // 授权用尽 → 重新弹卡
    expect((await checkPermissionGate("desktop_input", {}, ctx)).allowed).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("非桌面工具不享受授权，仍逐次确认", async () => {
    const confirm = vi.fn(async () => true);
    const ctx = { confirmToolRun: confirm };
    await checkPermissionGate("write_file", {}, ctx);
    await checkPermissionGate("write_file", {}, ctx);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("用户拒绝时不发放授权", async () => {
    const confirm = vi.fn(async () => false);
    const ctx = { confirmToolRun: confirm };
    const r = await checkPermissionGate("desktop_input", {}, ctx);
    expect(r.allowed).toBe(false);
    expect(consumeDesktopGrant().ok).toBe(false);
  });
});
