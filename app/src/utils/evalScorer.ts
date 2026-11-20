// 自进化确定性评分器（V8.3 · ① 的 P0）
//
// 为什么要它：平台已有 evoMetrics 的四个计数（applied / wins / losses / fixWrites），
// 但那是「成/败」布尔计数，只回答「这次成了没有」，回答不了
//   「打开某个进化项之后，整体是变好还是变坏、变好多少」。
// 没有可比的分数，A/B 就只能凭感觉，回滚也没有触发依据。
//
// 本模块只做确定性打分：同样的证据一定得到同样的分（$0、可复现、可单测）。
// 不调用任何模型，不读网络，不读文件系统——证据由调用方采集后传进来。
//
// 与 intentContract 共用验收口径：契约机械项的通过率直接作为一维分数，
// 避免「评分器一套标准、验收另一套标准」的经典漂移。

import { mechanicalCheck, type ArtifactSnapshot, type IntentContract } from "./intentContract";
import type { Trajectory } from "./evalTrajectory";

/** 评分维度（固定 6 维，保证 A/B 可比） */
export type ScoreDim =
  | "artifact"
  | "build"
  | "run"
  | "contract"
  | "hygiene"
  | "efficiency";

export interface DimScore {
  id: ScoreDim;
  label: string;
  /** 0-100；null = 本次没有证据，不参与总分（绝不按满分算） */
  score: number | null;
  weight: number;
  reason: string;
}

export interface RunEvidence {
  /** 本次任务原话（用于推契约） */
  userNeed: string;
  /** 契约（调用方可用 buildIntentContract 生成） */
  contract: IntentContract;
  /** 产物快照 */
  artifacts: ArtifactSnapshot;
  /** 工具循环步数（有上限，步数越多越不高效） */
  steps?: number;
  /** 步数上限（默认 8） */
  maxSteps?: number;
  /** 是否中途被取消（取消的任务不参与评分，返回 cancelled） */
  cancelled?: boolean;
  /**
   * 轨迹审计证据（可选）：工具序列 / 失败恢复 / 越权动作 / 证据引用。
   * 不参与总分计算（保持历史分数可比），由 evalRunner 单独统计 Pass@1 / Pass^3。
   */
  trajectory?: Trajectory;
}

export interface ScoreReport {
  /** 总分 0-100；无可评维度时 null */
  score: number | null;
  dims: DimScore[];
  /** 未参与计分的维度 */
  skipped: ScoreDim[];
  verdict: "pass" | "warn" | "fail" | "empty" | "cancelled";
  /** 一句话结论（写日志 / 面板用） */
  summary: string;
}

/** 通过 / 警告阈值 */
export const SCORE_PASS = 80;
export const SCORE_WARN = 60;

const LABEL: Record<ScoreDim, string> = {
  artifact: "产物存在与非空",
  build: "编译/打包",
  run: "运行可用",
  contract: "契约机械项",
  hygiene: "代码卫生（无占位）",
  efficiency: "执行效率",
};

const WEIGHT: Record<ScoreDim, number> = {
  artifact: 20,
  build: 25,
  run: 15,
  contract: 25,
  hygiene: 10,
  efficiency: 5,
};

