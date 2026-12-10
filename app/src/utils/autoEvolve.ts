// L7 启动自动进化（平台跑起来后自动触发）：
//   启动 → 自检（开发者自举已开 + 源码已绑定 + git/cargo/node 就绪）→ 找真实缺口信号
//   → 自动跑隔离舱回路（只改影子沙箱、只到编译通过）→ 应用前仍由人类授权。
//
// 安全与成本边界：
//   - 普通用户（未开开发者自举模式）永远不会触发；
//   - 24 小时内最多自动跑一轮，同一目标不重复烧额度；
//   - 没有任何缺口信号就只「待命」，绝不盲目改码；
//   - 只调用 evolve.autoRun(brief, false)，不会自动 cargo test / 出包 / 应用补丁。

import type { EvolveLastAuto, EvolveSession } from "../api/types";
import { readEvalFeedback } from "./evalPolicy";
import { taskSetHash } from "./evalTaskset";

const KEY = "__wte_auto_evolve";
const DAY_MS = 24 * 60 * 60 * 1000;

export interface AutoEvolveConfig {
  /** 开关：默认开，但整体还要求「开发者自举模式」已开（那是用户的显式授权） */
  enabled: boolean;
  /** 最近一次自动触发时间（毫秒） */
  lastAt: number;
  /** 最近一次自动触发的目标指纹，用于避免同题连跑 */
  lastKey: string;
}

export function readAutoEvolveConfig(): AutoEvolveConfig {
  const def: AutoEvolveConfig = { enabled: true, lastAt: 0, lastKey: "" };
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return def;
    const p = JSON.parse(raw) as Partial<AutoEvolveConfig>;
    return {
      enabled: p.enabled !== false,
      lastAt: Number(p.lastAt) || 0,
      lastKey: typeof p.lastKey === "string" ? p.lastKey : "",
    };
  } catch {
    return def;
  }
}

export function writeAutoEvolveConfig(patch: Partial<AutoEvolveConfig>): AutoEvolveConfig {
  const next = { ...readAutoEvolveConfig(), ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* 持久化失败不影响本轮 */
  }
  return next;
}

