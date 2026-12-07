<!-- 助手圆表情组件（三模式统一）
     用法：<AssistantFace :phase="phase" :height="132" />
     形态语义：idle→neutral / thinking→thinking / working→happy / error→angry / success→excited；
     listening 子态→running（专注），speaking→thinking（应答）。
     原 3D 程序化小人已移除，改为静态圆表情图，零 3D 开销、渲染一致。 -->
<script setup lang="ts">
import { computed } from "vue";
import type { AssistantPhase, FaceSpec } from "./faces";
import { PHASE_FACE, LISTENING_FACE, SPEAKING_FACE } from "./faces";

const props = withDefaults(
  defineProps<{
    phase?: AssistantPhase;
    height?: number;
    showBadge?: boolean;
    /** 本体可点击（语音输入） */
    clickable?: boolean;
    /** 可右键（弹出菜单） */
    contextMenu?: boolean;
    /** 聆听中：切「专注」表情（与主状态区分） */
    listening?: boolean;
    /** 播报中：切「应答」表情 */
    speaking?: boolean;
    /** 是否支持鼠标按住拖动自由移动（专业 / 开发者模式助手） */
    draggable?: boolean;
  }>(),
  {
    phase: "idle",
    height: 132,
    showBadge: true,
    clickable: true,
    contextMenu: true,
    listening: false,
    speaking: false,
    draggable: true,
  },
);

const emit = defineEmits<{
  (e: "click"): void;
  (e: "contextmenu", ev: MouseEvent): void;
}>();

const spec = computed<FaceSpec>(() => {
  if (props.listening) return LISTENING_FACE;
  if (props.speaking) return SPEAKING_FACE;
  return PHASE_FACE[props.phase] ?? PHASE_FACE.idle;
});
const label = computed(() => spec.value.label);
const src = computed(() => spec.value.src);

function onClick() {
  if (!props.clickable) return;
  emit("click");
}
function onContext(e: MouseEvent) {
  if (!props.contextMenu) return;
  e.preventDefault();
  emit("contextmenu", e);
}
</script>

<template>
  <div class="af" :style="{ height: height + 'px' }">
    <div class="af-stage">
      <img
        :src="src"
        class="af-face"
        :class="{ 'af-clickable': clickable, 'af-listening': listening }"
        :alt="label"
        :title="clickable ? '点击助手：语音说需求（识别后直连总控）' : ''"
        @click="onClick"
        @contextmenu="onContext"
      />
      <div v-if="showBadge" class="af-badge" :data-phase="phase">
        <i class="bead" />
        <span>{{ label }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.af {
  position: relative;
  width: 100%;
  min-height: 120px;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: visible;
  background: transparent;
  border: none;
}
.af-stage {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  /* 圆表情自带白色圆底，无需额外容器背景 */
  touch-action: none;
}
.af-face {
  display: block;
  width: auto;
  height: 100%;
  max-width: 100%;
  object-fit: contain;
  border-radius: 50%;
  transition: filter 0.2s ease;
}
.af-face.af-clickable { cursor: pointer; }
.af-face.af-listening { filter: drop-shadow(0 0 8px rgba(126, 168, 255, 0.6)); }
.af-badge {
  position: absolute;
  top: 6px;
  left: 6px;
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
.af-badge .bead {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 8px currentColor;
}
.af-badge[data-phase="thinking"] .bead { background: #7ea8ff; animation: af-pulse 1.4s infinite; }
.af-badge[data-phase="working"] .bead { background: #ffab4a; animation: af-pulse 1s infinite; }
.af-badge[data-phase="error"] .bead { background: #ff6b6b; }
.af-badge[data-phase="success"] .bead { background: #4ade80; }
@keyframes af-pulse {
  0%,
  100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.82); }
}
</style>
