<script setup lang="ts">
// 首次启动智能引导蒙层：只盖住右侧代码区（中间 AI 网页必须露出，否则没法登录）。
// 用户点「我已登录完成」后写入 localStorage，蒙层永久消失，并主动挂载中间默认网页。
import { ref } from "vue";
import { useWebchatStore } from "../../stores/webchat";

const LS_KEY = "webtoexe.has_logged_in";
const visible = ref(localStorage.getItem(LS_KEY) !== "1");
const webchat = useWebchatStore();

async function done() {
  localStorage.setItem(LS_KEY, "1");
  visible.value = false;
  // 右侧自动加载默认网页（幂等：已挂载则直接返回）
  await webchat.attach();
}
</script>

<template>
  <div v-if="visible" class="onboard">
    <div class="card">
      <div class="emoji">👋</div>
      <h2>欢迎使用 WebToExeLhm！</h2>
      <p class="tip">请先在中间登录任意 AI 网页<br />（推荐豆包或 DeepSeek）</p>
      <button class="done" @click="done">✅ 我已登录完成</button>
    </div>
  </div>
</template>

<style scoped>
.onboard {
  position: absolute; inset: 0; z-index: 800;
  background: rgba(12, 13, 16, 0.82);
  backdrop-filter: blur(4px);
  display: flex; align-items: center; justify-content: center;
}
.card {
  text-align: center; padding: 40px 48px;
  background: var(--bg-panel); border: 1px solid var(--border-color);
  border-radius: 20px; box-shadow: 0 16px 48px rgba(0, 0, 0, 0.5);
}
.emoji { font-size: 48px; margin-bottom: 8px; }
h2 { margin: 0 0 12px; font-size: 20px; color: var(--text-main); }
.tip { margin: 0 0 24px; font-size: 14px; line-height: 1.9; color: var(--text-muted); }
.done {
  padding: 12px 36px; border: none; border-radius: 999px; cursor: pointer;
  font-size: 15px; font-weight: 700; color: #fff;
  background: linear-gradient(135deg, #51cf66, #2fb344);
  box-shadow: 0 4px 14px rgba(47, 179, 68, 0.35);
  transition: transform 0.12s ease;
}
.done:hover { transform: scale(1.05); }
</style>
