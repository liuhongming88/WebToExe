// L7 · 缺口 #4：Eval 自动化 + 结果回流调度
//
// 过去：设置页有个「跑评测」按钮，考卷版本变了也不会自动跑，跑了也不回流 —— 等于空转。
// 现在两条闭环：
//   ① 版本变更（考卷 hash 变化）→ 后台自动跑一条样卷（baseline/evolved 各一次），
//      成功失败都记账，同一版本只跑一次，绝不重复烧额度；
//   ② 结果写进调度策略：evolved 明显更好时，生产生成链路自动带上「架构大师」强化提示；
//      没有证据 / evolved 更差时保持原行为，不冒险。
//
// 只评生成侧（不跑编译/运行），与 `evalRunTask` 的诚实边界一致。

import { EVAL_TASKS, taskSetHash } from "./evalTaskset";
import { makeDevRunTask } from "./evalRunTask";
import type { ABCompare } from "./evalScorer";

const AUTO_KEY = "__wte_eval_auto";
const FEEDBACK_KEY = "__wte_eval_feedback";

export interface EvalFeedback {
  /** 考卷指纹（版本 + prompt hash） */
  hash: string;
  at: number;
  baseline: number | null;
  evolved: number | null;
  delta: number | null;
  verdict: string;
  preferEvolved: boolean;
  reason: string;
  source: "auto" | "manual";
}

interface AutoMark {
  hash: string;
  at: number;
  ran: boolean;
}

interface LogSink {
  push(category: string, message: string, level?: string): void;
}

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 持久化失败不影响本轮 */
  }
}

export function readEvalFeedback(): EvalFeedback | null {
  const fb = readJson<EvalFeedback>(FEEDBACK_KEY);
  return fb && typeof fb.hash === "string" ? fb : null;
}

export function writeEvalFeedback(fb: EvalFeedback): void {
  writeJson(FEEDBACK_KEY, fb);
}

/**
 * 调度偏置：只有「evolved 比 baseline 至少高 2 分」才启用强化提示。
 * 没有证据、不可比、evolved 更差，一律保持原行为。
 */
export function evalScheduleBias(): { preferEvolved: boolean; reason: string } {
  const fb = readEvalFeedback();
  if (!fb) return { preferEvolved: false, reason: "无 Eval 证据" };
  if (fb.hash !== taskSetHash()) {
    return { preferEvolved: false, reason: "考卷已变更，旧 Eval 结论作废" };
  }
  // 以分数为准重算，避免旧布尔值/手工写入导致误启用
  const better =
    fb.baseline !== null && fb.evolved !== null && fb.evolved - fb.baseline >= 2;
  if (!better) {
    return { preferEvolved: false, reason: fb.reason || "Eval 未证明 evolved 更优" };
  }
  return { preferEvolved: true, reason: fb.reason };
}

/**
 * 把 A/B 比对结果翻译成调度反馈（纯函数，便于单测）。
 * 唯一启用条件：两侧都有分，且 evolved 至少高 2 分。
 */
export function buildFeedbackFromCompare(
  hash: string,
  cmp: ABCompare | null,
  source: EvalFeedback["source"] = "auto",
): EvalFeedback {
  const baseline = cmp?.baseline ?? null;
  const evolved = cmp?.evolved ?? null;
  const delta = cmp?.delta ?? null;
  const preferEvolved =
    baseline !== null && evolved !== null && evolved - baseline >= 2;
  const reason = preferEvolved
    ? `Eval 回流：evolved ${evolved} > baseline ${baseline}（Δ+${evolved - baseline}），启用强化生成`
    : cmp
      ? `Eval 回流：${cmp.verdict}（Δ${delta ?? "n/a"}），保持原调度`
      : "Eval 回流：样本未齐，保持原调度";
  return {
    hash,
    at: Date.now(),
    baseline,
    evolved,
    delta,
    verdict: cmp?.verdict ?? "incomparable",
    preferEvolved,
    reason,
    source,
  };
}

let autoRunning = false;

/**
 * 版本变更后自动补跑样卷（同一 hash 只跑一次）。
 * 返回本次或已存在的反馈；未开启开发者模式 / 无 Tauri / 已在跑时返回 null。
 */
export async function maybeAutoEval(log?: LogSink): Promise<EvalFeedback | null> {
  // 单测环境绝不自动打真实模型（会污染用例并烧额度）
  if ((import.meta as unknown as { env?: { MODE?: string } }).env?.MODE === "test") {
    return null;
  }
  if (autoRunning) return null;
  const hash = taskSetHash();
  const mark = readJson<AutoMark>(AUTO_KEY);
  if (mark?.hash === hash && mark.ran) {
    return readEvalFeedback();
  }

  autoRunning = true;
  try {
    // 自动评测会真实调用模型：只在开发者模式（用户已显式选择 API 直连）下执行。
    const { useDevmodeStore } = await import("../stores/devmode");
    let enabled = false;
    try {
      enabled = !!useDevmodeStore().enabled;
    } catch {
      enabled = false;
    }
    if (!enabled) {
      // 不标记 ran：用户之后打开开发者模式，同一版本仍会补跑一次
      return null;
    }

    const task = EVAL_TASKS[0];
    if (!task) return null;
    log?.push("ORCHESTRATOR", `🧪 Eval 自动补跑（考卷 ${hash}）：${task.id} × baseline/evolved`, "info");
    const { useEvalRunnerStore } = await import("../stores/evalRunner");
    const runner = useEvalRunnerStore();
    const result = await runner.runSuite({
      tasks: [task],
      runTask: makeDevRunTask(),
      onProgress: (line) => log?.push("ORCHESTRATOR", `[EVAL] ${line}`, "info"),
    });
    // 已在跑别的评测 → 本轮没真正执行，不标记 ran，下次还会补
    if (result.ran === 0) return null;
    const fb = buildFeedbackFromCompare(hash, result.compare, "auto");
    writeEvalFeedback(fb);
    writeJson(AUTO_KEY, { hash, at: fb.at, ran: true } satisfies AutoMark);
    log?.push("ORCHESTRATOR", `🧪 ${fb.reason}`, fb.preferEvolved ? "ok" : "warn");
    return fb;
  } catch (e) {
    // 自动评测失败不阻断主流程；标记已尝试，避免每次启动都重试烧额度
    const fb: EvalFeedback = {
      hash,
      at: Date.now(),
      baseline: null,
      evolved: null,
      delta: null,
      verdict: "error",
      preferEvolved: false,
      reason: `Eval 自动补跑失败：${e instanceof Error ? e.message : String(e)}`,
      source: "auto",
    };
    writeEvalFeedback(fb);
    writeJson(AUTO_KEY, { hash, at: fb.at, ran: true } satisfies AutoMark);
    log?.push("ORCHESTRATOR", `🧪 ${fb.reason}（不阻断本轮任务）`, "warn");
    return fb;
  } finally {
    autoRunning = false;
  }
}

/** 测试 / 设置页用：清空自动评测标记与反馈 */
export function resetEvalPolicy(): void {
  try {
    localStorage.removeItem(AUTO_KEY);
    localStorage.removeItem(FEEDBACK_KEY);
  } catch {
    /* ignore */
  }
}
