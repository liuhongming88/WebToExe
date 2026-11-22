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
      const imagePath = this.pending.imagePath;
      const d = new Date();
      const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
      api.appendHistoryLog(day, [`[CLIP] 主脑看图：已触发分析 ${imagePath}`]).catch(() => {});
      this.pending.analyzing = true;
      const ocr = this.pending.ocr;
      try {
        const res = await api.desktopLook(
          imagePath,
          `这是用户刚截的图。${ocr ? `屏幕文字识别结果：\n${ocr}\n` : ""}请告诉我图里在做什么、用户可能想让我做什么，并给出下一步建议。`,
        );
        // 分析期间可能又截了新图：只把结果写回同一张图的 pending，避免串台。
        if (!this.pending || this.pending.imagePath !== imagePath) return;
        const summary = (res?.summary || "").trim() || (res?.texts || []).join("\n").trim();
        this.pending.analysis = summary
          ? summary
          : ocr
            ? `当前模型未返回识图结论（可能不支持视觉）。已识别到的屏幕文字：\n${ocr.slice(0, 600)}`
            : "已分析，但没有返回可读结论（当前模型可能不支持视觉，可换一个视觉模型再试）。";
      } catch (e) {
        if (!this.pending || this.pending.imagePath !== imagePath) return;
        this.pending.analysis = `分析失败：${errMsg(e)}`;
      } finally {
        if (this.pending && this.pending.imagePath === imagePath) this.pending.analyzing = false;
      }
    },
  },
});
