// @vitest-environment jsdom
// Skill 天梯热榜 · 三源聚合（GitHub + Gitee + SkillsMP 按 Star 降序）
//
// 定稿（刘总）：热榜 = 三源技能仓库按 Star 合并排名；本机内置榜仅三源全挂时兜底。
// - search_skill_repos：GitHub + Gitee 双源并行合并（按 star 降序）
// - search_skillsmp：SkillsMP 市场（skillsmp.com/api/v1/skills/search，按 star 降序）
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const readBuiltinSkillRank = vi.fn();
const searchSkillRepos = vi.fn();
const searchSkillsMp = vi.fn();

vi.mock("../src/api/invoke", () => ({
  api: {
    readBuiltinSkillRank: () => readBuiltinSkillRank(),
    searchSkillRepos: (...a: unknown[]) => searchSkillRepos(...a),
    searchSkillsMp: (...a: unknown[]) => searchSkillsMp(...a),
    confirmScavengeSkill: vi.fn(),
    installSkillFromGitee: vi.fn(),
  },
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

import { useSkillRankStore, BUILTIN_HINT, HOTLIST_SIZE } from "../src/stores/skillRank";
import { BUILTIN_RANK } from "../src/data/skillRankBuiltin";

/** 随包内置兜底榜单文件（与 Rust include_str! 同一份） */
const BUILTIN_FILE = JSON.parse(
  readFileSync(resolve(process.cwd(), "src-tauri/resources/skill-rank.json"), "utf8"),
) as { skills: unknown[]; updatedAt?: string };

/** 构造一条 SkillRepo */
function repo(o: {
  source: string;
  owner: string;
  repo: string;
  name: string;
  stars: number;
  description?: string;
}) {
  return {
    source: o.source,
    owner: o.owner,
    repo: o.repo,
    name: o.name,
    description: o.description ?? "",
    stars: o.stars,
    updatedAt: "",
    htmlUrl: "",
    defaultBranch: "",
  };
}

/** 构造一页 SkillRepoPage */
function page(items: unknown[]) {
  return { items, page: 1, perPage: HOTLIST_SIZE, hasMore: false, total: items.length };
}

beforeEach(() => {
  setActivePinia(createPinia());
  readBuiltinSkillRank.mockReset();
  searchSkillRepos.mockReset();
  searchSkillsMp.mockReset();
  readBuiltinSkillRank.mockResolvedValue({
    ok: true,
    text: JSON.stringify(BUILTIN_FILE),
    error: null,
  });
});

describe("skillRank store（三源聚合热榜）", () => {
  it("三源按 Star 降序聚合：rank 连续、source 保留、不落内置", async () => {
    searchSkillRepos.mockResolvedValue(
      page([
        repo({ source: "gitee", owner: "g1", repo: "r1", name: "gitee-skill", stars: 100 }),
        repo({ source: "github", owner: "gh1", repo: "r2", name: "gh-skill", stars: 500 }),
      ]),
    );
    searchSkillsMp.mockResolvedValue(
      page([repo({ source: "skillsmp", owner: "mp1", repo: "r3", name: "mp-skill", stars: 900 })]),
    );

    const store = useSkillRankStore();
    await store.load();

    expect(store.items.map((s) => s.stars)).toEqual([900, 500, 100]);
    expect(store.items[0].source).toBe("skillsmp");
    expect(store.items.every((s, i) => s.rank === i + 1)).toBe(true);
    expect(store.usingBuiltin).toBe(false);
    expect(store.notice).toBe("");
    expect(store.sourceNote).toContain("GitHub");
    // SkillsMP 多词并行（默认 2 个检索词）
    expect(searchSkillsMp).toHaveBeenCalledTimes(2);
  });

  it("跨源去重：同 owner/repo/name 只保留一条", async () => {
    searchSkillRepos.mockResolvedValue(
      page([
        repo({ source: "gitee", owner: "x", repo: "y", name: "same", stars: 10 }),
        repo({ source: "github", owner: "x", repo: "y", name: "same", stars: 10 }),
      ]),
    );
    searchSkillsMp.mockResolvedValue(page([]));

    const store = useSkillRankStore();
    await store.load();

    expect(store.items.length).toBe(1);
    expect(store.items[0].name).toBe("same");
  });

  it("SkillsMP 单源失败：仍用 GitHub/Gitee 结果，不落内置", async () => {
    searchSkillRepos.mockResolvedValue(
      page([repo({ source: "github", owner: "gh", repo: "r", name: "only-gh", stars: 50 })]),
    );
    searchSkillsMp.mockRejectedValue(new Error("429 quota"));

    const store = useSkillRankStore();
    await store.load();

    expect(store.items.length).toBe(1);
    expect(store.usingBuiltin).toBe(false);
    expect(store.items[0].name).toBe("only-gh");
  });

  it("三源全挂：回落本机内置兜底榜，给出明确提示、无红字", async () => {
    searchSkillRepos.mockRejectedValue(new Error("github/gitee offline"));
    searchSkillsMp.mockRejectedValue(new Error("skillsmp offline"));

    const store = useSkillRankStore();
    await store.load();

    expect(store.items.length).toBe(BUILTIN_FILE.skills.length);
    expect(store.usingBuiltin).toBe(true);
    expect(store.notice).toBe(BUILTIN_HINT);
    expect(store.error).toBe("");
  });

  it("内置兜底榜文件合法：20 条、rank 连续、全部标 builtin、star 为 0", () => {
    const skills = BUILTIN_FILE.skills as { rank: number; source: string; stars: number }[];
    expect(skills.length).toBe(20);
    expect(skills.every((s, i) => s.rank === i + 1)).toBe(true);
    expect(skills.every((s) => s.source === "builtin")).toBe(true);
    expect(skills.every((s) => s.stars === 0)).toBe(true);
    // TS 常量兜底与 resources 文件条数一致
    expect(BUILTIN_RANK.length).toBe(skills.length);
  });

  it("内置兜底条目：isInstalled 恒为 true，install 直接拒绝且提示已内置", async () => {
    searchSkillRepos.mockRejectedValue(new Error("offline"));
    searchSkillsMp.mockRejectedValue(new Error("offline"));

    const store = useSkillRankStore();
    await store.load();

    const builtin = store.items[0];
    expect(store.isInstalled(builtin)).toBe(true);
    const r = await store.install(builtin);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("内置");
  });
});

// 🌐 译中文：榜单结果必须本地持久化（否则每次重启重烧免费池额度），
// 且免费池不可用时绝不谎报「已翻译」；并行任务也要有同一套翻译入口。
describe("译中文（技能榜单 + 并行任务）", () => {
  const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");

  it("技能榜单：翻译缓存落 localStorage，失败提示真实原因", () => {
    const src = read("src/components/skills/SkillRankPanel.vue");
    expect(src).toContain('TRANS_CACHE_KEY = "wte.skillRankZh.v2"');
    expect(src).toContain("saveTransCache()");
    expect(src).toContain("翻译未生效");
    expect(src).not.toContain("可能已全部中文");
  });

  // 回归锁：缓存键必须带技能名。实测 bug——键只用「来源:owner/repo」时，
  // SkillsMP 同一仓库下的多个技能共用一条中文缓存，整页渲染成 7 张重复卡。
  it("翻译缓存键必须含 name，否则同仓库多技能会显示成一排重复卡", () => {
    const src = read("src/components/skills/SkillRankPanel.vue");
    expect(src).toContain("${s.owner}/${s.repo}:${s.name.trim().toLowerCase()}");
  });

  it("并行任务：交付摘要与统一汇总都有译中文入口，失败保持原文", () => {
    const src = read("src/components/hub/TeamPanel.vue");
    expect(src).toContain("translateTaskOutput");
    expect(src).toContain("translateCollabSummary");
    expect(src).toContain("api.skillTranslate");
    expect(src).toContain("免费池额度不足或模型不可用");
  });
});
