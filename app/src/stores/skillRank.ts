// Skill 天梯热榜（V8.0 · 扩展中心第六大 Tab）
//
// 与「发现新技能」的本质区别：
//   发现新技能 = 按用户即时需求去 Gitee/GitHub 搜索仓库（慢、有频控、结果不定）；
//   天梯热榜   = 官方（刘总）每天维护的 Top 50 必装技能，按下载量/Star 排序，
//                前端直接拉取 skill-rank.json 渲染，**不实时爬 GitHub API**。
//
// 数据源约定（云端下发）：
//   官方把 skill-rank.json 维护在 Gitee（主源）与 GitHub（备源）的固定仓库里，
//   每天筛选整理 Top 50。前端按「主源 → 备源」顺序尝试拉取，任一成功即渲染。
//   拉取走 Rust fetch_raw_text（no_proxy 直连 + 原样返回 JSON，不剥 HTML），
//   规避 WebView2 前端 fetch 的 CORS 限制与 fetch_url_text 的 strip_html 破坏。
import { defineStore } from "pinia";
import { api, errMsg } from "../api/invoke";
import { usePluginStore } from "./pluginStore";
import { useSkillsStore } from "./skills";

/** 天梯榜单条目（对应 skill-rank.json 的 skills[] 元素） */
export interface RankSkill {
  /** 排名（1 = No.1） */
  rank: number;
  /** 技能名（展示用，如「打地鼠小游戏技能」） */
  name: string;
  /** 作者 */
  author: string;
  /** 仓库 owner */
  owner: string;
  /** 仓库 repo */
  repo: string;
  /** 来源：gitee（技能包 → skills/）| github（技能插件 → plugins/） */
  source: "gitee" | "github";
  /** GitHub Star 数 */
  stars: number;
  /** 下载量（官方口径，可为 0） */
  downloads?: number;
  /** 一句话描述 */
  desc: string;
  /** 可选图标 emoji */
  icon?: string;
}

/** skill-rank.json 顶层结构 */
interface SkillRankFile {
  /** 榜单更新时间（ISO 字符串，如 2026-11-14T08:00:00Z） */
  updatedAt?: string;
  /** 数据来源说明（如 "gitee" / "github" / "官方每日精选"） */
  sourceNote?: string;
  skills: RankSkill[];
}

/** 官方天梯数据源：主源 Gitee，备源 GitHub（官方维护，不爬 API） */
export const SKILL_RANK_SOURCES = [
  "https://gitee.com/WebToExe/skill-rank/raw/main/skill-rank.json",
  "https://raw.githubusercontent.com/WebToExe/skill-rank/main/skill-rank.json",
] as const;

/** 数据源短标签（UI 显示「数据来自 …」） */
function sourceLabel(url: string): string {
  return url.includes("gitee.com") ? "Gitee 官方源" : "GitHub 官方源";
}

