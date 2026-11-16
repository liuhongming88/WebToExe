// Skill 天梯热榜（V8.0 · 扩展中心第六大 Tab）
//
// 与「发现新技能」的本质区别：
//   发现新技能 = 按用户即时需求去 Gitee/GitHub 搜索仓库（慢、有频控、结果不定）；
//   天梯热榜   = 官方（刘总）每天维护的 Top 50 必装技能，按下载量/Star 排序，
//                前端直接拉取 skill-rank.json 渲染，**不实时爬 GitHub API**。
//
// 数据源约定（三层，见下）：
//   ① 内置榜单（data/skillRankBuiltin.ts）——随包发布，打开即渲染，零网络依赖；
//   ② 官方 skill-rank.json ——后台拉取，成功即覆盖（云端下发，改 JSON 不用重发版）；
//   ③ 仓库搜索兜底 —— 官方源全挂时的最后补充（Gitee/GitHub 搜索，可能为空）。
//   拉取走 Rust fetch_raw_text（no_proxy 直连 + 原样返回 JSON，不剥 HTML），
//   规避 WebView2 前端 fetch 的 CORS 限制与 fetch_url_text 的 strip_html 破坏。
import { defineStore } from "pinia";
import { api, errMsg } from "../api/invoke";
import { BUILTIN_RANK } from "../data/skillRankBuiltin";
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
  /** 仓库 owner（内置条目为 WebToExe） */
  owner: string;
  /** 仓库 repo；内置条目为技能名 / 插件 id */
  repo: string;
  /**
   * 来源：
   * - gitee：技能包 → skills/（Gitee 仓库拉取安装）
   * - github：技能插件 → plugins/（安全扫描 + 热重载）
   * - builtin：安装包自带（技能或插件已内置，无需安装、不可卸载）
   */
  source: "gitee" | "github" | "builtin";
  /** 内置条目的类别（source=builtin 时有效） */
  kind?: "skill" | "plugin";
  /** GitHub Star 数（内置条目无此数据，恒为 0） */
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

/** 内置数据提示文案（刘总定稿原话，界面用极小黄字展示，不吓人） */
export const BUILTIN_HINT = "当前展示为内置数据，网络恢复后将自动同步";

/**
 * 官方天梯数据源（按顺序尝试，任一成功即停）。
 * 主源放在**确实存在且可访问**的主仓库根目录（git remote origin = WebToExe/WebToExeLhm），
 * 文件已随仓库提交，实测 raw 返回 200。不要再指到未创建的独立仓库——历史上就是这样 404 全挂。
 */
export const SKILL_RANK_SOURCES = [
  "https://gitee.com/WebToExe/WebToExeLhm/raw/main/skill-rank.json",
  "https://raw.githubusercontent.com/liuhongming88/WebToExe/main/skill-rank.json",
  "https://gitee.com/WebToExe/skill-rank/raw/main/skill-rank.json",
] as const;

/** 数据源短标签（UI 显示「数据来自 …」） */
function sourceLabel(url: string): string {
  if (url.includes("gitee.com/WebToExe/WebToExeLhm")) return "Gitee 官方源";
  if (url.includes("gitee.com")) return "Gitee 镜像源";
  return "GitHub 官方源";
}

