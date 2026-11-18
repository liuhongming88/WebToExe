// 原子认领表（V8.3 · 借鉴 Cumora 的 atomic claims，不引 Postgres/Redis）
//
// 要解决的问题：多个 AI 员工在同一批任务里干活时，可能同时接同一件活，
// 结果两个员工改同一个文件、发两条互相矛盾的结论。
// Cumora 的做法是「认领」（claim）而不是「抢占」：一件活只能有一个活跃持有人。
//
// 本模块是纯函数：传入当前认领表，返回新表与结果；持久化交给 store。
// 规则：
//   1. 同一 taskId 同时只允许一个持有者；
//   2. 认领有 TTL（默认 30 分钟），过期自动可被他人接手——员工卡死时不会把活永久锁住；
//   3. 持有者可续期（renew）；非持有者不可抢占，除非旧认领已过期；
//   4. 释放在持有者本人或强制清理时生效（强制清理必须显式传 force，便于留痕）。

export interface Claim {
  taskId: string;
  agentId: string;
  /** 认领时间 */
  at: number;
  /** 有效期（毫秒） */
  ttlMs: number;
}

export type ClaimFailReason = "held_by_other" | "bad_args";

export type ClaimResult =
  | { ok: true; claim: Claim; claims: Claim[] }
  | { ok: false; reason: ClaimFailReason; holder?: string; until?: number; claims: Claim[] };

export const DEFAULT_TTL_MS = 30 * 60 * 1000;

/** 认领是否仍然有效 */
export function isClaimActive(c: Claim, now = Date.now()): boolean {
  return c.at + Math.max(1000, c.ttlMs) > now;
}

/** 清理过期认领（返回新表，不改入参） */
export function pruneClaims(claims: Claim[], now = Date.now()): Claim[] {
  return claims.filter((c) => isClaimActive(c, now));
}

/** 当前某任务的活跃持有者（没有则 null） */
export function activeHolder(claims: Claim[], taskId: string, now = Date.now()): Claim | null {
  const hit = pruneClaims(claims, now).find((c) => c.taskId === taskId);
  return hit ?? null;
}

/** 认领一件活。已过期或没人持有 → 成功；他人持有 → 失败并返回持有人与到期时间。 */
export function claimTask(
  claims: Claim[],
  taskId: string,
  agentId: string,
  now = Date.now(),
  ttlMs = DEFAULT_TTL_MS,
): ClaimResult {
  const tid = (taskId ?? "").trim();
  const aid = (agentId ?? "").trim();
  if (!tid || !aid) {
    return { ok: false, reason: "bad_args", claims: pruneClaims(claims, now) };
  }

  const pruned = pruneClaims(claims, now);
  const holder = pruned.find((c) => c.taskId === tid);

  // 别人持有且仍有效：拒绝（不抢占）
  if (holder && holder.agentId !== aid) {
    return {
      ok: false,
      reason: "held_by_other",
      holder: holder.agentId,
      until: holder.at + holder.ttlMs,
      claims: pruned,
    };
  }

  // 自己已持有：视为续期（幂等，避免重复点击导致认领记录膨胀）
  if (holder && holder.agentId === aid) {
    const renewed: Claim = { ...holder, at: now, ttlMs: holder.ttlMs };
    return { ok: true, claim: renewed, claims: [...pruned.filter((c) => c.taskId !== tid), renewed] };
  }

  const claim: Claim = { taskId: tid, agentId: aid, at: now, ttlMs: Math.max(1000, ttlMs) };
  return { ok: true, claim, claims: [...pruned, claim] };
}

/** 续期：只有持有人能续；不存在则返回 ok:false */
export function renewClaim(
  claims: Claim[],
  taskId: string,
  agentId: string,
  now = Date.now(),
): { ok: boolean; claims: Claim[]; reason?: string } {
  const pruned = pruneClaims(claims, now);
  const hit = pruned.find((c) => c.taskId === taskId);
  if (!hit) return { ok: false, claims: pruned, reason: "认领不存在或已过期" };
  if (hit.agentId !== agentId) return { ok: false, claims: pruned, reason: `由 ${hit.agentId} 持有，不能续期` };
  return {
    ok: true,
    claims: pruned.map((c) => (c.taskId === taskId ? { ...c, at: now } : c)),
  };
}

/** 释放认领：默认只允许本人释放；force=true 允许清理他人（用于人工干预，需留痕） */
export function releaseClaim(
  claims: Claim[],
  taskId: string,
  agentId: string,
  opts: { force?: boolean; now?: number } = {},
): { ok: boolean; claims: Claim[]; reason?: string } {
  const now = opts.now ?? Date.now();
  const pruned = pruneClaims(claims, now);
  const hit = pruned.find((c) => c.taskId === taskId);
  if (!hit) return { ok: true, claims: pruned };
  if (hit.agentId !== agentId && !opts.force) {
    return { ok: false, claims: pruned, reason: `由 ${hit.agentId} 持有，不能释放` };
  }
  return { ok: true, claims: pruned.filter((c) => c.taskId !== taskId) };
}

/** 某个员工当前持有的活（用于面板展示「他正在干什么」） */
export function claimsOf(claims: Claim[], agentId: string, now = Date.now()): Claim[] {
  return pruneClaims(claims, now).filter((c) => c.agentId === agentId);
}

/** 认领冲突率：用于发现「任务切分不合理、多人抢同一件活」 */
export function collisionRate(totalClaims: number, rejectedClaims: number): number {
  const total = totalClaims + rejectedClaims;
  return total > 0 ? Math.round((rejectedClaims / total) * 100) : 0;
}
