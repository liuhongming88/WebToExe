// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

// jsdom 没有 Tauri IPC：store 实例化只用到纯 state/getter，把 invoke/listen 打空
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue(null) }));

import {
  DEFAULT_START_MODE,
  encodeStartMode,
  resolveStartMode,
} from "../src/stores/startMode";
import { useDevmodeStore } from "../src/stores/devmode";
import { useKidmodeStore } from "../src/stores/kidmode";
import { useSkillsStore } from "../src/stores/skills";

const LS_START_MODE = "webtoexe.startMode";

describe("启动模式解析", () => {
  beforeEach(() => localStorage.clear());

  it("首次安装运行（无记忆）→ 默认专业模式", () => {
    expect(resolveStartMode()).toBe("pro");
    expect(DEFAULT_START_MODE).toBe("pro");
  });

  it("读到上一次的选择 → 按记忆恢复（儿童 / 开发者）", () => {
    localStorage.setItem(LS_START_MODE, "kid");
    expect(resolveStartMode()).toBe("kid");
    localStorage.setItem(LS_START_MODE, "dev");
    expect(resolveStartMode()).toBe("dev");
  });

  it("读到 pro → 专业模式；读到脏值 → 回退专业模式（绝不误入 kid/dev）", () => {
    localStorage.setItem(LS_START_MODE, "pro");
    expect(resolveStartMode()).toBe("pro");
    localStorage.setItem(LS_START_MODE, "unknown-garbage");
    expect(resolveStartMode()).toBe("pro");
  });

  it("localStorage 不可用（存储被禁用）→ 回退专业模式，不抛错", () => {
    expect(() =>
      resolveStartMode(() => {
        throw new Error("storage disabled");
      }),
    ).not.toThrow();
    expect(resolveStartMode(() => null)).toBe("pro");
  });

  it("开关 → 记忆编码：dev 优先于 kid", () => {
    expect(encodeStartMode(false, false)).toBe("pro");
    expect(encodeStartMode(true, false)).toBe("kid");
    expect(encodeStartMode(false, true)).toBe("dev");
    expect(encodeStartMode(true, true)).toBe("dev");
  });
});

describe("首次安装运行的模式 store 初始值（无持久化记忆）", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  it("儿童模式 / 开发者模式默认都是关的 → 首跑即专业模式", () => {
    expect(useKidmodeStore().enabled).toBe(false);
    expect(useDevmodeStore().enabled).toBe(false);
  });

  it("默认技能不是儿童游戏技能（不锁 kid_game_ui），且识别模式为自动", () => {
    const s = useSkillsStore();
    expect(s.current).not.toBe("kid_game_ui");
    expect(s.mode).toBe("auto");
  });
});