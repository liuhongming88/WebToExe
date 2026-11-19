// 技能调度 Agent（Skill Agent）：总控下属的「技术栈主管」。
//
// 职责：按需求语义为任务匹配最合适的技能，而不是像过去那样「谁排前面谁先抢」。
// 例如「写个数据大屏」必须命中 bigdata_dashboard，不能被 H5/手机端技能半路截走。
//
// 匹配方式：加权计分。每条技能规则带权重，取权重最高者；同权重按规则顺序。
// 这样即使需求里同时出现「网页」「手机端」，只要还说了「数据大屏」，大屏技能仍胜出。
//
// V8.3：外部通用技能（SKILL.md）没有内置 RULES 正则，改由 description 里的
// "Use when…" 触发句参与评分（buildTriggerIndex + triggerScore）。内置 RULES 仍是
// 强特征、优先级不变；触发句只是加分信号，让外部技能在语义命中时也能被路由到。
//
// 思想①（Auto Ontology "reuse reviewed artifact"）：在内置 RULES 未命中时，
// 先检索「已审核产物池」（成功闭环自动组装的「自动·」组合技能）再决定，
// 命中即复用，优先于外部技能的泛化触发句——已验证过的步骤优于现发明的路由。

import {
  buildTriggerIndex,
  triggerScore,
  collectReviewedArtifacts,
  reviewedReuseScore,
} from "../utils/skillTriggers";

export interface SkillPick {
  name: string;
  /** 命中依据（日志里给用户看的解释） */
  reason: string;
  /** 匹配得分（权重） */
  score: number;
}

interface SkillRule {
  name: string;
  /** 给人看的规则描述 */
  label: string;
  weight: number;
  re: RegExp;
}

/** 权重设计：越垂直、越容易被抢跑的技能，权重越高 */
const RULES: SkillRule[] = [
  {
    name: "bigdata_dashboard",
    label: "数据大屏 / 可视化看板特征",
    weight: 12,
    re: /(数据大屏|可视化大屏|大屏|数据可视化|可视化看板|数据看板|实时监控|驾驶舱|指挥中心|dashboard|bi\s*看板)/i,
  },
  {
    name: "cpp_qt",
    label: "Qt 框架特征",
    weight: 8,
    re: /(qt6?|qt\s*quick|qml|桌面应用)/i,
  },
  {
    name: "mobile_web",
    label: "H5 / 网页 / 手机端特征",
    weight: 6,
    // 🔧 V8.5 关键修复：
    //   ① 移除 3d / canvas / 特效 / 打地鼠 / 小游戏 / 手机游戏 等视觉特征词——
    //     它们不决定交付形态（C++ Qt3D / Python pygame 也能画 3D）。
    //   ② 中文词（网页/前端/H5/手机端）不加 \b——中文没有 \w 字符，\b 永远不匹配！
    // 只保留「明确说要网页/H5/手机/APK」的交付意图词。
    re: /\b(html|css|javascript?|typescript|webapp)\b|\b(web\s*app)\b|网页|前端|手机端|移动端|安卓|apk|webview|html5|h5/i,
  },
  {
    name: "python",
    label: "Python / 脚本特征",
    weight: 6,
    re: /(python|爬虫|\.py\b)/i,
  },
  {
    name: "cpp_gui",
    label: "窗口 / 界面特征",
    weight: 4,
    re: /(窗口|界面|按钮|gui|win32|带界面)/i,
  },
];

/** 触发句加分上限：确保内置最强特征（大屏 12 分）永不被外部描述盖过 */
const TRIGGER_BONUS_CAP = 8;

/**
 * 从可用技能中挑一个最合适的。
 * - available 为技能库里的 name 列表（内置 + 外部安装的技能）
 * - descriptions（可选）：name -> description，用于解析外部技能 "Use when…" 触发句加分；
 *   不传则行为与旧版完全一致（纯 RULES 加权）。
 * - 未命中任何专项特征 → 回落 cpp_console
 *
 * 优先级：内置 RULES 强特征 > 已审核产物复用 > 外部触发句 > cpp_console 回落。
 * 这样「大屏/Qt/网页」硬锁不被抢跑，同时成功闭环沉淀的组合技能能被再次命中。
 */
export function pickSkill(
  requirement: string,
  available: string[],
  descriptions?: Record<string, string>,
  /** 已审核产物验证次数（name -> wins），缺省按 1 次；一般无需传 */
  reviewedWins?: Record<string, number>,
): SkillPick | null {
  const text = requirement.trim();
  const has = (name: string) => available.includes(name);
  let best: SkillPick | null = null;
  for (const rule of RULES) {
    if (!has(rule.name)) continue;
    const m = text.match(rule.re);
    if (!m) continue;
    if (!best || rule.weight > best.score) {
      best = {
        name: rule.name,
        score: rule.weight,
        reason: `${rule.label}（命中「${m[0]}」）`,
      };
    }
  }

  // 思想①：内置强特征未命中时，先检索「已审核产物池」——成功闭环自动组装的「自动·」组合技能。
  // 命中即复用（检索优先于生成），优先级高于外部技能的泛化触发句。
  // 仅在 best 为空（内置没命中）时有机会胜出，确保大屏/Qt/网页硬锁不被抢跑。
  const reviewed = collectReviewedArtifacts(available, descriptions, reviewedWins);
  if (reviewed.length && !best) {
    const reuse = reviewedReuseScore(text, reviewed);
    if (reuse) {
      return { name: reuse.name, score: reuse.score, reason: reuse.reason };
    }
  }

  // 外部技能触发句评分：仅在有 description 时启用；只对「没有内置强特征命中」的技能生效，
  // 保证内置 RULES 的垂直特征（大屏/Qt/网页）始终优先。
  if (descriptions) {
    const index = buildTriggerIndex(descriptions);
    const ruledNames = new Set(RULES.filter((r) => has(r.name)).map((r) => r.name));
    let triggerBest: { name: string; score: number; phrase: string } | null = null;
    for (const [name, triggers] of Object.entries(index)) {
      if (!has(name) || ruledNames.has(name)) continue;
      const s = triggerScore(text, triggers);
      if (s > 0 && (!triggerBest || s > triggerBest.score)) {
        triggerBest = { name, score: Math.min(s, TRIGGER_BONUS_CAP), phrase: triggers[0] };
      }
    }
    if (triggerBest && (!best || triggerBest.score >= best.score)) {
      return {
        name: triggerBest.name,
        score: triggerBest.score,
        reason: `技能描述触发句命中「${triggerBest.phrase}」`,
      };
    }
  }

  if (best) return best;
  if (has("cpp_console")) {
    return { name: "cpp_console", score: 0, reason: "未命中专项特征，回落 C++ 控制台" };
  }
  return null;
}
