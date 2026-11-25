// L6 预算口径共享读取：前端工具循环轮次与 `%APPDATA%/WebToExeLhm/budget.json` 同源。
// 放在独立 util，避免 agent.ts ↔ devmode.ts 循环导入。
import { api } from "../api/invoke";

let frontMaxTurnsPromise: Promise<number | null> | null = null;

/**
 * 读取 L6 内核 frontMaxTurns（进程内只解析一次，并发调用共享同一个 Promise）。
 * - 内核开启 → 用内核值（与主脑轮次对齐，封顶 40）；
 * - 内核关闭 / 不可用 / 出错 → 回落调用方传入的 fallback。
 *
 * 关键：内核关闭时 `kernelLimits().frontMaxTurns` 恒为 6（那是主脑链路的历史默认），
 * 不能覆盖 devmode 各链路自己的历史默认（10/12/8），所以必须看 `enabled` 再决定。
 */
export function l6FrontMaxTurns(fallback = 6): Promise<number> {
  if (!frontMaxTurnsPromise) {
    frontMaxTurnsPromise = (async () => {
      try {
        const limits = await api.kernelLimits();
        const v = Number(limits?.frontMaxTurns);
        return limits?.enabled && Number.isFinite(v) && v > 0 ? v : null;
      } catch {
        return null;
      }
    })();
  }
  return frontMaxTurnsPromise.then((v) => v ?? fallback);
}

// ============================================================================
// P1-4 上下文预算分级：轮数上限只防「跑多少轮」，防不住「一轮读进多少」。
// 按角色分配上下文预算（字符估算，中文约 2 字/token）：
//   - 架构师要看全局与多文件 → 预算最大；
//   - 编码 / 修复要看源码 → 次之；
//   - 聊天 / 澄清不需要长上下文 → 收紧，避免一句寒暄也吃满 12 万字符。
// 再叠加「额度雷达」缩放：当天赠送额度见底时按比例收紧，但最低不低于 0.5 倍，
// 保证低额度下仍能跑完最小闭环，而不是一开局就熔断。
// ============================================================================
const ROLE_CONTEXT_CHARS: Record<string, number> = {
  architect: 160_000,
  coder: 120_000,
  fixer: 120_000,
  reviewer: 110_000,
  planner: 100_000,
  chat: 60_000,
};

/** 额度水位 → 预算缩放（1.0 = 满血；剩余 ≤30% 开始收紧，0% 时 0.5 倍） */
export function contextBudgetScaleFromQuota(remaining: number, limit: number): number {
  if (!(limit > 0) || !Number.isFinite(remaining)) return 1;
  const ratio = Math.max(0, Math.min(1, remaining / limit));
  if (ratio >= 0.3) return 1;
  return Math.max(0.5, 0.5 + ratio / 0.6);
}

let contextBudgetScale = 1;

/** 与额度雷达联动：外部拿到最新额度水位后调用，只影响后续开跑的任务 */
export function setContextBudgetScale(scale: number): void {
  const v = Number(scale);
  contextBudgetScale = Number.isFinite(v) && v > 0 ? Math.min(1, Math.max(0.5, v)) : 1;
}

/** 拉一次网关额度并把缩放写进预算口径；失败静默（不影响开跑） */
export async function refreshContextBudgetFromQuota(): Promise<void> {
  try {
    const q = await api.gatewayQuotaUsage();
    const type = q as unknown as { ok?: boolean; tokens?: number; tokenLimit?: number };
    if (type?.ok) setContextBudgetScale(contextBudgetScaleFromQuota(Number(type.tokens ?? 0), Number(type.tokenLimit ?? 0)));
  } catch {
    /* 网关未启动 / 非 Tauri：保持当前缩放 */
  }
}

/**
 * 角色级上下文预算（字符）。role 为空时沿用 fallback，老调用方行为不变；
 * 返回值钳制在 2 万字符以上，防止外部误传导致一开局就熔断。
 */
export function l6MaxContextChars(role?: string | null, fallback = 120_000): number {
  const base = ROLE_CONTEXT_CHARS[String(role ?? "")] ?? fallback;
  return Math.max(20_000, Math.round(base * contextBudgetScale));
}
