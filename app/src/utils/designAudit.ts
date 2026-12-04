// Apple HIG 设计审查（功能层）
//
// 来源：把 apple-design-skill（BDEfvox，MIT）的 audit.py / contrast.py 蒸馏成平台可执行函数。
// 只保留「平台产物形态 = Web(HTML/CSS)」可用的 15 条规则（WB001–WB015）；
// SwiftUI 的 19 条（SW001–SW019）不适用——平台不产 Swift，故不搬。
//
// 与 designIntelligence.ts 的分工：
//   - designIntelligence：把规范写成 prompt，让模型「尽量照着做」（软约束）
//   - designAudit：对产出的代码做静态检查，把问题变成可枚举的清单（硬检查）
//
// 设计原则：
//   - 纯函数、零依赖、可单测；不做 AST 解析，用启发式正则（与上游 audit.py 同思路）。
//   - 结果只作为「线索」，不是最终判定——每条都带 evidence 和修复建议。
//   - 误报控制：代码不像 HTML/CSS 时直接返回空；无法判定的对比度返回 null 而非编造。

export type HIGSeverity = "high" | "medium" | "low";

export interface DesignFinding {
  /** 规则编号：WB001–WB015（对齐上游 audit.py 的编号，便于溯源） */
  rule: string;
  severity: HIGSeverity;
  /** 问题一句话说明 */
  message: string;
  /** 修复建议（可直接照做） */
  hint: string;
  /** 命中的代码片段（截断到 120 字符） */
  evidence?: string;
}

export interface AuditOptions {
  /** 是否要求支持深色模式（默认 true；纯打印页等可关掉） */
  requireDarkMode?: boolean;
  /** 正文最小对比度（默认 4.5，WCAG AA） */
  minContrast?: number;
  /** 大字最小对比度（≥18px 或字重≥600，默认 3.0） */
  minLargeContrast?: number;
  /** 最小可读字号 px（默认 11，对齐 WB001） */
  minFontSizePx?: number;
  /** 最小触控目标 px（默认 44） */
  minTargetPx?: number;
  /** 最多返回多少条（默认 60，防刷屏） */
  maxFindings?: number;
}

/* ---------------------------- 颜色与对比度 ---------------------------- */

interface RGB {
  r: number;
  g: number;
  b: number;
  a: number;
}

const NAMED_COLORS: Record<string, string> = {
  white: "#FFFFFF",
  black: "#000000",
  red: "#FF0000",
  green: "#008000",
  blue: "#0000FF",
  gray: "#808080",
  grey: "#808080",
};

/** 解析 #rgb / #rrggbb / #rrggbbaa / rgb() / rgba() / 常见命名色；失败返回 null */
export function parseColor(input: string): RGB | null {
  const raw = String(input ?? "").trim().toLowerCase();
  if (!raw || raw === "transparent" || raw === "inherit" || raw === "currentcolor") return null;

  const named = NAMED_COLORS[raw];
  if (named) return parseColor(named);

  if (raw.startsWith("#")) {
    const hex = raw.slice(1);
    if (hex.length === 3) {
      const [r, g, b] = hex.split("").map((c) => parseInt(c + c, 16));
      return Number.isNaN(r) ? null : { r, g, b, a: 1 };
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return Number.isNaN(r) ? null : { r, g, b, a };
    }
    return null;
  }

  const m = /^rgba?\(\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*[, ]\s*([\d.]+)\s*(?:[,/]\s*([\d.]+%?)\s*)?\)$/.exec(raw);
  if (m) {
    const a = m[4] ? (m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4])) : 1;
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a };
  }
  return null;
}

