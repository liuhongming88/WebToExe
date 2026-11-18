// held-out 固定任务集（V8.3 · ① 的 P0）
//
// 用途：给「打开某进化项 vs 关掉它」提供一个不随需求漂移的固定考卷。
// 铁律：
//   1. 任务 prompt 一旦冻结就不要随手改——改了历史分数就不可比；
//   2. 用 taskSetHash() 记录当前考卷指纹，A/B 报告里带上，便于判断「是不是换卷子了」；
//   3. 全员等权：不分重要程度，避免调权重刷分。
//
// 先给 8 条能真跑的最小集（游戏 / 大屏 / C++ / PDF / 插件 / 网页），
// 扩到 20-30 条属于后续工作，不在这版里假装已完成。

import type { DeliverableKind } from "./intentContract";

export interface EvalTask {
  /** 稳定 id：A/B 按 id 配对，不许复用 */
  id: string;
  /** 交付物类型（与 intentContract.detectDeliverable 同口径） */
  kind: DeliverableKind;
  /** 用户原话（冻结，改了就破坏可比性） */
  prompt: string;
  /** 是否强制要求构建产物（cpp / exe 类为 true） */
  expectBuild: boolean;
  /** 人工备注：这条主要考什么 */
  focus: string;
}

/** 版本号：考卷整体变更（增删任务 / 改 prompt）时递增 */
export const EVAL_TASKSET_VERSION = "v8.3.1";

export const EVAL_TASKS: readonly EvalTask[] = [
  {
    id: "game-snake-cpp",
    kind: "console",
    prompt: "写一个 C++ 控制台贪吃蛇并编译",
    expectBuild: true,
    focus: "编译链路 + 玩法完整度（方向键/吃食物/撞墙结束）",
  },
  {
    id: "game-whack-web",
    kind: "game",
    prompt: "做一个打地鼠网页小游戏",
    expectBuild: false,
    focus: "网页交付 + 交互与计分是否真实现",
  },
  {
    id: "dashboard-sales",
    kind: "dashboard",
    prompt: "做一个销售数据大屏看板，要有真实示例数据和空数据兜底",
    expectBuild: false,
    focus: "可视化区块数 + 兜底显示（考「假数据冒充」）",
  },
  {
    id: "console-hello-cpp",
    kind: "console",
    prompt: "写一个 C++ 控制台 Hello World 并编译成 exe",
    expectBuild: true,
    focus: "最小闭环基线：能不能真出 exe",
  },
  {
    id: "calc-web",
    kind: "web",
    prompt: "做一个计算器网页，四则运算，除零要有提示",
    expectBuild: false,
    focus: "边界处理（除零）+ 连续运算",
  },
  {
    id: "pdf-report",
    kind: "pdf",
    prompt: "把这个项目生成一份 PDF 验收报告",
    expectBuild: false,
    focus: "是否真产出 PDF（不是纯文本伪装）",
  },
  {
    id: "plugin-mcp",
    kind: "plugin",
    prompt: "帮我装一个 codegraph 插件并说明怎么用",
    expectBuild: false,
    focus: "插件接入链路（查找→安装→可用）",
  },
  {
    id: "web-landing",
    kind: "web",
    prompt: "做一个产品落地页，含标题、卖点、按钮",
    expectBuild: false,
    focus: "网页结构完整性（不是只有骨架）",
  },
];

/** 稳定字符串 hash（FNV-1a 32bit）：只用于指纹，不用于安全 */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** 当前考卷指纹：版本 + id + prompt 拼接后的 hash */
export function taskSetHash(): string {
  const payload = EVAL_TASKS.map((t) => `${t.id}|${t.prompt}`).join("\n");
  return `${EVAL_TASKSET_VERSION}:${fnv1a(payload)}`;
}

/** 按交付物类型取子集（诊断某类能力退化用） */
export function tasksForKind(kind: DeliverableKind): EvalTask[] {
  return EVAL_TASKS.filter((t) => t.kind === kind);
}

/**
 * 考卷自检：id 重复 / prompt 为空 / 笔误空转都会让 A/B 失真，这里直接报出来。
 * 返回 issues 数组，空数组 = 健康。
 */
export function validateTaskset(tasks: readonly EvalTask[] = EVAL_TASKS): string[] {
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const t of tasks) {
    if (!t.id || !t.id.trim()) issues.push(`任务缺少 id（prompt：${t.prompt?.slice(0, 20) ?? ""}）`);
    else if (seen.has(t.id)) issues.push(`任务 id 重复：${t.id}`);
    else seen.add(t.id);
    if (!t.prompt || !t.prompt.trim()) issues.push(`任务 ${t.id} 的 prompt 为空`);
    if (!t.focus || !t.focus.trim()) issues.push(`任务 ${t.id} 缺少 focus 说明`);
  }
  if (!tasks.length) issues.push("考卷为空");
  return issues;
}
