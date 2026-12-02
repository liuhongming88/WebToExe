// welfare 域 IPC（由 invoke.ts 聚合为统一的 api 对象）。
import { invoke } from "@tauri-apps/api/core";
import type { CruiseEndpointDto, CruiseEventDto, CruiseStatusDto, WelfareLoadDto, WelfareProbeDto, WelfareRadarDto, WelfareSyncDto } from "../types";
export const welfareApi = {
/** 🎁 Token 福利：读取本地 JSON 库（活动列表 + 领取状态 + 连续天数 + 上次同步） */
  welfareLoad: () => invoke<WelfareLoadDto>("welfare_load"),
/** 🎁 Token 福利：领取状态落盘（%APPDATA%/WebToExeLhm/welfare/state.json，原子写） */
  welfareSave: (claimed: Record<string, string>, streak: number, lastClaimDate: string) =>
    invoke<{ ok: boolean; path: string }>("welfare_save", {
      state: { claimed, streak, lastClaimDate },
    }),
/** 🎁 Token 福利：原子领取（后端独占读写 store，自动推进连续天数，落 claims.json） */
  welfareClaim: (id: string) =>
    invoke<{ ok: boolean; already: boolean; streak: number; lastClaimDate: string }>(
      "welfare_claim",
      { id },
    ),
/** 🎁 Token 福利：并发抓取全部福利源（真实 HTTP 核实活动是否在线，结果缓存落盘） */
  welfareSync: () => invoke<WelfareSyncDto>("welfare_sync"),
/** 🎁 Token 福利：单条重新核实 */
  welfareVerify: (id: string) => invoke<WelfareProbeDto>("welfare_verify", { id }),
/** 📡 Token 雷达（隐藏彩蛋）：抓白名单厂商官方页 → 本地免费池 LLM 提取 JSON →
   *  落盘 free_tokens.json → 合并回活动列表。安全红线：不抓 AIHOT；节流 300s。 */
  welfareRadar: () => invoke<WelfareRadarDto>("welfare_radar"),
/** 🚀 V9.0 免费算力巡航引擎：实时状态（统计 + 健康/冷却节点 + 事件流） */
  cruiseStatus: () => invoke<CruiseStatusDto>("cruise_status"),
/** 🚀 立即触发全网雷达扫描（GitHub/Gitee free-api → 解析 README → 探活入池），5 分钟节流 */
  cruiseScanNow: (force?: boolean) =>
    invoke<{
      ok: boolean;
      rate_limited?: boolean;
      retry_after_secs?: number;
      report?: { repos_scanned: number; new_found: number; new_verified: number };
      sync?: {
        catalog_models: number;
        newly_probed: number;
        added: number;
        removed: number;
        total: number;
      };
    }>("cruise_scan_now", { force: force ?? false }),
/** 🚀 手动探活冷却节点（传 id 探单个，不传复探全部发现池节点） */
  cruiseProbe: (node?: string) =>
    invoke<{ ok: boolean; recovered: number | boolean }>("cruise_probe", { node: node ?? null }),
/** 🚀 拉取最近事件流（控制台实时滚动） */
  cruiseEvents: (limit?: number) =>
    invoke<{ events: CruiseEventDto[] }>("cruise_events", { limit: limit ?? 40 }),
/** 🧲 免 Token 端点爬取结果明细（来源仓库 / 探活状态 / 是否已自动入池） */
  cruiseEndpoints: () =>
    invoke<{ ok: boolean; endpoints: CruiseEndpointDto[] }>("cruise_endpoints"),
/** 🚀 自动领取福利：在网页 AI Webview 注入通用点击脚本，结果异步回传事件流 */
  cruiseClaim: (url?: string, selectorHint?: string, tokenId?: string) =>
    invoke<{
      ok: boolean;
      mounted?: boolean;
      pending?: boolean;
      hint?: string;
      error?: string;
      imported?: string | null;
    }>("cruise_claim", { url: url ?? null, selector_hint: selectorHint ?? null, token_id: tokenId ?? null }),
};