/**
 * 解析并规范化 skill-rank.json 文本（本地内置与云端共用同一套校验）。
 * 返回 null = 格式不合法（skills 缺失/为空/JSON 坏），调用方据此决定是否覆盖。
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
      source: s.source === "github" ? "github" : s.source === "builtin" ? "builtin" : "gitee",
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
    /** 致命错误：仅当连内置榜单都没有时才会非空（正常情况恒为空，不再红字报错） */
    error: "",
    /** 温和提示：官方源不可用、当前显示内置榜单时的一句话说明 */
    notice: "",
    /** 榜单更新时间（未取到为空） */
    updatedAt: "",
    /** 实际生效的数据源标签 */
    sourceNote: "",
    /** 当前展示的是否是随包内置榜单（未拿到官方数据） */
    usingBuiltin: false,
    /** 正在安装的条目（防连点，用 `${source}:${owner}/${repo}`） */
    installingKey: "",
  }),
  getters: {
    /** 榜单就绪（有内容即就绪——内置榜单保证永不空） */
    ready: (s) => s.items.length > 0,
    /** 是否为致命失败（连内置榜单都拿不到，理论上不会发生） */
    failed: (s) => !s.loading && s.items.length === 0 && !!s.error,
  },
  actions: {
    /** 已安装判定：Gitee → skills/ 技能库；GitHub → plugins/ 插件库（与 SkillDiscoverModal 同规则） */
    isInstalled(s: RankSkill): boolean {
      // 内置条目随包分发，永远算「已就位」（技能不可卸载、插件默认已种子）
      if (s.source === "builtin") return true;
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

    /**
     * 用随包内置榜单填充：优先读 resources/skill-rank.json（Rust 内嵌，零网络），
     * 读不到再退回编译期 TS 常量（极端保险，保证面板永不空白）。
     */
    async applyBuiltin(): Promise<void> {
      try {
        const r = await api.readBuiltinSkillRank();
        const parsed = r.ok ? parseRankSkills(r.text) : null;
        if (parsed) {
          this.items = parsed.items;
          this.usingBuiltin = true;
          this.sourceNote = "内置榜单（随包发布）";
          this.updatedAt = parsed.updatedAt;
          return;
        }
      } catch {
        // 命令不可用（老版本内核 / 单测环境）→ 走 TS 常量兜底
      }
      this.items = BUILTIN_RANK.map((s) => ({ ...s }));
      this.usingBuiltin = true;
      this.sourceNote = "内置榜单（随包发布）";
      this.updatedAt = "";
    },

    /**
     * 加载榜单（刘总定稿的三步）：
     * ① 本地兜底：先渲染 resources 内置榜单，面板不空不转圈；
     * ② 云端拉取：静默请求 Gitee 官方 raw 链接，成功且格式校验通过 → 无缝覆盖；
     * ③ 拉取失败：静默保持内置数据，只留一条极小黄字提示「网络恢复后自动同步」。
     * 全程不产生红字 error（error 仅留给「内置数据都读不到 + 云端也空」的极端情况）。
     */
    async load(): Promise<void> {
      if (this.loading) return;
      this.loading = true;
      this.error = "";
      // ① 本地兜底
      if (!this.items.length) await this.applyBuiltin();
      const failures: string[] = [];
      try {
        // ② 云端：按序尝试官方源，第一个校验通过的就覆盖
        for (const url of SKILL_RANK_SOURCES) {
          const r = await api.fetchRawText(url);
          if (!r.ok) {
            failures.push(`${sourceLabel(url)}：${r.error ?? "未知"}`);
            continue;
          }
          const parsed = parseRankSkills(r.text);
          if (!parsed) {
            failures.push(`${sourceLabel(url)}：数据格式异常（skills 缺失或为空）`);
            continue;
          }
          this.items = parsed.items;
          this.updatedAt = parsed.updatedAt;
          this.sourceNote = sourceLabel(url);
          this.usingBuiltin = false;
          this.error = "";
          this.notice = "";
          return;
        }
        // 官方源全挂：再试一次仓库搜索（Gitee/GitHub 双源，可能为空）
        // 拿到就用更新鲜的社区榜；拿不到就静默保持内置数据，绝不报错。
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
            this.sourceNote = "技能仓库热榜（官方源不可用）";
            this.usingBuiltin = false;
            this.notice = BUILTIN_HINT;
            return;
          }
        } catch (e) {
          failures.push(`仓库热榜兜底失败：${errMsg(e)}`);
        }
        // ③ 静默失败：保持内置数据
        if (!this.items.length) await this.applyBuiltin();
      } catch (e) {
        // 极端异常同样兜到内置榜单
        if (!this.items.length) await this.applyBuiltin();
        failures.push(errMsg(e));
      } finally {
        this.loading = false;
      }
      if (this.usingBuiltin) {
        this.notice = BUILTIN_HINT;
      } else if (failures.length && !this.error) {
        this.notice = BUILTIN_HINT;
      }
    },

    /**
     * 一键吞噬/安装：按来源分流（与 SkillDiscoverModal.installRepo 同语义）。
     * Gitee → 技能包（skills/，后端验契约）；GitHub → 技能插件（plugins/，安全扫描+热重载）。
     * 返回 true = 成功；false = 失败（错误已写入 error 不抛，调用方弹 toast 用返回值即可）。
     */
    async install(s: RankSkill): Promise<{ ok: boolean; error?: string }> {
      // 内置条目随包分发，没有可安装的远程仓库
      if (s.source === "builtin") {
        return { ok: false, error: "该技能/插件已随安装包内置，无需安装" };
      }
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
