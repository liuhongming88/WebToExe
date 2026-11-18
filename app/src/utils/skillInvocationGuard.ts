// 技能调用分层守卫（融入 mattpocock/skills 的 "user-invoked 编排 / model-invoked 纪律，
// 且 user 层永不调用另一个 user 层" 不变量）。
//
// 为什么需要：平台里存在两类「技能/工具」——
//   · 编排层（user）：由用户意图触发、负责组织其它步骤，如组合技能组装、插件调用、技能自组装；
//   · 纪律层（model）：可被模型在工具循环里自动调用的原子工具，如 read_file / write_file / tdd / grep。
// 若编排层能互相嵌套调用（组合技能 A 调 组合技能 B、插件里再 assemble 一个组合技能），
// 就会出现循环/重复执行/权限绕过。这里用一个纯函数守卫把不变量固化成可执行断言。
//
// 约束：零依赖、无 Pinia（测试环境可直接跑）；不改动豆包活跃带文件。

/** 调用层：user=编排层（用户意图触发、可编排他人）；model=纪律层（模型自动调用的原子工具） */
export type InvocationLayer = "user" | "model";

/** 编排层工具/动作名（user-invoked）：这些动作负责组织步骤，不允许彼此嵌套调用 */
export const ORCHESTRATOR_ACTIONS = new Set<string>([
  "assemble_combo_skill", // 组合技能组装
  "auto_assemble_combo", // 自动技能自组装
  "invoke_plugin", // 模型调插件（插件是一段独立工作流 = 编排层）
  "scavenge_skill", // 自主吞噬安装外部技能
  "run_employee", // @员工派单（员工是一段独立工作流）
  "dispatch", // 总控派单
]);

/** 调用上下文：from = 当前正在执行的动作；stack = 尚未返回的调用栈（含 from） */
export interface InvocationContext {
  from: InvocationLayer;
  fromName?: string;
  /** 调用栈快照，栈顶是最近一次调用（只读约定：守卫不改它） */
  stack?: readonly string[];
}

export interface InvocationVerdict {
  allowed: boolean;
  reason?: string;
}

/** 判定一个工具名属于哪一层：编排层集合内 = user，其余 = model */
export function layerOf(toolName: string): InvocationLayer {
  return ORCHESTRATOR_ACTIONS.has(toolName) ? "user" : "model";
}

/**
 * 核心不变量守卫：断言 from 可以调用目标动作。
 *
 * 规则：
 *   1. model（纪律层）可调任何层——原子工具是叶子，模型调插件是被允许的入口；
 *   2. user（编排层）只能调 model（纪律层），**不能调另一个 user 编排层**；
 *   3. 额外用调用栈兜底：若目标动作名已在栈中出现，判为循环调用，一律拒绝
 *      （防止 user→model→user 这类跨层环路）。
 */
export function assertInvocation(target: string, ctx: InvocationContext): InvocationVerdict {
  const targetLayer = layerOf(target);
  const fromName = ctx.fromName ?? "(unknown)";

  // 规则 3：调用栈环路检测（对 user 层尤其重要）
  const stack = ctx.stack ?? [];
  if (stack.includes(target)) {
    return {
      allowed: false,
      reason: `检测到循环调用：${fromName} → ${target}（${target} 已在调用栈中）`,
    };
  }

  // 规则 2：user 层不可互调
  if (ctx.from === "user" && targetLayer === "user") {
    return {
      allowed: false,
      reason: `编排层不可互调：${fromName}(user) 不能调用 ${target}(user)，只可调用纪律层原子工具`,
    };
  }

  return { allowed: true };
}

/** 批量版本：按顺序推演一串调用，返回第一个被拒的下标（无拒绝返回 -1） */
export function firstIllegalCall(
  names: string[],
  initial: InvocationLayer = "model",
): number {
  const stack: string[] = [];
  let from: InvocationLayer = initial;
  let fromName = "(root)";
  for (const name of names) {
    const verdict = assertInvocation(name, { from, fromName, stack });
    if (!verdict.allowed) return stack.length;
    stack.push(name);
    from = layerOf(name);
    fromName = name;
    // 纪律层是叶子，执行完即出栈；编排层保持入栈直到其工作流结束（简化：此处只保留最近一个 user）
    if (from === "model") {
      stack.length = 0;
      from = "model";
      fromName = "(root)";
    }
  }
  return -1;
}
