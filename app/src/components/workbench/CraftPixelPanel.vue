<template>
  <div class="craft-mask" :class="{ 'craft-grabbing': grabbing }" @click.self="close">
    <div class="craft-modal">
      <div class="craft-head">
        <span class="craft-title">📐 Craft 像素裁图</span>
        <span class="craft-sub">抓右侧网页 → 像素级框选 → 精确裁切 PNG</span>
        <button class="craft-close" title="关闭（Esc）" @click="close">✕</button>
      </div>

      <div class="craft-body">
        <!-- 状态提示 -->
        <div v-if="msg" :class="['craft-msg', msg.ok ? 'ok' : 'err']">{{ msg.text }}</div>

        <!-- 未截取：引导 + 截取按钮 -->
        <div v-if="!captured" class="craft-empty">
          <div class="craft-empty-tip">
            <p>① 先在右侧打开一个网页（AI 对话 / 站点）。</p>
            <p>② 点下方按钮抓取该网页的<b>物理分辨率</b>像素图。</p>
            <p>③ 图上框选矩形，按<b>原图像素坐标</b>精确裁切。</p>
          </div>
          <button class="craft-btn primary" :disabled="loading" @click="capture">
            <span v-if="loading" class="craft-spin" />
            {{ loading ? "抓取中…" : "🖼️ 截取网页像素" }}
          </button>
        </div>

        <!-- 已截取：图 + 选区 + 裁切 -->
        <div v-else class="craft-stage">
          <div
            ref="stageRef"
            class="craft-canvas"
            @pointerdown="onDown"
            @pointermove="onMove"
            @pointerup="onUp"
            @pointerleave="onUp"
          >
            <img
              ref="imgRef"
              :src="captured.image"
              alt="网页像素"
              class="craft-img"
              draggable="false"
              @load="onImgLoad"
              @dragstart.prevent
            />
            <!-- 选区框（显示坐标 = 原始坐标 × 显示缩放） -->
            <div
              v-if="selBox"
              class="craft-sel"
              :style="selBoxStyle"
            >
              <span class="craft-sel-tag">{{ selW }} × {{ selH }} px</span>
            </div>
          </div>

          <div class="craft-info">
            <span>截图 <b>{{ captured.pixelWidth }} × {{ captured.pixelHeight }}</b> px</span>
            <span v-if="selBox"> · 选区 <b>{{ selW }} × {{ selH }}</b> px</span>
          </div>

          <!-- 操作行 -->
          <div class="craft-actions">
            <button class="craft-btn" :disabled="!sel" @click="crop">
              ✂️ 裁切选区
            </button>
            <button
              class="craft-btn primary"
              :disabled="!result || saving"
              @click="saveResult"
            >
              <span v-if="saving" class="craft-spin" />
              {{ saving ? "保存中…" : "💾 保存 PNG" }}
            </button>
            <button class="craft-btn" @click="reset">🔄 重新截取</button>
          </div>

          <!-- 裁切结果预览 -->
          <div v-if="result" class="craft-result">
            <div class="craft-result-head">
              <span>✅ 裁切结果 <b>{{ result.w }} × {{ result.h }}</b> px</span>
              <span v-if="savedPath" class="craft-path">已保存：{{ savedPath }}</span>
            </div>
            <img :src="result.dataUri" alt="裁切结果" class="craft-result-img" />
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { api, errMsg } from '../../api/invoke';
import { useWebchatStore } from '../../stores/webchat';
import type { CaptureWebPixels } from '../../api/invoke';

const emit = defineEmits<{ (e: 'close'): void }>();
const webchat = useWebchatStore();

const captured = ref<CaptureWebPixels | null>(null);
const loading = ref(false);
/** 抓取瞬间面板隐身：让被弹窗守卫藏起来的原生网页重新露出，PrintWindow 才抓得到真实网页内容 */
const grabbing = ref(false);
const saving = ref(false);
const msg = ref<{ ok: boolean; text: string } | null>(null);
const savedPath = ref('');

const stageRef = ref<HTMLElement | null>(null);
const imgRef = ref<HTMLImageElement | null>(null);

/** 显示坐标上的选区（拖拽中） */
const drag = ref<{ sx: number; sy: number; cx: number; cy: number } | null>(null);
/** 原始像素坐标上的选区 */
const sel = ref<{ x: number; y: number; w: number; h: number } | null>(null);
const result = ref<{ dataUri: string; w: number; h: number } | null>(null);

/** 显示像素 → 原始像素的缩放比 */
function scale(): number {
  const img = imgRef.value;
  if (!img || !captured.value?.pixelWidth) return 1;
  return img.clientWidth / captured.value.pixelWidth;
}

