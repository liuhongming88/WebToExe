// 现代 Web 规范门禁（MWG · Modern Web Guidance）
//
// 定位：给 @QA 的严苛质检规则。@Coder 生成 HTML 产物后，平台在落盘回读阶段直接扫描，
// 命中即判「未完成」，并把违规清单原样喂给 @Healer 作为自动修复清单。
//
// 设计原则：
// 1. 只做**可判定**的规则（正则能稳定识别、误报低），不做主观风格评价；
// 2. 每条违规都带「改法」，Healer 不需要二次推理；
// 3. 纯函数、零依赖，可直接单测。

export const MODERN_WEB_ERROR_CODE = "REJECTED_BY_MODERN_WEB_RULES";

export interface ModernWebViolation {
  /** 规则编号，便于 trace 与回归统计 */
  rule: string;
  /** 违规点（人话） */
  detail: string;
  /** 怎么改（直接交给 Healer） */
  fix: string;
  /** 命中的原始片段（截断到 80 字） */
  snippet?: string;
}

/** 只对网页类产物启用（源码 / 报告 / 数据文件不扫） */
export function isModernWebTarget(path: string): boolean {
  return /\.(html?|xhtml)$/i.test(path.trim());
}

function snippet(text: string, index: number, len = 80): string {
  const start = Math.max(0, index - 20);
  return text.slice(start, start + len).replace(/\s+/g, " ").trim();
}

/**
 * 扫描 HTML，返回违规清单。空数组 = 通过。
 * 规则只覆盖 MWG 里「最能证明是不是现代写法」的几条。
 */
export function scanModernWebHtml(html: string): ModernWebViolation[] {
  const out: ModernWebViolation[] = [];
  const src = html ?? "";

  // R1：可点击的是 div/span（既不可聚焦，也不响应键盘）
  const clickableDiv = /<(div|span|li|section)\b[^>]*\bon(click|mousedown|mouseup)\s*=/i.exec(src);
  if (clickableDiv) {
    out.push({
      rule: "MWG-1-clickable-not-button",
      detail: "可点击元素用了 div/span 等非交互标签绑定鼠标事件，键盘不可达、无焦点。",
      fix: "把该元素换成 <button type=\"button\"> 或 <a href>；纯图标按钮补 aria-label；保留原有视觉样式。",
      snippet: snippet(src, clickableDiv.index),
    });
  }

  // R2：内联 onclick 写法（XSS 面 + 难维护）
  const inlineHandler = /\son(click|change|input|keydown)\s*=\s*"[^"]*"/i.exec(src);
  if (inlineHandler) {
    out.push({
      rule: "MWG-2-inline-handler",
      detail: "使用了内联事件属性（onclick=...），既有注入风险，也无法统一做键鼠双通路。",
      fix: "删掉内联属性，改为在 <script> 里 addEventListener（可用事件委托 + closest()）。",
      snippet: snippet(src, inlineHandler.index),
    });
  }

  // R3：手写模态遮罩，没用原生 <dialog>
  const handModal = /class\s*=\s*"[^"]*\b(modal|dialog|overlay|mask)\b[^"]*"/i.exec(src);
  if (handModal && !/<dialog\b/i.test(src)) {
    out.push({
      rule: "MWG-3-handmade-modal",
      detail: "疑似手写弹窗遮罩（modal/overlay/mask），未使用原生 <dialog>：焦点陷阱、Esc 关闭、背景隔离全都要自己实现，极易失败。",
      fix: "改用 <dialog> + showModal()，关闭用 close()，在 close 事件里把焦点还给触发元素；遮罩用 ::backdrop。",
      snippet: snippet(src, handModal.index),
    });
  }

  // R4：动画/过渡没尊重 prefers-reduced-motion
  const hasMotion = /(animation\s*:|@keyframes|transition\s*:)/i.test(src);
  const respectsReduce = /prefers-reduced-motion/i.test(src);
  if (hasMotion && !respectsReduce) {
    out.push({
      rule: "MWG-4-no-reduced-motion",
      detail: "存在动画/过渡，但没有 prefers-reduced-motion 分支，开启「减少动态效果」的用户会不受控。",
      fix: "把动画/过渡放进 @media (prefers-reduced-motion: no-preference)，或在 reduce 分支里把 animation/transition 置 0；无限循环动画必须可关。",
    });
  }

  // R5：过时布局（float 排版）
  const floatLayout = /\bfloat\s*:\s*(left|right)/i.exec(src);
  if (floatLayout) {
    out.push({
      rule: "MWG-5-float-layout",
      detail: "使用了 float 进行布局，属于过时写法，窄屏/4K 屏都会错位。",
      fix: "改用 display:flex 或 grid（配合 gap、minmax），删除 float 与 clear。",
      snippet: snippet(src, floatLayout.index),
    });
  }

  // R6：缺 viewport 声明（H5 直接错位）
  const isHtmlDoc = /<html\b/i.test(src) || /<!doctype\s+html/i.test(src);
  if (isHtmlDoc && !/<meta\s+name\s*=\s*"viewport"/i.test(src)) {
    out.push({
      rule: "MWG-6-missing-viewport",
      detail: "缺少 viewport meta，移动端会按 980px 缩放渲染。",
      fix: "在 <head> 加 <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">。",
    });
  }

  // R7：动画改了会重排的属性 —— 只拦「transition: all」与真正引起布局抖动的
  // top/left/right/bottom/margin；进度条 width/height 过渡是业界常规用法，不误杀。
  const layoutMotion =
    /transition\s*:\s*all/i.exec(src) ??
    /transition\s*:\s*[^;{}]*(top|left|right|bottom|margin)/i.exec(src);
  if (layoutMotion) {
    out.push({
      rule: "MWG-7-layout-animation",
      detail: "过渡动画作用在 all / top / left / margin 等会重排的属性上，每帧重排，低端机掉帧。",
      fix: "改为过渡 transform（translate/scale）与 opacity；尺寸变化用 clip-path 或容器查询替代。",
      snippet: snippet(src, layoutMotion.index),
    });
  }

  // R8：表单输入缺 label（有 input 却没有任何 label）
  const hasInput = /<input\b/i.test(src);
  const hasLabel = /<label\b/i.test(src);
  if (hasInput && !hasLabel) {
    out.push({
      rule: "MWG-8-input-without-label",
      detail: "存在 <input> 但全文没有 <label>，屏幕阅读器读不出字段含义。",
      fix: "每个输入配 <label for=\"id\">（或包裹式 label）；搜索框至少给 aria-label。",
    });
  }

  return out;
}

/** 把违规清单压成人话，直接塞进错误消息 → @Healer 的修复清单 */
export function formatViolationsForHealer(violations: ModernWebViolation[]): string {
  if (!violations.length) return "";
  return violations
    .map((v, i) => `${i + 1}. [${v.rule}] ${v.detail}\n   → 改法：${v.fix}`)
    .join("\n");
}

/** 门禁结论：通过 / 打回（打回时带上完整清单） */
export function judgeModernWeb(
  path: string,
  html: string,
): { ok: boolean; code?: string; violations: ModernWebViolation[]; message?: string } {
  if (!isModernWebTarget(path)) return { ok: true, violations: [] };
  const violations = scanModernWebHtml(html);
  if (!violations.length) return { ok: true, violations: [] };
  return {
    ok: false,
    code: MODERN_WEB_ERROR_CODE,
    violations,
    message:
      `产物 ${path} 未通过现代 Web 规范门禁（${violations.length} 处违规）。必须逐条改完再交付：\n` +
      formatViolationsForHealer(violations),
  };
}
