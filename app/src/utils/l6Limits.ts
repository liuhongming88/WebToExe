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
