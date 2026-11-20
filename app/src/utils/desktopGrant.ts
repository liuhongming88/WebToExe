// V8.6 GUI 任务级授权：一次确认，放行任务内有限步数。
//
// 背景：desktop_act / desktop_input 每步都弹黄卡，10 步 GUI 流程要确认 10 次，
// 自动化体验直接废掉。这里做「限时限量」的临时授权：
//   - 首次用户确认后发放（20 步 / 3 分钟，取先到者）；
//   - 只覆盖桌面动作类工具，不覆盖写文件、删文件等；
//   - 每个任务开始时清空，绝不跨任务继承。
//
// 独立模块（不依赖 Pinia），避免 toolRegistry ↔ devmode 的循环依赖。

export interface DesktopGrant {
  /** 发放时总步数 */
  total: number;
  /** 剩余可用步数 */
  remaining: number;
  /** 过期时间戳（ms） */
  expiresAt: number;
}

const DEFAULT_STEPS = 20;
const DEFAULT_TTL_MS = 3 * 60 * 1000;

let grant: DesktopGrant | null = null;

/** 用户确认一次后发放任务级授权（默认 20 步 / 3 分钟） */
export function grantDesktopTask(
  steps = DEFAULT_STEPS,
  ttlMs = DEFAULT_TTL_MS,
  now = Date.now(),
): DesktopGrant {
  const total = Math.max(1, Math.min(100, Math.floor(steps)));
  grant = { total, remaining: total, expiresAt: now + Math.max(1000, ttlMs) };
  return { ...grant };
}

/** 消耗一步授权；过期 / 用尽即失效（返回 ok=false，调用方回落到黄卡确认） */
export function consumeDesktopGrant(now = Date.now()): { ok: boolean; remaining: number } {
  if (!grant || now > grant.expiresAt || grant.remaining <= 0) {
    grant = null;
    return { ok: false, remaining: 0 };
  }
  grant.remaining -= 1;
  return { ok: true, remaining: grant.remaining };
}

/** 任务开始 / 结束 / 手动撤销时清空，绝不跨任务继承 */
export function resetDesktopGrant(): void {
  grant = null;
}

/** 当前授权状态（UI / 日志展示用；过期视为无授权） */
export function desktopGrantStatus(now = Date.now()): DesktopGrant | null {
  if (!grant) return null;
  if (now > grant.expiresAt || grant.remaining <= 0) {
    grant = null;
    return null;
  }
  return { ...grant };
}

/** 仅桌面动作类工具享受任务级授权；只读眼工具本来就不弹卡 */
export const DESKTOP_ACTION_TOOLS: ReadonlySet<string> = new Set([
  "desktop_act",
  "desktop_input",
]);