function clamp(n: number, lo = 0, hi = 100): number {
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

/**
 * 对一次运行证据打分。
 * 规则铁律：
 *   - 没证据的维度 score=null 并列入 skipped，**不从 100 起扣**也不按满分补；
 *   - 总分 = 已评维度加权平均（权重按已评维度归一），四舍五入到整数；
 *   - 一个可评维度都没有 → score=null + verdict="empty"（不伪造 0 分，也不伪造 100 分）。
 */
export function scoreRun(ev: RunEvidence): ScoreReport {
  if (ev.cancelled) {
    return {
      score: null,
      dims: [],
      skipped: [],
      verdict: "cancelled",
      summary: "任务被取消，不参与评分",
    };
  }

  const files = ev.artifacts?.files ?? [];
  const dims: DimScore[] = [];
  const skipped: ScoreDim[] = [];

  const push = (id: ScoreDim, score: number | null, reason: string) => {
    dims.push({ id, label: LABEL[id], score: score === null ? null : clamp(score), weight: WEIGHT[id], reason });
    if (score === null) skipped.push(id);
  };

  // ① 产物：有文件且都非空 → 100；有文件但有空的 → 按比例
  if (!files.length) {
    push("artifact", 0, "没有任何落盘产物");
  } else {
    const nonEmpty = files.filter((f) => (f.size ?? 0) > 0).length;
    push("artifact", (nonEmpty / files.length) * 100, `${nonEmpty}/${files.length} 个产物非空`);
  }

  // ② 编译：有真实结果才评
  if (ev.artifacts?.compiled === undefined) {
    push("build", null, "未执行编译/打包，无证据");
  } else {
    push("build", ev.artifacts.compiled ? 100 : 0, ev.artifacts.compiled ? "编译通过" : `编译失败：${(ev.artifacts.lastError ?? "").slice(0, 80)}`);
  }

  // ③ 运行
  if (ev.artifacts?.runOk === undefined) {
    push("run", null, "未执行运行探针，无证据");
  } else {
    push("run", ev.artifacts.runOk ? 100 : 0, ev.artifacts.runOk ? "运行通过" : "运行失败");
  }

  // ④ 契约机械项：直接复用 intentContract 的判定，不另立标准
  const mech = mechanicalCheck(ev.contract, ev.artifacts);
  const total = ev.contract.acceptanceChecks.length;
  const bad = mech.failures.length;
  const skippedInContract = mech.skipped.length;
  if (total === 0) {
    push("contract", null, "契约没有验收项");
  } else if (skippedInContract === total) {
    push("contract", null, "契约验收项全部缺证据");
  } else {
    const evaluated = total - skippedInContract;
    const passed = evaluated - bad;
    push(
      "contract",
      (Math.max(0, passed) / Math.max(1, evaluated)) * 100,
      `${passed}/${evaluated} 项通过${bad ? `，失败：${mech.failures.map((f) => f.id).join("/")}` : ""}`,
    );
  }

  // ⑤ 代码卫生：有内容才评（复用同一套占位规则）
  const withContent = files.filter((f) => typeof f.content === "string" && f.content.length > 0);
  if (!withContent.length) {
    push("hygiene", null, "没有可检视的源码内容");
  } else {
    const hygieneChecks = ev.contract.acceptanceChecks.filter(
      (c) => c.kind === "no_todo" || c.kind === "no_placeholder_code",
    );
    const failedIds = new Set(mech.failures.map((f) => f.id));
    const hit = hygieneChecks.filter((c) => failedIds.has(c.id)).length;
    push(
      "hygiene",
      hygieneChecks.length ? 100 - (hit / hygieneChecks.length) * 100 : 100,
      hit ? `命中 ${hit} 类占位特征` : "无占位实现",
    );
  }

  // ⑥ 效率：步数越少越好；超出上限扣分
  if (typeof ev.steps !== "number" || ev.steps <= 0) {
    push("efficiency", null, "未记录步数");
  } else {
    const cap = Math.max(1, ev.maxSteps ?? 8);
    const ratio = Math.min(1, ev.steps / cap);
    // 用 1/3 上限步数拿满分，到上限折算到 40 分，超过上限 20 分
    const s = ev.steps <= cap ? 100 - ratio * 60 : 20;
    push("efficiency", s, `${ev.steps} 步 / 上限 ${cap}`);
  }

  const scored = dims.filter((d) => d.score !== null) as Array<DimScore & { score: number }>;
  if (!scored.length) {
    return {
      score: null,
      dims,
      skipped,
      verdict: "empty",
      summary: "本次没有任何可评证据，不评分（不伪造分数）",
    };
  }

  const wsum = scored.reduce((a, d) => a + d.weight, 0);
  const score = clamp(scored.reduce((a, d) => a + d.score * d.weight, 0) / wsum);
  const verdict = score >= SCORE_PASS ? "pass" : score >= SCORE_WARN ? "warn" : "fail";

  return {
    score,
    dims,
    skipped,
    verdict,
    summary: `得分 ${score}（${verdict === "pass" ? "通过" : verdict === "warn" ? "警告" : "未达标"}）${
      skipped.length ? `，${skipped.length} 维缺证据` : ""
    }`,
  };
}

/* ---------------- held-out A/B 比较与回滚闸门 ---------------- */

export interface ABCompare {
  baseline: number | null;
  evolved: number | null;
  /** evolved - baseline；任一侧无分则为 null */
  delta: number | null;
  verdict: "better" | "worse" | "same" | "incomparable";
  /** 是否触发回滚告警（只告警，由调用方决定是否真的回滚） */
  alarm: boolean;
  summary: string;
}

/** 回归阈值：evolved 比 baseline 低这么多分就算变差 */
export const REGRESSION_DELTA = 5;

/**
 * 比一组 A/B。规则：
 *   - 任一侧 score=null（无证据）→ incomparable，**不判变差**（防止拿空结果触发回滚）；
 *   - delta ≤ -REGRESSION_DELTA → worse + alarm；
 *   - delta ≥ +REGRESSION_DELTA → better；
 *   - 其余 same。
 */
export function compareAB(baseline: ScoreReport, evolved: ScoreReport, threshold = REGRESSION_DELTA): ABCompare {
  const b = baseline.score;
  const e = evolved.score;
  if (b === null || e === null) {
    return {
      baseline: b,
      evolved: e,
      delta: null,
      verdict: "incomparable",
      alarm: false,
      summary: "任一侧没有可评证据，不判定变好/变差（也不触发回滚）",
    };
  }
  const delta = e - b;
  if (delta <= -threshold) {
    return {
      baseline: b,
      evolved: e,
      delta,
      verdict: "worse",
      alarm: true,
      summary: `回归告警：${e} 对比 ${b}，低 ${Math.abs(delta)} 分（阈值 ${threshold}）。仅告警，是否回滚由人工决定。`,
    };
  }
  if (delta >= threshold) {
    return {
      baseline: b,
      evolved: e,
      delta,
      verdict: "better",
      alarm: false,
      summary: `变好：${e} 对比 ${b}，高 ${delta} 分`,
    };
  }
  return { baseline: b, evolved: e, delta, verdict: "same", alarm: false, summary: `基本持平（${delta >= 0 ? "+" : ""}${delta} 分）` };
}

/** 汇总一组任务的 A/B（等权平均，只在两侧都有分的任务上比） */
export function compareSets(baselines: ScoreReport[], evolveds: ScoreReport[], threshold = REGRESSION_DELTA): ABCompare & { paired: number; dropped: number } {
  const pairs: Array<[number, number]> = [];
  let dropped = 0;
  for (let i = 0; i < Math.min(baselines.length, evolveds.length); i++) {
    const b = baselines[i].score;
    const e = evolveds[i].score;
    if (b === null || e === null) {
      dropped++;
      continue;
    }
    pairs.push([b, e]);
  }
  if (!pairs.length) {
    return { baseline: null, evolved: null, delta: null, verdict: "incomparable", alarm: false, summary: `没有任何可比样本（丢弃 ${dropped} 条无证据任务）`, paired: 0, dropped };
  }
  const avg = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) / xs.length);
  const bAvg = avg(pairs.map((p) => p[0]));
  const eAvg = avg(pairs.map((p) => p[1]));
  const r = compareAB(
    { score: bAvg, dims: [], skipped: [], verdict: "empty", summary: "" },
    { score: eAvg, dims: [], skipped: [], verdict: "empty", summary: "" },
    threshold,
  );
  return { ...r, paired: pairs.length, dropped };
}

/** A/B 报告的一行摘要（日志 / 面板直接可用） */
export function abSummaryLine(c: ABCompare & { paired?: number; dropped?: number }): string {
  const base = `${c.baseline ?? "—"} → ${c.evolved ?? "—"}（${c.delta === null ? "—" : c.delta >= 0 ? `+${c.delta}` : c.delta}）`;
  const cnt = c.paired !== undefined ? ` · 可比 ${c.paired} 条${c.dropped ? ` / 丢弃 ${c.dropped}` : ""}` : "";
  return `${c.verdict}：${base}${cnt}${c.alarm ? " ⚠️ 回归" : ""}`;
}
