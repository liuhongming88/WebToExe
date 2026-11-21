/**
 * 中栏控制坞（FloatingDock）自适应收缩 · 纯计算口径
 *
 * 背景（8.4.43 真机踩到的坑）：
 * `.dock` 是 `.dock-root`（width:100%，justify-content:center）里的 flex 子项，
 * 里面的按钮全是 flex-shrink:0，`.dock` 自己也没有宽度上限 ——
 * 于是 `.dock` 的 clientWidth 永远等于内容宽度，`scrollWidth - clientWidth` 恒为 0，
 * 溢出量测不出来，`fitLevel` 永远停在 0，图标直接被中栏裁掉（真实观感：⋯更多被切一半）。
 *
 * 正确口径：可用宽度取自 **父容器（dock-root == 中栏宽度）**，
 * 需要宽度取 dock 的内容宽度（scrollWidth / rect / offsetWidth 三者取最大，兼容不同浏览器口径）。
 */

/** 收缩档位上限：0=全显示，1=收模式，2=再收提示词，3=再收终止，4=再收技能 */
export const DOCK_FIT_MAX = 4;

/** 4px 容差：scrollWidth 与 clientWidth 的口径差，避免「差几像素就误收图标」 */
export const DOCK_FIT_TOLERANCE = 4;

export interface DockBox {
  contentWidth: number;
  availWidth: number;
}

/** 数值判定：内容宽度超过可用宽度（含容差）才算溢出 */
export function dockOverflows(contentWidth: number, availWidth: number, tol = DOCK_FIT_TOLERANCE): boolean {
  if (!Number.isFinite(contentWidth) || !Number.isFinite(availWidth)) return false;
  return contentWidth - availWidth > tol;
}

/**
 * 量一次控制坞的盒模型。
 * - 可用宽：优先父容器 clientWidth（= 中栏宽度），父容器缺失时退回自身 clientWidth
 * - 内容宽：scrollWidth / getBoundingClientRect().width / offsetWidth 取最大
 */
export function measureDock(el: HTMLElement | null): DockBox | null {
  if (!el) return null;
  const host = (el.parentElement as HTMLElement | null) ?? null;
  const availWidth = host && host.clientWidth > 0 ? host.clientWidth : el.clientWidth;
  const rectWidth = Math.round(el.getBoundingClientRect().width);
  const contentWidth = Math.max(el.scrollWidth, rectWidth, el.offsetWidth);
  if (!(contentWidth > 0) || !(availWidth > 0)) return null;
  return { contentWidth, availWidth };
}

/** 阶梯：还溢出就再收一档，不溢出就归零（纯函数，便于单测） */
export function nextFitLevel(currentLevel: number, contentWidth: number, availWidth: number): number {
  if (!dockOverflows(contentWidth, availWidth)) return 0;
  return Math.min(DOCK_FIT_MAX, Math.max(1, currentLevel + 1));
}
