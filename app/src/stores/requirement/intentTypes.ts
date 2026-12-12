/**
 * 意图决策类型（requirement 子模块，P2-10 第六步）：
 * IntentSource / IntentDomain / IntentDecision / IntentTrace / IntentCtx。
 * 纯类型，零运行时逻辑；被 intentDecide、主文件 defineStore 与 RequirementSpec 共享。
 */
import type { CodeLanguage } from "../skills";
import type { IntentResult } from "../../api/invoke";
import type { BrainActionHint } from "../../utils/intentClassifier";
import type { SlotId } from "../../utils/intentUnderstanding";
export type IntentSource =
  | "context"
  | "brain"
  | "brain-local"
  | "memory"
  | "local"
  | "free-pool"
  | "web-ai";

/**
 * WHAT 功能域语义（终极意图理解引擎 · 骨架）：
 * 副脑/本地先判「用户到底要做什么」，再据域推导技术栈（WHY→HOW）。
 * "" = 无法确定（交回语言兜底，不硬判域）。
 */
export type IntentDomain = "game" | "tool" | "data" | "network" | "vision" | "audio" | "";

export interface IntentDecision {
  /** 最终语言（code 意图才有意义） */
  language: CodeLanguage;
  /** 意图类型：所有需求一律进入开发流水线（保留 analyze 供能力探测复用） */
  intent_type: "code" | "analyze";
  /** 交付形态细分：console / gui / web / mobile / dashboard / "" */
  ui_type: "console" | "gui" | "web" | "mobile" | "dashboard" | "";
  /** WHAT 功能域语义（先判「做什么」，再推「怎么做」） */
  domain: IntentDomain;
  /** 判定来源 */
  source: IntentSource;
  /** 副脑原始结果（source=brain 时存在，便于卡片展示「副脑判断」） */
  brain: IntentResult | null;
  /**
   * 模型链动作裁决结果（主模型 > 免费池 > 网页 AI > 本地降级，主模型命中即封顶）。
   * 动作分类只认这一份，避免三路模型的动作语义各自为政、互相覆盖。
   */
  actionHint?: BrainActionHint | null;
  /**
   * 置信度 0-100（终极意图理解引擎）：
   * - <70 视为「瞎猜」，触发需求澄清面板（Grill-Me），AI 主动问而不是赌。
   * - 显式点名 90 / 上下文锚定 85 / 记忆唤醒 75 / 副脑透传 / 本地兜底 55（故意低于 70）。
   */
  confidence: number;
  /** P3 分维置信度：语言维度 0-100（独立校准，Grill-Me 展示哪一维最弱） */
  language_conf: number;
  /** P3 分维置信度：WHAT 功能域维度 0-100 */
  domain_conf: number;
  /** P3 分维置信度：交付形态维度 0-100 */
  ui_type_conf: number;
}

/**
 * P0-9 决策可观测：最近一次意图判定的完整依据。
 * 解决「平台判错了，但用户/开发者不知道为什么」——来源、置信度、耗时、
 * 是否命中语义缓存、命中了几条历史纠错样本、是否带了多轮槽位，一处可见。
 */
export interface IntentTrace {
  /** 归一化后的判定文本（截断） */
  text: string;
  /** 判定来源 */
  source: IntentSource;
  /** 总置信度（0-100） */
  confidence: number;
  /** 分维置信度 */
  dims: { language: number; domain: number; uiType: number };
  /** 判定总耗时（毫秒，含模型往返 / 缓存命中时为 0 附近） */
  elapsedMs: number;
  /** 是否命中语义缓存（命中=本轮没花模型调用） */
  cacheHit: boolean;
  /** 命中的历史纠错样本条数 */
  feedbackHits: number;
  /** 命中的首条纠错样本摘要 */
  feedbackSample: string;
  /** 是否向副脑注入了多轮槽位表 */
  slotUsed: boolean;
  /** 缺失槽位（澄清面板据此追问） */
  missing: SlotId[];
  /** 实际参与判定的通道（副脑 / 免费池 / 网页 AI） */
  channel: { brain: boolean; freePool: boolean; webAi: boolean };
  ts: number;
}

/** 三层决策的上下文输入（由 store 组装，纯函数只做组合逻辑，便于单测） */
export interface IntentCtx {
  /** 第一层：当前挂载技能对应的语言（manual 模式） */
  contextLang: CodeLanguage | null;
  /** 第一层：当前挂载技能名（决定 ui_type 细分） */
  contextSkill?: string;
  /** 第一层：中间终端当前预览代码的语言（auto 模式强信号） */
  previewLang: CodeLanguage | null;
  /** 第二层：历史记忆主导语言（C++ 占绝对多数时非空） */
  memoryLang: CodeLanguage | null;
  /** 第三层：副脑返回的意图结果（null = 副脑不可用/未调用） */
  brain: IntentResult | null;
  /** ③.5 层：免 Key 免费池兜底结果（方案①：副脑未命中语言时免费池静默判断；null = 未调用/失败） */
  freePool?: IntentResult | null;
  /** ③.6 层：用户已挂载的网页 AI 兜底（免费池全灭时仍能判断；null = 未挂载/失败） */
  webAi?: IntentResult | null;
}
