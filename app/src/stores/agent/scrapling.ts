// agent store 的「Scrapling 外部引擎接管」action 簇。
// 工厂返回方法对象，主 store actions 里 `...createScraplingActions()` 展开。
// 跨簇调 waitBuildIdle/applyCode 走 this（运行时绑定）。
import { api, errMsg, type ScraplingBlock } from "../../api/invoke";
import { SCRAPLING_COOLDOWN_MS } from "../../utils/agentPromptBuild";
import { useDevmodeStore } from "../devmode";
import { useWebchatStore } from "../webchat";
import { useLogStore } from "../log";
import { usePreviewStore } from "../preview";

/** 本簇用到的 store 上下文（仅声明所需成员，避免依赖 agent.ts 类型造成循环） */
export interface ScraplingCtx {
  scraplingAttempting: boolean;
  scraplingTriedAt: number;
  mode: string;
  noCodeRounds: number;
  partialFallback: unknown;
  phase: string;
  extracting: boolean;
  sentSeen: boolean;
  webGenerating: boolean;
  captchaPending: boolean;
  status: string;
  waitBuildIdle(ms?: number): Promise<boolean>;
  applyCode(code: string): Promise<void>;
  pickBestScraplingBlock(blocks: ScraplingBlock[]): ScraplingBlock | null;
  acceptScraplingCode(code: string, srcLabel: string): Promise<void>;
}

export function createScraplingActions() {
  return {
    /**
     * 从 Scrapling 代码块中挑最合适的：优先 cpp/c++，否则取最大块。
     * 网页 AI 通常只输出目标语言，但防「同页有 README/示例等多语言」误选。
     */
    pickBestScraplingBlock(blocks: ScraplingBlock[]): ScraplingBlock | null {
      if (!blocks || blocks.length === 0) return null;
      const isCpp = (l: string) => /^(cpp|c\+\+|cc|cxx)$/i.test((l || "").trim());
      const cpp = blocks.find((b) => isCpp(b.lang));
      if (cpp) return cpp;
      return blocks.reduce((a, b) => (b.code.length > a.code.length ? b : a), blocks[0]);
    },

    /**
     * 把 Scrapling 抓到的代码注入编译流水线（模拟 onCode 的「强制提取」路径：
     * 无条件进编译，不受发送确认/阶段校验影响，绝不让代码到手却去跑旧产物）。
     */
    async acceptScraplingCode(this: ScraplingCtx, code: string, srcLabel: string) {
      const log = useLogStore();
      const preview = usePreviewStore();
      this.noCodeRounds = 0; // 接管成功：连续空抓计数清零
      this.partialFallback = null;
      this.phase = "compiling";
      this.extracting = true;
      this.sentSeen = true;
      this.webGenerating = false;
      this.captchaPending = false;
      this.status = `🕷️ Scrapling 外部引擎接管：已获取代码（${code.length} B），开始本地编译…`;
      preview.set(code, srcLabel);
      log.push("BUILD", "Scrapling 外部引擎接管：代码已就绪，开始自动编译…", "ok");
      try {
        if (!(await this.waitBuildIdle(3000))) {
          log.push(
            "BUILD",
            "旧构建仍在运行（已尝试终止），Scrapling 代码保留在中栏，稍后可手动构建",
            "warn",
          );
          this.phase = "waiting";
          return;
        }
        await this.applyCode(code);
      } finally {
        this.extracting = false;
      }
    },

    /**
     * 🕷️ Scrapling 外部引擎接管：内置 RPA 失效（网页改版 / Cloudflare / 连续无代码）时，
     * 暴力抓取当前页并回填代码。返回 true = 接管成功、已进编译流水线；false = 降级回内置。
     * 8888 未启动 → 后端返回 SCRAPLING_OFFLINE，此处静默降级，不打扰用户。
     */
    async scraplingTakeover(this: ScraplingCtx, force = false): Promise<boolean> {
      if (this.scraplingAttempting) return false; // 防重入
      if (Date.now() - this.scraplingTriedAt < SCRAPLING_COOLDOWN_MS) return false; // 冷却
      // 开发者模式物理隔离：自动兜底时绝不接管；手动按钮（force=true）允许显式强制抓取
      if (!force && useDevmodeStore().enabled) return false;
      this.scraplingAttempting = true;
      this.scraplingTriedAt = Date.now();
      try {
        const log = useLogStore();
        const preview = usePreviewStore();
        // 自动兜底只在 auto 托管下触发；手动按钮（force=true）不受 mode 限制
        if (!force && this.mode !== "auto") return false;
        log.push("AGENT", "🚨 内置 RPA 失效，正在呼叫 Scrapling 外部引擎接管…", "warn");
        this.status = "内置 RPA 失效：Scrapling 外部引擎正在暴力抓取当前页…";
        // 取当前页面 URL：优先真实 Webview URL，否则回退站点基址
        let url = "";
        try {
          url = await api.getWebChatUrl();
        } catch {
          url = "";
        }
        if (!url) url = useWebchatStore().currentSiteInfo?.url ?? "";
        if (!/^https?:\/\//i.test(url)) {
          log.push("AGENT", "Scrapling 接管中止：无法确定当前页面 URL，降级回内置 RPA", "warn");
          return false;
        }
        // 先按 code 模式抓（拿代码块）；若页面无代码块，后端 ok 但 blocks 为空，再降级展示文本
        const r = await api.fetchViaScrapling(url, "code");
        if (!r.ok) {
          log.push(
            "AGENT",
            `Scrapling 引擎抓取失败：${r.error || "未知原因"}，降级回内置 RPA`,
            "warn",
          );
          return false;
        }
        const best = this.pickBestScraplingBlock(r.blocks);
        if (best) {
          log.push(
            "AGENT",
            `🕷️ Scrapling 引擎接管成功（${r.fetcher_used || "?"}），提取 ${r.blocks.length} 块，选用 ${best.lang} 块（${best.code.length} B）`,
            "ok",
          );
          this.status = `🕷️ Scrapling 接管成功：已提取 ${best.lang} 代码（${best.code.length} B）`;
          await this.acceptScraplingCode(best.code, `Scrapling 外部引擎接管（${best.lang}）`);
          return true;
        }
        if (r.text && r.text.trim()) {
          log.push("AGENT", "🕷️ Scrapling 引擎已抓取页面（无代码块），内容已置入预览区", "ok");
          this.status = "Scrapling 已抓取页面内容（未识别到代码块），已放入预览";
          preview.set(r.text, "Scrapling 外部引擎接管（文本）");
          return true;
        }
        log.push("AGENT", "Scrapling 引擎抓取成功但无内容，降级回内置 RPA", "warn");
        return false;
      } catch (e) {
        // 任何异常（含 SCRAPLING_OFFLINE 的 IPC 错误）→ 静默降级回内置 RPA
        const log = useLogStore();
        const msg = errMsg(e);
        log.push("AGENT", `Scrapling 引擎不可用（${msg}），降级回内置 RPA`, "warn");
        return false;
      } finally {
        this.scraplingAttempting = false;
      }
    },
  };
}
