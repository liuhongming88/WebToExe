// 任务计划解析（纯函数，无 Pinia / 无 IPC）。
// 平台用免费池拆任务：模型返回 JSON → 这里做健壮解析；解析失败时退回固定流水线，
// 绝不把「解析失败」变成「任务失败」。

export interface PlannedStep {
  id: string;
  title: string;
  /** 这一步怎样算通过（供修复循环与验收引用） */
  verify?: string;
}

export interface PlannedTask {
  steps: PlannedStep[];
  source: "model" | "fallback";
}

const MAX_STEPS = 8;

/** 固定流水线兜底：没有模型可用时，至少让任务结构可观测、可恢复。 */
export function fallbackPlan(language: string): PlannedTask {
  const deliver =
    language === "html"
      ? "交付可离线运行的单文件 HTML"
      : language === "python"
        ? "交付可运行的 Python 脚本"
        : "交付可执行文件";
  return {
    source: "fallback",
    steps: [
      { id: "s1", title: "产出完整源码", verify: "代码块完整闭合，含入口" },
      {
        id: "s2",
        title: "本地编译通过",
        verify: language === "html" ? "HTML 结构校验通过" : "编译器退出码为 0",
      },
      { id: "s3", title: "运行探针通过", verify: "程序可启动且无异常退出" },
      { id: "s4", title: deliver, verify: "产物落盘并写入历史快照" },
    ],
  };
}

function stringifyTitle(v: unknown): string {
  return typeof v === "string" ? v.trim().slice(0, 80) : "";
}

/** 从模型回复里提取计划；解析不出合法步骤时返回 null。 */
export function parsePlannerReply(reply: string): PlannedTask | null {
  if (!reply) return null;
  // 去掉 ```json 围栏，只保留围栏内内容；没有围栏就用全文找第一个 JSON 对象/数组
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(reply);
  const text = fenced ? fenced[1] : reply;
  const start = Math.min(
    ...[text.indexOf("{"), text.indexOf("[")].filter((i) => i >= 0),
  );
  if (!Number.isFinite(start)) return null;
  const endObj = text.lastIndexOf("}");
  const endArr = text.lastIndexOf("]");
  const end = Math.max(endObj, endArr);
  if (end <= start) return null;
  let data: unknown;
  try {
    data = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  const raw = Array.isArray(data)
    ? data
    : Array.isArray((data as { steps?: unknown }).steps)
      ? (data as { steps: unknown[] }).steps
      : [];
  const steps: PlannedStep[] = [];
  for (const item of raw) {
    if (steps.length >= MAX_STEPS) break;
    if (typeof item === "string") {
      const title = stringifyTitle(item);
      if (title) steps.push({ id: `s${steps.length + 1}`, title });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as { title?: unknown; step?: unknown; name?: unknown; verify?: unknown };
    const title = stringifyTitle(rec.title ?? rec.step ?? rec.name);
    if (!title) continue;
    const verify =
      typeof rec.verify === "string" ? rec.verify.trim().slice(0, 120) : undefined;
    steps.push({ id: `s${steps.length + 1}`, title, verify });
  }
  return steps.length ? { steps, source: "model" } : null;
}

/** 一行摘要，用于日志与修复提示。 */
export function planToSummary(task: PlannedTask): string {
  return task.steps
    .map((s) => `${s.id}·${s.title}${s.verify ? `（验收：${s.verify}）` : ""}`)
    .join(" → ");
}
