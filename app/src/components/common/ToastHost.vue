<script setup lang="ts">
// 全局 Toast 容器：固定在顶部中央，z-index 高于一切 HTML 浮层。
// 原生 Webview 图层永远盖住同矩形 HTML，单靠 z-index 无法置顶；
// 故气泡显示期间驱动 webchat.setToastOverlay 临时隐藏网页，确保气泡始终在最顶层。
// V8.2 修正：原 z-index 2000 低于扩展中心弹层（9999）与右键菜单（99999），
// 弹层内所有失败提示（安装/卸载/接入）被整层盖住 → 表现成「点了没反应、完全静默」。
// 现取 100000，居所有 HTML 浮层之上。
import { watch, onBeforeUnmount } from "vue";
import { useToastStore } from "../../stores/toast";
import { useWebchatStore } from "../../stores/webchat";

const toast = useToastStore();
const webchat = useWebchatStore();

watch(
  () => toast.items.length > 0,
  (has) => void webchat.setToastOverlay(has),
  { immediate: true },
);

onBeforeUnmount(() => void webchat.setToastOverlay(false));
</script>

<template>
  <div class="toast-host">
    <div v-for="t in toast.items" :key="t.id" class="toast">{{ t.text }}</div>
  </div>
</template>

<style scoped>
.toast-host {
  position: fixed; top: 56px; left: 50%; transform: translateX(-50%);
  z-index: 100000; display: flex; flex-direction: column; gap: 8px;
  pointer-events: none;
}
.toast {
  padding: 9px 20px; border-radius: 14px;
  background: var(--bg-elevated); color: var(--text-main);
  border: 1px solid var(--border-color);
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
  font-size: 13px; line-height: 1.5; white-space: pre-line;
  /* 收窄到中栏宽度量级，长文案换行不再横飘到代码框 */
  max-width: min(460px, 86vw);
  text-align: center;
  word-break: break-word;
  box-sizing: border-box;
  animation: toast-in 0.25s ease;
}
@keyframes toast-in {
  from { opacity: 0; transform: translateY(-8px); }
  to { opacity: 1; transform: translateY(0); }
}
</style>
