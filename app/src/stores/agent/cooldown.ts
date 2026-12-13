// agent store 的「冷却重试 + RPA 选择器自愈」action 簇。
// 工厂返回方法对象，主 store actions 里 `...createCooldownActions()` 展开。
// 跨簇调 guardWebRequest/waitWebReady/stop 走 this（运行时绑定）。
import { api, errMsg } from "../../api/invoke";
import { COOLDOWN_MIN, COOLDOWN_MAX } from "../agentPrompts";
import { useWebchatStore } from "../webchat";
import { useLogStore } from "../log";

/** 本簇用到的 store 上下文（仅声明所需成员，避免依赖 agent.ts 类型造成循环） */
export interface CooldownCtx {
  phase: string;
  countdown: number;
  round: number;
  status: string;
  mode: string;
  pendingPrompt: string;
  ticker: ReturnType<typeof setInterval> | null;
  timer: ReturnType<typeof setTimeout> | null;
  sendBackstopSeq: number;
  webGenerating: boolean;
  lastTextGrowthAt: number;
  healTried: Record<string, boolean>;
  webReady: boolean;
  updateCooldownStatus(): void;
  stopTimers(): void;
  sendRepair(prompt: string): Promise<void>;
  guardWebRequest(): boolean;
  waitWebReady(timeoutMs?: number): Promise<boolean>;
  stop(phase: string, status: string): void;
}

export function createCooldownActions() {
  return {
    beginCooldown(this: CooldownCtx, prompt: string) {
      const delay = COOLDOWN_MIN + Math.floor(Math.random() * (COOLDOWN_MAX - COOLDOWN_MIN));
      this.phase = "cooldown";
      this.countdown = Math.ceil(delay / 1000);
      this.updateCooldownStatus();
      useLogStore().push(
        "AGENT",
        `第 ${this.round} 轮：本轮未通过，${this.countdown} 秒后自动把问题回传网页…`,
        "warn",
      );
      this.ticker = setInterval(() => {
        if (this.countdown > 0) this.countdown -= 1;
        this.updateCooldownStatus();
      }, 1000);
      this.timer = setTimeout(() => {
        this.stopTimers();
        void this.sendRepair(prompt);
      }, delay);
    },

    updateCooldownStatus(this: CooldownCtx) {
      this.status = `第 ${this.round} 轮：本轮未通过，${this.countdown} 秒后自动回传网页…`;
    },

    async sendRepair(this: CooldownCtx, prompt: string) {
      if (this.mode !== "auto") return;
      if (!this.guardWebRequest()) return;
      this.phase = "waiting";
      this.status = `第 ${this.round} 轮：正在向网页发送修复指令…`;
      try {
        this.pendingPrompt = prompt; // 自愈成功后重发用
        useLogStore().push("WEB", `[RPA] 正在自动回传报错（第 ${this.round} 轮）…`, "ok");
        await api.sendWebPrompt(prompt);
        this.status = `第 ${this.round} 轮：已发送修复指令，等待网页输出…`;
        useLogStore().push("AGENT", `第 ${this.round} 轮：问题已回传网页，等待重写…`);
      } catch (e) {
        this.stop("failed", `发送修复指令失败：${errMsg(e)}`);
      }
    },

    /**
     * RPA 自愈：选择器失效 → 提取精简 DOM → 副脑 API 推导新选择器 → 落盘覆盖 → 重挂载 → 重发。
     * 防死循环：同一站点同一类型最多自愈 1 次（healTried）；成功返回 true（流程已续走）。
     */
    async tryHeal(this: CooldownCtx, kind: "input" | "reply"): Promise<boolean> {
      const log = useLogStore();
      // 生成中/刚有新增内容时绝不刷新 webview：自愈会重挂页面，直接把正在输出的回答毁掉。
      // 返回 true 表示「已处理（继续等）」，避免调用方误走 API 兜底。
      if (
        this.webGenerating ||
        (this.lastTextGrowthAt > 0 && Date.now() - this.lastTextGrowthAt < 8000)
      ) {
        log.push("WEB", "网页仍在生成/刚有新增内容，暂缓选择器自愈，继续等待回答", "warn");
        return true;
      }
      const webchat = useWebchatStore();
      const site = webchat.currentSite;
      const key = `${site}:${kind}`;
      if (this.healTried[key]) return false;
      this.healTried[key] = true;
      const label = kind === "input" ? "输入框" : "回复容器";
      log.push("WEB", `[RPA_FAILED] ${label}选择器失效，任务暂停，平台启动自愈…`, "err");
      const savedPhase = this.phase;
      this.phase = "paused";
      this.status = `🧠 自愈中：正在请求副脑修复${label}选择器…`;
      try {
        // 1. 提取精简 DOM（过滤脚本样式，≤5000 字符）
        const dom = await webchat.extractDom(10000);
        // 2. 副脑 API 推导新选择器并落盘覆盖（Rust heal_selector 一步到位）
        const r = await api.healSelector(site, kind, dom);
        log.push(
          "WEB",
          `[🧠 自愈] 网页发生改版，平台已自动修复选择器：${r.oldSelector || "(未知)"} → ${r.newSelector}`,
          "ok",
        );
        // 3. 关闭并重建子 Webview：新注入的桥接脚本带上修复后的选择器
        const err = await webchat.remount();
        if (err) throw new Error(err);
        this.webReady = false;
        if (!(await this.waitWebReady())) {
          throw new Error("重新挂载后桥接未就绪");
        }
        if (kind === "reply") {
          // 回复已生成在页面上：直接强制扫描抓取，不重复提问
          this.phase = "waiting";
          this.status = "自愈完成，正在从修复后的网页抓取回复…";
          await api.forceExtractWebCode();
          log.push("WEB", "自愈后已重新扫描页面，等待捕获回复", "ok");
        } else if (this.pendingPrompt) {
          // 输入框失效意味着原提示词未送达：自愈后重发同一条
          const prompt = this.pendingPrompt;
          this.pendingPrompt = "";
          if (!this.guardWebRequest()) return true;
          this.phase = "waiting";
          this.status = `第 ${this.round} 轮：自愈完成，已重新发送，等待网页输出…`;
          await api.sendWebPrompt(prompt);
          log.push("WEB", "自愈后已自动重发提示词，继续等待网页输出", "ok");
        } else {
          this.phase = savedPhase === "paused" ? "waiting" : savedPhase;
        }
        return true;
      } catch (e) {
        log.push(
          "WEB",
          `自愈失败：${errMsg(e)}。请手动检查网页是否改版，或在 adapters_override.json 中手动修正选择器`,
          "err",
        );
        this.phase = savedPhase;
        return false;
      }
    },
  };
}
