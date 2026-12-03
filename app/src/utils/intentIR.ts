// 意图唯一事实源（Unified Intent IR）。
//
// 背景：V9.2 的理解能力分散在三处——
//   1. classifyUserIntent()/decideIntent()：本地规则 + 副脑裁决（action / language / ui_type / domain）
//   2. intentUnderstanding.ts 的 IntentAgentIR：副脑/网页 AI 的语义补全（goal / features / constraints）
//   3. intentUnderstanding.ts 的 IntentEcho：给用户的理解回显与缺口清单
// 三者虽已在 V9.2 做了弱合并，但没有一个「唯一出口」供执行层与验收层共同消费，
// 导致「动作一套、语言一套、契约又一套」的漂移风险（见 code-wiki/13 第 5 节）。
//
// 本模块不重写任何判定逻辑，只做一件事：把三处现有结论收敛为一份 IR，
// 并强制经过归一化 / 否定对比 / 指代消解，作为下游（prompt 注入 / 验收契约 / trace）的唯一输入。
// 纯函数、零依赖 Pinia、可离线单测。

import {
  type SlotId,
  type IntentEcho,
} from "./intentUnderstanding";
import { normalizeForIntent } from "./intentNormalize";

/** 统一动作口径（与 classifyUserIntent 的 UserIntent 对齐） */
export type IRAction = "CREATE" | "MODIFY" | "BUILD" | "ANALYZE" | "CHAT";

export interface UnifiedIntentIR {
  /** 用户原话（未改） */
  raw: string;
  /** 归一化 + 否定对比 + 指代消解后的判定文本 */
  normalized: string;
  /** 最终动作（唯一口径） */
  action: IRAction;
  /** 明确排除的项（「不是网页」→ ["网页"]） */
  excluded: string[];
  /** 交付语言 */
  language: string;
  /** 交付形态 */
  uiType: string;
  /** 功能域 */
  domain: string;
  /** 一句话目标 */
  goal: string;
  /** 功能点 / 约束 */
  features: string[];
  constraints: string[];
  /** 缺失槽位（澄清只问这些） */
  missing: SlotId[];
  /** 回显摘要 */
  summary: string;
  /** 判定来源（供 trace 与验收共用） */
  source: string;
  /** 综合置信度 0-100 */
  confidence: number;
}

/** 把本地动作字符串收敛为唯一口径 */
export function toIRAction(action: string | undefined | null, intentType?: string): IRAction {
  switch (String(action || "").toLowerCase()) {
    case "create":
    case "write":
      return "CREATE";
    case "modify":
    case "repair":
    case "fix":
      return "MODIFY";
    case "build":
    case "compile":
    case "package":
      return "BUILD";
    case "analyze":
    case "research":
      return "ANALYZE";
    case "question":
    case "lookup":
    case "chat":
      return "CHAT";
    default:
      // 无动作时按意图类型兜底，绝不静默当成 CREATE。
      return intentType === "analyze" ? "ANALYZE" : "CHAT";
  }
}

export interface BuildUnifiedIRInput {
  raw: string;
  /** 本地规则裁决出的动作（classifyUserIntent 结果） */
  action: string;
  /** 语言 / 形态 / 域（decideIntent 结果） */
  language?: string;
  uiType?: string;
  domain?: string;
  intentType?: string;
  source?: string;
  confidence?: number;
  /**
   * 副脑 / 网页 AI 的语义补全（宽松结构：模型返回值字段类型不可信，
   * 内部由 toIRAction / 白名单收敛，绝不让畸形字段污染唯一事实源）。
   */
  agent?: {
    action?: string;
    goal?: string;
    language?: string;
    ui_type?: string;
    domain?: string;
    features?: string[];
    constraints?: string[];
    non_goals?: string[];
    missing_slots?: string[];
    confidence?: number;
  } | null;
  /** 用户理解回显 */
  echo?: IntentEcho | null;
  /** 最近几轮原话，用于指代消解（「刚才那个改成深色」） */
  recent?: string[];
}

/**
 * 构建唯一事实源：强制跑归一化 → 否定对比 → 指代消解，再合并三处结论。
 * 优先级：用户显式表达 > 副脑语义 > 本地规则兜底；排除项一旦出现永不被覆盖。
 */
export function buildUnifiedIntentIR(input: BuildUnifiedIRInput): UnifiedIntentIR {
  const raw = String(input.raw ?? "");
  // P0-3：统一走 intentNormalize 入口（对比归约 + 指代消解 + 否定作用域标记），
  // 让「明确排除」同时收对比被否项（不是 A 的 A）与否定作用域（别用 C++ 的 C++），
  // 不再由 IR 自己拼三步规则——归一化唯一来源。
  const norm = normalizeForIntent(raw, input.recent ?? []);
  const normalized = norm.text;

  const agent = input.agent ?? null;
  const echo = input.echo ?? null;
  const excluded = Array.from(
    new Set([...norm.excluded, ...(agent?.non_goals ?? [])]),
  );

  const action = toIRAction(input.action || agent?.action, input.intentType || (agent ? "code" : undefined));

  const features = Array.from(new Set([...(agent?.features ?? []), ...(echo?.features ?? [])]));
  const constraints = Array.from(new Set([...(agent?.constraints ?? []), ...(echo?.constraints ?? [])]));
  const VALID_SLOTS: SlotId[] = [
    "content",
    "deliverable",
    "target",
    "features",
    "acceptance",
    "excluded",
    "datasource",
  ];
  const missing = Array.from(
    new Set<SlotId>(
      [...(agent?.missing_slots ?? []), ...(echo?.missing ?? [])].filter((s): s is SlotId =>
        VALID_SLOTS.includes(s as SlotId),
      ),
    ),
  );

  const goal = (agent?.goal || echo?.goal || "").trim() || normalized.slice(0, 60);
  const summary = echo?.summary || goal;
  const confidence = Math.round(
    typeof input.confidence === "number"
      ? input.confidence
      : typeof agent?.confidence === "number"
        ? agent.confidence
        : 55,
  );

  return {
    raw,
    normalized,
    action,
    excluded,
    language: input.language || agent?.language || "",
    uiType: input.uiType || agent?.ui_type || "",
    domain: input.domain || agent?.domain || "",
    goal,
    features,
    constraints,
    missing,
    summary,
    source: input.source || "local",
    confidence,
  };
}

/**
 * 把 IR 渲染成给模型 / 验收 / trace 共用的紧凑文本块。
 * 明确列出 excluded（否定项），根治「不是网页还被判网页」。
 */
export function renderIRBlock(ir: UnifiedIntentIR): string {
  const lines = [
    "【意图事实源 · 唯一口径】",
    `- 动作：${ir.action}`,
    `- 目标：${ir.goal}`,
    ir.language ? `- 语言：${ir.language}` : "",
    ir.uiType ? `- 形态：${ir.uiType}` : "",
    ir.domain ? `- 功能域：${ir.domain}` : "",
    ir.features.length ? `- 功能点：${ir.features.join("、")}` : "",
    ir.constraints.length ? `- 约束：${ir.constraints.join("、")}` : "",
    ir.excluded.length ? `- 明确排除（禁止生成）：${ir.excluded.join("、")}` : "",
    `- 判定来源：${ir.source} · 置信度：${ir.confidence}`,
  ];
  return lines.filter(Boolean).join("\n");
}
