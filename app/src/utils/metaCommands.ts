// 元命令识别（纯函数、零 token、可单测）。
//
// 两类「对话里顺口说出、平台要自动触发对应面板」的意图：
//   1. find-skill：帮我找个 XX 技能 / 搜一个 XX 插件 / 有没有 XX 的 skill
//      → 自动打开技能发现弹窗，把 XX 作为关键词预填并搜索（三源 Gitee/GitHub/SkillsMP）。
//   2. grill-me：拷问我 / grill me / 帮我理清楚需求 / 把需求问清楚
//      → 强制进入 ClarifyModal 拷问模式（无视置信度，也不被非开发者模式放行跳过）。
//
// 设计边界：只做「识别 + 提取关键词」，不发请求、不写盘、不动 store。
// 挂载点在 agent.clarifyGate 开头：它已被所有用户文本入口调用，返回 null 的
// 「放弃本轮」语义现成，一处改动覆盖全部入口，不碰工具循环与执行层。

export type MetaCommandKind = "find-skill" | "grill-me";

export interface MetaCommand {
  kind: MetaCommandKind;
  /** find-skill：提取出的搜索关键词；grill-me：空串 */
  keyword: string;
  /** 命中的控制语原词（日志里解释为什么触发） */
  matched: string;
}

/** 拷问 / 需求追问：中英文都认。必须带「我 / me」或明确的追问语义，避免误伤「分析一下这个需求」。 */
const GRILL_RE =
  /(?:请|帮(?:我|忙))?(?:拷问|追问|质询)(?:一下|下)?(?:我|自己)|grill[\s_-]?me|拷问我|帮(?:我|忙)?(?:把)?(?:需求)?(?:理清楚|想清楚|弄清楚|捋清楚)|把(?:我的)?需求问清楚|多问(?:我)?(?:几个|一轮)?(?:问题)?再(?:动手|开始|做)|先问清楚(?:再|才)(?:动手|开始|做)/i;

/** 技能发现：动词 + 可选量词 + 关键词 + 技能名词。捕获组 1 = 关键词。 */
const FIND_SKILL_RE =
  /(?:帮(?:我|忙)?|请)?(?:给(?:我)?)?(?:找|搜|搜索|搜一下|找一下|搜搜|查找|寻|find(?:\s+me)?)\s*(?:一个|个|些|下|a|an)?\s*([\u4e00-\u9fa5A-Za-z0-9_.+-]{1,32}?)\s*(?:的)?\s*(技能|插件|skill|plugin|工具包)/i;
/** 反向句式：「有没有 XX 技能」「XX 的插件有哪些」 */
const FIND_SKILL_REVERSE_RE =
  /(?:有没有|有么|是否有|哪些)\s*([\u4e00-\u9fa5A-Za-z0-9_.+-]{1,32}?)\s*(?:的)?\s*(技能|插件|skill|plugin)s?(?:吗|呢|有哪些|有哪些|列表)?/i;

/**
 * 识别一句用户输入是否是元命令。
 * 优先级：grill-me > find-skill（「帮我找个技能，拷问我一下」先拷问，更符合用户当下意图）。
 * 没有命中返回 null，调用方行为完全不变。
 */
export function detectMetaCommand(raw: string): MetaCommand | null {
  const t = String(raw ?? "").trim();
  if (!t) return null;

  const grill = t.match(GRILL_RE);
  if (grill) {
    return { kind: "grill-me", keyword: "", matched: grill[0].trim() };
  }

  for (const re of [FIND_SKILL_RE, FIND_SKILL_REVERSE_RE]) {
    const m = t.match(re);
    if (!m) continue;
    const keyword = (m[1] ?? "").trim();
    // 关键词是「一个/下/些」这类残留量词或空串时，视为没提取到真实意图，不触发。
    if (!keyword || /^(?:一个|个|些|下|一下|那个|这个)$/.test(keyword)) return null;
    return { kind: "find-skill", keyword, matched: m[0].trim() };
  }
  return null;
}

/** 给日志用的可读标签 */
export const META_COMMAND_LABEL: Record<MetaCommandKind, string> = {
  "find-skill": "技能发现",
  "grill-me": "拷问澄清",
};
