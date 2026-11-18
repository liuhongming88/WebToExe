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
  extractRepos,
  extractUrls,
  parseGithubSearch,
  pickEvidenceLines,
  readmeCandidates,
  researchConclusionSkeleton,
  researchDirective,
  researchGapText,
  researchSubject,
  type EvidenceItem,
} from "../utils/researchGate";
import { useChatStore } from "./chat";
import { useLogStore } from "./log";

export type EvidenceFetcher = (url: string) => Promise<{ ok: boolean; text: string; error?: string | null }>;
export type EvidenceChatter = (
  messages: unknown[],
  tools: unknown[],
  maxTokens?: number,
) => Promise<{ ok: boolean; content: string }>;

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** 可注入的 IO（单测用；默认走真实 Tauri 命令） */
let fetchImpl: EvidenceFetcher = (url) => api.fetchUrlText(url);
let chatImpl: EvidenceChatter = (messages, tools, maxTokens) =>
  api.chatWithTools(messages, tools, maxTokens);

/** 仅测试用：替换取证 / 结论通道，传 null 恢复默认 */
export function setResearchIo(next: { fetch?: EvidenceFetcher | null; chat?: EvidenceChatter | null }): void {
  if (next.fetch !== undefined) {
    fetchImpl = next.fetch ?? ((url) => api.fetchUrlText(url));
  }
  if (next.chat !== undefined) {
    chatImpl = next.chat ??
    ((messages, tools, maxTokens) => api.chatWithTools(messages, tools, maxTokens));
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
  },
});
