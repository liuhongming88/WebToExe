<!-- 3D 助手（双形态）组件
     用法：<Assistant3D :phase="phase" :height="320" />
     形态语义：待机/思考/完成 = 助手形态；执行重活/异常 = 机械形态。
     形态切换为过场遮蔽，不出现硬跳帧。 -->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Assistant3DRig, type AssistantPhase } from "./engine";
import { buildGeekAssistant, type GeekAssistant, type GeekPhase } from "./geekForm";

// 本地打包，禁止任何在线资源（平台要求完全离线）
// 极客模式：程序化「连帽衫极客小人」（零 glb，代码控制）
// 旧形象保留：KayKit Knight（CC0，41 骨骼 / 93 条动画）+ 重载 Mage
import helperUrl from "../../assets/assistant3d/Knight.glb?url";
import mechAsset from "../../assets/assistant3d/Mage.glb?url";

const mechAssetUrl: string | null = mechAsset;

const props = withDefaults(
  defineProps<{
    phase?: AssistantPhase;
    height?: number;
    showBadge?: boolean;
    settleMs?: number;
    /** 程序化极客模式：true 用代码生成的小人（零 glb），false 走 KayKit glb */
    geek?: boolean;
    /** 本体可点击（语音输入） */
    clickable?: boolean;
    /** 可右键（弹出菜单） */
    contextMenu?: boolean;
  }>(),
  { phase: "idle", height: 320, showBadge: true, settleMs: 2600, geek: true, clickable: true, contextMenu: true },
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

let rig: Assistant3DRig | null = null;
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
  if (props.geek) geek?.setPhase(next as GeekPhase);
  else rig?.setPhase(next);
  if (settleTimer) {
    clearTimeout(settleTimer);
    settleTimer = null;
  }
  if (props.settleMs > 0 && (next === "success" || next === "error")) {
    settleTimer = setTimeout(() => {
      currentPhase.value = "idle";
      if (props.geek) geek?.setPhase("idle");
      else rig?.setPhase("idle");
    }, props.settleMs);
  }
}

function onClick() {
  if (!props.clickable) return;
  emit("click");
}
function onContext(e: MouseEvent) {
  if (!props.contextMenu) return;
  e.preventDefault();
  emit("contextmenu", e);
}

onMounted(() => {
  if (!canvas.value || !host.value) return;
  if (props.geek) {
    geek = buildGeekAssistant(canvas.value, host.value);
    loading.value = false;
  } else {
    rig = new Assistant3DRig(canvas.value);
    rig.onReady = () => (loading.value = false);
    rig.onError = (m) => {
      notice.value = m;
      loading.value = false;
    };
    void rig.load(helperUrl, mechAssetUrl);
    rig.resize(host.value.clientWidth, host.value.clientHeight);
  }
  const measure = () => {
    const el = host.value;
    if (!el) return;
    if (props.geek) geek?.resize();
    else rig?.resize(el.clientWidth, el.clientHeight);
  };
  ro = new ResizeObserver(measure);
  ro.observe(host.value);
});

onBeforeUnmount(() => {
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = null;
  if (pulseTimer) clearInterval(pulseTimer);
  pulseTimer = null;
  ro?.disconnect();
  ro = null;
  geek?.dispose();
  geek = null;
  rig?.dispose();
  rig = null;
});

watch(
  () => props.phase,
  (next) => applyPhase(next),
);

/** 父组件喂声波强度（TTS 播报时）：getter 返回 0..1，驱动极客形象的嘴/胸屏/波纹 */
function setPulseGetter(fn: () => number): void {
  pulseGetter = fn;
  if (pulseTimer) clearInterval(pulseTimer);
  if (fn && props.geek) {
    pulseTimer = setInterval(() => {
      if (geek) geek.setPulse(fn());
    }, 120);
  }
}

defineExpose({ setPulseGetter });
</script>

<template>
  <div class="a3d" :style="{ height: props.height + 'px' }">
    <div ref="host" class="a3d-stage">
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
}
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
  background: #6fd3ff;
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
  color: #cfe6ff;
  background: rgba(12, 20, 34, 0.72);
  border: 1px solid rgba(120, 170, 255, 0.22);
  backdrop-filter: blur(6px);
}
.a3d-badge .bead {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #6fd3ff;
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
