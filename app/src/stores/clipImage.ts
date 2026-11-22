// V9.0 剪贴板截图请缨：后端捕获 CF_DIB → 落盘 PNG → Windows OCR，
// 前端先弹气泡，OCR 结果异步补上；用户点“让主脑看看”直接走 desktop_look 视觉分析。
import { defineStore } from "pinia";
import { api, errMsg } from "../api/invoke";

export interface PendingImage {
  imagePath: string;
  dataUrl: string;
  bytes: number;
  ocr: string;
  ocrStatus: "pending" | "done" | "failed";
  analysis: string;
  analyzing: boolean;
}

export const useClipImageStore = defineStore("clipImage", {
  state: () => ({
    pending: null as PendingImage | null,
  }),
  actions: {
    offer(p: { imagePath?: string; imageDataUrl?: string; bytes?: number }) {
      if (!p.imagePath) return;
      this.pending = {
        imagePath: p.imagePath,
        dataUrl: p.imageDataUrl || "",
        bytes: p.bytes || 0,
        ocr: "",
        ocrStatus: "pending",
        analysis: "",
        analyzing: false,
      };
    },
    applyOcr(p: { imagePath: string; text: string; ok: boolean }) {
      if (!this.pending || this.pending.imagePath !== p.imagePath) return;
      this.pending.ocr = p.text || "";
      this.pending.ocrStatus = p.ok ? "done" : "failed";
    },
    dismiss() {
      this.pending = null;
    },
    async analyze() {
      if (!this.pending || this.pending.analyzing) return;
      this.pending.analyzing = true;
      const ocr = this.pending.ocr;
      try {
        const res = await api.desktopLook(
          this.pending.imagePath,
          `这是用户刚截的图。${ocr ? `屏幕文字识别结果：\n${ocr}\n` : ""}请告诉我图里在做什么、用户可能想让我做什么，并给出下一步建议。`,
        );
        this.pending.analysis =
          res?.summary || res?.texts?.join("\n") || "已分析，但没有返回可读结论。";
      } catch (e) {
        this.pending.analysis = `分析失败：${errMsg(e)}`;
      } finally {
        if (this.pending) this.pending.analyzing = false;
      }
    },
  },
});
