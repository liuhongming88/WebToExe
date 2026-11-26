// 批次 2 · 需求账本（IntentLedger）+ 澄清问穿循环规则 + 缺口计分。
//
// 纯函数、零 token、可单测：这里只做「把澄清结果 / 假设记成结构」，不发请求、不写盘。
// 落盘由调用方（agent.ts / requirement.ts）用 api.writeTextFile 完成，保证本模块零副作用。
//
// 三件事：
//   1. 缺口计分 shouldClarifyByGaps：缺口数 ≥2 或含 acceptance → 必问；缺口 0 → 0 弹窗。
//   2. 问穿循环 nextClarifySlot：一次一问、同槽不问二次、最多 3 问、用尽即降级为假设。
//   3. 账本 buildIntentLedger / assumptionsToText：把已确认槽位与「待核实」假设落成可拼 prompt 的结构。

import type { SlotId } from "./intentUnderstanding";

/** 账本单条：某个槽位最终以什么来源确定（用户亲口说 = user，平台拍脑袋 = assumed）。 */
export interface LedgerEntry {
  slot: SlotId;
  value: string;
  /** user = 用户亲口确认；assumed = 平台按默认值假设，需标「待核实」 */
  source: "user" | "assumed";
  /** 写入时间（epoch ms） */
  at: number;
}

export interface IntentLedger {
  project: string;
  goal: string;
  entries: LedgerEntry[];
  updatedAt: number;
}

export function emptyLedger(project = "", goal = ""): IntentLedger {
  return { project, goal, entries: [], updatedAt: 0 };
}

/** 缺口计分（批次 2 核心闸门）：缺口 0 不弹；含 acceptance 必问；其余缺口 ≥2 才问。 */
export function shouldClarifyByGaps(slots: SlotId[] | null | undefined): boolean {
  const s = slots ?? [];
  if (s.length === 0) return false;
  if (s.includes("acceptance")) return true;
  return s.length >= 2;
}

/** 问穿循环：从剩余缺口中挑下一个要问的槽。
 *  优先级 content > deliverable > acceptance > features > target > datasource > excluded；
 *  已问过的跳过；已问满 maxRounds（默认 3）返回 null，表示降级为假设、不再追问。 */
export function nextClarifySlot(
  missing: SlotId[],
  asked: SlotId[],
  maxRounds = 3,
): SlotId | null {
  if (asked.length >= maxRounds) return null;
  const order: SlotId[] = [
    "content",
    "deliverable",
    "acceptance",
    "features",
    "target",
    "datasource",
    "excluded",
  ];
  for (const slot of order) {
    if (missing.includes(slot) && !asked.includes(slot)) return slot;
  }
  return null;
}

/** 缺口用尽后落「假设清单」：最多 max（默认 2）条，来源 assumed，界面标「待核实」。
 *  只对「可以合理默认」的槽给假设（deliverable/features），content 这种核心槽绝不硬猜。 */
export function fallbackAssumptions(missing: SlotId[], max = 2): LedgerEntry[] {
  const out: LedgerEntry[] = [];
  const defaults: Partial<Record<SlotId, string>> = {
    deliverable: "网页（H5）",
    features: "最小可用版本（核心功能优先）",
    acceptance: "可运行、无明显崩溃即可",
    datasource: "无外部数据依赖",
    excluded: "无额外禁区",
  };
  for (const slot of missing) {
    if (out.length >= max) break;
    if (slot === "content" || slot === "target") continue; // 核心槽不硬猜
    const value = defaults[slot];
    if (!value) continue;
    out.push({ slot, value, source: "assumed", at: Date.now() });
  }
  return out;
}

/** 账本 → 拼 prompt 的纯文本（≤240 字，避免撑爆 token）：已确认 + 待核实分开列。 */
export function ledgerToText(ledger: IntentLedger | null | undefined): string {
  if (!ledger || !ledger.entries.length) return "";
  const confirmed = ledger.entries.filter((e) => e.source === "user");
  const assumed = ledger.entries.filter((e) => e.source === "assumed");
  const parts: string[] = [];
  if (ledger.goal) parts.push(`目标=${ledger.goal.slice(0, 80)}`);
  if (confirmed.length) {
    parts.push(`已确认：${confirmed.map((e) => `${e.slot}=${e.value}`).join("；")}`);
  }
  if (assumed.length) {
    parts.push(`待核实：${assumed.map((e) => `${e.slot}=${e.value}（假设）`).join("；")}`);
  }
  return parts.join("\n").slice(0, 240);
}

/** 账本序列化（落盘 .wte/intent-ledger.json 用，保持一行 JSON 精简）。 */
export function ledgerToJson(ledger: IntentLedger): string {
  return JSON.stringify(ledger);
}

/** 从已存 JSON 还原账本；解析失败返回空账本（不抛异常，落盘是辅助不是硬约束）。 */
export function parseLedger(raw: string | null | undefined): IntentLedger {
  if (!raw) return emptyLedger();
  try {
    const obj = JSON.parse(raw) as IntentLedger;
    if (!obj || !Array.isArray(obj.entries)) return emptyLedger();
    return {
      project: String(obj.project ?? ""),
      goal: String(obj.goal ?? ""),
      entries: obj.entries.filter(
        (e) => e && typeof e.slot === "string" && typeof e.value === "string",
      ),
      updatedAt: typeof obj.updatedAt === "number" ? obj.updatedAt : 0,
    };
  } catch {
    return emptyLedger();
  }
}
