<!-- 3D 助手（双形态）组件
     用法：<Assistant3D :phase="phase" :height="320" />
     形态语义：待机/思考/完成 = 助手形态；执行重活/异常 = 机械形态。
     形态切换为过场遮蔽，不出现硬跳帧。 -->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { AssistantPhase } from "./engine";
import { buildGeekAssistant, type GeekAssistant, type GeekPhase } from "./geekForm";

// 极客模式：程序化「连帽衫极客小人」（零 glb，纯代码控制）。
// 已移除 KayKit Knight/Mage glb 形态（默认从不加载，却常驻 6.9MB 安装包体积），
// 组件一律渲染程序化极客小人。

const props = withDefaults(
  defineProps<{
    phase?: AssistantPhase;
    height?: number;
    showBadge?: boolean;
    settleMs?: number;
    /** 本体可点击（语音输入） */
    clickable?: boolean;
    /** 可右键（弹出菜单） */
    contextMenu?: boolean;
    /** 是否支持鼠标按住拖动自由移动（专业 / 开发者模式助手） */
    draggable?: boolean;
  }>(),
  { phase: "idle", height: 320, showBadge: true, settleMs: 2600, clickable: true, contextMenu: true, draggable: true },
);

const emit = defineEmits<{
  (e: "click"): void;
  (e: "contextmenu", ev: MouseEvent): void;
}>();

const host = ref<HTMLDivElement | null>(null);
const canvas = ref<HTMLCanvasElement | null>(null);
const loading = ref(true);
const notice = ref("");
const currentPhase = ref<AssistantPhase>(props.phase);

let geek: GeekAssistant | null = null;
let ro: ResizeObserver | null = null;
let settleTimer: ReturnType<typeof setTimeout> | null = null;
let pulseGetter: (() => number) | null = null;
let pulseTimer: ReturnType<typeof setInterval> | null = null;

const PHASE_LABEL: Record<AssistantPhase, string> = {
  idle: "待机",
  thinking: "思考中",
  working: "执行中",
  error: "异常",
  success: "完成",
};

function applyPhase(next: AssistantPhase) {
  currentPhase.value = next;
  geek?.setPhase(next as GeekPhase);
  if (settleTimer) {
    clearTimeout(settleTimer);
    settleTimer = null;
  }
  if (props.settleMs > 0 && (next === "success" || next === "error")) {
    settleTimer = setTimeout(() => {
      currentPhase.value = "idle";
      geek?.setPhase("idle");
    }, props.settleMs);
  }
}

function onClick() {
  // 拖动刚结束时浏览器仍会补发 click，这里吞掉，避免「拖完助手又触发语音」
  if (didDrag) {
    didDrag = false;
    return;
  }
  if (!props.clickable) return;
  emit("click");
}
function onContext(e: MouseEvent) {
  if (!props.contextMenu) return;
  e.preventDefault();
  emit("contextmenu", e);
}

// ===== 鼠标按住拖动（专业 / 开发者模式：助手可自由拖到任意位置）=====
const pos = ref({ x: 0, y: 0 });
const dragging = ref(false);
let dragStart: { px: number; py: number; x: number; y: number } | null = null;
let didDrag = false;

function onStagePointerDown(e: PointerEvent) {
  if (!props.draggable) return;
  if (e.pointerType === "mouse" && e.button !== 0) return;
  dragging.value = true;
  didDrag = false;
  dragStart = { px: e.clientX, py: e.clientY, x: pos.value.x, y: pos.value.y };
  try {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  } catch {
    /* 某些环境不支持指针捕获，忽略即可 */
  }
}
function onStagePointerMove(e: PointerEvent) {
  if (!dragging.value || !dragStart) return;
  const dx = e.clientX - dragStart.px;
  const dy = e.clientY - dragStart.py;
  // 位移超过阈值才算拖动，避免手抖把「点击」误判成「拖动」
  if (!didDrag && Math.hypot(dx, dy) < 5) return;
  didDrag = true;
  pos.value = { x: dragStart.x - dx, y: dragStart.y - dy };
}
function endDrag() {
  dragging.value = false;
  dragStart = null;
}

onMounted(() => {
  if (!canvas.value || !host.value) return;
  geek = buildGeekAssistant(canvas.value, host.value);
  loading.value = false;
  const measure = () => {
    if (!host.value) return;
    geek?.resize();
  };
  ro = new ResizeObserver(measure);
  ro.observe(host.value);
});

onBeforeUnmount(() => {
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = null;
  if (pulseTimer) clearInterval(pulseTimer);
  pulseTimer = null;
  endDrag();
  ro?.disconnect();
  ro = null;
  geek?.dispose();
  geek = null;
});

watch(
  () => props.phase,
  (next) => applyPhase(next),
);