export const useSkillRankStore = defineStore("skillRank", {
  state: () => ({
    /** 榜单条目（按 rank 升序） */
    items: [] as RankSkill[],
    /** 是否正在拉取 */
    loading: false,
    /** 错误信息（拉取失败时非空，不抛异常） */
    error: "",
    /** 榜单更新时间（未取到为空） */
    updatedAt: "",
    /** 实际生效的数据源标签 */
    sourceNote: "",
    /** 正在安装的条目（防连点，用 `${source}:${owner}/${repo}`） */
    installingKey: "",
  }),
  getters: {
    /** 榜单就绪（成功拉取且非空） */
    ready: (s) => s.items.length > 0,
    /** 官方源是否全部失败（供 UI 显示重试） */
    failed: (s) => !s.loading && s.items.length === 0 && !!s.error,
  },
  actions: {
    /** 已安装判定：Gitee → skills/ 技能库；GitHub → plugins/ 插件库（与 SkillDiscoverModal 同规则） */
    isInstalled(s: RankSkill): boolean {
      const repo = s.repo.toLowerCase();
      if (s.source === "github") {
        return usePluginStore().plugins.some(
          (p) =>
            (p.id || "").toLowerCase().includes(repo) ||
            (p.name || "").toLowerCase().includes(repo),
        );
      }
      return useSkillsStore().list.some((x) => x.name === s.repo || x.title === s.name);
    },
    /** 拉取天梯榜单：主源 → 备源 顺序尝试，任一成功即停 */
    async load(): Promise<void> {
      if (this.loading) return;
      this.loading = true;
      this.error = "";
      const failures: string[] = [];
      try {
        for (const url of SKILL_RANK_SOURCES) {
          const r = await api.fetchRawText(url);
          if (!r.ok) {
            failures.push(`${sourceLabel(url)}：${r.error ?? "未知"}`);
            continue;
          }
          try {
            const parsed = JSON.parse(r.text) as SkillRankFile;
            if (!Array.isArray(parsed.skills) || !parsed.skills.length) {
              failures.push(`${sourceLabel(url)}：数据格式异常（skills 为空）`);
              continue;
            }
            // 规范化：字段容错（官方 JSON 可能缺字段），按 rank 升序稳定排序
            this.items = parsed.skills
              .map((s, i): RankSkill => ({
                rank: Number.isFinite(s.rank) ? s.rank : i + 1,
                name: String(s.name ?? s.repo ?? `技能${i + 1}`),
                author: String(s.author ?? s.owner ?? "官方"),
                owner: String(s.owner ?? ""),
                repo: String(s.repo ?? ""),
                source: s.source === "github" ? "github" : "gitee",
                stars: Number.isFinite(s.stars) ? s.stars : 0,
                downloads: Number.isFinite(s.downloads) ? s.downloads : 0,
                desc: String(s.desc ?? ""),
                icon: s.icon || "",
              }))
              .sort((a, b) => a.rank - b.rank);
            this.updatedAt = parsed.updatedAt ?? "";
            this.sourceNote = sourceLabel(url);
            this.error = "";
            return;
          } catch (e) {
            failures.push(`${sourceLabel(url)}：JSON 解析失败（${errMsg(e)}）`);
          }
        }
        // 官方源全部不可用时的兜底：用「发现新技能」同一套双源搜索，按 Star 排序生成热榜。
        // 官方 repo（WebToExe/skill-rank）尚未上线，不能让整个 Tab 永远标红。
        try {
          const page = await api.searchSkillRepos("skill", 1, 20);
          const items = (page.items ?? [])
            .slice()
            .sort((a, b) => (b.stars || 0) - (a.stars || 0))
            .map((r, i): RankSkill => ({
              rank: i + 1,
              name: r.name || r.repo,
              author: r.owner,
              owner: r.owner,
              repo: r.repo,
              source: r.source === "gitee" ? "gitee" : "github",
              stars: r.stars || 0,
              downloads: 0,
              desc: r.description || "",
              icon: "",
            }));
          if (items.length) {
            this.items = items;
            this.updatedAt = new Date().toISOString();
            this.sourceNote = "技能仓库热榜兜底（官方源不可用）";
            this.error = "";
            return;
          }
        } catch (e) {
          failures.push(`仓库热榜兜底失败：${errMsg(e)}`);
        }
        this.items = [];
        this.error = `天梯拉取失败：${failures.join("；")}`;
      } catch (e) {
        this.items = [];
        this.error = `天梯拉取失败：${errMsg(e)}`;
      } finally {
        this.loading = false;
      }
    },

    /**
     * 一键吞噬/安装：按来源分流（与 SkillDiscoverModal.installRepo 同语义）。
     * Gitee → 技能包（skills/，后端验契约）；GitHub → 技能插件（plugins/，安全扫描+热重载）。
     * 返回 true = 成功；false = 失败（错误已写入 error 不抛，调用方弹 toast 用返回值即可）。
     */
    async install(s: RankSkill): Promise<{ ok: boolean; error?: string }> {
      if (this.installingKey) return { ok: false, error: "已有安装进行中" };
      const key = `${s.source}:${s.owner}/${s.repo}`;
      this.installingKey = key;
      try {
        if (s.source === "github") {
          const htmlUrl = `https://github.com/${s.owner}/${s.repo}`;
          await api.confirmScavengeSkill(htmlUrl, s.name || s.repo);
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
