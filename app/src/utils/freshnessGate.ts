// 上下文新鲜度门（V8.3 · 借鉴 Cumora 的 seen-cursor freshness gate）
//
// 要解决的问题：AI 员工拿「它上次看到的上下文」去动手，但中间已经有新变化
// （用户改了需求、另一个员工改了文件、任务被取消）。它会基于过期状态干活，
// 事后看起来就像「它在瞎干」。
//
// 做法：每个员工记一个「读过的最新位置」（游标 seq）。动手前先比：
//   差 0 → 直接干；差少量 → 先刷新再干；差太多或从没读过 → 强制刷新。
//
// 纯函数，无 IO。seq 由调用方（消息/任务序号）维护。

export interface SeenCursor {
  /** 该员工读到的最后序号（消息 seq / 任务版本号） */
  seq: number;
  /** 读取时间 */
  at: number;
}

export interface FreshnessResult {
  fresh: boolean;
  /** 落后多少条 */
  behind: number;
  action: "proceed" | "refresh_first" | "force_refresh";
  reason: string;
}

/** 允许「先刷新再干」的容差；超过即强制刷新 */
export const FRESH_TOLERANCE = 2;

/**
 * 判断是否可以基于当前上下文行动。
 * @param lastSeen 该员工最后一次读取的游标（null = 从未读取）
 * @param currentSeq 当前最新序号
 * @param tolerance 容差（默认 2）
 */
export function checkFreshness(
  lastSeen: SeenCursor | null,
  currentSeq: number,
  tolerance = FRESH_TOLERANCE,
): FreshnessResult {
  const current = Number.isFinite(currentSeq) ? Math.max(0, Math.floor(currentSeq)) : 0;

  if (!lastSeen || !Number.isFinite(lastSeen.seq) || lastSeen.seq < 0) {
    return {
      fresh: false,
      behind: current,
      action: "force_refresh",
      reason: "从未读取过上下文，必须先读一遍再动手",
    };
  }

  const behind = Math.max(0, current - Math.floor(lastSeen.seq));
  if (behind === 0) {
    return { fresh: true, behind, action: "proceed", reason: "上下文就是最新的" };
  }
  if (behind <= Math.max(0, tolerance)) {
    return {
      fresh: false,
      behind,
      action: "refresh_first",
      reason: `落后 ${behind} 条，先刷新再动手（容差 ${tolerance}）`,
    };
  }
  return {
    fresh: false,
    behind,
    action: "force_refresh",
    reason: `落后 ${behind} 条，超过容差 ${tolerance}，必须重新读取`,
  };
}

/** 读取后推进游标（只前进，不回退，防止乱序消息把游标拉回旧位置） */
export function advanceCursor(prev: SeenCursor | null, seq: number, now = Date.now()): SeenCursor {
  const s = Math.max(0, Math.floor(seq));
  if (!prev) return { seq: s, at: now };
  return { seq: Math.max(prev.seq, s), at: now };
}

/** 给模型的提醒文案（只在非 fresh 时用，避免每轮都灌噪声） */
export function freshnessNotice(r: FreshnessResult): string {
  if (r.action === "proceed") return "";
  if (r.action === "refresh_first") {
    return `【上下文已更新】你落后 ${r.behind} 条。动手前先重新确认最新需求与文件现状，不要沿用旧结论。`;
  }
  return `【上下文严重过期】你落后 ${r.behind} 条，已超过容差。必须先重新读取最新上下文（需求 / 文件 / 任务状态）再执行，禁止凭记忆直接动手。`;
}
