// @vitest-environment jsdom
// Skill 天梯热榜 · 三层数据源：内置榜单兜底 / 云端静默覆盖 / 全失败不报错
//
// 背景（线上事故）：官方 skill-rank.json 从未上线，GitHub 直连不通，
// Gitee 搜索 API 恒返回 []，导致面板必然红字「天梯拉取失败」。
// 修复后（刘总定稿）：本地兜底 resources/skill-rank.json → 云端静默覆盖 →
// 失败静默用内置数据，只留一行极小黄字「当前展示为内置数据，网络恢复后将自动同步」。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const readBuiltinSkillRank = vi.fn();
const fetchRawText = vi.fn();
const searchSkillRepos = vi.fn();

vi.mock("../src/api/invoke", () => ({
  api: {
    readBuiltinSkillRank: () => readBuiltinSkillRank(),
    fetchRawText: (...a: unknown[]) => fetchRawText(...a),
    searchSkillRepos: (...a: unknown[]) => searchSkillRepos(...a),
  },
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

import { useSkillRankStore, SKILL_RANK_SOURCES, BUILTIN_HINT } from "../src/stores/skillRank";
import { BUILTIN_RANK } from "../src/data/skillRankBuiltin";

/** 随包内置榜单文件（与 Rust include_str! 同一份） */
const BUILTIN_FILE = JSON.parse(
  readFileSync(resolve(process.cwd(), "src-tauri/resources/skill-rank.json"), "utf8"),
) as { skills: unknown[]; updatedAt?: string };

/** 官方源返回的合法 JSON（模拟云端下发 1 条社区技能） */
const REMOTE_JSON = JSON.stringify({
  updatedAt: "2026-11-16T00:00:00Z",
  skills: [
    {
      rank: 1,
      name: "社区榜技能",
      author: "someone",
      owner: "someone",
      repo: "awesome-skill",
      source: "gitee",
      stars: 128,
      desc: "来自官方源",
    },
  ],
});

beforeEach(() => {
  setActivePinia(createPinia());
  readBuiltinSkillRank.mockReset();
  fetchRawText.mockReset();
  searchSkillRepos.mockReset();
  readBuiltinSkillRank.mockResolvedValue({
    ok: true,
    text: JSON.stringify(BUILTIN_FILE),
    error: null,
  });
});

describe("skillRank store", () => {
  it("随包内置榜单文件合法：15 条、rank 连续、全部标 builtin", () => {
    const skills = BUILTIN_FILE.skills as { rank: number; source: string; stars: number }[];
    expect(skills.length).toBe(15);
    expect(skills.every((s, i) => s.rank === i + 1)).toBe(true);
    expect(skills.every((s) => s.source === "builtin")).toBe(true);
    // 内置条目拿不到 star/下载量，一律为 0（不允许编造数据）
    expect(skills.every((s) => s.stars === 0)).toBe(true);
  });

  it("TS 常量兜底与 resources 文件条数一致（两份数据不许对不上）", () => {
    expect(BUILTIN_RANK.length).toBe((BUILTIN_FILE.skills as unknown[]).length);
  });

  it("官方源全部失败：静默回落内置榜单，只有黄字提示、没有 error", async () => {
    fetchRawText.mockResolvedValue({ ok: false, text: "", error: "目标返回 HTTP 404" });
    searchSkillRepos.mockResolvedValue({ items: [], page: 1, perPage: 20, hasMore: false, total: 0 });

    const store = useSkillRankStore();
    await store.load();

    expect(store.error).toBe("");
    expect(store.notice).toBe(BUILTIN_HINT);
    expect(store.items.length).toBe(BUILTIN_FILE.skills.length);
    expect(store.usingBuiltin).toBe(true);
    expect(store.sourceNote).toContain("内置");
    // 三个候选源都试过了
    expect(fetchRawText).toHaveBeenCalledTimes(SKILL_RANK_SOURCES.length);
  });

  it("云端可用：静默覆盖内置榜单，黄字消失", async () => {
    fetchRawText.mockResolvedValue({ ok: true, text: REMOTE_JSON, error: null });

    const store = useSkillRankStore();
    await store.load();

    expect(store.items.length).toBe(1);
    expect(store.items[0].name).toBe("社区榜技能");
    expect(store.items[0].stars).toBe(128);
    expect(store.usingBuiltin).toBe(false);
    expect(store.error).toBe("");
    expect(store.notice).toBe("");
    expect(store.sourceNote).toContain("官方源");
    // 主源成功即停，不打备源
    expect(fetchRawText).toHaveBeenCalledTimes(1);
  });

  it("云端返回空 skills：格式校验不通过，仍用内置榜单", async () => {
    fetchRawText.mockResolvedValue({ ok: true, text: '{"skills":[]}', error: null });
    searchSkillRepos.mockResolvedValue({ items: [], page: 1, perPage: 20, hasMore: false, total: 0 });

    const store = useSkillRankStore();
    await store.load();

    expect(store.items.length).toBe(BUILTIN_FILE.skills.length);
    expect(store.error).toBe("");
    expect(store.notice).toBe(BUILTIN_HINT);
  });

  it("Rust 命令不可用（老内核/异常）时退回 TS 常量，面板依然有内容", async () => {
    readBuiltinSkillRank.mockRejectedValue(new Error("command not found"));
    fetchRawText.mockRejectedValue(new Error("offline"));
    searchSkillRepos.mockRejectedValue(new Error("offline"));

    const store = useSkillRankStore();
    await store.load();

    expect(store.items.length).toBe(BUILTIN_RANK.length);
    expect(store.error).toBe("");
    expect(store.notice).toBe(BUILTIN_HINT);
  });

  it("内置条目：isInstalled 恒为 true，install 直接拒绝且提示已内置", async () => {
    fetchRawText.mockResolvedValue({ ok: false, text: "", error: "boom" });
    searchSkillRepos.mockRejectedValue(new Error("offline"));

    const store = useSkillRankStore();
    await store.load();

    const builtin = store.items[0];
    expect(store.isInstalled(builtin)).toBe(true);
    const r = await store.install(builtin);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("内置");
  });
});
