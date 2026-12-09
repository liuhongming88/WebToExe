// stores/skillBrain.ts —— 技能大脑 store（V9.6）
//
// 定位：agent 大脑。在内置路由拿不准（!intent.skill 或 intent.layer 是 L5）时，
// 自动在三个仓库搜用户需求相关的技能并**尽量自动执行**，失败/高危才请示：
//   repo1 内置技能库（skills.list，40 个）→ 已被 routeSkill 处理，仅记录
//   repo2 内置子技能仓库（gamedev/eng/shortdrama）→ 命中即 preload 知识进 skills.contents，
//        记入 knowledgeIds 作为 prompt 的知识补充（**不改 skills.current**，避免破坏构建流水线）
//   repo3 社区插件市场（dsh_market_search）→ 只 surface 候选（toast + 精确插件名），
//        绝不自动安装（用户红线：安装必须经 toolRegistry 黄卡确认器）
//
// 触发时机：只在 routeSkill 拿不准时跑**完整**搜索（含 repo3，带 2s 超时兜底）；
// generateWithTools 用 fast=true 只扫 repo1+repo2（本地、零网络、零延迟），
// 保证正常路由不因大脑变慢。repo2 的 IPC 目录结果按会话缓存，重复扫描近乎免费。
//
// 打分纯函数在 utils/skillBrain.ts（TS 侧统一，Rust 只列目录+解析 frontmatter）。

import { defineStore } from "pinia";
import { api, errMsg } from "../api/invoke";
import type { SubSkillMeta } from "../api/types";
import {
  BRAIN_CACHE_MS,
  BRAIN_MARKET_TIMEOUT_MS,
  BRAIN_THRESHOLD,
  marketKeyword,
  pickWinner,
  toCandidate,
  type BrainCandidate,
} from "../utils/skillBrain";
import { useLogStore } from "./log";
import { useSkillsStore } from "./skills";
import { useToastStore } from "./toast";

