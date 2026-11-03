<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { useWebchatStore } from "../../stores/webchat";

const webchat = useWebchatStore();
const host = ref<HTMLElement | null>(null);

onMounted(async () => {
  webchat.bindHost(host.value);
  await webchat.attach();
});

onBeforeUnmount(() => {
  void webchat.detach();
});
</script>

<template>
  <div class="right">
    <!-- 子 Webview 由 Rust 精确定位覆盖这块区域；提示只在未就绪/出错时露出 -->
    <div id="webview-container" ref="host" class="web-host">
      <div class="tip">
        <p v-if="webchat.error" class="err">{{ webchat.error }}</p>
        <p v-else class="muted">{{ webchat.currentSiteName }} 网页正在加载…</p>
        <button class="btn" @click="webchat.attach()">重新加载网页</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.right { display: flex; flex-direction: column; height: 100%; min-width: 0; background: var(--bg-base); }
.web-host {
  flex: 1; display: flex; align-items: center; justify-content: center;
  min-height: 0; overflow: hidden;
}
.tip { padding: 24px; max-width: 320px; text-align: center; }
.tip p { font-size: 12px; line-height: 1.7; }
.tip .muted { color: var(--text-muted); }
.tip .err { color: var(--error); }
.btn {
  margin-top: 8px; padding: 8px 16px; border-radius: 5px; font-size: 13px; cursor: pointer;
  border: 1px solid var(--border-color); background: var(--bg-panel); color: var(--text-main);
}
.btn:hover { border-color: var(--accent); color: #fff; }
</style>
