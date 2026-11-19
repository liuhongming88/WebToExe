// 算力健康度看板数据源（V8.0 步骤 4 · 免费模型池 Tab）
//
// 权威数据在网关侧：`gateway::health::ProviderHealthPool`（EMA 延迟 + 成功率 + 5min 降级冷却）
// 与 `gateway::ratelimit::RateLedger`（每渠道 20 次/60s 滑动窗口）。前端只做展示：
// 绿 / 黄 / 红点 + 延迟 + 频控水位，让用户一眼看出「哪个免费渠道现在能用」。
//
// 通道：Tauri IPC `gateway_provider_health`（不走 HTTP，免端口探测与 CORS）。
// 打开面板时轮询一次；面板关闭即停（不常驻后台，不浪费 CPU）。
import { defineStore } from "pinia";
import { api, type ProviderHealthItem, type ProviderRateItem } from "../api/invoke";

/** 轮询间隔：5s（健康度是分钟级变化的量，无需更快） */
const POLL_MS = 5000;

export type HealthTone = "green" | "yellow" | "red" | "gray";

export interface ProviderRow extends ProviderHealthItem {
  /** 频控水位（used / limit） */
  rateUsed: number;
  rateLimit: number;
  rateResetIn: number;
  rateExhausted: boolean;
  /** 厂商级每日 Token 预算（0 = 不限） */
  budgetUsed: number;
  budgetLimit: number;
  budgetExhausted: boolean;
  /** UI 灯色 */
  tone: HealthTone;
  /** 一行人类可读状态 */
  label: string;
}

/**
 * 状态 → 灯色：
 * - 降级中 / 成功率 < 60% / 频控打满 → red（现在别用）；
 * - 成功率 < 100% 或延迟 > 2.5s 或频控过半 → yellow（能用但有风险）；
 * - 成功且延迟正常 → green；
 * - 从未请求过（total=0）→ gray（未知，不代表坏）。
 */
function toneOf(p: ProviderHealthItem, rate: ProviderRateItem | undefined): HealthTone {
  if (p.state === "degraded") return "red";
  if (p.budget_exhausted) return "red";
  if (rate?.exhausted) return "red";
  if (p.total > 0 && p.success_rate < 0.6) return "red";
  if (p.total === 0) return "gray";
  if (p.success_rate < 0.9999) return "yellow";
  if (p.latency_ms > 2500) return "yellow";
  const budgetLimit = p.budget_limit ?? 0;
  if (budgetLimit > 0 && (p.budget_used ?? 0) / budgetLimit >= 0.8) return "yellow";
  if (rate && rate.limit > 0 && rate.used / rate.limit >= 0.5) return "yellow";
  return "green";
}

function labelOf(p: ProviderHealthItem, rate: RateItem | undefined): string {
  if (p.state === "degraded") {
    const m = Math.ceil((p.degraded_secs_left ?? 0) / 60);
    return `降级冷却中 · 约 ${m} 分钟后半开探测`;
  }
  if (p.budget_exhausted) {
    return "今日渠道额度已用尽 · auto 会自动换下一家";
  }
  if (!p.total) return "尚未请求（未知）";
  if (rate?.exhausted) return `本窗口已打满 ${rate.used}/${rate.limit} · ${rate.reset_in_secs}s 后重置`;
  const lat = p.latency_ms >= 1000 ? `${(p.latency_ms / 1000).toFixed(1)}s` : `${p.latency_ms}ms`;
  return `${lat} · 成功 ${(p.success_rate * 100).toFixed(0)}%（${p.success}/${p.total}）`;
}

type RateItem = ProviderRateItem;

export const useProviderHealthStore = defineStore("providerHealth", {
  state: () => ({
    rows: [] as ProviderRow[],
    /** 网关是否已就绪（未启动时 ok=false） */
    ready: false,
    note: "",
    loading: false,
    error: "",
    lastAt: 0,
    timer: null as ReturnType<typeof setInterval> | null,
  }),
  getters: {
    /** 各灯色计数，供 Tab 徽标用 */
    counts(state): Record<HealthTone, number> {
      const c: Record<HealthTone, number> = { green: 0, yellow: 0, red: 0, gray: 0 };
      for (const r of state.rows) c[r.tone]++;
      return c;
    },
    /** 可用（绿灯）渠道数 */
    usable(state): number {
      return state.rows.filter((r) => r.tone === "green" || r.tone === "yellow").length;
    },
  },
  actions: {
    async refresh() {
      if (this.loading) return;
      this.loading = true;
      this.error = "";
      try {
        const p = await api.gatewayProviderHealth();
        this.ready = !!p.ok;
        this.note = p.note ?? "";
        const rateMap = new Map<string, RateItem>();
        for (const r of p.rate ?? []) rateMap.set(r.id, r);
        this.rows = (p.providers ?? [])
          .map((item) => {
            const rate = rateMap.get(item.id);
            return {
              ...item,
              rateUsed: rate?.used ?? 0,
              rateLimit: rate?.limit ?? 0,
              rateResetIn: rate?.reset_in_secs ?? 0,
              rateExhausted: !!rate?.exhausted,
              budgetUsed: item.budget_used ?? 0,
              budgetLimit: item.budget_limit ?? 0,
              budgetExhausted: !!item.budget_exhausted,
              tone: toneOf(item, rate),
              label: labelOf(item, rate),
            };
          })
          // 私有节点置顶；同组保持网关目录顺序。
          .sort((a, b) => Number(b.private) - Number(a.private));
        this.lastAt = Date.now();
      } catch (e) {
        this.error = e instanceof Error ? e.message : String(e);
        this.ready = false;
        this.rows = [];
      } finally {
        this.loading = false;
      }
    },
    /** 面板打开时调用：立即刷一次 + 起 5s 轮询（重复调用幂等） */
    startPolling() {
      void this.refresh();
      this.stopPolling();
      this.timer = setInterval(() => void this.refresh(), POLL_MS);
    },
    stopPolling() {
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    },
  },
});
