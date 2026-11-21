// L6 预算口径共享读取：前端工具循环轮次与 `%APPDATA%/WebToExeLhm/budget.json` 同源。
// 放在独立 util，避免 agent.ts ↔ devmode.ts 循环导入。
import { api } from "../api/invoke";

let frontMaxTurnsResolved = false;
let frontMaxTurnsValue: number | null = null;

/**
 * 读取 L6 内核 frontMaxTurns（进程内只解析一次）。
 * - 后端返回有效正数 → 用之；
 * - 关闭 / 不可用 / 出错 → 回落调用方传入的 fallback（各链路保留自己的历史默认）。
 */
export async function l6FrontMaxTurns(fallback = 6): Promise<number> {
  if (!frontMaxTurnsResolved) {
    frontMaxTurnsResolved = true;
    try {
      const limits = await api.kernelLimits();
      const v = Number(limits?.frontMaxTurns);
      frontMaxTurnsValue = Number.isFinite(v) && v > 0 ? v : null;
    } catch {
      frontMaxTurnsValue = null;
    }
  }
  return frontMaxTurnsValue ?? fallback;
}
