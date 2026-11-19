// @vitest-environment jsdom
// 常用任务画像 + 能力升级中心：
//   - 画像只统计真实任务域，同一需求 5 分钟内不重复计数；
//   - 自动巡检受 24h 节流且必须有任务画像；手动检查可强制；
//   - 忽略只对「同一版本」生效，上游出新版本会重新提示；
//   - 升级成功后候选移除并刷新插件/技能列表。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const checkInstalledUpdates = vi.fn();
const upgradeInstalled = vi.fn();
const fetchPlugins = vi.fn();
const refreshSkills = vi.fn();
const toastPush = vi.fn();

vi.mock("../src/api/invoke", () => ({
  api: {
    checkInstalledUpdates: (...a: unknown[]) => checkInstalledUpdates(...a),
    upgradeInstalled: (...a: unknown[]) => upgradeInstalled(...a),
  },
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));
vi.mock("../src/stores/pluginStore", () => ({
  usePluginStore: () => ({ fetchPlugins }),
}));
vi.mock("../src/stores/skills", () => ({
  useSkillsStore: () => ({ refresh: refreshSkills }),
}));
vi.mock("../src/stores/toast", () => ({
  useToastStore: () => ({ push: toastPush }),
}));

import { useTaskProfileStore } from "../src/stores/taskProfile";
import {
  useUpgradeCenterStore,
  candidateKey,
  candidateSignature,
} from "../src/stores/upgradeCenter";
import type { UpgradeCandidate } from "../src/api/invoke";

function cand(over: Partial<UpgradeCandidate> = {}): UpgradeCandidate {
  return {
    kind: "skill",
    id: "skill-a",
    name: "技能 A",
    currentVersion: "1.0.0",
    latestVersion: "1.1.0",
    source: "gitee",
    repo: "owner/skill-a",
    reason: "上游发布新版本 1.1.0",
    installedAt: 1,
    domain: "data",
    ...over,
  };
}

beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
  checkInstalledUpdates.mockReset();
  upgradeInstalled.mockReset();
  fetchPlugins.mockReset();
  refreshSkills.mockReset();
  toastPush.mockReset();
});

afterEach(() => {
  // 画像排序依赖 lastAt；本文件里的时间推进必须隔离，避免污染其它用例
  vi.useRealTimers();
});

describe("taskProfile（常用任务画像）", () => {
  it("只统计认识的任务域，同一句需求 5 分钟内不重复计数", () => {
    // 固定时钟：否则快机器上两次 record 落在同一毫秒，lastAt 打平后顺序不稳定
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const p = useTaskProfileStore();
    p.record({ goal: "做一个数据大屏", domain: "data", uiType: "dashboard" });
    p.record({ goal: "做一个数据大屏", domain: "data", uiType: "dashboard" });
    p.record({ goal: "做一个数据大屏", domain: "data", uiType: "dashboard" });
    expect(p.domains.length).toBe(1);
    expect(p.domains[0].count).toBe(1);

    // 明确让 game 的 lastAt 晚于 data，排序才可复现
    vi.advanceTimersByTime(5_000);
    p.record({ goal: "写个贪吃蛇小游戏", domain: "game" });
    expect(p.topDomains(3).map((d) => d.domain)).toEqual(["game", "data"]);

    // 域不明 = 不猜、不统计
    p.record({ goal: "讲个笑话", domain: "" });
    expect(p.domains.length).toBe(2);
    expect(p.summary).toContain("小游戏");
  });

  it("真实缺口按实体累计，可单条忽略", () => {
    const p = useTaskProfileStore();
    p.recordGap("ffmpeg", "missing_command");
    p.recordGap("ffmpeg", "missing_command");
    p.recordGap("openpyxl", "missing_python_module");
    expect(p.activeGaps[0]).toMatchObject({ entity: "ffmpeg", count: 2 });
    p.dismissGap("ffmpeg");
    expect(p.activeGaps.map((g) => g.entity)).toEqual(["openpyxl"]);
  });
});

describe("upgradeCenter（能力升级中心）", () => {
  it("自动巡检：有画像才跑，且 24h 内不重复请求", async () => {
    const profile = useTaskProfileStore();
    const up = useUpgradeCenterStore();
    checkInstalledUpdates.mockResolvedValue([]);

    // 没有画像 → 自动巡检不发请求
    await up.autoCheck();
    expect(checkInstalledUpdates).not.toHaveBeenCalled();

    profile.record({ goal: "数据看板", domain: "data" });
    await up.autoCheck();
    expect(checkInstalledUpdates).toHaveBeenCalledTimes(1);
    expect(checkInstalledUpdates).toHaveBeenCalledWith(["data"]);

    // 24h 节流
    await up.autoCheck();
    expect(checkInstalledUpdates).toHaveBeenCalledTimes(1);

    // 手动检查强制全量
    await up.manualCheck();
    expect(checkInstalledUpdates).toHaveBeenCalledTimes(2);
    expect(checkInstalledUpdates).toHaveBeenLastCalledWith([]);
  });

  it("忽略只对同一版本生效；上游新版本重新提示", async () => {
    const up = useUpgradeCenterStore();
    checkInstalledUpdates.mockResolvedValueOnce([cand()]);
    await up.check(["data"], true);
    expect(up.count).toBe(1);

    up.ignore(up.candidates[0]);
    expect(up.count).toBe(0);
    expect(candidateKey(up.candidates[0])).toBe("skill:skill-a");
    expect(candidateSignature(up.candidates[0])).toBe("v:1.1.0");

    // 同一版本再巡检：仍被忽略
    checkInstalledUpdates.mockResolvedValueOnce([cand()]);
    await up.check(["data"], true);
    expect(up.count).toBe(0);

    // 新版本：签名变化 → 重新出现
    checkInstalledUpdates.mockResolvedValueOnce([
      cand({ latestVersion: "1.2.0", reason: "上游发布新版本 1.2.0" }),
    ]);
    await up.check(["data"], true);
    expect(up.count).toBe(1);
  });

  it("升级成功后移除候选并刷新对应库", async () => {
    const up = useUpgradeCenterStore();
    checkInstalledUpdates.mockResolvedValueOnce([cand({ kind: "plugin", id: "gh-1" })]);
    await up.check(["data"], true);
    upgradeInstalled.mockResolvedValue({
      kind: "plugin",
      id: "gh-1",
      name: "插件 1",
      version: "1.2.0",
    });

    const ok = await up.upgrade(up.candidates[0]);
    expect(ok).toBe(true);
    expect(up.candidates).toHaveLength(0);
    expect(upgradeInstalled).toHaveBeenCalledWith("plugin", "gh-1");
    expect(fetchPlugins).toHaveBeenCalledTimes(1);
  });

  it("离线 / 后端失败静默：不抛错、不弹红字", async () => {
    const up = useUpgradeCenterStore();
    checkInstalledUpdates.mockRejectedValue(new Error("offline"));
    await expect(up.check(["data"], true)).resolves.toBeUndefined();
    expect(up.error).toContain("offline");
    expect(toastPush).not.toHaveBeenCalled();
  });
});