/** 选区（显示坐标）：拖拽中用实时 drag，松手后回退到已确定的 sel，保证选区框不消失 */
const selBox = computed(() => {
  if (drag.value) {
    const { sx, sy, cx, cy } = drag.value;
    const w = Math.abs(cx - sx);
    const h = Math.abs(cy - sy);
    if (w < 2 || h < 2) return null;
    return { x: Math.min(sx, cx), y: Math.min(sy, cy), w, h };
  }
  // 松手后把原始像素坐标换算回显示坐标，用户能一直看见自己框了哪一块
  if (sel.value && captured.value) {
    const s = scale();
    return {
      x: sel.value.x * s,
      y: sel.value.y * s,
      w: sel.value.w * s,
      h: sel.value.h * s,
    };
  }
  return null;
});

const selBoxStyle = computed(() => {
  const s = selBox.value;
  if (!s) return {};
  return {
    left: `${s.x}px`,
    top: `${s.y}px`,
    width: `${s.w}px`,
    height: `${s.h}px`,
  };
});

/** 选区尺寸（原始像素，四舍五入） */
const selW = computed(() => (sel.value ? Math.round(sel.value.w) : 0));
const selH = computed(() => (sel.value ? Math.round(sel.value.h) : 0));

function onImgLoad() {
  // 图片加载后清掉无效选区
  sel.value = null;
  drag.value = null;
}

