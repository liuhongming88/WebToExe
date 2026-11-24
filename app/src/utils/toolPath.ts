// L7 · 次缺口 #2：多工具路径择优
//
// 场景：同一个目标常有两条等价路径，模型偶尔一輪里同时调用：
//   - compile / build（本地构建 vs 打包构建）
//   - wte_fetch / web_acquire / force_extract_web（三种抓取通道）
// 两条一起跑既慢又可能互相覆盖产物。本模块做两件事：
//   1. 同一轮里识别「同目标备选」，只执行评分最高的一条，其余用结构化回执跳过；
//   2. 记录每条路径的历史成败，让下一次选择有据可依（本地持久化，跨会话累计）。
//
// 只处理**确定等价**的组，绝不猜测 write_file 与 apply_patch 谁更合适。

export interface PathCall {
  id: string;
  name: string;
}

export interface PathStats {
  attempts: number;
  ok: number;
  failures: number;
  lastOkAt: number;
  lastFailAt: number;
}

const KEY = "__wte_tool_path_stats";

/** 等价路径组：同一轮里只保留一条 */
export const PATH_ALTERNATIVES: Readonly<Record<string, readonly string[]>> = {
  compile: ["build"],
  build: ["compile"],
  wte_fetch: ["web_acquire", "force_extract_web"],
  web_acquire: ["wte_fetch"],
  force_extract_web: ["wte_fetch"],
};

function readStats(): Record<string, PathStats> {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, PathStats>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeStats(stats: Record<string, PathStats>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(stats));
  } catch {
    /* 持久化失败不影响本轮选择 */
  }
}

export function pathStats(): Record<string, PathStats> {
  return readStats();
}

/** 记录一次真实执行结果（跳过不算） */
export function noteToolPath(name: string, ok: boolean, now = Date.now()): void {
  const stats = readStats();
  const cur = stats[name] ?? { attempts: 0, ok: 0, failures: 0, lastOkAt: 0, lastFailAt: 0 };
  cur.attempts += 1;
  if (ok) {
    cur.ok += 1;
    cur.lastOkAt = now;
  } else {
    cur.failures += 1;
    cur.lastFailAt = now;
  }
  stats[name] = cur;
  writeStats(stats);
}

/**
 * 路径评分（越高越优先）：
 *   基础 60 + 历史成功率 ×25 - 失败次数 ×8；
 *   compile 默认比 build 便宜（build 往往包含打包），但明确要产物时反过来。
 */
export function scoreToolPath(
  name: string,
  stats: Record<string, PathStats> = {},
  opts: { expectBuild?: boolean } = {},
): number {
  let score = 60;
  const s = stats[name];
  if (s && s.attempts > 0) {
    score += Math.round((s.ok / s.attempts) * 25);
    score -= Math.min(24, s.failures * 8);
  }
  if (name === "compile") score += opts.expectBuild ? -6 : 4;
  if (name === "build") score += opts.expectBuild ? 6 : -6;
  if (name === "wte_fetch") score += 5;
  return score;
}

/** 两个工具是否属于同一等价组 */
export function samePathGroup(a: string, b: string): boolean {
  return a === b || (PATH_ALTERNATIVES[a] ?? []).includes(b);
}

/**
 * 在同一轮调用里做择优：按等价组分组，组内只保留分数最高的一条。
 * 返回 chosen（保留的 call id）与 skipped（id → 跳过原因）。
 */
export function pickPreferredCalls<T extends PathCall>(
  calls: T[],
  opts: { expectBuild?: boolean } = {},
): { chosen: Set<string>; skipped: Map<string, string> } {
  const stats = readStats();
  const chosen = new Set<string>();
  const skipped = new Map<string, string>();
  if (calls.length <= 1) {
    for (const c of calls) chosen.add(c.id);
    return { chosen, skipped };
  }

  const handled = new Set<string>();
  for (const call of calls) {
    if (handled.has(call.id)) continue;
    const group = [
      call,
      ...calls.filter(
        (other) =>
          other.id !== call.id &&
          !handled.has(other.id) &&
          samePathGroup(call.name, other.name),
      ),
    ];
    if (group.length === 1) {
      chosen.add(call.id);
      handled.add(call.id);
      continue;
    }
    const ranked = [...group].sort((a, b) => {
      const diff = scoreToolPath(b.name, stats, opts) - scoreToolPath(a.name, stats, opts);
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    });
    const winner = ranked[0];
    chosen.add(winner.id);
    handled.add(winner.id);
    for (const loser of ranked.slice(1)) {
      const wScore = scoreToolPath(winner.name, stats, opts);
      const lScore = scoreToolPath(loser.name, stats, opts);
      if (wScore === lScore) {
        // 评分相同 = 没有真正的「更优路径」，两条都放行，别误杀（真机曾打出「评分 85 > 85」）
        chosen.add(loser.id);
        handled.add(loser.id);
        continue;
      }
      handled.add(loser.id);
      skipped.set(
        loser.id,
        `同一目标已有更优路径 ${winner.name}（评分 ${wScore} > ${lScore}），本路径已跳过，避免重复执行/互相覆盖`,
      );
    }
  }
  return { chosen, skipped };
}

/** 清空历史（测试 / 设置页重置） */
export function resetToolPathStats(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}
