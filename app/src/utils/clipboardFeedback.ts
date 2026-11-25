// 剪贴板侦测的轻量反馈文案（V9 功能③ M2）。
// 只负责「事件 → 一句人话」，是否提示由 main.ts 决定；短文本/未知类型返回 null 不打扰。
// 隐私边界：侦测开关关闭时后端根本不发事件，这里不需要额外判断。

export interface ClipboardWatchPayload {
  kind: string;
  preview: string;
  bytes: number;
  imagePath?: string;
  imageDataUrl?: string;
  /** 捕获时的文本快照；确认分析时绝不重读系统剪贴板 */
  content?: string;
}

/** 截断预览，避免把整段长文本塞进 toast */
function clip(text: string, max: number): string {
  const t = (text || "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/**
 * 生成轻量反馈文案：
 * - 网址：告诉用户已识别到链接，可直接粘贴到需求框；
 * - 长文本：只提示已识别与体积，不展示隐私内容；
 * - 代码 / 图片：已有预览请缨链路，不重复弹提示。
 */
export function clipboardFeedback(p: ClipboardWatchPayload): string | null {
  if (p.kind === "url") {
    const u = clip(p.preview, 80);
    return u ? `🔗 已识别剪贴板网址：${u}` : "🔗 已识别剪贴板网址";
  }
  if (p.kind === "text") {
    return `📋 已识别剪贴板长文本${p.bytes ? `（${p.bytes}B）` : ""}，需要时可直接粘贴到需求框`;
  }
  return null;
}
