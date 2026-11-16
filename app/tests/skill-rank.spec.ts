// @vitest-environment jsdom
// Skill 天梯热榜 · 三层数据源：内置榜单兜底 / 官方源覆盖 / 全失败不报错
//
// 背景（线上事故）：官方 skill-rank.json 从未上线，GitHub 直连不通，
// Gitee 搜索 API 恒返回 []，导致面板必然红字「天梯拉取失败」。
// 修复后：打开即有内置榜单，官方源只做覆盖，任何失败都不再标红。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const fetchRawText = vi.fn();
const searchSkillRepos = vi.fn();

vi.mock("../src/api/invoke", () => ({
  api: {
    fetchRawText: (...a: unknown[]) => fetchRawText(...a),
    searchSkillRepos: (...a: unknown[]) => searchSkillRepos(...a),
  },
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

import { useSkillRankStore, SKILL_RANK_SOURCES } from "../src/stores/skillRank";
import { BUILTIN_RANK } from "../src/data/skillRankBuiltin";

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
  fetchRawText.mockReset();
  searchSkillRepos.mockReset();
});

describe("skillRank store", () => {
  it("内置榜单结构完整：15 条、rank 连续、全部标 builtin", () => {
    expect(BUILTIN_RANK.length).toBe(15);
    expect(BUILTIN_RANK.every((s, i) => s.rank === i + 1)).toBe(true);
    expect(BUILTIN_RANK.every((s) => s.source === "builtin")).toBe(true);
    // 内置条目拿不到 star/下载量，一律为 0（不允许编造数据）
    expect(BUILTIN_RANK.every((s) => s.stars === 0)).toBe(true);
  });

  it("官方源全部失败：回落内置榜单，不产生 error（不再红字报错）", async () => {
    fetchRawText.mockResolvedValue({ ok: false, text: "", error: "目标返回 HTTP 404" });
    searchSkillRepos.mockResolvedValue({ items: [], page: 1, perPage: 20, hasMore: false, total: 0 });

    const store = useSkillRankStore();
    await store.load();

    expect(store.error).toBe("");
    expect(store.notice).toContain("内置榜单");
    expect(store.items.length).toBe(BUILTIN_RANK.length);
    expect(store.usingBuiltin).toBe(true);
    // 三个候选源都试过了
    expect(fetchRawText).toHaveBeenCalledTimes(SKILL_RANK_SOURCES.length);
  });

  it("官方源可用：覆盖内置榜单并标注来源", async () => {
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

  it("官方源返回空 skills：视为失败，继续用内置榜单", async () => {
    fetchRawText.mockResolvedValue({ ok: true, text: '{"skills":[]}', error: null });
    searchSkillRepos.mockResolvedValue({ items: [], page: 1, perPage: 20, hasMore: false, total: 0 });

    const store = useSkillRankStore();
    await store.load();

    expect(store.items.length).toBe(BUILTIN_RANK.length);
    expect(store.error).toBe("");
    expect(store.notice).not.toBe("");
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
