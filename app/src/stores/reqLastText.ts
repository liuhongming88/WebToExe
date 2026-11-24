// 「大屏 / 看板」题材判定：纯函数，无模块级状态。
//
// 背景（V9.0.0 真机复现，2026-11-24）：项目里有 main.cpp 时，数据大屏需求会被判成
// C++ Windows 原生程序（GDI 手绘卡片），产物是 exe 而不是 HTML 大屏、还被判「验收通过」。
//
// 状态不能放这里：skills.language 是独立模块的 getter，跨 bundle 内联时模块级变量
// 可能不共享（写入与读取不是同一份实例）。题材结果改由 skills store 的 forcedLang
// 承载（store 实例唯一），这里只提供纯判断。
const DASHBOARD_RE = /(大屏|看板|dashboard|驾驶舱|仪表盘|可视化报表|数据可视化)/i;

export function isDashboardRequirement(text: string): boolean {
  return DASHBOARD_RE.test(text || "");
}
