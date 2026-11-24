// 最近一次需求的原文 + 题材判定。
//
// 背景（V9.0.0 真机复现，2026-11-24）：项目里有 main.cpp 时，skills 的当前技能
// 会被判成 cpp，「数据大屏/看板」需求就一路按 C++ Windows 原生程序生成（GDI 手绘
// 卡片），产物是 exe 而不是 HTML 大屏。detectDeliverable 里虽有「大屏→web」规则，
// 但它只用于验收，没有参与生成路由。
//
// 这里把最近需求原文放到一个无依赖的小模块，让 skills.language 能据题材做硬覆盖：
// 大屏/看板/驾驶舱/可视化报表 天生是 web 载体，强制 html。
let lastText = "";

export function setLastRequirementText(text: string): void {
  lastText = text || "";
}

export function lastRequirementText(): string {
  return lastText;
}

/** 题材型 web 载体：大屏 / 看板 / 驾驶舱 / 仪表盘 / 可视化报表。 */
const DASHBOARD_RE = /(大屏|看板|dashboard|驾驶舱|仪表盘|可视化报表|数据可视化)/i;

export function isDashboardRequirement(text: string = lastText): boolean {
  return DASHBOARD_RE.test(text || "");
}
