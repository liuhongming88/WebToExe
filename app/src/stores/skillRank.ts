// Skill 天梯热榜（V8.0 · 扩展中心第六大 Tab）
//
// 定义（刘总定稿）：热榜 = 三源技能仓库按 Star 聚合排名——
//   ① GitHub 技能仓库（搜索 API，按 stars 降序）
//   ② Gitee 技能仓库（搜索 API，按 stars 降序）
//   ③ SkillsMP 社区市场（skillsmp.com/api/v1/skills/search，400 万+ SKILL.md，按 stars）
// 三源结果合并去重后按 Star 降序，取前 50 = 天梯热榜。
// 本机 resources/skill-rank.json 仅在「三源全挂」时作离线兜底，不再作为主榜。
//
// 与「发现新技能」的区别：发现是按关键词双源搜索；天梯是固定三源聚合热榜。
import { defineStore } from "pinia";
import { api, errMsg } from "../api/invoke";
import { BUILTIN_RANK } from "../data/skillRankBuiltin";
import { usePluginStore } from "./pluginStore";
import { useSkillsStore } from "./skills";

/** 天梯榜单条目（三源仓储 + 内置兜底） */
export interface RankSkill {
  /** 排名（1 = No.1） */
  rank: number;
  /** 技能名（展示用） */
  name: string;
  /** 作者 / owner */
  author: string;
  /** 仓库 owner */
  owner: string;
  /** 仓库 repo */
  repo: string;
  /**
   * 来源：
   * - gitee：技能包 → skills/（Gitee 仓库安装）
   * - github：技能仓库 → plugins/（GitHub 仓库安装）
   * - skillsmp：SkillsMP 社区市场条目（底层同样落到 GitHub 仓库安装）
   * - builtin：三源全挂时的本机离线兜底
   */
  source: "gitee" | "github" | "skillsmp" | "builtin";
  /** 内置条目的类别（source=builtin 时有效） */
  kind?: "skill" | "plugin";
  /** Star 数（三源统一口径，按此排序） */
  stars: number;
  /** 下载量（可为 0） */
  downloads?: number;
  /** 一句话描述 */
  desc: string;
  /** 可选图标 emoji */
  icon?: string;
}

/** 三源搜索结果的统一映射输入（SkillRepo 的结构化子集） */
type RepoLike = {
  source?: string;
  owner?: string;
  repo?: string;
  name?: string;
  stars?: number;
  description?: string;
};

/** 热榜容量（三源合并后取前 N） */
export const HOTLIST_SIZE = 50;
/** SkillsMP 检索词（多词并行，覆盖市场高星 SKILL） */
const SKILLSMP_QUERIES = ["agent", "skill"] as const;

/** 内置兜底提示（仅三源全挂时展示） */
export const BUILTIN_HINT = "三源均未取到数据，暂展示本机内置兜底榜，点击【刷新】重试";

/** skill-rank.json 顶层结构（仅离线兜底用） */
interface SkillRankFile {
  updatedAt?: string;
  sourceNote?: string;
  skills: RankSkill[];
}

/**
 * 解析并规范化 skill-rank.json 文本（仅离线兜底校验）。
 * 返回 null = 格式不合法（skills 缺失/为空/JSON 坏）。
 */
function parseRankSkills(text: string): { items: RankSkill[]; updatedAt: string } | null {
  let parsed: SkillRankFile;
  try {
    parsed = JSON.parse(text) as SkillRankFile;
  } catch {
    return null;
  }
  if (!Array.isArray(parsed.skills) || !parsed.skills.length) return null;
  const items = parsed.skills
    .map((s, i): RankSkill => ({
      rank: Number.isFinite(s.rank) ? s.rank : i + 1,
      name: String(s.name ?? s.repo ?? `技能${i + 1}`),
      author: String(s.author ?? s.owner ?? "官方"),
      owner: String(s.owner ?? ""),
      repo: String(s.repo ?? ""),
      source: "builtin",
      kind: s.kind === "plugin" ? "plugin" : s.kind === "skill" ? "skill" : undefined,
      stars: Number.isFinite(s.stars) ? s.stars : 0,
      downloads: Number.isFinite(s.downloads) ? s.downloads : 0,
      desc: String(s.desc ?? ""),
      icon: s.icon || "",
    }))
    .sort((a, b) => a.rank - b.rank);
  return { items, updatedAt: parsed.updatedAt ?? "" };
}

