// 技能调度 Agent（Skill Agent）：总控下属的「技术栈主管」。
//
// 职责：按需求语义为任务匹配最合适的技能，而不是像过去那样「谁排前面谁先抢」。
// 例如「写个数据大屏」必须命中 bigdata_dashboard，不能被 H5/手机端技能半路截走。
//
// 匹配方式：加权计分。每条技能规则带权重，取权重最高者；同权重按规则顺序。
// 这样即使需求里同时出现「网页」「手机端」，只要还说了「数据大屏」，大屏技能仍胜出。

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
    re: /\b(html|css|javascript?|typescript)\b|\b(h5|前端|网页|web\s*app|webapp|web\s*game)\b|手机端|移动端|安卓|apk|webview|canvas|画布|3d|特效|打地鼠|小游戏|手机游戏|html5/i,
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

/**
 * 从可用技能中挑一个最合适的。
 * - available 为技能库里的 name 列表（内置 + 外部安装的技能）
 * - 未命中任何专项特征 → 回落 cpp_console
 */
export function pickSkill(requirement: string, available: string[]): SkillPick | null {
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
  if (best) return best;
  if (has("cpp_console")) {
    return { name: "cpp_console", score: 0, reason: "未命中专项特征，回落 C++ 控制台" };
  }
  return null;
}