function localPos(e: PointerEvent) {
  const rect = stageRef.value?.getBoundingClientRect();
  if (!rect) return { x: 0, y: 0 };
  return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

function onDown(e: PointerEvent) {
  if (!captured.value) return;
  const p = localPos(e);
  drag.value = { sx: p.x, sy: p.y, cx: p.x, cy: p.y };
  result.value = null;
  savedPath.value = '';
  (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
}

function onMove(e: PointerEvent) {
  if (!drag.value) return;
  const p = localPos(e);
  drag.value.cx = p.x;
  drag.value.cy = p.y;
}

function onUp() {
  if (!drag.value) return;
  const box = selBox.value;
  if (box) {
    const s = scale();
    sel.value = {
      x: Math.round(box.x / s),
      y: Math.round(box.y / s),
      w: Math.round(box.w / s),
      h: Math.round(box.h / s),
    };
  } else {
    sel.value = null;
  }
  drag.value = null;
}

async function capture() {
  loading.value = true;
  msg.value = null;
  result.value = null;
  savedPath.value = '';
  try {
    if (!webchat.mounted) {
      msg.value = { ok: false, text: '请先在右侧打开一个网页（AI 对话/站点），再截取像素' };
      return;
    }
    // 裁图面板本身是全屏遮罩，会被「弹窗置顶守卫」判定为弹层 → 原生子 Webview
    // 被临时隐藏，PrintWindow 只能抓到黑块 + 面板残影。抓取瞬间把面板隐身，
    // 守卫放行网页，等原生层显示并完成一帧合成后再抓，抓完自动恢复面板。
    grabbing.value = true;
    await nextTick();
    await new Promise((r) => setTimeout(r, 450));
    const r = await api.captureWebPixels();
    if (!r.ok) {
      msg.value = { ok: false, text: r.message || '截取失败，请稍后再试' };
      return;
    }
    captured.value = r;
  } catch (e) {
    msg.value = { ok: false, text: `截取失败：${errMsg(e)}` };
  } finally {
    grabbing.value = false;
    loading.value = false;
  }
}

/** 在原图像素坐标上精确裁切（canvas.drawImage 用源矩形 = 精确像素） */
function crop() {
  if (!captured.value || !sel.value || !imgRef.value) return;
  const img = imgRef.value;
  const { x, y, w, h } = sel.value;
  const cw = Math.max(1, Math.round(w));
  const ch = Math.max(1, Math.round(h));
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  // 用源图的自然像素坐标精确取样
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(img, x, y, cw, ch, 0, 0, cw, ch);
  result.value = { dataUri: canvas.toDataURL('image/png'), w: cw, h: ch };
}

async function saveResult() {
  if (!result.value) return;
  saving.value = true;
  savedPath.value = '';
  try {
    const name = `craft-pixel-${result.value.w}x${result.value.h}.png`;
    const r = await api.savePixelPng(result.value.dataUri, name);
    if (r.saved) {
      savedPath.value = r.path || '';
      msg.value = { ok: true, text: '✅ 已保存 PNG' };
    } else {
      msg.value = { ok: false, text: '已取消保存' };
    }
  } catch (e) {
    msg.value = { ok: false, text: `保存失败：${errMsg(e)}` };
  } finally {
    saving.value = false;
  }
}

function reset() {
  captured.value = null;
  result.value = null;
  sel.value = null;
  drag.value = null;
  msg.value = null;
  savedPath.value = '';
}

function close() {
  emit('close');
}
</script>

<style scoped>
/* 抓取瞬间整面板隐身：visibility:hidden 会让弹窗守卫跳过它，从而放行网页原生层。
   不能用 opacity（守卫仍判定为可见弹层，网页依旧被藏），也不用 display:none（会丢失布局）。 */
.craft-grabbing {
  visibility: hidden;
}

.craft-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.55);
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
}
.craft-modal {
  background: var(--surface-1);
  border: 1px solid #333;
  border-radius: 12px;
  width: 780px;
  max-width: calc(92vw / var(--ui-scale, 1));
  max-height: calc(90vh / var(--ui-scale, 1));
  display: flex;
  flex-direction: column;
  box-shadow: 0 18px 50px rgba(0, 0, 0, 0.5);
}
.craft-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 18px;
  border-bottom: 1px solid #333;
}
.craft-title { font-size: 15px; font-weight: 700; color: #fff; }
.craft-sub { font-size: 12px; color: #8b8b96; flex: 1; }
.craft-close {
  background: transparent; border: none; color: #8b8b96;
  font-size: 16px; cursor: pointer; padding: 2px 6px; border-radius: 4px;
}
.craft-close:hover { background: var(--c-alert); color: #fff; }
.craft-body {
  padding: 16px 18px 20px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.craft-msg { font-size: var(--fs-13); padding: 8px 12px; border-radius: 7px; }
.craft-msg.ok { background: rgba(46, 204, 113, 0.12); color: #6ee7b7; }
.craft-msg.err { background: rgba(231, 76, 60, 0.12); color: var(--c-alert); }
.craft-empty {
  display: flex; flex-direction: column; align-items: center; gap: 16px;
  padding: 26px 0;
}
.craft-empty-tip {
  font-size: 13px; color: #c6c6cf; line-height: 1.9;
  background: #25252e; padding: 16px 22px; border-radius: 10px;
}
.craft-empty-tip b { color: #6ee7b7; }
.craft-stage { display: flex; flex-direction: column; gap: 10px; }
.craft-canvas {
  position: relative;
  display: inline-block;
  align-self: center;
  line-height: 0;
  border: 1px solid #333;
  border-radius: 6px;
  overflow: hidden;
  background: #111;
  user-select: none;
  cursor: crosshair;
}
.craft-img {
  display: block;
  max-width: 720px;
  max-height: 460px;
  width: auto;
  height: auto;
}
.craft-sel {
  position: absolute;
  border: 1.5px solid #6ee7b7;
  background: rgba(110, 231, 183, 0.18);
  pointer-events: none;
}
.craft-sel-tag {
  position: absolute;
  top: -22px; left: 0;
  background: #6ee7b7; color: #06281c;
  font-size: var(--fs-12); font-weight: 700;
  padding: 2px 6px; border-radius: 4px;
  white-space: nowrap;
}
.craft-info { font-size: 12px; color: #8b8b96; text-align: center; }
.craft-info b { color: #6ee7b7; }
.craft-actions { display: flex; gap: 8px; justify-content: center; }
.craft-btn {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 7px 14px; border-radius: 8px; font-size: 13px; font-weight: 600;
  border: 1px solid #444; background: #2a2a35; color: #ddd; cursor: pointer;
  transition: filter 0.15s, transform 0.1s;
}
.craft-btn:hover:not(:disabled) { filter: brightness(1.15); transform: translateY(-1px); }
.craft-btn:disabled { opacity: 0.5; cursor: wait; }
.craft-btn.primary { border-color: rgba(110, 231, 183, 0.4); background: rgba(16, 185, 129, 0.16); color: #6ee7b7; }
.craft-spin {
  width: 12px; height: 12px; border-radius: 50%;
  border: 2px solid transparent; border-top-color: currentColor;
  animation: craft-spin 0.7s linear infinite;
}
@keyframes craft-spin { to { transform: rotate(360deg); } }
.craft-result {
  border: 1px dashed #3a3a46; border-radius: 8px; padding: 10px;
  display: flex; flex-direction: column; gap: 8px;
  background: #22222b;
}
.craft-result-head { font-size: 12px; color: #c6c6cf; display: flex; gap: 12px; align-items: center; }
.craft-result-head b { color: #6ee7b7; }
.craft-path { color: #8b8b96; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.craft-result-img {
  max-width: 100%; max-height: 200px; align-self: center;
  border-radius: 4px; border: 1px solid #333;
}
</style>
