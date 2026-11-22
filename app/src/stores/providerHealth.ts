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
  /** 工具调用能力：false = [不支持工具]（带 tools 的请求网关会跳过它） */
  toolSupport: boolean | null;
  /** 工具能力探测新鲜度提示（null = 从没探过） */
  toolAgeLabel: string;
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
  // 工具能力：已探明不支持 → 降权成黄色（能聊天但带工具的任务会被网关跳过）
  if (p.tool_support === false) return "yellow";
  if (p.total === 0) return "gray";
  if (p.success_rate < 0.9999) return "yellow";
  if (p.latency_ms > 2500) return "yellow";
  const budgetLimit = p.budget_limit ?? 0;
  if (budgetLimit > 0 && (p.budget_used ?? 0) / budgetLimit >= 0.8) return "yellow";
  if (rate && rate.limit > 0 && rate.used / rate.limit >= 0.5) return "yellow";
  return "green";
}

function labelOf(p: ProviderHealthItem, rate: RateItem | undefined): string {
  const toolNote =
    p.tool_support === false
      ? "· [不支持工具] 带 tools 的请求网关会跳过它"
      : p.tool_support === true
        ? "· 工具调用✓"
        : "";
  if (p.state === "degraded") {
    const m = Math.ceil((p.degraded_secs_left ?? 0) / 60);
    return `降级冷却中 · 约 ${m} 分钟后半开探测${toolNote}`;
  }
  if (p.budget_exhausted) {
    return `今日渠道额度已用尽 · auto 会自动换下一家${toolNote}`;
  }
  if (!p.total) return `尚未请求（未知）${toolNote}`;
  if (rate?.exhausted) return `本窗口已打满 ${rate.used}/${rate.limit} · ${rate.reset_in_secs}s 后重置${toolNote}`;
  const lat = p.latency_ms >= 1000 ? `${(p.latency_ms / 1000).toFixed(1)}s` : `${p.latency_ms}ms`;
  return `${lat} · 成功 ${(p.success_rate * 100).toFixed(0)}%（${p.success}/${p.total}）${toolNote}`;
}

/** 工具能力探测新鲜度：6 小时一探，过 6 小时就提示「待重探」。 */
function toolAgeLabelOf(p: ProviderHealthItem): string {
  const age = p.tool_checked_secs_ago;
  if (p.tool_support == null || age == null) return "工具能力：未探测";
  if (age < 60) return "工具能力：刚刚探测";
  if (age < 3600) return `工具能力：${Math.round(age / 60)} 分钟前探测`;
  const h = age / 3600;
  return h >= 6 ? `工具能力：${h.toFixed(1)} 小时前（待重探）` : `工具能力：${Math.round(h)} 小时前探测`;
}

type RateItem = ProviderRateItem;

/** 行内测试连接的展示态：ok=连通；msg 进悬停提示；at 用于展示「x 秒前测过」 */
export interface ProviderTestResult {
  ok: boolean;
  msg: string;
  at: number;
}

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
    /** 行内一键测试连接：按渠道 id 记忙态与最近一次结果（🔌 按钮用） */
    testing: {} as Record<string, boolean>,
    testResults: {} as Record<string, ProviderTestResult>,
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
              toolSupport: item.tool_support ?? null,
              toolAgeLabel: toolAgeLabelOf(item),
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
    /**
     * 一键测试连接（用户显式点击行内 🔌）：实测该渠道能否连通，私有渠道也放行。
     * 忙态按 id 隔离（可同时点多行）；结果落 testResults 供图标/悬停提示展示，
     * 随后 refresh 让健康度灯色跟随后端口径。
     */
    async probe(id: string) {
      if (this.testing[id]) return;
      this.testing = { ...this.testing, [id]: true };
      try {
        const r = await api.gatewayProbeProvider(id);
        const msg = r.ok
          ? `连接正常 · ${r.latencyMs}ms`
          : r.error
            ? `连接失败：${r.error}`
            : `连接失败${r.status ? ` · HTTP ${r.status}` : ""}`;
        this.testResults = { ...this.testResults, [id]: { ok: r.ok, msg, at: Date.now() } };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.testResults = { ...this.testResults, [id]: { ok: false, msg: `测试失败：${msg}`, at: Date.now() } };
      } finally {
        this.testing = { ...this.testing, [id]: false };
        void this.refresh();
      }
    },
  },
});
