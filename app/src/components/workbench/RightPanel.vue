<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { useWebchatStore } from "../../stores/webchat";
import { useAgentStore } from "../../stores/agent";
import FloatingDock from "./FloatingDock.vue";

const webchat = useWebchatStore();
const agent = useAgentStore();
const host = ref<HTMLElement | null>(null);
/** 浏览器预览没有 Tauri 原生层：隐藏「重新加载网页」这类无意义操作 */
const desktop = "__TAURI_INTERNALS__" in window;

function reload() {
  void webchat.reload();
}

onMounted(async () => {
  webchat.bindHost(host.value);
  await webchat.ensureSites();
  await webchat.attach();
});
onBeforeUnmount(() => {
  void webchat.detach();
});
</script>

<template>
  <!-- 中栏主体：上方原生 Webview 铺满，下方预留条放悬浮控制坞。
       原生子 Webview 会盖住同矩形内的 HTML，故控制坞必须落在 Webview 容器之外的预留条里。 -->
  <div class="web-pane">
    <div id="webview-container" ref="host" class="web-host">
      <div v-if="!webchat.mounted || webchat.error" class="tip">
        <p v-if="webchat.error" class="err">{{ webchat.error }}</p>
        <p v-else class="muted">{{ webchat.currentSiteName }} 网页正在加载…</p>
        <button v-if="desktop" class="btn" @click="webchat.attach()">重新加载网页</button>
      </div>
    </div>

    <!-- 底部预留条：悬浮控制坞居中，底边距 20px；验证码接管时上方加一条警示 -->
    <div class="dock-zone">
      <div v-if="agent.captchaPending" class="captcha-gate">
        <span class="cg-title">⚠️ 检测到安全验证</span>
        <span class="cg-body">请在上方网页手动完成滑块 / 点选验证</span>
        <button class="cg-btn primary" @click="agent.confirmCaptcha()">✅ 已完成</button>
        <button class="cg-btn" @click="reload">🔄 刷新</button>
      </div>
      <FloatingDock />
    </div>
  </div>
</template>

<style scoped>
.web-pane { display: flex; flex-direction: column; width: 100%; height: 100%; min-width: 0; background: var(--bg-base); position: relative; }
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
/* 预留条：不与 Webview 重叠，控制坞在此居中悬浮 */
.dock-zone {
  flex-shrink: 0; display: flex; flex-direction: column; align-items: center; justify-content: flex-end;
  gap: 8px; padding: 8px 12px 20px;
}
/* 验证码接管警示条 */
.captcha-gate {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap; justify-content: center;
  width: min(560px, 96%); padding: 8px 14px;
  border: 1px solid rgba(245, 158, 11, 0.55); border-radius: 10px;
  background: rgba(28, 22, 12, 0.94); color: var(--text-main);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
}
.cg-title { font-size: 12.5px; font-weight: 600; color: #fbbf24; }
.cg-body { font-size: 12px; color: var(--text-muted); }
.cg-btn {
  padding: 5px 12px; border-radius: 6px; font-size: 12px; cursor: pointer;
  border: 1px solid var(--border-color); background: var(--bg-panel); color: var(--text-main);
}
.cg-btn:hover { border-color: var(--accent); color: #fff; }
.cg-btn.primary { border-color: rgba(34, 197, 94, 0.6); background: rgba(34, 197, 94, 0.16); color: #86efac; }
</style>