export function resetAutoEvolveConfig(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

export type AutoEvolveSource = "resume" | "retry" | "eval";

export interface AutoEvolvePlan {
  brief: string;
  /** 目标指纹（同 key 24h 内不重复跑） */
  key: string;
  source: AutoEvolveSource;
}

export interface AutoEvolveSignals {
  session?: Pick<EvolveSession, "id" | "state" | "brief" | "error"> | null;
  lastAuto?: Pick<EvolveLastAuto, "sessionId" | "brief" | "ok" | "lastError"> | null;
  /** Eval 回归：evolved 比 baseline 至少低 2 分 */
  evalRegression?: { hash: string; delta: number; reason: string } | null;
}

/** 活跃态：进程异常退出后沙箱还在的会话，启动时应自动续跑。 */
const ACTIVE_STATES = new Set(["cloning", "mutating", "compiling", "testing", "packaging"]);

/** 会话是否因「影子沙箱丢失」被自愈作废——这种目标重试也是白跑，必须跳过。 */
function isLostSandbox(msg: string | null | undefined): boolean {
  return !!msg && /沙箱已丢失|影子沙箱不存在/.test(msg);
}

/**
 * 纯决策：给定真实信号，产出本轮要不要自动进化、跑什么目标。
 * 优先级：续跑未完成 → 重试上次失败 → 修复 Eval 回归；无信号返回 null（只待命）。
 */
export function planAutoEvolve(sig: AutoEvolveSignals): AutoEvolvePlan | null {
  const s = sig.session;
  const la = sig.lastAuto;
  // 会话状态停在 mutating 不代表没跑完：模型已 finish（lastAuto.ok 且同一会话）就是完成了，
  // 不能每次启动都把它当「断点」再跑一遍，白烧额度。
  const finishedOk = !!s && !!la && la.sessionId === s.id && la.ok;
  if (s && !finishedOk && ACTIVE_STATES.has(s.state) && s.brief.trim() && !isLostSandbox(s.error)) {
    return {
      brief: s.brief.trim(),
      key: `resume:${s.id}`,
      source: "resume",
    };
  }
  if (s && s.state === "failed" && s.brief.trim() && !isLostSandbox(s.error)) {
    return {
      brief: s.brief.trim(),
      key: `retry:${s.brief.trim()}`,
      source: "retry",
    };
  }
  if (la && !la.ok && la.brief.trim() && la.lastError && !isLostSandbox(la.lastError)) {
    return {
      brief: la.brief.trim(),
      key: `retry:${la.brief.trim()}`,
      source: "retry",
    };
  }
  const reg = sig.evalRegression;
  if (reg && reg.delta <= -2) {
    const brief =
      `修复评测回归：evolved 比 baseline 低 ${Math.abs(reg.delta)} 分（${reg.reason}）。` +
      "请检查 app/src/utils/evalRunTask.ts 的 persona 注入与 app/src/stores/devmode.ts 的生成链路，" +
      "定位回归原因并给出最小修复。";
    return { brief, key: `eval:${reg.hash}:${reg.delta}`, source: "eval" };
  }
  return null;
}

export interface AutoEvolveOutcome {
  ran: boolean;
  plan: AutoEvolvePlan | null;
  reason: string;
}

interface LogSink {
  push(category: string, message: string, level?: string): void;
}

let running = false;

/**
 * 启动自检入口（App.vue 在首帧后调用）。
 * 返回本轮决策，便于日志与单测断言；只有 `ran=true` 时后台已经真的开跑。
 */
export async function maybeAutoEvolve(log?: LogSink): Promise<AutoEvolveOutcome> {
  const skip = (reason: string): AutoEvolveOutcome => {
    log?.push("EVOLVE", `🧬 自动进化待命：${reason}`, "info");
    return { ran: false, plan: null, reason };
  };

  // 单测环境绝不打真实模型 / 不碰 IPC
  if ((import.meta as unknown as { env?: { MODE?: string } }).env?.MODE === "test") {
    return { ran: false, plan: null, reason: "test 环境跳过" };
  }
  if (running) return { ran: false, plan: null, reason: "已有一轮自动进化决策在跑" };

  const cfg = readAutoEvolveConfig();
  if (!cfg.enabled) return skip("自动进化开关已关闭");

  running = true;
  try {
    // 延迟到首帧后执行：避免与启动动画 / 工具链刷新抢资源
    const { useBootstrapStore } = await import("../stores/bootstrap");
    const boot = useBootstrapStore();
    if (!boot.ready) return skip("未开启开发者自举模式或未绑定源码目录");

    const { useEvolveStore } = await import("../stores/evolve");
    const evolve = useEvolveStore();
    if (evolve.busy) return skip("已有一轮进化在跑");

    const pf = await evolve.refreshPreflight();
    if (!pf?.canAutoRun) {
      return skip(`环境未就绪：${(pf?.blockers ?? ["预检失败"]).join("；")}`);
    }
    // 预检只给状态摘要；决策还需要会话 error 与上次自动收尾的完整字段。
    await evolve.refreshStatus();
    await evolve.loadLastAuto();

    const now = Date.now();
    if (cfg.lastAt > 0 && now - cfg.lastAt < DAY_MS) {
      return skip("24 小时内已自动跑过一轮");
    }

    // Eval 回归信号（与 evalPolicy 同一份 localStorage 反馈）
    const fb = readEvalFeedback();
    const regression =
      fb && fb.hash === taskSetHash() && fb.baseline !== null && fb.evolved !== null
        ? (() => {
            const delta = fb.evolved! - fb.baseline!;
            return delta <= -2 ? { hash: fb.hash, delta, reason: fb.reason } : null;
          })()
        : null;

    const plan = planAutoEvolve({
      session: evolve.session,
      lastAuto: evolve.lastAuto,
      evalRegression: regression,
    });
    if (!plan) return skip("本轮没有可执行的缺口信号");

    // 先记账再跑：即使本轮失败也不会每次启动重试烧额度
    writeAutoEvolveConfig({ lastAt: now, lastKey: plan.key });
    log?.push(
      "EVOLVE",
      `🧬 启动自动进化（${plan.source}）：${plan.brief}（仅改影子沙箱，应用仍需人类授权）`,
      "info",
    );
    // 不 auto_finish：先把「定位→改码→编译通过」跑扎实，测试/出包留给面板按需触发
    void evolve.autoRun(plan.brief, false);
    return { ran: true, plan, reason: "已发起自动进化" };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return skip(`自检异常：${msg}`);
  } finally {
    running = false;
  }
}
