<!-- 3D 助手（双形态）组件
     用法：<Assistant3D :phase="phase" :height="320" />
     形态语义：待机/思考/完成 = 助手形态；执行重活/异常 = 机械形态。
     形态切换为过场遮蔽，不出现硬跳帧。 -->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Assistant3DRig, type AssistantPhase } from "./engine";

// 本地打包，禁止任何在线资源（平台要求完全离线）
// 助手形象：KayKit Knight（CC0，41 骨骼 / 93 条动画）
import helperUrl from "../../assets/assistant3d/Knight.glb?url";
// 重载形象：KayKit Mage（与 Knight 同一套骨骼与动画名，切换零撕裂）
import mechAsset from "../../assets/assistant3d/Mage.glb?url";

// 独立机械资产开关：置空 = 退回"从助手形体派生"的金属重载形态（零额外体积）。
const mechAssetUrl: string | null = mechAsset;

const props = withDefaults(
  defineProps<{
    phase?: AssistantPhase;
    height?: number;
    showBadge?: boolean;
    /** 一次性动作（完成/异常）播完后自动回待机的延时，0 表示不回落 */
    settleMs?: number;
  }>(),
  { phase: "idle", height: 320, showBadge: true, settleMs: 2600 },
);

const host = ref<HTMLDivElement | null>(null);
const canvas = ref<HTMLCanvasElement | null>(null);
const loading = ref(true);
const notice = ref("");
const currentPhase = ref<AssistantPhase>(props.phase);

let rig: Assistant3DRig | null = null;
let ro: ResizeObserver | null = null;
let settleTimer: ReturnType<typeof setTimeout> | null = null;

const PHASE_LABEL: Record<AssistantPhase, string> = {
  idle: "待机",
  thinking: "思考中",
  working: "执行中",
  error: "异常",
  success: "完成",
};

function applyPhase(next: AssistantPhase) {
  currentPhase.value = next;
  rig?.setPhase(next);
  if (settleTimer) {
    clearTimeout(settleTimer);
    settleTimer = null;
  }
  if (props.settleMs > 0 && (next === "success" || next === "error")) {
    settleTimer = setTimeout(() => {
      currentPhase.value = "idle";
      rig?.setPhase("idle");
    }, props.settleMs);
  }
}

onMounted(() => {
  if (!canvas.value || !host.value) return;
  rig = new Assistant3DRig(canvas.value);
  rig.onReady = () => {
    loading.value = false;
  };
  rig.onError = (msg) => {
    notice.value = msg;
    loading.value = false;
  };
  void rig.load(helperUrl, mechAssetUrl);

  const measure = () => {
    const el = host.value;
    if (!el || !rig) return;
    rig.resize(el.clientWidth, el.clientHeight);
  };
  measure();
  ro = new ResizeObserver(measure);
  ro.observe(host.value);
});

onBeforeUnmount(() => {
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = null;
  ro?.disconnect();
  ro = null;
  rig?.dispose();
  rig = null;
});

watch(
  () => props.phase,
  (next) => applyPhase(next),
);
</script>

<template>
  <div class="a3d" :style="{ height: props.height + 'px' }">
    <div ref="host" class="a3d-stage">
      <canvas ref="canvas" class="a3d-canvas" />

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
  border-radius: 16px;
  overflow: hidden;
  background:
    radial-gradient(120% 90% at 50% 0%, rgba(56, 130, 246, 0.16), transparent 60%),
    linear-gradient(180deg, rgba(14, 20, 32, 0.9), rgba(8, 11, 18, 0.96));
  border: 1px solid rgba(120, 170, 255, 0.16);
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
