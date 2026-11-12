// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

// jsdom 没有 Tauri IPC：把事件订阅与 invoke mock 成空实现， store 实例化只用到纯 state/getter
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(null) }));

import { useWebchatStore } from "../src/stores/webchat";

function store() {
  setActivePinia(createPinia());
  const w = useWebchatStore();
  // 绝大多数场景是「启动动画已播完」。启动屏闸门单独在下方 describe 覆盖，
  // 这里置 true 避免 32 组真值表被闸门一票否决而失去意义。
  w.splashReady = true;
  return w;
}

/** 期望公式：启动屏放行后，在工作台、已挂载、且无弹窗/气泡/折叠遮挡时才可见 */
function expected(s: {
  onWorkbench: boolean;
  mounted: boolean;
  overlay: boolean;
  toastOverlay: boolean;
  collapsed: boolean;
}): boolean {
  return s.onWorkbench && s.mounted && !s.overlay && !s.toastOverlay && !s.collapsed;
}

describe("webchat.shouldShow 可见性真值表", () => {
  const flags = ["onWorkbench", "mounted", "overlay", "toastOverlay", "collapsed"] as const;
  // 5 个布尔量共 32 种组合，逐组合断言 getter 与期望公式一致
  for (let mask = 0; mask < 32; mask++) {
    const s = {
      onWorkbench: !!(mask & 1),
      mounted: !!(mask & 2),
      overlay: !!(mask & 4),
      toastOverlay: !!(mask & 8),
      collapsed: !!(mask & 16),
    };
    const label = flags.map((f) => `${f}=${s[f] ? 1 : 0}`).join(" ");
    it(`mask ${mask.toString().padStart(2, "0")} (${label}) → ${expected(s)}`, () => {
      const w = store();
      Object.assign(w, s);
      expect(w.shouldShow).toBe(expected(s));
    });
  }
});

describe("Toast 气泡置顶回归（原生 Webview 会盖住同矩形 HTML）", () => {
  it("气泡显示 → 隐藏网页，让气泡浮在最顶层", () => {
    const w = store();
    Object.assign(w, { onWorkbench: true, mounted: true });
    expect(w.shouldShow).toBe(true);
    w.toastOverlay = true;
    expect(w.shouldShow).toBe(false);
  });

  it("气泡过期 → 网页恢复可见", () => {
    const w = store();
    Object.assign(w, { onWorkbench: true, mounted: true, toastOverlay: true });
    expect(w.shouldShow).toBe(false);
    w.toastOverlay = false;
    expect(w.shouldShow).toBe(true);
  });

  it("弹窗仍开着时气泡过期，不能误放行网页（overlay 与 toastOverlay 按「与」合成）", () => {
    const w = store();
    Object.assign(w, { onWorkbench: true, mounted: true, overlay: true, toastOverlay: true });
    expect(w.shouldShow).toBe(false);
    w.toastOverlay = false; // 气泡先消失
    expect(w.shouldShow).toBe(false); // 弹窗还在 → 仍隐藏
    w.overlay = false; // 弹窗再关闭
    expect(w.shouldShow).toBe(true);
  });

  it("setToastOverlay 幂等：重复同值不改变状态", async () => {
    const w = store();
    Object.assign(w, { onWorkbench: true, mounted: true });
    await w.setToastOverlay(true);
    expect(w.toastOverlay).toBe(true);
    await w.setToastOverlay(true);
    expect(w.toastOverlay).toBe(true);
    await w.setToastOverlay(false);
    expect(w.toastOverlay).toBe(false);
  });
});

describe("启动屏闸门回归（动画播完前原生 Webview 必须保持隐藏）", () => {
  it("条件全满足但启动屏未播完 → 仍然隐藏", () => {
    const w = store();
    Object.assign(w, { onWorkbench: true, mounted: true, splashReady: false });
    expect(w.gateVisible).toBe(false);
    expect(w.shouldShow).toBe(false);
  });

  it("markSplashReady() 放行后网页立即可见", async () => {
    const w = store();
    Object.assign(w, { onWorkbench: true, mounted: true, splashReady: false });
    expect(w.shouldShow).toBe(false);
    await w.markSplashReady();
    expect(w.splashReady).toBe(true);
    expect(w.shouldShow).toBe(true);
  });

  it("启动屏期间弹窗关闭也不能误放行网页", async () => {
    const w = store();
    Object.assign(w, {
      onWorkbench: true,
      mounted: true,
      splashReady: false,
      overlay: true,
      toastOverlay: true,
    });
    w.overlay = false;
    w.toastOverlay = false;
    expect(w.shouldShow).toBe(false); // 闸门还锁着
    await w.markSplashReady();
    expect(w.shouldShow).toBe(true);
  });
});