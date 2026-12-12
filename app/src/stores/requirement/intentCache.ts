/**
 * 意图结果缓存（requirement 子模块，P2-10 第三步）：
 * 三层叠加意图路由的缓存层——短 TTL + 有界淘汰，上下文变化（新对话/新纠正样本）自动换 key。
 * 纯模块状态，零 store 依赖，可独立单测。
 */
import type { IntentResult } from "../../api/invoke";

export interface IntentCacheEntry {
  brain: IntentResult | null;
  freePool: IntentResult | null;
  webAi: IntentResult | null;
  ts: number;
}

export const INTENT_CACHE_TTL_MS = 10 * 60_000;
export const INTENT_CACHE_MAX = 50;
export const intentCache = new Map<string, IntentCacheEntry>();

/** 清空意图缓存（切换项目 / 单测隔离时用） */
export function clearIntentCache(): void {
  intentCache.clear();
}

export function intentCacheKey(text: string, context: string): string {
  return `${text.replace(/\s+/g, " ").trim()}##${context}`;
}
