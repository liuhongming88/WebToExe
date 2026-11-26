// 右栏「执行日志」抽屉该有多高 —— 纯规则，不碰 DOM，便于单测。
//
// 背景（V9.0.1 真机 Bug）：展开高度原来写死 40%。代码预览一隐藏，右栏就只剩日志，
// 它却仍停在 40%，下面 60% 是一片空黑。用户原话：「隐藏代码预览后日志自动全屏显示，现在只有三分之一高度」。
//
// 规则（优先级从高到低）：
//   1. 用户手动拖过 → 固定像素。视图开关不许改写用户亲手调的高度。
//   2. 收起态     → 折叠条高度。
//   3. 展开 + 代码预览在 → 占右栏 40%（代码为主、日志为辅）。
//   4. 展开 + 代码预览隐藏 → 右栏只有日志，直接吃满 100%。

/** 折叠条高度（px）：与左栏底部、中栏控制坞同高，三条底栏横向平齐 */
export const LOG_DRAWER_COLLAPSED_H = 48;

/** 代码预览同屏时，日志占右栏的高度比例 */
export const LOG_DRAWER_SPLIT = "40%";
/** 代码预览隐藏时，日志独占右栏 */
export const LOG_DRAWER_FILL = "100%";

export interface LogDrawerHeightInput {
  /** 用户拖拽得到的高度（px）；null = 没拖过 */
  dragH: number | null;
  /** 抽屉是否展开 */
  open: boolean;
  /** 右栏代码预览是否显示 */
  showCode: boolean;
  /** 折叠条高度，默认 48 */
  collapsedH?: number;
}

/** 返回可直接写进 style.height 的字符串 */
export function logDrawerHeight(input: LogDrawerHeightInput): string {
  const collapsedH = input.collapsedH ?? LOG_DRAWER_COLLAPSED_H;
  if (input.dragH !== null) return `${input.dragH}px`;
  if (!input.open) return `${collapsedH}px`;
  return input.showCode ? LOG_DRAWER_SPLIT : LOG_DRAWER_FILL;
}
