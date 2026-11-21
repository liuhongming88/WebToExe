/**
 * WebView2 后台节流探针（诊断专用，不参与业务逻辑）。
 *
 * 为什么需要它：V9.0「托盘挂机」把窗口隐藏到托盘后，任务编排全在前端 JS 里
 * （轮询进度、超时判定、自动重试）。Chromium/WebView2 对隐藏窗口有定时器节流
 * （普通节流约 1s，长时间隐藏的 intensive throttling 约 60s 一次），一旦被节流，
 * 「后台挂机」就是假的：进程还在，但前端链路停摆。
 *
 * 实测方式：窗口隐藏后开始 1s 一次打点，45s 后（或满 40 tick）把「实际间隔」
 * 落盘到 `logs/webtoexe-<day>.log`，行首统一 `[probe]` 便于检索。
 * - avgGap ≈ 1000ms → 未被节流；
 * - avgGap ≈ 60000ms → 被 intensive throttling；
 * - 完全没有 `[probe] hidden ...` 行 → visibilitychange 没触发（hide 不联动可见性）。
 *
 * 只在「本进程第一次隐藏」时记录一次，之后沉默，避免污染日志。
 */
import { api } from "../api/invoke";

const TICK_MS = 1000;
const MAX_TICKS = 40;
const HARD_FLUSH_MS = 45_000;

function dayStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

export function installThrottleProbe(): void {
  if (typeof document === "undefined") return;

  let tickTimer: number | null = null;
  let flushTimer: number | null = null;
  let recordedOnce = false;
  let ticks = 0;
  let last = 0;
  let maxGap = 0;
  let sumGap = 0;
  let hiddenAt = 0;
  const lines: string[] = [];

  const stop = () => {
    if (tickTimer !== null) {
      window.clearInterval(tickTimer);
      tickTimer = null;
    }
    if (flushTimer !== null) {
      window.clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const flush = (reason: string) => {
    stop();
    if (lines.length === 0) return;
    const avg = ticks > 0 ? Math.round(sumGap / ticks) : 0;
    const wall = hiddenAt > 0 ? Date.now() - hiddenAt : 0;
    const head =
      `[probe] hidden ticks=${ticks} avgGap=${avg}ms maxGap=${maxGap}ms ` +
      `wall=${wall}ms reason=${reason} visible=${document.visibilityState}`;
    // 落盘失败不报错（探针绝不能影响主流程）
    api.appendHistoryLog(dayStamp(), [head, ...lines]).catch(() => {});
    lines.length = 0;
  };

  const start = () => {
    if (recordedOnce) return;
    recordedOnce = true;
    hiddenAt = Date.now();
    last = hiddenAt;
    tickTimer = window.setInterval(() => {
      const now = Date.now();
      const gap = now - last;
      last = now;
      ticks += 1;
      sumGap += gap;
      if (gap > maxGap) maxGap = gap;
      if (lines.length < 12) lines.push(`[probe] tick ${ticks} gap=${gap}ms`);
      if (ticks >= MAX_TICKS) flush("maxTicks");
    }, TICK_MS);
    // 兜底：被节流时 setInterval 会被压到很稀，靠这个 timeout 收敛结果
    flushTimer = window.setTimeout(() => flush("hardTimeout"), HARD_FLUSH_MS);
  };

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      start();
    } else if (tickTimer !== null) {
      flush("visible");
    }
  });
}
