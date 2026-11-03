<script setup lang="ts">
// 全局 Toast 容器：固定在顶部中央，最上层（高于网页 webview 之外的 HTML 层）
import { useToastStore } from "../../stores/toast";

const toast = useToastStore();
</script>

<template>
  <div class="toast-host">
    <div v-for="t in toast.items" :key="t.id" class="toast">{{ t.text }}</div>
  </div>
</template>

<style scoped>
.toast-host {
  position: fixed; top: 56px; left: 50%; transform: translateX(-50%);
  z-index: 2000; display: flex; flex-direction: column; gap: 8px;
  pointer-events: none;
}
.toast {
  padding: 10px 22px; border-radius: 999px;
  background: var(--bg-elevated); color: var(--text-main);
  border: 1px solid var(--border-color);
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
  font-size: 13px; white-space: nowrap;
  animation: toast-in 0.25s ease;
}
@keyframes toast-in {
  from { opacity: 0; transform: translateY(-8px); }
  to { opacity: 1; transform: translateY(0); }
}
</style>
