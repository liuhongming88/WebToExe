// 今日免费额度看板数据源（前端防线：让用户对「免费 Token 消耗」有感知）。
// 权威数据在网关侧（单设备/单 IP 每日限额 + 429 熔断）；前端做两件事：
//   1) 优先读网关 GET /v1/usage（后端补上即自动生效，无需改前端）；
//   2) 网关暂未提供时，用本机计数兜底（按字符数粗估 token），并在 UI 上如实标注「本机估算」。
// 只统计「走本地免费网关」的调用；RPA 走网页账号，不消耗平台额度。
import { defineStore } from "pinia";
import { api } from "../api/invoke";

/** 与后端约定的默认限额（服务端下发时以服务端为准） */
export const DAILY_REQUEST_LIMIT = 100;
export const DAILY_TOKEN_LIMIT = 100_000;
/** 内嵌网关基址（与 ExtensionCenter / BrainCard 保持一致） */
const GATEWAY_BASE = "http://127.0.0.1:8787";
const LS_USAGE = "webtoexe.gateway.usage.v1";
/** 付费渠道授权（默认关）：只记录用户意图，真实开关以 Rust 网关运行态为准 */
const LS_PAID = "webtoexe.gateway.allowPaid";

function loadPaidFlag(): boolean {
  try {
    return localStorage.getItem(LS_PAID) === "1";
  } catch {
    return false;
  }
}

export type UsageSource = "server" | "local" | "offline";

interface Bucket {
  /** 本地日期 YYYY-MM-DD（跨天自动归零） */
  date: string;
  requests: number;
  tokens: number;
}

