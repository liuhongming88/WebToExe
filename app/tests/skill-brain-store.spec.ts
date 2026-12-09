// @vitest-environment jsdom
// V9.6 技能大脑 store：三仓库合并/打分/知识预载/市场 surface/fast 模式的端到端行为。
//
// 用 mock IPC 驱动 useSkillBrainStore().autoSearch()，验证「自动执行，失败/高危才请示」的接线：
//   repo2 子技能命中 → preload 进 skills.contents + knowledgeIds → promptBlock() 非空（不改 current）；
//   repo3 市场命中 → 只设 marketCandidate + toast（绝不自动安装）；
//   fast=true → 不调 repo3（零网络零延迟）；低于阈值 → 不自动接管。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const mocks = vi.hoisted(() => ({
  getSkills: vi.fn(),
  readSkill: vi.fn(),
  skillBrainCatalog: vi.fn(),
  dshMarketSearch: vi.fn(),
}));

vi.mock("../src/api/invoke", () => ({
  api: {
    getSkills: mocks.getSkills,
    readSkill: mocks.readSkill,
    skillBrainCatalog: mocks.skillBrainCatalog,
    dshMarketSearch: mocks.dshMarketSearch,
  },
  errMsg: (e: unknown) => String(e),
}));

import { useSkillBrainStore } from "../src/stores/skillBrain";
import { useSkillsStore } from "../src/stores/skills";
import { useToastStore } from "../src/stores/toast";

const builtin = (name: string, title: string, description = "") => ({
  name, title, description, bytes: 100, language: "cpp", version: "", packaged: false,
  role: "", workflow: "", successMetrics: "", invocation: "both",
});

beforeEach(() => {
  setActivePinia(createPinia());
  mocks.getSkills.mockReset();
  mocks.readSkill.mockReset();
  mocks.skillBrainCatalog.mockReset();
  mocks.dshMarketSearch.mockReset();
  localStorage.clear();
});

describe("技能大脑 store：三仓库自动搜索", () => {
  it("repo2 子技能命中 → preload 知识 + knowledgeIds，promptBlock 非空，不改 current", async () => {
    // repo1 内置：低分（控制台程序，与 Godot 需求无关）
    mocks.getSkills.mockResolvedValue([builtin("cpp_console", "C++ 控制台程序")]);
    // repo2 子技能：godot 2D 移动（高分）
    mocks.skillBrainCatalog.mockResolvedValue([
      { id: "godot-2d-movement", repo: "gamedev", title: "godot-2d-movement", description: "Godot CharacterBody2D 2D 移动 平台跳跃 物理 斜坡" },
      { id: "unity-3d", repo: "gamedev", title: "unity-3d", description: "Unity 3D 动画 角色" },
    ]);
    // repo3 市场：不相关（无英文关键词匹配）
    mocks.dshMarketSearch.mockResolvedValue([]);
    mocks.readSkill.mockImplementation((id: string) => Promise.resolve(id === "godot-2d-movement" ? "# Godot 2D 移动知识\n" : ""));

    const brain = useSkillBrainStore();
    const skills = useSkillsStore();
    const winner = await brain.autoSearch("Godot 2D 角色移动与平台跳跃", { fast: false });

    expect(winner?.source).toBe("sub");
    expect(winner?.id).toBe("godot-2d-movement");
    expect(winner && winner.score).toBeGreaterThanOrEqual(40);
    // 知识已 preload 进 contents + 记 knowledgeIds，promptBlock 非空
    expect(skills.contents["godot-2d-movement"]).toContain("Godot 2D 移动知识");
    expect(brain.knowledgeIds).toEqual(["godot-2d-movement"]);
    expect(brain.promptBlock()).toContain("Godot 2D 移动知识");
    // 不改当前技能
    expect(skills.current).not.toBe("godot-2d-movement");
    // repo3 未命中 → 不 surface
    expect(brain.marketCandidate).toBeNull();
  });

  it("repo3 市场命中 → 只设 marketCandidate + toast，knowledgeIds 为空（绝不自动安装）", async () => {
    mocks.getSkills.mockResolvedValue([builtin("cpp_console", "C++ 控制台程序")]);
    // repo2 子技能：不相关
    mocks.skillBrainCatalog.mockResolvedValue([
      { id: "godot-2d-movement", repo: "gamedev", title: "godot-2d-movement", description: "Godot 2D 移动" },
    ]);
    // repo3 市场：PDF 提取工具（高分）
    mocks.dshMarketSearch.mockResolvedValue([
      { name: "pdf-tool", title: "PDF 提取工具", description: "解析 PDF 提取文字表格", author: "a", category: "doc",
        keywords: ["pdf"], labels: [], sourceType: "npm", latestVersion: "1.0.0", latestPublishTs: 0,
        repositoryUrl: "", stars: 0, downloads: 0, rank: 1 },
    ]);
    mocks.readSkill.mockResolvedValue("");

    const brain = useSkillBrainStore();
    const toast = useToastStore();
    const winner = await brain.autoSearch("解析 PDF 提取文字", { fast: false });

    expect(winner?.source).toBe("market");
    expect(winner?.pluginName).toBe("pdf-tool");
    expect(brain.marketCandidate?.pluginName).toBe("pdf-tool");
    expect(brain.knowledgeIds).toEqual([]);
    // repo3 命中 → prompt 注入「精确插件名」提示（让模型 load_tool dsh_market_search 确认，绝不自动装）
    expect(brain.promptBlock()).toContain("pdf-tool");
    expect(brain.promptBlock()).toContain("绝不自动安装");
    // 只 surface（toast 提示），绝不自动安装
    expect(toast.items.length).toBeGreaterThan(0);
    expect(toast.items[toast.items.length - 1].text).toContain("pdf-tool");
  });

  it("fast=true 只扫本机，不调 repo3（零网络）", async () => {
    mocks.getSkills.mockResolvedValue([builtin("cpp_console", "C++ 控制台程序")]);
    mocks.skillBrainCatalog.mockResolvedValue([
      { id: "godot-2d-movement", repo: "gamedev", title: "godot-2d-movement", description: "Godot 2D 移动" },
    ]);
    mocks.dshMarketSearch.mockResolvedValue([]);

    const brain = useSkillBrainStore();
    await brain.autoSearch("Godot 2D 角色移动", { fast: true });

    expect(mocks.dshMarketSearch).not.toHaveBeenCalled();
  });

  it("低于阈值不自动接管（保守）", async () => {
    mocks.getSkills.mockResolvedValue([builtin("cpp_console", "C++ 控制台程序")]);
    // 子技能与需求毫无关联 → 低分
    mocks.skillBrainCatalog.mockResolvedValue([
      { id: "unity-3d", repo: "gamedev", title: "unity-3d", description: "Unity 3D 动画" },
    ]);
    mocks.dshMarketSearch.mockResolvedValue([]);

    const brain = useSkillBrainStore();
    const winner = await brain.autoSearch("帮我统计文本字数", { fast: false });

    expect(winner).toBeNull();
    expect(brain.knowledgeIds).toEqual([]);
    expect(brain.marketCandidate).toBeNull();
  });

  it("空需求重置并返回 null", async () => {
    const brain = useSkillBrainStore();
    expect(await brain.autoSearch("  ")).toBeNull();
    expect(brain.knowledgeIds).toEqual([]);
    expect(brain.winner).toBeNull();
  });
});
