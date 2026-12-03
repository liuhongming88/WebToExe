// P0-2 缺什么问什么（设计文档 13-natural-language-understanding.md 承诺的独立入口）。
//
// 原则（设计文档原文）：
//   - goal/content 空 → 问「做什么内容」，不再问控制台还是网页；
//   - deliverable 空但 goal 明确 → 问「exe 还是网页」，不再问内容；
//   - targets 空且 modify/build → 问「改哪个项目/文件」，可自动带出最近项目；
//   - features 空且 create → 问「必须有哪 2-3 个功能」，不问配色；
//   - 保留交付形态 4 选项作为兜底，但内容槽位优先。
//
// 本文件只做「决策 + 排序」，问句与选项文案复用 intentUnderstanding.ts（唯一实现），
// 不改变 missingSlots 的判定规则。

import {
  missingSlots,
  clarifyQuestion,
  slotOptions,
  type SlotId,
  type SlotOption,
} from "./intentUnderstanding";

export type { SlotId, SlotOption } from "./intentUnderstanding";

/** 槽位优先级：内容 > 交付形态 > 目标 > 功能 > 验收 > 禁区 > 数据源。 */
const SLOT_PRIORITY: Record<SlotId, number> = {
  content: 10,
  deliverable: 20,
  target: 30,
  features: 40,
  acceptance: 50,
  excluded: 60,
  datasource: 70,
};

export interface ClarificationStep {
  slot: SlotId;
  question: string;
  options: SlotOption[];
}

export interface ClarificationPlan {
  /** 是否需要澄清（无任何缺槽 → false，即「明确需求 0 弹窗」） */
  needed: boolean;
  /** 按优先级排序的追问步骤 */
  steps: ClarificationStep[];
  /** 完整缺失槽位（未排序，供日志/回显） */
  allMissing: SlotId[];
}

/**
 * 规划追问：只问缺的槽位，按「内容优先」排序，一次只推进一步。
 * 明确需求（无缺槽）返回 needed=false，保证「明确需求 0 弹窗」验收。
 */
export function planClarification(input: {
  text: string;
  action?: string;
  language?: string;
  uiType?: string;
  features?: string[];
}): ClarificationPlan {
  const allMissing = missingSlots(input);
  const ordered = [...allMissing].sort(
    (a, b) => SLOT_PRIORITY[a] - SLOT_PRIORITY[b],
  );
  const steps: ClarificationStep[] = ordered.map((slot) => ({
    slot,
    question: clarifyQuestion(slot),
    options: slotOptions(slot),
  }));
  return { needed: steps.length > 0, steps, allMissing };
}

/** 下一步该问什么（单步推进用；无缺槽返回 null）。 */
export function nextClarification(plan: ClarificationPlan): ClarificationStep | null {
  return plan.steps[0] ?? null;
}
