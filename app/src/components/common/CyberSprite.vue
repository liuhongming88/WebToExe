<template>
  <div class="cyber-sprite" :class="state" v-if="visible">
    <div class="sprite-ball">
      <span class="sprite-emoji">{{ emoji }}</span>
      <span v-if="state === 'thinking'" class="sprite-ring" />
      <span v-if="state === 'speaking'" class="sprite-wave" />
    </div>
    <Transition name="bubble-pop">
      <div v-if="bubble" class="sprite-bubble">{{ bubble }}</div>
    </Transition>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useAssistantPhaseStore } from "../../stores/assistantPhase";

const assistant = useAssistantPhaseStore();
const visible = ref(true);
const bubble = ref("");

const state = computed(() => {
  if (assistant.listening) return "listening";
  if (assistant.speaking) return "speaking";
  if (assistant.phase === "working" || assistant.phase === "thinking") return "thinking";
  if (assistant.phase === "success") return "success";
  if (assistant.phase === "error") return "error";
  return "idle";
});

const emoji = computed(() => {
  switch (state.value) {
    case "listening": return "🎤";
    case "speaking": return "🔊";
    case "thinking": return "🤔";
    case "success": return "🎉";
    case "error": return "😣";
    default: return "🤖";
  }
});

// 飞入气泡：任务完成/失败时短时显示
watch(() => assistant.phase, (p) => {
  if (p === "success") {
    bubble.value = "完成 ✨";
    setTimeout(() => (bubble.value = ""), 2400);
  } else if (p === "error") {
    bubble.value = "出错了";
    setTimeout(() => (bubble.value = ""), 2400);
  }
});
</script>

<style scoped>
.cyber-sprite {
  position: fixed;
  right: 18px;
  bottom: 18px;
  z-index: 9999;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  pointer-events: none;
}
.sprite-ball {
  width: 44px;
  height: 44px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: radial-gradient(circle at 30% 30%, #6fd3ff, #1a3a5c);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
  position: relative;
}
.sprite-emoji { font-size: 20px; }
.sprite-ring {
  position: absolute;
  inset: -4px;
  border-radius: 50%;
  border: 2px solid #7ea8ff;
  animation: spin 1.2s linear infinite;
}
.sprite-wave {
  position: absolute;
  inset: -6px;
  border-radius: 50%;
  border: 2px solid #4ade80;
  animation: pulse 0.9s ease-out infinite;
}
.sprite-bubble {
  background: rgba(20, 30, 50, 0.92);
  color: #e6f0ff;
  padding: 4px 10px;
  border-radius: 12px;
  font-size: 12px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
}
@keyframes spin { to { transform: rotate(360deg); } }
@keyframes pulse {
  0% { transform: scale(1); opacity: 0.9; }
  100% { transform: scale(1.6); opacity: 0; }
}
.bubble-pop-enter-active, .bubble-pop-leave-active { transition: opacity 0.2s, transform 0.2s; }
.bubble-pop-enter-from, .bubble-pop-leave-to { opacity: 0; transform: translateY(6px); }
</style>
