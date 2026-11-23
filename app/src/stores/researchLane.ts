// 自主研究通道（V8.3）：主脑自己取证、自己下结论，不把「取证」这件事退给用户。
//
// 问题现场（用户实测反馈）：
//   用户说「oc ferry 这类项目要接入免费模型池，关键看三点…」，平台把它判成 chat（闲聊），
//   于是只回一段判断思路，最后落到「你把仓库地址贴过来我帮你判断」——看着像平台不会解决问题。
//
// 本通道在 routeAndSend 的 MCP 分流之后、写码流水线之前插入：
//   命中「装配评估」语义 → 平台自己按 URL / owner-repo / GitHub 搜索三条路取证 →
//   把真实抓到的配置相关行交给主脑出结论 → 取证失败则如实报缺口（含失败原因）。
//
// 设计约束：
//   · 只读：不 clone、不安装、不执行任何外部脚本；
//   · 不接管网页 AI：结论由平台自己出（走 chat_with_tools 单轮，tools=[]）；
//   · 任何异常都不阻断用户，最差也要给出「已试过哪些入口 + 失败原因」。
import { defineStore } from "pinia";
import { api } from "../api/invoke";
import {
  composeEvidencePrompt,
  composeEvidenceSummary,
  composeMarketEvidencePrompt,
  extractRepos,
  extractUrls,
  marketDirective,
  marketGapText,
  marketSkeleton,
  marketSummary,
  parseGithubSearch,
  parseMarketBrief,
  pickEvidenceLines,
  readmeCandidates,
  researchConclusionSkeleton,
  researchDirective,
  researchGapText,
  researchSubject,
  type EvidenceItem,
  type MarketBrief,
} from "../utils/researchGate";
import { useChatStore } from "./chat";
import { useLogStore } from "./log";

export type EvidenceFetcher = (url: string) => Promise<{ ok: boolean; text: string; error?: string | null }>;
export type EvidenceChatter = (
  messages: unknown[],
  tools: unknown[],
  maxTokens?: number,
) => Promise<{ ok: boolean; content: string }>;
/** 侦察源 = 扩展中心「插件技能分页」：按意愿搜 Gitee/GitHub 技能仓库（复用 searchSkillRepos，不另起轮子） */
export type SkillSearchImpl = (
  query: string,
  page: number,
  perPage?: number,
) => Promise<import("../api/invoke").SkillRepoPage>;

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** 可注入的 IO（单测用；默认走真实 Tauri 命令） */
let fetchImpl: EvidenceFetcher = (url) => api.fetchUrlText(url);
let chatImpl: EvidenceChatter = (messages, tools, maxTokens) =>
  api.chatWithTools(messages, tools, maxTokens);
let searchImpl: SkillSearchImpl = (q, p, pp) => api.searchSkillRepos(q, p, pp ?? 20);

/** 仅测试用：替换取证 / 结论 / 技能搜索通道，传 null 恢复默认 */
export function setResearchIo(next: {
  fetch?: EvidenceFetcher | null;
  chat?: EvidenceChatter | null;
  search?: SkillSearchImpl | null;
}): void {
  if (next.fetch !== undefined) {
    fetchImpl = next.fetch ?? ((url) => api.fetchUrlText(url));
  }
  if (next.chat !== undefined) {
    chatImpl = next.chat ??
    ((messages, tools, maxTokens) => api.chatWithTools(messages, tools, maxTokens));
  }
  if (next.search !== undefined) {
    searchImpl = next.search ?? ((q, p, pp) => api.searchSkillRepos(q, p, pp ?? 20));
  }
}

/** 单次取证最多抓几处，防止一个需求把网络打满 */
const MAX_SOURCES = 6;
/** 每个来源交给模型的关键行上限 */
const MAX_LINES = 24;

