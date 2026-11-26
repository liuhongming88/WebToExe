<template>
  <div v-if="visible" class="cip">
    <div class="cip-head">
      <div class="cip-title">📷 截图请缨</div>
      <button class="cip-x" type="button" title="忽略" @click="clip.dismiss()">×</button>
    </div>
    <div class="cip-body">
      <img v-if="clip.pending?.dataUrl" class="cip-thumb" :src="clip.pending.dataUrl" alt="截图预览" />
      <div class="cip-info">
        <div class="cip-status">
          <span v-if="clip.pending?.ocrStatus === 'pending'" class="cip-ocr pending">正在识别文字…</span>
          <span v-else-if="clip.pending?.ocrStatus === 'done'" class="cip-ocr ok">
            已识别 {{ clip.pending.ocr.length }} 字
          </span>
          <span v-else class="cip-ocr bad">未识别到文字，仍可识图</span>
        </div>
        <div v-if="clip.pending?.ocr" class="cip-ocr-text">{{ ocrPreview }}</div>
        <div v-else class="cip-ocr-text muted">
          截图已进剪贴板。要我看看这张图、帮你继续下一步吗？
        </div>
      </div>
    </div>

    <div v-if="clip.pending?.analysis" class="cip-analysis">{{ clip.pending.analysis }}</div>

    <div class="cip-actions">
      <button class="cip-btn primary" type="button" :disabled="clip.pending?.analyzing" @click="clip.analyze()">
        {{ clip.pending?.analyzing ? "分析中…" : "让主脑看看" }}
      </button>
      <button class="cip-btn" type="button" :disabled="!clip.pending?.ocr" @click="copyOcr">复制文字</button>
      <button class="cip-btn ghost" type="button" @click="clip.dismiss()">忽略</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useClipImageStore } from "../../stores/clipImage";
import { useSessionModeStore } from "../../stores/sessionMode";
import { useKidmodeStore } from "../../stores/kidmode";

const clip = useClipImageStore();
const session = useSessionModeStore();
const kid = useKidmodeStore();
const visible = computed(() => !!clip.pending && session.isBuild && !kid.enabled);
const ocrPreview = computed(() => {
  const t = clip.pending?.ocr || "";
  return t.length > 180 ? `${t.slice(0, 180)}…` : t;
});

async function copyOcr() {
  if (!clip.pending?.ocr) return;
  try {
    await navigator.clipboard.writeText(clip.pending.ocr);
  } catch {
    /* 复制失败不影响气泡，用户可手动选中 */
  }
}
</script>

<style scoped>
.cip {
  position: absolute;
  right: 18px;
  bottom: 74px;
  z-index: 9000;
  width: 360px;
  padding: 10px 12px 12px;
  border-radius: 12px;
  background: var(--bg-panel);
  color: var(--text-main);
  border: 1px solid var(--border-color);
  box-shadow: 0 14px 40px rgba(0, 0, 0, 0.28);
}
.cip-head { display: flex; align-items: center; justify-content: space-between; }
.cip-title { font-size: var(--fs-13); font-weight: 700; }
.cip-x {
  width: 22px; height: 22px; border: 0; border-radius: 6px;
  background: transparent; color: var(--text-muted); font-size: 17px; line-height: 1; cursor: pointer;
}
.cip-x:hover { background: var(--bg-elevated); color: var(--text-main); }
.cip-body { display: flex; gap: 10px; margin-top: 8px; }
.cip-thumb { width: 132px; height: 84px; object-fit: cover; border-radius: 8px; border: 1px solid var(--border-color); background: var(--bg-elevated); }
.cip-info { min-width: 0; flex: 1; }
.cip-status { font-size: var(--fs-12); }
.cip-ocr.pending { color: #d97706; }
.cip-ocr.ok { color: #16a34a; }
.cip-ocr.bad { color: #d97706; }
.cip-ocr-text {
  margin-top: 5px; font-size: var(--fs-12); line-height: 1.55;
  max-height: 64px; overflow: auto; white-space: pre-wrap; word-break: break-word;
}
.cip-ocr-text.muted { color: var(--text-muted); }
.cip-analysis {
  margin-top: 8px; padding: 7px 8px; border-radius: 8px;
  background: var(--bg-elevated); border: 1px solid var(--border-color);
  font-size: var(--fs-12); line-height: 1.55; max-height: 150px; overflow: auto; white-space: pre-wrap;
}
.cip-actions { display: flex; gap: 7px; margin-top: 10px; }
.cip-btn {
  height: 28px; padding: 0 10px; border-radius: 7px; cursor: pointer;
  border: 1px solid var(--border-color); background: var(--bg-elevated); color: var(--text-main);
  font-size: var(--fs-12);
}
.cip-btn:hover { border-color: var(--accent); }
.cip-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.cip-btn.primary:hover { opacity: 0.9; }
.cip-btn.ghost { background: transparent; color: var(--text-muted); }
.cip-btn:disabled { opacity: 0.55; cursor: default; }
</style>
