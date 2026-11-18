// 并发任务图状态机（融入 mattpocock/skills 的 wayfinder：HITL/AFK + claim + fog-of-war + 任务图 blocker 边）。
//
// 解决什么：多 agent 并发拆任务时，两个 worker 可能同时抢到同一张票、或在信息不完整时
// 画出根本还不存在的子任务。wayfinder 的三条纪律正好对症：
//   · claim（assignee 即认领）：先到先得、原子占位，杜绝并发写同一张票；
//   · fog of war（战争迷雾）：只暴露看得见的节点，看不清的先不画（discoveredOnly）；
//   · 任务图 blocker 边 + ready frontier：依赖全 done 且未认领的票才进入可领前沿。
//   · HITL / AFK：人在环(HITL)的票必须等人回答，离环(AFK)的票子代理可自走。
//
// 设计约束：纯函数 + 类型、零 Pinia / 零 IPC 依赖，可在 node 测试环境直接跑；
// 不改 orchestrator.ts / employee.ts / office.ts / watchtower.ts（并行任务活跃带）。

/** 票类型（对齐 wayfinder 的标签） */
export type TaskType = "research" | "prototype" | "grilling" | "task";
/** HITL = 需要人在环回答；AFK = 子代理可离环自行推进 */
export type HitlAfk = "HITL" | "AFK";
/** 票状态机：discovered → ready → claimed → done（blocked 是 ready 的前置派生态） */
export type TaskStatus = "discovered" | "ready" | "claimed" | "blocked" | "done";

export interface TaskNode {
  id: string;
  /** 这张票要回答的问题（wayfinder 票体只有 ## Question） */
  question: string;
  type: TaskType;
  hitlAfk: HitlAfk;
  status: TaskStatus;
  /** 认领者：null = 无人认领； claim 后填 worker id */
  assignee: string | null;
  /** 阻塞本票的前置票 id（全部 done 才解锁） */
  blockers: string[];
  /** 战争迷雾：本票对哪些 viewer 可见（空集 = 对所有人可见） */
  visibility: Set<string>;
}

/** 不可变克隆一张票（Set 也要复制，避免共享引用导致状态污染） */
function clone(node: TaskNode): TaskNode {
  return { ...node, blockers: [...node.blockers], visibility: new Set(node.visibility) };
}

/**
 * 原子认领：仅当票处于 ready、无人认领、且对 worker 可见时成功。
 * - 先到先得：并发下第二个 claim 会因 assignee 已被占而失败（返回原数组、不改状态）；
 * - HITL 票也可被认领，但是否可推进由 availableFrontier 的 HITL 就绪规则控制。
 */
export function claim(
  nodes: readonly TaskNode[],
  id: string,
  worker: string,
): { nodes: TaskNode[]; ok: boolean; reason?: string } {
  const target = nodes.find((n) => n.id === id);
  if (!target) return { nodes: nodes.map(clone), ok: false, reason: `票不存在：${id}` };
  if (target.status === "claimed" && target.assignee) {
    return {
      nodes: nodes.map(clone),
      ok: false,
      reason: `票已被 ${target.assignee} 认领`,
    };
  }
  if (target.status === "done") {
    return { nodes: nodes.map(clone), ok: false, reason: `票已完成：${id}` };
  }
  if (target.status === "blocked" || target.blockers.some((b) => nodes.find((n) => n.id === b)?.status !== "done")) {
    return { nodes: nodes.map(clone), ok: false, reason: `票仍有未完成依赖：${id}` };
  }
  const out = nodes.map((n) => {
    if (n.id !== id) return clone(n);
    const c = clone(n);
    c.status = "claimed";
    c.assignee = worker;
    return c;
  });
  return { nodes: out, ok: true };
}

/** 判断一张票是否进入可领前沿：blockers 全 done、未认领、未 done、且 HITL 票需放行标记 */
export function isReady(nodes: readonly TaskNode[], node: TaskNode, hitlCleared: Set<string> = new Set()): boolean {
  if (node.status === "done" || node.status === "claimed") return false;
  const blockersDone = node.blockers.every((b) => nodes.find((n) => n.id === b)?.status === "done");
  if (!blockersDone) return false;
  if (node.hitlAfk === "HITL" && !hitlCleared.has(node.id)) return false;
  return true;
}

/**
 * 可领前沿（frontier）：依赖已解锁 + 未认领 + HITL 已放行的票。
 * hitlCleared 由外部（人回答完）注入；AFK 票默认就绪。
 */
export function availableFrontier(
  nodes: readonly TaskNode[],
  viewer?: string,
  hitlCleared: Set<string> = new Set(),
): TaskNode[] {
  return nodes
    .filter((n) => isReady(nodes, n, hitlCleared))
    .filter((n) => !viewer || n.visibility.size === 0 || n.visibility.has(viewer))
    .map(clone);
}

/** 完成一张票：置 done，并把依赖它的下游票从 blocked 派生回 ready（由 isReady 动态计算） */
export function resolve(nodes: readonly TaskNode[], id: string, _result?: string): TaskNode[] {
  return nodes.map((n) => {
    if (n.id !== id) return clone(n);
    const c = clone(n);
    c.status = "done";
    return c;
  });
}

/** 战争迷雾过滤：只返回对 viewer 可见的票（visibility 空集 = 公开） */
export function discoveredOnly(nodes: readonly TaskNode[], viewer: string): TaskNode[] {
  return nodes
    .filter((n) => n.visibility.size === 0 || n.visibility.has(viewer))
    .map(clone);
}

/** 新建一张票的工厂（默认 discovered / 无人认领 / 公开） */
export function newTask(
  id: string,
  question: string,
  opts: Partial<Pick<TaskNode, "type" | "hitlAfk" | "blockers" | "visibility">> = {},
): TaskNode {
  return {
    id,
    question,
    type: opts.type ?? "task",
    hitlAfk: opts.hitlAfk ?? "AFK",
    status: "discovered",
    assignee: null,
    blockers: opts.blockers ?? [],
    visibility: opts.visibility ?? new Set(),
  };
}
