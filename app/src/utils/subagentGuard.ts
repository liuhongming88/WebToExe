// 子代理资源级权限 + 递归护栏（#7）。
//
// 解决的问题：多步骤任务里「子代理」（执行员工/专家/副脑 LLM）在单步内可无限调用工具，
// 也可能被 @员工 嵌套派发无限加深。白名单 + 目录锁（executeTool 里已有）只约束「能调什么」，
// 不约束「调多少次 / 多深 / 并发几路」。
//
// 设计约束：纯函数 + 类型、零 Pinia / 零 IPC，可在 node 测试环境直接跑。
// 三把尺子对齐 AGENTS.md §5（完整性 / 死引用 / 调用点闭合）：
//   · 步数上限：taskGraph.MAX_TASK_RUN_STEPS=8 已在 validateTaskGraph 强制，本模块不重复；
//   · 并发限流：单轮模型 tool_calls 里并行只读工具批超过上限时**拆分**（限流不拒绝）；
//   · 递归护栏：@员工 / @专家 嵌套派发深度超限时 fail-closed（拒绝）。
//
// 分两个纯函数，语义不同：
//   · splitParallelBatch：并发是「安全优化」，超限拆小批，绝不拒绝（避免误伤合法只读批）；
//   · enforceDispatchDepth：递归是「失控风险」，超限 fail-closed（拒绝），与并发不同。
//
// 预算来源：调用方注入（来自 L6 内核 quota / 角色默认），本模块只做裁决不读配置。

/** 单轮模型 tool_calls 里并行只读工具的最大并发（一次 LLM 响应里的并行批上限） */
export const MAX_PARALLEL_READONLY = 3;

/** @员工 / @专家 嵌套派发最大深度（0 = 顶层总控派发） */
export const MAX_DISPATCH_DEPTH = 2;

/** 递归护栏裁决 */
export interface DispatchDepthVerdict {
  /** true = 深度在允许范围内可推进；false = 超限必须 fail-closed */
  ok: boolean;
  /** 超限时的人类可读原因（写入 step.blockedReason / dispatchReject） */
  reason?: string;
  /** 超限时建议的 stopReason（调度器用 blocked） */
  stopReason?: "blocked";
}

/**
 * 递归护栏（fail-closed）：@员工 / @专家 嵌套派发进入前先过深度闸门。
 * depth=0 是顶层用户派发；每次 @员工 路由再调 dispatch 时 depth+1。
 */
export function enforceDispatchDepth(depth: number, maxDepth: number = MAX_DISPATCH_DEPTH): DispatchDepthVerdict {
  if (depth > maxDepth) {
    return {
      ok: false,
      stopReason: "blocked",
      reason: `子代理派发深度 ${depth} 超过上限 ${maxDepth}，已 fail-closed 阻止递归失控`,
    };
  }
  return { ok: true };
}

/**
 * 并发限流（限流不拒绝）：把一轮并行的只读工具调用拆成不超过 maxParallel 的小批。
 * 这是「安全优化」——并行只读工具（list_dir/read_file/grep）并发只是提速，
 * 超限时拆开顺序执行即可，绝不 fail-closed（否则会误伤一次合法的大批量读取）。
 *
 * 纯函数，返回分片数组；batch.length <= maxParallel 时原样返回单片。
 */
export function splitParallelBatch<T>(batch: readonly T[], maxParallel: number = MAX_PARALLEL_READONLY): T[][] {
  if (!(maxParallel > 0)) return [batch as T[]];
  const out: T[][] = [];
  for (let i = 0; i < batch.length; i += maxParallel) {
    out.push(batch.slice(i, i + maxParallel));
  }
  return out.length ? out : [[]];
}
