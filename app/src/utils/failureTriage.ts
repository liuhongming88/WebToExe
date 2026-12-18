// 失败归因 → 换做法 → 策略战绩（纯函数，可单测）。
//
// 现状：`stop()` 里只有「是不是瞬态」两分法，瞬态就原样重试两次——网络超时和
// 「模型没按格式给码」被同样对待，重试只是把同一个坑再踩一遍，也不会积累任何经验。
// 这里补三层：
//   ① 归因：把失败文本落到 4 类（超时 / 模型 / 参数 / 环境），归不进去就 unknown；
//   ② 换做法：同一类失败第二次不再原样重试，而是给出针对性做法（明确要完整代码 /
//      先核对参数 / 直接停手报告缺什么）；
//   ③ 战绩：按归因累计「试了几次、赢了几次」，让人能看到哪类失败重试是白费。
// 只做判定与统计，不碰流水线本身；接线在 stores/agent.ts 的 stop()。

export type FailureKind = "timeout" | "model" | "param" | "env" | "unknown";

/** 归因规则：顺序即优先级（超时/网络先判，避免「连接失败」被当成格式问题） */
const RULES: { kind: FailureKind; re: RegExp }[] = [
  { kind: "timeout", re: /超时|timeout|timed out|中断|断流|未响应|连接失败|网络|429|502|503|504|ECONNRESET|ECONNREFUSED/i },
  { kind: "model", re: /未输出代码|未找到代码块|格式|截断|抓取|解析失败|JSON|乱码|复读/i },
  { kind: "param", re: /参数|缺少|非法|不合法|invalid argument|EINVAL|路径不存在/i },
  { kind: "env", re: /未安装|找不到|not found|ENOENT|依赖|工具链|缺少编译器|no such file/i },
];

/** 失败归因（纯函数）：空文本 / 归不进去 → unknown */
export function classifyFailure(text: string): FailureKind {
  const t = String(text ?? "");
  if (!t.trim()) return "unknown";
  for (const r of RULES) if (r.re.test(t)) return r.kind;
  return "unknown";
}

export interface TriagePlan {
  kind: FailureKind;
  /** 第几次尝试（1 起） */
  attempt: number;
  /** retry=原样再试；switch=换做法再试；stop=不再自动重试 */
  action: "retry" | "switch" | "stop";
  /** 一句人话建议（写进状态栏 / 日志） */
  advice: string;
}

/** 每类失败的做法建议：第一次与第二次不同，环境缺失直接停手 */
const ADVICE: Record<FailureKind, [string, string]> = {
  timeout: ["网络瞬态，原样重试一次", "仍超时：换网页通道 / 缩小任务后再试"],
  model: ["模型没按格式给码：重试时明确要求「完整单文件代码 + 先给结论」", "仍不合约：换小步骤（先只要 HTML 骨架）再补功能"],
  param: ["先核对工具参数与路径，再重试", "仍不对：先用只读工具探测真实路径，再执行"],
  env: ["环境缺依赖，重试无用：直接报告缺什么", "环境缺依赖，重试无用：直接报告缺什么"],
  unknown: ["原因不明，原样重试一次", "仍失败：停手并附原始报错"],
};

/**
 * 重试计划（纯函数）：
 *   - env 类：重试必败 → 一律 stop（省一轮必然失败的等待）；
 *   - 第 1 次：timeout/unknown 原样重试，model/param 直接换做法；
 *   - 第 2 次：换做法再试一次（与第一次建议不同）；
 *   - 第 3 次起：stop（不把同一个坑踩第三遍）。
 */
export function planRetry(kind: FailureKind, attempt: number, maxAttempts = 2): TriagePlan {
  const n = Math.max(1, Math.floor(attempt) || 1);
  const [first, second] = ADVICE[kind] ?? ADVICE.unknown;
  if (kind === "env") return { kind, attempt: n, action: "stop", advice: first };
  if (n > maxAttempts) return { kind, attempt: n, action: "stop", advice: second };
  if (n === 1) {
    const action = kind === "timeout" || kind === "unknown" ? "retry" : "switch";
    return { kind, attempt: n, action, advice: first };
  }
  return { kind, attempt: n, action: "switch", advice: second };
}

export interface StrategyStat {
  tries: number;
  wins: number;
}

export type StrategyStats = Partial<Record<FailureKind, StrategyStat>>;

/** 记一笔策略战绩（纯函数，返回新对象）：won=true 表示这次重试最后救回来了 */
export function noteStrategy(stats: StrategyStats, kind: FailureKind, won: boolean): StrategyStats {
  const prev = stats[kind] ?? { tries: 0, wins: 0 };
  return {
    ...stats,
    [kind]: {
      tries: won ? prev.tries : prev.tries + 1,
      wins: won ? prev.wins + 1 : prev.wins,
    },
  };
}

/** 战绩一行文案：`timeout 3 试 2 胜`（没有记录返回空串，不硬撑一行 0） */
export function formatStrategyLine(stats: StrategyStats, kind: FailureKind): string {
  const s = stats[kind];
  if (!s || (s.tries === 0 && s.wins === 0)) return "";
  return `${kind} ${s.tries} 试 ${s.wins} 胜`;
}

const LS_STRATEGY = "webtoexe.strategy.stats";

/** 读战绩（损坏当空，绝不阻断流水线） */
export function readStrategyStats(): StrategyStats {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_STRATEGY) ?? "{}");
    return raw && typeof raw === "object" ? (raw as StrategyStats) : {};
  } catch {
    return {};
  }
}

/** 落盘战绩（失败静默：统计不该影响任务） */
export function saveStrategyStats(stats: StrategyStats): void {
  try {
    localStorage.setItem(LS_STRATEGY, JSON.stringify(stats));
  } catch {
    // 存储失败不影响本次任务
  }
}
