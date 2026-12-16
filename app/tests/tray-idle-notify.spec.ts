// @vitest-environment jsdom
// V9.0 托盘挂机链路 · 非编译任务完成通知
//   ① busy 结束补系统通知（写码 / 纯对话 / 桌面操作没走 tray_task_push 队列）；
//   ② 编译打包已由 runTrackedBuild 的 tray.finish 弹过通知 → 不重复；
//   ③ 通知点击唤起窗口由 Rust on_action("tap") 负责（源码契约）。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const mocks = vi.hoisted(() => ({
  traySetTask: vi.fn().mockResolvedValue({}),
  notifyDone: vi.fn().mockResolvedValue(undefined),
  trayStateGet: vi.fn().mockResolvedValue({ phase: "idle", queued: 0, running: 0, label: null, finished: 0 }),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    isMaximized: vi.fn().mockResolvedValue(false),
    onResized: vi.fn().mockResolvedValue(() => {}),
    minimize: vi.fn().mockResolvedValue(undefined),
    toggleMaximize: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  }),
}));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn().mockResolvedValue("9.0.0") }));
vi.mock("../src/api/invoke", () => ({
  api: {
    traySetTask: (...a: unknown[]) => mocks.traySetTask(...a),
    notifyDone: (...a: unknown[]) => mocks.notifyDone(...a),
    trayStateGet: (...a: unknown[]) => mocks.trayStateGet(...a),
  },
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

import TitleBar from "../src/components/layout/TitleBar.vue";
import { useDevmodeStore } from "../src/stores/devmode";

function mountBar() {
  setActivePinia(createPinia());
  return mount(TitleBar);
}

function seedTask(dev: ReturnType<typeof useDevmodeStore>, lastKind: "ok" | "err") {
  dev.lines = [
    { id: 1, kind: "req", text: "> 写一个贪吃蛇" },
    { id: 2, kind: lastKind, text: lastKind === "ok" ? "已完成" : "失败" },
  ] as typeof dev.lines;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("TitleBar · 非编译任务完成通知", () => {
  it("busy: true → false 弹「任务完成」，正文带需求摘要", async () => {
    const w = mountBar();
    const dev = useDevmodeStore();
    seedTask(dev, "ok");

    dev.busy = true;
    await flushPromises();
    dev.busy = false;
    await flushPromises();

    expect(mocks.notifyDone).toHaveBeenCalledTimes(1);
    expect(mocks.notifyDone.mock.calls[0][0]).toBe("🎉 任务完成");
    expect(String(mocks.notifyDone.mock.calls[0][1])).toContain("写一个贪吃蛇");
    w.unmount();
  });

  it("本轮最后一条定论是 err → 弹「任务失败」", async () => {
    const w = mountBar();
    const dev = useDevmodeStore();
    seedTask(dev, "err");

    dev.busy = true;
    await flushPromises();
    dev.busy = false;
    await flushPromises();

    expect(mocks.notifyDone).toHaveBeenCalledTimes(1);
    expect(mocks.notifyDone.mock.calls[0][0]).toBe("❌ 任务失败");
    expect(String(mocks.notifyDone.mock.calls[0][1])).toContain("未完成");
    w.unmount();
  });

  it("编译打包已通知（lastTrayNotifyAt 晚于本轮开始）→ 不重复弹", async () => {
    const w = mountBar();
    const dev = useDevmodeStore();
    seedTask(dev, "ok");

    dev.busy = true;
    await flushPromises();
    dev.lastTrayNotifyAt = Date.now(); // 模拟 runTrackedBuild 的 tray.finish 已通知
    dev.busy = false;
    await flushPromises();

    expect(mocks.notifyDone).not.toHaveBeenCalled();
    w.unmount();
  });

  it("初始挂载（busy 一直是 false）不补发通知", async () => {
    const w = mountBar();
    await flushPromises();
    expect(mocks.notifyDone).not.toHaveBeenCalled();
    w.unmount();
  });
});

describe("托盘挂机 · 源码链路契约", () => {
  const root = resolve(__dirname, "..");
  const read = (p: string) => readFileSync(resolve(root, p), "utf8");

  it("通知点击唤起主窗口：Rust on_action 处理 tap → 用户主动显示 + 聚焦", () => {
    const src = read("src-tauri/src/lib.rs");
    const at = src.indexOf("notification().on_action");
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 1800);
    expect(body).toContain('action.action_id() != "tap"');
    // 唤醒必须走「用户主动」入口：自启静默模式下也只有这条路径能解除隐藏
    expect(body).toContain("reveal_main_window_by_user");
    expect(body).toContain("notify-tap");
    // show / unminimize / set_focus 仍由 reveal_main_window 统一负责
    const revealAt = src.indexOf("pub fn reveal_main_window(");
    expect(revealAt).toBeGreaterThan(-1);
    const revealBody = src.slice(revealAt, revealAt + 1400);
    expect(revealBody).toContain("win.show()");
    expect(revealBody).toContain("win.unminimize()");
    expect(revealBody).toContain("win.set_focus()");
    expect(body).toContain("artifact_notification_target");
    expect(body).toContain('emit("tray://open-artifact"');
  });

  it("通知深链恢复后切项目、刷新并高亮目标产物", () => {
    const main = read("src/main.ts");
    expect(main).toContain('listen("tray://open-artifact"');
    expect(main).toContain("project.switchTo");
    expect(main).toContain("artifacts.focus");
    const panel = read("src/components/code/ArtifactsPanel.vue");
    expect(panel).toContain("scrollIntoView");
    expect(panel).toContain("focused: isFocused");
  });

  it("notify_done 与 tray_task_finish 都注册为 IPC（完成通知有后端出口）", () => {
    const src = read("src-tauri/src/lib.rs");
    expect(src).toContain("commands::tray_idle::notify_done");
    expect(src).toContain("commands::tray_idle::tray_task_finish");
  });

  it("编译打包由 tray.finish 统一通知，并写 lastTrayNotifyAt 供去重", () => {
    const src = read("src/stores/devmode.ts");
    const at = src.indexOf("async runTrackedBuild");
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 2400);
    expect(body).toContain('tray.push("编译打包中")');
    expect(body).toMatch(/tray\.finish\(\s*trayId/);
    expect(body).toContain("this.lastTrayNotifyAt = Date.now()");
    // 失败/超时也要出队：finish 不能放在 try 成功分支里
    expect(body).toMatch(/finally \{[\s\S]*?tray\.finish/);
  });
});
