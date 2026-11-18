//
// 网页 AI「限流 / 额度用尽」识别（2026-11-18 真机教训）。
//
// 现象：DeepSeek 页面已经写明「服务器繁忙，使用额度已达上限，将于 2026年11月19日 01:00 恢复」，
// 平台日志却还在「45 秒内网页没有任何新内容」→「回传纠正指令」→「第 2 轮」，
// 对着一个明确拒绝服务的站点死等，把用户需求一遍遍吵醒。
//
// 这里的短语表必须与 `src-tauri/scripts/web_ai_bridge.js` 里的 LIMIT_SIGNS 完全一致：
// 桥接（注入网页的 JS）负责第一现场识别并上报 `engine-limited`，
// 前端这份用于日志/兜底二次判定。`tests/engineLimit.spec.ts` 会校验两边不漂移。
export const LIMIT_SIGNS = [
  "使用额度已达上限",
  "额度已达上限",
  "额度已用完",
  "额度已耗尽",
  "今日次数已用完",
  "对话次数已达上限",
  "免费额度已用完",
  "次数已用完",
  "服务器繁忙",
  "请等会儿再来",
  "请稍后再试",
  "请稍后重试",
  "请求过于频繁",
  "访问人数过多",
  "服务暂时不可用",
  "服务不可用",
  "rate limit",
  "quota exceeded",
  "too many requests",
  "temporarily unavailable",
] as const;

/** 命中返回命中的短语，未命中返回空串（不区分大小写，兼容英文站点） */
export function detectLimitBlock(text: string | null | undefined): string {
  const t = String(text ?? "").toLowerCase();
  if (!t) return "";
  for (const sign of LIMIT_SIGNS) {
    if (t.includes(sign.toLowerCase())) return sign;
  }
  return "";
}

/**
 * 人机验证（滑块 / 扫码 / 点选）识别。
 * 真机 17:45 切到千问后弹「亲，请拖动下方滑块完成验证」，平台毫无察觉，
 * 继续每 20 秒强制空抓一次。与桥接 CAPTCHA_SIGNS 保持一致。
 */
export const CAPTCHA_SIGNS = [
  "拖动下方滑块",
  "拖动滑块",
  "请拖动",
  "完成验证",
  "人机验证",
  "安全验证",
  "滑块验证",
  "点击反馈",
  "扫码验证",
  "captcha",
  "verify you are human",
] as const;

export function detectCaptcha(text: string | null | undefined): string {
  const t = String(text ?? "").toLowerCase();
  if (!t) return "";
  for (const sign of CAPTCHA_SIGNS) {
    if (t.includes(sign.toLowerCase())) return sign;
  }
  return "";
}
