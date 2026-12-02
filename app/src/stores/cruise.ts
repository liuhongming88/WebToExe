// 🚀 V9.0 免费算力巡航引擎 · 前端状态
//
// 数据源：Tauri IPC `cruise_status` → 直读网关侧 `gateway::cruise::CruiseEngine`
// （每日统计账本 + 健康/冷却节点数 + 环形事件流）。
// 打开「极客白嫖控制台」时 5s 轮询一次；面板关闭即停（不常驻后台，不浪费 CPU）。
// 所有 402/429/5xx 错误在 Rust 侧 `upstream::stream_auto` 已被吞掉并自动切节点，
// 这里只负责把「引擎在跑、今天薅到了多少、哪个节点在冷却」可视化给用户。
import { defineStore } from "pinia";
import { api, errMsg, type CruiseEndpointDto, type CruiseEventDto, type CruiseStatsDto } from "../api/invoke";

/** 轮询间隔：5s（事件流是秒级变化，统计是分钟级，5s 足够丝滑） */
const POLL_MS = 5000;

export const useCruiseStore = defineStore("cruise", {
  state: () => ({
    online: false,
    healthy: 0,
    degraded: 0,
    total: 0,
    discovered: 0,
    discoveredTotal: 0,
    synced: 0,
    secondsSinceSync: 0,
    secondsSinceScan: 0,
    scanAllowed: true,
    events: [] as CruiseEventDto[],
    stats: null as CruiseStatsDto | null,
    /** 免 Token 端点爬取明细（扫描 / 复探后刷新，不参与 5s 轮询，避免反复读盘） */
    endpoints: [] as CruiseEndpointDto[],
    scanning: false,
    probing: false,
    claiming: false,
    lastError: null as string | null,
    lastHint: null as string | null,
    timer: null as ReturnType<typeof setInterval> | null,
  }),
  getters: {
    recentEvents(state): CruiseEventDto[] {
      return state.events.slice(0, 14);
    },
    cooledEvents(state): CruiseEventDto[] {
      return state.events.filter((e) => e.kind === "cooled").slice(0, 8);
    },
    poolsFound(state): number {
      return state.stats?.pools_found ?? 0;
    },
    quotaYuan(state): number {
      return state.stats?.quota_claimed_yuan ?? 0;
    },
    switchovers(state): number {
      return state.stats?.switchovers ?? 0;
    },
  },
  actions: {
    async refresh() {
      try {
        const s = await api.cruiseStatus();
        this.online = s.engine_online;
        this.healthy = s.healthy;
        this.degraded = s.degraded;
        this.total = s.total;
        this.discovered = s.discovered;
        this.discoveredTotal = s.discovered_total;
        this.synced = s.synced ?? 0;
        this.secondsSinceSync = s.seconds_since_last_sync ?? 0;
        this.secondsSinceScan = s.seconds_since_last_scan;
        this.scanAllowed = s.scan_allowed;
        this.events = s.events ?? [];
        this.stats = s.stats ?? null;
        this.lastError = null;
      } catch (e) {
        this.lastError = errMsg(e);
      }
    },
    startPolling() {
      void this.refresh();
      void this.loadEndpoints();
      this.stopPolling();
      this.timer = setInterval(() => void this.refresh(), POLL_MS);
    },
    stopPolling() {
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    },
    /** 免 Token 端点爬取明细：只在面板打开 / 扫描 / 复探后拉取（低频，避免每次轮询都读盘） */
    async loadEndpoints() {
      try {
        const r = await api.cruiseEndpoints();
        this.endpoints = r?.endpoints ?? [];
      } catch (e) {
        this.lastError = this.lastError || errMsg(e);
      }
    },
    async scanNow(force = false) {
      this.scanning = true;
      try {
        const r = await api.cruiseScanNow(force);
        if (r.rate_limited) {
          this.lastError = `扫描过于频繁，${Math.round(r.retry_after_secs ?? 0)}s 后再试（或点强制扫描）`;
        } else if (!r.ok) {
          this.lastError = "扫描失败";
        }
        await this.refresh();
        await this.loadEndpoints();
        return r;
      } catch (e) {
        this.lastError = errMsg(e);
      } finally {
        this.scanning = false;
      }
    },
    async probeAll() {
      this.probing = true;
      try {
        await api.cruiseProbe();
        await this.refresh();
        await this.loadEndpoints();
      } catch (e) {
        this.lastError = errMsg(e);
      } finally {
        this.probing = false;
      }
    },
    async probeNode(node: string) {
      this.probing = true;
      try {
        await api.cruiseProbe(node);
        await this.refresh();
        await this.loadEndpoints();
      } catch (e) {
        this.lastError = errMsg(e);
      } finally {
        this.probing = false;
      }
    },
    /** 机制 #2：在网页 AI Webview 注入领取脚本；结果异步回传事件流。
     *  页面若露出 BaseURL/Key，Rust 侧会探活并自动合成 API 配置（imported 返回 disc-* id）。 */
    async claim(url: string, tokenId?: string, selectorHint?: string) {
      this.claiming = true;
      this.lastError = null;
      try {
        const r = await api.cruiseClaim(url, selectorHint, tokenId);
        if (!r.ok) {
          this.lastError = r.hint || r.error || "自动领取失败";
        } else {
          this.lastHint = r.imported
            ? `已领取并自动合成 API 配置：${r.imported}`
            : r.hint || "已注入领取脚本，结果会回传到事件流";
        }
        await this.refresh();
        return r;
      } catch (e) {
        this.lastError = errMsg(e);
      } finally {
        this.claiming = false;
      }
    },
  },
});