export const useSkillRankStore = defineStore("skillRank", {
  state: () => ({
    /** 榜单条目（按 rank 升序） */
    items: [] as RankSkill[],
    /** 是否正在拉取 */
    loading: false,
    /** 致命错误（仅异常兜底时非空） */
    error: "",
    /** 温和提示（仅离线兜底时展示） */
    notice: "",
    /** 榜单更新时间（未取到为空） */
    updatedAt: "",
    /** 实际生效的数据源标签 */
    sourceNote: "",
    /** 当前展示的是否为本机离线兜底榜 */
    usingBuiltin: false,
    /** 正在安装的条目（防连点，用 `${source}:${owner}/${repo}`） */
    installingKey: "",
  }),
  getters: {
    /** 榜单就绪（有内容即就绪） */
    ready: (s) => s.items.length > 0,
    /** 是否为致命失败（空且无 loading 且有 error） */
    failed: (s) => !s.loading && s.items.length === 0 && !!s.error,
  },
  actions: {
    /** 已安装判定：Gitee → skills/；GitHub / SkillsMP → plugins/（与 SkillDiscoverModal 同规则） */
    isInstalled(s: RankSkill): boolean {
      if (s.source === "builtin") return true;
      const repo = s.repo.toLowerCase();
      if (s.source === "github" || s.source === "skillsmp") {
        return usePluginStore().plugins.some(
          (p) =>
            (p.id || "").toLowerCase().includes(repo) ||
            (p.name || "").toLowerCase().includes(repo),
        );
      }
      return useSkillsStore().list.some((x) => x.name === s.repo || x.title === s.name);
    },

    /**
     * 用随包内置榜单填充（仅三源全挂时的离线兜底）：
     * 优先读 resources/skill-rank.json（Rust 内嵌），读不到再退回编译期 TS 常量。
     */
    async applyBuiltin(): Promise<void> {
      try {
        const r = await api.readBuiltinSkillRank();
        const parsed = r.ok ? parseRankSkills(r.text) : null;
        if (parsed) {
          this.items = parsed.items;
          this.usingBuiltin = true;
          this.sourceNote = "本机内置兜底榜（离线）";
          this.updatedAt = parsed.updatedAt;
          return;
        }
      } catch {
        // 命令不可用（老版本内核 / 单测环境）→ 走 TS 常量兜底
      }
      this.items = BUILTIN_RANK.map((s) => ({ ...s }));
      this.usingBuiltin = true;
      this.sourceNote = "本机内置兜底榜（离线）";
      this.updatedAt = "";
    },

    /**
     * 加载天梯热榜（三源聚合）：
     * ① GitHub + Gitee：search_skill_repos 内部已双源并行合并、按 star 降序；
     * ② SkillsMP：多词并行检索市场高星 SKILL（skillsmp 接口按 star 降序）；
     * ③ 三源合并去重 → 按 Star 降序 → 取前 50；
     * ④ 三源全挂时才回落本机内置兜底榜（明确提示，不假装在同步）。
     */
    async load(): Promise<void> {
      if (this.loading) return;
      this.loading = true;
      this.error = "";
      try {
        const fail: string[] = [];
        const results = await Promise.all([
          api
            .searchSkillRepos("skill", 1, HOTLIST_SIZE)
            .catch((e) => {
              fail.push(`GitHub/Gitee：${errMsg(e)}`);
              return null;
            }),
          ...SKILLSMP_QUERIES.map((q) =>
            api.searchSkillsMp(q, 1, HOTLIST_SIZE).catch((e) => {
              fail.push(`SkillsMP(${q})：${errMsg(e)}`);
              return null;
            }),
          ),
        ]);
        const repoPage = results[0];
        const mpPages = results.slice(1);

        const toRank = (r: RepoLike): RankSkill => ({
          rank: 0,
          name: r.name || r.repo || "技能",
          author: r.owner || "",
          owner: r.owner || "",
          repo: r.repo || "",
          source: r.source === "gitee" ? "gitee" : r.source === "skillsmp" ? "skillsmp" : "github",
          stars: Number(r.stars) || 0,
          downloads: 0,
          desc: r.description || "",
          icon: "",
        });

        const all: RankSkill[] = [];
        if (repoPage) all.push(...repoPage.items.map(toRank));
        for (const p of mpPages) if (p) all.push(...p.items.map(toRank));

        // 去重：按「仓库 + 技能名 + 描述」规范化后比对。
        // 归一化很关键——三源返回的同类条目常带不可见差异（尾随空格、大小写、
        // `.md` / `-` / `_` 等标点、零宽字符），只做 toLowerCase 会漏掉，
        // 实测出现过同一仓库同一技能连排 7 张「discord-clawd」重复卡。
        const seen = new Set<string>();
        const merged: RankSkill[] = [];
        const norm = (v: string) =>
          (v || "").toLowerCase().replace(/[\s\u200b-\u200f\ufeff._\-/]/g, "");
        for (const s of all) {
          const key = `${norm(s.owner)}/${norm(s.repo)}/${norm(s.name)}|${norm(s.desc)}`;
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(s);
        }
        merged.sort((a, b) => b.stars - a.stars || a.name.localeCompare(b.name));

        if (merged.length) {
          this.items = merged.slice(0, HOTLIST_SIZE).map((s, i) => ({ ...s, rank: i + 1 }));
          this.usingBuiltin = false;
          this.sourceNote = "GitHub · Gitee · SkillsMP（按 Star 聚合）";
          this.updatedAt = new Date().toISOString();
          this.notice = "";
          this.error = "";
          return;
        }

        // 三源全挂 → 离线兜底
        await this.applyBuiltin();
        this.notice = BUILTIN_HINT;
        if (fail.length) this.error = "";
      } catch (e) {
        await this.applyBuiltin();
        this.error = errMsg(e);
      } finally {
        this.loading = false;
      }
    },

    /**
     * 一键吞噬/安装：按来源分流（与 SkillDiscoverModal.installRepo 同语义）。
     * Gitee → 技能包（skills/）；GitHub / SkillsMP → GitHub 仓库（plugins/，安全扫描+热重载）。
     * 内置条目随包分发，无远程仓库可装。
     */
    async install(s: RankSkill): Promise<{ ok: boolean; error?: string }> {
      if (s.source === "builtin") {
        return { ok: false, error: "该技能/插件已随安装包内置，无需安装" };
      }
      if (this.installingKey) return { ok: false, error: "已有安装进行中" };
      const key = `${s.source}:${s.owner}/${s.repo}`;
      this.installingKey = key;
      try {
        if (s.source === "github" || s.source === "skillsmp") {
          const repoUrl = `https://github.com/${s.owner}/${s.repo}`;
          await api.confirmScavengeSkill(repoUrl, s.name || s.repo);
          await usePluginStore().fetchPlugins();
          return { ok: true };
        }
        await api.installSkillFromGitee(s.owner, s.repo);
        await useSkillsStore().refresh();
        return { ok: true };
      } catch (e) {
        return { ok: false, error: errMsg(e) };
      } finally {
        this.installingKey = "";
      }
    },
  },
});