/** 父组件喂声波强度（TTS 播报时）：getter 返回 0..1，驱动极客形象的嘴/胸屏/波纹 */
function setPulseGetter(fn: () => number): void {
  pulseGetter = fn;
  if (pulseTimer) clearInterval(pulseTimer);
  if (fn) {
    pulseTimer = setInterval(() => {
      if (geek) geek.setPulse(fn());
    }, 120);
  }
}

defineExpose({ setPulseGetter });
</script>

<template>
  <div
    class="a3d"
    :class="{ 'a3d-draggable': draggable, 'a3d-dragging': dragging }"
    :style="{ height: props.height + 'px', transform: `translate(${pos.x}px, ${pos.y}px)` }"
  >
    <div
      ref="host"
      class="a3d-stage"
      @pointerdown="onStagePointerDown"
      @pointermove="onStagePointerMove"
      @pointerup="endDrag"
      @pointercancel="endDrag"
    >
      <canvas
        ref="canvas"
        class="a3d-canvas"
        :class="{ 'a3d-clickable': clickable, 'a3d-listening': currentPhase === 'thinking' }"
        :title="clickable ? '点击助手：语音说需求（识别后直连总控）' : ''"
        @click="onClick"
        @contextmenu="onContext"
      />

      <div v-if="loading" class="a3d-loading">
        <span class="dot" /><span class="dot" /><span class="dot" />
        <p>正在装配助手形态…</p>
      </div>

      <div v-if="showBadge" class="a3d-badge" :data-phase="currentPhase">
        <i class="bead" />
        <span>{{ PHASE_LABEL[currentPhase] }}</span>
      </div>

      <p v-if="notice" class="a3d-notice">{{ notice }}</p>
    </div>
  </div>
</template>

<style scoped>
.a3d {
  position: relative;
  width: 100%;
  min-height: 160px;
  /* 悬浮在界面右下角：无卡片背景（透明，直接叠在界面/网页之上），
     仅保留 3D 舞台 + 状态徽标；如需恢复卡片背景改回渐变+边框即可 */
  overflow: visible;
  background: transparent;
  border: none;
  border-radius: 0;
}
.a3d-stage {
  position: absolute;
  inset: 0;
  /* 拖动助手时禁止浏览器把指针动作当成滚动/缩放手势 */
  touch-action: none;
}
/* 可拖动：悬停抓手光标；拖动中：闭合抓手 + 轻微抬起阴影 */
.a3d-draggable .a3d-stage { cursor: grab; }
.a3d-dragging .a3d-stage { cursor: grabbing; }
.a3d-dragging { filter: drop-shadow(0 10px 22px rgba(0, 0, 0, 0.45)); }
.a3d-canvas {
  display: block;
  width: 100%;
  height: 100%;
}
.a3d-canvas.a3d-clickable { cursor: pointer; }
.a3d-canvas.a3d-listening { filter: drop-shadow(0 0 6px rgba(126,168,255,0.55)); }
.a3d-loading {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: rgba(210, 230, 255, 0.78);
  font-size: calc(12px * var(--wb-font-scale, 1));
}
.a3d-loading p {
  margin: 0;
  letter-spacing: 0.06em;
}
.a3d-loading .dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  display: inline-block;
  margin: 0 3px;
  animation: a3d-blink 1.1s infinite ease-in-out;
}
.a3d-loading .dot:nth-of-type(2) {
  animation-delay: 0.18s;
}
.a3d-loading .dot:nth-of-type(3) {
  animation-delay: 0.36s;
}
@keyframes a3d-blink {
  0%,
  100% {
    opacity: 0.25;
    transform: translateY(0);
  }
  50% {
    opacity: 1;
    transform: translateY(-3px);
  }
}
.a3d-badge {
  position: absolute;
  top: 10px;
  left: 10px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: calc(11px * var(--wb-font-scale, 1));
  color: var(--t1);
  background: rgba(12, 20, 34, 0.72);
  border: 1px solid rgba(120, 170, 255, 0.22);
  backdrop-filter: blur(6px);
}
.a3d-badge .bead {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 8px currentColor;
}
.a3d-badge[data-phase="thinking"] .bead {
  background: #7ea8ff;
  animation: a3d-pulse 1.4s infinite;
}
.a3d-badge[data-phase="working"] .bead {
  background: #ffab4a;
  animation: a3d-pulse 1s infinite;
}
.a3d-badge[data-phase="error"] .bead {
  background: #ff6b6b;
}
.a3d-badge[data-phase="success"] .bead {
  background: #4ade80;
}
@keyframes a3d-pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.45;
    transform: scale(0.82);
  }
}
.a3d-notice {
  position: absolute;
  left: 10px;
  right: 10px;
  bottom: 10px;
  margin: 0;
  padding: 6px 10px;
  border-radius: 8px;
  font-size: calc(11px * var(--wb-font-scale, 1));
  color: #ffd7a8;
  background: rgba(60, 32, 8, 0.72);
  border: 1px solid rgba(255, 171, 74, 0.3);
}
</style>