function todayKey(): string {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

function emptyBucket(): Bucket {
  return { date: todayKey(), requests: 0, tokens: 0 };
}

function loadBucket(): Bucket {
  try {
    const raw = localStorage.getItem(LS_USAGE);
    if (!raw) return emptyBucket();
    const b = JSON.parse(raw) as Partial<Bucket>;
    if (!b || b.date !== todayKey()) return emptyBucket();
    return {
      date: b.date,
      requests: Math.max(0, Number(b.requests) || 0),
      tokens: Math.max(0, Number(b.tokens) || 0),
    };
  } catch {
    return emptyBucket();
  }
}

/** 粗估 token：中日韩字符约 1 字 ≈ 1 token，英文约 4 字符 ≈ 1 token，混合按 0.6 系数折中 */
export function estimateTokens(chars: number): number {
  const n = Math.max(0, Math.round(chars));
  return Math.round(n * 0.6);
}

export const useUsageStore = defineStore("usage", {
  state: () => ({
    bucket: loadBucket() as Bucket,
    limitRequests: DAILY_REQUEST_LIMIT,
    limitTokens: DAILY_TOKEN_LIMIT,
    /** 数据来源：server=网关下发；local=本机估算；offline=网关没连上 */
    source: "local" as UsageSource,
    /** 上次同步时间（毫秒） */
    syncedAt: 0,
    syncing: false,
    note: "" as string,
    /**
     * 是否允许 auto 使用用户私有（付费）渠道。默认 false：
     * 平台只在免费池内自动调度；充值额度必须由用户在这里显式授权，绝不静默扣费。
     */
    allowPaidChannels: loadPaidFlag(),
  }),
  getters: {
    requests: (s) => s.bucket.requests,
    tokens: (s) => s.bucket.tokens,
    requestPct: (s) => Math.min(100, Math.round((s.bucket.requests / Math.max(1, s.limitRequests)) * 100)),
    tokenPct: (s) => Math.min(100, Math.round((s.bucket.tokens / Math.max(1, s.limitTokens)) * 100)),
    remainingTokens: (s) => Math.max(0, s.limitTokens - s.bucket.tokens),
    /** 任一维度用满 → 网关会 429，UI 提示绑定自己的 Key */
    exhausted(): boolean {
      return this.requests >= this.limitRequests || this.tokens >= this.limitTokens;
    },
    /** 80% 以上进入「快用完了」告警态 */
    warning(): boolean {
      return this.requestPct >= 80 || this.tokenPct >= 80;
    },
    sourceLabel: (s) =>
      s.source === "server" ? "网关实时下发" : s.source === "offline" ? "网关未连接 · 本机估算" : "本机估算",
  },
  actions: {
    /** 跨天自动归零（每次读/写前调一次即可） */
    ensureDay() {
      if (this.bucket.date !== todayKey()) {
        this.bucket = emptyBucket();
        this.persist();
      }
    },
    persist() {
      try {
        localStorage.setItem(LS_USAGE, JSON.stringify(this.bucket));
      } catch {
        /* 存储写满等情况直接忽略：计数只是展示，不影响主流程 */
      }
    },
    /**
     * 记一次「走免费网关」的调用（前端能直接看到的那部分：开发者模式 API 直连等）。
     * token 按字符数粗估，仅用于让用户有感知；真实数值以网关 /v1/usage 为准。
     */
    recordCall(promptChars: number, outputChars: number) {
      this.ensureDay();
      this.bucket.requests += 1;
      this.bucket.tokens += estimateTokens(promptChars) + estimateTokens(outputChars);
      this.persist();
      if (this.source === "server") this.source = "local"; // 本地新增了未同步的调用
    },
    /**
     * 从网关同步今日额度：GET /v1/usage。
     * 后端尚未实现时返回 404 → 保持本机计数（source=local），不报错、不打扰用户。
     */
    async sync(): Promise<void> {
      this.ensureDay();
      this.syncing = true;
      try {
        // V8.0 根治 Failed to fetch：不再前端直连 8787，改经 Rust 代理
        // （proxy 内部 2s 超时 + 8787→8788→8789 端口扫描），前端绝不直连端口。
        const r = await api.proxyGatewayGet("/v1/usage", { "x-wte-client": "desktop" });
        const st = r.status;
        if (st < 200 || st >= 300) {
          // 404/501 = 网关还没做用量接口：本机估算继续兜底
          this.source = st === 404 || st === 501 ? "local" : "offline";
          this.note =
            st === 429 ? "网关提示今日额度已用尽" : this.source === "local" ? "网关未提供用量接口" : `网关返回 ${st}`;
          return;
        }
        const raw = JSON.parse(r.body || "{}") as Record<string, unknown>;
        // 容错解析：后端字段名可能用 requests/tokens，也可能用 *_used / 嵌在 data / limits 里
        const root = ((raw.data as Record<string, unknown>) ?? raw) as Record<string, unknown>;
        const limits = (root.limits as Record<string, unknown>) ?? {};
        const num = (...vals: unknown[]): number | undefined => {
          for (const v of vals) {
            const n = Number(v);
            if (Number.isFinite(n) && n >= 0) return n;
          }
          return undefined;
        };
        const reqUsed = num(root.requests, root.requests_used, root.request_count, root.count);
        const tokUsed = num(root.tokens, root.total_tokens, root.tokens_used, root.token_count);
        const reqMax = num(root.limit_requests, limits.requests, limits.request);
        const tokMax = num(root.limit_tokens, limits.tokens, limits.token);
        if (reqUsed === undefined && tokUsed === undefined) {
          // 有响应但不是用量结构（例如只有 status）：保持本机估算，不误判为服务端数据
          this.source = "local";
          this.note = "网关未提供用量字段";
          return;
        }
        this.bucket = {
          date: typeof root.date === "string" ? root.date : todayKey(),
          requests: Math.round(reqUsed ?? this.bucket.requests),
          tokens: Math.round(tokUsed ?? this.bucket.tokens),
        };
        if (reqMax && reqMax > 0) this.limitRequests = Math.round(reqMax);
        if (tokMax && tokMax > 0) this.limitTokens = Math.round(tokMax);
        this.source = "server";
        this.syncedAt = Date.now();
        this.note = "";
        this.persist();
      } catch {
        // 网关没起来 / 被代理拦：保持本机计数，等下次打开面板再试
        this.source = "offline";
        this.note = "网关未连接";
      } finally {
        this.syncing = false;
      }
    },
    /** 手动清零（调试用；正常情况每日 0 点自动重置） */
    resetToday() {
      this.bucket = emptyBucket();
      this.source = "local";
      this.note = "";
      this.persist();
    },
    /**
     * 启动时把本地授权意图同步到 Rust 网关运行态。
     * Rust 每次启动默认「未授权」，必须由前端显式恢复用户选择；调用失败则保持关闭。
     */
    async syncPaidRouting(): Promise<void> {
      try {
        const r = await api.gatewayPaidChannelsSet(this.allowPaidChannels);
        this.allowPaidChannels = !!r?.allow;
      } catch {
        this.allowPaidChannels = false;
      }
    },
    /** 用户显式授权 / 撤销付费渠道（默认关闭；开启后才可能在免费池用尽后使用充值额度） */
    async setAllowPaidChannels(allow: boolean): Promise<void> {
      this.allowPaidChannels = allow;
      try {
        localStorage.setItem(LS_PAID, allow ? "1" : "0");
      } catch {
        /* 只影响下次启动的默认值，不影响本次运行 */
      }
      try {
        const r = await api.gatewayPaidChannelsSet(allow);
        this.allowPaidChannels = !!r?.allow;
      } catch {
        this.allowPaidChannels = false;
        this.note = "付费渠道授权未生效（网关未就绪），已保持免费池";
      }
    },
  },
});
