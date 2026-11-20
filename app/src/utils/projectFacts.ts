// 项目记忆治理：TTL + 冲突消解 + 可撤销的纯函数部分。
//
// 为什么需要：项目记忆（proj.<hash>.<字段>）一旦写入就永久生效，
// 半年前澄清过的「网页大屏」会一直影响今天的新任务；两条事实互相矛盾时
// 又不知道该信谁。这里用确定性规则把「过期」和「冲突」挡在注入之前：
//   - TTL：只对带 `<字段>_at` 时间戳的新数据生效；旧数据没有时间戳 → 视为新鲜，绝不误删；
//   - 冲突：澄清锁定的交付形态（ui）优先于技术栈（stack），冲突时丢 stack 并写进审计；
//   - 撤销：删除动作在 memory store（走 api.memoryRemovePref），这里只负责判定。

/** 各字段的保鲜期（天）。未列出的字段不设 TTL */
export const PROJECT_FACT_TTL_DAYS: Record<string, number> = {
  clarify: 30,
  ui: 90,
  stack: 180,
  artifact: 7,
  last: 7,
  entry: 365,
  note: 365,
};

/** 时间戳元数据后缀：projects facts 里 `${field}_at` 存毫秒时间戳 */
export const FACT_TS_SUFFIX = "_at";

export interface ProjectFactAudit {
  /** 治理后真正可用的字段（不含 `_at` 元数据） */
  facts: Record<string, string>;
  /** 因过期被丢弃的字段 */
  stale: string[];
  /** 因冲突被丢弃的字段（当前规则：stack） */
  conflicts: string[];
}

function tsOf(raw: Record<string, string>, field: string): number {
  const v = Number(raw[`${field}${FACT_TS_SUFFIX}`]);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/** 字段是否过期（没有时间戳 = 旧数据，按新鲜处理） */
export function isProjectFactStale(
  raw: Record<string, string>,
  field: string,
  now = Date.now(),
): boolean {
  const ttlDays = PROJECT_FACT_TTL_DAYS[field];
  if (!ttlDays) return false;
  const ts = tsOf(raw, field);
  if (!ts) return false;
  return now - ts > ttlDays * 86_400_000;
}

/**
 * stack 与 ui 是否互相矛盾。
 * 澄清答案里「网页大屏」配 cpp、「控制台」配 html 都是典型的串台写入。
 */
export function projectFactsConflict(raw: Record<string, string>): boolean {
  const stack = String(raw.stack ?? "").toLowerCase();
  const ui = String(raw.ui ?? "");
  if (!stack || !ui) return false;
  const uiWantsWeb = /网页|大屏|h5|apk|安卓/i.test(ui);
  const uiWantsNative = /控制台|桌面|窗口|gui/i.test(ui);
  if (uiWantsWeb && stack === "cpp") return true;
  if (uiWantsNative && stack === "html") return true;
  return false;
}

/** 审计并治理项目事实：先剔过期，再消解冲突 */
export function auditProjectFacts(
  raw: Record<string, string> | null | undefined,
  now = Date.now(),
): ProjectFactAudit {
  const src = raw ?? {};
  const facts: Record<string, string> = {};
  const stale: string[] = [];
  for (const [field, value] of Object.entries(src)) {
    if (!field || field.endsWith(FACT_TS_SUFFIX)) continue;
    if (!String(value ?? "").trim()) continue;
    if (isProjectFactStale(src, field, now)) {
      stale.push(field);
      continue;
    }
    facts[field] = value;
  }
  const conflicts: string[] = [];
  if (projectFactsConflict(facts)) {
    // 用户亲口选的交付形态比构建过程推断的技术栈更可信 → 丢 stack
    delete facts.stack;
    conflicts.push("stack");
  }
  return { facts, stale, conflicts };
}

/** 只取治理后的可用事实（注入 Prompt / 澄清复用都用它） */
export function governProjectFacts(
  raw: Record<string, string> | null | undefined,
  now = Date.now(),
): Record<string, string> {
  return auditProjectFacts(raw, now).facts;
}
