// 剪贴板侦测的轻量反馈：网址 / 长文本给一句提示，代码与图片走各自的预览请缨，不重复打扰。
import { describe, expect, it } from "vitest";
import { clipboardFeedback } from "../src/utils/clipboardFeedback";

describe("clipboardFeedback · 轻量反馈", () => {
  it("网址给出可读提示并截断超长链接", () => {
    const text = clipboardFeedback({
      kind: "url",
      preview: `https://example.com/${"a".repeat(200)}`,
      bytes: 220,
    })!;
    expect(text).toContain("已识别剪贴板网址");
    expect(text).toContain("https://example.com/");
    expect(text.length).toBeLessThan(120);
  });

  it("长文本只提示已识别与体积，不暴露正文", () => {
    const text = clipboardFeedback({
      kind: "text",
      preview: "这是一段很长的隐私正文".repeat(50),
      bytes: 4096,
    })!;
    expect(text).toContain("已识别剪贴板长文本");
    expect(text).toContain("4096B");
    expect(text).not.toContain("隐私正文");
  });

  it("代码与图片不重复提示（已有预览请缨链路）", () => {
    expect(clipboardFeedback({ kind: "code", preview: "int main(){}", bytes: 12 })).toBeNull();
    expect(clipboardFeedback({ kind: "image", preview: "截图", bytes: 1024 })).toBeNull();
  });
});
