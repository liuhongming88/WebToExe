// agent store 的「路由派发」纯逻辑（routeAndSend 的纯计算部分）。
//
// routeAndSend（约 566 行）内部含大量无 this 依赖的判定/排序/分类，混在 store 里
// 无法单测。本模块把纯函数抽出（参考 utils/streamLoopGuard.ts 的「纯函数 + 不依赖
// Pinia/DOM」模式），agent.ts 只保留 this 状态写回与副作用调用（接线层）。

import type { RouteResult } from "../api/types";

/** 站点选择项的最小形状（与 webchat.sites 元素对齐，仅声明用到的字段） */
export interface SiteLike {
  id: string;
}

/**
 * 首选 + 顺延候选，过滤掉 adapters.json 里不存在的站点。
 * 空则回退 primary；primary 本身不在 sites 里也保留（由调用方决定是否可继续）。
 */
export function buildSiteOrder(
  primary: string,
  alternatives: string[] | undefined,
  sites: SiteLike[],
): string[] {
  const order = [...new Set([primary, ...(alternatives ?? [])])].filter((id) =>
    sites.some((s) => s.id === id),
  );
  if (!order.length) order.push(primary);
  return order;
}

/** 站点名：优先用站点表里的 name，缺失时用 id 兜底 */
export function siteNameOf(sites: { id: string; name?: string }[], id: string): string {
  return sites.find((s) => s.id === id)?.name ?? id;
}

/** 路由评估胜率百分比（0~100 取整） */
export function winRatePct(winRate: number | undefined): number {
  return Math.round((winRate ?? 0.5) * 100);
}

/** 延迟展示文案：>0 显示秒数（1 位小数），否则「暂无」 */
export function latencyText(avgLatencyMs: number | undefined): string {
  return (avgLatencyMs ?? 0) > 0 ? `${((avgLatencyMs ?? 0) / 1000).toFixed(1)}s` : "暂无";
}

/** 手动指定模型时的路由结果（pinnedSite 路径） */
export function manualRouteResult(pinnedSite: string, prompt: string, alternatives: string[]): RouteResult {
  return {
    target: pinnedSite,
    prompt,
    usedBrain: false,
    note: "手动指定模型",
    alternatives,
    rating: 0.5,
    winRate: 0.5,
    avgLatencyMs: 0,
  };
}

/** 路由请求失败时的兜底路由结果 */
export function fallbackRouteResult(
  currentSite: string,
  defaultSite: string,
  prompt: string,
  err: string,
): RouteResult {
  return {
    target: currentSite || defaultSite || "deepseek",
    prompt,
    usedBrain: false,
    note: `路由请求失败（${err}）`,
    alternatives: [],
    rating: 0.5,
    winRate: 0.5,
    avgLatencyMs: 0,
  };
}

/** 首选目标：路由结果 target 或默认站点，最终兜底 deepseek */
export function primaryTargetOf(target: string | undefined, defaultSite: string): string {
  return target || defaultSite || "deepseek";
}

/** 降级提示文案 */
export function degradeLogText(prevName: string, nextName: string, index: number, total: number): string {
  return `${prevName} 无响应，自动降级到 ${nextName}（第 ${index + 1}/${total} 顺位）`;
}

/** 切换失败文案 */
export function switchFailText(name: string, err: string): string {
  return `切换到 ${name} 失败：${err}`;
}

/** 发送失败文案 */
export function sendFailText(name: string, err: string): string {
  return `发送到 ${name} 失败：${err}`;
}