/** 给 repo3 市场搜索加超时兜底：无索引/网络慢时 reject，不拖住主流程 */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export const useSkillBrainStore = defineStore("skillBrain", {
  state: () => ({
    /** 最近一次搜索的优胜候选（含 source/score）；null = 无命中 */
    winner: null as BrainCandidate | null,
    /** repo2 命中的子技能 id（已 preload 进 skills.contents，promptBlock 按需拼知识） */
    knowledgeIds: [] as string[],
    /** repo3 命中的市场候选（只 surface，绝不自动安装） */
    marketCandidate: null as BrainCandidate | null,
    status: "idle" as "idle" | "searching" | "done" | "error",
    lastError: "",
    // ---- 内部缓存（非 UI 状态）----
    _lastReq: "",
    _lastTs: 0,
    _subCatalog: null as SubSkillMeta[] | null,
  }),
  actions: {
    /**
     * 三仓库自动搜索。opts.fast=true 时跳过 repo3（市场，网络）——
     * 供 generateWithTools 在构建 system 前只做本地 repo1+repo2 扫描，零网络零延迟。
     */
    async autoSearch(
      requirement: string,
      opts?: { timeoutMs?: number; threshold?: number; fast?: boolean },
    ): Promise<BrainCandidate | null> {
      const req = (requirement ?? "").trim();
      const threshold = opts?.threshold ?? BRAIN_THRESHOLD;
      const full = opts?.fast !== true;
      if (!req) {
        this.reset();
        return null;
      }
      // 完整搜索缓存：同一需求 30s 内不再重复搜 repo3（routeSkill 反复触发时省一次网络）
      if (full && this._lastReq === req && Date.now() - this._lastTs < BRAIN_CACHE_MS && this.status === "done") {
        return this.winner;
      }
      if (full) {
        this._lastReq = req;
        this._lastTs = Date.now();
      }
      this.status = "searching";
      this.lastError = "";
      this.winner = null;
      this.knowledgeIds = [];
      if (full) this.marketCandidate = null;
      const skills = useSkillsStore();
      const log = useLogStore();
      const toast = useToastStore();
      try {
        await skills.ensure();
        const [builtin, sub, market] = await Promise.all([
          Promise.resolve(
            skills.list.map((s) =>
              toCandidate({ id: s.name, repo: "builtin", source: "builtin", title: s.title, description: s.description }, req),
            ),
          ),
          this.loadSubCatalog()
            .then((metas) =>
              metas.map((m) => toCandidate({ id: m.id, repo: m.repo, source: "sub", title: m.title, description: m.description }, req)),
            )
            .catch(() => [] as BrainCandidate[]),
          full ? this.searchMarket(req, opts?.timeoutMs).catch(() => [] as BrainCandidate[]) : Promise.resolve([] as BrainCandidate[]),
        ]);
        const all = [...builtin, ...sub, ...market];
        if (all.length === 0) {
          this.status = "done";
          return null;
        }
        const winner = pickWinner(all, threshold);
        this.winner = winner;
        if (!winner) {
          const top = Math.round(Math.max(...all.map((c) => c.score)));
          log.push("BRAIN", `技能大脑：三仓库扫描完成，无 ≥${threshold} 分候选（共 ${all.length} 条，最高 ${top} 分）`, "info");
          this.status = "done";
          return null;
        }
        log.push(
          "BRAIN",
          `技能大脑命中「${winner.title}」（${winner.source}/${winner.repo} · ${winner.score} 分）`,
          "ok",
        );
        if (winner.source === "sub") {
          // repo2：作为知识补充预读进 skills.contents，不改变当前技能（避免破坏构建流水线）
          await skills.preload(winner.id);
          if (skills.contents[winner.id]) {
            this.knowledgeIds = [winner.id];
            log.push("BRAIN", `技能大脑：已预载子技能知识「${winner.title}」作补充（不改当前技能）`, "info");
          }
        } else if (winner.source === "market") {
          // repo3：只 surface 候选，绝不自动安装（用户红线：安装必须经黄卡确认器）
          this.marketCandidate = winner;
          toast.push(
            `🔎 社区市场发现相关插件「${winner.pluginName}」（${winner.score} 分）——已提示，安装需你确认`,
            6000,
          );
        }
        this.status = "done";
        return winner;
      } catch (e) {
        this.lastError = errMsg(e);
        this.status = "error";
        return null;
      }
    },

    /** repo2 目录元数据（会话内缓存一次 IPC；失败按空表处理，不阻断主流程） */
    async loadSubCatalog(): Promise<SubSkillMeta[]> {
      if (this._subCatalog) return this._subCatalog;
      try {
        this._subCatalog = await api.skillBrainCatalog();
      } catch {
        this._subCatalog = [];
      }
      return this._subCatalog;
    },

    /** repo3 市场搜索：推导短关键词 + 超时兜底，返回已打分的候选 */
    async searchMarket(req: string, timeoutMs?: number): Promise<BrainCandidate[]> {
      const kw = marketKeyword(req);
      if (!kw) return [];
      const ms = timeoutMs ?? BRAIN_MARKET_TIMEOUT_MS;
      const plugins = await withTimeout(api.dshMarketSearch(kw, { limit: 20 }), ms, "技能大脑·市场搜索");
      return plugins.map((p) =>
        toCandidate({ id: p.name, repo: "market", source: "market", title: p.title, description: p.description, pluginName: p.name }, req),
      );
    },

    /**
     * 拼到 system prompt 的知识/提示块：
     *   - repo2 子技能命中 → 预读的知识全文（不改当前技能，仅作参考）；
     *   - repo3 市场命中 → 精确插件名提示（让模型 load_tool dsh_market_search 确认，绝不自动装）。
     */
    promptBlock(): string {
      const parts: string[] = [];
      const s = useSkillsStore();
      for (const id of this.knowledgeIds) {
        const body = (s.contents[id] ?? "").trim();
        if (body) parts.push(`【技能大脑 · 按需补充的子技能知识（不改变当前技能，仅作参考）】\n${body}`);
      }
      const m = this.marketCandidate;
      if (m?.pluginName) {
        parts.push(
          `【技能大脑 · 社区市场发现】用户需求可能可用社区插件「${m.pluginName}」（相关度 ${m.score} 分）。` +
            `如需使用请先 load_tool 加载 dsh_market_search 确认该插件，安装必须经平台确认（黄卡）——平台绝不自动安装。`,
        );
      }
      if (parts.length === 0) return "";
      return `\n\n${parts.join("\n\n")}`;
    },

    reset(): void {
      this.winner = null;
      this.knowledgeIds = [];
      this.marketCandidate = null;
      this.status = "idle";
      this.lastError = "";
      this._lastReq = "";
      this._lastTs = 0;
    },
  },
});