/** 半透明色按给定底色合成，便于对比度可判定 */
function compositeOver(fg: RGB, bg: RGB): RGB {
  if (fg.a >= 1) return fg;
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

function srgbToLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** WCAG 相对亮度 */
export function relativeLuminance(color: RGB): number {
  return (
    0.2126 * srgbToLinear(color.r) +
    0.7152 * srgbToLinear(color.g) +
    0.0722 * srgbToLinear(color.b)
  );
}

/**
 * WCAG 对比度（1–21）。任一颜色无法解析返回 null——不编造数值。
 * 半透明前景按白底合成（最常见的默认底），并在结果上不做四舍五入以外的推断。
 */
export function contrastRatio(fg: string, bg: string): number | null {
  const f = parseColor(fg);
  const b = parseColor(bg);
  if (!f || !b) return null;
  const fgSolid = compositeOver(f, b);
  const bgSolid = compositeOver(b, { r: 255, g: 255, b: 255, a: 1 });
  const l1 = relativeLuminance(fgSolid);
  const l2 = relativeLuminance(bgSolid);
  const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  return Math.round(ratio * 100) / 100;
}

/* ---------------------------- 审查规则 ---------------------------- */

/** 上游旧色值（2025 前 Apple 系统色），出现即提示换新 */
const LEGACY_APPLE_HEXES = ["#007aff", "#ff3b30", "#ff9500", "#5856d6", "#af52de"];

function snippet(text: string, at: number, len = 60): string {
  return text.slice(Math.max(0, at), Math.min(text.length, at + len)).replace(/\s+/g, " ").trim();
}

function pxOf(value: string): number | null {
  const m = /^([\d.]+)\s*(px|rem|em|pt)?$/i.exec(value.trim());
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (Number.isNaN(n)) return null;
  const unit = (m[2] ?? "px").toLowerCase();
  if (unit === "rem" || unit === "em") return n * 16;
  if (unit === "pt") return (n * 4) / 3;
  return n;
}

/** 把 CSS 拆成规则块，便于「同一作用域」判定 */
function cssBlocks(code: string): { selector: string; body: string }[] {
  const out: { selector: string; body: string }[] = [];
  const re = /([^{}@]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) {
    out.push({ selector: m[1].trim(), body: m[2] });
  }
  return out;
}

/**
 * 对 HTML/CSS（可混合）做 Apple HIG 静态审查。
 * 输入既可以是单个 .html 文件全文，也可以只是一段 <style> 或 CSS。
 */
export function auditDesignCode(code: string, opts: AuditOptions = {}): DesignFinding[] {
  const src = String(code ?? "");
  if (!src.trim()) return [];
  // 不像 UI 代码就不查（纯 TS/Python/日志），避免误报
  if (!/[<{]/.test(src)) return [];

  const minFont = opts.minFontSizePx ?? 11;
  const minTarget = opts.minTargetPx ?? 44;
  const minContrast = opts.minContrast ?? 4.5;
  const minLargeContrast = opts.minLargeContrast ?? 3;
  const max = opts.maxFindings ?? 60;

  const findings: DesignFinding[] = [];
  const push = (f: DesignFinding) => {
    if (findings.length < max) findings.push(f);
  };

  const blocks = cssBlocks(src);
  const has = (re: RegExp) => re.test(src);

  /* WB001 字号过小 */
  for (const { selector, body } of blocks) {
    const m = /font-size\s*:\s*([^;]+)/i.exec(body);
    if (!m) continue;
    const px = pxOf(m[1]);
    if (px !== null && px < minFont) {
      push({
        rule: "WB001",
        severity: "high",
        message: `字号 ${px}px 低于可读下限 ${minFont}px`,
        hint: `正文不小于 ${minFont}px；Apple 基准正文 17px，紧凑面板 13px。`,
        evidence: `${selector} { font-size: ${m[1].trim()} }`,
      });
      break;
    }
  }

  /* WB002 禁止缩放 */
  if (/user-scalable\s*=\s*['"]?(no|0)|maximum-scale\s*=\s*['"]?1(\.0)?\b/i.test(src)) {
    push({
      rule: "WB002",
      severity: "high",
      message: "viewport 禁止了用户缩放",
      hint: "去掉 user-scalable=no / maximum-scale=1，允许双指缩放（无障碍硬要求）。",
      evidence: snippet(src, src.search(/user-scalable|maximum-scale/i)),
    });
  }

  /* WB003 outline:none 且无焦点替代 */
  if (/outline\s*:\s*(none|0)/i.test(src) && !/:focus-visible|:focus-within/.test(src)) {
    push({
      rule: "WB003",
      severity: "high",
      message: "移除了 outline 但没有提供焦点样式",
      hint: "保留 outline 或补 :focus-visible { outline: 3px solid var(--tint) }，键盘用户必须看得见焦点。",
      evidence: snippet(src, src.search(/outline\s*:\s*(none|0)/i)),
    });
  }

  /* WB005 毛玻璃无降级 */
  if (/backdrop-filter/i.test(src)) {
    if (!/-webkit-backdrop-filter/i.test(src)) {
      push({
        rule: "WB004",
        severity: "medium",
        message: "backdrop-filter 缺少 -webkit- 前缀",
        hint: "同时写 -webkit-backdrop-filter，Safari 才生效。",
        evidence: snippet(src, src.search(/backdrop-filter/i)),
      });
    }
    if (!/@supports|prefers-reduced-transparency/i.test(src)) {
      push({
        rule: "WB005",
        severity: "medium",
        message: "毛玻璃效果没有降级方案",
        hint: "补 @supports not (backdrop-filter: blur(1px)) 的实色背景，或响应 prefers-reduced-transparency。",
        evidence: snippet(src, src.search(/backdrop-filter/i)),
      });
    }
  }

  /* WB006 动效无 reduced-motion */
  if (/(@keyframes|animation\s*:|transition\s*:)/i.test(src) && !/prefers-reduced-motion/i.test(src)) {
    push({
      rule: "WB006",
      severity: "medium",
      message: "有动效但没有 prefers-reduced-motion 兜底",
      hint: "补 @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation-duration:1ms!important; transition-duration:1ms!important } }。",
      evidence: snippet(src, src.search(/@keyframes|animation\s*:|transition\s*:/i)),
    });
  }

  /* WB007 无深色模式 */
  if (
    (opts.requireDarkMode ?? true) &&
    !/prefers-color-scheme|color-scheme\s*:|light-dark\(|\.dark\b|\[data-theme=['"]?dark/i.test(src)
  ) {
    push({
      rule: "WB007",
      severity: "medium",
      message: "没有深色模式支持",
      hint: "用 light-dark(浅, 深) 双值或 @media (prefers-color-scheme: dark)，并声明 color-scheme: light dark。",
    });
  }

  /* WB008 旧版 Apple 色值 */
  const lower = src.toLowerCase();
  for (const hex of LEGACY_APPLE_HEXES) {
    const at = lower.indexOf(hex);
    if (at >= 0) {
      push({
        rule: "WB008",
        severity: "low",
        message: `使用了 2025 前的旧 Apple 色 ${hex.toUpperCase()}`,
        hint: "换成当前系统色：蓝 #0088FF、红 #FF383C、橙 #FF8D28、靛 #6155F5、紫 #CB30E0。",
        evidence: snippet(src, at),
      });
      break;
    }
  }

  /* WB009 触控目标过小 */
  for (const { selector, body } of blocks) {
    if (!/(button|\.btn|a\b|\[role=['"]?button)/i.test(selector)) continue;
    const h = /(?:^|;)\s*(?:min-)?height\s*:\s*([^;]+)/i.exec(body);
    if (h) {
      const px = pxOf(h[1]);
      if (px !== null && px < minTarget) {
        push({
          rule: "WB009",
          severity: "medium",
          message: `可点元素高度 ${px}px 小于 ${minTarget}px`,
          hint: `按钮/链接触控目标不小于 ${minTarget}×${minTarget}px（可用 padding 撑开）。`,
          evidence: `${selector} { height: ${h[1].trim()} }`,
        });
        break;
      }
    }
  }

  /* WB010 内嵌 Apple 字体 */
  if (/@font-face[^}]*SF-?Pro|@font-face[^}]*SF-?Compact|@font-face[^}]*New-?York/i.test(src)) {
    push({
      rule: "WB010",
      severity: "high",
      message: "内嵌了 Apple 私有字体文件",
      hint: "改用系统字体栈 -apple-system, BlinkMacSystemFont, \"PingFang SC\", sans-serif，不要分发 SF Pro 字体文件。",
      evidence: snippet(src, src.search(/@font-face/i)),
    });
  }

  /* WB011 Apple 标志字符 */
  if (/\uF8FF|&#x?f8ff;?|&#63743;/i.test(src)) {
    push({
      rule: "WB011",
      severity: "high",
      message: "出现 Apple 商标字符（\\uF8FF）",
      hint: "移除该字符；苹果标志属商标，不得在界面中直接使用。",
    });
  }

  /* WB012 viewport-fit=cover 无安全区 */
  if (/viewport-fit\s*=\s*['"]?cover/i.test(src) && !/env\(safe-area-inset/i.test(src)) {
    push({
      rule: "WB012",
      severity: "medium",
      message: "声明了 viewport-fit=cover 却没处理安全区",
      hint: "补 padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)。",
      evidence: snippet(src, src.search(/viewport-fit/i)),
    });
  }

  /* WB013 仅 hover 显示内容 */
  if (/:hover/.test(src) && /(opacity\s*:\s*1|visibility\s*:\s*visible)/i.test(src)) {
    if (!/:focus-within|:focus-visible/.test(src)) {
      push({
        rule: "WB013",
        severity: "medium",
        message: "内容只在 :hover 时显示，键盘/触屏用户拿不到",
        hint: "同时提供 :focus-within / :focus-visible 显示，或默认常显。",
        evidence: snippet(src, src.search(/:hover/)),
      });
    }
  }

  /* WB014 对比度不足（同一声明块内的 color + background 才可判定） */
  for (const { selector, body } of blocks) {
    const fg = /(?:^|;)\s*color\s*:\s*([^;]+)/i.exec(body);
    const bg = /(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)/i.exec(body);
    if (!fg || !bg) continue;
    const ratio = contrastRatio(fg[1].trim(), bg[1].trim());
    if (ratio === null) continue;
    const largeText = /font-size\s*:\s*([^;]+)/i.exec(body);
    const large = largeText ? (pxOf(largeText[1]) ?? 0) >= 18 : false;
    const threshold = large ? minLargeContrast : minContrast;
    if (ratio < threshold) {
      push({
        rule: "WB014",
        severity: "high",
        message: `文字与背景对比度 ${ratio}:1，低于 ${threshold}:1`,
        hint: `加深文字色或调亮/调暗背景，达到 ${threshold}:1 以上；不要用「浅灰底 + 灰字」。`,
        evidence: `${selector} { color: ${fg[1].trim()}; background: ${bg[1].trim()} }`,
      });
    }
  }

  /* WB015 半圆弧角（12–200px 且无连续曲线） */
  for (const { selector, body } of blocks) {
    const m = /border-radius\s*:\s*([^;]+)/i.exec(body);
    if (!m) continue;
    const px = pxOf(m[1]);
    if (px !== null && px >= 12 && px <= 200) {
      push({
        rule: "WB015",
        severity: "low",
        message: `圆角 ${px}px 落在「半圆不圆」区间`,
        hint: "Apple 圆角走阶梯 6/8/12/20/26/999px；要平滑曲线用 corner-shape: squircle（不支持时退回阶梯值）。",
        evidence: `${selector} { border-radius: ${m[1].trim()} }`,
      });
      break;
    }
  }

  return findings;
}

/** 汇总成一行人类可读结论（给日志/验收用） */
export function auditSummary(findings: DesignFinding[]): string {
  if (!findings.length) return "HIG 审查通过：未发现明显问题。";
  const by = { high: 0, medium: 0, low: 0 };
  for (const f of findings) by[f.severity] += 1;
  return `HIG 审查发现 ${findings.length} 项：高 ${by.high} / 中 ${by.medium} / 低 ${by.low}`;
}

/** 是否达到交付门槛（无高危问题） */
export function auditPasses(findings: DesignFinding[]): boolean {
  return !findings.some((f) => f.severity === "high");
}

/** 把高危项压成「可直接照做」的修复清单，供打回时喂给模型 */
export function formatFindingsForRepair(findings: DesignFinding[]): string {
  if (!findings.length) return "";
  return findings
    .map((f, i) => `${i + 1}. [${f.rule}] ${f.message}${f.evidence ? `（${f.evidence}）` : ""}\n   → 改法：${f.hint}`)
    .join("\n");
}

/**
 * 落盘门禁：网页产物写出后自动跑一次 HIG 审查。
 * 语义：高危 = 阻断（必须改完再交付）；中/低危 = 仅记录，不阻断也不打回，
 * 避免「没写深色模式」这类风格项把正常任务卡死。
 */
export function designGate(code: string): {
  ok: boolean;
  findings: DesignFinding[];
  blocking: DesignFinding[];
  advisories: DesignFinding[];
  message: string;
} {
  const findings = auditDesignCode(code);
  const blocking = findings.filter((f) => f.severity === "high");
  const advisories = findings.filter((f) => f.severity !== "high");
  return {
    ok: blocking.length === 0,
    findings,
    blocking,
    advisories,
    message: blocking.length
      ? `该网页未通过 Apple HIG 设计门禁（${blocking.length} 项高危，共 ${findings.length} 项）。逐条改完再写盘：\n` +
        formatFindingsForRepair(blocking)
      : "",
  };
}