export const useResearchLaneStore = defineStore("researchLane", {
  state: () => ({
    running: false,
    subject: "",
    /** 尝试过的取证入口（失败也记，用于诚实说明） */
    tried: [] as string[],
    /** 最终拿到的证据 */
    evidence: [] as EvidenceItem[],
    /** 是否给出结论（false = 取证全败，只报了缺口） */
    concluded: false,
  }),

  actions: {
    /**
     * 跑一次自主研究。返回 true 表示「本轮已由平台自己处理完」（调用方不要继续进写码流水线）。
     */
    async run(text: string): Promise<boolean> {
      const question = (text || "").trim();
      if (!question) return false;
      if (this.running) return true; // 防重入：一轮只跑一条
      const subject = researchSubject(question);
      const log = useLogStore();
      const chat = useChatStore();
      this.running = true;
      this.concluded = false;
      this.subject = subject;
      this.tried = [];
      this.evidence = [];
      log.push("BRAIN", `🔎 自主研究通道：${subject}（平台自己取证，不接管网页）`);
      try {
        const tried: string[] = [];
        const reasons: string[] = [];
        const evidence: EvidenceItem[] = [];

        const tryFetch = async (url: string, label: string): Promise<boolean> => {
          if (evidence.length >= MAX_SOURCES) return false;
          tried.push(url);
          try {
            const r = await fetchImpl(url);
            const body = (r?.text || "").trim();
            if (r?.ok && body) {
              const lines = pickEvidenceLines(body, MAX_LINES);
              if (lines.length) {
                evidence.push({ url, label, lines });
                return true;
              }
              // 抓到了正文但没有配置相关行：留几行可读内容，避免「抓了等于没抓」
              const fallback = body
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter((s) => s.length >= 8 && !s.startsWith("```"))
                .slice(0, 6);
              if (fallback.length) {
                evidence.push({ url, label, lines: fallback });
                return true;
              }
              reasons.push(`${url}：内容里没有可用行`);
              return false;
            }
            reasons.push(`${url}：${r?.error || "空内容"}`);
            return false;
          } catch (e) {
            reasons.push(`${url}：${errMsg(e)}`);
            return false;
          }
        };

        // ① 用户直接给了链接：优先抓（最可能是官方文档）
        for (const u of extractUrls(question)) {
          if (await tryFetch(u, "用户给的链接")) break;
        }

        // ② 用户写了 owner/repo：按 README → package.json / pyproject 顺序试
        const repos = extractRepos(question);
        for (const r of repos) {
          if (evidence.length >= MAX_SOURCES) break;
          for (const cand of readmeCandidates(r.owner, r.repo)) {
            const label = cand.endsWith(".md") || cand.endsWith("md") ? "README" : "配置文件";
            if (await tryFetch(cand, `${r.owner}/${r.repo} · ${label}`)) break;
          }
        }

        // ③ 只给了项目名：GitHub 搜索命中后抓 Top1 的 README
        if (!evidence.length && !repos.length) {
          const qUrl =
            `https://api.github.com/search/repositories?q=${encodeURIComponent(subject)}` +
            "&sort=stars&per_page=3";
          tried.push(qUrl);
          try {
            const r = await fetchImpl(qUrl);
            const hits = r?.ok ? parseGithubSearch(r.text || "", 3) : [];
            if (hits.length) {
              log.push("BRAIN", `GitHub 命中 ${hits[0].owner}/${hits[0].repo}（★${hits[0].stars}）`);
              for (const cand of readmeCandidates(hits[0].owner, hits[0].repo)) {
                const label = cand.endsWith(".md") || cand.endsWith("md") ? "README" : "配置文件";
                if (await tryFetch(cand, `${hits[0].owner}/${hits[0].repo} · ${label}`)) break;
              }
            } else {
              reasons.push(`${qUrl}：搜索无可用命中`);
            }
          } catch (e) {
            reasons.push(`${qUrl}：${errMsg(e)}`);
          }
        }

        this.tried = tried;
        this.evidence = evidence;

        // 取证全败：如实说明，附失败原因与最小补充项（绝不编结论）
        if (!evidence.length) {
          const gap = researchGapText(subject, tried, reasons);
          chat.push("ai", gap);
          log.push("BRAIN", `自主取证未果（尝试 ${tried.length} 个入口）：${reasons.slice(0, 2).join("；")}`, "warn");
          return true;
        }

        // 有证据：交给主脑出结论（单轮、无工具，避免它再去乱调东西）
        let conclusion = "";
        try {
          const r = await chatImpl(
            [
              { role: "system", content: researchDirective(subject) },
              { role: "user", content: composeEvidencePrompt(subject, evidence, question) },
            ],
            [],
            3000,
          );
          if (r?.ok && (r.content || "").trim()) conclusion = r.content.trim();
        } catch (e) {
          log.push("BRAIN", `结论生成失败，改用证据骨架：${errMsg(e)}`, "warn");
        }
        if (!conclusion) conclusion = researchConclusionSkeleton(subject);

        chat.push("ai", `${conclusion}\n\n${composeEvidenceSummary(evidence)}`);
        this.concluded = true;
        log.push("BRAIN", `✅ 自主研究完成：取证 ${evidence.length} 处，结论已出`, "ok");
        return true;
      } finally {
        this.running = false;
      }
    },

    /** 复位（换项目 / 用户放弃时调用） */
    reset(): void {
      this.running = false;
      this.concluded = false;
      this.subject = "";
      this.tried = [];
      this.evidence = [];
    },

    /**
     * V9.0 主动嗅觉 · 市场侦察（商业嗅觉）：战略型需求（做什么好/有没有市场/值不值得做）
     * 由平台自己取证（GitHub 相关项目 + README）→ 主脑出市场简报（竞品/差异化/MVP/风险）。
     * 返回 true 表示「本轮已由平台处理完」（调用方不要继续进写码流水线）。
     * 只读、失败如实报缺口、永不抛错；与 run（装配评估）互补。
     */
    async runMarket(text: string): Promise<boolean> {
      const question = (text || "").trim();
      if (!question) return false;
      if (this.running) return true; // 防重入
      const subject = researchSubject(question);
      const log = useLogStore();
      const chat = useChatStore();
      this.running = true;
      this.concluded = false;
      this.subject = subject;
      this.tried = [];
      this.evidence = [];
      log.push("BRAIN", `🧭 主动嗅觉 · 市场侦察：${subject}（平台自己取证据，不出「你觉得」）`);
      try {
        const tried: string[] = [];
        const reasons: string[] = [];
        const evidence: EvidenceItem[] = [];
        const candidates: Array<{ name: string; highlight: string; url?: string }> = [];

        // ① 侦察源 = 扩展中心「插件技能分页」：按意愿搜 Gitee/GitHub 技能仓库。
        //    复用 searchSkillRepos（SkillDiscoverModal 同款），不另起搜索轮子、不抓 README——
        //    技能仓库的 description 就是最相关的情报（名称/亮点/来源，可直接做竞品证据）。
        const sourceLabel = `扩展中心技能分页搜索：${subject}`;
        tried.push(sourceLabel);
        try {
          const page = await searchImpl(subject, 1, 5);
          const items = page?.items ?? [];
          if (items.length) {
            log.push(
              "BRAIN",
              `扩展中心技能分页命中 ${items.length} 个（${items[0].source} · ${items[0].name} 等）`,
            );
            for (const it of items.slice(0, 5)) {
              const name = it.name || it.repo;
              const desc = (it.description || "").trim();
              candidates.push({
                name,
                highlight: desc ? desc.slice(0, 140) : `${it.source} · ${it.owner}/${it.repo}`,
                url: it.htmlUrl,
              });
              if (desc) {
                evidence.push({
                  url: it.htmlUrl,
                  label: `${it.source} · ${name}`,
                  lines: [desc.slice(0, 200)],
                });
              }
            }
          } else {
            reasons.push(`${sourceLabel}：无可用命中`);
          }
        } catch (e) {
          reasons.push(`${sourceLabel}：${errMsg(e)}`);
        }

        this.tried = tried;
        this.evidence = evidence;

        // 取证全败：如实说明缺口（绝不编结论）
        if (!evidence.length && !candidates.length) {
          const gap = marketGapText(subject, tried, reasons);
          chat.push("ai", gap);
          log.push("BRAIN", `市场侦察未果（尝试 ${tried.length} 个入口）：${reasons.slice(0, 2).join("；")}`, "warn");
          return true;
        }

        // 有证据：主脑出市场简报（单轮、无工具）
        let brief: MarketBrief | null = null;
        try {
          const r = await chatImpl(
            [
              { role: "system", content: marketDirective(subject) },
              { role: "user", content: composeMarketEvidencePrompt(subject, evidence, question) },
            ],
            [],
            3000,
          );
          if (r?.ok && (r.content || "").trim()) brief = parseMarketBrief(r.content.trim());
        } catch (e) {
          log.push("BRAIN", `市场简报生成失败，改用本地骨架：${errMsg(e)}`, "warn");
        }

        const verified = evidence.map((e) => e.url).concat(candidates.map((c) => c.url ?? "").filter(Boolean));
        if (!brief) {
          // 骨架：用真实竞品候选填充，保证「不空手且不编造」
          brief = {
            subject,
            competitors: candidates.slice(0, 5).map((c) => ({ name: c.name, highlight: c.highlight, url: c.url })),
            opportunity: "未取证到（搜索无可用命中或模型不可用）",
            mvpScope: "待从证据确认",
            risks: "待从证据确认",
            verified: [...new Set(verified)],
          };
        } else if (!brief.verified.length) {
          brief.verified = [...new Set(verified)];
        }

        chat.push("ai", marketSummary(brief));
        this.concluded = true;
        log.push("BRAIN", `✅ 市场侦察完成：取证 ${evidence.length} 处，竞品 ${brief.competitors.length} 个，简报已出`, "ok");
        return true;
      } finally {
        this.running = false;
      }
    },
  },
});
