<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useWebchatStore } from "../../stores/webchat";
import { useAgentStore } from "../../stores/agent";
import { useDevmodeStore } from "../../stores/devmode";
import FloatingDock from "./FloatingDock.vue";
import StartupSplash from "../StartupSplash.vue";

const webchat = useWebchatStore();
const agent = useAgentStore();
const dev = useDevmodeStore();
const host = ref<HTMLElement | null>(null);
/** 浏览器预览没有 Tauri 原生层：隐藏「重新加载网页」这类无意义操作 */
const desktop = "__TAURI_INTERNALS__" in window;

function reload() {
  void webchat.reload();
}

/** 启动屏两段式（消除空窗期）：
 *  ready@3.0s：视频播完即显示「已预热好」的网页子窗口（定格帧垫底，画面不中断）；
 *  finished@5.0s：定格帧淡出，露出已就绪的网页。 */
const splashDone = ref(false);
function onSplashReady() {
  void webchat.markSplashReady();
}
function onSplashFinished() {
  splashDone.value = true;
}

onMounted(async () => {
  webchat.bindHost(host.value);
  void webchat.bindModalWatch(); // 网页弹窗探测：弹窗开→悬浮岛自动隐藏，关→自动恢复
  await webchat.ensureSites();
  // 提前预热挂载网页子窗口：启动屏播放期间就创建 HWND 并后台加载（此时 splashReady=false，
  // HWND 隐藏但已在下载资源 / 解析 DOM），这样视频播完只需「显示」而非「首次挂载」，
  // 彻底消除之前「视频播完才挂载 → 白块闪一秒才切换网页」的问题。
  // 延迟 1.5s 避开应用首帧 WebView2 未就绪的 add_child 竞态（HRESULT 0x8007139F）；
  // 若仍失败，attach 自带 0/2/5/10s 退避重试，且 markSplashReady 会兜底再挂载。
  setTimeout(() => void webchat.attach(), 1500);
});
onBeforeUnmount(() => {
  void webchat.detach();
});

// 🔧 V8.5 HMR / store 重建兜底：
//   Vite HMR 改 Pinia store 时会重建 store → mounted 回到默认 false，
//   且 webchat.ts 的模块级 let host 也会被重置成 null！
//   但 RightPanel 组件没被卸载 → onMounted 不会再触发 → bindHost + attach 永远不会被调。
//   这里 watch gateVisible（门打开的三个必要条件），每次门打开都：
//     ① 先重新 bindHost（HMR 后 host 丢了要补）
//     ② 自检 mounted + error，缺了就补调 attach
watch(
  () => [webchat.gateVisible, webchat.onWorkbench, webchat.splashReady],
  ([gate]) => {
    if (!gate) return; // 门没开，不管
    // 先重新注册 host（HMR 后模块级 host 会被重置）
    if (host.value) webchat.bindHost(host.value);
    // mounted 丢了 / error 留着 → 补挂载
    if (!webchat.mounted || webchat.error) {
      void webchat.attach();
    }
  },
  { immediate: true },
);

// 🔧 V8.5 devmode 切换兜底：
//   devmode.ts 的 setEnabled(false) 已经有反向恢复，但 watcher 多一层保险——
//   切回专业模式后如果 mounted 还是 false，强制补调 attach。
watch(
  () => dev.enabled,
  (on, was) => {
    if (was && !on) {
      // devmode 关闭：解除隔离 + 如 mounted 丢了就补挂
      if (webchat.modeHidden) webchat.modeHidden = false;
      if (!webchat.mounted || webchat.error) {
        // 给 devmode.ts 的反向恢复留点时间（500ms），它先跑；
        // 如果它没搞定我们兜底再调一次
        setTimeout(() => {
          if (!webchat.mounted || webchat.error) void webchat.attach();
        }, 500);
      } else {
        void webchat.applyVisibility();
        void webchat.updateBounds(true);
      }
    }
  },
);
</script>

<template>
  <!-- 中栏主体：原生 Webview 占据整栏，底部让出 48px 给停靠式控制坞 -->
  <div class="web-pane">
    <div id="webview-container" ref="host" class="web-host">
      <!-- 启动动画只占「网页窗口」这一块：主界面其余部分照常显示、可交互。
           两段式：ready@4.8s 挂载网页（定格帧垫底）→ finished 淡出定格帧，网页就地出现。 -->
      <StartupSplash
        v-if="!splashDone"
        @ready="onSplashReady"
        @finished="onSplashFinished"
      />
      <div v-if="webchat.splashReady && (!webchat.mounted || webchat.error)" class="tip">
        <p v-if="webchat.error" class="err">{{ webchat.error }}</p>
        <p v-else class="muted">{{ webchat.currentSiteName }} 网页正在加载…</p>
        <button v-if="desktop" class="btn" @click="webchat.attach()">重新加载网页</button>
      </div>
    </div>

    <!-- 验证码接管警示条：只有检测到验证码时才占用底部空间，平时网页铺满整栏 -->
    <div v-if="agent.captchaPending" class="captcha-zone">
      <div class="captcha-gate">
        <span class="cg-title">⚠️ 检测到安全验证</span>
        <span class="cg-body">请在上方网页手动完成滑块 / 点选验证</span>
        <button class="cg-btn primary" @click="agent.confirmCaptcha()">✅ 已完成</button>
        <button class="cg-btn" @click="reload">🔄 刷新</button>
      </div>
    </div>

    <!-- 底部停靠栏：与中栏同宽、紧贴网页下边框，属于 HTML 文档流，不会被原生 HWND 盖住。
         网页自身弹窗（登录框/对话框/遮罩）打开时自动隐藏，弹窗关闭自动恢复 -->
    <FloatingDock v-show="!webchat.pageModalOpen" />
  </div>
</template>

<style scoped>
.web-pane { display: flex; flex-direction: column; width: 100%; height: 100%; min-width: 0; background: var(--bg-base); position: relative; }
/* 左右各留 20px 原生层外的 HTML 边带：
   折叠按钮与分隔线都画在这条边带上，否则会被 HWND 盖住看不见（z-index 无效）。 */
.web-host {
  flex: 1; display: flex; align-items: center; justify-content: center;
  min-height: 0; overflow: hidden;
  margin: 0 20px;
  position: relative; /* 启动动画作为网页窗口的绝对定位覆盖层，与原生网页矩形对齐 */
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
/* 验证码警示条：仅验证码接管时出现，不再为悬浮坞预留任何底部空间 */
.captcha-zone {
  flex-shrink: 0; display: flex; flex-direction: column; align-items: center; justify-content: flex-end;
  gap: 8px; padding: 8px 12px 16px;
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