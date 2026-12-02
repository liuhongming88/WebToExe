<!-- 全局风险确认弹窗（前端防线三件套之一）：
     主脑要调用未签名插件、或用户/语音输入了疑似高危 Prompt 时弹出，必须勾选后才能继续。
     真正的硬拦截在 Rust 与网关侧，这里只负责「不让人被静默带进危险操作」。 -->
<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useSecurityStore } from "../../stores/security";
import { useWebchatStore } from "../../stores/webchat";

const security = useSecurityStore();
const webchat = useWebchatStore();
const checked = ref(false);
const cancelBtn = ref<HTMLButtonElement | null>(null);

const ask = computed(() => security.ask);
const danger = computed(() => ask.value?.level === "danger");

// 每次新弹窗重置勾选状态，并把焦点放在「取消」上（默认走安全路径）
watch(
  () => ask.value?.id,
  async (id) => {
    checked.value = false;
    if (!id) return;
    await Promise.resolve();
    cancelBtn.value?.focus();
  },
);

// 弹窗打开期间临时隐藏原生网页（它是 HWND，永远盖住 HTML 弹窗）
watch(
  () => !!ask.value,
  (open) => {
    void webchat.setOverlay(open);
  },
);

function cancel() {
  security.answer(false);
}
function confirm() {
  if (ask.value?.requireCheck && !checked.value) return;
  security.answer(true);
}
</script>

<template>
  <Teleport to="body">
    <div v-if="ask" class="rg-mask" @click.self="cancel" @keydown.esc="cancel">
      <div class="rg-card" :class="ask.level" role="alertdialog" aria-modal="true" :aria-label="ask.title">
        <div class="rg-head">
          <span class="rg-icon" aria-hidden="true">{{ danger ? "⛔" : "⚠️" }}</span>
          <div class="rg-titles">
            <div class="rg-title">{{ ask.title }}</div>
            <div v-if="ask.subtitle" class="rg-sub">{{ ask.subtitle }}</div>
          </div>
        </div>

        <ul class="rg-list">
          <li v-for="(it, i) in ask.items" :key="i">{{ it }}</li>
        </ul>

        <label v-if="ask.requireCheck" class="rg-check">
          <input v-model="checked" type="checkbox" />
          <span>我已了解上述风险，并确认由我自己承担后果</span>
        </label>

        <div class="rg-foot">
          <button ref="cancelBtn" class="rg-btn ghost" @click="cancel">{{ ask.cancelText }}</button>
          <button class="rg-btn go" :class="{ danger }" :disabled="ask.requireCheck && !checked" @click="confirm">
            {{ ask.confirmText }}
          </button>
        </div>

        <div class="rg-foot-tip">
          提示：平台在 Rust 侧还有沙箱超时强杀与高危工具黑名单做二次拦截，但请勿在此类操作上依赖任何单一防线。
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.rg-mask {
  position: fixed; inset: 0; z-index: 3200;
  display: flex; align-items: center; justify-content: center;
  padding: 24px;
  background: rgba(4, 6, 10, 0.62);
  backdrop-filter: blur(3px);
  animation: rgFade 0.16s ease;
}
@keyframes rgFade { from { opacity: 0; } to { opacity: 1; } }
.rg-card {
  width: min(520px, calc(94vw / var(--ui-scale, 1)));
  max-height: calc(86vh / var(--ui-scale, 1)); overflow: auto;
  padding: 18px 20px 14px;
  border-radius: 14px;
  border: 1px solid rgba(255, 149, 0, 0.55);
  border-left: 4px solid #ff9f0a;
  background: #14161c;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.6);
  animation: rgPop 0.2s cubic-bezier(0.22, 1, 0.36, 1);
}
.rg-card.danger { border-color: rgba(255, 82, 82, 0.6); border-left-color: #ff4d4f; }
@keyframes rgPop { from { transform: scale(0.94) translateY(6px); opacity: 0; } to { transform: none; opacity: 1; } }
:global(:root[data-theme="light"] .rg-card) { background: #fff; box-shadow: 0 20px 50px rgba(16, 24, 40, 0.24); }

.rg-head { display: flex; align-items: flex-start; gap: 10px; }
.rg-icon { font-size: 22px; line-height: 1.2; flex-shrink: 0; }
.rg-titles { min-width: 0; }
.rg-title { font-size: 15px; font-weight: 700; color: var(--text-main); }
.rg-sub { margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--text-muted); }

.rg-list {
  margin: 12px 0 0; padding: 10px 12px 10px 24px;
  border-radius: 10px;
  border: 1px solid rgba(255, 149, 0, 0.28);
  background: rgba(255, 149, 0, 0.08);
  font-size: var(--fs-13); line-height: 1.65; color: var(--text-main);
}
.rg-card.danger .rg-list { border-color: rgba(255, 77, 79, 0.3); background: rgba(255, 77, 79, 0.09); }
.rg-list li { margin: 2px 0; word-break: break-word; }
.rg-list li::marker { color: #ff9f0a; }
.rg-card.danger .rg-list li::marker { color: #ff4d4f; }

.rg-check {
  display: flex; align-items: center; gap: 8px;
  margin-top: 12px; font-size: var(--fs-13); color: var(--text-main);
  cursor: pointer; user-select: none;
}
.rg-check input { width: 14px; height: 14px; accent-color: #ff4d4f; cursor: pointer; }

.rg-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
.rg-btn {
  padding: 7px 16px; border-radius: 8px;
  font-size: var(--fs-13); font-weight: 600; cursor: pointer;
  border: 1px solid var(--border-color); background: transparent; color: var(--text-main);
  transition: background 0.15s, border-color 0.15s, opacity 0.15s;
}
.rg-btn.ghost:hover { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 10%, transparent); }
.rg-btn.go {
  border-color: rgba(255, 149, 0, 0.6);
  background: rgba(255, 149, 0, 0.18);
  color: #ffb340;
}
.rg-btn.go.danger { border-color: rgba(255, 77, 79, 0.65); background: rgba(255, 77, 79, 0.2); color: #ff7b7d; }
.rg-btn.go:hover:not(:disabled) { filter: brightness(1.15); }
.rg-btn.go:disabled { opacity: 0.45; cursor: not-allowed; }

.rg-foot-tip { margin-top: 10px; font-size: var(--fs-12); line-height: 1.5; color: var(--text-muted); opacity: 0.85; }
</style>
